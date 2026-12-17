import { payrollFixture } from './payroll-fixture.mjs';
import { computeUserMonthSettlement, formatEggsCsv, requestMonthlyWithdrawal, markWithdrawalPaid } from '../apps/payroll/settlement.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createAttendanceServer } from '../src/server.mjs';
import { upsertScheduleOverrides } from '../src/services/schedule-engine.mjs';
import { loadRewardHours, fullHoursFor, setRewardHours } from '../src/services/reward-hours.mjs';
import { buildAttendanceReport, buildUserEggSummary, buildUserMonthlyCalendar, computeDayEggStats,
  adminDirectCorrect, correctionOptions, createCorrectionRequest, reviewCorrectionRequest, submitPunch } from '../src/services/attendance.mjs';

const day='2026-12-09', next='2026-12-10', month='2026-12';
const school='loc-imu-cs', dorm='loc-jiwei-bd', uid='demo-stu3';
const at=(time,date=day)=>new Date(`${date}T${time}+08:00`);
const actor={role:'org_admin', userId:'demo-admin', name:'管理员'};
const later=at('12:00','2027-01-02');

function fixture(t) {
  t.mock.timers.enable({apis:['Date'],now:+at('08:00')});
  const app=createAttendanceServer({env:{PORT:'0'},dbPath:':memory:',feishuMocks:{sendCard:async()=>{throw Error('禁止外发');}}});
  const {db, server}=app;
  assert.equal(app.config.mode,'demo');
  t.after(async()=>{if(server.listening) await new Promise(r=>server.close(r)); if(db.isOpen) db.close();});
  // The demo seed contains an unrelated group leader punch at the school.
  db.prepare('DELETE FROM punch_records WHERE date=?').run(day);
  const user=db.prepare('SELECT * FROM users WHERE id=?').get(uid);
  db.prepare('DELETE FROM workstation_assignments WHERE user_id=?').run(uid);
  const mode={locationMode:'campus',locationIds:[school,dorm],campusSpotProb:20};
  upsertScheduleOverrides(db,{userId:uid,dates:[day,next],segments:[
    {...mode,start:'09:00',end:'12:00'}, {...mode,start:'13:30',end:'17:30'}]});
  const punch=(id,kind,time,index=0,date=day)=>{
    const now=at(time,date);
    const loc=db.prepare('SELECT * FROM locations WHERE id=?').get(id);
    return submitPunch(db,{userId:uid,date,kind,segmentIndex:index,source:'demo',now,locationInput:{
      latitude:loc.latitude, longitude:loc.longitude,coordinateSystem:loc.coordinate_system,accuracy:8,locatedAt:now.toISOString()}});
  };
  const report=(locationId='',from=day,to=day)=>buildAttendanceReport(db,[user],{from,to,locationId},later);
  const summary=time=>buildUserEggSummary(db,user,at(time),{awardCoupons:false});
  return {db,server,user,punch,report,summary};
}

test('各基地单独设时长，六小时满额与八小时默认，跨区域签退按签到地点计发', t=>{
  const {db,punch,report,summary,user}=fixture(t);
  assert.equal(setRewardHours(db,actor,school,6,day),day);
  const history=loadRewardHours(db);
  assert.equal(fullHoursFor(history,school,day),6);
  assert.equal(fullHoursFor(history,dorm,day),8);
  const before=summary('08:50');
  assert.equal(before.mixedRates,true);
  assert.deepEqual(before.rates.map(r=>r.fullHours),[6,8]);
  punch(school,'in','09:00');
  assert.equal(summary('10:30').today.percent,25);
  punch(dorm,'out','12:00');
  const midday=summary('12:10');
  assert.equal(midday.today.completedPercent,50);
  assert.equal(midday.today.eggs,25);
  punch(school,'in','14:30',1);
  assert.equal(summary('16:00').today.percent,75);
  punch(dorm,'out','17:30',1);
  const after=summary('17:35');
  assert.equal(after.today.tier,'full');
  assert.equal(after.today.completedPercent,100);
  assert.equal(after.today.eggs,50);
  assert.equal(report(school).totals.workEggs,50);
  assert.equal(report(dorm).totals.workEggs,0);
  assert.equal(report().totals.fullDays,1);
  assert.equal(buildUserMonthlyCalendar(db,user,month,later).summary.workEggs,50);
  assert.equal(computeUserMonthSettlement(db,user,month,later).workStones,50);
  assert.equal(requestMonthlyWithdrawal(db,user,month,later).totalStones,50);
  assert.equal(markWithdrawalPaid(db,actor,{userId:uid,month,expectedAmount:50},later).amountRmb,50);
});

test('跨基地按各段满额比例合并，过滤、月历、结算和导出都只算一份', t=>{
  const {db,punch,report,summary,user}=fixture(t);
  setRewardHours(db,actor,school,6,day);
  db.prepare('UPDATE locations SET egg_unit_rmb=100 WHERE id=?').run(dorm);
  punch(school,'in','09:00');
  punch(school,'out','12:00');
  punch(dorm,'in','13:30',1);
  assert.equal(summary('15:30').today.percent,75);
  punch(dorm,'out','17:30',1);
  assert.equal(summary('17:31').today.completedPercent,100);
  assert.equal(report(school).totals.workEggs,25);
  assert.equal(report(dorm).totals.workEggs,50);
  assert.equal(report().totals.workEggs,75);
  assert.equal(report().totals.fullDays,1);
  assert.deepEqual(report().byUser[0].fullHourTargets,[6,8]);
  const cal=buildUserMonthlyCalendar(db,user,month,later);
  assert.deepEqual(cal.summary.fullHourTargets,[6,8]);
  assert.equal(cal.days[8].eggs,75);
  assert.equal(computeUserMonthSettlement(db,user,month,later).workStones,75);
  const csv=formatEggsCsv(report());
  assert.match(csv,/满额时长/);
  assert.match(csv,/6、8/);
  assert.doesNotMatch(csv,/满8/);
});

test('两小时门槛、半小时时长、重叠与超额封顶均按合并后的有效时段判定',()=>{
  const pair=(segmentIndex,start,end,fullHours,locationId,eggUnitRmb=50)=>[start,end].map((time,i)=>({
    segmentIndex,kind:i?'out':'in',locationId,fullHours,eggUnitRmb,record:{punchedAt:at(time).toISOString()}}));
  assert.equal(computeDayEggStats(pair(0,'09:00','11:00',2.5,school)).eggs,0);
  assert.equal(computeDayEggStats(pair(0,'09:00','11:30',2.5,school)).eggs,50);
  assert.equal(computeDayEggStats(pair(0,'09:00','15:00',8,school)).eggs,37.5);
  const mixed=[...pair(0,'08:00','12:00',4,school),...pair(1,'11:00','16:00',8,dorm,100)];
  const stats=computeDayEggStats(mixed);
  assert.equal(stats.hours,8);
  assert.equal(stats.eggs,66.67);
  assert.equal(stats.tier,'full');
  assert.equal(computeDayEggStats(mixed,{locationId:dorm}).eggs,33.33);
});

test('当日已有打卡推迟生效，历史时长、签到记录和发放金额保持不变',t=>{
  const {db,user,punch,report}=fixture(t);
  setRewardHours(db,actor,school,6,day);
  punch(school,'in','09:00');
  const records=()=>db.prepare('SELECT * FROM punch_records WHERE user_id=? AND date=?').all(uid,day);
  const previous=records();
  assert.equal(setRewardHours(db,actor,school,4,day,6),next);
  assert.deepEqual(records(),previous);
  assert.equal(fullHoursFor(loadRewardHours(db),school,day),6);
  assert.equal(fullHoursFor(loadRewardHours(db),school,next),4);
  punch(school,'out','12:00');
  assert.equal(report().totals.workEggs,25);
  punch(school,'in','09:00',0,next);
  punch(school,'out','12:00',0,next);
  assert.equal(report('',next,next).totals.workEggs,37.5);
  assert.equal(report('',day,next).totals.workEggs,62.5);
  assert.equal(computeUserMonthSettlement(db,user,month,later).workStones,62.5);
  assert.deepEqual(buildUserMonthlyCalendar(db,user,month,later).summary.fullHourTargets,[4,6]);
  setRewardHours(db,actor,school,7.5,'2026-12-11',4);
  assert.equal(report('',day,next).totals.workEggs,62.5);
});

test('补签与补录只接受当天允许的签到地点，按原日期和签到地点核算',t=>{
  const {db,user,punch,report}=fixture(t);
  setRewardHours(db,actor,school,6,day);
  setRewardHours(db,actor,school,10,next);
  punch(dorm,'out','12:00');
  const input={userId:uid,date:day,segmentIndex:0,kind:'in',note:'核对补录',reasonType:'forgot',reasonDetail:'模拟漏签到'};
  const choices=correctionOptions(db,user,day,later);
  assert.deepEqual(choices[0].correctionAreas.map(a=>a.id),[school,dorm]);
  assert.throws(()=>adminDirectCorrect(db,actor,input,later),/实际签到地点/);
  assert.throws(()=>createCorrectionRequest(db,user,{...input,correctionArea:'loc-hohhot-bd'},later),/实际签到地点/);
  const req=createCorrectionRequest(db,user,{...input,correctionArea:school},later);
  assert.equal(req.location_id,school);
  reviewCorrectionRequest(db,actor,req.id,{decision:'approved'},later);
  assert.equal(report().totals.eggs,25);
  const manual={...input,segmentIndex:1,correctionArea:dorm};
  adminDirectCorrect(db,actor,manual,later);
  adminDirectCorrect(db,actor,{...manual,kind:'out'},later);
  assert.equal(report().totals.eggs,50);
  assert.equal(report().totals.fullDays,1);
});

test('独立奖励入口限组织管理员，拦截无效、过期和预览写入，围栏及工位不变',async t=>{
  const {db,server}=fixture(t);
  db.prepare("INSERT INTO location_admins(location_id,user_id) VALUES (?,'demo-lead')").run(school);
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const origin=`http://127.0.0.1:${server.address().port}`;
  const payroll=await payrollFixture(t,db,{demo:true});
  const call=async(who,path,method='GET',body,preview='')=>{
    const salary=path.endsWith('/reward') || path==='/rates';
    if (path==='/rates') path='';
    const headers={Origin:origin,'Content-Type':'application/json','X-Demo-User':'ou_demo_'+who};
    if(preview) headers['X-Attendance-Preview']=preview;
    if (salary) headers.Origin=new URL(payroll.base).origin;
    const r=await fetch((salary?payroll.base:origin)+'/api/locations'+path,{method,headers,body:JSON.stringify(body)});
    return {status:r.status,data:await r.json()};
  };
  const read=async id=>({...((await call('admin','')).data.locations.find(l=>l.id===id)),
    ...((await call('admin','/rates')).data.locations.find(l=>l.id===id))});
  const scope=()=>db.prepare('SELECT name,latitude,longitude,layout_json,radius,coordinate_system,allowed_ips FROM locations WHERE id=?').get(school);
  const original=scope();
  const data={fullHours:6.5,eggUnitRmb:65,expectedFullHours:8,expectedUnit:50};
  const save=(who,patch={},preview)=>call(who,'/'+school+'/reward','PUT',{...data,...patch},preview);
  assert.equal((await save('lead')).status,403);
  assert.equal((await save('stu3')).status,403);
  assert.equal((await save('admin',{},'user')).status,403);
  assert.equal((await call('lead','/'+school,'PATCH',{...await read(school),fullHours:7})).status,403);
  for(const h of [null,'7',2,6.25,24.5,0,-1]) assert.equal((await save('admin',{fullHours:h})).status,400);
  assert.equal((await save('admin',{eggUnitRmb:1001})).status,400);
  assert.equal((await read(school)).fullHours,8);
  const saved=await save('admin');
  assert.equal(saved.status,200);
  assert.equal(saved.data.hoursEffectiveFrom,day);
  assert.equal((await read(school)).fullHours,6.5);
  assert.equal((await read(school)).eggUnitRmb,65);
  assert.equal((await read(dorm)).fullHours,8);
  assert.equal((await save('admin')).status,409);
  assert.equal((await save('admin',{expectedUnit:65,eggUnitRmb:70})).status,409);
  assert.equal((await read(school)).eggUnitRmb,65);
  assert.deepEqual(scope(),original);
  const payload={name:'新宿舍',latitude:40,longitude:110,radius:150};
  const added=await call('admin','','POST',payload);
  assert.equal(added.status,200);
  const id=added.data.id;
  assert.equal((await read(id)).fullHours,8);
  const change=async hours=>call('admin','/'+id+'/reward','PUT',{...data,fullHours:hours,eggUnitRmb:30});
  assert.equal((await change(2)).status,400);
  assert.equal((await change(7)).status,200);
  assert.equal((await read(id)).fullHours,7);
  assert.equal((await call('admin','/'+id,'PATCH',{...payload,fullHours:2,radius:500})).status,403);
  assert.equal((await read(id)).radius,150);
  assert.equal((await call('admin','/'+id,'PATCH',payload)).status,200);
  assert.equal((await read(id)).fullHours,7);
  assert.equal((await read(id)).eggUnitRmb,30);
});
