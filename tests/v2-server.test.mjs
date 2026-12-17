import {createTimetableServer} from '../apps/timetable/server.mjs';
import {isoWeekday} from '../src/services/geo.mjs';
import { courseFixture } from './timetable-fixture.mjs';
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
    assert.equal(me.data.classSlots, undefined);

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

    // 5. Both timetable read and write APIs have left the attendance service.
    const saveC = await req('/api/users/demo-stu1/courses', {
      method: 'PUT',
      body: { courses: [{ weekday: 2, slotIndex: 2, courseName: '计算理论', classroom: '主楼201', weekParity: 'all' }] },
    });
    assert.equal(saveC.status, 404);
    assert.equal((await req('/api/users/demo-stu1/courses')).status,404);
    assert.equal((await req('/api/course-change-requests')).status,404);
    // Move today's seeded lesson through the independent service so that the
    // later spot check is eligible on every weekday.
    const timetable = createTimetableServer({env:{},dbPath:srv.config.dbPath,statePath:':memory:'});
    await new Promise(resolve=>timetable.server.listen(0,'127.0.0.1',resolve));
    try {
      const ttOrigin='http://127.0.0.1:'+timetable.server.address().port;
      const url=ttOrigin+'/timetable/api/users/demo-stu1/courses';
      const updated=await fetch(url,{method:'PUT',headers:{Origin:ttOrigin,'Content-Type':'application/json','X-Demo-User':'ou_demo_admin'},
        body:JSON.stringify({courses:[{weekday:isoWeekday(me.data.today)%7+1,slotIndex:2,courseName:'计算理论'}]})});
      assert.equal(updated.status,200);
      assert.equal((await (await fetch(url)).json()).courses.length,1);
    } finally { await new Promise(resolve=>timetable.server.close(resolve)); }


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

    // 11. Attendance no longer returns payroll or offers settlement exports
    const todayRes = await req('/api/checkin/today');
    assert.equal(todayRes.status, 200);
    assert.equal(todayRes.data.eggSummary.unitRmb, undefined);

    const eggsCsvRes = await req(`/api/reports/eggs.csv?from=${me.data.today}&to=${me.data.today}`);
    assert.equal(eggsCsvRes.status, 404);

    const calRes = await req(`/api/reports/calendar?month=${me.data.today.slice(0, 7)}`);
    assert.equal(calRes.status, 200);
    assert.ok(Array.isArray(calRes.data.days) && calRes.data.days.length >= 28);
    assert.equal(calRes.data.summary.unitRmb, undefined);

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
        allowedIps: '202.207.12.0/24',
      },
    });
    assert.equal(patchLocRes.status, 200);
    const locsAfterPatch = await req('/api/locations');
    const imuAfterPatch = locsAfterPatch.data.locations.find(l => l.id === 'loc-imu-cs');
    assert.equal(imuAfterPatch.eggUnitRmb, undefined);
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
    assert.equal(todayAfterFocus.data.eggSummary.today.hint, undefined);
  } finally {
    await srv.close();
  }
});

test('飞书模式安全边界：未登录拦截、SQLite 持久化会话与小组件身份校验', async t => {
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

    // 5. OAuth login preserves spotcheck= anchor
    const oauthSpot = await httpRequest(port2, '/auth/login?view=spotcheck%3D12345678-abcd-ef01', {
      headers: { Host: hostHeader },
    });
    assert.equal(oauthSpot.status, 302);
    const savedNonce = srv.db.prepare("SELECT return_to FROM oauth_nonces WHERE type = 'oauth' ORDER BY expires_at DESC LIMIT 1").get();
    assert.equal(savedNonce.return_to, '/#spotcheck=12345678-abcd-ef01');

    // 6. group_admin cannot delete or hijack another group's schedule rule, nor create workstation in unmanaged base
    const nowIso = new Date().toISOString();
    srv.db.prepare("INSERT INTO attendance_groups(id, name, created_at, updated_at) VALUES ('g-a', 'A组', ?, ?), ('g-b', 'B组', ?, ?)").run(nowIso, nowIso, nowIso, nowIso);
    srv.db.prepare("INSERT INTO locations(id, name, latitude, longitude, radius, created_at, updated_at) VALUES ('loc-1', '基地1', 40.81, 111.68, 200, ?, ?)").run(nowIso, nowIso);
    srv.db.prepare("INSERT INTO users(id, open_id, name, group_id, role, active, feishu_status, created_at, updated_at) VALUES ('u-lead-a', 'ou_lead_a', '组长A', 'g-a', 'group_admin', 1, 'active', ?, ?), ('u-stu-b', 'ou_stu_b', '成员B', 'g-b', 'user', 1, 'active', ?, ?)").run(nowIso, nowIso, nowIso, nowIso);
    srv.db.prepare("INSERT INTO group_admins(group_id, user_id) VALUES ('g-a', 'u-lead-a')").run();
    srv.db.prepare("INSERT INTO schedule_rules(id, scope_type, scope_id, name, weekdays_json, segments_json, active, created_at, updated_at) VALUES ('rule-user-b', 'user', 'u-stu-b', 'B个人规则', '[1,2,3]', '[{\"start\":\"09:00\",\"end\":\"12:00\",\"locationMode\":\"fixed\",\"locationId\":\"loc-1\"}]', 1, ?, ?)").run(nowIso, nowIso);
    srv.db.prepare("INSERT INTO sessions(id, open_id, expires_at, created_at) VALUES ('sid-lead-a', 'ou_lead_a', ?, ?)").run(Date.now() + 60_000, nowIso);

    const delCrossRule = await httpRequest(port2, '/api/schedule-rules/rule-user-b', {
      method: 'DELETE',
      headers: { Host: hostHeader, Origin: 'https://14.103.72.107:8443', Cookie: 'attendance_session=sid-lead-a' },
      body: {},
    });
    assert.equal(delCrossRule.status, 403);

    const hijackRule = await httpRequest(port2, '/api/schedule-rules/rule-user-b', {
      method: 'PATCH',
      headers: { Host: hostHeader, Origin: 'https://14.103.72.107:8443', Cookie: 'attendance_session=sid-lead-a' },
      body: { scopeType: 'group', scopeId: 'g-a', name: '劫持', weekdays: [1], segments: [{ start: '09:00', end: '12:00', locationMode: 'fixed', locationId: 'loc-1' }] },
    });
    assert.equal(hijackRule.status, 403);

    const createWsUnauth = await httpRequest(port2, '/api/users/u-lead-a/workstations', {
      method: 'PUT',
      headers: { Host: hostHeader, Origin: 'https://14.103.72.107:8443', Cookie: 'attendance_session=sid-lead-a' },
      body: { workstations: [{ locationId: 'loc-1', code: 'ILLEGAL-1', isPrimary: true }] },
    });
    assert.equal(createWsUnauth.status, 403);

    // 7. Dual timetable one-time lock & tiered approval HTTP flow
    srv.db.prepare("INSERT INTO users(id, open_id, name, group_id, role, active, feishu_status, created_at, updated_at) VALUES ('u-stu-a', 'ou_stu_a', '学生A', 'g-a', 'user', 1, 'active', ?, ?)").run(nowIso, nowIso);
    srv.db.prepare("INSERT INTO sessions(id, open_id, expires_at, created_at) VALUES ('sid-stu-a', 'ou_stu_a', ?, ?)").run(Date.now() + 60_000, nowIso);

    const ttPort = await courseFixture(t,srv.db,env.BASE_URL);
    const crossApp = await httpRequest(ttPort,'/timetable/api/me',{headers:{Host:hostHeader,Cookie:sessionCookie}});
    assert.equal(crossApp.status,401);
    // Student A sets regular courses once -> locked
    const firstReg = await httpRequest(ttPort, '/timetable/api/users/me/courses', {
      method: 'PUT',
      headers: { Host: hostHeader, Origin: 'https://14.103.72.107:8443', Cookie: 'timetable_session=sid-u-stu-a' },
      body: { courses: [{ weekday: 1, slotIndex: 1, courseName: '数据结构', classroom: '主楼102', weekParity: 'all' }] },
    });
    assert.equal(firstReg.status, 200);
    assert.equal(firstReg.data.regular.locked, true);

    // Second direct PUT fails with 409
    const secondReg = await httpRequest(ttPort, '/timetable/api/users/me/courses', {
      method: 'PUT',
      headers: { Host: hostHeader, Origin: 'https://14.103.72.107:8443', Cookie: 'timetable_session=sid-u-stu-a' },
      body: { courses: [{ weekday: 3, slotIndex: 2, courseName: '操作系统', classroom: '主楼202', weekParity: 'all' }] },
    });
    assert.equal(secondReg.status, 409);

    // Submit regular change request -> group_admin CANNOT approve (403), org_admin/teacher CAN approve (200)
    const reqReg = await httpRequest(ttPort, '/timetable/api/course-change-requests', {
      method: 'POST',
      headers: { Host: hostHeader, Origin: 'https://14.103.72.107:8443', Cookie: 'timetable_session=sid-u-stu-a' },
      body: { kind: 'regular', reason: '调课至周三', courses: [{ weekday: 3, slotIndex: 2, courseName: '操作系统', classroom: '主楼202', weekParity: 'all' }] },
    });
    assert.equal(reqReg.status, 200);
    const regReqId = reqReg.data.request.id;

    const leadDeniedReg = await httpRequest(ttPort, `/timetable/api/course-change-requests/${regReqId}/review`, {
      method: 'POST',
      headers: { Host: hostHeader, Origin: 'https://14.103.72.107:8443', Cookie: 'timetable_session=sid-u-lead-a' },
      body: { decision: 'approved' },
    });
    assert.equal(leadDeniedReg.status, 403);

    const adminApprovedReg = await httpRequest(ttPort, `/timetable/api/course-change-requests/${regReqId}/review`, {
      method: 'POST',
      headers: { Host: hostHeader, Origin: 'https://14.103.72.107:8443', Cookie: `timetable_session=sid-${authed.data.session.userId}` },
      body: { decision: 'approved', reviewNote: '教师组同意' },
    });
    assert.equal(adminApprovedReg.status, 200);

    // Student A sets exam courses once -> locked -> submits exam change -> group_admin CAN approve (200)
    const firstExam = await httpRequest(ttPort, '/timetable/api/users/me/exam-courses', {
      method: 'PUT',
      headers: { Host: hostHeader, Origin: 'https://14.103.72.107:8443', Cookie: 'timetable_session=sid-u-stu-a' },
      body: { examStartDate: '2026-12-28', examEndDate: '2027-01-03', courses: [{ examDate: '2026-12-28', slotIndex: 1, courseName: '算法期末', classroom: '301' }] },
    });
    assert.equal(firstExam.status, 200);
    assert.equal(firstExam.data.exam.locked, true);

    const reqExam = await httpRequest(ttPort, '/timetable/api/course-change-requests', {
      method: 'POST',
      headers: { Host: hostHeader, Origin: 'https://14.103.72.107:8443', Cookie: 'timetable_session=sid-u-stu-a' },
      body: { kind: 'exam', reason: '改期至周二', examStartDate: '2026-12-28', examEndDate: '2027-01-03', courses: [{ examDate: '2026-12-29', slotIndex: 1, courseName: '算法期末', classroom: '302' }] },
    });
    assert.equal(reqExam.status, 200);

    const leadApprovedExam = await httpRequest(ttPort, `/timetable/api/course-change-requests/${reqExam.data.request.id}/review`, {
      method: 'POST',
      headers: { Host: hostHeader, Origin: 'https://14.103.72.107:8443', Cookie: 'timetable_session=sid-u-lead-a' },
      body: { decision: 'approved', reviewNote: '组长同意' },
    });
    assert.equal(leadApprovedExam.status, 200);
  } finally {
    await new Promise(resolve => srv.server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('飞书模式管理操作自动推送机器人卡片：权限变更、考勤组成员变更、调班与工位绑定', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'daka-v2-notify-'));
  const dbPath = join(dir, 'notify.db');
  const sentCards = [];
  const env = {
    PORT: '0',
    FEISHU_APP_ID: 'cli_test_notify_http',
    FEISHU_APP_SECRET: 'test_secret_notify_123',
    BASE_URL: 'https://14.103.72.107:8443',
    ADMIN_OPEN_IDS: 'ou_orgadmin01',
    REMINDERS_ENABLED: 'true',
  };
  const feishuMocks = {
    sendCard: async ({ openId, card }) => {
      sentCards.push({
        openId,
        title: card.header?.title?.content || '',
        text: card.body?.elements?.[0]?.text?.content || '',
        button: card.body?.elements?.find(e => e.tag === 'button')?.text?.content || '',
      });
      return `msg_${sentCards.length}`;
    },
  };

  const srv = createAttendanceServer({ env, dbPath, feishuMocks });
  await new Promise(resolve => srv.server.listen(0, '127.0.0.1', resolve));
  const port = srv.server.address().port;
  const hostHeader = '14.103.72.107:8443';
  const adminHeaders = {
    Host: hostHeader,
    Origin: 'https://14.103.72.107:8443',
    Cookie: 'attendance_session=sid-org-admin',
  };
  const flushAsync = () => new Promise(resolve => setTimeout(resolve, 40));

  try {
    const nowIso = new Date().toISOString();
    srv.db.prepare("INSERT INTO attendance_groups(id, name, created_at, updated_at) VALUES ('g-phd', '博士打卡', ?, ?), ('g-all', '全员打卡考勤组', ?, ?)").run(nowIso, nowIso, nowIso, nowIso);
    srv.db.prepare("INSERT INTO locations(id, name, short_name, seat_prefix, latitude, longitude, radius, created_at, updated_at) VALUES ('loc-1', '计算机学院', '计院', 'IMU', 40.81, 111.68, 200, ?, ?)").run(nowIso, nowIso);
    srv.db.prepare(`
      INSERT INTO users(id, open_id, name, group_id, role, active, feishu_status, app_reachable, created_at, updated_at) VALUES
        ('u-admin', 'ou_orgadmin01', '杨洋', NULL, 'org_admin', 1, 'active', 'ok', ?, ?),
        ('u-lead', 'ou_lead001', '张怀文', 'g-phd', 'user', 1, 'active', 'ok', ?, ?),
        ('u-stu1', 'ou_stu001', '安卓奥博', 'g-all', 'user', 1, 'active', 'ok', ?, ?),
        ('u-stu2', 'ou_stu002', '张亚杰', 'g-all', 'user', 1, 'active', 'ok', ?, ?)
    `).run(nowIso, nowIso, nowIso, nowIso, nowIso, nowIso, nowIso, nowIso);
    srv.db.prepare("INSERT INTO sessions(id, open_id, expires_at, created_at) VALUES ('sid-org-admin', 'ou_orgadmin01', ?, ?)").run(Date.now() + 60_000, nowIso);

    // 1. Assign u-lead as group admin of 博士打卡 -> triggers 权限变更 card with 立即体验
    const patchGrp = await httpRequest(port, '/api/groups/g-phd', {
      method: 'PATCH',
      headers: adminHeaders,
      body: { name: '博士打卡', description: '', classExemptMode: 'any_overlap', spotCheckProb: 0, spotCheckWindowMin: 15, adminIds: ['u-lead'] },
    });
    assert.equal(patchGrp.status, 200);
    await flushAsync();

    const permCard = sentCards.find(c => c.openId === 'ou_lead001' && c.title === '权限变更');
    assert.ok(permCard, '应向新任分组负责人发送权限变更卡片');
    assert.ok(permCard.text.includes('考勤组：博士打卡'));
    assert.ok(permCard.text.includes('操作人：杨洋'));
    assert.equal(permCard.button, '立即体验');

    // 2. Batch move u-stu1 & u-stu2 into 博士打卡 -> triggers 你管理的考勤组发生了变更 to u-lead AND member cards to students
    sentCards.length = 0;
    const batchMove = await httpRequest(port, '/api/users/batch-group', {
      method: 'POST',
      headers: adminHeaders,
      body: { userIds: ['u-stu1', 'u-stu2'], groupId: 'g-phd' },
    });
    assert.equal(batchMove.status, 200);
    await flushAsync();

    const grpChgCard = sentCards.find(c => c.openId === 'ou_lead001' && c.title === '你管理的考勤组发生了变更');
    assert.ok(grpChgCard, '应向考勤组负责人发送成员增加通知');
    assert.ok(grpChgCard.text.includes('考勤组：博士打卡'));
    assert.ok(grpChgCard.text.includes('安卓奥博') && grpChgCard.text.includes('张亚杰'));
    assert.ok(grpChgCard.text.includes('操作人：杨洋'));
    assert.ok(sentCards.some(c => c.openId === 'ou_stu001' && c.title === '你的考勤分组/规则已更新'));
    assert.ok(sentCards.some(c => c.openId === 'ou_stu002' && c.title === '你的考勤分组/规则已更新'));

    // 3. Assign u-lead as location admin -> triggers 工作基地 权限变更 card
    sentCards.length = 0;
    const patchLoc = await httpRequest(port, '/api/locations/loc-1', {
      method: 'PATCH',
      headers: adminHeaders,
      body: {
        name: '计算机学院',
        shortName: '计院',
        seatPrefix: 'IMU',
        address: '主楼',
        latitude: 40.81,
        longitude: 111.68,
        radius: 200,
        coordinateSystem: 'gcj02',
        indoorTolerant: true,
        color: '#3370ff',
        adminIds: ['u-lead'],
      },
    });
    assert.equal(patchLoc.status, 200);
    await flushAsync();
    const locPermCard = sentCards.find(c => c.openId === 'ou_lead001' && c.title === '权限变更' && c.text.includes('工作基地：计算机学院'));
    assert.ok(locPermCard, '应向新任基地管理员发送工作基地权限变更卡片');

    // 4. Bind workstation to u-stu1 -> triggers 工位绑定变更 card
    sentCards.length = 0;
    const putWs = await httpRequest(port, '/api/users/u-stu1/workstations', {
      method: 'PUT',
      headers: adminHeaders,
      body: { workstations: [{ locationId: 'loc-1', code: 'A1', isPrimary: true }] },
    });
    assert.equal(putWs.status, 200);
    await flushAsync();
    assert.ok(sentCards.some(c => c.openId === 'ou_stu001' && c.title === '你的工位绑定发生了变更' && c.text.includes('IMU-A1')));

    // 5. Schedule override -> triggers 排班变更 card
    sentCards.length = 0;
    const overrideRes = await httpRequest(port, '/api/schedule-overrides', {
      method: 'POST',
      headers: adminHeaders,
      body: { userIds: ['u-stu1'], dates: ['2026-12-20'], isRestDay: true, note: '学术活动调休' },
    });
    assert.equal(overrideRes.status, 200);
    await flushAsync();
    assert.ok(sentCards.some(c => c.openId === 'ou_stu001' && c.title === '你的排班发生了变更' && c.text.includes('学术活动调休')));

    // 6. Workbench in-app notification center API + /api/me + /api/dashboard + /api/checkin/today + /api/widget/today
    srv.db.prepare("INSERT INTO sessions(id, open_id, expires_at, created_at) VALUES ('sid-lead', 'ou_lead001', ?, ?), ('sid-stu1', 'ou_stu001', ?, ?)").run(Date.now() + 60_000, nowIso, Date.now() + 60_000, nowIso);
    const leadHeaders = { Host: hostHeader, Origin: 'https://14.103.72.107:8443', Cookie: 'attendance_session=sid-lead' };
    const stuHeaders = { Host: hostHeader, Origin: 'https://14.103.72.107:8443', Cookie: 'attendance_session=sid-stu1' };

    const leadMe = await httpRequest(port, '/api/me', { headers: leadHeaders });
    assert.equal(leadMe.status, 200);
    assert.ok(leadMe.data.unreadNotificationsCount >= 3, '组长工作台应显示权限变更与考勤组变更未读提醒');

    const leadDash = await httpRequest(port, '/api/dashboard?includeFloorplans=0', { headers: leadHeaders });
    assert.equal(leadDash.status, 200);
    assert.ok(leadDash.data.recentNotifications.some(n => n.title === '权限变更'));
    assert.ok(leadDash.data.recentNotifications.some(n => n.title === '你管理的考勤组发生了变更'));

    const stuToday = await httpRequest(port, '/api/checkin/today', { headers: stuHeaders });
    assert.equal(stuToday.status, 200);
    assert.ok(stuToday.data.recentNotifications.some(n => n.title === '你的排班发生了变更'));
    assert.ok(stuToday.data.recentNotifications.some(n => n.title === '你的工位绑定发生了变更'));

    const stuNotifs = await httpRequest(port, '/api/notifications?unreadOnly=1', { headers: stuHeaders });
    assert.equal(stuNotifs.status, 200);
    assert.ok(stuNotifs.data.unreadCount >= 3);

    // Mark single notification read
    const firstId = stuNotifs.data.notifications[0].id;
    const readOne = await httpRequest(port, '/api/notifications/read', {
      method: 'POST',
      headers: stuHeaders,
      body: { id: firstId },
    });
    assert.equal(readOne.status, 200);
    assert.equal(readOne.data.unreadCount, stuNotifs.data.unreadCount - 1);

    // Mark all read
    const readAll = await httpRequest(port, '/api/notifications/read', {
      method: 'POST',
      headers: stuHeaders,
      body: { all: true },
    });
    assert.equal(readAll.status, 200);
    assert.equal(readAll.data.unreadCount, 0);
  } finally {
    await new Promise(resolve => srv.server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
