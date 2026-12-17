import { DatabaseSync } from 'node:sqlite';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, randomUUID } from 'node:crypto';
import { clockParts } from '../services/geo.mjs';

export function generateQrToken() {
  return randomBytes(18).toString('base64url');
}

const DB_DIR = dirname(fileURLToPath(import.meta.url));
const SCHEMA_SQL = readFileSync(join(DB_DIR, 'schema.sql'), 'utf8');

// Inner Mongolia University official class timetable (4 major 2-period blocks/day)
export const IMU_CLASS_SLOTS = [
  { index: 1, label: '上午 1-2 节', period: 'am', start: '08:00', end: '09:40' },
  { index: 2, label: '上午 3-4 节', period: 'am', start: '10:00', end: '11:40' },
  { index: 3, label: '下午 5-6 节', period: 'pm', start: '14:00', end: '15:40' },
  { index: 4, label: '下午 7-8 节', period: 'pm', start: '16:00', end: '17:40' },
];

export function formatPrefixedSeatCode(prefix, code) {
  const c = String(code || '').trim();
  const p = String(prefix || '').trim().toUpperCase();
  if (!c) return '';
  if (!p) return c;
  if (c.toUpperCase().startsWith(`${p}-`)) return c;
  return `${p}-${c}`;
}

// TEMP triggers belong to one SQLite connection. Install this on every
// connection allowed to change daily caps, including the payroll process.
export function installPunchRateProtection(db) {
  // Copy on price change, including pre-upgrade punches. No backfill, persistent
  // schema change or startup write. The same transaction protects the old rate.
  db.exec(`
    CREATE TEMP TRIGGER IF NOT EXISTS preserve_punch_rate BEFORE UPDATE OF egg_unit_rmb ON main.locations
    WHEN OLD.egg_unit_rmb IS NOT NEW.egg_unit_rmb
    BEGIN
      INSERT OR IGNORE INTO kv_meta(key, value, updated_at)
      SELECT 'punch_rate:' || id, CAST(OLD.egg_unit_rmb AS TEXT), strftime('%Y-%m-%dT%H:%M:%fZ','now')
      FROM punch_records WHERE location_id = OLD.id;
    END;
  `);
}

export function openDatabase(dbPath, { mode = 'feishu', seedDemo = mode === 'demo' } = {}) {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
  }
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA_SQL);
  ensureMigrations(db);

  installPunchRateProtection(db);

  ensureDefaultData(db, { mode, seedDemo });
  backfillWorkstationQrTokens(db);
  return db;
}

function backfillWorkstationQrTokens(db) {
  const missing = db.prepare("SELECT id FROM workstations WHERE qr_token IS NULL OR qr_token = ''").all();
  if (missing.length === 0) return;
  const upd = db.prepare('UPDATE workstations SET qr_token = ? WHERE id = ?');
  for (const row of missing) {
    upd.run(generateQrToken(), row.id);
  }
}

function ensureColumn(db, table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some(c => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function ensureMigrations(db) {
  ensureColumn(db, 'locations', 'egg_unit_rmb', 'REAL NOT NULL DEFAULT 50');
  ensureColumn(db, 'locations', 'allowed_ips', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'attendance_groups', 'spot_check_prob', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'attendance_groups', 'spot_check_window_min', 'INTEGER NOT NULL DEFAULT 15');
  ensureColumn(db, 'punch_records', 'client_ip', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'punch_records', 'client_subnet', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'punch_records', 'network_type', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'punch_records', 'network_anomaly', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'punch_records', 'network_anomaly_reason', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'spot_checks', 'client_ip', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'spot_checks', 'client_subnet', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'spot_checks', 'network_type', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'spot_checks', 'network_anomaly', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'spot_checks', 'network_anomaly_reason', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'spot_checks', 'bonus_eggs', 'REAL NOT NULL DEFAULT 0');
  ensureColumn(db, 'spot_checks', 'coupon_awarded', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'users', 'makeup_coupons', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'users', 'spot_pass_streak', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'users', 'focus_status', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'users', 'focus_status_date', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'correction_requests', 'used_coupon', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'reminder_preferences', 'reminder_mode', "TEXT NOT NULL DEFAULT 'low_noise'");
  ensureColumn(db, 'reminder_preferences', 'signout_rescue_enabled', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'workstations', 'qr_token', "TEXT NOT NULL DEFAULT ''");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_workstations_qr_token ON workstations(qr_token) WHERE qr_token != ''");
  backfillWorkstationQrTokens(db);

  // Auto-lock existing regular timetables for users who already configured courses before lock feature rollout
  const nowIso = new Date().toISOString();
  db.prepare(`
    INSERT OR IGNORE INTO user_course_locks(user_id, kind, locked, locked_at, exam_start_date, exam_end_date, updated_at)
    SELECT DISTINCT user_id, 'regular', 1, ?, '', '', ?
    FROM user_courses
  `).run(nowIso, nowIso);
}

export function withTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
}

export function getMeta(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM kv_meta WHERE key = ?').get(key);
  if (!row) return fallback;
  try { return JSON.parse(row.value); } catch { return row.value; }
}

export function setMeta(db, key, value) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO kv_meta(key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, JSON.stringify(value), now);
}

export function writeAuditLog(db, { actorId = null, actorName = '', action, targetType, targetId = '', summary = '', detail = {} }) {
  db.prepare(`
    INSERT INTO audit_logs(id, actor_id, actor_name, action, target_type, target_id, summary, detail_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(randomUUID(), actorId, actorName, action, targetType, targetId, summary, JSON.stringify(detail), new Date().toISOString());
}

function ensureDefaultData(db, { mode, seedDemo }) {
  const now = new Date().toISOString();
  const groupCount = db.prepare('SELECT COUNT(*) AS c FROM attendance_groups').get().c;
  if (groupCount === 0) {
    db.prepare(`
      INSERT INTO attendance_groups(id, name, description, class_exempt_mode, created_at, updated_at)
      VALUES (?, ?, ?, 'any_overlap', ?, ?)
    `).run('default-group', '默认分组', '课题组与各实践基地日常管理分组', now, now);
  }

  const tplCount = db.prepare('SELECT COUNT(*) AS c FROM shift_templates').get().c;
  if (tplCount === 0) {
    db.prepare(`
      INSERT INTO shift_templates(id, name, segments_json, note, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      'tpl-standard',
      '标准上下午（跟随主工位）',
      JSON.stringify([
        { start: '09:00', end: '12:00', locationMode: 'primary_workstation', locationId: null },
        { start: '14:30', end: '18:00', locationMode: 'primary_workstation', locationId: null },
      ]),
      '自动匹配每位成员的主工位基地，上课中时段自动免签',
      now,
      now,
    );
  }

  if (mode === 'feishu' || !seedDemo) return;

  const locCount = db.prepare('SELECT COUNT(*) AS c FROM locations').get().c;
  if (locCount > 0) return;

  // Demo floorplan mirroring the real lab seating chart (Window + A-F + G + T1 + Office)
  const imuLayout = {
    cols: 5,
    rows: 5,
    cells: [
      { id: 'lm-win-1', row: 0, col: 0, rowSpan: 2, colSpan: 1, kind: 'landmark', landmarkType: 'window', label: '窗户' },
      { id: 'cell-f1', row: 0, col: 1, rowSpan: 1, colSpan: 1, kind: 'desk', workstationId: 'ws-imu-f1' },
      { id: 'cell-f2', row: 0, col: 2, rowSpan: 1, colSpan: 1, kind: 'desk', workstationId: 'ws-imu-f2' },
      { id: 'cell-f3', row: 0, col: 3, rowSpan: 1, colSpan: 1, kind: 'desk', workstationId: 'ws-imu-c1' },
      { id: 'cell-g1', row: 0, col: 4, rowSpan: 2, colSpan: 1, kind: 'desk', workstationId: 'ws-imu-g1' },
      { id: 'cell-e1', row: 1, col: 1, rowSpan: 1, colSpan: 1, kind: 'desk', workstationId: 'ws-imu-a1' },
      { id: 'cell-e2', row: 1, col: 2, rowSpan: 1, colSpan: 1, kind: 'desk', workstationId: 'ws-imu-a2' },
      { id: 'cell-e3', row: 1, col: 3, rowSpan: 1, colSpan: 1, kind: 'desk', workstationId: 'ws-imu-a3' },
      { id: 'lm-win-2', row: 2, col: 0, rowSpan: 1, colSpan: 1, kind: 'landmark', landmarkType: 'window', label: '窗户' },
      { id: 'cell-t1', row: 2, col: 4, rowSpan: 1, colSpan: 1, kind: 'desk', workstationId: 'ws-imu-t1' },
      { id: 'cell-t2', row: 3, col: 4, rowSpan: 1, colSpan: 1, kind: 'desk', workstationId: 'ws-imu-t2' },
      { id: 'lm-office', row: 4, col: 0, rowSpan: 1, colSpan: 4, kind: 'landmark', landmarkType: 'office', label: '办公室' },
      { id: 'lm-door', row: 4, col: 4, rowSpan: 1, colSpan: 1, kind: 'landmark', landmarkType: 'door', label: '入口' },
    ],
  };

  const locations = [
    {
      id: 'loc-imu-cs',
      name: '内蒙古大学北校区计算机学院',
      short_name: '计算机学院',
      seat_prefix: 'IMU',
      address: '呼和浩特市大学西路235号内蒙古大学',
      latitude: 40.814426,
      longitude: 111.689252,
      radius: 200,
      coordinate_system: 'gcj02',
      indoor_tolerant: 1,
      color: '#3370ff',
      layout_json: JSON.stringify(imuLayout),
    },
    {
      id: 'loc-jiwei-bd',
      name: '纪检监察大数据中心',
      short_name: '纪检大数据',
      seat_prefix: 'JJ',
      address: '呼和浩特市青城巷1号',
      latitude: 40.831649,
      longitude: 111.693099,
      radius: 200,
      coordinate_system: 'gcj02',
      indoor_tolerant: 1,
      color: '#0f8a7b',
      layout_json: '',
    },
    {
      id: 'loc-hohhot-bd',
      name: '呼和浩特市大数据服务中心',
      short_name: '市大数据中心',
      seat_prefix: 'BD',
      address: '呼和浩特市敕勒川大街大数据服务中心',
      latitude: 40.822100,
      longitude: 111.751200,
      radius: 200,
      coordinate_system: 'gcj02',
      indoor_tolerant: 1,
      color: '#b56c1b',
      layout_json: '',
    },
  ];
  const insertLoc = db.prepare(`
    INSERT INTO locations(id, name, short_name, seat_prefix, address, latitude, longitude, radius, coordinate_system, indoor_tolerant, color, layout_json, archived, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
  `);
  for (const l of locations) {
    insertLoc.run(l.id, l.name, l.short_name, l.seat_prefix, l.address, l.latitude, l.longitude, l.radius, l.coordinate_system, l.indoor_tolerant, l.color, l.layout_json, now, now);
  }

  db.prepare(`INSERT INTO attendance_groups(id, name, description, class_exempt_mode, created_at, updated_at) VALUES (?, ?, ?, 'any_overlap', ?, ?)`)
    .run('grp-lab', '大数据智能课题组', '内蒙古大学计算机学院与实践基地研究生日常在位管理', now, now);

  const insertUser = db.prepare(`
    INSERT INTO users(
      id, open_id, name, employee_no, department_path, job_title, feishu_status, app_reachable,
      member_type, advisor_id, advisor_name, research_group, group_id, role, exempt_attendance, exempt_reason,
      active, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'active', 'ok', ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
  `);

  insertUser.run('demo-admin', 'ou_demo_admin', '张老师', 'T202001', '教师组 / 管理员', '教授 / 博导', 'teacher', null, '', '大数据智能课题组', 'default-group', 'org_admin', 1, '课题组负责人免签', now, now);
  insertUser.run('demo-lead', 'ou_demo_lead', '郭子航', 'D202201', '博士研究生', '博士生组长', 'phd', 'demo-admin', '张老师', '大数据智能课题组', 'grp-lab', 'group_admin', 0, '', now, now);
  insertUser.run('demo-stu1', 'ou_demo_stu1', '赵普', 'M202302', '硕士研究生', '硕士生', 'master', 'demo-admin', '张老师', '大数据智能课题组', 'grp-lab', 'user', 0, '', now, now);
  insertUser.run('demo-stu2', 'ou_demo_stu2', '刘苏仪', 'M202405', '硕士研究生', '硕士生', 'master', 'demo-admin', '张老师', '大数据智能课题组', 'grp-lab', 'user', 0, '', now, now);
  insertUser.run('demo-stu3', 'ou_demo_stu3', '范海鹏', 'D202308', '博士研究生', '博士生', 'phd', 'demo-admin', '张老师', '大数据智能课题组', 'grp-lab', 'user', 0, '', now, now);
  insertUser.run('demo-stu4', 'ou_demo_stu4', '陈同学', 'M202409', '硕士研究生', '硕士生', 'master', 'demo-admin', '张老师', '政务数据组', 'grp-lab', 'user', 0, '', now, now);

  db.prepare('INSERT INTO group_admins(group_id, user_id) VALUES (?, ?)').run('grp-lab', 'demo-lead');

  const insertWs = db.prepare(`
    INSERT INTO workstations(id, location_id, zone, building_room, code, seat_type, capacity, sort_order, note, active, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, 1, ?, ?)
  `);
  insertWs.run('ws-imu-f1', 'loc-imu-cs', 'F排（靠窗）', '计算机学院实验室', 'F1', 'dedicated', 10, '固定工位', now, now);
  insertWs.run('ws-imu-f2', 'loc-imu-cs', 'F排（靠窗）', '计算机学院实验室', 'F2', 'shared', 12, '双人共享工位', now, now);
  insertWs.run('ws-imu-c1', 'loc-imu-cs', 'C排（靠窗）', '计算机学院实验室', 'C1', 'dedicated', 20, '固定工位', now, now);
  insertWs.run('ws-imu-a1', 'loc-imu-cs', 'A排（靠窗）', '计算机学院实验室', 'A1', 'dedicated', 30, '固定工位', now, now);
  insertWs.run('ws-imu-a2', 'loc-imu-cs', 'A排（靠窗）', '计算机学院实验室', 'A2', 'dedicated', 31, '固定工位', now, now);
  insertWs.run('ws-imu-a3', 'loc-imu-cs', 'A排（靠窗）', '计算机学院实验室', 'A3', 'dedicated', 32, '固定工位', now, now);
  insertWs.run('ws-imu-g1', 'loc-imu-cs', 'G排（右侧）', '计算机学院实验室', 'G1', 'dedicated', 40, '固定工位', now, now);
  insertWs.run('ws-imu-t1', 'loc-imu-cs', '临时工位区', '计算机学院实验室', 'T1', 'flexible', 90, '灵活临时工位', now, now);
  insertWs.run('ws-imu-t2', 'loc-imu-cs', '临时工位区', '计算机学院实验室', 'T2', 'flexible', 91, '灵活临时工位', now, now);
  insertWs.run('ws-jiwei-b12', 'loc-jiwei-bd', '研发区', '3楼研发大厅', 'B12', 'shared', 30, '纪检项目驻点工位', now, now);
  insertWs.run('ws-jiwei-t1', 'loc-jiwei-bd', '临时工位区', '3楼研发大厅', 'T1', 'flexible', 90, '临时工位', now, now);
  insertWs.run('ws-hohhot-c03', 'loc-hohhot-bd', '数据区', '2楼联合实验室', 'C03', 'flexible', 40, '市大数据中心工位', now, now);
  insertWs.run('ws-hohhot-t1', 'loc-hohhot-bd', '临时工位区', '2楼联合实验室', 'T1', 'flexible', 90, '临时工位', now, now);

  const assignWs = db.prepare(`
    INSERT INTO workstation_assignments(id, workstation_id, user_id, is_primary, note, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  assignWs.run('wsa-1', 'ws-imu-c1', 'demo-lead', 1, '学院主工位', now);
  assignWs.run('wsa-2', 'ws-jiwei-b12', 'demo-lead', 0, '驻点工位', now);
  assignWs.run('wsa-3', 'ws-imu-f2', 'demo-stu1', 1, '共享工位', now);
  assignWs.run('wsa-4', 'ws-imu-f2', 'demo-stu2', 1, '共享工位', now);
  assignWs.run('wsa-5', 'ws-imu-f1', 'demo-stu3', 1, '学院主工位', now);
  assignWs.run('wsa-6', 'ws-hohhot-c03', 'demo-stu4', 1, '市大数据中心主工位', now);

  const today = clockParts().date;
  const jsDay = new Date(`${today}T12:00:00Z`).getUTCDay();
  const todayWeekday = jsDay === 0 ? 7 : jsDay;
  const insertCourse = db.prepare(`
    INSERT INTO user_courses(id, user_id, weekday, slot_index, course_name, classroom, week_parity, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'all', ?, ?)
  `);
  insertCourse.run('crs-1', 'demo-stu1', todayWeekday, 1, '高级机器学习', '主楼 302', now, now);
  insertCourse.run('crs-2', 'demo-stu2', todayWeekday, 3, '分布式系统与大数据', '计算机楼 205', now, now);

  db.prepare(`
    INSERT INTO schedule_rules(id, scope_type, scope_id, name, weekdays_json, segments_json, active, created_at, updated_at)
    VALUES (?, 'group', ?, ?, ?, ?, 1, ?, ?)
  `).run(
    'rule-lab-weekday',
    'grp-lab',
    '工作日双时段（自动匹配主工位）',
    JSON.stringify([1, 2, 3, 4, 5]),
    JSON.stringify([
      { start: '09:00', end: '12:00', locationMode: 'primary_workstation', locationId: null },
      { start: '14:30', end: '18:00', locationMode: 'primary_workstation', locationId: null },
    ]),
    now,
    now,
  );

  db.prepare(`
    INSERT INTO punch_records(
      id, user_id, group_id, date, segment_index, kind, scheduled_start, scheduled_end,
      punched_at, status, location_id, location_name, workstation_label,
      distance, accuracy, gps_tolerant_used, latitude, longitude, coordinate_system, located_at, source, created_at
    ) VALUES (?, ?, ?, ?, 0, 'in', '09:00', '12:00', ?, 'normal', ?, ?, ?, 18.4, 25, 0, 40.8145, 111.6893, 'gcj02', ?, 'demo', ?)
  `).run(
    randomUUID(), 'demo-lead', 'grp-lab', today,
    `${today}T08:52:10+08:00`,
    'loc-imu-cs', '内蒙古大学北校区计算机学院', 'IMU-C1 · 计算机学院实验室',
    `${today}T08:52:08+08:00`, now,
  );
}
