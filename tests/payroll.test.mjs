import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase } from '../src/db/index.mjs';
import { createPayrollServer, payrollConfig } from '../apps/payroll/server.mjs';
import { payrollFixture, payrollEnv } from './payroll-fixture.mjs';
import { createAttendanceServer } from '../src/server.mjs';

const origin = payrollEnv.PAYROLL_ORIGIN;
const month = '2026-11';
const uid = 'demo-stu3';
function request(port, path, who, body, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/payroll' + path,
        method: options.method || (body ? 'POST' : 'GET'),
        headers: {
          Host: 'lab.invalid',
          Origin: origin,
          'Content-Type': 'application/json',
          Cookie: who ? 'payroll_session=pay-demo-' + who : '',
          ...options.headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (b) => chunks.push(b));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString();
          resolve({
            status: res.statusCode,
            raw,
            data: raw.startsWith('{') ? JSON.parse(raw) : null,
            cookie: res.headers['set-cookie']?.[0]?.split(';')[0],
            headers: res.headers,
          });
        });
      },
    );
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}
function seed(db) {
  db.exec(
    "UPDATE users SET union_id='on_'||id; UPDATE users SET group_id='default-group' WHERE id='demo-stu4'",
  );
  const date = month + '-11';
  const write =
    db.prepare(`INSERT INTO punch_records(id,user_id,group_id,date,segment_index,kind,scheduled_start,scheduled_end,
    punched_at,status,location_id,location_name,workstation_label,distance,accuracy,gps_tolerant_used,latitude,longitude,coordinate_system,located_at,source,created_at)
    VALUES (?,?,'grp-lab',?,0,?,'09:00','12:00',?,'normal','loc-imu-cs','模拟地点','A1',0,0,0,0,0,'gcj02',?,'demo',?)`);
  for (const kind of ['in', 'out']) {
    const at = date + 'T' + (kind === 'in' ? '09' : '12') + ':00:00+08:00';
    write.run('test-' + kind, uid, date, kind, at, at, at);
  }
}
async function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-16T10:00:00+08:00') });
  const db = openDatabase(':memory:', { mode: 'demo' });
  seed(db);
  t.after(() => db.close());
  const cards = [];
  const app = await payrollFixture(t, db, {
    sendCard: async (m) => cards.push(m),
    exchangeCode: async ({ code }) => ({
      openId: 'ou_different_app',
      unionId: 'on_' + uid,
      tenantKey: code === 'ok' ? 'test-lab' : 'wrong-lab',
    }),
  });
  return { ...app, cards, call: (...args) => request(app.port, ...args) };
}

test('生产配置缺失、复用应用或状态库时安全退出', () => {
  for (const bad of [
    { NODE_ENV: 'production' },
    { PAYROLL_DB_PATH: '/tmp/test.db' },
    { ...payrollEnv, FEISHU_APP_ID: payrollEnv.PAYROLL_APP_ID },
    { ...payrollEnv, TIMETABLE_APP_ID: payrollEnv.PAYROLL_APP_ID },
    { ...payrollEnv, PAYROLL_TENANT_KEY: '' },
    { ...payrollEnv, PAYROLL_ORIGIN: 'https://lab.invalid/path' },
  ]) {
    assert.throws(() => payrollConfig(bad));
  }
  assert.throws(() => payrollConfig(payrollEnv, '/tmp/lib.db', '/tmp/lib.db.timetable'));
  assert.throws(() => payrollConfig(payrollEnv, '/tmp/lib.db', '/tmp/lib.db'));
});
test('独立工资登录只接受本租户唯一在职账号，登录码不能重放，其他应用会话无效', async (t) => {
  const { db, call } = await fixture(t);
  for (const path of ['/api/slip', '/api/team.csv', '/api/me', '/api/locations']) {
    assert.equal(
      (
        await call(path, null, null, {
          headers: {
            Cookie: 'timetable_session=pay-' + uid + '; attendance_session=pay-' + uid,
            'X-Demo-User': 'ou_demo_admin',
          },
        })
      ).status,
      401,
    );
  }
  const login = async (code) => {
    const r = await call('/api/auth/bootstrap');
    assert.equal(r.data.appId, payrollEnv.PAYROLL_APP_ID);
    const options = { headers: { Cookie: r.cookie } };
    const result = await call('/auth/feishu', null, { nonce: r.data.nonce, code }, options);
    assert.equal((await call('/auth/feishu', null, { nonce: r.data.nonce, code }, options)).status, 403);
    return result;
  };
  assert.equal((await login('foreign')).status, 403);
  const session = await login('ok');
  assert.match(
    session.headers['set-cookie'][0],
    /Path=\/payroll\/; HttpOnly; SameSite=Lax; Max-Age=28800; Secure/,
  );
  const options = { headers: { Cookie: session.cookie } };
  const me = await call('/api/me', null, null, options);
  assert.equal(me.data.session.userId, uid);
  assert.doesNotMatch(me.raw, /openId|unionId|demoUsers|appSecret/);
  assert.match(me.headers['cache-control'], /no-store/);
  db.exec("UPDATE users SET union_id='on_demo-stu3' WHERE id='demo-stu2'");
  assert.equal((await call('/api/me', null, null, options)).status, 401);
  assert.equal((await login('ok')).status, 403);
  db.exec("UPDATE users SET union_id='on_demo-stu2' WHERE id='demo-stu2'");
  assert.equal((await call('/auth/logout', null, {}, options)).status, 200);
  assert.equal((await call('/api/me', null, null, options)).status, 401);
  db.exec("UPDATE users SET active=0 WHERE id='demo-stu3'");
  assert.equal((await call('/api/me', 'stu3')).status, 401);
});
test('网页登录不申请日历权限，通知链接仅还原应用内的有效月份和页签', async (t) => {
  const { call } = await fixture(t);
  for (const view of ['team/2026-11', '//outside.invalid']) {
    const init = await call('/auth/login?view=' + encodeURIComponent(view));
    const u = new URL(init.headers.location);
    assert.equal(u.searchParams.has('scope'), false);
    assert.equal(u.searchParams.get('redirect_uri'), origin + '/payroll/auth/callback');
    const cb = await call('/auth/callback?code=ok&state=' + u.searchParams.get('state'), null, null, {
      headers: { Cookie: init.cookie },
    });
    assert.equal(cb.headers.location, view.startsWith('team') ? '/payroll/#team/2026-11' : '/payroll/');
  }
});
test('工资明细、发放及两种 CSV 分别限制到本人和负责范围，组长不能自发或查看教师工资', async (t) => {
  const { db, call } = await fixture(t);
  db.exec("UPDATE users SET member_type='teacher' WHERE id='demo-stu2'");
  const mine = await call('/api/slip?month=' + month, 'stu3');
  assert.equal(mine.data.slip.totalStones, 18.75);
  assert.equal(mine.data.slip.canRequest, true);
  assert.doesNotMatch(mine.raw, /longitude|latitude|clientIp|open_id|union_id|subnet|notes_json/);
  for (const path of [
    '/api/slip?userId=demo-stu1',
    '/api/team',
    '/api/team.csv',
    '/api/reports/eggs.csv',
    '/api/locations',
  ]) {
    assert.equal((await call(path, 'stu3')).status, 403, path);
  }
  for (const other of ['demo-stu4', 'demo-stu2', 'demo-admin', 'demo-lead']) {
    for (const path of [
      '/api/team.csv',
      '/api/reports/eggs.csv',
      ...(other === 'demo-lead' ? [] : ['/api/slip']),
    ]) {
      assert.equal((await call(path + '?userId=' + other, 'lead')).status, 403, path);
    }
    assert.equal(
      (await call('/api/withdrawals/mark-paid', 'lead', { userId: other, month, expectedAmount: 1 })).status,
      403,
    );
  }
  assert.equal((await call('/api/withdrawals/request', 'stu4', { userId: uid, month })).status, 403);
  assert.equal(
    (
      await call(
        '/api/withdrawals/request',
        'stu3',
        { month },
        { headers: { Origin: 'https://other.invalid' } },
      )
    ).status,
    403,
  );
  assert.equal((await call('/api/slip?month=2026-13', 'stu3')).status, 400);
  assert.equal((await call('/api/team?status=paid&month=' + month, 'lead')).data.rows.length, 0);
  const roster = await call('/api/team?month=' + month, 'lead');
  assert.deepEqual(roster.data.rows.map((r) => r.userId).sort(), ['demo-stu1', 'demo-stu3']);
  assert.equal(db.prepare('SELECT count(*) n FROM spirit_withdrawals').get().n, 0);
  db.exec("DELETE FROM group_admins WHERE user_id='demo-lead'");
  assert.equal((await call('/api/team', 'lead')).status, 403);
});
test('重复领取和发放不重复通知，原申请、实发与重新核算差额可追踪，通知无金额和备注', async (t) => {
  const { db, cards, call } = await fixture(t);
  const path = '/api/withdrawals/';
  const apply = (expectedAmount) => call(path + 'request', 'stu3', { month, expectedAmount });
  assert.equal((await apply(18)).status, 409);
  assert.equal((await apply(18.75)).data.withdrawal.status, 'requested');
  const cardCount = cards.length;
  assert.ok(cardCount > 0);
  assert.equal((await apply(18.75)).status, 200);
  assert.equal(cards.length, cardCount);
  db.exec("UPDATE punch_records SET punched_at='2026-11-11T13:00:00+08:00' WHERE id='test-out'");
  const pay = (expectedAmount) =>
    call(path + 'mark-paid', 'lead', { month, userId: uid, note: '=private-note', expectedAmount });
  assert.equal((await pay(18.75)).status, 409);
  assert.equal((await pay(25)).data.withdrawal.amountRmb, 25);
  assert.equal((await pay(25)).status, 409);
  assert.equal(cards.length, cardCount + 1);
  for (const card of cards) {
    assert.ok(card.unionId && !card.openId);
    assert.equal(card.appId, payrollEnv.PAYROLL_APP_ID);
    assert.doesNotMatch(JSON.stringify(card.card), /private-note|18\.75|25 元/);
  }
  db.exec("UPDATE punch_records SET punched_at='2026-11-11T14:00:00+08:00' WHERE id='test-out'");
  const paid = (await call('/api/slip?month=' + month, 'stu3')).data.slip;
  assert.deepEqual([paid.amountRmb, paid.calculatedStones, paid.difference], [25, 31.25, 6.25]);
  const csv = await call('/api/team.csv?month=' + month + '&status=paid', 'lead');
  assert.match(csv.raw, /"'=private-note"/);
  assert.match(csv.raw, /已发放/);
  assert.equal(csv.raw.trim().split('\n').length, 2);
  assert.equal((await call('/api/notices', 'stu3')).data.notices.length, 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM spirit_withdrawals').get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM audit_logs WHERE action LIKE 'withdrawal.%'").get().n, 2);
});
test('两套独立 SQLite 连接共享已生效工时，工资端只写结算并隔离登录状态，打卡无工资入口', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-16T10:00:00+08:00') });
  const dir = mkdtempSync(join(tmpdir(), 'payroll-integration-'));
  const dbPath = join(dir, 'test.db');
  const old = createAttendanceServer({ env: { PORT: '0' }, dbPath });
  seed(old.db);
  const next = createPayrollServer({ env: payrollEnv, dbPath, feishuMocks: { sendCard: async () => {} } });
  for (const { server } of [old, next])
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const app of [next, old]) await new Promise((r) => app.server.close(r));
    rmSync(dir, { recursive: true, force: true });
  });
  next.state
    .prepare('INSERT INTO sessions VALUES(?,?,?,?,?,?)')
    .run(
      'pay-' + uid,
      uid,
      'on_' + uid,
      payrollEnv.PAYROLL_APP_ID,
      payrollEnv.PAYROLL_TENANT_KEY,
      Date.now() + 30000,
    );
  const snapshot = () => old.db.prepare('SELECT * FROM punch_records ORDER BY id').all();
  const before = snapshot();
  next.state
    .prepare('INSERT INTO sessions VALUES(?,?,?,?,?,?)')
    .run(
      'pay-demo-admin',
      'demo-admin',
      'on_demo-admin',
      payrollEnv.PAYROLL_APP_ID,
      payrollEnv.PAYROLL_TENANT_KEY,
      Date.now() + 30000,
    );
  const cap = await request(
    next.server.address().port,
    '/api/locations/loc-imu-cs/reward',
    'admin',
    { expectedUnit: 50, expectedFullHours: 8, fullHours: 6, eggUnitRmb: 80 },
    { method: 'PUT' },
  );
  assert.equal(cap.status, 200);
  assert.equal(
    old.db.prepare("SELECT egg_unit_rmb FROM locations WHERE id='loc-imu-cs'").get().egg_unit_rmb,
    80,
  );
  assert.equal(
    Number(old.db.prepare("SELECT value FROM kv_meta WHERE key='punch_rate:test-in'").get().value),
    50,
  );
  const apply = await request(next.server.address().port, '/api/withdrawals/request', 'stu3', {
    month,
    expectedAmount: 18.75,
  });
  assert.equal(apply.status, 200);
  assert.equal(
    old.db.prepare('SELECT status FROM spirit_withdrawals WHERE user_id=?').get(uid).status,
    'requested',
  );
  assert.deepEqual(snapshot(), before);
  const root = 'http://127.0.0.1:' + old.server.address().port;
  for (const path of [
    'withdrawals',
    'withdrawals/request',
    'withdrawals/mark-paid',
    'reports/eggs.csv',
    'locations/loc-imu-cs/reward',
  ]) {
    const method = path.endsWith('reward') ? 'PUT' : path.includes('withdrawals/') ? 'POST' : 'GET';
    const r = await fetch(root + '/api/' + path, {
      method,
      headers: { Origin: root, 'Content-Type': 'application/json' },
    });
    assert.equal(r.status, 404, path);
  }
  for (const path of [
    'checkin/today',
    'reports/calendar?month=' + month,
    'reports?from=2026-11-01&to=2026-11-30',
    'locations',
    'integration/status',
  ]) {
    const r = await fetch(root + '/api/' + path, { headers: { 'X-Demo-User': 'ou_demo_admin' } });
    assert.equal(r.status, 200);
    assert.doesNotMatch(
      await r.text(),
      /"(withdrawal|prevMonthWithdrawal|eggs|eggUnitRmb|egg_unit_rmb|rewardRmb|workEggs|bonusEggs|totalRewardRaw)"|withdrawal\.request/,
    );
  }
});
