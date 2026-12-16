import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, formatPrefixedSeatCode } from '../src/db/index.mjs';
import { evaluateLocation, isoWeekday } from '../src/services/geo.mjs';
import {
  saveWorkstation, saveLocationLayout, saveUserCourses,
  createWorkstationBooking, buildWorkstationBoard, isoWeekNumber,
} from '../src/services/workstations.mjs';
import {
  submitPunch, createCorrectionRequest, reviewCorrectionRequest,
  adminDirectCorrect, buildAttendanceReport, buildDashboard, formatReportCsv,
  computeDayEggStats, effectiveHoursToEggStats, buildUserEggSummary,
  requestMonthlyWithdrawal, markWithdrawalPaid,
} from '../src/services/attendance.mjs';
import {
  saveUserRegularCourses, saveUserExamCourses, getUserCourseBundle,
  createCourseChangeRequest, reviewCourseChangeRequest, cancelCourseChangeRequest,
} from '../src/services/courses.mjs';
import { resolveSession } from '../src/services/access.mjs';
import { applyDirectorySync } from '../src/services/feishu-api.mjs';
import { createReminderService, buildWidgetPayload, listUserNotifications } from '../src/services/reminders.mjs';
import { createWorkflowService } from '../src/services/workflows.mjs';
import {
  evaluateNetworkContext, extractClientIp, triggerSpotCheck, confirmSpotCheck, reviewSpotCheck, getVoidedSegmentKeys,
  computeUserTrustProfile, buildSpotCheckCard,
} from '../src/services/presence.mjs';

const actor = { userId: 'demo-admin', name: '张老师' };

test('工位前缀拼接：自动拼接且不重复叠加', () => {
  assert.equal(formatPrefixedSeatCode('IMU', 'F2'), 'IMU-F2');
  assert.equal(formatPrefixedSeatCode('imu', 'T1'), 'IMU-T1');
  assert.equal(formatPrefixedSeatCode('IMU', 'IMU-A1'), 'IMU-A1');
  assert.equal(formatPrefixedSeatCode('', 'A1'), 'A1');
});

test('GPS 定位判定：室内宽容模式允许合理室内误差，严格模式拒绝且远距离始终拒绝', () => {
  const now = new Date('2026-12-09T01:00:00Z');
  const locTolerant = {
    name: '计算机学院', latitude: 40.814426, longitude: 111.689252,
    radius: 100, coordinate_system: 'gcj02', indoor_tolerant: 1,
  };
  const locStrict = { ...locTolerant, indoor_tolerant: 0 };

  // Slightly offset (~55m) with 85m indoor GPS accuracy: fails strict, passes indoor-tolerant!
  const indoorFix = {
    latitude: 40.81492, longitude: 111.689252, accuracy: 85,
    coordinateSystem: 'gcj02', locatedAt: now.toISOString(),
  };
  const res = evaluateLocation(locTolerant, indoorFix, now);
  assert.equal(res.gpsTolerantUsed, true);
  assert.ok(res.distance > 40 && res.distance < 70);

  assert.throws(() => evaluateLocation(locStrict, indoorFix, now), /有效围栏范围内/);

  // Far away (~1.1 km) must always be rejected even with indoor_tolerant = 1
  const farFix = {
    latitude: 40.824426, longitude: 111.689252, accuracy: 20,
    coordinateSystem: 'gcj02', locatedAt: now.toISOString(),
  };
  assert.throws(() => evaluateLocation(locTolerant, farFix, now), /有效围栏范围内/);
});

test('严格零宽限上下线判定与防重复提交', () => {
  const db = openDatabase(':memory:', { mode: 'demo', seedDemo: true });
  const nowLate = new Date('2026-12-09T09:01:00+08:00'); // 1 minute past 09:00 => late (晚到)
  // Ensure 2026-12-09 is a weekday (Wednesday)
  assert.equal(isoWeekday('2026-12-09'), 3);

  const r1 = submitPunch(db, {
    userId: 'demo-stu3', // Fan Haipeng -> IMU-F1
    date: '2026-12-09',
    segmentIndex: 0,
    kind: 'in',
    locationInput: {
      latitude: 40.814426, longitude: 111.689252, accuracy: 15,
      coordinateSystem: 'gcj02', locatedAt: nowLate.toISOString(),
    },
    source: 'demo',
    now: nowLate,
  });
  assert.equal(r1.record.status, 'late');
  assert.ok(r1.record.workstation_label.startsWith('IMU-F1'));

  // Duplicate submission must fail with 409
  assert.throws(() => submitPunch(db, {
    userId: 'demo-stu3',
    date: '2026-12-09',
    segmentIndex: 0,
    kind: 'in',
    locationInput: {
      latitude: 40.814426, longitude: 111.689252, accuracy: 15,
      coordinateSystem: 'gcj02', locatedAt: nowLate.toISOString(),
    },
    source: 'demo',
    now: nowLate,
  }), /请勿重复提交/);
});

test('IMU 7x4 课表联动考勤（上课中免登）+ 共享工位冲突/临时空闲推演 + 房间排布图', () => {
  const db = openDatabase(':memory:', { mode: 'demo', seedDemo: true });
  const wednesday = '2026-12-09';
  // Clear seeded courses for stu1 & stu2 so we test cleanly on Wednesday (weekday=3)
  saveUserCourses(db, actor, 'demo-stu1', [
    { weekday: 3, slotIndex: 1, courseName: '机器学习前沿', classroom: '主楼 302', weekParity: 'all' },
  ]);
  saveUserCourses(db, actor, 'demo-stu2', []);

  // At 09:30 AM: stu1 is in class (上课中), stu2 is expected on shared desk IMU-F2 => NO conflict!
  const boardAm = buildWorkstationBoard(db, { locationId: 'loc-imu-cs', date: wednesday, period: 'am' }, new Date('2026-12-09T09:30:00+08:00'));
  assert.equal(boardAm.seatPrefix, 'IMU');
  assert.ok(boardAm.layout && boardAm.layout.cells.length > 0);
  const f2 = boardAm.workstations.find(w => w.code === 'F2');
  assert.equal(f2.displayCode, 'IMU-F2');
  assert.equal(f2.status, 'expected'); // Only stu2 occupying
  assert.equal(f2.assigneeStates.find(s => s.userId === 'demo-stu1').presence, 'in_class');

  // At 15:00 PM: NEITHER stu1 nor stu2 has PM class => shared desk IMU-F2 reports CONFLICT!
  const boardPm = buildWorkstationBoard(db, { locationId: 'loc-imu-cs', date: wednesday, period: 'pm' }, new Date('2026-12-09T15:00:00+08:00'));
  const f2Pm = boardPm.workstations.find(w => w.code === 'F2');
  assert.equal(f2Pm.status, 'conflict');

  // stu1 books temporary desk IMU-T1 for PM
  const t1 = boardPm.workstations.find(w => w.code === 'T1');
  assert.equal(t1.displayCode, 'IMU-T1');
  assert.equal(t1.canBook, true);
  createWorkstationBooking(db, actor, 'demo-stu1', { workstationId: t1.id, date: wednesday, period: 'pm' });

  // Report for Wednesday shows stu1 AM as in_class (上课中), NOT missing!
  const users = db.prepare('SELECT * FROM users WHERE id = ?').all('demo-stu1');
  const rep = buildAttendanceReport(db, users, { from: wednesday, to: wednesday }, new Date('2026-12-09T20:00:00+08:00'));
  const amIn = rep.nodes.find(n => n.segmentIndex === 0 && n.kind === 'in');
  assert.equal(amIn.status, 'in_class');
  assert.equal(amIn.courses[0].courseName, '机器学习前沿');

  const csv = formatReportCsv(rep);
  assert.ok(csv.includes('上课中'));
  assert.ok(csv.includes('IMU-F2'));
  assert.ok(csv.includes('IMU-T1'));

  // Test saving a custom floorplan layout
  const savedLayout = saveLocationLayout(db, actor, 'loc-imu-cs', {
    cols: 4,
    rows: 3,
    cells: [
      { id: 'w1', row: 0, col: 0, rowSpan: 2, colSpan: 1, kind: 'landmark', landmarkType: 'window', label: '窗户' },
      { id: 'd1', row: 0, col: 1, rowSpan: 1, colSpan: 1, kind: 'desk', workstationId: f2.id },
      { id: 'o1', row: 2, col: 0, rowSpan: 1, colSpan: 4, kind: 'landmark', landmarkType: 'office', label: '办公室' },
    ],
  });
  assert.equal(savedLayout.cells.length, 3);
});

test('补登申诉与管理员人工修正全流程 + 报告统计超31天', () => {
  const db = openDatabase(':memory:', { mode: 'demo', seedDemo: true });
  const pastDay = '2026-12-08'; // Tuesday
  const stu = db.prepare('SELECT * FROM users WHERE id = ?').get('demo-stu3');
  const now = new Date('2026-12-09T10:00:00+08:00');

  const req = createCorrectionRequest(db, stu, {
    date: pastDay, segmentIndex: 0, kind: 'in',
    reasonType: 'gps_drift', reasonDetail: '实验室 402 室内定位漂移', requestedTime: '08:55',
  }, now);
  assert.equal(req.status, 'pending');

  const reviewed = reviewCorrectionRequest(db, actor, req.id, { decision: 'approved', reviewNote: '核实在岗同意补登' }, now);
  assert.equal(reviewed.status, 'approved');

  // Verify report reflects corrected normal node & supports > 31 days (e.g. 60 days)
  const rep = buildAttendanceReport(db, [stu], { from: '2026-10-15', to: '2026-12-10' }, now);
  const fixedNode = rep.nodes.find(n => n.date === pastDay && n.segmentIndex === 0 && n.kind === 'in');
  assert.equal(fixedNode.status, 'normal');
  assert.equal(fixedNode.record.source, 'manual_correction');

  // Admin direct correction
  adminDirectCorrect(db, actor, {
    userId: 'demo-stu3', date: pastDay, segmentIndex: 0, kind: 'out', status: 'normal', note: '现场确认下线',
  }, now);
  const rep2 = buildAttendanceReport(db, [stu], { from: pastDay, to: pastDay }, now);
  assert.equal(rep2.nodes.find(n => n.segmentIndex === 0 && n.kind === 'out').status, 'normal');
});

test('请假审批自动免登 + 未匹配成员审批不再静默丢弃且同步后自动回绑 + 230013 熔断', async () => {
  const db = openDatabase(':memory:', { mode: 'feishu', seedDemo: false });
  const config = {
    mode: 'feishu',
    baseUrl: 'https://14.103.72.107:8443',
    appId: 'cli_test',
    appSecret: 'secret',
    adminOpenIds: ['ou_admin001'],
    remindersEnabled: true,
    workflows: {
      enabled: true,
      definitions: {
        leave: { code: 'LEAVE_CODE', id: '1001' },
        overtime: { code: 'OT_CODE', id: '1002' },
      },
      appToken: 'appToken12345',
      tableId: 'tblTable12345',
    },
  };

  // Mock Feishu SDK returning a leave approval for a user NOT YET imported into local DB!
  const mockApi = {
    subscribe: async () => ({}),
    send: async () => 'om_msg1',
    archive: async () => 'rec_1',
    instance: async id => ({
      instance_code: id,
      approval_code: 'LEAVE_CODE',
      open_id: 'ou_newstu99',
      user_name: '新同学',
      status: 'APPROVED',
      form: JSON.stringify([{
        type: 'dateInterval',
        value: { start: '2026-12-09T08:00:00+08:00', end: '2026-12-09T18:30:00+08:00' },
      }]),
    }),
  };

  const wf = createWorkflowService({ db, config, api: mockApi });
  wf.acceptApprovalEvent({ approval_code: 'LEAVE_CODE', instance_code: 'INST_001', status: 'APPROVED', event_id: 'ev1' });
  await wf.run();

  // MUST NOT be silently dropped!
  const stored = db.prepare('SELECT * FROM approval_requests WHERE id = ?').get('INST_001');
  assert.ok(stored);
  assert.equal(stored.user_id, null);
  assert.equal(stored.status, 'APPROVED');

  // Now sync & import ou_newstu99 via Feishu directory -> approval automatically rebinds!
  const syncRes = applyDirectorySync(db, {
    departments: [{ id: 'od_1', name: '博士研究生', parentId: '', memberCount: 1 }],
    users: [{
      openId: 'ou_newstu99', unionId: 'on_1', userId: 'u_1', name: '新同学', enName: '',
      avatarUrl: '', employeeNo: 'D2026001', departmentIds: ['od_1'], departmentPath: '博士研究生',
      jobTitle: '', feishuWorkStation: '', feishuStatus: 'active',
    }],
    capabilities: { employeeNoSynced: true, departmentIdsSynced: true, employmentInfoSynced: false },
  }, { userId: null, name: '系统' }, { importOpenIds: ['ou_newstu99'], targetGroupId: 'default-group', adminOpenIds: ['ou_admin001'] });
  assert.equal(syncRes.reboundApprovals, 1);

  const rebound = db.prepare('SELECT * FROM approval_requests WHERE id = ?').get('INST_001');
  assert.ok(rebound.user_id);

  // Verify leave auto-exempts attendance on 2026-12-09!
  db.prepare(`
    INSERT INTO locations(id, name, short_name, seat_prefix, latitude, longitude, radius, created_at, updated_at)
    VALUES ('loc1', '计算机学院', '计算机学院', 'IMU', 40.81, 111.68, 200, '2026-12-01', '2026-12-01')
  `).run();
  db.prepare(`
    INSERT INTO schedule_rules(id, scope_type, scope_id, name, weekdays_json, segments_json, active, created_at, updated_at)
    VALUES ('r1', 'group', 'default-group', '工作日', '[1,2,3,4,5]', '[{"start":"09:00","end":"12:00","locationMode":"fixed","locationId":"loc1"}]', 1, '2026-12-01', '2026-12-01')
  `).run();

  const u = db.prepare('SELECT * FROM users WHERE open_id = ?').get('ou_newstu99');
  const rep = buildAttendanceReport(db, [u], { from: '2026-12-09', to: '2026-12-09' }, new Date('2026-12-09T20:00:00+08:00'));
  assert.equal(rep.totals.missing, 0);
  assert.equal(rep.totals.onLeave, 2);

  // Test low-noise mode silence before shift + 230013 circuit breaker at +5m post-start
  let sendAttempts = 0;
  let fakeNow = Date.parse('2026-12-10T08:46:00+08:00');
  const rem = createReminderService({
    db,
    config,
    now: () => fakeNow,
    sendCard: async () => {
      sendAttempts++;
      const err = new Error('发送失败（错误码 230013）');
      err.feishuCode = 230013;
      throw err;
    },
  });
  await rem.run();
  assert.equal(sendAttempts, 0); // low_noise stays completely silent before 09:00!

  fakeNow = Date.parse('2026-12-10T09:06:00+08:00');
  await rem.run();
  assert.equal(sendAttempts, 1);
  assert.equal(db.prepare('SELECT app_reachable FROM users WHERE id = ?').get(u.id).app_reachable, 'out_of_scope');
  // Second run must NOT retry the out_of_scope user!
  await rem.run();
  assert.equal(sendAttempts, 1);
});

test('每日累计工时与灵石核算（1灵石=1元）：满8h拿满基地日上限，超过2h等比例，抽查作废段自动扣除', () => {
  const makePair = (seg, inTime, outTime, eggUnitRmb = 50) => ([
    { segmentIndex: seg, kind: 'in', eggUnitRmb, record: { punchedAt: `2026-12-09T${inTime}:00+08:00` } },
    { segmentIndex: seg, kind: 'out', eggUnitRmb, record: { punchedAt: `2026-12-09T${outTime}:00+08:00` } },
  ]);

  // 8.0h and 9.5h both cap at 50 Spirit Stones (= ¥50)
  const fullDay = computeDayEggStats([...makePair(0, '08:30', '12:30'), ...makePair(1, '14:00', '18:00')], { date: '2026-12-09' });
  assert.equal(fullDay.hours, 8);
  assert.equal(fullDay.eggs, 50);
  assert.equal(fullDay.eggLabel, '50');
  assert.equal(fullDay.rewardRmb, 50);

  const overDay = computeDayEggStats([...makePair(0, '08:00', '12:30'), ...makePair(1, '14:00', '19:00')], { date: '2026-12-09' });
  assert.equal(overDay.hours, 9.5);
  assert.equal(overDay.eggs, 50);
  assert.equal(overDay.rewardRmb, 50);

  // Per-base pricing: 4h @ 50 (IMU) + 4h @ 100 (纪委) = 75 Spirit Stones (= ¥75)
  const multiBaseDay = computeDayEggStats(
    [...makePair(0, '08:30', '12:30', 50), ...makePair(1, '14:00', '18:00', 100)],
    { date: '2026-12-09' },
  );
  assert.equal(multiBaseDay.hours, 8);
  assert.equal(multiBaseDay.eggs, 75);
  assert.equal(multiBaseDay.rewardRmb, 75);

  // Single high-value base: 4h @ 100 = 50 Spirit Stones (= ¥50)
  const jwHalfDay = computeDayEggStats(makePair(1, '14:00', '18:00', 100), { date: '2026-12-09' });
  assert.equal(jwHalfDay.eggs, 50);
  assert.equal(jwHalfDay.rewardRmb, 50);

  // Voided spot-check segment is excluded from Spirit Stones
  const voidedSet = new Set(['u1:2026-12-09:0']);
  const afterVoid = computeDayEggStats(
    [
      ...makePair(0, '08:30', '12:30', 50).map(n => ({ ...n, userId: 'u1' })),
      ...makePair(1, '14:00', '18:00', 100).map(n => ({ ...n, userId: 'u1' })),
    ],
    { date: '2026-12-09', voidedSegs: voidedSet },
  );
  assert.equal(afterVoid.hours, 4);
  assert.equal(afterVoid.eggs, 50);
  assert.equal(afterVoid.rewardRmb, 50);

  // 6.0h -> 37.5 Spirit Stones (= ¥37.50)
  const sixDay = computeDayEggStats([...makePair(0, '09:00', '12:00'), ...makePair(1, '14:30', '17:30')], { date: '2026-12-09' });
  assert.equal(sixDay.hours, 6);
  assert.equal(sixDay.eggs, 37.5);
  assert.equal(sixDay.eggLabel, '37.5');
  assert.equal(sixDay.rewardRmb, 37.5);

  // 4.0h -> 25 Spirit Stones (= ¥25)
  const fourDay = computeDayEggStats(makePair(1, '14:00', '18:00'), { date: '2026-12-09' });
  assert.equal(fourDay.hours, 4);
  assert.equal(fourDay.eggs, 25);
  assert.equal(fourDay.eggLabel, '25');
  assert.equal(fourDay.rewardRmb, 25);

  // 2.4h (> 2h) -> 15 Spirit Stones (= ¥15)
  const over2Day = computeDayEggStats(makePair(0, '09:00', '11:24'), { date: '2026-12-09' });
  assert.equal(over2Day.hours, 2.4);
  assert.equal(over2Day.eggs, 15);
  assert.equal(over2Day.rewardRmb, 15);

  // Exactly 2.0h (<= 2h) -> 0 Spirit Stones, ¥0
  const exact2Day = computeDayEggStats(makePair(0, '09:00', '11:00'), { date: '2026-12-09' });
  assert.equal(exact2Day.hours, 2);
  assert.equal(exact2Day.eggs, 0);
  assert.equal(exact2Day.rewardRmb, 0);

  // Sum effective hours cleanly across month (1:1 Spirit Stones = RMB)
  const sum = effectiveHoursToEggStats(fullDay.effectiveHours + sixDay.effectiveHours + fourDay.effectiveHours);
  assert.equal(sum.eggs, 112.5);
  assert.equal(sum.rewardRmb, 112.5);
});

test('零硬件网络环境异常判定与在位抽查作废链路', async () => {
  const db = openDatabase(':memory:', { mode: 'demo', seedDemo: true });
  const stu = db.prepare('SELECT * FROM users WHERE id = ?').get('demo-stu1');
  assert.ok(stu);

  // Configure trusted subnet on IMU base
  db.prepare('UPDATE locations SET allowed_ips = ?, egg_unit_rmb = ? WHERE id = ?').run('202.207.12.0/24', 50, 'loc-imu-cs');

  // Matching trusted subnet + wifi -> clean
  const cleanNet = evaluateNetworkContext(db, {
    userId: stu.id,
    locationId: 'loc-imu-cs',
    date: '2026-12-10',
    segmentIndex: 0,
    clientIp: '202.207.12.88',
    networkType: 'wifi',
  });
  assert.equal(cleanNet.networkAnomaly, false);
  assert.equal(cleanNet.clientSubnet, '202.207.12.*');

  // Different egress subnet (e.g. cellular or external Wi-Fi) -> flagged as network anomaly
  const oddNet = evaluateNetworkContext(db, {
    userId: stu.id,
    locationId: 'loc-imu-cs',
    date: '2026-12-10',
    segmentIndex: 0,
    clientIp: '111.19.45.77',
    networkType: '4g',
  });
  assert.equal(oddNet.networkAnomaly, true);
  assert.ok(oddNet.networkAnomalyReason.includes('信任出口网段'));

  // Manual spot check -> GPS + network confirm -> admin void -> reflected in getVoidedSegmentKeys
  const config = { mode: 'demo', baseUrl: 'http://127.0.0.1:3000' };
  const triggered = await triggerSpotCheck(db, {
    config,
    sendCard: null,
    actor,
    user: stu,
    date: '2026-12-10',
    segmentIndex: 0,
    segment: { locationId: 'loc-imu-cs', locationName: '内蒙古大学计算机学院', workstationLabel: 'IMU-A1' },
    windowMin: 15,
    triggerMode: 'manual',
    now: new Date('2026-12-10T10:00:00+08:00'),
  });
  assert.equal(triggered.status, 'pending');

  const loc = db.prepare('SELECT latitude, longitude FROM locations WHERE id = ?').get('loc-imu-cs');
  const confirmed = await confirmSpotCheck(db, {
    config,
    updateCard: null,
    userId: stu.id,
    spotCheckId: triggered.id,
    locationPayload: {
      latitude: loc.latitude,
      longitude: loc.longitude,
      accuracy: 15,
      coordinateSystem: 'gcj02',
      locatedAt: '2026-12-10T10:03:00+08:00',
    },
    clientIp: '202.207.12.88',
    networkType: 'wifi',
    now: new Date('2026-12-10T10:03:00+08:00'),
  });
  assert.equal(confirmed.status, 'passed');
  assert.equal(confirmed.networkAnomaly, false);

  const reviewed = reviewSpotCheck(db, {
    actor,
    spotCheckId: triggered.id,
    action: 'voided',
    note: '现场核实不在工位',
  });
  assert.equal(reviewed.status, 'voided');

  const voided = getVoidedSegmentKeys(db, [stu.id], '2026-12-10', '2026-12-10');
  assert.equal(voided.has(`${stu.id}:2026-12-10:0`), true);
  assert.equal(reviewed.bonusEggs, 0);
});

test('连续签到满3天自动发忘签补救卡（幂等）、签到彩蛋奖励、信用自适应权重与防白干提醒', async () => {
  const db = openDatabase(':memory:', { mode: 'demo', seedDemo: true });
  // Clear today-dependent seeded demo courses so this test is deterministic on any weekday (including Mondays)
  db.prepare('DELETE FROM user_courses WHERE user_id = ?').run('demo-stu1');
  const stu = db.prepare('SELECT * FROM users WHERE id = ?').get('demo-stu1');
  const loc = db.prepare('SELECT * FROM locations WHERE id = ?').get('loc-imu-cs');
  const config = { mode: 'feishu', baseUrl: 'https://14.103.72.107:8443', appId: 'cli_test', remindersEnabled: true, adminOpenIds: [] };

  // 1. Seed 5 consecutive weekdays (Mon Nov 30 - Fri Dec 4, 2026) -> crosses 3-day milestone -> unlocks 1 coupon
  const fiveDays = ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'];
  for (const d of fiveDays) {
    db.prepare(`
      INSERT OR REPLACE INTO punch_records(
        id, user_id, group_id, date, segment_index, kind, scheduled_start, scheduled_end,
        punched_at, status, location_id, location_name, workstation_label, source, network_anomaly, created_at
      ) VALUES (?, ?, ?, ?, 0, 'in', '09:00', '12:00', ?, 'normal', ?, ?, 'IMU-A1', 'demo', 0, ?)
    `).run(`p-s-in-${d}`, stu.id, stu.group_id || '', d, `${d}T08:55:00+08:00`, loc.id, loc.name, `${d}T08:55:00+08:00`);
    db.prepare(`
      INSERT OR REPLACE INTO punch_records(
        id, user_id, group_id, date, segment_index, kind, scheduled_start, scheduled_end,
        punched_at, status, location_id, location_name, workstation_label, source, network_anomaly, created_at
      ) VALUES (?, ?, ?, ?, 0, 'out', '09:00', '12:00', ?, 'normal', ?, ?, 'IMU-A1', 'demo', 0, ?)
    `).run(`p-s-out-${d}`, stu.id, stu.group_id || '', d, `${d}T12:05:00+08:00`, loc.id, loc.name, `${d}T12:05:00+08:00`);
  }

  // Day 3 (Wed Dec 2) unlocks 1 makeup coupon; Fri Dec 4 (5 days) stays at 1 coupon until Day 6
  const sum1 = buildUserEggSummary(db, stu, new Date('2026-12-04T19:00:00+08:00'));
  assert.equal(sum1.cultivation.streakDays, 5);
  assert.equal(sum1.cultivation.streakRewardCycle, 3);
  assert.equal(sum1.cultivation.streakDaysToNext, 1);
  assert.equal(sum1.cultivation.makeupCoupons, 1);
  assert.equal(sum1.cultivation.justUnlockedCoupon, true);

  // Second evaluation on the same streak must be idempotent (still 1 coupon, not 2!)
  const sum2 = buildUserEggSummary(db, stu, new Date('2026-12-04T19:05:00+08:00'));
  assert.equal(sum2.cultivation.makeupCoupons, 1);
  assert.equal(sum2.cultivation.justUnlockedCoupon, false);

  // 2. Spend 1 makeup coupon -> auto-approves correction & restores punch without admin review
  const corr = createCorrectionRequest(db, stu, {
    date: '2026-12-07',
    segmentIndex: 0,
    kind: 'in',
    reasonType: 'forgot',
    reasonDetail: '忘记点了，用补救卡恢复',
    requestedTime: '08:58',
    useCoupon: true,
  }, new Date('2026-12-08T10:00:00+08:00'));
  assert.equal(corr.status, 'approved');
  assert.equal(corr.used_coupon, 1);
  assert.equal(db.prepare('SELECT makeup_coupons FROM users WHERE id = ?').get(stu.id).makeup_coupons, 0);

  // 3. Spot check ("签到彩蛋 · 你没溜吧？") grants +0.05 bonus eggs cleanly
  const sc = await triggerSpotCheck(db, {
    config: { mode: 'demo', baseUrl: config.baseUrl },
    sendCard: null,
    actor,
    user: stu,
    date: '2026-12-04',
    segmentIndex: 0,
    segment: { locationId: loc.id, locationName: loc.name, workstationLabel: 'IMU-A1' },
    windowMin: 15,
    triggerMode: 'auto',
    now: new Date('2026-12-04T10:00:00+08:00'),
  });
  const scDone = await confirmSpotCheck(db, {
    config: { mode: 'demo', baseUrl: config.baseUrl },
    updateCard: null,
    userId: stu.id,
    spotCheckId: sc.id,
    locationPayload: {
      latitude: loc.latitude,
      longitude: loc.longitude,
      accuracy: 10,
      coordinateSystem: 'gcj02',
      locatedAt: '2026-12-04T10:02:00+08:00',
    },
    clientIp: '202.207.12.88',
    networkType: 'wifi',
    now: new Date('2026-12-04T10:02:00+08:00'),
  });
  assert.equal(scDone.bonusEggs, 1);

  // 3b. Monthly withdrawal: current month blocked until next month 1st; completed previous month (2026-11) can request & be marked paid
  assert.throws(
    () => requestMonthlyWithdrawal(db, stu, '2026-12', new Date('2026-12-04T19:00:00+08:00')),
    /尚未结束/,
  );
  const wReq = requestMonthlyWithdrawal(db, stu, '2026-11', new Date('2026-12-04T19:00:00+08:00'));
  assert.equal(wReq.status, 'requested');
  assert.ok(wReq.totalStones > 0);
  assert.equal(wReq.amountRmb, wReq.totalStones);

  const wPaid = markWithdrawalPaid(db, actor, { userId: stu.id, month: '2026-11', note: '已微信转账' }, new Date('2026-12-05T10:00:00+08:00'));
  assert.equal(wPaid.status, 'paid');

  // 4. Adaptive trust profile: 5 clean days -> high trust (0.35x); network anomaly -> watch (1.8x)
  const highTrust = computeUserTrustProfile(db, stu.id, new Date('2026-12-04T19:00:00+08:00'));
  assert.equal(highTrust.tier, 'high');
  assert.equal(highTrust.multiplier, 0.35);

  db.prepare("UPDATE punch_records SET network_anomaly = 1 WHERE id = 'p-s-in-2026-12-04'").run();
  const watchTrust = computeUserTrustProfile(db, stu.id, new Date('2026-12-04T19:00:00+08:00'));
  assert.equal(watchTrust.tier, 'watch');
  assert.equal(watchTrust.multiplier, 1.8);

  // 5. Low-noise sign-out rescue fires at +15m ONLY when signed in without signing out
  db.prepare(`
    INSERT OR REPLACE INTO punch_records(
      id, user_id, group_id, date, segment_index, kind, scheduled_start, scheduled_end,
      punched_at, status, location_id, location_name, workstation_label, source, network_anomaly, created_at
    ) VALUES ('p-rescue-in', ?, ?, '2026-12-10', 0, 'in', '09:00', '12:00', '2026-12-10T08:58:00+08:00', 'normal', ?, ?, 'IMU-A1', 'feishu', 0, '2026-12-10T08:58:00+08:00')
  `).run(stu.id, stu.group_id || '', loc.id, loc.name);

  const sentCards = [];
  const rem = createReminderService({
    db,
    config,
    now: () => Date.parse('2026-12-10T12:16:00+08:00'),
    sendCard: async ({ openId, card }) => {
      sentCards.push({ openId, title: card.header?.title?.content });
      return 'msg_rescue_1';
    },
  });
  await rem.run();
  const rescue = sentCards.find(c => c.openId === stu.open_id);
  assert.ok(rescue && rescue.title.includes('防白干提醒'));
});

test('教师组成员自动免签，且共享工位排布图准确标出当前时段应来人员', () => {
  const db = openDatabase(':memory:', { mode: 'demo', seedDemo: true });
  const nowIso = '2026-12-09T09:00:00+08:00';
  db.prepare(`
    INSERT INTO attendance_groups(id, name, description, class_exempt_mode, created_at, updated_at)
    VALUES ('grp-teachers', '教师组', '自动免签', 'any_overlap', ?, ?)
  `).run(nowIso, nowIso);
  db.prepare(`
    INSERT INTO users(id, open_id, name, member_type, group_id, role, exempt_attendance, active, created_at, updated_at)
    VALUES ('u-prof-li', 'ou_prof_li', '李老师', 'phd', 'grp-teachers', 'user', 0, 1, ?, ?)
  `).run(nowIso, nowIso);

  const prof = db.prepare('SELECT * FROM users WHERE id = ?').get('u-prof-li');
  const rep = buildAttendanceReport(db, [prof], { from: '2026-12-09', to: '2026-12-09' }, new Date('2026-12-09T20:00:00+08:00'));
  assert.equal(rep.totals.expected, 0);
  assert.equal(rep.totals.missing, 0);
  assert.equal(rep.totals.exemptUsers, 1);

  // Shared desk with 2 students: put stu1 in class during Wed AM, verify currentExpected shows only stu2
  const stu1 = db.prepare('SELECT id FROM users WHERE id = ?').get('demo-stu1');
  const stu2 = db.prepare('SELECT id FROM users WHERE id = ?').get('demo-stu2');
  saveUserCourses(db, actor, stu1.id, [
    { weekday: 3, slotIndex: 1, courseName: '高级算法', classroom: '主楼101', weekParity: 'all' },
  ]);
  saveWorkstation(db, actor, null, {
    locationId: 'loc-imu-cs',
    zone: '共享测试',
    code: 'S99',
    seatType: 'shared',
    capacity: 1,
    assigneeIds: [stu1.id, stu2.id],
  });
  const board = buildWorkstationBoard(db, { locationId: 'loc-imu-cs', date: '2026-12-09', period: 'am' }, new Date('2026-12-09T09:00:00+08:00'));
  const sharedDesk = board.workstations.find(w => w.code === 'S99');
  assert.ok(sharedDesk);
  assert.equal(sharedDesk.currentExpected.length, 1);
  assert.equal(sharedDesk.currentExpected[0].userId, stu2.id);
});

test('审计回归：超60天连签不重刷补救卡、迟到补签恢复工时与灵石、isoWeekNumber、防IP伪造、提现与彩蛋过滤', async () => {
  // 1. isoWeekNumber exact ISO-8601 week (no 0.5-day off-by-one in 2027)
  assert.equal(isoWeekNumber('2026-01-01'), 1);
  assert.equal(isoWeekNumber('2027-01-04'), 1);
  assert.equal(isoWeekNumber('2027-01-11'), 2);

  // 2. extractClientIp prefers trusted Nginx X-Real-IP and resists spoofed X-Forwarded-For leftmost IP
  assert.equal(
    extractClientIp({ headers: { 'x-real-ip': '111.19.45.77', 'x-forwarded-for': '202.207.12.1, 111.19.45.77' }, socket: { remoteAddress: '127.0.0.1' } }),
    '111.19.45.77',
  );
  assert.equal(
    extractClientIp({ headers: { 'x-forwarded-for': '202.207.12.1, 111.19.45.77' }, socket: { remoteAddress: '127.0.0.1' } }),
    '111.19.45.77',
  );

  // 3. Spot-check desktop card link uses lk_target_url (not broken path=)
  const card = buildSpotCheckCard(
    { appId: 'cli_test', baseUrl: 'https://14.103.72.107:8443' },
    { id: 'sc-1', date: '2026-12-14', location_name: '计算机学院', workstation_label: 'IMU-A1', status: 'pending', expires_at: '2026-12-14T10:30:00+08:00' },
  );
  const btn = card.body.elements.find(e => e.tag === 'button');
  assert.ok(btn.behaviors[0].pc_url.includes('lk_target_url='));
  assert.ok(!btn.behaviors[0].pc_url.includes('&path='));

  const db = openDatabase(':memory:', { mode: 'demo', seedDemo: true });
  db.prepare('DELETE FROM user_courses WHERE user_id = ?').run('demo-stu1');
  const stu = db.prepare('SELECT * FROM users WHERE id = ?').get('demo-stu1');
  const loc = db.prepare('SELECT * FROM locations WHERE id = ?').get('loc-imu-cs');

  // 4. Late punch corrected via approval updates punched_at and restores full working hours & Spirit Stones
  db.prepare(`
    INSERT INTO punch_records(
      id, user_id, group_id, date, segment_index, kind, scheduled_start, scheduled_end,
      punched_at, status, location_id, location_name, workstation_label, source, created_at
    ) VALUES
      ('p-late-in', ?, ?, '2026-12-08', 0, 'in', '09:00', '12:00', '2026-12-08T11:30:00+08:00', 'late', ?, ?, 'IMU-F2', 'demo', '2026-12-08T11:30:00+08:00'),
      ('p-late-out', ?, ?, '2026-12-08', 0, 'out', '09:00', '12:00', '2026-12-08T12:00:00+08:00', 'normal', ?, ?, 'IMU-F2', 'demo', '2026-12-08T12:00:00+08:00')
  `).run(stu.id, stu.group_id, loc.id, loc.name, stu.id, stu.group_id, loc.id, loc.name);

  const beforeRep = buildAttendanceReport(db, [stu], { from: '2026-12-08', to: '2026-12-08' }, new Date('2026-12-08T20:00:00+08:00'));
  assert.equal(beforeRep.byUser[0].totalHours, 0.5);
  assert.equal(beforeRep.byUser[0].eggs, 0);

  const corr = createCorrectionRequest(db, stu, {
    date: '2026-12-08', segmentIndex: 0, kind: 'in',
    reasonType: 'gps_drift', reasonDetail: '定位漂移补签', requestedTime: '09:00',
  }, new Date('2026-12-08T18:00:00+08:00'));
  reviewCorrectionRequest(db, actor, corr.id, { decision: 'approved', reviewNote: '核实在岗' }, new Date('2026-12-08T18:10:00+08:00'));

  const afterRep = buildAttendanceReport(db, [stu], { from: '2026-12-08', to: '2026-12-08' }, new Date('2026-12-08T20:00:00+08:00'));
  assert.equal(afterRep.byUser[0].totalHours, 3);
  assert.ok(afterRep.byUser[0].eggs > 0);

  // 5. markWithdrawalPaid blocks unfinished current month & invalid month 13
  assert.throws(() => markWithdrawalPaid(db, actor, { userId: stu.id, month: '2026-12' }, new Date('2026-12-14T10:00:00+08:00')), /尚未结束/);
  assert.throws(() => markWithdrawalPaid(db, actor, { userId: stu.id, month: '2026-13' }, new Date('2026-12-14T10:00:00+08:00')), /YYYY-MM/);

  // 6. Report filtered by locationId does NOT leak spot-check bonus from another location
  db.prepare(`
    INSERT INTO spot_checks(
      id, user_id, date, segment_index, location_id, location_name, workstation_label,
      trigger_mode, triggered_at, expires_at, responded_at, status, bonus_eggs, created_at, updated_at
    ) VALUES ('sc-other-loc', ?, '2026-12-08', 0, 'loc-jiwei-bd', '纪检大数据', 'JJ-B12',
      'manual', '2026-12-08T10:00:00+08:00', '2026-12-08T10:15:00+08:00', '2026-12-08T10:02:00+08:00', 'passed', 1, '2026-12-08T10:00:00+08:00', '2026-12-08T10:02:00+08:00')
  `).run(stu.id);
  const imuOnlyRep = buildAttendanceReport(db, [stu], { from: '2026-12-08', to: '2026-12-08', locationId: 'loc-imu-cs' }, new Date('2026-12-08T20:00:00+08:00'));
  assert.equal(imuOnlyRep.byUser[0].bonusEggs, 0);

  // 7. Streak > 60 days does NOT re-mint 20 coupons when crossing day 61 -> day 62
  const stu3 = db.prepare('SELECT * FROM users WHERE id = ?').get('demo-stu3');
  db.prepare('DELETE FROM user_courses WHERE user_id = ?').run(stu3.id);
  const insertPunch = db.prepare(`
    INSERT OR REPLACE INTO punch_records(
      id, user_id, group_id, date, segment_index, kind, scheduled_start, scheduled_end,
      punched_at, status, location_id, location_name, workstation_label, source, created_at
    ) VALUES (?, ?, ?, ?, 0, ?, '09:00', '12:00', ?, 'normal', ?, ?, 'IMU-F1', 'demo', ?)
  `);
  // Seed 65 consecutive weekdays starting 2026-08-03
  const dCursor = new Date('2026-08-03T12:00:00Z');
  const seededWeekdays = [];
  while (seededWeekdays.length < 65) {
    const dow = dCursor.getUTCDay();
    if (dow >= 1 && dow <= 5) {
      const ds = dCursor.toISOString().slice(0, 10);
      seededWeekdays.push(ds);
      insertPunch.run(`s65-in-${ds}`, stu3.id, stu3.group_id, ds, 'in', `${ds}T08:55:00+08:00`, loc.id, loc.name, `${ds}T08:55:00+08:00`);
      insertPunch.run(`s65-out-${ds}`, stu3.id, stu3.group_id, ds, 'out', `${ds}T12:05:00+08:00`, loc.id, loc.name, `${ds}T12:05:00+08:00`);
    }
    dCursor.setUTCDate(dCursor.getUTCDate() + 1);
  }
  const day63 = seededWeekdays[62];
  const day64 = seededWeekdays[63];
  const sum63 = buildUserEggSummary(db, stu3, new Date(`${day63}T19:00:00+08:00`));
  assert.equal(sum63.cultivation.confirmedStreakDays, 63);
  assert.equal(sum63.cultivation.makeupCoupons, 21); // 63 / 3 = 21

  const sum64 = buildUserEggSummary(db, stu3, new Date(`${day64}T19:00:00+08:00`));
  assert.equal(sum64.cultivation.confirmedStreakDays, 64);
  assert.equal(sum64.cultivation.makeupCoupons, 21); // MUST remain 21, never jump to 42!

  // 8. Dashboard deducts voided spot-check segment from todayHours
  db.prepare(`
    INSERT INTO spot_checks(
      id, user_id, date, segment_index, location_id, location_name, workstation_label,
      trigger_mode, triggered_at, expires_at, status, bonus_eggs, created_at, updated_at
    ) VALUES ('sc-void-dash', ?, '2026-12-08', 0, 'loc-imu-cs', '计算机学院', 'IMU-F2',
      'manual', '2026-12-08T10:00:00+08:00', '2026-12-08T10:15:00+08:00', 'voided', 0, '2026-12-08T10:00:00+08:00', '2026-12-08T10:20:00+08:00')
  `).run(stu.id);
  const dash = buildDashboard(db, [stu], new Date('2026-12-08T19:00:00+08:00'));
  assert.equal(dash.memberRoster[0].todayHours, 0);
});

test('课表锁定与分级审批：常规课表设一次锁死改需教师组同意；考试周课表设一次锁死改找组长即可且考试周自动切换免签', () => {
  const db = openDatabase(':memory:', { mode: 'demo', seedDemo: true });
  const nowIso = '2026-12-15T09:00:00+08:00';
  // Create a dedicated Teacher Group + a non-org_admin teacher member
  db.prepare("INSERT INTO attendance_groups(id, name, created_at, updated_at) VALUES ('grp-teacher', '教师组', ?, ?)").run(nowIso, nowIso);
  db.prepare(`
    INSERT INTO users(id, open_id, name, member_type, group_id, role, exempt_attendance, active, feishu_status, created_at, updated_at)
    VALUES ('u-teacher-wang', 'ou_teacher_wang', '王老师', 'teacher', 'grp-teacher', 'user', 0, 1, 'active', ?, ?)
  `).run(nowIso, nowIso);

  const cfg = { mode: 'feishu', adminOpenIds: [] };
  const stu3Session = resolveSession(db, 'ou_demo_stu3', cfg);
  const leadSession = resolveSession(db, 'ou_demo_lead', cfg);
  const teacherSession = resolveSession(db, 'ou_teacher_wang', cfg);
  assert.equal(stu3Session.role, 'user');
  assert.equal(leadSession.role, 'group_admin');
  assert.equal(leadSession.isTeacher, false);
  // 教师与组织管理员融合：teacher 身份直接具备 org_admin 与教师课表审批权
  assert.equal(teacherSession.role, 'org_admin');
  assert.equal(teacherSession.isTeacher, true);

  // 1. Regular timetable: first setup succeeds & locks
  saveUserRegularCourses(db, stu3Session, 'demo-stu3', [
    { weekday: 1, slotIndex: 1, courseName: '高级算法', classroom: '主楼101', weekParity: 'all' },
  ]);
  const bundle1 = getUserCourseBundle(db, 'demo-stu3', stu3Session);
  assert.equal(bundle1.regular.locked, true);
  assert.equal(bundle1.regular.courses.length, 1);

  // Second direct save MUST fail with 409
  assert.throws(
    () => saveUserRegularCourses(db, stu3Session, 'demo-stu3', [
      { weekday: 2, slotIndex: 1, courseName: '深度学习', classroom: '主楼202', weekParity: 'all' },
    ]),
    /教师组审批/,
  );

  // 2. Submit regular change request -> group leader CANNOT approve (403); teacher group CAN approve!
  const { request: regReq } = createCourseChangeRequest(db, stu3Session, 'demo-stu3', {
    kind: 'regular',
    reason: '改选了周二深度学习课程',
    courses: [{ weekday: 2, slotIndex: 1, courseName: '深度学习', classroom: '主楼202', weekParity: 'all' }],
  });
  assert.equal(regReq.approverScope, 'teacher_group');
  assert.throws(
    () => reviewCourseChangeRequest(db, leadSession, regReq.id, { decision: 'approved', reviewNote: '组长试图审批' }),
    /教师组/,
  );

  const { request: regApproved } = reviewCourseChangeRequest(db, teacherSession, regReq.id, {
    decision: 'approved',
    reviewNote: '教师组核实同意',
  });
  assert.equal(regApproved.status, 'approved');
  const bundle2 = getUserCourseBundle(db, 'demo-stu3', stu3Session);
  assert.equal(bundle2.regular.courses[0].courseName, '深度学习');
  assert.equal(bundle2.regular.locked, true);

  // 3. Exam-week timetable: first setup succeeds & locks; overrides regular courses during exam week
  assert.equal(bundle2.exam.examStartDate, '', '考试周默认留空，由本人设置');
  saveUserExamCourses(db, stu3Session, 'demo-stu3', {
    examStartDate: '2026-12-28',
    examEndDate: '2027-01-03',
    courses: [{ examDate: '2026-12-28', slotIndex: 1, courseName: '深度学习期末考', classroom: '主楼305' }],
  });
  // During exam week: Mon 2026-12-28 AM has exam -> in_class exempt; Tue 2026-12-29 AM has NO exam (even though regular Tue AM has 深度学习!) -> NOT in_class!
  const stu3Row = db.prepare('SELECT * FROM users WHERE id = ?').get('demo-stu3');
  const repMonExam = buildAttendanceReport(db, [stu3Row], { from: '2026-12-28', to: '2026-12-28' }, new Date('2026-12-28T20:00:00+08:00'));
  const repTueExam = buildAttendanceReport(db, [stu3Row], { from: '2026-12-29', to: '2026-12-29' }, new Date('2026-12-29T20:00:00+08:00'));
  assert.equal(repMonExam.nodes[0].status, 'in_class');
  assert.ok(repMonExam.nodes[0].courses[0].courseName.includes('[考试]'));
  assert.equal(repTueExam.nodes[0].status, 'missing'); // Regular Tue course suspended during exam week!

  // Outside exam week (Tue 2026-12-22): regular Tue course STILL exempts!
  const repTueNormal = buildAttendanceReport(db, [stu3Row], { from: '2026-12-22', to: '2026-12-22' }, new Date('2026-12-22T20:00:00+08:00'));
  assert.equal(repTueNormal.nodes[0].status, 'in_class');

  // 4. Second direct save on exam timetable MUST fail; submit request -> group leader CAN approve!
  assert.throws(
    () => saveUserExamCourses(db, stu3Session, 'demo-stu3', {
      examStartDate: '2026-12-28',
      examEndDate: '2027-01-03',
      courses: [{ examDate: '2026-12-29', slotIndex: 1, courseName: '数值分析', classroom: '主楼401' }],
    }),
    /组长审批/,
  );

  const { request: examReq } = createCourseChangeRequest(db, stu3Session, 'demo-stu3', {
    kind: 'exam',
    reason: '考试改期到周二上午',
    examStartDate: '2026-12-28',
    examEndDate: '2027-01-03',
    courses: [{ examDate: '2026-12-29', slotIndex: 1, courseName: '数值分析', classroom: '主楼401' }],
  });
  assert.equal(examReq.approverScope, 'group_leader');

  // Group leader approves exam-week change!
  const { request: examApproved } = reviewCourseChangeRequest(db, leadSession, examReq.id, {
    decision: 'approved',
    reviewNote: '组长同意修改考试安排',
  });
  assert.equal(examApproved.status, 'approved');
  const repTueAfter = buildAttendanceReport(db, [stu3Row], { from: '2026-12-29', to: '2026-12-29' }, new Date('2026-12-29T20:00:00+08:00'));
  assert.equal(repTueAfter.nodes[0].status, 'in_class');
  assert.ok(repTueAfter.nodes[0].courses[0].courseName.includes('数值分析'));

  // 5. Group leader CANNOT self-approve their own exam-week change request
  saveUserExamCourses(db, leadSession, 'demo-lead', {
    examStartDate: '2026-12-28',
    examEndDate: '2027-01-03',
    courses: [],
  });
  const { request: leadOwnExamReq } = createCourseChangeRequest(db, leadSession, 'demo-lead', {
    kind: 'exam',
    reason: '新增一场考试',
    examStartDate: '2026-12-28',
    examEndDate: '2027-01-03',
    courses: [{ examDate: '2026-12-30', slotIndex: 3, courseName: '博士综合考', classroom: '主楼501' }],
  });
  assert.throws(
    () => reviewCourseChangeRequest(db, leadSession, leadOwnExamReq.id, { decision: 'approved' }),
    /不能自己审批自己/,
  );
  // Can cancel own pending request
  cancelCourseChangeRequest(db, leadSession, leadOwnExamReq.id);
});

test('全链路飞书机器人提醒卡片：权限变更、考勤组变更、补签/调班/工位/提现/抽查复核通知', async () => {
  const db = openDatabase(':memory:', { mode: 'demo', seedDemo: true });
  const nowIso = '2026-12-15T10:00:00+08:00';
  const admin = db.prepare('SELECT * FROM users WHERE id = ?').get('demo-admin');
  const lead = db.prepare('SELECT * FROM users WHERE id = ?').get('demo-lead');
  const stu1 = db.prepare('SELECT * FROM users WHERE id = ?').get('demo-stu1');
  const stu2 = db.prepare('SELECT * FROM users WHERE id = ?').get('demo-stu2');

  // Ensure a second group leader exists on lead's group to test multi-leader fanout & actor exclusion
  const targetGroupId = lead.group_id || db.prepare('SELECT id FROM attendance_groups LIMIT 1').get().id;
  db.prepare(`
    INSERT INTO users(id, open_id, name, member_type, group_id, role, active, feishu_status, app_reachable, created_at, updated_at)
    VALUES ('u-lead-2', 'ou_lead_2', '副组长', 'phd', ?, 'group_admin', 1, 'active', 'ok', ?, ?),
           ('u-oos', 'ou_oos', '不可达成员', 'phd', ?, 'group_admin', 1, 'active', 'out_of_scope', ?, ?)
  `).run(targetGroupId, nowIso, nowIso, targetGroupId, nowIso, nowIso);
  db.prepare("INSERT OR IGNORE INTO group_admins(group_id, user_id) VALUES (?, 'demo-lead'), (?, 'u-lead-2'), (?, 'u-oos')").run(targetGroupId, targetGroupId, targetGroupId);

  const sent = [];
  let tick = Date.parse('2026-12-15T10:00:00+08:00');
  const rem = createReminderService({
    db,
    config: {
      mode: 'feishu',
      remindersEnabled: true,
      appId: 'cli_test_notify',
      baseUrl: 'https://14.103.72.107:8443',
    },
    now: () => (tick += 1000),
    sendCard: async ({ openId, card }) => {
      sent.push({
        openId,
        title: card.header?.title?.content || '',
        subtitle: card.header?.subtitle?.content || '',
        text: card.body?.elements?.[0]?.text?.content || '',
        button: card.body?.elements?.find(e => e.tag === 'button')?.text?.content || '',
      });
      return `msg_${sent.length}`;
    },
  });

  const actorAdmin = { userId: admin.id, name: '杨洋' };

  // 1. Permission granted card matches Feishu native style
  await rem.notifyPermissionChanged({
    targetUserId: lead.id,
    scopeLabel: '考勤组',
    scopeName: '博士打卡',
    detail: '你已成为该考勤组的考勤管理员/负责人，可进入签到小助手查看看板与处理审批',
    actor: actorAdmin,
    buttonText: '立即体验',
    targetHash: '#dashboard',
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].openId, lead.open_id);
  assert.equal(sent[0].title, '权限变更');
  assert.ok(sent[0].text.includes('考勤组：博士打卡'));
  assert.ok(sent[0].text.includes('权限变更：你已成为该考勤组的考勤管理员/负责人'));
  assert.ok(sent[0].text.includes('操作人：杨洋'));
  assert.equal(sent[0].button, '立即体验');

  // Self-change is skipped, out_of_scope is skipped
  await rem.notifyPermissionChanged({
    targetUserId: admin.id,
    scopeLabel: '系统角色',
    scopeName: '组织管理员',
    detail: '自改不发',
    actor: actorAdmin,
  });
  await rem.notifyPermissionChanged({
    targetUserId: 'u-oos',
    scopeLabel: '考勤组',
    scopeName: '博士打卡',
    detail: '不可达不发',
    actor: actorAdmin,
  });
  assert.equal(sent.length, 1);

  // Revoke omits button
  await rem.notifyPermissionChanged({
    targetUserId: lead.id,
    scopeLabel: '工作基地',
    scopeName: '计算机学院基地',
    detail: '你不再担任该工作基地的管理员',
    actor: actorAdmin,
    buttonText: '',
  });
  assert.equal(sent.length, 2);
  assert.equal(sent[1].button, '');

  // 2. Managed group changed card notifies all reachable leaders except actor and truncates >12 names
  const manyNames = Array.from({ length: 14 }, (_, i) => `同学${i + 1}`);
  await rem.notifyManagedGroupChanged({
    groupId: targetGroupId,
    addedNames: manyNames,
    removedNames: ['旧成员甲'],
    actor: { userId: lead.id, name: lead.name },
  });
  // demo-lead is actor (excluded), u-oos is out_of_scope (excluded), only u-lead-2 receives
  assert.equal(sent.length, 3);
  assert.equal(sent[2].openId, 'ou_lead_2');
  assert.equal(sent[2].title, '你管理的考勤组发生了变更');
  assert.ok(sent[2].text.includes('等共 14 人'));
  assert.ok(sent[2].text.includes('移除成员：旧成员甲'));
  assert.ok(sent[2].text.includes(`操作人：${lead.name}`));

  // 3. Correction reviewed, manual correction, schedule override, workstation change, withdrawal, spot-check review
  await rem.notifyCorrectionReviewed({
    id: 'corr-1',
    user_id: stu1.id,
    date: '2026-12-14',
    requested_time: '09:00',
    kind: 'in',
    status: 'approved',
    review_note: '核实无误',
  }, stu1, actorAdmin);
  assert.equal(sent.at(-1).title, '补签申诉已通过');
  assert.ok(sent.at(-1).text.includes('核实无误'));

  await rem.notifyManualCorrection({
    targetUserId: stu1.id,
    date: '2026-12-14',
    kind: 'out',
    targetStatus: 'normal',
    note: '设备故障手工补录',
    actor: actorAdmin,
  });
  assert.equal(sent.at(-1).title, '签到记录已被管理员修正');

  await rem.notifyScheduleOverride({
    userIds: [stu1.id, stu2.id],
    dates: ['2026-12-18', '2026-12-19'],
    isRestDay: true,
    note: '学术会议调休',
    actor: actorAdmin,
  });
  assert.equal(sent.at(-1).title, '你的排班发生了变更');
  assert.ok(sent.at(-1).text.includes('2026-12-18 等共 2 天'));
  assert.ok(sent.at(-1).text.includes('休息日'));

  await rem.notifyWorkstationsChanged({
    targetUserId: stu1.id,
    workstations: [{ locationShortName: '计院', displayCode: 'IMU-A1', isPrimary: true }],
    actor: actorAdmin,
  });
  assert.equal(sent.at(-1).title, '你的工位绑定发生了变更');
  assert.ok(sent.at(-1).text.includes('IMU-A1（主工位）'));

  const beforeWd = sent.length;
  await rem.notifyWithdrawalRequested({
    id: 'wd-1',
    month: '2026-11',
    workStones: 300,
    bonusStones: 10,
    totalStones: 310,
  }, stu1);
  assert.ok(sent.length > beforeWd);
  assert.equal(sent.at(-1).title, '新的灵石提现申请');

  await rem.notifyWithdrawalPaid({
    id: 'wd-1',
    month: '2026-11',
    totalStones: 310,
    note: '银行卡已转',
  }, stu1, actorAdmin);
  assert.equal(sent.at(-1).title, '灵石提现已发放');
  assert.ok(sent.at(-1).text.includes('310 灵石'));

  await rem.notifySpotCheckReviewed({
    id: 'sc-rev-1',
    userId: stu1.id,
    date: '2026-12-15',
    segmentIndex: 0,
    status: 'voided',
    note: '核实确不在工位',
  }, actorAdmin);
  assert.equal(sent.at(-1).title, '在位抽查复核结果通知');
  assert.ok(sent.at(-1).text.includes('确认不在位'));

  // 4. Workbench in-app notifications persist even for out_of_scope users and show in widget payload
  const oosInbox = listUserNotifications(db, 'u-oos');
  assert.ok(oosInbox.unreadCount >= 2, '230013 不可达成员在工作台内仍可看到权限与考勤组通知');
  const widgetData = buildWidgetPayload(db, stu1, new Date('2026-12-15T10:30:00+08:00'));
  assert.ok(widgetData.unreadNotificationsCount >= 4);
  assert.ok(widgetData.latestNotification && widgetData.latestNotification.title);
});
