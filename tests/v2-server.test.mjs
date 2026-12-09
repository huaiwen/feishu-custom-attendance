import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAttendanceServer } from '../src/server.mjs';

function httpRequest(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request({
      host: '127.0.0.1',
      port,
      path,
      method,
      headers: {
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data = text;
        try { data = JSON.parse(text); } catch { /* raw */ }
        resolve({ status: res.statusCode, headers: res.headers, data });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function startTestServer(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'daka-v2-test-'));
  const dbPath = join(dir, 'test.db');
  const { server, db, config } = createAttendanceServer({ dbPath, ...options });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const close = async () => {
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  };
  return { server, db, config, origin, port, close };
}

test('Demo 模式 HTTP 全链路：看板排布图、基地前缀、工位预约、课表、报告导出与权限预览', async () => {
  const srv = await startTestServer({ env: { PORT: '0' } });
  try {
    const req = async (path, { method = 'GET', body, headers = {} } = {}) => {
      const res = await fetch(`${srv.origin}${path}`, {
        method,
        headers: {
          ...(body !== undefined ? { 'Content-Type': 'application/json', Origin: srv.origin } : {}),
          ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let data = text;
      try { data = JSON.parse(text); } catch { /* csv/html */ }
      return { status: res.status, data, headers: res.headers };
    };

    // 1. Bootstrap /api/me
    const me = await req('/api/me');
    assert.equal(me.status, 200);
    assert.equal(me.data.mode, 'demo');
    assert.equal(me.data.classSlots.length, 4);

    // 2. Dashboard returns floorplans with IMU layout
    const dash = await req('/api/dashboard?period=am');
    assert.equal(dash.status, 200);
    assert.ok(dash.data.floorplans.some(fp => fp.seatPrefix === 'IMU' && fp.layout?.cells?.length > 0));

    // 3. Locations include seatPrefix and layout
    const locs = await req('/api/locations');
    assert.equal(locs.status, 200);
    assert.equal(locs.data.locations.find(l => l.id === 'loc-imu-cs').seatPrefix, 'IMU');

    // 4. Role preview blocks mutating requests and workstation board for ordinary users
    const blocked = await req('/api/locations', {
      method: 'POST',
      headers: { 'X-Attendance-Preview': 'user' },
      body: { name: '测试', latitude: 40.8, longitude: 111.7, radius: 100 },
    });
    assert.equal(blocked.status, 403);

    const wsBlocked = await req('/api/workstations/board', {
      headers: { 'X-Attendance-Preview': 'user' },
    });
    assert.equal(wsBlocked.status, 403);

    const wsListBlocked = await req('/api/workstations', {
      headers: { 'X-Attendance-Preview': 'user' },
    });
    assert.equal(wsListBlocked.status, 403);

    // 5. Courses PUT + GET
    const saveC = await req('/api/users/demo-stu1/courses', {
      method: 'PUT',
      body: { courses: [{ weekday: 2, slotIndex: 2, courseName: '计算理论', classroom: '主楼201', weekParity: 'all' }] },
    });
    assert.equal(saveC.status, 200);
    assert.equal(saveC.data.courses.length, 1);

    // 6. Reports CSV uses unified terminology
    const csvRes = await req(`/api/reports.csv?from=${me.data.today}&to=${me.data.today}`);
    assert.equal(csvRes.status, 200);
    assert.ok(csvRes.data.includes('基地/地点'));
    assert.ok(csvRes.data.includes('工位编号'));
    assert.ok(!csvRes.data.includes('打卡节点'));

    // 7. Built frontend HTML served cleanly at /
    const htmlRes = await req('/');
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.data.includes('<div id="root">'));

    // 8. Batch unassign & reassign users to groups + __unassigned__ filter
    const allUsersBefore = await req('/api/users');
    assert.equal(allUsersBefore.status, 200);
    const targetIds = allUsersBefore.data.users.slice(0, 2).map(u => u.id);
    const unassignRes = await req('/api/users/batch-group', {
      method: 'POST',
      body: { userIds: targetIds, groupId: null },
    });
    assert.equal(unassignRes.status, 200);
    assert.equal(unassignRes.data.updatedCount, targetIds.length);

    const unassignedList = await req('/api/users?groupId=__unassigned__');
    assert.equal(unassignedList.status, 200);
    assert.equal(unassignedList.data.users.length, targetIds.length);
    assert.ok(unassignedList.data.users.every(u => u.groupId === null));

    const groupsRes = await req('/api/groups');
    const firstGroupId = groupsRes.data.groups[0].id;
    const assignRes = await req('/api/users/batch-group', {
      method: 'POST',
      body: { userIds: targetIds, groupId: firstGroupId },
    });
    assert.equal(assignRes.status, 200);
    assert.equal(assignRes.data.updatedCount, targetIds.length);

    // 9. Batch workstation creation supports both string ranges & arrays, and single create binds assignees
    const batchWsRes = await req('/api/workstations/batch', {
      method: 'POST',
      body: { locationId: 'loc-imu-cs', zone: '测试区', seatType: 'shared', codes: 'Z1-Z3，Z4、T9' },
    });
    assert.equal(batchWsRes.status, 200);
    assert.equal(batchWsRes.data.created, 5);

    const singleWsRes = await req('/api/workstations', {
      method: 'POST',
      body: {
        locationId: 'loc-imu-cs',
        zone: '测试区',
        code: 'Z10',
        seatType: 'shared',
        assigneeIds: targetIds,
      },
    });
    assert.equal(singleWsRes.status, 200);
    assert.equal(singleWsRes.data.workstation.assignees.length, targetIds.length);

    // 10. Location admin & group admin scope boundaries
    const locAdminMe = await req('/api/me', {
      headers: { 'X-Attendance-Preview': 'loc:loc-imu-cs' },
    });
    assert.equal(locAdminMe.status, 200);
    assert.deepEqual(locAdminMe.data.session.managedLocationIds, ['loc-imu-cs']);

    const locAdminLocs = await req('/api/locations', {
      headers: { 'X-Attendance-Preview': 'loc:loc-imu-cs' },
    });
    assert.equal(locAdminLocs.status, 200);
    assert.equal(locAdminLocs.data.locations.find(l => l.id === 'loc-imu-cs').canManage, true);
    assert.equal(locAdminLocs.data.locations.find(l => l.id !== 'loc-imu-cs').canManage, false);

    const locAdminAssignable = await req('/api/users?scope=assignable', {
      headers: { 'X-Attendance-Preview': 'loc:loc-imu-cs' },
    });
    assert.equal(locAdminAssignable.status, 200);
    assert.ok(locAdminAssignable.data.users.length >= 2);

    const groupAdminUsers = await req(`/api/users`, {
      headers: { 'X-Attendance-Preview': `group:${firstGroupId}` },
    });
    assert.equal(groupAdminUsers.status, 200);
    assert.ok(groupAdminUsers.data.users.every(u => u.groupId === firstGroupId));

    const groupAdminDash = await req('/api/dashboard', {
      headers: { 'X-Attendance-Preview': `group:${firstGroupId}` },
    });
    assert.equal(groupAdminDash.status, 200);
    assert.ok(Array.isArray(groupAdminDash.data.memberRoster) && groupAdminDash.data.memberRoster.length === groupAdminUsers.data.users.length);
    assert.ok(groupAdminDash.data.memberRoster.every(m => m.groupId === firstGroupId));

    const groupAdminBoard = await req('/api/workstations/board?locationId=loc-imu-cs&period=am', {
      headers: { 'X-Attendance-Preview': `group:${firstGroupId}` },
    });
    assert.equal(groupAdminBoard.status, 200);
    assert.ok(groupAdminBoard.data.myGroupSummary);
    assert.equal(groupAdminBoard.data.myGroupSummary.totalMembers, groupAdminUsers.data.users.length);
    assert.ok(groupAdminBoard.data.workstations.some(w => w.hasMyGroupMember));

    // 11. Today check-in includes eggSummary & eggs CSV settlement export works
    const todayRes = await req('/api/checkin/today');
    assert.equal(todayRes.status, 200);
    assert.equal(todayRes.data.eggSummary.unitRmb, 50);

    const eggsCsvRes = await req(`/api/reports/eggs.csv?from=${me.data.today}&to=${me.data.today}`);
    assert.equal(eggsCsvRes.status, 200);
    assert.ok(eggsCsvRes.data.includes('合计灵石'));
    assert.ok(!eggsCsvRes.data.includes('元'));

    const calRes = await req(`/api/reports/calendar?month=${me.data.today.slice(0, 7)}`);
    assert.equal(calRes.status, 200);
    assert.ok(Array.isArray(calRes.data.days) && calRes.data.days.length >= 28);
    assert.equal(calRes.data.summary.unitRmb, 50);

    // 12. Per-base Spirit Stone pricing, trusted IP subnets, group spot-check settings, and spot-check lifecycle
    const imuBefore = locs.data.locations.find(l => l.id === 'loc-imu-cs');
    const patchLocRes = await req('/api/locations/loc-imu-cs', {
      method: 'PATCH',
      body: {
        name: imuBefore.name,
        shortName: imuBefore.shortName,
        seatPrefix: imuBefore.seatPrefix,
        address: imuBefore.address,
        latitude: imuBefore.latitude,
        longitude: imuBefore.longitude,
        radius: imuBefore.radius,
        coordinateSystem: imuBefore.coordinateSystem,
        indoorTolerant: imuBefore.indoorTolerant,
        color: imuBefore.color,
        eggUnitRmb: 100,
        allowedIps: '202.207.12.0/24',
      },
    });
    assert.equal(patchLocRes.status, 200);
    const locsAfterPatch = await req('/api/locations');
    const imuAfterPatch = locsAfterPatch.data.locations.find(l => l.id === 'loc-imu-cs');
    assert.equal(imuAfterPatch.eggUnitRmb, 100);
    assert.equal(imuAfterPatch.allowedIps, '202.207.12.0/24');

    const trigRes = await req('/api/spot-checks/trigger', {
      method: 'POST',
      body: { userId: 'demo-stu1', segmentIndex: 0, windowMin: 15 },
    });
    assert.equal(trigRes.status, 200);
    assert.equal(trigRes.data.spotCheck.status, 'pending');

    const confirmRes = await req(`/api/spot-checks/${trigRes.data.spotCheck.id}/confirm`, {
      method: 'POST',
      headers: { 'X-Forwarded-For': '202.207.12.66' },
      body: {
        userId: 'demo-stu1',
        latitude: imuAfterPatch.latitude,
        longitude: imuAfterPatch.longitude,
        accuracy: 10,
        coordinateSystem: 'gcj02',
        locatedAt: new Date().toISOString(),
        networkType: 'wifi',
      },
    });
    assert.equal(confirmRes.status, 200);
    assert.equal(confirmRes.data.spotCheck.status, 'passed');
    assert.equal(confirmRes.data.spotCheck.networkAnomaly, false);

    const reviewRes = await req(`/api/spot-checks/${trigRes.data.spotCheck.id}/review`, {
      method: 'POST',
      body: { action: 'excused', note: '测试核验通过' },
    });
    assert.equal(reviewRes.status, 200);
    assert.equal(reviewRes.data.spotCheck.status, 'excused');

    const listScRes = await req('/api/spot-checks');
    assert.equal(listScRes.status, 200);
    assert.ok(listScRes.data.spotChecks.some(c => c.id === trigRes.data.spotCheck.id));
    assert.ok(listScRes.data.trustMap && listScRes.data.trustMap['demo-stu1']);

    // 13. Focus status pill & Spirit Stone cultivation ring / companion stats on /api/checkin/today
    const focusRes = await req('/api/me/focus-status', {
      method: 'PUT',
      body: { focusStatus: '写论文' },
    });
    assert.equal(focusRes.status, 200);
    assert.equal(focusRes.data.focusStatus, '写论文');

    const todayAfterFocus = await req('/api/checkin/today');
    assert.equal(todayAfterFocus.status, 200);
    assert.equal(todayAfterFocus.data.eggSummary.cultivation.focusStatus, '写论文');
    assert.ok(typeof todayAfterFocus.data.eggSummary.today.hint === 'string' && todayAfterFocus.data.eggSummary.today.hint.length > 0);
  } finally {
    await srv.close();
  }
});

test('飞书模式安全边界：未登录拦截、SQLite 持久化会话与小组件身份校验', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'daka-v2-feishu-'));
  const dbPath = join(dir, 'feishu.db');
  const env = {
    PORT: '0',
    FEISHU_APP_ID: 'cli_testapp001',
    FEISHU_APP_SECRET: 'test_secret_value_123456',
    BASE_URL: 'https://14.103.72.107:8443',
    ADMIN_OPEN_IDS: 'ou_admin001',
    FEISHU_WIDGET_ORIGIN: 'https://test.feishu.cn',
  };
  const feishuMocks = {
    exchangeCode: async ({ code }) => {
      if (code !== 'valid_sso_code') throw new Error('bad code');
      return { openId: 'ou_admin001', name: '怀文', tenantKey: 'tk_1', employeeNo: 'T001' };
    },
    exchangeBlockCode: async ({ code }) => {
      if (code !== 'widget_code') throw new Error('bad widget code');
      return { openId: 'ou_admin001', tenantKey: 'tk_1' };
    },
  };

  let srv = createAttendanceServer({ env, dbPath, feishuMocks });
  await new Promise(resolve => srv.server.listen(0, '127.0.0.1', resolve));
  const port = srv.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const hostHeader = '14.103.72.107:8443';

  try {
    // 1. Unauthenticated /api/me returns 401
    const unauth = await httpRequest(port, '/api/me', { headers: { Host: hostHeader } });
    assert.equal(unauth.status, 401);

    // 2. SSO bootstrap + exchange creates persistent SQLite session
    const bootRes = await httpRequest(port, '/api/auth/bootstrap', { headers: { Host: hostHeader } });
    assert.equal(bootRes.status, 200);
    const ssoCookie = bootRes.headers['set-cookie'][0].split(';')[0];

    const loginRes = await httpRequest(port, '/auth/feishu', {
      method: 'POST',
      headers: {
        Host: hostHeader,
        Origin: 'https://14.103.72.107:8443',
        Cookie: ssoCookie,
      },
      body: { nonce: bootRes.data.nonce, code: 'valid_sso_code' },
    });
    assert.equal(loginRes.status, 200);
    const sessionCookie = loginRes.headers['set-cookie'][0].split(';')[0];

    // 3. Restart server cleanly -> session MUST STILL WORK from SQLite!
    await new Promise(resolve => srv.server.close(resolve));
    srv = createAttendanceServer({ env, dbPath, feishuMocks });
    await new Promise(resolve => srv.server.listen(0, '127.0.0.1', resolve));
    const port2 = srv.server.address().port;

    const authed = await httpRequest(port2, '/api/me', {
      headers: { Host: hostHeader, Cookie: sessionCookie },
    });
    assert.equal(authed.status, 200);
    assert.equal(authed.data.session.role, 'org_admin');
    assert.equal(authed.data.session.name, '怀文');
    assert.ok(authed.data.session.userId); // Bootstrap admin automatically persisted with full userId!

    // 4. Widget endpoint works with block code
    const widgetRes = await httpRequest(port2, '/api/widget/today', {
      method: 'POST',
      headers: { Host: hostHeader, Origin: 'https://test.feishu.cn' },
      body: { code: 'widget_code' },
    });
    assert.equal(widgetRes.status, 200);
    assert.ok(Array.isArray(widgetRes.data.punches));
  } finally {
    await new Promise(resolve => srv.server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
