import { describeRewardHours, loadRewardHours, setRewardHours } from './services/reward-hours.mjs';
import { hasCampusRule } from './services/campus.mjs';
import { buildSeatMap } from './services/seat-map.mjs';
import http from 'node:http';
import { getTerms, updateTerms, displayTerms } from './services/terms.mjs';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { loadConfig, PROJECT_ROOT, TIMEZONE } from './config.mjs';
import { openDatabase, withTransaction, getMeta, writeAuditLog, IMU_CLASS_SLOTS } from './db/index.mjs';
import { AppError, assert, assertObject, cleanText, cleanNumber, cleanBoolean } from './services/errors.mjs';
import { clockParts, validDate, addDays, timeToMinutes } from './services/geo.mjs';
import {
  resolveSession, isOrgAdmin, isTeacherApprover, isManager, isLocationAdmin, managesGroup, managesLocation, canViewUser,
  requireAuth, requireOrgAdmin, requireManager, requireLocationAdmin, requireManagesGroup, requireManagesLocation,
} from './services/access.mjs';
import {
  listWorkstations, saveWorkstation, batchCreateWorkstations, deleteWorkstation,
  setUserWorkstations, getUserWorkstations,
  createWorkstationBooking, cancelWorkstationBooking, buildWorkstationBoard,
  saveLocationLayout, parseLayoutJson,
} from './services/workstations.mjs';
import {
  getUserCourseBundle, saveAcademicCalendar, getUserRegularCourses,
  saveUserRegularCourses, saveUserExamCourses, unlockUserCourses,
  createCourseChangeRequest, listCourseChangeRequests,
  reviewCourseChangeRequest, cancelCourseChangeRequest,
} from './services/courses.mjs';
import {
  validateSegments, validateRuleInput, resolveScheduleMatrix, resolveUserDaySchedule,
  loadScheduleContext, upsertScheduleOverrides, isEffectivelyExempt,
} from './services/schedule-engine.mjs';
import {
  evaluateUserDayNodes, loadRecordsAndCorrections, submitPunch,
  createCorrectionRequest, reviewCorrectionRequest, adminDirectCorrect, correctionOptions,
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
  listUserNotifications, countUnreadNotifications, markNotificationsRead,
} from './services/reminders.mjs';
import {
  extractClientIp, getLocationObservedSubnets, getUserPendingSpotChecks, expirePendingSpotChecks,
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

function retireGroupRole(db, userId) {
  db.prepare(`UPDATE users SET role = 'user' WHERE id = ? AND role = 'group_admin'
    AND NOT EXISTS (SELECT 1 FROM group_admins WHERE user_id = ?)
    AND NOT EXISTS (
      SELECT 1 FROM location_admins la
      JOIN locations l ON l.id = la.location_id AND l.archived = 0
      WHERE la.user_id = ?
    )`).run(userId, userId, userId);
}

function parseStrictNumber(value, label, min, max) {
  assert(value !== null && value !== undefined && value !== '' && typeof value !== 'boolean', `${label}不能为空`);
  return cleanNumber(Number(value), label, min, max);
}

function validateAllowedIps(raw) {
  if (!raw) return '';
  const items = raw.split(/[,;\s]+/).map(s => s.trim()).filter(Boolean);
  for (const item of items) {
    if (item.includes('/')) {
      const [ip, maskStr] = item.split('/');
      assert(Boolean(ip) && /^\d+$/.test(maskStr), `信任网络出口格式无效：${item}`);
      const mask = Number(maskStr);
      if (ip.includes(':')) {
        assert(mask >= 16 && mask <= 128, `IPv6 网段前缀长度需在 16 至 128 之间：${item}`);
      } else {
        assert(/^(\d{1,3}\.){3}\d{1,3}$/.test(ip) && ip.split('.').every(n => Number(n) <= 255), `IPv4 地址格式无效：${item}`);
        assert(mask >= 8 && mask <= 32, `IPv4 网段前缀长度需在 8 至 32 之间（禁止过宽网段如 /0）：${item}`);
      }
    } else if (item.includes(':')) {
      assert(/^[0-9a-fA-F:]+$/.test(item), `IPv6 地址格式无效：${item}`);
    } else {
      assert(/^(\d{1,3}\.){3}\d{1,3}$/.test(item) && item.split('.').every(n => Number(n) <= 255), `IPv4 地址格式无效：${item}`);
    }
  }
  return items.join(', ');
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
  const coursesCount = getUserRegularCourses(db, u.id).length;
  const managedGroups = db.prepare('SELECT group_id FROM group_admins WHERE user_id = ?').all(u.id).map(r => r.group_id);
  const managedLocations = db.prepare(`
    SELECT la.location_id FROM location_admins la
    JOIN locations l ON l.id = la.location_id AND l.archived = 0
    WHERE la.user_id = ?
  `).all(u.id).map(r => r.location_id);
  const isBootstrapAdmin = Boolean(u.open_id && adminOpenIds.includes(u.open_id));
  const effectiveRole = isBootstrapAdmin || u.role === 'org_admin' || u.member_type === 'teacher'
    ? 'org_admin'
    : managedGroups.length > 0 ? 'group_admin' : 'user';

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
    manualExemptAttendance: Boolean(u.exempt_attendance),
    autoExempt: effExempt && !u.exempt_attendance,
    exemptReason: u.exempt_reason || (effExempt ? '教师/管理员自动免签' : ''),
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
      const defaultGroup = db.prepare("SELECT id FROM attendance_groups WHERE id = 'default-group'").get()
        || db.prepare('SELECT id FROM attendance_groups ORDER BY created_at ASC LIMIT 1').get();
      db.prepare(`
        INSERT INTO users(
          id, open_id, union_id, user_id, name, en_name, avatar_url, employee_no,
          feishu_status, app_reachable, member_type, group_id, role, active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', 'ok', 'teacher', ?, 'org_admin', 1, ?, ?)
      `).run(id, identity.openId, identity.unionId || '', identity.userId || '', identity.name, identity.enName || '', identity.avatarUrl || '', identity.employeeNo || '', defaultGroup?.id || null, now, now);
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
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(nowMs);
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
        const returnTo = view === 'corrections/spots' || view === 'reports/appeal' || /^reports\/day\/\d{4}-\d{2}-\d{2}$/.test(view)
          || /^punch=[a-f0-9]{40}$/.test(view) || /^spotcheck=[A-Za-z0-9_-]{8,80}$/.test(view)
          ? `/#${view}`
          : /^[a-z0-9-]+$/.test(view) ? `/#${view}` : '/';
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

      if (url.pathname === '/api/settings/terms' && req.method === 'PUT') {
        requireOrgAdmin(session);
        const terms = updateTerms(db, session, await readJsonBody(req), new Date(nowMs));
        return json(200, { terms });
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
          unreadNotificationsCount: countUnreadNotifications(db, session.userId),
          terms: getTerms(db),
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
        const includeFloorplans = url.searchParams.get('includeFloorplans') !== '0';
        const activeLocs = includeFloorplans ? db.prepare('SELECT id FROM locations WHERE archived = 0 ORDER BY created_at ASC').all() : [];
        const allowedLocSet = isOrgAdmin(session) ? null : new Set(session.managedLocationIds || []);
        const floorplans = includeFloorplans
          ? activeLocs
            .map(l => buildWorkstationBoard(db, {
              locationId: l.id,
              date: today,
              period,
              managedUserIds,
              restrictToScope: !isOrgAdmin(session),
              allowedLocationIds: allowedLocSet,
            }, nowDate))
            .filter(b => b.workstations.length > 0 || b.layout)
          : [];
        const pendingCourseRequestsCount = listCourseChangeRequests(db, session, { status: 'pending' })
          .filter(r => r.canReview).length;
        const notifData = listUserNotifications(db, session.userId, { limit: 6, unreadOnly: false });
        return json(200, {
          ...baseDashboard,
          period,
          managedGroupNames,
          floorplans,
          pendingCourseRequestsCount,
          recentNotifications: notifData.notifications,
          unreadNotificationsCount: notifData.unreadCount,
        });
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
        if (url.searchParams.get('scope') === 'courses' && isTeacherApprover(session)) {
          const allActive = db.prepare('SELECT id, name, employee_no, department_path, research_group, member_type, group_id FROM users WHERE active = 1 ORDER BY name COLLATE NOCASE ASC').all();
          return json(200, {
            users: allActive.map(u => ({
              id: u.id,
              name: u.name,
              employeeNo: u.employee_no,
              departmentPath: u.department_path,
              researchGroup: u.research_group,
              memberType: u.member_type,
              groupId: u.group_id,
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
        const today = clockParts(new Date(nowMs)).date;
        const campusCtx = loadScheduleContext(db, users.map(u => u.id), today, addDays(today, 1));
        return json(200, {
          users: users.map(u => ({
            ...enrichUser(db, u, groupsMap, allUsersMap, config.adminOpenIds),
            campusDay: hasCampusRule(u, today, campusCtx) || hasCampusRule(u, addDays(today, 1), campusCtx),
          })),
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
          assert(targetId !== session.userId, '分组负责人不能自行修改本人考勤或免签资料，请联系教师/管理员', 403);
          assert(target.role !== 'org_admin' && target.member_type !== 'teacher', '无权修改教师/管理员资料', 403);
          assert(managesGroup(session, target.group_id), '只能编辑自己负责分组的成员资料', 403);
        }
        const body = await readJsonBody(req);
        const nowIso = new Date(nowMs).toISOString();

        const prevRole = target.role;
        const prevGroupId = target.group_id || null;
        const prevExempt = Boolean(target.exempt_attendance);
        const prevManagedGroups = new Set(db.prepare('SELECT group_id FROM group_admins WHERE user_id = ?').all(targetId).map(r => r.group_id));
        const prevManagedLocations = new Set(db.prepare('SELECT location_id FROM location_admins WHERE user_id = ?').all(targetId).map(r => r.location_id));

        const txResult = withTransaction(db, () => {
          const memberType = body.memberType !== undefined ? body.memberType : target.member_type;
          assert(['teacher', 'phd', 'master', 'staff', 'visitor'].includes(memberType), '身份类型无效');
          if (!isOrgAdmin(session) && memberType !== target.member_type) {
            assert(memberType !== 'teacher' && target.member_type !== 'teacher', '教师/管理员身份仅组织管理员可调整', 403);
          }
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
            // 教师与管理员融合：设为教师身份自动同步为 org_admin；若要从教师降级需同步调整身份类型
            if (memberType === 'teacher' && role !== 'org_admin') {
              if (body.memberType === 'teacher' && (body.role === undefined || body.role === target.role)) {
                role = 'org_admin';
              } else {
                throw new AppError('教师身份默认具备组织管理员权限；如需调整为非管理员，请先将身份类型改为其他类型', 400);
              }
            }
            if (Array.isArray(body.managedGroupIds)) {
              const uniqueGids = [...new Set(body.managedGroupIds)];
              if (role === 'group_admin' && !uniqueGids.length) {
                const keepLocationOnly = prevManagedLocations.size > 0 &&
                  (!Array.isArray(body.managedLocationIds) || body.managedLocationIds.some(lid => prevManagedLocations.has(lid)));
                assert(keepLocationOnly, '分组负责人至少需负责一个分组');
              }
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
              if (role === 'group_admin' || (role === 'user' && uniqueLids.length > 0)) {
                for (const lid of uniqueLids) {
                  assert(Boolean(db.prepare('SELECT id FROM locations WHERE id = ? AND archived = 0').get(lid)), `负责${getTerms(db).site}不存在`);
                  db.prepare('INSERT INTO location_admins(location_id, user_id) VALUES (?, ?)').run(lid, targetId);
                }
              }
            } else if (role === 'org_admin') {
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
          const locationsMap = new Map(db.prepare('SELECT id, name FROM locations').all().map(l => [l.id, l]));
          const allUsersMap = new Map(db.prepare('SELECT id, name FROM users').all().map(u => [u.id, u]));
          let changedSeats = null;
          if (body.workstations !== undefined) {
            // Member and seat changes must commit together, before any notifications.
            const previous = getUserWorkstations(db, targetId);
            const signature = rows => rows.map(w => [w.workstationId, !!w.isPrimary]).sort();
            if (body.expectedSeats !== undefined) {
              assert(JSON.stringify(signature(previous)) === JSON.stringify(body.expectedSeats),
                '成员的工位已变化，请刷新后重新核对', 409);
            }
            const seats = setUserWorkstations(db, session, targetId, body.workstations, {
              canCreateAtLocation: locId => managesLocation(session, locId),
            });
            if (JSON.stringify(signature(previous)) !== JSON.stringify(signature(seats))) changedSeats = seats;
          }
          const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(targetId);
          const nextManagedGroups = new Set(db.prepare('SELECT group_id FROM group_admins WHERE user_id = ?').all(targetId).map(r => r.group_id));
          const nextManagedLocations = new Set(db.prepare('SELECT location_id FROM location_admins WHERE user_id = ?').all(targetId).map(r => r.location_id));
          return {
            user: enrichUser(db, updated, groupsMap, allUsersMap, config.adminOpenIds),
            role,
            groupId: groupId || null,
            exemptAttendance,
            exemptReason,
            groupsMap,
            locationsMap,
            nextManagedGroups,
            nextManagedLocations, changedSeats,
          };
        });

        if (txResult.changedSeats) {
          void reminders.notifyWorkstationsChanged({ targetUserId: targetId, workstations: txResult.changedSeats, actor: session }).catch(() => {});
        }
        // Fire-and-forget Feishu notification cards for permission / group / exempt changes
        if (prevRole !== txResult.role && (prevRole === 'org_admin' || txResult.role === 'org_admin')) {
          void reminders.notifyPermissionChanged({
            targetUserId: targetId,
            scopeLabel: '系统角色',
            scopeName: '组织管理员',
            detail: txResult.role === 'org_admin'
              ? '你已成为组织管理员，可进入签到小助手管理成员、考勤组与排班规则'
              : '你的组织管理员权限已被取消',
            actor: session,
            buttonText: txResult.role === 'org_admin' ? '立即体验' : '',
            targetHash: '#dashboard',
          }).catch(() => {});
        }
        for (const gid of txResult.nextManagedGroups) {
          if (!prevManagedGroups.has(gid)) {
            void reminders.notifyPermissionChanged({
              targetUserId: targetId,
              scopeLabel: '考勤组',
              scopeName: txResult.groupsMap.get(gid)?.name || gid,
              detail: '你已成为该考勤组的考勤管理员/负责人，可进入签到小助手查看看板与处理审批',
              actor: session,
              buttonText: '立即体验',
              targetHash: '#dashboard',
            }).catch(() => {});
          }
        }
        for (const gid of prevManagedGroups) {
          if (!txResult.nextManagedGroups.has(gid)) {
            void reminders.notifyPermissionChanged({
              targetUserId: targetId,
              scopeLabel: '考勤组',
              scopeName: txResult.groupsMap.get(gid)?.name || gid,
              detail: '你不再担任该考勤组的考勤管理员/负责人',
              actor: session,
              buttonText: '',
            }).catch(() => {});
          }
        }
        for (const lid of txResult.nextManagedLocations) {
          if (!prevManagedLocations.has(lid)) {
            void reminders.notifyPermissionChanged({
              targetUserId: targetId,
              scopeLabel: `工作${getTerms(db).site}`,
              scopeName: txResult.locationsMap.get(lid)?.name || lid,
              detail: `你已成为该工作${getTerms(db).site}的管理员，可维护地理围栏、工位排布与分配`,
              actor: session,
              buttonText: '立即体验',
              targetHash: '#locations',
            }).catch(() => {});
          }
        }
        for (const lid of prevManagedLocations) {
          if (!txResult.nextManagedLocations.has(lid)) {
            void reminders.notifyPermissionChanged({
              targetUserId: targetId,
              scopeLabel: `工作${getTerms(db).site}`,
              scopeName: txResult.locationsMap.get(lid)?.name || lid,
              detail: `你不再担任该工作${getTerms(db).site}的管理员`,
              actor: session,
              buttonText: '',
            }).catch(() => {});
          }
        }
        if (prevGroupId !== txResult.groupId) {
          if (prevGroupId) {
            void reminders.notifyManagedGroupChanged({
              groupId: prevGroupId,
              groupName: txResult.groupsMap.get(prevGroupId)?.name || '',
              removedNames: [target.name],
              actor: session,
            }).catch(() => {});
          }
          if (txResult.groupId) {
            void reminders.notifyManagedGroupChanged({
              groupId: txResult.groupId,
              groupName: txResult.groupsMap.get(txResult.groupId)?.name || '',
              addedNames: [target.name],
              actor: session,
            }).catch(() => {});
          }
          const nextGrpName = txResult.groupId ? (txResult.groupsMap.get(txResult.groupId)?.name || '') : '';
          const prevGrpName = prevGroupId ? (txResult.groupsMap.get(prevGroupId)?.name || '') : '';
          void reminders.notifyUserMembershipChanged({
            targetUserId: targetId,
            detail: txResult.groupId
              ? `你已加入考勤组「${nextGrpName}」${prevGrpName ? `（原考勤组：${prevGrpName}）` : ''}`
              : `你已从考勤组「${prevGrpName}」移出`,
            actor: session,
            buttonText: '立即体验',
            targetHash: '#checkin',
          }).catch(() => {});
        }
        if (prevExempt !== txResult.exemptAttendance) {
          void reminders.notifyUserMembershipChanged({
            targetUserId: targetId,
            detail: txResult.exemptAttendance
              ? `你已被设置为免签状态${txResult.exemptReason ? `（${txResult.exemptReason}）` : ''}，无需日常签到`
              : '你的免签状态已取消，请按排班规则正常签到',
            actor: session,
            buttonText: '进入今日签到',
            targetHash: '#checkin',
          }).catch(() => {});
        }
        return json(200, { user: txResult.user });
      }

      if (userMatch && req.method === 'DELETE') {
        requireOrgAdmin(session);
        const targetId = decodeURIComponent(userMatch[1]);
        const target = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(targetId);
        assert(Boolean(target), '成员不存在或已移除', 404);
        assert(!config.adminOpenIds.includes(target.open_id) && target.id !== session.userId, '不能移除初始组织管理员或当前登录账号', 409);
        const nowIso = new Date(nowMs).toISOString();
        withTransaction(db, () => {
          const today = clockParts(new Date(nowMs)).date;
          db.prepare("UPDATE users SET active = 0, role = 'user', updated_at = ? WHERE id = ?").run(nowIso, targetId);
          db.prepare('DELETE FROM group_admins WHERE user_id = ?').run(targetId);
          db.prepare('DELETE FROM location_admins WHERE user_id = ?').run(targetId);
          db.prepare('DELETE FROM workstation_assignments WHERE user_id = ?').run(targetId);
          db.prepare('DELETE FROM workstation_bookings WHERE user_id = ? AND date >= ?').run(targetId, today);
          db.prepare("DELETE FROM schedule_rules WHERE scope_type = 'user' AND scope_id = ?").run(targetId);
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
        if (target.group_id) {
          void reminders.notifyManagedGroupChanged({
            groupId: target.group_id,
            removedNames: [target.name],
            actor: session,
          }).catch(() => {});
        }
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
        assert(Array.isArray(body.workstations), '请提供有效的工位列表', 400);
        const prevWsSig = getUserWorkstations(db, targetId).map(w => `${w.workstationId}:${w.isPrimary ? 1 : 0}`).join(',');
        const workstations = setUserWorkstations(db, session, targetId, body.workstations, {
          canCreateAtLocation: locId => managesLocation(session, locId),
        });
        const nextWsSig = workstations.map(w => `${w.workstationId}:${w.isPrimary ? 1 : 0}`).join(',');
        if (prevWsSig !== nextWsSig) {
          void reminders.notifyWorkstationsChanged({ targetUserId: targetId, workstations, actor: session }).catch(() => {});
        }
        return json(200, { workstations });
      }

      const userCoursesMatch = url.pathname.match(/^\/api\/users\/([^/]+)\/courses$/);
      if (userCoursesMatch && req.method === 'GET') {
        requireAuth(session);
        const targetId = userCoursesMatch[1] === 'me' ? session.userId : decodeURIComponent(userCoursesMatch[1]);
        assert(Boolean(targetId), '当前账号未绑定员工档案', 404);
        const target = db.prepare('SELECT * FROM users WHERE id = ?').get(targetId);
        assert(Boolean(target), '成员不存在', 404);
        assert(target.id === session.userId || isTeacherApprover(session) || managesGroup(session, target.group_id), '无权查看该成员课表', 403);
        return json(200, getUserCourseBundle(db, targetId, session));
      }

      if (userCoursesMatch && req.method === 'PUT') {
        requireAuth(session);
        const targetId = userCoursesMatch[1] === 'me' ? session.userId : decodeURIComponent(userCoursesMatch[1]);
        assert(Boolean(targetId), '当前账号未绑定员工档案', 404);
        const target = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(targetId);
        assert(Boolean(target), '成员不存在', 404);
        assert(target.id === session.userId || isTeacherApprover(session), '仅本人或教师/管理员可保存常规课表', 403);
        const body = await readJsonBody(req);
        assert(Array.isArray(body.courses), '请提供有效的课程列表', 400);
        // Teacher / org_admin editing another member's timetable may override directly;
        // self-setup is strictly one-time locked and must go through teacher/admin approval!
        const forceDirect = isTeacherApprover(session) && (target.id !== session.userId || (isOrgAdmin(session) && body.forceDirect === true));
        saveUserRegularCourses(db, session, targetId, body.courses, { forceDirect });
        return json(200, getUserCourseBundle(db, targetId, session));
      }

      const userExamCoursesMatch = url.pathname.match(/^\/api\/users\/([^/]+)\/exam-courses$/);
      if (userExamCoursesMatch && req.method === 'PUT') {
        requireAuth(session);
        const targetId = userExamCoursesMatch[1] === 'me' ? session.userId : decodeURIComponent(userExamCoursesMatch[1]);
        assert(Boolean(targetId), '当前账号未绑定员工档案', 404);
        const target = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(targetId);
        assert(Boolean(target), '成员不存在', 404);
        assert(target.id === session.userId, '请由成员本人填写考试周', 403);
        const body = await readJsonBody(req);
        saveUserExamCourses(db, session, targetId, body);
        return json(200, getUserCourseBundle(db, targetId, session));
      }

      const userCourseUnlockMatch = url.pathname.match(/^\/api\/users\/([^/]+)\/courses\/unlock$/);
      if (userCourseUnlockMatch && req.method === 'POST') {
        requireAuth(session);
        const targetId = decodeURIComponent(userCourseUnlockMatch[1]);
        const body = await readJsonBody(req);
        unlockUserCourses(db, session, targetId, body.kind);
        void reminders.notifyUserMembershipChanged({
          targetUserId: targetId,
          detail: `你的${body.kind === 'exam' ? '考试周课表' : '常规课表'}已解锁，可前往重新填写并锁定`,
          actor: session,
          buttonText: '前往修改课表',
          targetHash: '#courses',
        }).catch(() => {});
        return json(200, getUserCourseBundle(db, targetId, session));
      }

      if (url.pathname === '/api/academic-calendar' && req.method === 'PUT') {
        requireAuth(session);
        const calendar = saveAcademicCalendar(db, session, await readJsonBody(req));
        return json(200, { calendar });
      }

      if (url.pathname === '/api/exam-week') {
        requireAuth(session);
        return json(410, { error: '考试周已改为个人填写，请刷新后进入周课表。' });
      }

      if (url.pathname === '/api/course-change-requests' && req.method === 'GET') {
        requireAuth(session);
        const status = url.searchParams.get('status') || '';
        const kind = url.searchParams.get('kind') || '';
        return json(200, { requests: listCourseChangeRequests(db, session, { status, kind }) });
      }

      if (url.pathname === '/api/course-change-requests' && req.method === 'POST') {
        requireAuth(session);
        const body = await readJsonBody(req);
        const targetId = (body.userId && (isTeacherApprover(session) || isManager(session)))
          ? String(body.userId)
          : session.userId;
        assert(Boolean(targetId), '当前账号未绑定员工档案', 403);
        const target = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(targetId);
        assert(Boolean(target), '成员不存在', 404);
        assert(target.id === session.userId || isTeacherApprover(session) || managesGroup(session, target.group_id), '无权为该成员提交课表修改申请', 403);
        assert(body.kind !== 'exam' || targetId === session.userId, '请由成员本人提交考试周修改申请', 403);
        const { request, applicant } = createCourseChangeRequest(db, session, targetId, body);
        void reminders.notifyCourseChangeSubmitted(request, applicant).catch(() => {});
        return json(200, { request });
      }

      const courseReqReviewMatch = url.pathname.match(/^\/api\/course-change-requests\/([^/]+)\/review$/);
      if (courseReqReviewMatch && req.method === 'POST') {
        requireAuth(session);
        const reqId = decodeURIComponent(courseReqReviewMatch[1]);
        const { request, applicant } = reviewCourseChangeRequest(db, session, reqId, await readJsonBody(req));
        void reminders.notifyCourseChangeReviewed(request, applicant, session).catch(() => {});
        return json(200, { request });
      }

      const courseReqCancelMatch = url.pathname.match(/^\/api\/course-change-requests\/([^/]+)\/cancel$/);
      if (courseReqCancelMatch && req.method === 'POST') {
        requireAuth(session);
        const reqId = decodeURIComponent(courseReqCancelMatch[1]);
        return json(200, cancelCourseChangeRequest(db, session, reqId));
      }

      // Feishu Directory & Sync
      if (url.pathname === '/api/feishu/directory' && req.method === 'GET') {
        requireOrgAdmin(session);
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
        const activeDirUsers = (dir.users || []).filter(u => !u.feishuStatus || u.feishuStatus === 'active');
        return json(200, {
          ...dir,
          users: activeDirUsers.map(u => ({ ...u, imported: existingOpenIds.has(u.openId) })),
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
        let targetGroupName = '';
        if (targetGroupId) {
          const g = db.prepare('SELECT id, name FROM attendance_groups WHERE id = ?').get(targetGroupId);
          assert(Boolean(g), '请选择有效的管理分组', 400);
          targetGroupName = g.name;
        }
        assert(Array.isArray(body.openIds) && body.openIds.length >= 1 && body.openIds.length <= 500, '请选择 1 至 500 位成员');
        const prevGroupOpenIds = targetGroupId
          ? new Set(db.prepare('SELECT open_id FROM users WHERE active = 1 AND group_id = ?').all(targetGroupId).map(r => r.open_id))
          : new Set();
        const dir = await fetchDirectory();
        const result = applyDirectorySync(db, dir, session, {
          importOpenIds: body.openIds,
          targetGroupId,
          adminOpenIds: config.adminOpenIds,
        });
        if (targetGroupId) {
          const addedUsers = db.prepare('SELECT id, name, open_id FROM users WHERE active = 1 AND group_id = ?').all(targetGroupId)
            .filter(u => !prevGroupOpenIds.has(u.open_id));
          if (addedUsers.length > 0) {
            void reminders.notifyManagedGroupChanged({
              groupId: targetGroupId,
              groupName: targetGroupName,
              addedNames: addedUsers.map(u => u.name),
              actor: session,
            }).catch(() => {});
            for (const u of addedUsers) {
              void reminders.notifyUserMembershipChanged({
                targetUserId: u.id,
                detail: `你已加入考勤组「${targetGroupName}」，可进入签到小助手查看排班与工位`,
                actor: session,
                buttonText: '立即体验',
                targetHash: '#checkin',
              }).catch(() => {});
            }
          }
        }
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
        const ph = uniqueIds.map(() => '?').join(',');
        const prevUsers = db.prepare(`SELECT id, name, group_id FROM users WHERE id IN (${ph}) AND active = 1`).all(...uniqueIds);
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

        const movedUsers = prevUsers.filter(u => (u.group_id || null) !== targetGroupId);
        if (movedUsers.length > 0) {
          if (targetGroupId) {
            void reminders.notifyManagedGroupChanged({
              groupId: targetGroupId,
              groupName,
              addedNames: movedUsers.map(u => u.name),
              actor: session,
            }).catch(() => {});
          }
          const removedByGroup = new Map();
          for (const u of movedUsers) {
            if (u.group_id && u.group_id !== targetGroupId) {
              if (!removedByGroup.has(u.group_id)) removedByGroup.set(u.group_id, []);
              removedByGroup.get(u.group_id).push(u.name);
            }
          }
          for (const [oldGid, names] of removedByGroup.entries()) {
            void reminders.notifyManagedGroupChanged({
              groupId: oldGid,
              removedNames: names,
              actor: session,
            }).catch(() => {});
          }
          for (const u of movedUsers) {
            void reminders.notifyUserMembershipChanged({
              targetUserId: u.id,
              detail: targetGroupId
                ? `你已加入考勤组「${groupName}」`
                : '你已被移出原考勤组',
              actor: session,
              buttonText: '立即体验',
              targetHash: '#checkin',
            }).catch(() => {});
          }
        }
        return json(200, { updatedCount, groupId: targetGroupId, groupName });
      }

      // ============ Locations & AMap Proxy ============
      if (url.pathname === '/api/locations' && req.method === 'GET') {
        requireAuth(session);
        const locs = db.prepare('SELECT * FROM locations WHERE archived = 0 ORDER BY created_at ASC').all();
        const hoursHistory = loadRewardHours(db);
        const locationDate = clockParts(new Date(nowMs)).date;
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
              ...describeRewardHours(hoursHistory, l.id, locationDate),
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

      // Editing the reward from its badge does not resubmit the map or administrators.
      const rewardMatch = url.pathname.match(/^\/api\/locations\/([^/]+)\/reward$/);
      if (rewardMatch && req.method === 'PUT') {
        requireOrgAdmin(session);
        const id = decodeURIComponent(rewardMatch[1]);
        const body = await readJsonBody(req);
        assertObject(body);
        const today = clockParts(new Date(nowMs)).date;
        const unit = cleanNumber(body.eggUnitRmb, '每日奖励上限', 0, 1000);
        const hoursEffectiveFrom = withTransaction(db, () => {
          const prev = db.prepare('SELECT * FROM locations WHERE id = ? AND archived = 0').get(id);
          assert(prev, '该地点已停用或不存在', 404);
          assert(body.expectedUnit === prev.egg_unit_rmb && body.expectedFullHours !== undefined,
            '奖励设置已变化，请刷新后重试', 409);
          const from = setRewardHours(db, session, id, body.fullHours, today, body.expectedFullHours);
          if (unit !== prev.egg_unit_rmb) {
            db.prepare('UPDATE locations SET egg_unit_rmb = ?, updated_at = ? WHERE id = ?').run(unit, new Date(nowMs).toISOString(), id);
            writeAuditLog(db, {actorId:session.userId, actorName:session.name, action:'location.reward',
              targetType:'location', targetId:id, summary:`${prev.name}每日奖励上限由 ${prev.egg_unit_rmb} 调整为 ${unit}`});
          }
          return from;
        });
        return json(200, {id, hoursEffectiveFrom});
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
        const name = cleanText(body.name, `${getTerms(db).site}名称`, 80, true);
        const shortName = cleanText(body.shortName, `${getTerms(db).site}简称`, 30) || name.slice(0, 12);
        const seatPrefix = cleanText(body.seatPrefix, '工位前缀', 16).toUpperCase().replace(/[^A-Z0-9_-]/g, '');
        const address = cleanText(body.address, '详细地址', 300);
        const latitude = parseStrictNumber(body.latitude, '纬度', -90, 90);
        const longitude = parseStrictNumber(body.longitude, '经度', -180, 180);
        const radius = parseStrictNumber(body.radius, '有效围栏半径（米）', 10, 5000);
        const coordinateSystem = body.coordinateSystem === 'wgs84' ? 'wgs84' : 'gcj02';
        const indoorTolerant = cleanBoolean(body.indoorTolerant, '室内GPS宽容', true);
        const color = /^#[0-9a-f]{6}$/i.test(body.color || '') ? body.color.toLowerCase() : '#3370ff';
        const allowedIps = body.allowedIps !== undefined ? validateAllowedIps(cleanText(body.allowedIps, '信任网络出口IP/网段', 500)) : undefined;
        if (body.fullHours !== undefined) requireOrgAdmin(session);
        let hoursEffectiveFrom = null;
        const eggUnitRmb = body.eggUnitRmb !== undefined ? parseStrictNumber(body.eggUnitRmb, `每日${displayTerms(db, clockParts(new Date(nowMs)).date).reward}上限`, 0, 1000) : undefined;
        const nowIso = new Date(nowMs).toISOString();

        const prevLocAdmins = req.method === 'PATCH'
          ? new Set(db.prepare('SELECT user_id FROM location_admins WHERE location_id = ?').all(id).map(r => r.user_id))
          : new Set();
        const updatedAdminIds = isOrgAdmin(session) && Array.isArray(body.adminIds)
          ? [...new Set(body.adminIds.filter(Boolean))]
          : null;

        withTransaction(db, () => {
          if (req.method === 'PATCH') {
            const prev = db.prepare('SELECT * FROM locations WHERE id = ? AND archived = 0').get(id);
            assert(Boolean(prev), `工作${getTerms(db).site}不存在`, 404);
            if (isOrgAdmin(session) && body.expectedUnit !== undefined) {
              assert(body.expectedUnit === prev.egg_unit_rmb, '奖励设置已变化，请刷新后重试', 409);
            }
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
          if (body.fullHours !== undefined) {
            hoursEffectiveFrom = setRewardHours(db, session, id, body.fullHours, clockParts(new Date(nowMs)).date, body.expectedFullHours);
          }
          if (updatedAdminIds !== null) {
            db.prepare('DELETE FROM location_admins WHERE location_id = ?').run(id);
            for (const uid of updatedAdminIds) {
              const cand = db.prepare('SELECT id, role FROM users WHERE id = ? AND active = 1').get(uid);
              assert(Boolean(cand), `包含无效的${getTerms(db).site}管理员`);
              const isGrpAdmin = cand.role === 'group_admin' || Boolean(db.prepare('SELECT 1 FROM group_admins WHERE user_id = ? LIMIT 1').get(uid));
              assert(isGrpAdmin || cand.role === 'org_admin', `${getTerms(db).site}管理员须先设为小组管理员（分组负责人）`);
              db.prepare('INSERT INTO location_admins(location_id, user_id) VALUES (?, ?)').run(id, uid);
            }
            for (const uid of prevLocAdmins) {
              if (!updatedAdminIds.includes(uid)) retireGroupRole(db, uid);
            }
          }
          writeAuditLog(db, {
            actorId: session.userId,
            actorName: session.name,
            action: req.method === 'PATCH' ? 'location.update' : 'location.create',
            targetType: 'location',
            targetId: id,
            summary: `${req.method === 'PATCH' ? '编辑' : '新增'}工作${getTerms(db).site}：${name}（前缀 ${seatPrefix || '无'}，半径 ${radius}m）`,
          });
        });

        if (updatedAdminIds !== null) {
          const nextSet = new Set(updatedAdminIds);
          for (const uid of nextSet) {
            if (!prevLocAdmins.has(uid)) {
              void reminders.notifyPermissionChanged({
                targetUserId: uid,
                scopeLabel: `工作${getTerms(db).site}`,
                scopeName: name,
                detail: `你已成为该工作${getTerms(db).site}的管理员，可维护地理围栏、工位排布与分配`,
                actor: session,
                buttonText: '立即体验',
                targetHash: '#locations',
              }).catch(() => {});
            }
          }
          for (const uid of prevLocAdmins) {
            if (!nextSet.has(uid)) {
              void reminders.notifyPermissionChanged({
                targetUserId: uid,
                scopeLabel: `工作${getTerms(db).site}`,
                scopeName: name,
                detail: `你不再担任该工作${getTerms(db).site}的管理员`,
                actor: session,
                buttonText: '',
              }).catch(() => {});
            }
          }
        }
        return json(200, { id, hoursEffectiveFrom });
      }

      if (locMatch?.[1] && req.method === 'DELETE') {
        requireOrgAdmin(session);
        const id = decodeURIComponent(locMatch[1]);
        const loc = db.prepare('SELECT * FROM locations WHERE id = ? AND archived = 0').get(id);
        assert(Boolean(loc), `工作${getTerms(db).site}不存在`, 404);
        const hasDesks = db.prepare('SELECT COUNT(*) AS c FROM workstations WHERE location_id = ? AND active = 1').get(id).c;
        assert(hasDesks === 0, `该${getTerms(db).site}下仍有工位，请先移除工位再删除`, 409);
        const today = clockParts(new Date(nowMs)).date;
        const activeSchedules = db.prepare(`
          SELECT segments_json FROM schedule_rules WHERE active=1 AND (effective_to IS NULL OR effective_to='' OR effective_to>=?)
          UNION ALL SELECT segments_json FROM schedule_overrides WHERE date>=?
          UNION ALL SELECT segments_json FROM shift_templates
        `).all(today, today);
        const isReferenced = activeSchedules.some(row => {
          try {
            return JSON.parse(row.segments_json || '[]').some(
              s => (s.locationMode === 'campus' && Array.isArray(s.locationIds) && s.locationIds.includes(id))
                || (s.locationMode === 'fixed' && s.locationId === id),
            );
          } catch { return false; }
        });
        assert(!isReferenced, `仍有排班规则、单日排班或班次模板在使用该${getTerms(db).site}，请先调整后再删除`, 409);
        withTransaction(db, () => {
          const prevAdmins = db.prepare('SELECT user_id FROM location_admins WHERE location_id = ?').all(id);
          db.prepare('UPDATE locations SET archived = 1, updated_at = ? WHERE id = ?').run(new Date(nowMs).toISOString(), id);
          db.prepare('DELETE FROM location_admins WHERE location_id = ?').run(id);
          for (const row of prevAdmins) retireGroupRole(db, row.user_id);
          writeAuditLog(db, {
            actorId: session.userId,
            actorName: session.name,
            action: 'location.delete',
            targetType: 'location',
            targetId: id,
            summary: `归档删除工作${getTerms(db).site}：${loc.name}`,
          });
        });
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
        const callbacks = url.searchParams.getAll('callback');
        assert(callbacks.length <= 1, '无效的地图回调参数', 400);
        const cb = callbacks[0] || '';
        if (cb) assert(/^[a-zA-Z_$][\w$.]{0,100}$/.test(cb), '无效的地图回调', 400);
        const target = new URL(subPath, targets[subPath]);
        // 重建干净参数表防止重复参数污染 (HPP)
        for (const [k, v] of url.searchParams.entries()) {
          if (k === 'key' || k === 'jscode' || k === 'callback') continue;
          if (!target.searchParams.has(k)) target.searchParams.set(k, v);
        }
        if (cb) target.searchParams.set('callback', cb);
        target.searchParams.set('key', config.amapKey);
        target.searchParams.set('jscode', config.amapSecurityCode);
        let upstream;
        try {
          upstream = await fetch(target, { headers: { Referer: `${origin}/` }, redirect: 'error', signal: AbortSignal.timeout(10_000) });
        } catch {
          throw new AppError('高德地图服务请求超时或不可达', 502);
        }
        assert(upstream.ok, '高德地图服务暂时不可用', 502);
        const contentLen = Number(upstream.headers.get('content-length') || 0);
        assert(contentLen <= 2 * 1024 * 1024, '高德地图响应超出限制', 502);
        const rawText = await upstream.text();
        assert(rawText.length <= 2 * 1024 * 1024, '高德地图响应超出限制', 502);
        const text = rawText.replaceAll(config.amapSecurityCode, '[redacted]');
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

      if (url.pathname === '/api/workstations/map' && req.method === 'GET') {
        requireAuth(session);
        const nowDate = new Date(nowMs);
        return json(200, buildSeatMap(db,session,{
          locationId: url.searchParams.get('locationId') || '',
          date: url.searchParams.get('date') || clockParts(nowDate).date,
          period: url.searchParams.get('period') || 'day',
        }, nowDate));
      }

      if (url.pathname === '/api/workstations/board' && req.method === 'GET') {
        requireAuth(session);
        assert(isManager(session) || isLocationAdmin(session), '无权查看工位看板', 403);
        const locationId = url.searchParams.get('locationId') || '';
        const date = url.searchParams.get('date') || clockParts(new Date(nowMs)).date;
        const period = url.searchParams.get('period') || (clockParts(new Date(nowMs)).minutes < 13 * 60 ? 'am' : 'pm');
        const managedUserIds = isOrgAdmin(session)
          ? null
          : new Set(getVisibleUsers(db, session, { includeSelf: true }).map(u => u.id));
        const allowedLocationIds = isOrgAdmin(session) ? null : new Set(session.managedLocationIds || []);
        return json(200, buildWorkstationBoard(db, {
          locationId,
          date,
          period,
          managedUserIds,
          allowedLocationIds,
          restrictToScope: !isOrgAdmin(session),
        }, new Date(nowMs)));
      }

      if (url.pathname === '/api/workstations/bookings' && req.method === 'POST') {
        requireAuth(session);
        assert(isManager(session) || isLocationAdmin(session), '无权操作工位认领', 403);
        const body = await readJsonBody(req);
        const targetUserId = body.userId || session.userId;
        assert(Boolean(targetUserId), '当前账号未绑定员工档案', 400);
        if (!isOrgAdmin(session)) {
          const ws = body.workstationId
            ? db.prepare('SELECT location_id FROM workstations WHERE id = ? AND active = 1').get(String(body.workstationId))
            : null;
          const targetUser = db.prepare('SELECT id, group_id FROM users WHERE id = ? AND active = 1').get(targetUserId);
          const canManageTargetUser = Boolean(targetUser && (targetUser.id === session.userId || managesGroup(session, targetUser.group_id)));
          const canManageWsLoc = Boolean(ws && managesLocation(session, ws.location_id));
          // 禁止单地点管理员跨组替非管辖成员认领（会篡改他人当日打卡地点）
          assert(canManageTargetUser, '只能为本人或本组管辖成员操作工位认领', 403);
          assert(canManageWsLoc || isManager(session), `无权在该${getTerms(db).site}认领工位`, 403);
        }
        return json(200, { booking: createWorkstationBooking(db, session, targetUserId, body) });
      }

      const bookingDelMatch = url.pathname.match(/^\/api\/workstations\/bookings\/([^/]+)$/);
      if (bookingDelMatch && req.method === 'DELETE') {
        requireAuth(session);
        assert(isManager(session) || isLocationAdmin(session), '无权操作工位认领', 403);
        const bookingId = decodeURIComponent(bookingDelMatch[1]);
        const booking = db.prepare(`
          SELECT b.*, w.location_id, u.group_id AS target_group_id
          FROM workstation_bookings b
          JOIN workstations w ON w.id = b.workstation_id
          LEFT JOIN users u ON u.id = b.user_id
          WHERE b.id = ?
        `).get(bookingId);
        assert(Boolean(booking), '工位预约不存在', 404);
        const canCancel = isOrgAdmin(session)
          || booking.user_id === session.userId
          || managesLocation(session, booking.location_id)
          || managesGroup(session, booking.target_group_id);
        assert(canCancel, `只能取消本人或管辖${getTerms(db).site}/分组内的工位预约`, 403);
        return json(200, cancelWorkstationBooking(db, session, bookingId, true));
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
        const hasAssigneeChange = Array.isArray(body.assigneeIds) || Array.isArray(body.assigneeUserIds);
        const prevAssigneeIds = hasAssigneeChange && id
          ? new Set(db.prepare('SELECT user_id FROM workstation_assignments WHERE workstation_id = ?').all(id).map(r => r.user_id))
          : new Set();
        const workstation = saveWorkstation(db, session, id, body);
        if (hasAssigneeChange) {
          const nextAssigneeIds = new Set((workstation?.assignees || []).map(a => a.userId));
          const affected = new Set([...prevAssigneeIds, ...nextAssigneeIds]);
          for (const uid of affected) {
            if (prevAssigneeIds.has(uid) !== nextAssigneeIds.has(uid)) {
              void reminders.notifyWorkstationsChanged({
                targetUserId: uid,
                workstations: getUserWorkstations(db, uid),
                actor: session,
              }).catch(() => {});
            }
          }
        }
        return json(200, { workstation });
      }

      if (wsMatch?.[1] && req.method === 'DELETE') {
        const id = decodeURIComponent(wsMatch[1]);
        const existing = db.prepare('SELECT location_id FROM workstations WHERE id = ?').get(id);
        assert(Boolean(existing), '工位不存在', 404);
        requireManagesLocation(db, session, existing.location_id);
        const affected = db.prepare('SELECT user_id FROM workstation_assignments WHERE workstation_id=?').all(id);
        const result = deleteWorkstation(db, session, id);
        for (const { user_id: uid } of affected) {
          void reminders.notifyWorkstationsChanged({
            targetUserId: uid, workstations: getUserWorkstations(db, uid), actor: session,
          }).catch(() => {});
        }
        return json(200, result);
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
        const id = groupMatch[1] ? decodeURIComponent(groupMatch[1]) : randomUUID();
        const nowIso = new Date(nowMs).toISOString();

        const prevGroup = req.method === 'PATCH'
          ? db.prepare('SELECT * FROM attendance_groups WHERE id = ?').get(id)
          : null;
        const name = cleanText(body.name ?? prevGroup?.name, '分组名称', 80, true);
        const description = cleanText(body.description ?? prevGroup?.description, '说明', 200);
        const classExemptMode = ['any_overlap', 'full_overlap', 'none'].includes(body.classExemptMode) ? body.classExemptMode : prevGroup?.class_exempt_mode ?? 'any_overlap';
        const spotCheckProb = body.spotCheckProb !== undefined ? Math.round(cleanNumber(Number(body.spotCheckProb), '随机抽查概率', 0, 100)) : prevGroup?.spot_check_prob ?? 0;
        const spotCheckWindowMin = body.spotCheckWindowMin !== undefined ? Math.round(cleanNumber(Number(body.spotCheckWindowMin), '抽查响应窗口（分钟）', 5, 60)) : prevGroup?.spot_check_window_min ?? 15;
        const prevGroupAdmins = req.method === 'PATCH'
          ? new Set(db.prepare('SELECT user_id FROM group_admins WHERE group_id = ?').all(id).map(r => r.user_id))
          : new Set();

        const adminIds = Array.isArray(body.adminIds) ? [...new Set(body.adminIds.filter(Boolean))] : [...prevGroupAdmins];
        withTransaction(db, () => {
          const dup = db.prepare('SELECT id FROM attendance_groups WHERE name = ? AND id != ?').get(name, id);
          assert(!dup, '分组名称已存在', 409);
          if (req.method === 'PATCH') {
            assert(Boolean(prevGroup), '管理分组不存在', 404);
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
          for (const uid of prevGroupAdmins) {
            if (!adminIds.includes(uid)) retireGroupRole(db, uid);
          }
        });

        const nextAdminSet = new Set(adminIds);
        for (const uid of nextAdminSet) {
          if (!prevGroupAdmins.has(uid)) {
            void reminders.notifyPermissionChanged({
              targetUserId: uid,
              scopeLabel: '考勤组',
              scopeName: name,
              detail: '你已成为该考勤组的考勤管理员/负责人，可进入签到小助手查看看板与处理审批',
              actor: session,
              buttonText: '立即体验',
              targetHash: '#dashboard',
            }).catch(() => {});
          }
        }
        for (const uid of prevGroupAdmins) {
          if (!nextAdminSet.has(uid)) {
            void reminders.notifyPermissionChanged({
              targetUserId: uid,
              scopeLabel: '考勤组',
              scopeName: name,
              detail: '你不再担任该考勤组的考勤管理员/负责人',
              actor: session,
              buttonText: '',
            }).catch(() => {});
          }
        }
        if (prevGroup) {
          const changes = [];
          if (prevGroup.name !== name) changes.push(`分组名称变更为「${name}」`);
          if (prevGroup.class_exempt_mode !== classExemptMode) {
            const modeLabels = { any_overlap: '有课即免签', full_overlap: '多节连上免签', none: '不启用上课免签' };
            changes.push(`上课免签策略调整为「${modeLabels[classExemptMode] || classExemptMode}」`);
          }
          if (Number(prevGroup.spot_check_prob || 0) !== spotCheckProb || Number(prevGroup.spot_check_window_min || 15) !== spotCheckWindowMin) {
            changes.push(`随机在位抽查调整为 ${spotCheckProb}%（响应窗口 ${spotCheckWindowMin} 分钟）`);
          }
          if (changes.length > 0) {
            void reminders.notifyManagedGroupChanged({
              groupId: id,
              groupName: name,
              changeSummary: changes.join('；'),
              actor: session,
            }).catch(() => {});
          }
        }
        return json(200, { id });
      }

      if (groupMatch?.[1] && req.method === 'DELETE') {
        requireOrgAdmin(session);
        const id = decodeURIComponent(groupMatch[1]);
        assert(id !== 'default-group', '默认分组不可删除', 409);
        assert(Boolean(db.prepare('SELECT id FROM attendance_groups WHERE id = ?').get(id)), '管理分组不存在', 404);
        const members = db.prepare('SELECT COUNT(*) AS c FROM users WHERE group_id = ? AND active = 1').get(id).c;
        assert(members === 0, '该分组仍有成员，请先转移成员后再删除', 409);
        withTransaction(db, () => {
          const owners = db.prepare('SELECT user_id FROM group_admins WHERE group_id = ?').all(id);
          db.prepare('DELETE FROM schedule_rules WHERE scope_type = \'group\' AND scope_id = ?').run(id);
          db.prepare('DELETE FROM attendance_groups WHERE id = ?').run(id);
          for (const owner of owners) retireGroupRole(db, owner.user_id);
        });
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
        requireOrgAdmin(session);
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
        requireOrgAdmin(session);
        db.prepare('DELETE FROM shift_templates WHERE id = ?').run(decodeURIComponent(tplMatch[1]));
        return json(200, { ok: true });
      }

      if (url.pathname === '/api/schedule-rules' && req.method === 'GET') {
        requireManager(session);
        const rows = db.prepare(`SELECT r.*, u.name AS user_name FROM schedule_rules r
          LEFT JOIN users u ON r.scope_type='user' AND u.id=r.scope_id
          ORDER BY r.scope_type ASC, r.created_at DESC`).all();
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
            scopeName: r.user_name || '',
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
        const id = ruleMatch[1] ? decodeURIComponent(ruleMatch[1]) : randomUUID();
        if (req.method === 'PATCH') {
          const existingRule = db.prepare('SELECT * FROM schedule_rules WHERE id = ?').get(id);
          assert(Boolean(existingRule), '排班规则不存在', 404);
          if (!isOrgAdmin(session)) {
            if (existingRule.scope_type === 'group') {
              requireManagesGroup(db, session, existingRule.scope_id);
            } else {
              const owner = db.prepare('SELECT group_id FROM users WHERE id = ?').get(existingRule.scope_id);
              requireManagesGroup(db, session, owner?.group_id);
            }
          }
        }
        const input = validateRuleInput(await readJsonBody(req), db);
        if (input.segments.some(s => s.locationMode === 'campus') && !input.effectiveFrom) {
          input.effectiveFrom = clockParts(new Date(nowMs)).date;
        }
        if (input.scopeType === 'group') requireManagesGroup(db, session, input.scopeId);
        else {
          const u = db.prepare('SELECT id, group_id FROM users WHERE id = ? AND active = 1').get(input.scopeId);
          assert(Boolean(u), '目标成员不存在', 404);
          if (!isOrgAdmin(session)) requireManagesGroup(db, session, u.group_id);
        }
        const nowIso = new Date(nowMs).toISOString();
        if (req.method === 'PATCH') {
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
        const verb = req.method === 'PATCH' ? '更新' : '新增';
        if (input.scopeType === 'group') {
          void reminders.notifyManagedGroupChanged({
            groupId: input.scopeId,
            changeSummary: `${verb}周期排班规则「${input.name}」`,
            actor: session,
          }).catch(() => {});
        } else {
          void reminders.notifyUserMembershipChanged({
            targetUserId: input.scopeId,
            detail: `管理员已${verb}你的个人排班规则「${input.name}」`,
            actor: session,
            buttonText: '查看我的排班',
            targetHash: '#schedules',
          }).catch(() => {});
        }
        return json(200, { id });
      }

      if (ruleMatch?.[1] && req.method === 'DELETE') {
        requireManager(session);
        const id = decodeURIComponent(ruleMatch[1]);
        const rule = db.prepare('SELECT * FROM schedule_rules WHERE id = ?').get(id);
        assert(Boolean(rule), '排班规则不存在', 404);
        if (!isOrgAdmin(session)) {
          if (rule.scope_type === 'group') {
            requireManagesGroup(db, session, rule.scope_id);
          } else {
            const owner = db.prepare('SELECT group_id FROM users WHERE id = ?').get(rule.scope_id);
            requireManagesGroup(db, session, owner?.group_id);
          }
        }
        db.prepare('DELETE FROM schedule_rules WHERE id = ?').run(id);
        if (rule.scope_type === 'group') {
          void reminders.notifyManagedGroupChanged({
            groupId: rule.scope_id,
            changeSummary: `删除周期排班规则「${rule.name}」`,
            actor: session,
          }).catch(() => {});
        } else {
          void reminders.notifyUserMembershipChanged({
            targetUserId: rule.scope_id,
            detail: `管理员已删除你的个人排班规则「${rule.name}」`,
            actor: session,
            buttonText: '查看我的排班',
            targetHash: '#schedules',
          }).catch(() => {});
        }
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
        void reminders.notifyScheduleOverride({
          userIds: ids,
          dates: result.dates,
          isRestDay: Boolean(body.isRestDay),
          segments: Array.isArray(body.segments) ? body.segments : [],
          note: body.note || '',
          actor: session,
        }).catch(() => {});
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
        const groupsMap = new Map(db.prepare('SELECT * FROM attendance_groups').all().map(g => [g.id, g]));
        return json(200, {
          ...matrix,
          users: users.map(u => ({
            id: u.id,
            name: u.name,
            employeeNo: u.employee_no,
            memberType: u.member_type,
            groupId: u.group_id,
            departmentPath: u.department_path,
            exemptAttendance: isEffectivelyExempt(u, groupsMap),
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

        const eggSummary = buildUserEggSummary(db, user, nowDate, { awardCoupons: !session.previewing });
        const companionStats = buildBaseCompanionStats(db, user, nodes, nowDate);
        const pendingSpotChecks = getUserPendingSpotChecks(db, user.id, nowDate, { config, updateCard });
        const notifData = listUserNotifications(db, user.id, { limit: 5, unreadOnly: true });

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
          campusDay: hasCampusRule(user, today, ctx),
          nodes,
          eggSummary,
          companionStats,
          pendingSpotChecks,
          recentNotifications: notifData.notifications,
          unreadNotificationsCount: notifData.unreadCount,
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
          clientIp: extractClientIp(req, config.trustedProxyIps),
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
        }, { config, updateCard });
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
        if (!isOrgAdmin(session)) {
          assert(target.id !== session.userId, '分组负责人不能对自己发起在位抽查', 403);
          requireManagesGroup(db, session, target.group_id);
        }
        const nowDate = new Date(nowMs);
        const today = clockParts(nowDate).date;
        const ctx = loadScheduleContext(db, [target.id], today, today);
        const daySchedule = resolveUserDaySchedule(target, today, ctx);
        let segIdx;
        if (body.segmentIndex !== undefined && body.segmentIndex !== null && body.segmentIndex !== '') {
          segIdx = parseStrictNumber(body.segmentIndex, '排班时段序号', 0, 20);
          assert(Number.isInteger(segIdx), '排班时段序号须为整数');
        } else {
          segIdx = daySchedule.segments.find(s => clockParts(nowDate).minutes <= timeToMinutes(s.end))?.segmentIndex ?? daySchedule.segments[0]?.segmentIndex ?? 0;
        }
        if (hasCampusRule(target, today, ctx) && (daySchedule.exempt || daySchedule.isRestDay || !daySchedule.segments[segIdx])) {
          assert(false, '校内日班仅在当天有效的学习时段内抽查', 409);
        }
        const seg = daySchedule.segments[segIdx] || daySchedule.segments[0] || null;
        assert(Boolean(seg), '该成员今日当前无有效排班时段，无法发起在位抽查', 409);
        assert(!daySchedule.exempt && !daySchedule.isRestDay, '该成员今日免签或休息，无需发起在位抽查', 409);
        const defaultWindow = seg?.locationMode === 'campus' ? ctx.groupsById.get(target.group_id)?.spot_check_window_min : null;
        const windowMin = body.windowMin !== undefined ? Number(body.windowMin) : (defaultWindow || 15);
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
          clientIp: extractClientIp(req, config.trustedProxyIps),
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
        const target = db.prepare('SELECT id, group_id, role, member_type FROM users WHERE id = ?').get(row.user_id);
        if (target && !isOrgAdmin(session)) {
          assert(target.id !== session.userId, '分组负责人不能复核本人的在位抽查，请联系教师/管理员处理', 403);
          assert(target.role !== 'org_admin' && target.member_type !== 'teacher', '无权复核教师/管理员的抽查记录', 403);
          requireManagesGroup(db, session, target.group_id);
        }
        const body = await readJsonBody(req);
        const sc = reviewSpotCheck(db, { actor: session, spotCheckId: id, action: body.action, note: body.note }, { config, updateCard });
        void reminders.notifySpotCheckReviewed(sc, session).catch(() => {});
        return json(200, { spotCheck: sc });
      }

      // ============ Corrections & Manual Admin Fixes ============
      if (url.pathname === '/api/corrections' && req.method === 'GET') {
        requireAuth(session);
        const statusFilter = url.searchParams.get('status') || '';
        const visibleUserIds = getVisibleUsers(db, session).map(u => u.id);
        if (visibleUserIds.length === 0) return json(200, { corrections: [] });
        const ph = visibleUserIds.map(() => '?').join(',');
        const rows = db.prepare(`
          SELECT c.*, u.name AS user_name, u.employee_no, u.member_type, u.group_id, r.name AS reviewer_name,
                 pi.punched_at AS in_time, po.punched_at AS out_time,
                 pi.status AS in_status, po.status AS out_status
          FROM correction_requests c
          JOIN users u ON u.id = c.user_id
          LEFT JOIN users r ON r.id = c.reviewer_id
          LEFT JOIN punch_records pi ON pi.user_id = c.user_id AND pi.date = c.date AND pi.segment_index = c.segment_index AND pi.kind = 'in'
          LEFT JOIN punch_records po ON po.user_id = c.user_id AND po.date = c.date AND po.segment_index = c.segment_index AND po.kind = 'out'
          WHERE c.user_id IN (${ph})
            ${statusFilter ? 'AND c.status = ?' : ''}
          ORDER BY CASE WHEN c.status = 'pending' THEN 0 ELSE 1 END, c.created_at DESC
          LIMIT 200
        `).all(...visibleUserIds, ...(statusFilter ? [statusFilter] : []));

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
            inTime: c.in_time,
            outTime: c.out_time,
            inStatus: c.in_status,
            outStatus: c.out_status,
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
            canReview: isManager(session) && (isOrgAdmin(session) || (c.user_id !== session.userId && managesGroup(session, c.group_id))),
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
        const row = db.prepare('SELECT c.*, u.group_id, u.role AS target_role, u.member_type AS target_member_type FROM correction_requests c JOIN users u ON u.id = c.user_id WHERE c.id = ?').get(reqId);
        assert(Boolean(row), '补签申诉不存在', 404);
        if (!isOrgAdmin(session)) {
          assert(row.user_id !== session.userId, '分组负责人不能审批本人的补签申诉，请联系教师/管理员处理', 403);
          assert(row.target_role !== 'org_admin' && row.target_member_type !== 'teacher', '无权审批教师/管理员的补签申诉', 403);
          requireManagesGroup(db, session, row.group_id);
        }
        const updated = reviewCorrectionRequest(db, session, reqId, await readJsonBody(req), new Date(nowMs));
        const applicant = db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id);
        const notification = await reminders.notifyCorrectionReviewed(updated, applicant, session).catch(() => ({ status: 'failed' }));
        return json(200, { correction: updated, notification: notification?.status || 'unavailable' });
      }

      if (url.pathname === '/api/attendance/manual-correct' && req.method === 'GET') {
        requireManager(session);
        const target = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(url.searchParams.get('userId'));
        assert(target, '成员不存在', 404);
        if (!isOrgAdmin(session)) {
          assert(target.id !== session.userId, '分组负责人不能人工修正本人打卡，请联系教师/管理员处理', 403);
          requireManagesGroup(db, session, target.group_id);
        }
        return json(200, { options: correctionOptions(db, target, url.searchParams.get('date'), new Date(nowMs)) });
      }

      if (url.pathname === '/api/attendance/manual-correct' && req.method === 'POST') {
        requireManager(session);
        const body = await readJsonBody(req);
        const target = db.prepare('SELECT id, group_id, role, member_type FROM users WHERE id = ?').get(body.userId);
        assert(Boolean(target), '成员不存在', 404);
        if (!isOrgAdmin(session)) {
          assert(target.id !== session.userId, '分组负责人不能人工修正本人打卡，请联系教师/管理员处理', 403);
          assert(target.role !== 'org_admin' && target.member_type !== 'teacher', '无权修正教师/管理员打卡记录', 403);
          requireManagesGroup(db, session, target.group_id);
        }
        const resBody = adminDirectCorrect(db, session, body, new Date(nowMs));
        const notification = await reminders.notifyManualCorrection({
          ...resBody, segmentIndex: body.segmentIndex,
          targetUserId: body.userId,
          date: body.date,
          kind: body.kind,
          targetStatus: body.status || 'normal',
          note: body.note,
          actor: session,
        }).catch(() => ({ status: 'failed' }));
        return json(200, { ...resBody, notification: notification?.status || 'unavailable' });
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
        void reminders.notifyWithdrawalRequested(withdrawal, applicant).catch(() => {});
        return json(200, { withdrawal });
      }

      if (url.pathname === '/api/withdrawals/mark-paid' && req.method === 'POST') {
        requireManager(session);
        const body = await readJsonBody(req);
        assert(Number.isFinite(body.expectedAmount), '请刷新报表并核对实际发放金额', 409);
        const target = db.prepare('SELECT id, group_id, role, member_type FROM users WHERE id = ?').get(body.userId);
        assert(Boolean(target), '成员不存在', 404);
        if (!isOrgAdmin(session)) {
          assert(target.id !== session.userId, '分组负责人不能标记本人奖励已发放，请联系教师/管理员处理', 403);
          assert(target.role !== 'org_admin' && target.member_type !== 'teacher', '无权操作教师/管理员奖励发放', 403);
          requireManagesGroup(db, session, target.group_id);
        }
        const withdrawal = markWithdrawalPaid(db, session, body, new Date(nowMs));
        void reminders.notifyWithdrawalPaid(withdrawal, target, session).catch(() => {});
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
        });
        const targetUserId = url.searchParams.get('userId') || '';
        const scopedUsers = targetUserId ? visibleUsers.filter(u => u.id === targetUserId) : visibleUsers;
        const report = buildAttendanceReport(db, scopedUsers, {
          from,
          to,
          search: url.searchParams.get('search') || '',
          locationId: url.searchParams.get('locationId') || '',
          status: url.searchParams.get('status') || '',
        }, new Date(nowMs));

        if (url.pathname === '/api/reports/eggs.csv') {
          res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="reward-settlement-${from}_to_${to}.csv"`,
          });
          return res.end(formatEggsCsv(report, displayTerms(db, from, to)));
        }
        if (url.pathname.endsWith('.csv')) {
          res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="attendance-report-${from}_to_${to}.csv"`,
          });
          return res.end(formatReportCsv(report, displayTerms(db, from, to)));
        }
        return json(200, report);
      }

      // ============ In-App Workbench Notifications ============
      if (url.pathname === '/api/notifications' && req.method === 'GET') {
        requireAuth(session);
        expirePendingSpotChecks(db, new Date(nowMs), { config, updateCard });
        const limit = Number(url.searchParams.get('limit') || 30);
        const unreadOnly = url.searchParams.get('unreadOnly') === '1' || url.searchParams.get('unreadOnly') === 'true';
        return json(200, listUserNotifications(db, session.userId, { limit, unreadOnly }));
      }

      if (url.pathname === '/api/notifications/read' && req.method === 'POST') {
        requireAuth(session);
        const body = await readJsonBody(req);
        return json(200, markNotificationsRead(db, session.userId, { id: body.id || '', all: Boolean(body.all) }, new Date(nowMs)));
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
        const visibleIds = getVisibleUsers(db, session).map(u => u.id);
        const archiveMap = new Map(db.prepare('SELECT business_key, content_hash FROM bitable_archive').all().map(r => [r.business_key, r.content_hash]));
        const visible = isOrgAdmin(session)
          ? db.prepare('SELECT * FROM approval_requests ORDER BY updated_at DESC LIMIT 200').all()
          : visibleIds.length > 0
            ? db.prepare(`
                SELECT * FROM approval_requests
                WHERE open_id = ? OR user_id IN (${visibleIds.map(() => '?').join(',')})
                ORDER BY updated_at DESC LIMIT 200
              `).all(session.openId, ...visibleIds)
            : db.prepare('SELECT * FROM approval_requests WHERE open_id = ? ORDER BY updated_at DESC LIMIT 200').all(session.openId);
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
        let page;
        try {
          page = new URL(url.searchParams.get('url') || config.baseUrl);
        } catch {
          throw new AppError('网页地址格式不正确', 400);
        }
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
      if (ext === '.html' && config.amapKey && isLocationAdmin(session)) {
        res.setHeader('Content-Security-Policy', baseCsp.replace("script-src 'self'", "script-src 'self' 'unsafe-eval' https://jsapi-service.amap.com"));
      }
      if (safePath.startsWith('assets/')) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(req.method === 'HEAD' ? undefined : readFileSync(filePath));
    } catch (error) {
      if (res.headersSent) return res.end();
      const isBadUrl = error instanceof URIError;
      const status = error instanceof AppError ? error.status : isBadUrl ? 400 : 500;
      if (status === 500) {
        const safeUrlPath = String(req.url || '').split('?')[0];
        console.error(`[server-500] ${req.method} ${safeUrlPath}:`, error?.message || error?.name);
      }
      json(status, { error: status === 500 ? '服务暂时不可用，请稍后重试' : isBadUrl ? '请求路径格式无效' : error.message });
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
