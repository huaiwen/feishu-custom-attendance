import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAttendanceServer } from '../src/server.mjs';
import { openDatabase } from '../src/db/index.mjs';
import { inspectDeskByQrToken, submitDeskQrPunch } from '../src/services/desk-qr.mjs';
import { buildUserEggSummary, submitPunch } from '../src/services/attendance.mjs';
import { buildSeatMap } from '../src/services/seat-map.mjs';

const workday = '2026-12-09'; // Wednesday
const sunday = '2026-12-13';  // Sunday (rest day)
const at = (time, d = workday) => new Date(`${d}T${time}+08:00`);
const locFix = (lat, lng, time, d = workday) => ({
  latitude: lat,
  longitude: lng,
  accuracy: 15,
  coordinateSystem: 'gcj02',
  locatedAt: at(time, d).toISOString(),
});

async function startHttpApp(t) {
  const app = createAttendanceServer({
    env: { PORT: '0' },
    dbPath: ':memory:',
    feishuMocks: { sendCard: async () => ({ messageId: 'om_mock' }) },
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const root = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => {
    if (app.server.listening) await new Promise(resolve => app.server.close(resolve));
    if (app.db.isOpen) app.db.close();
  });
  const call = async (openIdSuffix, path, method = 'GET', body) => {
    const headers = { Origin: root, 'Content-Type': 'application/json', 'X-Demo-User': `ou_demo_${openIdSuffix}` };
    const res = await fetch(`${root}/api/${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let result = null;
    try { result = JSON.parse(text); } catch { result = text; }
    return { status: res.status, result };
  };
  return { ...app, root, call };
}

test('工位二维码自动生成、导出权限隔离、重置作废旧码与批量建工位自动带码', async t => {
  const { db, call } = await startHttpApp(t);

  // 普通成员不能导出全基地工位二维码（防提前窃取 Token）
  const stuSheet = await call('stu3', 'workstations/qr-sheet?locationId=loc-imu-cs');
  assert.equal(stuSheet.status, 403);

  // 组织管理员可以导出，且所有工位都有非空唯一 qrToken 与 qrUrl
  const adminSheet = await call('admin', 'workstations/qr-sheet?locationId=loc-imu-cs');
  assert.equal(adminSheet.status, 200);
  assert.ok(adminSheet.result.items.length >= 9);
  const tokens = new Set(adminSheet.result.items.map(i => i.qrToken));
  assert.equal(tokens.size, adminSheet.result.items.length);
  const t1 = adminSheet.result.items.find(i => i.id === 'ws-imu-t1');
  assert.ok(t1 && t1.qrToken && t1.qrUrl.includes(`#desk=${t1.qrToken}`));

  // 批量新建工位也自动生成 qrToken
  const batch = await call('admin', 'workstations/batch', 'POST', {
    locationId: 'loc-imu-cs',
    zone: '测试区',
    buildingRoom: '测试室',
    seatType: 'flexible',
    codes: ['Q1', 'Q2'],
  });
  assert.equal(batch.status, 200);
  const qRows = db.prepare("SELECT qr_token FROM workstations WHERE code IN ('Q1', 'Q2')").all();
  assert.equal(qRows.length, 2);
  assert.ok(qRows.every(r => r.qr_token && r.qr_token.length >= 16));

  // 重置二维码后旧码失效（404），新码有效（200）
  const rot = await call('admin', 'workstations/ws-imu-t1/qr/rotate', 'POST', {});
  assert.equal(rot.status, 200);
  assert.notEqual(rot.result.qrToken, t1.qrToken);

  const oldInspect = await call('stu3', `workstations/qr/${encodeURIComponent(t1.qrToken)}`);
  assert.equal(oldInspect.status, 404);
  const newInspect = await call('stu3', `workstations/qr/${encodeURIComponent(rot.result.qrToken)}`);
  assert.equal(newInspect.status, 200);
  assert.equal(newInspect.result.desk.id, 'ws-imu-t1');
});

test('无固定工位同学扫空工位二维码打卡：强制 GPS 校验、自动认领工位图在线、按方案 A 计发补助', async t => {
  const { db } = await startHttpApp(t);
  // 移除 demo-stu3 的固定工位
  db.prepare("DELETE FROM workstation_assignments WHERE user_id = 'demo-stu3'").run();
  const stu3 = db.prepare("SELECT * FROM users WHERE id = 'demo-stu3'").get();
  const loc = db.prepare("SELECT * FROM locations WHERE id = 'loc-imu-cs'").get();
  const t1 = db.prepare("SELECT * FROM workstations WHERE id = 'ws-imu-t1'").get();

  const inspect = inspectDeskByQrToken(db, stu3, t1.qr_token, at('09:00:00'));
  assert.equal(inspect.canPunch, true);
  assert.equal(inspect.action, 'punch_in');
  assert.equal(inspect.mode, 'scheduled');
  assert.equal(inspect.desk.eggUnitRmb, Number(loc.egg_unit_rmb));

  // 围栏外扫码必须被拒绝（防拍照远程代打）
  assert.throws(() => submitDeskQrPunch(db, {
    userId: stu3.id,
    qrToken: t1.qr_token,
    locationInput: locFix(loc.latitude + 0.05, loc.longitude + 0.05, '09:00:00'),
    now: at('09:00:00'),
  }), /范围|围栏|位置/);

  // 围栏内扫码签到成功，自动写入临时认领并在工位图可见
  const inRes = submitDeskQrPunch(db, {
    userId: stu3.id,
    qrToken: t1.qr_token,
    locationInput: locFix(loc.latitude, loc.longitude, '09:00:00'),
    now: at('09:00:00'),
  });
  assert.equal(inRes.action, 'punch_in');
  assert.equal(inRes.record.status, 'normal');

  const booking = db.prepare("SELECT * FROM workstation_bookings WHERE workstation_id = 'ws-imu-t1' AND user_id = 'demo-stu3' AND date = ?").get(workday);
  assert.ok(booking);

  const seatMap = buildSeatMap(db, { role: 'org_admin', userId: 'demo-admin', managedGroupIds: [], managedLocationIds: [] }, {
    locationId: 'loc-imu-cs',
    date: workday,
    period: 'am',
  }, at('09:30:00'));
  const t1Seat = seatMap.workstations.find(w => w.id === 'ws-imu-t1');
  assert.ok(t1Seat.occupants.some(o => o.userId === 'demo-stu3' && o.state === 'in'));

  // 12:00 再扫同一张二维码完成签退（3 小时，按 8h=50 灵石折算 18.75 灵石）
  const outInspect = inspectDeskByQrToken(db, stu3, t1.qr_token, at('12:00:00'));
  assert.equal(outInspect.action, 'punch_out');
  const outRes = submitDeskQrPunch(db, {
    userId: stu3.id,
    qrToken: t1.qr_token,
    locationInput: locFix(loc.latitude, loc.longitude, '12:00:00'),
    now: at('12:00:00'),
  });
  assert.equal(outRes.action, 'punch_out');
  assert.equal(outRes.record.status, 'normal');
  const summary = buildUserEggSummary(db, stu3, at('12:05:00'), { awardCoupons: false });
  assert.equal(summary.today.hours, 3);
  assert.equal(summary.today.eggs, 18.75);
});

test('无排班/休息日自由扫码打卡：无迟到早退扣罚、按基地标准计补助、防抢座与签退后释放接力', async t => {
  const { db } = await startHttpApp(t);
  const stu3 = db.prepare("SELECT * FROM users WHERE id = 'demo-stu3'").get();
  const stu4 = db.prepare("SELECT * FROM users WHERE id = 'demo-stu4'").get();
  const loc = db.prepare("SELECT * FROM locations WHERE id = 'loc-imu-cs'").get();
  const t1 = db.prepare("SELECT * FROM workstations WHERE id = 'ws-imu-t1'").get();
  const t2 = db.prepare("SELECT * FROM workstations WHERE id = 'ws-imu-t2'").get();

  // 周日无排班：识别为 ad_hoc_in
  const inspect = inspectDeskByQrToken(db, stu3, t1.qr_token, at('09:00:00', sunday));
  assert.equal(inspect.canPunch, true);
  assert.equal(inspect.action, 'ad_hoc_in');
  assert.equal(inspect.mode, 'adhoc');

  const inRes = submitDeskQrPunch(db, {
    userId: stu3.id,
    qrToken: t1.qr_token,
    locationInput: locFix(loc.latitude, loc.longitude, '09:00:00', sunday),
    now: at('09:00:00', sunday),
  });
  assert.equal(inRes.action, 'ad_hoc_in');
  assert.equal(inRes.record.status, 'normal');
  assert.equal(inRes.record.source, 'desk_qr_adhoc');

  // 占用期间，stu4 扫同一张码应提示已占用并拦截
  const otherInspect = inspectDeskByQrToken(db, stu4, t1.qr_token, at('10:00:00', sunday));
  assert.equal(otherInspect.canPunch, false);
  assert.equal(otherInspect.action, 'occupied');
  assert.throws(() => submitDeskQrPunch(db, {
    userId: stu4.id,
    qrToken: t1.qr_token,
    locationInput: locFix(loc.latitude, loc.longitude, '10:00:00', sunday),
    now: at('10:00:00', sunday),
  }), /已被占用/);

  // stu3 未签退时扫另一张空座 t2 应提示先签退
  const switchInspect = inspectDeskByQrToken(db, stu3, t2.qr_token, at('10:30:00', sunday));
  assert.equal(switchInspect.canPunch, false);
  assert.equal(switchInspect.action, 'blocked_active_elsewhere');

  // 13:00 stu3 直接通过普通签退按钮（submitPunch）签退，同样正常结算 4 小时 = 25 灵石且不判早退
  const outRes = submitPunch(db, {
    userId: stu3.id,
    date: sunday,
    segmentIndex: inRes.record.segment_index,
    kind: 'out',
    locationInput: locFix(loc.latitude, loc.longitude, '13:00:00', sunday),
    now: at('13:00:00', sunday),
  });
  assert.equal(outRes.record.status, 'normal');
  const summary = buildUserEggSummary(db, stu3, at('13:05:00', sunday), { awardCoupons: false });
  assert.equal(summary.today.hours, 4);
  assert.equal(summary.today.eggs, 25);

  // stu3 签退后工位自动释放，stu4 在 13:10 可立即扫码接力使用同一工位
  const relayInspect = inspectDeskByQrToken(db, stu4, t1.qr_token, at('13:10:00', sunday));
  assert.equal(relayInspect.canPunch, true);
  assert.equal(relayInspect.action, 'ad_hoc_in');
  const relayIn = submitDeskQrPunch(db, {
    userId: stu4.id,
    qrToken: t1.qr_token,
    locationInput: locFix(loc.latitude, loc.longitude, '13:10:00', sunday),
    now: at('13:10:00', sunday),
  });
  assert.equal(relayIn.record.status, 'normal');
});

test('旧版本数据库升级迁移：缺少 qr_token 列时平滑补列、建唯一索引并自动回填 Token', t => {
  const dir = mkdtempSync(join(tmpdir(), 'daka-qr-mig-'));
  const file = join(dir, 'legacy.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 模拟旧生产库（workstations 表无 qr_token 列）
  const legacy = new DatabaseSync(file);
  legacy.exec(`
    CREATE TABLE locations (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, short_name TEXT NOT NULL DEFAULT '',
      seat_prefix TEXT NOT NULL DEFAULT '', address TEXT NOT NULL DEFAULT '',
      latitude REAL NOT NULL, longitude REAL NOT NULL, radius INTEGER NOT NULL DEFAULT 150,
      indoor_tolerant INTEGER NOT NULL DEFAULT 1, color TEXT NOT NULL DEFAULT '#3370ff',
      layout_json TEXT NOT NULL DEFAULT '', archived INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE workstations (
      id TEXT PRIMARY KEY, location_id TEXT NOT NULL, zone TEXT NOT NULL DEFAULT '',
      building_room TEXT NOT NULL DEFAULT '', code TEXT NOT NULL, seat_type TEXT NOT NULL DEFAULT 'dedicated',
      capacity INTEGER NOT NULL DEFAULT 1, sort_order INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    INSERT INTO locations VALUES ('loc-1', '测试基地', '测试', 'T', '', 40.8, 111.6, 150, 1, '#3370ff', '', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    INSERT INTO workstations VALUES ('ws-1', 'loc-1', 'A区', '101', 'A1', 'shared', 1, 0, '', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
  `);
  legacy.close();

  const upgraded = openDatabase(file, { mode: 'feishu', seedDemo: false });
  t.after(() => { if (upgraded.isOpen) upgraded.close(); });
  const ws = upgraded.prepare('SELECT qr_token FROM workstations WHERE id = ?').get('ws-1');
  assert.ok(ws && ws.qr_token && ws.qr_token.length >= 16);
});
