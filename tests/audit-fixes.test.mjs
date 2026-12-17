import { markWithdrawalPaid, requestMonthlyWithdrawal } from '../apps/payroll/settlement.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { createAttendanceServer } from '../src/server.mjs';
import { submitPunch, createCorrectionRequest, } from '../src/services/attendance.mjs';
import { extractClientIp, triggerSpotCheck, evaluateNetworkContext } from '../src/services/presence.mjs';
import { loadScheduleContext, resolveUserDaySchedule } from '../src/services/schedule-engine.mjs';

const day = '2026-12-09';
const at = (time, d = day) => new Date(`${d}T${time}+08:00`);
const locFix = (lat, lng, time, d = day) => ({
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
  const call = async (openIdSuffix, path, method = 'GET', body, preview) => {
    const headers = { Origin: root, 'Content-Type': 'application/json', 'X-Demo-User': `ou_demo_${openIdSuffix}` };
    if (preview) headers['X-Attendance-Preview'] = preview;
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

test('教师与组织管理员融合：非教师分组含「老师」字样不再提权，previewRole=teacher 已移除', async t => {
  const { db, call } = await startHttpApp(t);
  const nowIso = at('09:00:00').toISOString();
  db.prepare(`INSERT INTO attendance_groups (id, name, description, created_at, updated_at) VALUES ('grp-fake', '张老师课题组', '', ?, ?)`).run(nowIso, nowIso);
  db.prepare(`UPDATE users SET group_id = 'grp-fake', role = 'user', member_type = 'master', exempt_attendance = 0 WHERE id = 'demo-stu3'`).run();

  const stuMe = await call('stu3', 'me');
  assert.equal(stuMe.status, 200);
  assert.equal(stuMe.result.session.role, 'user');
  assert.equal(stuMe.result.session.isTeacher, false);

  const stu3Row = db.prepare('SELECT * FROM users WHERE id = ?').get('demo-stu3');
  const sched = resolveUserDaySchedule(stu3Row, day, loadScheduleContext(db, ['demo-stu3'], day, day));
  assert.equal(sched.exempt, false);

  // 将成员设为教师后自动融合为组织管理员
  const promote = await call('admin', 'users/demo-stu3', 'PATCH', { memberType: 'teacher', role: 'user' });
  assert.equal(promote.status, 200);
  const teacherMe = await call('stu3', 'me');
  assert.equal(teacherMe.result.session.role, 'org_admin');
  assert.equal(teacherMe.result.session.actualRole, 'org_admin');
  assert.equal(teacherMe.result.session.isTeacher, true);

  // previewRole=teacher 已移除，请求返回 400
  const previewRes = await call('admin', 'me', 'GET', undefined, 'teacher');
  assert.equal(previewRes.status, 400);
});

test('组长不能自审、自改资料、自发提现、编辑组织管理员，也不能调用全员通讯录或删除默认组', async t => {
  const { db, call } = await startHttpApp(t);
  const nowIso = at('09:00:00').toISOString();

  // 1. 组长不能修改自己的用户资料
  const selfPatch = await call('lead', 'users/demo-lead', 'PATCH', { exemptAttendance: true });
  assert.equal(selfPatch.status, 403);

  // 2. 组长不能修改教师/组织管理员资料
  const adminPatch = await call('lead', 'users/demo-admin', 'PATCH', { groupId: 'grp-lab' });
  assert.equal(adminPatch.status, 403);

  // 3. 组长不能人工修正自己的考勤
  const selfManual = await call('lead', 'attendance/manual-correct', 'POST', {
    userId: 'demo-lead', date: day, segmentIndex: 0, kind: 'in', status: 'normal', time: '09:00', note: '自改',
  });
  assert.equal(selfManual.status, 403);

  // 4. 组长不能审核自己的补签申请
  const leadUser = db.prepare('SELECT * FROM users WHERE id = ?').get('demo-lead');
  const corr = createCorrectionRequest(db, leadUser, {
    date: day, segmentIndex: 0, kind: 'in',
    reasonType: 'gps_drift', reasonDetail: '测试自审', requestedTime: '09:00',
  }, at('13:00'));
  const selfReview = await call('lead', `corrections/${corr.id}/review`, 'POST', { decision: 'approved' });
  assert.equal(selfReview.status, 403);

  // 5. 组长不能复核自己的在位抽查
  db.prepare(`
    INSERT INTO spot_checks (id, user_id, date, segment_index, location_id, status, triggered_by, trigger_mode, triggered_at, expires_at, created_at, updated_at)
    VALUES ('sc-self', 'demo-lead', ?, 0, 'loc-imu-cs', 'missed', 'demo-admin', 'manual', ?, ?, ?, ?)
  `).run(day, at('09:30').toISOString(), at('09:40').toISOString(), nowIso, nowIso);
  const selfSpotReview = await call('lead', 'spot-checks/sc-self/review', 'POST', { decision: 'excused', reviewNote: '自审' });
  assert.equal(selfSpotReview.status, 403);

  // 6. 组长不能给自己标记提现已发放
  const selfPay = await call('lead', 'withdrawals/mark-paid', 'POST', { userId: 'demo-lead', month: '2026-12', expectedAmount: 10 });
  assert.equal(selfPay.status, 404); // Withdrawal routes now live only in the payroll service.

  // 7. 组长不能读取全员飞书通讯录
  const dir = await call('lead', 'feishu/directory');
  assert.equal(dir.status, 403);

  // 8. 组织管理员也不能删除 default-group
  const delDefault = await call('admin', 'groups/default-group', 'DELETE');
  assert.equal(delDefault.status, 409);

  // 9. 组长查看工位看板时，非管辖分组的成员姓名被脱敏隐藏
  db.prepare(`INSERT INTO attendance_groups (id, name, description, created_at, updated_at) VALUES ('grp-other', '其他组', '', ?, ?)`).run(nowIso, nowIso);
  db.prepare(`UPDATE users SET group_id = 'grp-other' WHERE id = 'demo-stu4'`).run();
  const board = await call('lead', `workstations/board?date=${day}&period=am&locationId=loc-hohhot-bd`);
  assert.equal(board.status, 200);
  const stu4Occ = board.result.workstations
    .flatMap(w => [...(w.assigneeStates || []), ...(w.assignees || [])])
    .find(o => o.userId === 'demo-stu4');
  assert.ok(stu4Occ);
  assert.equal(stu4Occ.userName, '其他组占用');
  assert.equal(stu4Occ.employeeNo, '');

  // 10. 组织管理员保存普通成员时不清空其地点管理员授权
  db.prepare(`INSERT OR IGNORE INTO location_admins (location_id, user_id) VALUES ('loc-imu-cs', 'demo-stu3')`).run();
  const patchKeepLoc = await call('admin', 'users/demo-stu3', 'PATCH', { role: 'user', memberType: 'phd' });
  assert.equal(patchKeepLoc.status, 200);
  const locAdminRow = db.prepare(`SELECT 1 FROM location_admins WHERE location_id = 'loc-imu-cs' AND user_id = 'demo-stu3'`).get();
  assert.ok(locAdminRow, '保存非组长角色不应清空 location_admins');

  // 11. 组织管理员可为未分组用户创建个人周期排班规则
  db.prepare(`UPDATE users SET group_id = NULL WHERE id = 'demo-stu3'`).run();
  const ungroupedRule = await call('admin', 'schedule-rules', 'POST', {
    name: '未分组个人排班',
    scopeType: 'user',
    scopeId: 'demo-stu3',
    weekdays: [1, 2, 3, 4, 5],
    segments: [{ start: '09:00', end: '12:00', locationMode: 'fixed', locationId: 'loc-imu-cs' }],
  });
  assert.equal(ungroupedRule.status, 200);
});

test('校内日班 18:00 签退缓冲、半段请假签退、防倒序打卡、已发放月份禁止自助补签与 IP 安全边界', async t => {
  const { db, call } = await startHttpApp(t);
  const nowIso = at('09:00:00').toISOString();

  // 1. 校内日班 09:00-18:00 在 18:15 仍可正常签退（消除 60 秒悬崖）
  db.prepare(`DELETE FROM workstation_assignments WHERE user_id = 'demo-stu3'`).run();
  db.prepare(`DELETE FROM schedule_rules WHERE scope_type = 'user' AND scope_id = 'demo-stu3'`).run();
  const r1 = await call('admin', 'schedule-rules', 'POST', {
    name: '校内全日班测试',
    scopeType: 'user',
    scopeId: 'demo-stu3',
    effectiveFrom: '2026-12-01',
    weekdays: [1, 2, 3, 4, 5],
    segments: [{ start: '09:00', end: '18:00', locationMode: 'campus', locationIds: ['loc-imu-cs'], campusSpotProb: 20 }],
  });
  assert.equal(r1.status, 200);
  const locImu = db.prepare('SELECT * FROM locations WHERE id = ?').get('loc-imu-cs');
  submitPunch(db, {
    userId: 'demo-stu3', date: day, segmentIndex: 0, kind: 'in',
    source: 'demo', now: at('09:30:00'), locationInput: locFix(locImu.latitude, locImu.longitude, '09:30:00'),
  });
  // 倒序签退（早于签到时间）应被拦截
  assert.throws(() => submitPunch(db, {
    userId: 'demo-stu3', date: day, segmentIndex: 0, kind: 'out',
    source: 'demo', now: at('09:20:00'), locationInput: locFix(locImu.latitude, locImu.longitude, '09:20:00'),
  }), /不能早于签到时间/);

  // 触发待响应抽查后正常签退，应自动关闭待响应抽查
  const stu3ForSc = db.prepare('SELECT * FROM users WHERE id = ?').get('demo-stu3');
  const daySched = resolveUserDaySchedule(stu3ForSc, day, loadScheduleContext(db, ['demo-stu3'], day, day));
  const sc = await triggerSpotCheck(db, {
    config: { mode: 'demo', remindersEnabled: false, baseUrl: 'https://test.invalid', appId: 'mock' },
    actor: { userId: 'demo-admin', name: '管理员', role: 'org_admin' },
    user: stu3ForSc,
    date: day,
    segmentIndex: 0,
    segment: daySched.segments[0],
    triggerMode: 'manual',
    now: at('11:00:00'),
  });
  const outRes = submitPunch(db, {
    userId: 'demo-stu3', date: day, segmentIndex: 0, kind: 'out',
    source: 'demo', now: at('18:15:00'), locationInput: locFix(locImu.latitude, locImu.longitude, '18:15:00'),
  });
  assert.equal(outRes.record.status, 'normal');
  const scAfter = db.prepare('SELECT status FROM spot_checks WHERE id = ?').get(sc.id);
  assert.equal(scAfter.status, 'excused');

  // 2. 半段请假：14:00 签到后，15:00-18:00 请假仍允许 14:55 签退结算已工作时段
  const nextDay = '2026-12-10';
  db.prepare(`DELETE FROM schedule_rules WHERE scope_type = 'user' AND scope_id = 'demo-stu3'`).run();
  const r2 = await call('admin', 'schedule-rules', 'POST', {
    name: '下午固定班测试',
    scopeType: 'user',
    scopeId: 'demo-stu3',
    weekdays: [1, 2, 3, 4, 5],
    segments: [{ start: '14:00', end: '18:00', locationMode: 'fixed', locationId: 'loc-imu-cs' }],
  });
  assert.equal(r2.status, 200);
  submitPunch(db, {
    userId: 'demo-stu3', date: nextDay, segmentIndex: 0, kind: 'in',
    source: 'demo', now: at('14:00:00', nextDay), locationInput: locFix(locImu.latitude, locImu.longitude, '14:00:00', nextDay),
  });
  db.prepare(`
    INSERT INTO approval_requests (id, kind, open_id, user_id, user_name, status, ranges_json, updated_at)
    VALUES ('wf-half', 'leave', 'ou_demo_stu3', 'demo-stu3', '范海鹏', 'APPROVED', ?, ?)
  `).run(JSON.stringify([{ start: at('15:00:00', nextDay).toISOString(), end: at('18:00:00', nextDay).toISOString() }]), nowIso);
  const halfOut = submitPunch(db, {
    userId: 'demo-stu3', date: nextDay, segmentIndex: 0, kind: 'out',
    source: 'demo', now: at('14:55:00', nextDay), locationInput: locFix(locImu.latitude, locImu.longitude, '14:55:00', nextDay),
  });
  assert.equal(halfOut.record.kind, 'out');

  // 3. 已发放月份禁止普通成员自助补签
  const stu3 = db.prepare('SELECT * FROM users WHERE id = ?').get('demo-stu3');
  requestMonthlyWithdrawal(db, stu3, '2026-12', at('10:00:00', '2027-01-02'));
  markWithdrawalPaid(
    db,
    { userId: 'demo-admin', name: '管理员', role: 'org_admin' },
    { userId: 'demo-stu3', month: '2026-12' },
    at('10:05:00', '2027-01-02'),
  );
  assert.throws(() => createCorrectionRequest(db, stu3, {
    date: '2026-12-11', segmentIndex: 0, kind: 'in',
    reasonType: 'gps_drift', reasonDetail: '封账后补签', requestedTime: '14:00',
  }, at('10:10:00', '2027-01-02')), /已发放封账/);

  // 4. IP 提取遵循 trustedProxyIps，配置白名单但 IP 为空时拒绝 Fail-Open
  const fakeReq = {
    socket: { remoteAddress: '10.0.0.5' },
    headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.5', 'x-real-ip': '198.51.100.2' },
  };
  assert.equal(extractClientIp(fakeReq, []), '10.0.0.5');
  assert.equal(extractClientIp(fakeReq, ['10.0.0.5']), '203.0.113.9');
  db.prepare(`UPDATE locations SET allowed_ips = '203.0.113.0/24' WHERE id = 'loc-imu-cs'`).run();
  const trustEmpty = evaluateNetworkContext(db, {
    userId: 'demo-stu3',
    locationId: 'loc-imu-cs',
    date: day,
    segmentIndex: 0,
    clientIp: '',
  });
  assert.equal(trustEmpty.networkAnomaly, true);
});

test('飞书小组件在占位配置下拒绝发起 tt.login，防止授权码泄露', () => {
  let spec;
  let loginCalled = false;
  const tt = {
    login: () => { loginCalled = true; },
    request: () => { throw new Error('不应发起请求'); },
    openSchema: () => { throw new Error('不应打开链接'); },
  };
  vm.runInNewContext(readFileSync(new URL('../widget/block/index.js', import.meta.url), 'utf8'), {
    Block: b => { spec = b; },
    require: () => ({ baseUrl: 'https://attendance.example.com', appId: 'cli_replace_before_upload' }),
    tt,
  });
  const instance = { data: { ...spec.data }, setData(patch) { Object.assign(this.data, patch); } };
  spec.onLoad.call(instance);
  assert.equal(loginCalled, false);
  assert.match(instance.data.error, /尚未配置/);
});
