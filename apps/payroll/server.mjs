import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { PROJECT_ROOT } from '../../src/config.mjs';
import { openDatabase, installPunchRateProtection } from '../../src/db/index.mjs';
import { MIME_TYPES, parseCookie, readJsonBody } from '../../src/http.mjs';
import { clockParts } from '../../src/services/geo.mjs';
import { resolveSession, requireAuth } from '../../src/services/access.mjs';
import { assert, AppError } from '../../src/services/errors.mjs';
import { exchangeCode } from '../../src/services/feishu-api.mjs';
import { createNotices } from './notices.mjs';
import { payrollRoutes } from './routes.mjs';

const prefix = '/payroll';
const assets = join(PROJECT_ROOT, 'frontend', 'dist-payroll');
const random = () => randomBytes(32).toString('hex');
const sessionSeconds = 8 * 60 * 60;

export function payrollConfig(env, dbPath, statePath) {
  const appId = env.PAYROLL_APP_ID?.trim();
  const appSecret = env.PAYROLL_APP_SECRET?.trim();
  const origin = env.PAYROLL_ORIGIN?.trim();
  const tenantKey = env.PAYROLL_TENANT_KEY?.trim();
  const live =
    env.NODE_ENV === 'production' ||
    Object.keys(env).some((k) => k.startsWith('PAYROLL_') && k !== 'PAYROLL_PORT');
  if (
    live &&
    (!/^cli_[\w-]+$/.test(appId || '') ||
      !appSecret ||
      !tenantKey ||
      !origin?.startsWith('https://') ||
      new URL(origin).origin !== origin ||
      [env.FEISHU_APP_ID, env.TIMETABLE_APP_ID].includes(appId))
  ) {
    throw new Error('工资应用需要独立凭据、租户和 HTTPS 站点');
  }
  const port = Number(env.PAYROLL_PORT ?? 4175);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('工资应用端口无效');
  const file =
    dbPath || env.PAYROLL_DB_PATH || join(PROJECT_ROOT, 'data', live ? 'attendance.db' : 'demo.db');
  const state = statePath || env.PAYROLL_STATE_PATH || (file === ':memory:' ? file : file + '.payroll');
  if (file !== ':memory:' && [resolve(file), resolve(file + '.timetable')].includes(resolve(state))) {
    throw new Error('工资会话库必须独立存放');
  }
  return {
    mode: live ? 'feishu' : 'demo',
    appId,
    appSecret,
    origin,
    tenantKey,
    port,
    adminOpenIds: [],
    dbPath: file,
    statePath: state,
    baseUrl: (origin || '') + prefix,
  };
}

function openBusinessDb(config) {
  if (config.mode === 'demo') return openDatabase(config.dbPath, { mode: 'demo' });
  if (!existsSync(config.dbPath)) throw new Error('未找到已初始化的考勤数据库');
  const db = new DatabaseSync(config.dbPath);
  db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
  db.prepare('SELECT id, union_id FROM users LIMIT 0').all();
  db.prepare('SELECT month, amount_rmb FROM spirit_withdrawals LIMIT 0').all();
  installPunchRateProtection(db);
  return db;
}

export function createPayrollServer({
  env = process.env,
  dbPath,
  statePath,
  db: shared,
  feishuMocks = {},
} = {}) {
  const config = payrollConfig(env, dbPath, statePath);
  const demo = config.mode === 'demo';
  const db = shared || openBusinessDb(config);
  const state = new DatabaseSync(config.statePath);
  state.exec(`
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS login_nonces(id TEXT PRIMARY KEY, kind TEXT NOT NULL, expires INTEGER NOT NULL, view TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions(
      id TEXT PRIMARY KEY, uid TEXT NOT NULL, union_id TEXT NOT NULL, app_id TEXT NOT NULL,
      tenant TEXT NOT NULL, expires INTEGER NOT NULL
    );
  `);
  const notices = createNotices(db, state, config, feishuMocks.sendCard);
  const callback = config.baseUrl + '/auth/callback';
  const exchange = feishuMocks.exchangeCode || exchangeCode;
  function member(unionId) {
    const rows = db
      .prepare(
        "SELECT id,open_id FROM users WHERE union_id=? AND union_id!='' AND active=1 AND feishu_status='active'",
      )
      .all(unionId);
    return rows.length === 1 && rows[0].open_id ? rows[0] : null;
  }
  const server = http.createServer(async (req, res) => {
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    const redirect = (location) => {
      res.writeHead(302, { Location: location });
      res.end();
    };
    const cookie = (name, val, age) =>
      res.setHeader(
        'Set-Cookie',
        'payroll_' +
          name +
          '=' +
          val +
          '; Path=/payroll/; HttpOnly; SameSite=Lax; Max-Age=' +
          age +
          (demo ? '' : '; Secure'),
      );
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Permissions-Policy', 'geolocation=(), camera=(), microphone=()');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'self' https://*.feishu.cn https://*.larksuite.com",
    );
    try {
      const hosts = demo
        ? ['127.0.0.1:' + server.address().port, 'localhost:' + server.address().port]
        : [new URL(config.origin).host];
      assert(hosts.includes(req.headers.host), '请求站点无效', 403);
      const origin = config.origin || 'http://' + req.headers.host;
      const url = new URL(req.url, origin);
      const get = req.method === 'GET';
      if (!get && req.method !== 'HEAD') assert(req.headers.origin === origin, '请求来源不匹配', 403);
      assert(url.origin === origin && url.pathname.startsWith(prefix + '/'), '接口不存在', 404);
      url.pathname = url.pathname.slice(prefix.length);
      const path = url.pathname;
      if (get && path === '/health') return json(200, { app: 'payroll', ok: true });
      if (!path.startsWith('/api/') && !path.startsWith('/auth/')) {
        assert(get || req.method === 'HEAD', '请求方法不支持', 405);
        assert(
          path === '/' ||
            /^\/assets\/[\w.-]+\.(?:js|css|svg|woff2?)$/.test(path) ||
            path === '/vendor/feishu-h5-sdk-1.5.48.js',
          '资源不存在',
          404,
        );
        const file = join(assets, path === '/' ? 'payroll.html' : path);
        assert(existsSync(file), '资源不存在', 404);
        res.writeHead(200, { 'Content-Type': MIME_TYPES[extname(file)] });
        return res.end(get ? readFileSync(file) : undefined);
      }
      const sid = parseCookie(req, 'payroll_session');
      const now = Date.now();
      if (!demo && get && (path === '/api/auth/bootstrap' || path === '/auth/login')) {
        const kind = path === '/auth/login' ? 'login' : 'sso';
        const nonce = random();
        state.prepare('DELETE FROM login_nonces WHERE expires<=?').run(now);
        const view = url.searchParams.get('view') || '';
        const safeView = /^(mine|team)\/20\d\d-(0[1-9]|1[0-2])$/.test(view) ? '#' + view : '';
        state.prepare('INSERT INTO login_nonces VALUES(?,?,?,?)').run(nonce, kind, now + 300000, safeView);
        cookie(kind, nonce, 300);
        if (kind === 'sso') return json(200, { appId: config.appId, nonce });
        const params = new URLSearchParams({
          client_id: config.appId,
          response_type: 'code',
          redirect_uri: callback,
          state: nonce,
        });
        return redirect('https://accounts.feishu.cn/open-apis/authen/v1/authorize?' + params);
      }
      const native = req.method === 'POST' && path === '/auth/feishu';
      if (!demo && (native || (get && path === '/auth/callback'))) {
        const kind = native ? 'sso' : 'login';
        const { nonce, code } = native
          ? await readJsonBody(req)
          : { nonce: url.searchParams.get('state'), code: url.searchParams.get('code') };
        const auth =
          nonce &&
          nonce === parseCookie(req, 'payroll_' + kind) &&
          state
            .prepare('DELETE FROM login_nonces WHERE id=? AND kind=? AND expires>? RETURNING view')
            .get(nonce, kind, now);
        assert(auth, '授权已失效，请重新打开我的工资', 403);
        assert(typeof code === 'string' && code.length && code.length <= 2048, '未收到授权码', 401);
        let identity;
        try {
          identity = await exchange({
            appId: config.appId,
            appSecret: config.appSecret,
            code,
            ...(!native && { redirectUri: callback }),
          });
        } catch {
          throw new AppError('飞书登录失败，请重新登录', 502);
        }
        assert(
          identity?.openId && identity.tenantKey === config.tenantKey && identity.unionId,
          '请使用实验室账号',
          403,
        );
        const target = member(identity.unionId);
        assert(target, '无法匹配唯一在用成员，请管理员核对通讯录', 403);
        const id = random();
        state.prepare('DELETE FROM sessions WHERE id=? OR expires<=?').run(sid, now);
        state
          .prepare('INSERT INTO sessions VALUES(?,?,?,?,?,?)')
          .run(id, target.id, identity.unionId, config.appId, config.tenantKey, now + 1000 * sessionSeconds);
        cookie('session', id, sessionSeconds);
        return native ? json(200, { ok: true }) : redirect(prefix + '/' + auth.view);
      }
      if (path === '/auth/logout' && req.method === 'POST') {
        state.prepare('DELETE FROM sessions WHERE id=?').run(sid);
        cookie('session', '', 0);
        return json(200, { ok: true });
      }
      // Consume the body before checking the current roster and permissions.
      const input = !get && req.method !== 'HEAD' ? await readJsonBody(req) : null;
      const saved =
        !demo &&
        state
          .prepare('SELECT * FROM sessions WHERE id=? AND app_id=? AND tenant=? AND expires>?')
          .get(sid, config.appId, config.tenantKey, now);
      const current = saved && member(saved.union_id);
      const openId = demo
        ? req.headers['x-demo-user'] || 'ou_demo_stu1'
        : current && current.id === saved.uid
          ? current.open_id
          : '';
      const session = resolveSession(db, openId, config);
      requireAuth(session);
      assert(!req.headers['x-attendance-preview'], '工资应用不支持角色预览', 403);
      if (get && path === '/api/me') {
        const { userId, role, name } = session;
        return json(200, {
          mode: config.mode,
          today: clockParts().date,
          session: { userId, role, name },
          ...(demo && {
            demoUsers: db
              .prepare('SELECT name,open_id AS openId,id FROM users WHERE active=1 ORDER BY name')
              .all(),
          }),
        });
      }
      return payrollRoutes({ db, session, url, req, res, json, notices, input });
    } catch (e) {
      if (res.headersSent) return res.end();
      const status = e instanceof AppError ? e.status : e instanceof URIError ? 400 : 500;
      if (status === 500) console.error('[payroll]', e.name, e.code || 'unknown');
      return json(status, {
        error: status === 500 ? '工资服务暂不可用' : e instanceof URIError ? '地址无效' : e.message,
      });
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.on('close', async () => {
    await notices.close();
    state.close();
    if (!shared) db.close();
  });
  return { server, db, state, config, notices };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  const { server, config } = createPayrollServer();
  server.listen(config.port, '127.0.0.1', () =>
    console.log(
      '我的工资 · ' + (config.origin || 'http://127.0.0.1:' + server.address().port) + prefix + '/',
    ),
  );
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close());
}
