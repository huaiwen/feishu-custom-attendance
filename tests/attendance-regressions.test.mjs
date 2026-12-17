import { payrollFixture } from './payroll-fixture.mjs';
import { computeUserMonthSettlement, requestMonthlyWithdrawal, markWithdrawalPaid } from '../apps/payroll/settlement.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db/index.mjs';
import { createAttendanceServer } from '../src/server.mjs';
import { upsertScheduleOverrides } from '../src/services/schedule-engine.mjs';
import { buildWorkstationBoard, createWorkstationBooking } from '../src/services/workstations.mjs';
import {
  submitPunch, createCorrectionRequest, adminDirectCorrect, buildAttendanceReport,
  buildDashboard, buildBaseCompanionStats, buildUserEggSummary, computeDayEggStats, buildUserMonthlyCalendar,
} from '../src/services/attendance.mjs';

const uid = 'demo-stu3';
const day = '2026-12-09';
const month = day.slice(0,7);
const actor = { userId: 'demo-admin', name: '演示' };
const at = (time, date = day) => new Date(`${date}T${time}+08:00`);
const later = at('12:00', '2027-01-02');
function fixture(t, path = ':memory:') {
  const db = openDatabase(path, { mode: 'demo' });
  t.after(() => { if (db.isOpen) db.close(); });
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(uid);
  function punch(kind, time, index = 0, date = day) {
    const now = at(time, date);
    return submitPunch(db, { userId: uid, date, segmentIndex: index, kind, source: 'demo', now,
      locationInput: { latitude: 40.814426, longitude: 111.689252, accuracy: 15,
        coordinateSystem: 'gcj02', locatedAt: now.toISOString() } });
  }
  const report = () => buildAttendanceReport(db, [user], { from: day, to: day }, later);
  const correct = (kind, date = day, time) => adminDirectCorrect(db, actor, {
    userId: uid, date, segmentIndex: 0, kind, note: '模拟核实', time,
  }, later);
  return { db, user, punch, report, correct };
}

test('补救卡拒绝未来、跨时段和倒序补签，失败不扣卡不改原记录', t => {
  const { db, user, punch, report } = fixture(t);
  punch('in', '09:00'); punch('out', '11:30');
  db.prepare('UPDATE users SET makeup_coupons=1 WHERE id=?').run(uid);
  const use = (time, now) => createCorrectionRequest(db, user, {
    date: day, segmentIndex: 0, kind: 'out', reasonType: 'forgot', reasonDetail: '模拟', requestedTime: time, useCoupon: true,
  }, now);
  assert.throws(() => use('12:00', at('11:40')), /未来|尚未/);
  assert.throws(() => use('18:00', later), /排班|时段/);
  assert.throws(() => use('08:59', later), /排班|时段|早于/);
  assert.equal(report().totals.eggs, 15.63);
  assert.equal(db.prepare('SELECT makeup_coupons FROM users WHERE id=?').get(uid).makeup_coupons, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM correction_requests WHERE user_id=?').get(uid).n, 0);
  assert.equal(use('12:00', later).status, 'approved');
  assert.equal(report().totals.eggs, 18.75);
  assert.equal(db.prepare('SELECT makeup_coupons FROM users WHERE id=?').get(uid).makeup_coupons, 0);
});

test('历史打卡在改价、改班、改为休息日及重启后保留原班次、金额和月历', t => {
  const dir = mkdtempSync(join(tmpdir(), 'daka-sim-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'demo.db');
  const { db, punch, report } = fixture(t, path);
  punch('in','09:00'); punch('out','12:00');
  const original = db.prepare('SELECT * FROM punch_records WHERE user_id=?').all(uid);
  db.exec("UPDATE locations SET egg_unit_rmb=80 WHERE id='loc-imu-cs'");
  assert.equal(report().totals.eggs, 18.75);
  upsertScheduleOverrides(db, { userId: uid, date: day, segments: [{start:'10:00',end:'11:00',locationId:'loc-jiwei-bd'}] });
  assert.equal(report().nodes[0].scheduledStart, '09:00');
  assert.equal(report().totals.eggs, 18.75);
  upsertScheduleOverrides(db, { userId: uid, date: day, isRestDay: true });
  db.close();
  const sim = fixture(t, path);
  assert.deepEqual(sim.db.prepare('SELECT * FROM punch_records WHERE user_id=?').all(uid), original);
  assert.equal(sim.report().nodes.length, 2);
  assert.equal(sim.report().totals.totalHours, 3);
  assert.equal(computeUserMonthSettlement(sim.db, sim.user, month, later).totalStones, 18.75);
  const calendar = buildUserMonthlyCalendar(sim.db, sim.user, month, later);
  assert.equal(calendar.days[8].dayStatus, 'normal');
  assert.equal(calendar.days[8].hours, 3);
  sim.punch('in','09:00',0,'2026-12-10'); sim.punch('out','12:00',0,'2026-12-10');
  sim.db.exec("UPDATE locations SET egg_unit_rmb=0 WHERE id='loc-imu-cs'");
  assert.equal(computeUserMonthSettlement(sim.db, sim.user, month, later).totalStones, 48.75);
});

test('不同班次的重叠时间只计算一次，跨基地按先签到者归属，作废段不占时间', t => {
  const { punch, report } = fixture(t);
  punch('in','09:00'); punch('in','13:30',1); punch('out','14:00'); punch('out','16:30',1);
  assert.equal(report().totals.totalHours, 7.5);
  assert.equal(report().totals.eggs, 46.88);
  const pair = (segmentIndex, start, end, eggUnitRmb) => [start,end].map((time,i) =>
    ({ userId: uid, segmentIndex, kind: i ? 'out' : 'in', eggUnitRmb, record: { punchedAt: at(time).toISOString() } }));
  const nodes=[...pair(1,'11:00','14:00',100),...pair(0,'09:00','12:00',50),...pair(2,'10:00','11:00',80)];
  assert.equal(computeDayEggStats(nodes).eggs,43.75);
  const multiBase = nodes.map(n => ({ ...n, locationId: n.segmentIndex === 0 ? 'A' : 'B' }));
  const a = computeDayEggStats(multiBase, {locationId:'A'});
  const b = computeDayEggStats(multiBase, {locationId:'B'});
  assert.equal(a.hours + b.hours,5);
  assert.equal(a.eggs + b.eggs,43.75);
  assert.equal(computeDayEggStats(nodes,{date:day,voidedSegs:new Set([`${uid}:${day}:0`])}).eggs,47.5);
});

test('待发放按最新核算并拦截旧金额，已发放金额与经办记录不被重复覆盖', t => {
  const { db, user, punch, correct } = fixture(t);
  punch('in','09:00'); punch('out','11:30');
  const request = requestMonthlyWithdrawal(db,user,month,later);
  assert.equal(request.totalStones,15.63);
  correct('out',day,'12:00'); // 本例明确修改时间，以验证结算金额变化
  const pay = expectedAmount => markWithdrawalPaid(db,actor,{userId:uid,month,expectedAmount},later);
  assert.throws(() => pay(15.63), /变化|变更/);
  assert.equal(computeUserMonthSettlement(db,user,month,later).totalStones,18.75);
  assert.equal(pay(18.75).amountRmb,18.75);
  const row = () => db.prepare('SELECT * FROM spirit_withdrawals WHERE user_id=?').get(uid);
  const paid = row();
  correct('out',day,'12:30');
  assert.throws(() => pay(21.88), /已发放/);
  assert.deepEqual(row(), paid);
  const calc=computeUserMonthSettlement(db,user,month,later);
  assert.equal(calc.amountRmb,18.75);
  assert.equal(calc.difference,3.13);
});

test('回补连签起点不会重复发卡，满六天才发第二张，断签后重新累计', t => {
  const { db, user, correct } = fixture(t);
  const record = d => { correct('in',d); correct('out',d); };
  const count = d => buildUserEggSummary(db,user,at('20:00',d)).cultivation.makeupCoupons;
  for (const d of ['2026-12-08','2026-12-09','2026-12-10']) record(d);
  assert.equal(count('2026-12-10'),1);
  record('2026-12-07');
  assert.equal(count('2026-12-10'),1);
  record('2026-12-11'); record('2026-12-14');
  assert.equal(count('2026-12-14'),2);
  assert.equal(count('2026-12-14'),2);
  for (const d of ['2026-12-16','2026-12-17','2026-12-18']) record(d);
  assert.equal(count('2026-12-18'),3);
});

test('签退后工位和看板都不再统计在线，下午再次签到后恢复', t => {
  const { db, user, punch } = fixture(t);
  const desk = time => buildWorkstationBoard(db,{locationId:'loc-imu-cs',date:day,period:'am'},at(time)).workstations.find(d=>d.code==='F1');
  punch('in','09:00');
  assert.equal(desk('09:10').status,'online');
  punch('out','12:00');
  assert.equal(desk('12:05').assigneeStates[0].occupying,false);
  assert.equal(desk('12:05').currentExpected.length,0);
  assert.equal(buildDashboard(db,[user],at('12:05')).rosterSummary.online,0);
  assert.equal(buildBaseCompanionStats(db,user,[],at('12:05')).selfOnline,false);
  punch('in','14:30',1);
  assert.equal(buildDashboard(db,[user],at('14:31')).rosterSummary.online,1);
});

test('工位、课题组搜索在报表和两种 CSV 中一致，且不扩大可见范围', async t => {
  const { db, server } = createAttendanceServer({env:{PORT:'0'},dbPath:':memory:'});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  db.prepare('UPDATE users SET research_group=? WHERE id=?').run('回归测试组',uid);
  const payroll=await payrollFixture(t,db,{demo:true});
  const root='http://127.0.0.1:'+server.address().port+'/api/reports';
  for(const search of ['imu-f1','回归测试组']){
    const query='?'+new URLSearchParams({from:day,to:day,search});
    const json=await (await fetch(root+query)).json();
    assert.deepEqual(json.byUser.map(u=>u.userId),[uid]);
    assert.equal(json.nodes.length,4);
    assert.equal(json.totals.totalUsers,1);
    const details=await (await fetch(root+'.csv'+query)).text();
    assert.equal((await fetch(root+'/eggs.csv'+query)).status,404);
    const eggs=await (await fetch(payroll.base+'/api/reports/eggs.csv'+query,{headers:{'X-Demo-User':'ou_demo_admin'}})).text();
    assert.equal(details.trim().split('\n').length,5);
    assert.equal(eggs.trim().split('\n').length,3);
    assert.ok(details.includes('IMU-F1') && eggs.includes('IMU-F1'));
    const scope=await (await fetch(root+query,{headers:{'X-Attendance-Preview':'user'}})).json();
    assert.equal(scope.nodes.length,0);
  }
});

test('已发卡后首日工时被修短，剩余三天不再发卡', t => {
  const { db, user, correct } = fixture(t);
  for (const d of ['2026-12-07','2026-12-08','2026-12-09','2026-12-10']) {
    correct('in', d); correct('out', d);
  }
  const count = () => buildUserEggSummary(db, user, at('20:00','2026-12-10')).cultivation.makeupCoupons;
  assert.equal(count(), 1);
  correct('out', '2026-12-07', '10:00');
  assert.equal(count(), 1);
});

test('跨时区格式的早退和临时工位签退都能释放工位', t => {
  const { db, user, punch, correct } = fixture(t);
  createWorkstationBooking(db, actor, uid, {workstationId:'ws-imu-t1',date:day,period:'am'});
  correct('in', day, '09:00');
  punch('out','11:00');
  const board = buildWorkstationBoard(db,{locationId:'loc-imu-cs',date:day,period:'am'},at('11:02'));
  const desk = board.workstations.find(d=>d.code==='T1');
  assert.equal(desk.currentExpected.length,0);
  assert.equal(desk.status,'available');
  assert.equal(buildDashboard(db,[user],at('11:02')).rosterSummary.online,0);
});

test('同一班次签到后调价，签退仍按签到时标准计奖，调价回滚不留下快照', t => {
  const { db, punch, report } = fixture(t);
  punch('in','09:00');
  db.exec("BEGIN; UPDATE locations SET egg_unit_rmb=99 WHERE id='loc-imu-cs'; ROLLBACK");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM kv_meta WHERE key LIKE 'punch_rate:%'").get().n,0);
  db.exec("UPDATE locations SET egg_unit_rmb=100 WHERE id='loc-imu-cs'");
  punch('out','12:00');
  assert.equal(report().totals.eggs,18.75);
});

test('先提交提现再扣减工时为零，拒绝标记发放，保留原申请', t => {
  const { db, user, punch, correct } = fixture(t);
  punch('in','09:00'); punch('out','12:00');
  requestMonthlyWithdrawal(db,user,month,later);
  correct('out',day,'10:30');
  assert.throws(()=>markWithdrawalPaid(db,actor,{userId:uid,month,expectedAmount:18.75},later),/无可发放/);
  assert.equal(db.prepare('SELECT status FROM spirit_withdrawals WHERE user_id=?').get(uid).status,'requested');
});
