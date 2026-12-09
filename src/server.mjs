import http from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { loadConfig, PROJECT_ROOT, TIMEZONE } from './config.mjs';
import { openDatabase, withTransaction, getMeta, writeAuditLog, IMU_CLASS_SLOTS } from './db/index.mjs';
import { AppError, assert, assertObject, cleanText, cleanNumber, cleanBoolean } from './services/errors.mjs';
import { clockParts, validDate, addDays, timeToMinutes } from './services/geo.mjs';
import {
  resolveSession, isOrgAdmin, isManager, isLocationAdmin, managesGroup, managesLocation, canViewUser,
  requireAuth, requireOrgAdmin, requireManager, requireLocationAdmin, requireManagesGroup, requireManagesLocation,
} from './services/access.mjs';
import {
  listWorkstations, saveWorkstation, batchCreateWorkstations, deleteWorkstation,
  setUserWorkstations, getUserWorkstations, getUserCourses, saveUserCourses,
  createWorkstationBooking, cancelWorkstationBooking, buildWorkstationBoard,
  saveLocationLayout, parseLayoutJson,
} from './services/workstations.mjs';
import {
  validateSegments, validateRuleInput, resolveScheduleMatrix, resolveUserDaySchedule,
  loadScheduleContext, upsertScheduleOverrides, isEffectivelyExempt,
} from './services/schedule-engine.mjs';
import {
  evaluateUserDayNodes, loadRecordsAndCorrections, submitPunch,
  createCorrectionRequest, reviewCorrectionRequest, adminDirectCorrect,
  buildAttendanceReport, buildDashboard, formatReportCsv, formatEggsCsv,
  buildUserEggSummary, buildBaseCompanionStats, buildUserMonthlyCalendar, csvCell,
  requestMonthlyWithdrawal, markWithdrawalPaid, listMonthWithdrawals,
  MEMBER_TYPE_LABELS, CORRECTION_REASONS,
} from './services/attendance.mjs';
import {
  exchangeCode, exchangeBlockCode, getJsapiConfig, fetchFeishuDirectory,
  applyDirectorySync, sendCardMessage, updateCardMessage,
} from './services/feishu-api.mjs';
import {
  getReminderPreferences, saveReminderPreferences, buildWidgetPayload, createReminderService,
} from './services/reminders.mjs';
import {
  extractClientIp, getLocationObservedSubnets, getUserPendingSpotChecks,
  listSpotChecks, triggerSpotCheck, confirmSpotCheck, reviewSpotCheck, computeUserTrustProfile,
} from './services/presence.mjs';
import {
  createFeishuSdkApi, createWorkflowService, approvalLink, workflowLedgerUrl, formatApprovalArchiveFields,
} from './services/workflows.mjs';

const MAX_BODY = 256 * 1024;
const SESSION_MS = 7 * 24 * 60 * 60 * 1000; // 7-day persistent SQLite session

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function parseCookie(req, name) {
  const pair = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(`${name}=`));
  return pair ? pair.slice(name.length + 1) : '';
}

async function readJsonBody(req) {
  assert(req.headers['content-type']?.startsWith('application/json'), '请使用 JSON 请求', 415);
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    assert(size <= MAX_BODY, '请求内容过大', 413);
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    const val = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assertObject(val);
    return val;
  } catch (e) {
    if (e instanceof AppError) throw e;
    throw new AppError('JSON 格式不正确', 400);
  }
}

function getVisibleUsers(db, session, { includeInactive = false, includeSelf = true, groupId = '', researchGroup = '', advisorId = '', memberType = '', search = '' } = {}) {
  const all = db.prepare(`SELECT * FROM users ${includeInactive ? '' : 'WHERE active = 1'} ORDER BY role DESC, name COLLATE NOCASE ASC`).all();
  return all.filter(u => {
    if (session.role === 'user' && u.id !== session.userId) return false;
    if (session.role === 'group_admin') {
      const isSelfAllowed = includeSelf && u.id === session.userId;
      if (!isSelfAllowed && !managesGroup(session, u.group_id)) return false;
    }
    if (groupId === '__unassigned__') {
      if (u.group_id) return false;
    } else if (groupId && u.group_id !== groupId) {
      return false;
    }
    if (researchGroup && u.research_group !== researchGroup) return false;
    if (advisorId && u.advisor_id !== advisorId) return false;
    if (memberType && u.member_type !== memberType) return false;
    if (search) {
      const q = search.toLowerCase();
      const hay = `${u.name} ${u.employee_no} ${u.department_path} ${u.research_group} ${u.advisor_name} ${u.job_title}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function enrichUser(db, u, groupsMap, usersMap, adminOpenIds) {
  const workstations = getUserWorkstations(db, u.id);
  const coursesCount = db.prepare('SELECT COUNT(*) AS c FROM user_courses WHERE user_id = ?').get(u.id).c;
  const managedGroups = db.prepare('SELECT group_id FROM group_admins WHERE user_id = ?').all(u.id).map(r => r.group_id);
  const managedLocations = db.prepare(`
    SELECT la.location_id FROM location_admins la
    JOIN locations l ON l.id = la.location_id AND l.archived = 0
    WHERE la.user_id = ?
  `).all(u.id).map(r => r.location_id);
  const isBootstrapAdmin = Boolean(u.open_id && adminOpenIds.includes(u.open_id));
  const effectiveRole = isBootstrapAdmin || u.role === 'org_admin'
    ? 'org_admin'
    : managedGroups.length > 0 || u.role === 'group_admin' ? 'group_admin' : 'user';

  const effExempt = isEffectivelyExempt(u, groupsMap);
  return {
    id: u.id,
    bound: Boolean(u.open_id),
    name: u.name,
    enName: u.en_name,
    avatarUrl: u.avatar_url,
    employeeNo: u.employee_no,
    departmentPath: u.department_path,
    jobTitle: u.job_title,
    feishuWorkStation: u.feishu_work_station,
    feishuStatus: u.feishu_status,
    appReachable: u.app_reachable,
    feishuSyncedAt: u.feishu_synced_at,
    memberType: u.member_type,
    advisorId: u.advisor_id,
    advisorName: u.advisor_id ? (usersMap.get(u.advisor_id)?.name || u.advisor_name) : u.advisor_name,
    researchGroup: u.research_group,
    groupId: u.group_id,
    groupName: u.group_id ? (groupsMap.get(u.group_id)?.name || '') : '',
    role: effectiveRole,
    managedGroupIds: managedGroups,
    managedLocationIds: managedLocations,
    isBootstrapAdmin,
    exemptAttendance: effExempt,
    exemptReason: u.exempt_reason || (effExempt ? '教师组自动免签' : ''),
    notes: u.notes,
    active: Boolean(u.active),
    workstations,
    coursesCount,
  };
}

export function createAttendanceServer({ env = process.env, dbPath, feishuMocks = null } = {}) {
  const config = loadConfig(env, { dbPath });
  const db = openDatabase(config.dbPath, { mode: config.mode });

  const distDir = join(PROJECT_ROOT, 'frontend', 'dist');
  const fallbackPublicDir = join(PROJECT_ROOT, 'frontend', 'public');

  const sendCard = feishuMocks?.sendCard || (opts => sendCardMessage({ appId: config.appId, appSecret: config.appSecret, ...opts }));
  const updateCard = feishuMocks?.updateCard || (opts => updateCardMessage({ appId: config.appId, appSecret: config.appSecret, ...opts }));
  const fetchDirectory = feishuMocks?.fetchDirectory || (() => fetchFeishuDirectory({ appId: config.appId, appSecret: config.appSecret }));
  const exchangeOAuthCode = feishuMocks?.exchangeCode || (opts => exchangeCode({ appId: config.appId, appSecret: config.appSecret, ...opts }));
  const exchangeWidgetCode = feishuMocks?.exchangeBlockCode || (opts => exchangeBlockCode({ appId: config.appId, appSecret: config.appSecret, ...opts }));
  const jsapiConfigFn = feishuMocks?.getJsapiConfig || (opts => getJsapiConfig({ appId: config.appId, appSecret: config.appSecret, ...opts }));

  const reminders = createReminderService({ db, config, sendCard, updateCard });
  const workflowApi = feishuMocks?.workflowApi || (config.mode === 'feishu' && config.workflows.enabled ? createFeishuSdkApi(config) : null);
  const workflows = createWorkflowService({ db, config, api: workflowApi });

  let widgetConcurrent = 0;

  const ensureBootstrapAdminUser = identity => {
    const existing = db.prepare('SELECT * FROM users WHERE open_id = ?').get(identity.openId);
    const now = new Date().toISOString();
    if (existing) {
      db.prepare(`
        UPDATE users SET
          name = COALESCE(NULLIF(?, ''), name),
          avatar_url = COALESCE(NULLIF(?, ''), avatar_url),
          employee_no = CASE WHEN ? != '' THEN ? ELSE employee_no END,
          union_id = COALESCE(NULLIF(?, ''), union_id),
          user_id = COALESCE(NULLIF(?, ''), user_id),
          updated_at = ?
        WHERE id = ?
      `).run(identity.name, identity.avatarUrl || '', identity.employeeNo || '', identity.employeeNo || '', identity.unionId || '', identity.userId || '', now, existing.id);
      return db.prepare('SELECT * FROM users WHERE id = ?').get(existing.id);
    }
    if (config.adminOpenIds.includes(identity.openId)) {
      const id = randomUUID();
      db.prepare(`
        INSERT INTO users(
          id, open_id, union_id, user_id, name, en_name, avatar_url, employee_no,
          feishu_status, app_reachable, member_type, group_id, role, active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', 'ok', 'teacher', 'default-group', 'org_admin', 1, ?, ?)
      `).run(id, identity.openId, identity.unionId || '', identity.userId || '', identity.name, identity.enName || '', identity.avatarUrl || '', identity.employeeNo || '', now, now);
      return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    }
    return null;
  };

  const createSessionCookie = (res, identity) => {
    if (config.tenantKey && identity.tenantKey !== config.tenantKey) {
      throw new AppError('此账号不属于配置的企业', 403);
    }
    const user = ensureBootstrapAdminUser(identity);
    assert(Boolean(user && user.active && user.feishu_status === 'active'), '你尚未加入签到小助手或账号已停用，请联系组织管理员', 403);
    const sid = randomBytes(32).toString('hex');
    const nowMs = Date.now();
    db.prepare('INSERT INTO sessions(id, open_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
      .run(sid, identity.openId, nowMs + SESSION_MS, new Date(nowMs).toISOString());
    res.setHeader('Set-Cookie', `attendance_session=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_MS / 1000)}${config.mode === 'feishu' ? '; Secure' : ''}`);
    return user;
  };

  const server = http.createServer(async (req, res) => {
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    const redirect = loc => { res.writeHead(302, { Location: loc }); res.end(); };
    const setCookie = (name, val, maxAge) => {
      res.setHeader('Set-Cookie', `${name}=${val}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${config.mode === 'feishu' ? '; Secure' : ''}`);
    };

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Permissions-Policy', 'geolocation=(self)');
    const baseCsp = "default-src 'self'; script-src 'self' https://lf-scm-cn.feishucdn.com https://webapi.amap.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://*.amap.com https://*.autonavi.com https://*.feishucdn.com https://*.larksuitecdn.com https://*.byteimg.com; connect-src 'self' https://*.amap.com https://*.autonavi.com; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self' https://*.feishu.cn https://*.larksuite.com";
    res.setHeader('Content-Security-Policy', baseCsp);

    try {
      const allowedHosts = config.mode === 'demo'
        ? [`127.0.0.1:${server.address().port}`, `localhost:${server.address().port}`]
        : [new URL(config.baseUrl).host];
      assert(allowedHosts.includes(req.headers.host), '无效的访问域名', 403);

      const origin = config.baseUrl || `http://${req.headers.host}`;
      const url = new URL(req.url, origin);
      const nowMs = Date.now();

      // Widget endpoint (independent of web session cookie)
      if (url.pathname === '/api/widget/today') {
        assert(Boolean(config.widgetOrigin), '工作台小组件尚未启用', 404);
        if (req.headers.origin) {
          assert(req.headers.origin === config.widgetOrigin, '工作台请求来源不正确', 403);
          res.setHeader('Access-Control-Allow-Origin', config.widgetOrigin);
          res.setHeader('Vary', 'Origin');
        }
        if (req.method === 'OPTIONS') {
          res.setHeader('Access-Control-Allow-Methods', 'POST');
          res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
          res.writeHead(204); return res.end();
        }
        assert(req.method === 'POST', '请从工作台打开组件', 405);
        const input = await readJsonBody(req);
        assert(typeof input.code === 'string' && input.code.trim() && input.code.length <= 2048, '工作台登录验证已失效，请刷新');
        assert(widgetConcurrent < 16, '请求较多，请稍后刷新', 429);
        widgetConcurrent++;
        let identity;
        try { identity = await exchangeWidgetCode({ code: input.code }); }
        catch { throw new AppError('工作台登录未完成，请刷新重试', 502); }
        finally { widgetConcurrent--; }
        if (config.tenantKey && identity.tenantKey !== config.tenantKey) throw new AppError('此账号不属于本组织', 403);
        const user = db.prepare("SELECT * FROM users WHERE open_id = ? AND active = 1 AND feishu_status = 'active'").get(identity.openId);
        assert(Boolean(user), '尚未加入签到小助手或账号已停用，请联系组织管理员', 403);
        return json(200, buildWidgetPayload(db, user, new Date(nowMs)));
      }

      // CSRF Origin check for all mutating requests
      if (!['GET', 'HEAD'].includes(req.method)) {
        assert(req.headers.origin === origin, '请求来源校验失败，请从应用页面重试', 403);
      }

      // Resolve persistent session
      let sessionOpenId = '';
      if (config.mode === 'feishu') {
        const sid = parseCookie(req, 'attendance_session');
        if (sid) {
          const sRow = db.prepare('SELECT * FROM sessions WHERE id = ? AND expires_at > ?').get(sid, nowMs);
          if (sRow) sessionOpenId = sRow.open_id;
        }
      } else {
        sessionOpenId = req.headers['x-demo-user'] ? String(req.headers['x-demo-user']) : '';
      }

      const previewHeader = req.headers['x-attendance-preview'];
      if (previewHeader !== undefined) {
        assert(req.method === 'GET', '角色预览模式仅支持只读查看，请切回原角色再操作', 403);
      }
      const session = resolveSession(db, sessionOpenId, config, { previewRole: typeof previewHeader === 'string' ? previewHeader : '' });

      // ============ Auth Routes ============
      if (url.pathname === '/api/auth/bootstrap' && req.method === 'GET') {
        assert(config.mode === 'feishu', '本地演示无需登录');
        const nonce = randomBytes(32).toString('hex');
        db.prepare('DELETE FROM oauth_nonces WHERE expires_at <= ?').run(nowMs);
        db.prepare('INSERT INTO oauth_nonces(nonce, type, return_to, expires_at) VALUES (?, ?, ?, ?)').run(nonce, 'sso', '/', nowMs + 300_000);
        setCookie('attendance_sso', nonce, 300);
        return json(200, { appId: config.appId, nonce });
      }

      if (url.pathname === '/auth/feishu' && req.method === 'POST') {
        const input = await readJsonBody(req);
        const nonceRow = typeof input.nonce === 'string'
          ? db.prepare("SELECT * FROM oauth_nonces WHERE nonce = ? AND type = 'sso' AND expires_at > ?").get(input.nonce, nowMs)
          : null;
        assert(config.mode === 'feishu' && Boolean(nonceRow) && parseCookie(req, 'attendance_sso') === input.nonce, '登录验证已失效，请重新打开应用', 403);
        db.prepare('DELETE FROM oauth_nonces WHERE nonce = ?').run(input.nonce);
        assert(typeof input.code === 'string' && input.code.length > 0 && input.code.length <= 2048, '未获得飞书登录授权码');
        let identity;
        try { identity = await exchangeOAuthCode({ code: input.code }); }
        catch { throw new AppError('飞书免登未完成，请使用页面上的登录按钮重试', 502); }
        createSessionCookie(res, identity);
        return json(200, { ok: true });
      }

      if (url.pathname === '/auth/login' && req.method === 'GET') {
        if (config.mode === 'demo') return redirect('/');
        const nonce = randomBytes(32).toString('hex');
        const view = url.searchParams.get('view') || '';
        const returnTo = /^punch=[a-f0-9]{40}$/.test(view) ? `/#${view}` : /^[a-z0-9-]+$/.test(view) ? `/#${view}` : '/';
        db.prepare('DELETE FROM oauth_nonces WHERE expires_at <= ?').run(nowMs);
        db.prepare('INSERT INTO oauth_nonces(nonce, type, return_to, expires_at) VALUES (?, ?, ?, ?)').run(nonce, 'oauth', returnTo, nowMs + 300_000);
        setCookie('attendance_oauth', nonce, 300);
        const authUrl = new URL('https://accounts.feishu.cn/open-apis/authen/v1/authorize');
        authUrl.search = new URLSearchParams({
          client_id: config.appId,
          response_type: 'code',
          redirect_uri: `${config.baseUrl}/auth/callback`,
          state: nonce,
        });
        return redirect(authUrl.href);
      }

      if (url.pathname === '/auth/callback' && req.method === 'GET') {
        assert(config.mode === 'feishu', '尚未配置飞书登录');
        const stateParam = url.searchParams.get('state') || '';
        const nonceRow = db.prepare("SELECT * FROM oauth_nonces WHERE nonce = ? AND type = 'oauth' AND expires_at > ?").get(stateParam, nowMs);
        assert(Boolean(nonceRow) && parseCookie(req, 'attendance_oauth') === stateParam, '登录验证已失效，请重新登录', 403);
        db.prepare('DELETE FROM oauth_nonces WHERE nonce = ?').run(stateParam);
        const code = url.searchParams.get('code');
        assert(Boolean(code), '未获得飞书授权，请重新登录', 401);
        let identity;
        try { identity = await exchangeOAuthCode({ code, redirectUri: `${config.baseUrl}/auth/callback` }); }
        catch { throw new AppError('飞书登录失败，请检查应用配置和回调地址', 502); }
        createSessionCookie(res, identity);
        return redirect(nonceRow.return_to || '/');
      }

      if (url.pathname === '/auth/logout' && req.method === 'POST') {
        const sid = parseCookie(req, 'attendance_session');
        if (sid) db.prepare('DELETE FROM sessions WHERE id = ?').run(sid);
        setCookie('attendance_session', '', 0);
        return json(200, { ok: true });
      }

      // ============ Session Bootstrap ============
      if (url.pathname === '/api/me' && req.method === 'GET') {
        requireAuth(session);
        const groups = db.prepare('SELECT id, name FROM attendance_groups ORDER BY created_at ASC').all();
        const previewLocs = db.prepare('SELECT id, name, short_name AS shortName FROM locations WHERE archived = 0 ORDER BY created_at ASC').all();
        const demoUsers = config.mode === 'demo'
          ? db.prepare('SELECT id, open_id AS openId, name, role, member_type AS memberType FROM users WHERE active = 1 ORDER BY role DESC, name ASC').all()
          : undefined;
        return json(200, {
          mode: config.mode,
          timezone: TIMEZONE,
          today: clockParts(new Date(nowMs)).date,
          now: new Date(nowMs).toISOString(),
          session,
          classSlots: IMU_CLASS_SLOTS,
          memberTypeLabels: MEMBER_TYPE_LABELS,
          correctionReasons: CORRECTION_REASONS,
          previewGroups: session.actualRole === 'org_admin' ? groups : [],
          previewLocations: session.actualRole === 'org_admin' ? previewLocs : [],
          ...(demoUsers ? { demoUsers } : {}),
          integration: {
            feishuConfigured: config.mode === 'feishu',
            appId: config.appId || null,
            mapConfigured: Boolean(config.amapKey && config.amapSecurityCode),
            remindersEnabled: config.remindersEnabled,
            workflowsEnabled: config.workflows.enabled,
            ledgerUrl: isOrgAdmin(session) ? workflowLedgerUrl(config) : null,
          },
        });
      }

      // ============ Dashboard ============
      if (url.pathname === '/api/dashboard' && req.method === 'GET') {
        requireManager(session);
        const groupId = url.searchParams.get('groupId') || '';
        const visibleUsers = getVisibleUsers(db, session, { groupId, includeSelf: false });
        const nowDate = new Date(nowMs);
        const today = clockParts(nowDate).date;
        const period = url.searchParams.get('period') || (clockParts(nowDate).minutes < 13 * 60 ? 'am' : 'pm');
        const baseDashboard = buildDashboard(db, visibleUsers, nowDate);
        const managedUserIds = isOrgAdmin(session) ? null : new Set(visibleUsers.map(u => u.id));
        const managedGroupNames = isOrgAdmin(session)
          ? []
          : db.prepare('SELECT id, name FROM attendance_groups').all()
            .filter(g => session.managedGroupIds.includes(g.id))
            .map(g => g.name);
        const activeLocs = db.prepare('SELECT id FROM locations WHERE archived = 0 ORDER BY created_at ASC').all();
        const floorplans = activeLocs
          .map(l => buildWorkstationBoard(db, { locationId: l.id, date: today, period, managedUserIds }, nowDate))
          .filter(b => b.workstations.length > 0 || b.layout);
        return json(200, { ...baseDashboard, period, managedGroupNames, floorplans });
      }

      // ============ Users & Feishu Directory ============
      if (url.pathname === '/api/users' && req.method === 'GET') {
        requireAuth(session);
        if (url.searchParams.get('scope') === 'assignable' && isLocationAdmin(session)) {
          const allActive = db.prepare('SELECT id, name, employee_no, department_path, research_group, member_type, group_id, role FROM users WHERE active = 1 ORDER BY name COLLATE NOCASE ASC').all();
          const groupAdminSet = new Set(db.prepare('SELECT DISTINCT user_id FROM group_admins').all().map(r => r.user_id));
          return json(200, {
            users: allActive.map(u => ({
              id: u.id,
              name: u.name,
              employeeNo: u.employee_no,
              departmentPath: u.department_path,
              researchGroup: u.research_group,
              memberType: u.member_type,
              groupId: u.group_id,
              role: u.role === 'org_admin' ? 'org_admin' : (u.role === 'group_admin' || groupAdminSet.has(u.id) ? 'group_admin' : 'user'),
            })),
            teachers: [],
          });
        }
        const users = getVisibleUsers(db, session, {
          includeSelf: false,
          groupId: url.searchParams.get('groupId') || '',
          researchGroup: url.searchParams.get('researchGroup') || '',
          advisorId: url.searchParams.get('advisorId') || '',
          memberType: url.searchParams.get('memberType') || '',
          search: url.searchParams.get('search') || '',
        });
        const groupsMap = new Map(db.prepare('SELECT * FROM attendance_groups').all().map(g => [g.id, g]));
        const allUsersMap = new Map(db.prepare('SELECT id, name FROM users').all().map(u => [u.id, u]));
        const teachers = db.prepare("SELECT id, name FROM users WHERE active = 1 AND member_type = 'teacher' ORDER BY name ASC").all();
        return json(200, {
          users: users.map(u => enrichUser(db, u, groupsMap, allUsersMap, config.adminOpenIds)),
          teachers,
        });
      }

      if (url.pathname === '/api/users' && req.method === 'POST') {
        requireOrgAdmin(session);
        assert(config.mode === 'demo', '正式模式请通过「飞书通讯录同步/导入」添加成员', 403);
        const body = await readJsonBody(req);
        const name = cleanText(body.name, '姓名', 80, true);
        const employeeNo = cleanText(body.employeeNo, '工号/学号', 80);
        const departmentPath = cleanText(body.departmentPath, '部门', 120);
        const memberType = ['teacher', 'phd', 'master', 'staff', 'visitor'].includes(body.memberType) ? body.memberType : 'phd';
        const groupId = body.groupId || 'default-group';
        assert(Boolean(db.prepare('SELECT id FROM attendance_groups WHERE id = ?').get(groupId)), '管理分组不存在');
        const id = randomUUID();
        const nowIso = new Date(nowMs).toISOString();
        db.prepare(`
          INSERT INTO users(
            id, open_id, name, employee_no, department_path, feishu_status, app_reachable,
            member_type, advisor_id, advisor_name, research_group, group_id, role,
            exempt_attendance, exempt_reason, notes, active, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'active', 'ok', ?, ?, ?, ?, ?, 'user', ?, ?, ?, 1, ?, ?)
        `).run(
          id, `ou_demo_${id.slice(0, 8)}`, name, employeeNo, departmentPath,
          memberType, body.advisorId || null, cleanText(body.advisorName, '指导教师', 80),
          cleanText(body.researchGroup, '课题组', 80), groupId,
          body.exemptAttendance ? 1 : 0, cleanText(body.exemptReason, '免签原因', 120),
          cleanText(body.notes, '备注', 300), nowIso, nowIso,
        );
        return json(200, { id });
      }

      const userMatch = url.pathname.match(/^\/api\/users\/([^/]+)$/);
      if (userMatch && req.method === 'PATCH') {
        requireManager(session);
        const targetId = decodeURIComponent(userMatch[1]);
        const target = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(targetId);
        assert(Boolean(target), '成员不存在或已移除', 404);
        if (!isOrgAdmin(session)) {
          assert(managesGroup(session, target.group_id), '只能编辑自己负责分组的成员资料', 403);
        }
        const body = await readJsonBody(req);
        const nowIso = new Date(nowMs).toISOString();

        return withTransaction(db, () => {
          const memberType = body.memberType !== undefined ? body.memberType : target.member_type;
          assert(['teacher', 'phd', 'master', 'staff', 'visitor'].includes(memberType), '身份类型无效');
          const advisorId = body.advisorId !== undefined ? (body.advisorId || null) : target.advisor_id;
          if (advisorId) assert(Boolean(db.prepare('SELECT id FROM users WHERE id = ?').get(advisorId)), '所选指导教师不存在');
          const advisorName = body.advisorName !== undefined ? cleanText(body.advisorName, '指导教师', 80) : target.advisor_name;
          const researchGroup = body.researchGroup !== undefined ? cleanText(body.researchGroup, '课题组', 80) : target.research_group;
          const exemptAttendance = body.exemptAttendance !== undefined ? cleanBoolean(body.exemptAttendance, '是否免签') : Boolean(target.exempt_attendance);
          const exemptReason = body.exemptReason !== undefined ? cleanText(body.exemptReason, '免签原因', 120) : target.exempt_reason;
          const notes = body.notes !== undefined ? cleanText(body.notes, '备注', 300) : target.notes;
          // Allow editing employeeNo locally only if Feishu hasn't populated it or in demo mode
          const employeeNo = body.employeeNo !== undefined ? cleanText(body.employeeNo, '工号/学号', 80) : target.employee_no;

          let groupId = target.group_id;
          let role = target.role;

          if (isOrgAdmin(session)) {
            if (body.groupId !== undefined) {
              const nextGid = body.groupId ? String(body.groupId).trim() : null;
              if (nextGid) {
                assert(Boolean(db.prepare('SELECT id FROM attendance_groups WHERE id = ?').get(nextGid)), '请选择有效的管理分组');
              }
              groupId = nextGid;
            }
            if (body.role !== undefined) {
              assert(['user', 'group_admin', 'org_admin'].includes(body.role), '角色无效');
              if (config.adminOpenIds.includes(target.open_id) && body.role !== 'org_admin') {
                throw new AppError('初始组织管理员由服务器配置保留，不能撤销', 409);
              }
              role = body.role;
            }
            if (Array.isArray(body.managedGroupIds)) {
              const uniqueGids = [...new Set(body.managedGroupIds)];
              if (role === 'group_admin') assert(uniqueGids.length > 0, '分组负责人至少需负责一个分组');
              db.prepare('DELETE FROM group_admins WHERE user_id = ?').run(targetId);
              if (role === 'group_admin') {
                for (const gid of uniqueGids) {
                  assert(Boolean(db.prepare('SELECT id FROM attendance_groups WHERE id = ?').get(gid)), '负责分组不存在');
                  db.prepare('INSERT INTO group_admins(group_id, user_id) VALUES (?, ?)').run(gid, targetId);
                }
              }
            } else if (role !== 'group_admin') {
              db.prepare('DELETE FROM group_admins WHERE user_id = ?').run(targetId);
            }
            if (Array.isArray(body.managedLocationIds)) {
              const uniqueLids = [...new Set(body.managedLocationIds.filter(Boolean))];
              db.prepare('DELETE FROM location_admins WHERE user_id = ?').run(targetId);
              if (role === 'group_admin') {
                for (const lid of uniqueLids) {
                  assert(Boolean(db.prepare('SELECT id FROM locations WHERE id = ? AND archived = 0').get(lid)), '负责基地不存在');
                  db.prepare('INSERT INTO location_admins(location_id, user_id) VALUES (?, ?)').run(lid, targetId);
                }
              }
            } else if (role !== 'group_admin') {
              db.prepare('DELETE FROM location_admins WHERE user_id = ?').run(targetId);
            }
          }

          db.prepare(`
            UPDATE users SET
              employee_no = ?, member_type = ?, advisor_id = ?, advisor_name = ?, research_group = ?,
              group_id = ?, role = ?, exempt_attendance = ?, exempt_reason = ?, notes = ?, updated_at = ?
            WHERE id = ?
          `).run(
            employeeNo, memberType, advisorId, advisorName, researchGroup,
            groupId, role, exemptAttendance ? 1 : 0, exemptReason, notes, nowIso, targetId,
          );

          writeAuditLog(db, {
            actorId: session.userId,
            actorName: session.name,
            action: 'user.profile.update',
            targetType: 'user',
            targetId,
            summary: `更新成员 ${target.name} 的档案（身份/课题组/导师/免签/角色）`,
          });

          const groupsMap = new Map(db.prepare('SELECT * FROM attendance_groups').all().map(g => [g.id, g]));
          const allUsersMap = new Map(db.prepare('SELECT id, name FROM users').all().map(u => [u.id, u]));
          const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(targetId);
          return json(200, { user: enrichUser(db, updated, groupsMap, allUsersMap, config.adminOpenIds) });
        });
      }

      if (userMatch && req.method === 'DELETE') {
        requireOrgAdmin(session);
        const targetId = decodeURIComponent(userMatch[1]);
        const target = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(targetId);
        assert(Boolean(target), '成员不存在或已移除', 404);
        assert(!config.adminOpenIds.includes(target.open_id) && target.id !== session.userId, '不能移除初始组织管理员或当前登录账号', 409);
        const nowIso = new Date(nowMs).toISOString();
        withTransaction(db, () => {
          db.prepare("UPDATE users SET active = 0, role = 'user', updated_at = ? WHERE id = ?").run(nowIso, targetId);
          db.prepare('DELETE FROM group_admins WHERE user_id = ?').run(targetId);
          if (target.open_id) db.prepare('DELETE FROM sessions WHERE open_id = ?').run(target.open_id);
          writeAuditLog(db, {
            actorId: session.userId,
            actorName: session.name,
            action: 'user.remove',
            targetType: 'user',
            targetId,
            summary: `移出签到名单：${target.name}`,
          });
        });
        return json(200, { ok: true });
      }

      const userWsMatch = url.pathname.match(/^\/api\/users\/([^/]+)\/workstations$/);
      if (userWsMatch && req.method === 'PUT') {
        requireManager(session);
        const targetId = decodeURIComponent(userWsMatch[1]);
        const target = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(targetId);
        assert(Boolean(target), '成员不存在', 404);
        if (!isOrgAdmin(session)) assert(managesGroup(session, target.group_id), '无权修改该成员工位', 403);
        const body = await readJsonBody(req);
        const workstations = setUserWorkstations(db, session, targetId, body.workstations || []);
        return json(200, { workstations });
      }

      const userCoursesMatch = url.pathname.match(/^\/api\/users\/([^/]+)\/courses$/);
      if (userCoursesMatch && req.method === 'GET') {
        requireAuth(session);
        const targetId = userCoursesMatch[1] === 'me' ? session.userId : decodeURIComponent(userCoursesMatch[1]);
        assert(Boolean(targetId), '当前账号未绑定员工档案', 404);
        const target = db.prepare('SELECT * FROM users WHERE id = ?').get(targetId);
        assert(Boolean(target), '成员不存在', 404);
        assert(target.id === session.userId || isOrgAdmin(session) || managesGroup(session, target.group_id), '无权查看该成员课表', 403);
        return json(200, { slots: IMU_CLASS_SLOTS, courses: getUserCourses(db, targetId) });
      }

      if (userCoursesMatch && req.method === 'PUT') {
        requireAuth(session);
        const targetId = userCoursesMatch[1] === 'me' ? session.userId : decodeURIComponent(userCoursesMatch[1]);
        assert(Boolean(targetId), '当前账号未绑定员工档案', 404);
        const target = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(targetId);
        assert(Boolean(target), '成员不存在', 404);
        assert(target.id === session.userId || isOrgAdmin(session) || managesGroup(session, target.group_id), '无权修改该成员课表', 403);
        const body = await readJsonBody(req);
        const courses = saveUserCourses(db, session, targetId, body.courses || []);
        return json(200, { slots: IMU_CLASS_SLOTS, courses });
      }

      // Feishu Directory & Sync
      if (url.pathname === '/api/feishu/directory' && req.method === 'GET') {
        requireManager(session);
        if (config.mode !== 'feishu') {
          const users = db.prepare('SELECT * FROM users WHERE active = 1').all();
          return json(200, {
            demo: true,
            departments: [{ id: 'dept-demo', name: '演示组织' }],
            users: users.map(u => ({ openId: u.open_id, name: u.name, departmentPath: u.department_path, employeeNo: u.employee_no, imported: true })),
            capabilities: { employeeNoSynced: true, departmentIdsSynced: true, employmentInfoSynced: true },
          });
        }
        const dir = await fetchDirectory();
        const existingOpenIds = new Set(db.prepare('SELECT open_id FROM users WHERE active = 1 AND open_id IS NOT NULL').all().map(r => r.open_id));
        return json(200, {
          ...dir,
          users: dir.users.map(u => ({ ...u, imported: existingOpenIds.has(u.openId) })),
        });
      }

      if (url.pathname === '/api/feishu/sync' && req.method === 'POST') {
        requireOrgAdmin(session);
        assert(config.mode === 'feishu', '本地演示模式无需同步飞书通讯录');
        const dir = await fetchDirectory();
        const result = applyDirectorySync(db, dir, session, { adminOpenIds: config.adminOpenIds });
        return json(200, result);
      }

      if (url.pathname === '/api/users/import' && req.method === 'POST') {
        requireOrgAdmin(session);
        const body = await readJsonBody(req);
        const targetGroupId = body.groupId ? String(body.groupId).trim() : null;
        if (targetGroupId) {
          assert(Boolean(db.prepare('SELECT id FROM attendance_groups WHERE id = ?').get(targetGroupId)), '请选择有效的管理分组', 400);
        }
        assert(Array.isArray(body.openIds) && body.openIds.length >= 1 && body.openIds.length <= 500, '请选择 1 至 500 位成员');
        const dir = await fetchDirectory();
        const result = applyDirectorySync(db, dir, session, {
          importOpenIds: body.openIds,
          targetGroupId,
          adminOpenIds: config.adminOpenIds,
        });
        return json(200, result);
      }

      if (url.pathname === '/api/users/batch-group' && req.method === 'POST') {
        requireOrgAdmin(session);
        const body = await readJsonBody(req);
        assert(Array.isArray(body.userIds) && body.userIds.length >= 1 && body.userIds.length <= 500, '请选择 1 至 500 位成员');
        const targetGroupId = body.groupId ? String(body.groupId).trim() : null;
        let groupName = '未分配分组';
        if (targetGroupId) {
          const g = db.prepare('SELECT id, name FROM attendance_groups WHERE id = ?').get(targetGroupId);
          assert(Boolean(g), '请选择有效的管理分组');
          groupName = g.name;
        }
        const uniqueIds = [...new Set(body.userIds.map(String).filter(Boolean))];
        const nowIso = new Date(nowMs).toISOString();
        const updatedCount = withTransaction(db, () => {
          const stmt = db.prepare('UPDATE users SET group_id = ?, updated_at = ? WHERE id = ? AND active = 1');
          let count = 0;
          for (const uid of uniqueIds) {
            const info = stmt.run(targetGroupId, nowIso, uid);
            count += info.changes || 0;
          }
          writeAuditLog(db, {
            actorId: session.userId,
            actorName: session.name,
            action: 'user.batch_group',
            targetType: 'group',
            targetId: targetGroupId || 'unassigned',
            summary: `批量分配 ${count} 位成员至「${groupName}」`,
            detail: { count, groupId: targetGroupId },
          });
          return count;
        });
        return json(200, { updatedCount, groupId: targetGroupId, groupName });
      }

      // ============ Locations & AMap Proxy ============
      if (url.pathname === '/api/locations' && req.method === 'GET') {
        requireAuth(session);
        const locs = db.prepare('SELECT * FROM locations WHERE archived = 0 ORDER BY created_at ASC').all();
        const wsCounts = new Map(
          db.prepare('SELECT location_id, COUNT(*) AS c FROM workstations WHERE active = 1 GROUP BY location_id').all().map(r => [r.location_id, r.c]),
        );
        const locAdmins = db.prepare(`
          SELECT la.location_id, u.id, u.name
          FROM location_admins la
          JOIN users u ON u.id = la.user_id
          WHERE u.active = 1
          ORDER BY u.name COLLATE NOCASE ASC
        `).all();
        return json(200, {
          locations: locs.map(l => {
            const admins = locAdmins.filter(a => a.location_id === l.id).map(a => ({ id: a.id, name: a.name }));
            return {
              id: l.id,
              name: l.name,
              shortName: l.short_name || l.name,
              seatPrefix: l.seat_prefix || '',
              address: l.address,
              latitude: l.latitude,
              longitude: l.longitude,
              radius: l.radius,
              coordinateSystem: l.coordinate_system,
              indoorTolerant: Boolean(l.indoor_tolerant),
              color: l.color,
              eggUnitRmb: Number(l.egg_unit_rmb ?? 50),
              allowedIps: managesLocation(session, l.id) ? (l.allowed_ips || '') : undefined,
              observedSubnets: managesLocation(session, l.id) ? getLocationObservedSubnets(db, l.id) : undefined,
              layout: parseLayoutJson(l.layout_json),
              workstationCount: wsCounts.get(l.id) || 0,
              admins,
              adminIds: admins.map(a => a.id),
              canManage: managesLocation(session, l.id),
            };
          }),
        });
      }

      const locLayoutMatch = url.pathname.match(/^\/api\/locations\/([^/]+)\/layout$/);
      if (locLayoutMatch && req.method === 'PUT') {
        const locId = decodeURIComponent(locLayoutMatch[1]);
        requireManagesLocation(db, session, locId);
        const layout = saveLocationLayout(db, session, locId, await readJsonBody(req));
        return json(200, { layout });
      }

      const locMatch = url.pathname.match(/^\/api\/locations(?:\/([^/]+))?$/);
      if (locMatch && ((req.method === 'POST' && !locMatch[1]) || (req.method === 'PATCH' && locMatch[1]))) {
        const id = locMatch[1] ? decodeURIComponent(locMatch[1]) : randomUUID();
        if (req.method === 'POST') {
          requireOrgAdmin(session);
        } else {
          requireManagesLocation(db, session, id);
        }
        const body = await readJsonBody(req);
        const name = cleanText(body.name, '地点名称', 80, true);
        const shortName = cleanText(body.shortName, '地点简称', 30) || name.slice(0, 12);
        const seatPrefix = cleanText(body.seatPrefix, '工位前缀', 16).toUpperCase().replace(/[^A-Z0-9_-]/g, '');
        const address = cleanText(body.address, '详细地址', 300);
        const latitude = cleanNumber(Number(body.latitude), '纬度', -90, 90);
        const longitude = cleanNumber(Number(body.longitude), '经度', -180, 180);
        const radius = cleanNumber(Number(body.radius), '有效围栏半径（米）', 10, 5000);
        const coordinateSystem = body.coordinateSystem === 'wgs84' ? 'wgs84' : 'gcj02';
        const indoorTolerant = cleanBoolean(body.indoorTolerant, '室内GPS宽容', true);
        const color = /^#[0-9a-f]{6}$/i.test(body.color || '') ? body.color.toLowerCase() : '#3370ff';
        const allowedIps = body.allowedIps !== undefined ? cleanText(body.allowedIps, '信任网络出口IP/网段', 500) : undefined;
        const eggUnitRmb = body.eggUnitRmb !== undefined ? cleanNumber(Number(body.eggUnitRmb), '每日满8h灵石上限', 0, 1000) : undefined;
        const nowIso = new Date(nowMs).toISOString();

        return withTransaction(db, () => {
          if (req.method === 'PATCH') {
            const prev = db.prepare('SELECT * FROM locations WHERE id = ? AND archived = 0').get(id);
            assert(Boolean(prev), '工作基地不存在', 404);
            const nextEggUnit = isOrgAdmin(session) && eggUnitRmb !== undefined ? eggUnitRmb : Number(prev.egg_unit_rmb ?? 50);
            const nextAllowedIps = allowedIps !== undefined ? allowedIps : (prev.allowed_ips || '');
            db.prepare(`
              UPDATE locations SET name = ?, short_name = ?, seat_prefix = ?, address = ?, latitude = ?, longitude = ?, radius = ?,
                coordinate_system = ?, indoor_tolerant = ?, color = ?, egg_unit_rmb = ?, allowed_ips = ?, updated_at = ?
              WHERE id = ?
            `).run(name, shortName, seatPrefix, address, latitude, longitude, radius, coordinateSystem, indoorTolerant ? 1 : 0, color, nextEggUnit, nextAllowedIps, nowIso, id);
          } else {
            db.prepare(`
              INSERT INTO locations(id, name, short_name, seat_prefix, address, latitude, longitude, radius, coordinate_system, indoor_tolerant, color, layout_json, egg_unit_rmb, allowed_ips, archived, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, 0, ?, ?)
            `).run(id, name, shortName, seatPrefix, address, latitude, longitude, radius, coordinateSystem, indoorTolerant ? 1 : 0, color, eggUnitRmb ?? 50, allowedIps || '', nowIso, nowIso);
          }
          if (isOrgAdmin(session) && Array.isArray(body.adminIds)) {
            const uniqueAdmins = [...new Set(body.adminIds.filter(Boolean))];
            db.prepare('DELETE FROM location_admins WHERE location_id = ?').run(id);
            for (const uid of uniqueAdmins) {
              const cand = db.prepare('SELECT id, role FROM users WHERE id = ? AND active = 1').get(uid);
              assert(Boolean(cand), '包含无效的基地管理员');
              const isGrpAdmin = cand.role === 'group_admin' || Boolean(db.prepare('SELECT 1 FROM group_admins WHERE user_id = ? LIMIT 1').get(uid));
              assert(isGrpAdmin || cand.role === 'org_admin', '基地管理员须先设为小组管理员（分组负责人）');
              db.prepare('INSERT INTO location_admins(location_id, user_id) VALUES (?, ?)').run(id, uid);
            }
          }
          writeAuditLog(db, {
            actorId: session.userId,
            actorName: session.name,
            action: req.method === 'PATCH' ? 'location.update' : 'location.create',
            targetType: 'location',
            targetId: id,
            summary: `${req.method === 'PATCH' ? '编辑' : '新增'}工作基地：${name}（前缀 ${seatPrefix || '无'}，半径 ${radius}m）`,
          });
          return json(200, { id });
        });
      }

      if (locMatch?.[1] && req.method === 'DELETE') {
        requireOrgAdmin(session);
        const id = decodeURIComponent(locMatch[1]);
        const loc = db.prepare('SELECT * FROM locations WHERE id = ? AND archived = 0').get(id);
        assert(Boolean(loc), '工作基地不存在', 404);
        const hasDesks = db.prepare('SELECT COUNT(*) AS c FROM workstations WHERE location_id = ? AND active = 1').get(id).c;
        assert(hasDesks === 0, '该地点下仍有未移除的工位，请先清理工位后再删除地点', 409);
        db.prepare('UPDATE locations SET archived = 1, updated_at = ? WHERE id = ?').run(new Date(nowMs).toISOString(), id);
        return json(200, { ok: true });
      }

      if (url.pathname === '/api/maps/config' && req.method === 'GET') {
        requireLocationAdmin(session);
        assert(Boolean(config.amapKey && config.amapSecurityCode), '高德地图尚未配置', 503);
        return json(200, { key: config.amapKey });
      }

      if (url.pathname.startsWith('/_AMapService/')) {
        requireLocationAdmin(session);
        assert(req.method === 'GET', '地图服务仅支持读取', 405);
        assert(Boolean(config.amapKey && config.amapSecurityCode), '高德地图尚未配置', 503);
        const subPath = url.pathname.slice('/_AMapService'.length);
        const targets = { '/v4/map/styles': 'https://webapi.amap.com', '/v3/place/text': 'https://restapi.amap.com' };
        assert(Boolean(targets[subPath]) && url.search.length <= 4096, '不支持的地图请求', 400);
        const cb = url.searchParams.get('callback');
        if (cb) assert(/^[a-zA-Z_$][\w$.]{0,100}$/.test(cb), '无效的地图回调', 400);
        const target = new URL(subPath, targets[subPath]);
        target.search = url.search;
        target.searchParams.set('key', config.amapKey);
        target.searchParams.set('jscode', config.amapSecurityCode);
        const upstream = await fetch(target, { headers: { Referer: `${origin}/` }, redirect: 'error', signal: AbortSignal.timeout(10_000) });
        assert(upstream.ok, '高德地图服务暂时不可用', 502);
        const text = (await upstream.text()).replaceAll(config.amapSecurityCode, '[redacted]');
        res.writeHead(200, { 'Content-Type': cb ? 'text/javascript; charset=utf-8' : 'application/json; charset=utf-8' });
        return res.end(text);
      }

      // ============ Workstations & Live Shared-Desk Board ============
      if (url.pathname === '/api/workstations' && req.method === 'GET') {
        requireAuth(session);
        assert(isManager(session) || isLocationAdmin(session), '无权查看工位信息', 403);
        const locationId = url.searchParams.get('locationId') || '';
        return json(200, { workstations: listWorkstations(db, { locationId }) });
      }

      if (url.pathname === '/api/workstations/batch' && req.method === 'POST') {
        const body = await readJsonBody(req);
        requireManagesLocation(db, session, body.locationId);
        return json(200, batchCreateWorkstations(db, session, body));
      }

      if (url.pathname === '/api/workstations/board' && req.method === 'GET') {
        requireAuth(session);
        assert(isManager(session) || isLocationAdmin(session), '无权查看工位看板', 403);
        const locationId = url.searchParams.get('locationId') || '';
        const date = url.searchParams.get('date') || clockParts(new Date(nowMs)).date;
        const period = url.searchParams.get('period') || (clockParts(new Date(nowMs)).minutes < 13 * 60 ? 'am' : 'pm');
        const managedUserIds = isOrgAdmin(session)
          ? null
          : new Set(getVisibleUsers(db, session, { includeSelf: false }).map(u => u.id));
        return json(200, buildWorkstationBoard(db, { locationId, date, period, managedUserIds }, new Date(nowMs)));
      }

      if (url.pathname === '/api/workstations/bookings' && req.method === 'POST') {
        requireAuth(session);
        assert(isManager(session) || isLocationAdmin(session), '无权操作工位认领', 403);
        const body = await readJsonBody(req);
        const targetUserId = body.userId || session.userId;
        assert(Boolean(targetUserId), '当前账号未绑定员工档案', 400);
        return json(200, { booking: createWorkstationBooking(db, session, targetUserId, body) });
      }

      const bookingDelMatch = url.pathname.match(/^\/api\/workstations\/bookings\/([^/]+)$/);
      if (bookingDelMatch && req.method === 'DELETE') {
        requireAuth(session);
        assert(isManager(session) || isLocationAdmin(session), '无权操作工位认领', 403);
        return json(200, cancelWorkstationBooking(db, session, decodeURIComponent(bookingDelMatch[1]), true));
      }

      const wsMatch = url.pathname.match(/^\/api\/workstations(?:\/([^/]+))?$/);
      if (wsMatch && ((req.method === 'POST' && !wsMatch[1]) || (req.method === 'PATCH' && wsMatch[1]))) {
        const id = wsMatch[1] ? decodeURIComponent(wsMatch[1]) : null;
        const body = await readJsonBody(req);
        if (id) {
          const existing = db.prepare('SELECT location_id FROM workstations WHERE id = ?').get(id);
          assert(Boolean(existing), '工位不存在', 404);
          requireManagesLocation(db, session, existing.location_id);
          if (body.locationId && body.locationId !== existing.location_id) {
            requireManagesLocation(db, session, body.locationId);
          }
        } else {
          requireManagesLocation(db, session, body.locationId);
        }
        return json(200, { workstation: saveWorkstation(db, session, id, body) });
      }

      if (wsMatch?.[1] && req.method === 'DELETE') {
        const id = decodeURIComponent(wsMatch[1]);
        const existing = db.prepare('SELECT location_id FROM workstations WHERE id = ?').get(id);
        assert(Boolean(existing), '工位不存在', 404);
        requireManagesLocation(db, session, existing.location_id);
        return json(200, deleteWorkstation(db, session, id));
      }

      // ============ Attendance Groups ============
      if (url.pathname === '/api/groups' && req.method === 'GET') {
        requireAuth(session);
        const allGroups = db.prepare('SELECT * FROM attendance_groups ORDER BY created_at ASC').all();
        const visibleGroups = isOrgAdmin(session)
          ? allGroups
          : session.role === 'group_admin'
            ? allGroups.filter(g => session.managedGroupIds.includes(g.id))
            : allGroups.filter(g => g.id === session.groupId);
        const admins = db.prepare(`
          SELECT ga.group_id, u.id, u.name FROM group_admins ga JOIN users u ON u.id = ga.user_id WHERE u.active = 1
        `).all();
        const counts = new Map(
          db.prepare('SELECT group_id, COUNT(*) AS c FROM users WHERE active = 1 GROUP BY group_id').all().map(r => [r.group_id, r.c]),
        );
        return json(200, {
          groups: visibleGroups.map(g => ({
            id: g.id,
            name: g.name,
            description: g.description,
            classExemptMode: g.class_exempt_mode,
            spotCheckProb: Number(g.spot_check_prob || 0),
            spotCheckWindowMin: Number(g.spot_check_window_min || 15),
            memberCount: counts.get(g.id) || 0,
            admins: admins.filter(a => a.group_id === g.id).map(a => ({ id: a.id, name: a.name })),
            adminIds: admins.filter(a => a.group_id === g.id).map(a => a.id),
          })),
        });
      }

      const groupMatch = url.pathname.match(/^\/api\/groups(?:\/([^/]+))?$/);
      if (groupMatch && ((req.method === 'POST' && !groupMatch[1]) || (req.method === 'PATCH' && groupMatch[1]))) {
        requireOrgAdmin(session);
        const body = await readJsonBody(req);
        const name = cleanText(body.name, '分组名称', 80, true);
        const description = cleanText(body.description, '说明', 200);
        const classExemptMode = ['any_overlap', 'full_overlap', 'none'].includes(body.classExemptMode) ? body.classExemptMode : 'any_overlap';
        const spotCheckProb = body.spotCheckProb !== undefined ? Math.round(cleanNumber(Number(body.spotCheckProb), '随机抽查概率', 0, 100)) : 0;
        const spotCheckWindowMin = body.spotCheckWindowMin !== undefined ? Math.round(cleanNumber(Number(body.spotCheckWindowMin), '抽查响应窗口（分钟）', 5, 60)) : 15;
        const adminIds = Array.isArray(body.adminIds) ? [...new Set(body.adminIds.filter(Boolean))] : [];
        const id = groupMatch[1] ? decodeURIComponent(groupMatch[1]) : randomUUID();
        const nowIso = new Date(nowMs).toISOString();

        return withTransaction(db, () => {
          const dup = db.prepare('SELECT id FROM attendance_groups WHERE name = ? AND id != ?').get(name, id);
          assert(!dup, '分组名称已存在', 409);
          if (req.method === 'PATCH') {
            assert(Boolean(db.prepare('SELECT id FROM attendance_groups WHERE id = ?').get(id)), '管理分组不存在', 404);
            db.prepare('UPDATE attendance_groups SET name = ?, description = ?, class_exempt_mode = ?, spot_check_prob = ?, spot_check_window_min = ?, updated_at = ? WHERE id = ?')
              .run(name, description, classExemptMode, spotCheckProb, spotCheckWindowMin, nowIso, id);
          } else {
            db.prepare('INSERT INTO attendance_groups(id, name, description, class_exempt_mode, spot_check_prob, spot_check_window_min, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
              .run(id, name, description, classExemptMode, spotCheckProb, spotCheckWindowMin, nowIso, nowIso);
          }
          db.prepare('DELETE FROM group_admins WHERE group_id = ?').run(id);
          for (const uid of adminIds) {
            assert(Boolean(db.prepare('SELECT id FROM users WHERE id = ? AND active = 1').get(uid)), '包含无效的分组负责人');
            db.prepare('INSERT INTO group_admins(group_id, user_id) VALUES (?, ?)').run(id, uid);
            db.prepare("UPDATE users SET role = CASE WHEN role = 'user' THEN 'group_admin' ELSE role END WHERE id = ?").run(uid);
          }
          return json(200, { id });
        });
      }

      if (groupMatch?.[1] && req.method === 'DELETE') {
        requireOrgAdmin(session);
        const id = decodeURIComponent(groupMatch[1]);
        assert(Boolean(db.prepare('SELECT id FROM attendance_groups WHERE id = ?').get(id)), '管理分组不存在', 404);
        const members = db.prepare('SELECT COUNT(*) AS c FROM users WHERE group_id = ? AND active = 1').get(id).c;
        assert(members === 0, '该分组仍有成员，请先转移成员后再删除', 409);
        db.prepare('DELETE FROM schedule_rules WHERE scope_type = \'group\' AND scope_id = ?').run(id);
        db.prepare('DELETE FROM attendance_groups WHERE id = ?').run(id);
        return json(200, { ok: true });
      }

      // ============ Shift Templates, Schedule Rules, Holidays, Overrides, Matrix ============
      if (url.pathname === '/api/shift-templates' && req.method === 'GET') {
        requireManager(session);
        const rows = db.prepare('SELECT * FROM shift_templates ORDER BY created_at ASC').all();
        return json(200, {
          templates: rows.map(r => ({ id: r.id, name: r.name, segments: JSON.parse(r.segments_json), note: r.note })),
        });
      }

      const tplMatch = url.pathname.match(/^\/api\/shift-templates(?:\/([^/]+))?$/);
      if (tplMatch && ((req.method === 'POST' && !tplMatch[1]) || (req.method === 'PATCH' && tplMatch[1]))) {
        requireManager(session);
        const body = await readJsonBody(req);
        const name = cleanText(body.name, '班次名称', 80, true);
        const note = cleanText(body.note, '备注', 300);
        const segments = validateSegments(body.segments, db, { allowPrimaryMode: true });
        const id = tplMatch[1] ? decodeURIComponent(tplMatch[1]) : randomUUID();
        const nowIso = new Date(nowMs).toISOString();
        const dup = db.prepare('SELECT id FROM shift_templates WHERE name = ? AND id != ?').get(name, id);
        assert(!dup, '班次名称已存在', 409);
        if (req.method === 'PATCH') {
          assert(Boolean(db.prepare('SELECT id FROM shift_templates WHERE id = ?').get(id)), '班次模板不存在', 404);
          db.prepare('UPDATE shift_templates SET name = ?, segments_json = ?, note = ?, updated_at = ? WHERE id = ?')
            .run(name, JSON.stringify(segments), note, nowIso, id);
        } else {
          db.prepare('INSERT INTO shift_templates(id, name, segments_json, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
            .run(id, name, JSON.stringify(segments), note, nowIso, nowIso);
        }
        return json(200, { id });
      }

      if (tplMatch?.[1] && req.method === 'DELETE') {
        requireManager(session);
        db.prepare('DELETE FROM shift_templates WHERE id = ?').run(decodeURIComponent(tplMatch[1]));
        return json(200, { ok: true });
      }

      if (url.pathname === '/api/schedule-rules' && req.method === 'GET') {
        requireManager(session);
        const rows = db.prepare('SELECT * FROM schedule_rules ORDER BY scope_type ASC, created_at DESC').all();
        const filtered = rows.filter(r => {
          if (isOrgAdmin(session)) return true;
          if (r.scope_type === 'group') return managesGroup(session, r.scope_id);
          const u = db.prepare('SELECT group_id FROM users WHERE id = ?').get(r.scope_id);
          return u && managesGroup(session, u.group_id);
        });
        return json(200, {
          rules: filtered.map(r => ({
            id: r.id,
            scopeType: r.scope_type,
            scopeId: r.scope_id,
            name: r.name,
            weekdays: JSON.parse(r.weekdays_json),
            segments: JSON.parse(r.segments_json),
            effectiveFrom: r.effective_from,
            effectiveTo: r.effective_to,
            active: Boolean(r.active),
          })),
        });
      }

      const ruleMatch = url.pathname.match(/^\/api\/schedule-rules(?:\/([^/]+))?$/);
      if (ruleMatch && ((req.method === 'POST' && !ruleMatch[1]) || (req.method === 'PATCH' && ruleMatch[1]))) {
        requireManager(session);
        const input = validateRuleInput(await readJsonBody(req), db);
        if (input.scopeType === 'group') requireManagesGroup(db, session, input.scopeId);
        else {
          const u = db.prepare('SELECT group_id FROM users WHERE id = ?').get(input.scopeId);
          requireManagesGroup(db, session, u?.group_id);
        }
        const id = ruleMatch[1] ? decodeURIComponent(ruleMatch[1]) : randomUUID();
        const nowIso = new Date(nowMs).toISOString();
        if (req.method === 'PATCH') {
          assert(Boolean(db.prepare('SELECT id FROM schedule_rules WHERE id = ?').get(id)), '排班规则不存在', 404);
          db.prepare(`
            UPDATE schedule_rules SET scope_type = ?, scope_id = ?, name = ?, weekdays_json = ?, segments_json = ?,
              effective_from = ?, effective_to = ?, active = ?, updated_at = ?
            WHERE id = ?
          `).run(input.scopeType, input.scopeId, input.name, JSON.stringify(input.weekdays), JSON.stringify(input.segments), input.effectiveFrom, input.effectiveTo, input.active ? 1 : 0, nowIso, id);
        } else {
          db.prepare(`
            INSERT INTO schedule_rules(id, scope_type, scope_id, name, weekdays_json, segments_json, effective_from, effective_to, active, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(id, input.scopeType, input.scopeId, input.name, JSON.stringify(input.weekdays), JSON.stringify(input.segments), input.effectiveFrom, input.effectiveTo, input.active ? 1 : 0, nowIso, nowIso);
        }
        return json(200, { id });
      }

      if (ruleMatch?.[1] && req.method === 'DELETE') {
        requireManager(session);
        const id = decodeURIComponent(ruleMatch[1]);
        const rule = db.prepare('SELECT * FROM schedule_rules WHERE id = ?').get(id);
        assert(Boolean(rule), '排班规则不存在', 404);
        if (rule.scope_type === 'group') requireManagesGroup(db, session, rule.scope_id);
        db.prepare('DELETE FROM schedule_rules WHERE id = ?').run(id);
        return json(200, { ok: true });
      }

      if (url.pathname === '/api/holidays' && req.method === 'GET') {
        requireAuth(session);
        return json(200, { holidays: db.prepare('SELECT * FROM holidays ORDER BY date ASC').all() });
      }

      if (url.pathname === '/api/holidays' && req.method === 'POST') {
        requireOrgAdmin(session);
        const body = await readJsonBody(req);
        const date = cleanText(body.date, '日期', 20, true);
        assert(validDate(date), '日期格式须为 YYYY-MM-DD');
        const name = cleanText(body.name, '节假日名称', 60, true);
        const kind = body.kind === 'workday' ? 'workday' : 'holiday';
        db.prepare(`
          INSERT INTO holidays(date, name, kind, created_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(date) DO UPDATE SET name = excluded.name, kind = excluded.kind
        `).run(date, name, kind, new Date(nowMs).toISOString());
        return json(200, { ok: true });
      }

      const holMatch = url.pathname.match(/^\/api\/holidays\/(\d{4}-\d{2}-\d{2})$/);
      if (holMatch && req.method === 'DELETE') {
        requireOrgAdmin(session);
        db.prepare('DELETE FROM holidays WHERE date = ?').run(holMatch[1]);
        return json(200, { ok: true });
      }

      if (url.pathname === '/api/schedule-overrides' && req.method === 'POST') {
        requireManager(session);
        const body = await readJsonBody(req);
        const ids = Array.isArray(body.userIds) ? body.userIds : body.userId ? [body.userId] : [];
        for (const uid of ids) {
          const u = db.prepare('SELECT group_id FROM users WHERE id = ? AND active = 1').get(uid);
          assert(Boolean(u), '包含无效成员');
          if (!isOrgAdmin(session)) requireManagesGroup(db, session, u.group_id);
        }
        const result = upsertScheduleOverrides(db, body);
        return json(200, result);
      }

      const overrideDelMatch = url.pathname.match(/^\/api\/schedule-overrides\/([^/]+)\/(\d{4}-\d{2}-\d{2})$/);
      if (overrideDelMatch && req.method === 'DELETE') {
        requireManager(session);
        const uid = decodeURIComponent(overrideDelMatch[1]);
        const u = db.prepare('SELECT group_id FROM users WHERE id = ?').get(uid);
        if (u && !isOrgAdmin(session)) requireManagesGroup(db, session, u.group_id);
        db.prepare('DELETE FROM schedule_overrides WHERE user_id = ? AND date = ?').run(uid, overrideDelMatch[2]);
        return json(200, { ok: true });
      }

      if (url.pathname === '/api/schedules/matrix' && req.method === 'GET') {
        requireAuth(session);
        const today = clockParts(new Date(nowMs)).date;
        const from = url.searchParams.get('from') || today;
        const to = url.searchParams.get('to') || addDays(from, 6);
        const users = getVisibleUsers(db, session, {
          includeSelf: false,
          groupId: url.searchParams.get('groupId') || '',
          search: url.searchParams.get('search') || '',
        });
        const matrix = resolveScheduleMatrix(db, users, from, to);
        return json(200, {
          ...matrix,
          users: users.map(u => ({
            id: u.id,
            name: u.name,
            employeeNo: u.employee_no,
            memberType: u.member_type,
            groupId: u.group_id,
            departmentPath: u.department_path,
            exemptAttendance: Boolean(u.exempt_attendance),
          })),
        });
      }

      // ============ Check-in (Today + Submit + Preview + Quick Punch) ============
      if (url.pathname === '/api/checkin/today' && req.method === 'GET') {
        requireAuth(session);
        const targetUserId = config.mode === 'demo' && url.searchParams.get('userId') ? url.searchParams.get('userId') : session.userId;
        assert(Boolean(targetUserId), '当前账号未绑定员工档案，请联系管理员从飞书通讯录导入', 404);
        const user = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(targetUserId);
        assert(Boolean(user), '员工档案不存在', 404);

        const nowDate = new Date(nowMs);
        const today = clockParts(nowDate).date;
        const ctx = loadScheduleContext(db, [user.id], today, today);
        const daySchedule = resolveUserDaySchedule(user, today, ctx);
        const { recordsMap, correctionsMap } = loadRecordsAndCorrections(db, [user.id], today, today);
        const nodes = evaluateUserDayNodes(user, daySchedule, recordsMap, correctionsMap, nowDate);
        const workstations = getUserWorkstations(db, user.id);
        const todayBookings = db.prepare(`
          SELECT b.*, w.code, w.building_room, l.name AS location_name
          FROM workstation_bookings b
          JOIN workstations w ON w.id = b.workstation_id
          JOIN locations l ON l.id = w.location_id
          WHERE b.user_id = ? AND b.date = ?
        `).all(user.id, today);

        const eggSummary = buildUserEggSummary(db, user, nowDate);
        const companionStats = buildBaseCompanionStats(db, user, nodes, nowDate);
        const pendingSpotChecks = getUserPendingSpotChecks(db, user.id, nowDate);

        const effectiveExempt = isEffectivelyExempt(user, ctx.groupsById);
        return json(200, {
          today,
          now: nowDate.toISOString(),
          user: {
            id: user.id,
            name: user.name,
            employeeNo: user.employee_no,
            memberType: user.member_type,
            exemptAttendance: effectiveExempt,
            exemptReason: user.exempt_reason || (effectiveExempt ? '教师组自动免签' : ''),
          },
          workstations,
          todayBookings,
          schedule: daySchedule,
          nodes,
          eggSummary,
          companionStats,
          pendingSpotChecks,
        });
      }

      if (url.pathname === '/api/me/focus-status' && req.method === 'PUT') {
        requireAuth(session);
        const body = await readJsonBody(req);
        const targetUserId = config.mode === 'demo' && body.userId ? body.userId : session.userId;
        assert(Boolean(targetUserId), '当前账号未绑定员工档案', 403);
        const focusStatus = cleanText(body.focusStatus || '', '专注状态', 12);
        const today = clockParts(new Date(nowMs)).date;
        const nowIso = new Date(nowMs).toISOString();
        db.prepare('UPDATE users SET focus_status = ?, focus_status_date = ?, updated_at = ? WHERE id = ?')
          .run(focusStatus, focusStatus ? today : '', nowIso, targetUserId);
        return json(200, { focusStatus });
      }

      if (url.pathname === '/api/reminders/punch' && req.method === 'GET') {
        requireAuth(session);
        const key = url.searchParams.get('key') || '';
        const row = db.prepare("SELECT * FROM reminder_deliveries WHERE key = ? AND open_id = ? AND type = 'checkin' AND status = 'sent'")
          .get(key, session.openId);
        assert(Boolean(row), '这张提醒卡片不可用，请打开应用签到/签退', 404);
        const meta = JSON.parse(row.meta_json || '{}');
        const user = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(session.userId);
        assert(Boolean(user), '成员不存在', 404);
        const ctx = loadScheduleContext(db, [user.id], meta.date, meta.date);
        const daySchedule = resolveUserDaySchedule(user, meta.date, ctx);
        const { recordsMap, correctionsMap } = loadRecordsAndCorrections(db, [user.id], meta.date, meta.date);
        const nodes = evaluateUserDayNodes(user, daySchedule, recordsMap, correctionsMap, new Date(nowMs));
        const node = nodes.find(n => n.segmentIndex === meta.segmentIndex && n.kind === meta.kind);
        assert(Boolean(node), '排班已变动，请打开应用查看最新安排', 409);
        return json(200, { date: meta.date, node, record: node.record });
      }

      if (['/api/checkin', '/api/checkin/preview'].includes(url.pathname) && req.method === 'POST') {
        requireAuth(session);
        const preview = url.pathname.endsWith('/preview');
        if (preview) assert(config.mode === 'demo', '规则试算仅在本地演示开放', 403);
        const body = await readJsonBody(req);

        let targetUserId = config.mode === 'demo' && body.userId ? body.userId : session.userId;
        let date = body.date || clockParts(new Date(nowMs)).date;
        let segmentIndex = Number(body.segmentIndex);
        let kind = body.kind;

        if (body.reminderKey && !preview) {
          const row = db.prepare("SELECT * FROM reminder_deliveries WHERE key = ? AND open_id = ? AND type = 'checkin' AND status = 'sent'")
            .get(body.reminderKey, session.openId);
          assert(Boolean(row), '这张提醒卡片已失效', 404);
          const meta = JSON.parse(row.meta_json || '{}');
          date = meta.date;
          segmentIndex = meta.segmentIndex;
          kind = meta.kind;
          targetUserId = session.userId;
        }

        assert(Boolean(targetUserId), '当前账号未绑定员工档案', 403);
        const punchNow = preview && body.timestamp ? new Date(body.timestamp) : new Date(nowMs);
        const result = submitPunch(db, {
          userId: targetUserId,
          date,
          segmentIndex,
          kind,
          locationInput: body,
          source: config.mode,
          clientIp: extractClientIp(req),
          networkType: typeof body.networkType === 'string' ? body.networkType : '',
          preview,
          now: punchNow,
        });
        if (!preview) {
          void reminders.syncCompletedCard(targetUserId, date, segmentIndex, kind).catch(() => {});
        }
        return json(200, result);
      }

      // ============ In-Seat Spot Checks ============
      if (url.pathname === '/api/spot-checks' && req.method === 'GET') {
        requireAuth(session);
        const visibleList = getVisibleUsers(db, session);
        const visibleIds = new Set(visibleList.map(u => u.id));
        const checks = listSpotChecks(db, {
          visibleUserIds: visibleIds,
          date: url.searchParams.get('date') || '',
          status: url.searchParams.get('status') || '',
        });
        const nowDate = new Date(nowMs);
        const trustMap = {};
        if (isManager(session)) {
          for (const u of visibleList) {
            trustMap[u.id] = computeUserTrustProfile(db, u.id, nowDate);
          }
        }
        return json(200, { spotChecks: checks, trustMap });
      }

      if (url.pathname === '/api/spot-checks/trigger' && req.method === 'POST') {
        requireManager(session);
        const body = await readJsonBody(req);
        const targetUserId = cleanText(body.userId, '成员', 100, true);
        const target = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(targetUserId);
        assert(Boolean(target), '成员不存在', 404);
        if (!isOrgAdmin(session)) requireManagesGroup(db, session, target.group_id);
        const nowDate = new Date(nowMs);
        const today = clockParts(nowDate).date;
        const ctx = loadScheduleContext(db, [target.id], today, today);
        const daySchedule = resolveUserDaySchedule(target, today, ctx);
        const segIdx = body.segmentIndex !== undefined
          ? Number(body.segmentIndex)
          : (daySchedule.segments.find(s => clockParts(nowDate).minutes <= timeToMinutes(s.end))?.segmentIndex ?? daySchedule.segments[0]?.segmentIndex ?? 0);
        const seg = daySchedule.segments[segIdx] || daySchedule.segments[0] || null;
        const windowMin = body.windowMin !== undefined ? Number(body.windowMin) : 15;
        const sc = await triggerSpotCheck(db, {
          config,
          sendCard,
          actor: session,
          user: target,
          date: today,
          segmentIndex: segIdx,
          segment: seg,
          windowMin,
          triggerMode: 'manual',
          now: nowDate,
        });
        return json(200, { spotCheck: sc });
      }

      const spotConfirmMatch = url.pathname.match(/^\/api\/spot-checks\/([^/]+)\/confirm$/);
      if (spotConfirmMatch && req.method === 'POST') {
        requireAuth(session);
        const body = await readJsonBody(req);
        const targetUserId = config.mode === 'demo' && body.userId ? body.userId : session.userId;
        assert(Boolean(targetUserId), '当前账号未绑定员工档案', 403);
        const sc = await confirmSpotCheck(db, {
          config,
          updateCard,
          userId: targetUserId,
          spotCheckId: decodeURIComponent(spotConfirmMatch[1]),
          locationPayload: body,
          clientIp: extractClientIp(req),
          networkType: typeof body.networkType === 'string' ? body.networkType : '',
          now: new Date(nowMs),
        });
        return json(200, { spotCheck: sc });
      }

      const spotReviewMatch = url.pathname.match(/^\/api\/spot-checks\/([^/]+)\/review$/);
      if (spotReviewMatch && req.method === 'POST') {
        requireManager(session);
        const id = decodeURIComponent(spotReviewMatch[1]);
        const row = db.prepare('SELECT user_id FROM spot_checks WHERE id = ?').get(id);
        assert(Boolean(row), '抽查记录不存在', 404);
        const target = db.prepare('SELECT group_id FROM users WHERE id = ?').get(row.user_id);
        if (target && !isOrgAdmin(session)) requireManagesGroup(db, session, target.group_id);
        const body = await readJsonBody(req);
        const sc = reviewSpotCheck(db, { actor: session, spotCheckId: id, action: body.action, note: body.note });
        return json(200, { spotCheck: sc });
      }

      // ============ Corrections & Manual Admin Fixes ============
      if (url.pathname === '/api/corrections' && req.method === 'GET') {
        requireAuth(session);
        const statusFilter = url.searchParams.get('status') || '';
        const visibleUsers = new Set(getVisibleUsers(db, session).map(u => u.id));
        const rows = db.prepare(`
          SELECT c.*, u.name AS user_name, u.employee_no, u.member_type, u.group_id, r.name AS reviewer_name
          FROM correction_requests c
          JOIN users u ON u.id = c.user_id
          LEFT JOIN users r ON r.id = c.reviewer_id
          ${statusFilter ? 'WHERE c.status = ?' : ''}
          ORDER BY CASE WHEN c.status = 'pending' THEN 0 ELSE 1 END, c.created_at DESC
          LIMIT 200
        `).all(...(statusFilter ? [statusFilter] : [])).filter(c => visibleUsers.has(c.user_id));

        return json(200, {
          corrections: rows.map(c => ({
            id: c.id,
            userId: c.user_id,
            userName: c.user_name,
            employeeNo: c.employee_no || '',
            memberType: c.member_type || 'phd',
            date: c.date,
            segmentIndex: c.segment_index,
            kind: c.kind,
            originalStatus: c.original_status,
            reasonType: c.reason_type,
            reasonLabel: CORRECTION_REASONS[c.reason_type] || c.reason_type,
            reasonDetail: c.reason_detail,
            requestedTime: c.requested_time,
            locationId: c.location_id,
            locationName: c.location_name,
            workstationLabel: c.workstation_label,
            status: c.status,
            usedCoupon: Boolean(c.used_coupon),
            reviewerName: c.reviewer_name || '',
            reviewNote: c.review_note || '',
            reviewedAt: c.reviewed_at,
            createdAt: c.created_at,
            canReview: isManager(session) && (isOrgAdmin(session) || managesGroup(session, c.group_id)),
          })),
        });
      }

      if (url.pathname === '/api/corrections' && req.method === 'POST') {
        requireAuth(session);
        const body = await readJsonBody(req);
        const uid = config.mode === 'demo' && body.userId ? body.userId : session.userId;
        assert(Boolean(uid), '当前账号未绑定员工档案', 403);
        const applicant = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(uid);
        assert(Boolean(applicant), '成员不存在', 404);
        const created = createCorrectionRequest(db, applicant, body, new Date(nowMs));
        if (created.status === 'pending') {
          void reminders.notifyCorrectionSubmitted(created, applicant).catch(() => {});
        }
        return json(200, { correction: created });
      }

      const corrReviewMatch = url.pathname.match(/^\/api\/corrections\/([^/]+)\/review$/);
      if (corrReviewMatch && req.method === 'POST') {
        requireManager(session);
        const reqId = decodeURIComponent(corrReviewMatch[1]);
        const row = db.prepare('SELECT c.*, u.group_id FROM correction_requests c JOIN users u ON u.id = c.user_id WHERE c.id = ?').get(reqId);
        assert(Boolean(row), '补签申诉不存在', 404);
        if (!isOrgAdmin(session)) requireManagesGroup(db, session, row.group_id);
        const updated = reviewCorrectionRequest(db, session, reqId, await readJsonBody(req), new Date(nowMs));
        return json(200, { correction: updated });
      }

      if (url.pathname === '/api/attendance/manual-correct' && req.method === 'POST') {
        requireManager(session);
        const body = await readJsonBody(req);
        const target = db.prepare('SELECT group_id FROM users WHERE id = ?').get(body.userId);
        assert(Boolean(target), '成员不存在', 404);
        if (!isOrgAdmin(session)) requireManagesGroup(db, session, target.group_id);
        return json(200, adminDirectCorrect(db, session, body, new Date(nowMs)));
      }

      // ============ Spirit Stone Withdrawals (Next Month 1st Cash-Out) ============
      if (url.pathname === '/api/withdrawals' && req.method === 'GET') {
        requireAuth(session);
        const nowDate = new Date(nowMs);
        const month = url.searchParams.get('month') || clockParts(nowDate).date.slice(0, 7);
        const visibleUsers = getVisibleUsers(db, session);
        return json(200, {
          month,
          withdrawals: listMonthWithdrawals(db, visibleUsers.map(u => u.id), month),
        });
      }

      if (url.pathname === '/api/withdrawals/request' && req.method === 'POST') {
        requireAuth(session);
        const body = await readJsonBody(req);
        const uid = config.mode === 'demo' && body.userId ? body.userId : session.userId;
        assert(Boolean(uid), '当前账号未绑定员工档案', 403);
        const applicant = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(uid);
        assert(Boolean(applicant), '成员不存在', 404);
        const withdrawal = requestMonthlyWithdrawal(db, applicant, body.month, new Date(nowMs));
        return json(200, { withdrawal });
      }

      if (url.pathname === '/api/withdrawals/mark-paid' && req.method === 'POST') {
        requireManager(session);
        const body = await readJsonBody(req);
        const target = db.prepare('SELECT id, group_id FROM users WHERE id = ?').get(body.userId);
        assert(Boolean(target), '成员不存在', 404);
        if (!isOrgAdmin(session)) requireManagesGroup(db, session, target.group_id);
        const withdrawal = markWithdrawalPaid(db, session, body, new Date(nowMs));
        return json(200, { withdrawal });
      }

      // ============ Reports & CSV Export ============
      if (url.pathname === '/api/reports/calendar' && req.method === 'GET') {
        requireAuth(session);
        const nowDate = new Date(nowMs);
        const month = url.searchParams.get('month') || clockParts(nowDate).date.slice(0, 7);
        const reqUserId = url.searchParams.get('userId') || '';
        const targetId = isManager(session) && reqUserId ? reqUserId : session.userId;
        assert(Boolean(targetId), '当前账号未绑定员工档案', 404);
        const targetUser = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(targetId);
        assert(Boolean(targetUser), '成员不存在', 404);
        assert(canViewUser(session, targetUser), '无权查看该成员的签到月历', 403);
        return json(200, buildUserMonthlyCalendar(db, targetUser, month, nowDate));
      }

      if ((url.pathname === '/api/reports' || url.pathname === '/api/reports.csv' || url.pathname === '/api/reports/eggs.csv') && req.method === 'GET') {
        requireAuth(session);
        const today = clockParts(new Date(nowMs)).date;
        const from = url.searchParams.get('from') || `${today.slice(0, 7)}-01`;
        const to = url.searchParams.get('to') || today;
        const visibleUsers = getVisibleUsers(db, session, {
          includeSelf: false,
          groupId: url.searchParams.get('groupId') || '',
          researchGroup: url.searchParams.get('researchGroup') || '',
          advisorId: url.searchParams.get('advisorId') || '',
          memberType: url.searchParams.get('memberType') || '',
          search: url.searchParams.get('search') || '',
        });
        const targetUserId = url.searchParams.get('userId') || '';
        const scopedUsers = targetUserId ? visibleUsers.filter(u => u.id === targetUserId) : visibleUsers;
        const report = buildAttendanceReport(db, scopedUsers, {
          from,
          to,
          locationId: url.searchParams.get('locationId') || '',
          status: url.searchParams.get('status') || '',
        }, new Date(nowMs));

        if (url.pathname === '/api/reports/eggs.csv') {
          res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="egg-settlement-${from}_to_${to}.csv"`,
          });
          return res.end(formatEggsCsv(report));
        }
        if (url.pathname.endsWith('.csv')) {
          res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="attendance-report-${from}_to_${to}.csv"`,
          });
          return res.end(formatReportCsv(report));
        }
        return json(200, report);
      }

      // ============ Reminders ============
      if (url.pathname === '/api/reminders/preferences' && ['GET', 'PUT'].includes(req.method)) {
        requireAuth(session);
        assert(Boolean(session.userId), '当前账号未绑定员工档案', 400);
        if (req.method === 'PUT') {
          saveReminderPreferences(db, session.userId, session.role, await readJsonBody(req));
        }
        const history = db.prepare(`
          SELECT type, status, error, error_code AS errorCode, attempted_at AS attemptedAt, sent_at AS sentAt
          FROM reminder_deliveries WHERE open_id = ? ORDER BY attempted_at DESC LIMIT 15
        `).all(session.openId);
        return json(200, {
          enabled: config.remindersEnabled,
          preferences: getReminderPreferences(db, session.userId, session.role),
          history,
        });
      }

      if (url.pathname === '/api/reminders/test' && req.method === 'POST') {
        requireAuth(session);
        const user = db.prepare('SELECT * FROM users WHERE id = ?').get(session.userId);
        const result = await reminders.sendTest(user);
        return json(result.status === 'sent' ? 200 : 502, result);
      }

      // ============ Workflows (Feishu Leave / Overtime Approvals) ============
      if (url.pathname === '/api/workflows' && req.method === 'GET') {
        requireAuth(session);
        const visibleIds = new Set(getVisibleUsers(db, session).map(u => u.id));
        const allReqs = db.prepare('SELECT * FROM approval_requests ORDER BY updated_at DESC LIMIT 200').all();
        const archiveMap = new Map(db.prepare('SELECT business_key, content_hash FROM bitable_archive').all().map(r => [r.business_key, r.content_hash]));
        const visible = allReqs.filter(r => isOrgAdmin(session) || (r.user_id && visibleIds.has(r.user_id)) || r.open_id === session.openId);
        const locs = db.prepare('SELECT id, name, short_name FROM locations WHERE archived = 0 ORDER BY created_at ASC').all();

        return json(200, {
          enabled: config.workflows.enabled,
          definitions: Object.fromEntries(Object.entries(config.workflows.definitions).map(([kind, def]) => [
            kind,
            def.id ? { url: approvalLink(def.id, { form: true }), desktopUrl: approvalLink(def.id, { form: true, desktop: true }) } : null,
          ])),
          locations: locs.map(l => ({ id: l.id, name: l.name, shortName: l.short_name || l.name })),
          requests: visible.map(r => {
            const ranges = JSON.parse(r.ranges_json || '[]');
            const verified = JSON.parse(r.verifications_json || '[]');
            const calendars = JSON.parse(r.calendars_json || '[]');
            return {
              id: r.id,
              kind: r.kind,
              userId: r.user_id,
              userName: r.user_name || (r.user_id ? '' : '未导入成员（请同步通讯录）'),
              unmatched: !r.user_id,
              isOwn: r.open_id === session.openId,
              status: r.status,
              ranges,
              error: r.parse_error,
              verified,
              calendarStatus: r.calendar_wanted
                ? (calendars.length === ranges.length && calendars.every(c => c.invited) ? 'synced' : 'pending')
                : 'none',
              archiveStatus: archiveMap.has(`approval:${r.id}`) ? 'synced' : 'pending',
              nativeUrl: approvalLink(r.id),
              nativeDesktopUrl: approvalLink(r.id, { desktop: true }),
              updatedAt: r.updated_at,
            };
          }),
        });
      }

      const calMatch = url.pathname.match(/^\/api\/workflows\/([A-Za-z0-9_-]{1,100})\/calendar$/);
      if (calMatch && req.method === 'POST') {
        requireAuth(session);
        return json(202, await workflows.requestCalendarSync(calMatch[1], session.openId, await readJsonBody(req)));
      }

      if (url.pathname === '/api/workflows.csv' && req.method === 'GET') {
        requireAuth(session);
        const visibleIds = new Set(getVisibleUsers(db, session).map(u => u.id));
        const rows = db.prepare('SELECT * FROM approval_requests ORDER BY updated_at DESC').all()
          .filter(r => isOrgAdmin(session) || (r.user_id && visibleIds.has(r.user_id)) || r.open_id === session.openId);
        const usersMap = new Map(db.prepare('SELECT * FROM users').all().map(u => [u.id, u]));
        const cols = ['业务编号', '类型', '员工', '部门', '开始', '结束', '地点', '状态', '日历'];
        const csvLines = [cols, ...rows.map(r => {
          const f = formatApprovalArchiveFields(r, usersMap.get(r.user_id));
          return cols.map(c => f[c]);
        })];
        res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="attendance-requests.csv"' });
        return res.end('\ufeff' + csvLines.map(r => r.map(csvCell).join(',')).join('\r\n'));
      }

      // ============ Integration Status & Audit Logs ============
      if (url.pathname === '/api/integration/status' && req.method === 'GET') {
        requireOrgAdmin(session);
        const pendingJobs = db.prepare("SELECT COUNT(*) AS c FROM workflow_jobs WHERE status != 'done'").get().c;
        const archivedCount = db.prepare('SELECT COUNT(*) AS c FROM bitable_archive').get().c;
        const unmatchedApprovals = db.prepare('SELECT id, kind, status, open_id, updated_at FROM approval_requests WHERE user_id IS NULL').all();
        const unreachableUsers = db.prepare("SELECT id, name, department_path FROM users WHERE active = 1 AND app_reachable = 'out_of_scope'").all();
        const recentAudit = db.prepare('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 30').all();
        return json(200, {
          mode: config.mode,
          baseUrl: config.baseUrl,
          tenantKeyConfigured: Boolean(config.tenantKey),
          remindersEnabled: config.remindersEnabled,
          workflowsEnabled: config.workflows.enabled,
          widgetConfigured: Boolean(config.widgetOrigin),
          mapConfigured: Boolean(config.amapKey && config.amapSecurityCode),
          ledgerUrl: workflowLedgerUrl(config),
          directoryCapabilities: getMeta(db, 'feishu_directory_capabilities', null),
          lastDirectorySyncAt: getMeta(db, 'feishu_last_sync_at', null),
          subscriptions: getMeta(db, 'workflow_subscriptions', []),
          lastEventAt: getMeta(db, 'workflow_last_event_at', null),
          lastWorkflowError: getMeta(db, 'workflow_last_error', ''),
          pendingJobs,
          archivedCount,
          unmatchedApprovals,
          unreachableUsers,
          recentAudit,
        });
      }

      if (url.pathname === '/api/feishu/jsapi-config' && req.method === 'GET') {
        requireAuth(session);
        assert(config.mode === 'feishu', '请先配置飞书应用');
        const page = new URL(url.searchParams.get('url') || config.baseUrl);
        assert(page.origin === config.baseUrl && !page.username && !page.password, '只能签名当前应用域名', 403);
        page.hash = '';
        try { return json(200, await jsapiConfigFn({ url: page.href })); }
        catch { throw new AppError('飞书定位鉴权失败，请检查 H5 可信域名与应用权限', 502); }
      }

      if (url.pathname === '/api/location-timing' && req.method === 'POST') {
        requireAuth(session);
        await readJsonBody(req);
        return json(200, { ok: true });
      }

      if (url.pathname.startsWith('/api/')) {
        throw new AppError('接口不存在', 404);
      }

      // ============ Static Frontend Assets (Vite build or public fallback) ============
      assert(['GET', 'HEAD'].includes(req.method), '不支持的请求方法', 405);
      const safePath = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      assert(!safePath.includes('..'), '非法路径', 400);

      let filePath = '';
      if (safePath && existsSync(join(distDir, safePath)) && statSync(join(distDir, safePath)).isFile()) {
        filePath = join(distDir, safePath);
      } else if (safePath && existsSync(join(fallbackPublicDir, safePath)) && statSync(join(fallbackPublicDir, safePath)).isFile()) {
        filePath = join(fallbackPublicDir, safePath);
      } else if (existsSync(join(distDir, 'index.html'))) {
        filePath = join(distDir, 'index.html');
      }

      assert(Boolean(filePath), '前端资源尚未构建，请先执行 npm run build', 404);
      const ext = extname(filePath);
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      if (ext === '.html' && config.amapKey && session?.role === 'org_admin') {
        res.setHeader('Content-Security-Policy', baseCsp.replace("script-src 'self'", "script-src 'self' 'unsafe-eval' https://jsapi-service.amap.com"));
      }
      if (safePath.startsWith('assets/')) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(req.method === 'HEAD' ? undefined : readFileSync(filePath));
    } catch (error) {
      if (res.headersSent) return res.end();
      const status = error instanceof AppError ? error.status : 500;
      if (status === 500) {
        console.error(`[server-500] ${req.method} ${req.url}:`, error?.message || error?.name);
      }
      json(status, { error: status === 500 ? '服务暂时不可用，请稍后重试' : error.message });
    }
  });

  let reminderTimer = null;
  let workflowTimer = null;
  let wsClient = null;

  server.on('listening', () => {
    if (config.remindersEnabled) {
      const tick = () => reminders.run().catch(e => console.error('[reminders] tick failed:', e?.message));
      reminderTimer = setInterval(tick, 30_000);
      reminderTimer.unref();
      tick();
    }
    if (config.workflows.enabled && config.mode === 'feishu') {
      wsClient = workflows.startEvents();
      const tick = () => workflows.run().catch(e => console.error('[workflows] tick failed:', e?.message));
      workflowTimer = setInterval(tick, 10_000);
      workflowTimer.unref();
      tick();
    }
  });

  server.on('close', () => {
    if (reminderTimer) clearInterval(reminderTimer);
    if (workflowTimer) clearInterval(workflowTimer);
    wsClient?.close({ force: true });
    try { db.close(); } catch { /* ignore */ }
  });

  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;

  return { server, config, db, reminders, workflows };
}
