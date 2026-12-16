import { buildSeatMap } from '../src/services/seat-map.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createAttendanceServer } from '../src/server.mjs';
import { loadScheduleContext, resolveUserDaySchedule, upsertScheduleOverrides, validateSegments } from '../src/services/schedule-engine.mjs';
import { buildDashboard, submitPunch, buildBaseCompanionStats } from '../src/services/attendance.mjs';
import { setUserWorkstations, deleteWorkstation, saveWorkstation } from '../src/services/workstations.mjs';
import { confirmSpotCheck, runAutoSpotChecks, triggerSpotCheck } from '../src/services/presence.mjs';
import { createReminderService } from '../src/services/reminders.mjs';

const day = '2026-12-09', tomorrow = '2026-12-10', third = '2026-12-11';
const uid = 'demo-stu3', school = 'loc-imu-cs', dorm = 'loc-jiwei-bd';
const config = { mode: 'demo' };
const admin = { role: 'org_admin', userId: 'demo-admin', name: '管理员' };
const at = (t, date = day) => new Date(`${date}T${t}+08:00`);
const shift = { start:'09:00', end:'12:00', locationMode:'campus', locationIds:[school,dorm], campusSpotProb:100 };

function fixture(t, seg = shift) {
  t.mock.timers.enable({apis:['Date'], now:+at('09:00')});
  const { db, server } = createAttendanceServer({env:{PORT:'0'}, dbPath:':memory:',
    feishuMocks:{ sendCard:async()=>{throw Error('禁止外发');} }});
  t.after(async()=>{ if (server.listening) await new Promise(r=>server.close(r)); if(db.isOpen) db.close(); });
  db.prepare('DELETE FROM workstation_assignments WHERE user_id=?').run(uid);
  db.prepare("UPDATE locations SET name='宿舍区',short_name='宿舍区' WHERE id=?").run(dorm);
  db.prepare('UPDATE attendance_groups SET spot_check_prob=0').run();
  upsertScheduleOverrides(db,{userId:uid,dates:[day,tomorrow,third],segments:[seg]});
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(uid);
  const segment = (date=day)=>resolveUserDaySchedule(user,date,loadScheduleContext(db,[uid],date,date)).segments[0];
  const fix = (id,now)=>{
    const row = db.prepare('SELECT * FROM locations WHERE id=?').get(id);
    return {latitude:row.latitude,longitude:row.longitude,accuracy:8,coordinateSystem:row.coordinate_system,locatedAt:now.toISOString()};
  };
  const punch = (kind,time,id,date=day)=>submitPunch(db,{userId:uid,kind,date,segmentIndex:0,source:'demo',
    clientIp:id === dorm ? '10.1.1.3' : '10.2.2.4',now:at(time,date), locationInput:fix(id,at(time,date))}).record;
  const manual = (time, segmentArg=segment()) => triggerSpotCheck(db,{user,date:day,segmentIndex:0,segment:segmentArg,config,now:at(time)});
  return {db,server,user,fix,punch,manual,segment};
}

test('校内日班要求明确区域和抽查概率，全日只允许一套日间规则',t=>{
  const {db} = fixture(t);
  for(const change of [{locationIds:[]},{locationIds:['missing']},{campusSpotProb:0},{campusSpotProb:101},
    {campusSpotProb:3.4},{end:'18:01'},{start:'05:59'}]) {
    assert.throws(()=>validateSegments([{...shift,...change}],db));
  }
  assert.throws(()=>validateSegments([shift,{start:'14:30',end:'17:30',locationMode:'primary_workstation'}],db));
  assert.deepEqual(validateSegments([{...shift,locationIds:[school,dorm,dorm]}],db),[shift]);
});

test('宿舍签到，自动抽查可换教学区确认，回宿舍签退，校外无效且不重复奖励',async t=>{
  const {db,user,fix,punch,segment}=fixture(t);
  assert.equal(segment().campusArea,true);
  assert.throws(()=>punch('in','09:00','loc-hohhot-bd'),/允许区域/);
  assert.equal(punch('in','09:00',dorm).location_id,dorm);
  const saved = db.prepare('SELECT latitude,longitude FROM punch_records WHERE user_id=?').get(uid);
  assert.equal(saved.latitude,null);
  assert.equal(saved.longitude,null);
  const dash=buildDashboard(db,[user],at('09:10'));
  assert.equal(dash.memberRoster[0].lastArea,'宿舍区');
  assert.equal(dash.memberRoster[0].todayStatusLabel,'已签到');
  assert.equal(dash.rosterSummary.unboundCount,0);
  let now=at('09:20');
  for (;now<at('11:45');now=new Date(+now+300000)) {
    if ((await runAutoSpotChecks(db,{config,now})).triggered) break;
  }
  const sc=db.prepare('SELECT * FROM spot_checks WHERE user_id=?').get(uid);
  assert.equal(sc?.status,'pending');
  assert.equal(sc.location_id,null);
  assert.match(sc.location_name,/宿舍区/);
  const confirm = loc=>confirmSpotCheck(db,{config,spotCheckId:sc.id,userId:uid,now,locationPayload:fix(loc,now),clientIp:'10.2.2.4'});
  await assert.rejects(confirm('loc-hohhot-bd'),/允许区域/);
  const hit=await confirm(school);
  assert.equal(hit.locationId,school);
  assert.equal(hit.networkAnomaly,false);
  assert.equal(hit.bonusEggs,1);
  assert.equal((await confirm(dorm)).locationId,school);
  assert.equal((await runAutoSpotChecks(db,{config,now})).triggered,0);
  assert.equal(punch('out','12:00',dorm).location_id,dorm);
  assert.equal(buildDashboard(db,[user],at('12:01')).memberRoster[0].todayHours,3);
});

test('跨区域签退以实际地点记录，未签到、已签退、上课、请假和不足响应时间不抽查',async t=>{
  const {db,punch,manual,segment}=fixture(t);
  await assert.rejects(manual('09:10'),/已签到/);
  punch('in','09:00',dorm);
  await assert.rejects(manual('09:30',{...segment(),inClassExempt:true}),/免签/);
  db.prepare(`INSERT INTO approval_requests(id,kind,open_id,user_id,status,ranges_json,updated_at)
    VALUES('l','leave','ou_demo_stu3',?,'APPROVED',?,?)`).run(uid,JSON.stringify([{start:at('10:00'),end:at('11:00')}]),at('09:00').toISOString());
  await assert.rejects(manual('09:55'),/免签/);
  await assert.rejects(manual('10:30'),/免签/);
  await assert.rejects(manual('11:55'),/留足/);
  const out = punch('out','11:30',school);
  assert.equal(out.location_id,school);
  assert.equal(out.network_anomaly,0);
  await assert.rejects(manual('11:35'),/未签退/);
});

test('分配和撤销工位均从次日切换，保留之前的区域与主工位记录',async t=>{
  const {db,punch,segment}=fixture(t);
  punch('in','09:00',dorm);
  setUserWorkstations(db,admin,uid,[{workstationId:'ws-imu-f1',isPrimary:true}]);
  assert.equal(segment().campusArea,true);
  assert.equal(segment(tomorrow).workstationId,'ws-imu-f1');
  assert.equal(punch('out','12:00',dorm).location_id,dorm);
  t.mock.timers.setTime(+at('09:00',tomorrow));
  assert.throws(()=>punch('in','09:00',dorm,tomorrow));
  assert.equal(punch('in','09:00',school,tomorrow).workstation_label,segment(tomorrow).workstationLabel);
  setUserWorkstations(db,admin,uid,[]);
  assert.equal(segment(tomorrow).workstationId,'ws-imu-f1');
  assert.equal(segment(third).campusArea,true);
  assert.equal(segment(day).campusArea,true);
  assert.equal(punch('out','12:00',school,tomorrow).location_id,school);
});

test('晚上没有日班签到、签退、手动或系统抽查和补签提醒',async t=>{
  const {db,user,punch,manual}=fixture(t,{...shift,start:'14:30',end:'17:30'});
  punch('in','14:30',dorm);
  assert.throws(()=>punch('out','18:01',school),/晚上/);
  await assert.rejects(manual('19:00'),/晚上/);
  assert.equal((await runAutoSpotChecks(db,{config,now:at('19:00')})).triggered,0);
  const sent=[];
  const reminders=createReminderService({db,config:{mode:'feishu',adminOpenIds:[],remindersEnabled:true,baseUrl:'https://test.invalid',appId:'mock'},
    now:()=>+at('18:30'),sendCard:async r=>{sent.push(r);return 'mock';}});
  await reminders.run();
  assert.equal(sent.some(r=>r.openId === user.open_id),false);
  assert.equal(buildDashboard(db,[user],at('18:30')).memberRoster[0].isOnline,false);
  assert.equal(buildBaseCompanionStats(db,user,[{locationId:dorm}],at('18:30')).selfOnline,false);
});

test('混合分组兼容个人规则、免签及单日调班，非本组成员不能变更或被抽查',async t=>{
  const {db,server,user}=fixture(t);
  db.prepare('DELETE FROM schedule_overrides').run();
  db.prepare("UPDATE users SET group_id='default-group' WHERE id='demo-stu4'").run();
  const old=()=>resolveUserDaySchedule(user,day,loadScheduleContext(db,[uid],day,day));
  assert.notEqual(old().segments[0]?.locationMode,'campus');
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const origin=`http://127.0.0.1:${server.address().port}`;
  const request=async (who,route,body,method=body?'POST':'GET')=>{
    const res=await fetch(origin+'/api/'+route,{method,body:JSON.stringify(body),
      headers:{Origin:origin,'Content-Type':'application/json','X-Demo-User':'ou_demo_'+who}});
    return {status:res.status,body:await res.json()};
  };
  const rule={name:'校内日班',scopeType:'group',scopeId:user.group_id,weekdays:[3,4,5],segments:[shift],effectiveFrom:tomorrow};
  assert.equal((await request('stu3','schedule-rules',rule)).status,403);
  assert.equal((await request('lead','schedule-rules',{...rule,scopeId:'default-group'})).status,403);
  assert.equal((await request('lead','spot-checks/trigger',{userId:'demo-stu4'})).status,403);
  t.mock.timers.setTime(+at('09:01'));
  assert.equal((await request('lead','schedule-rules',rule)).status,200);
  assert.notEqual(old().segments[0]?.locationMode,'campus');
  t.mock.timers.setTime(+at('09:00',tomorrow));
  const today=async who=>(await request(who,'checkin/today')).body;
  assert.equal((await today('stu3')).nodes[0].campusArea,true);
  assert.equal((await today('stu2')).nodes[0].campusArea,false);
  assert.equal((await today('stu2')).nodes[0].campusDay,true);
  assert.equal((await today('admin')).nodes.length,0);
  assert.equal((await request('lead','spot-checks/trigger',{userId:uid})).status,409);
  const individual={...rule,scopeType:'user',scopeId:uid,segments:[{...shift,campusSpotProb:40,locationIds:[dorm]}]};
  assert.equal((await request('admin','schedule-rules',individual)).status,200);
  assert.deepEqual((await today('stu3')).nodes[0].allowedLocationIds,[dorm]);
  const users=(await request('lead','dashboard?includeFloorplans=0')).body.memberRoster;
  assert.equal(users.find(m=>m.userId===uid).campusArea,true);
  assert.ok(!users.some(m=>m.userId==='demo-stu4'));
  assert.equal((await request('stu3','dashboard')).status,403);
  upsertScheduleOverrides(db,{userId:uid,date:tomorrow,isRestDay:true});
  assert.equal((await today('stu3')).nodes.length,0);
  assert.equal((await request('lead','spot-checks/trigger',{userId:uid})).status,409);
});

test('实际课表免签，日班抽查不可覆盖课程，更改区域后已发出的抽查仍按原范围确认',async t=>{
  const {db,segment,punch,manual,fix}=fixture(t);
  db.prepare("UPDATE user_courses SET user_id=?,weekday=3 WHERE id='crs-1'").run(uid);
  assert.equal(segment().inClassExempt,true);
  assert.throws(()=>punch('in','09:00',dorm),/上课/);
  db.prepare("DELETE FROM user_courses WHERE id='crs-1'").run();
  punch('in','09:00',dorm);
  const sc=await manual('10:00');
  setUserWorkstations(db,admin,uid,[{workstationId:'ws-imu-f1',isPrimary:true}]);
  upsertScheduleOverrides(db,{userId:uid,date:day,segments:[{...shift,locationIds:[school]}]});
  const now=at('10:03');
  const passed=await confirmSpotCheck(db,{userId:uid,now,config,spotCheckId:sc.id,locationPayload:fix(dorm,now)});
  assert.equal(passed.locationId,dorm);
  assert.equal(db.prepare('SELECT 1 FROM kv_meta WHERE key=?').get('spot-areas:'+sc.id),undefined);
  t.mock.timers.setTime(+at('09:00',tomorrow));
  deleteWorkstation(db,admin,'ws-imu-f1');
  assert.equal(segment(tomorrow).workstationId,'ws-imu-f1');
  assert.equal(segment(third).campusArea,true);
});

test('已分配工位的日班仅允许主工位所在地点，工位变更通知说明次日生效',async t=>{
  const {db,user,punch,fix,segment}=fixture(t);
  const ws={workstationId:'ws-imu-f1',isPrimary:true,locationName:'学院',code:'F1'};
  setUserWorkstations(db,admin,uid,[ws]);
  const sent=[];
  const service=createReminderService({db,config:{mode:'feishu',remindersEnabled:true,baseUrl:'https://test.invalid',adminOpenIds:[],appId:'mock'},
    sendCard:async r=>{sent.push(r);return 'mock';}});
  await service.notifyWorkstationsChanged({targetUserId:uid,workstations:[ws],actor:admin});
  assert.equal(sent.length,1);
  assert.equal(sent[0].openId,user.open_id);
  assert.match(JSON.stringify(sent[0].card),/2026-12-10 起，校内日班按主工位/);
  t.mock.timers.setTime(+at('09:00',tomorrow));
  punch('in','09:00',school,tomorrow);
  const now=at('10:30',tomorrow);
  const sc=await triggerSpotCheck(db,{config,user,date:tomorrow,segmentIndex:0,segment:segment(tomorrow),now});
  assert.equal(sc.locationId,school);
  const confirm=id=>confirmSpotCheck(db,{config,userId:uid,spotCheckId:sc.id,now,locationPayload:fix(id,now)});
  await assert.rejects(confirm(dorm));
  assert.equal((await confirm(school)).status,'passed');
});

test('抽查卡片显示可选区域，发送失败不计缺席，授权范围外不生成待办',async t=>{
  const {db,user,punch,segment}=fixture(t);
  punch('in','09:00',dorm);
  const args={user, date:day, segmentIndex:0, segment:segment(), triggerMode:'auto', now:at('10:12'),
    config:{mode:'feishu',baseUrl:'https://test.invalid',appId:'mock'}};
  const failures=()=>db.prepare('SELECT COUNT(*) AS n FROM spot_checks WHERE user_id=?').get(uid).n;
  const pending=()=>db.prepare("SELECT COUNT(*) AS n FROM kv_meta WHERE key LIKE 'spot-areas:%'").get().n;
  assert.equal(await triggerSpotCheck(db,{...args,sendCard:async()=>{throw Error('mock failure');}}),null);
  assert.equal(failures(),0);
  assert.equal(pending(),0);
  const sent=[];
  const sendCard=async msg=>{ sent.push(msg); return 'mock-card'; };
  assert.equal(await triggerSpotCheck(db,{...args,user:{...user,app_reachable:'out_of_scope'},sendCard}),null);
  assert.equal(failures(),0);
  const check=await triggerSpotCheck(db,{...args,sendCard});
  assert.equal(sent.length,1);
  assert.equal(sent[0].openId,user.open_id);
  const card=JSON.stringify(sent[0].card);
  assert.match(card,/宿舍区/);
  assert.match(card,/任选一个允许区域/);
  assert.doesNotMatch(card,/我在工位/);
  assert.equal(pending(),1);
  await runAutoSpotChecks(db,{config,now:at('10:35')});
  assert.equal(pending(),0);
  assert.equal(db.prepare('SELECT status FROM spot_checks WHERE id=?').get(check.id).status,'missed');
});

test('工位图分配当天不推定已到工位，同日多次调整仅以最后一次安排决定次日考勤',t=>{
  const {db,punch,segment}=fixture(t);
  punch('in','09:00',school);
  const assign=ids=>saveWorkstation(db,admin,'ws-imu-f1',{locationId:school,code:'F1',assigneeIds:ids});
  assign([uid]);
  const desk = buildSeatMap(db,admin,{locationId:school,date:day},at('10:00')).workstations.find(d=>d.code==='F1');
  assert.equal(desk.occupants[0].label,'校内日班');
  assert.deepEqual(desk.occupants[0].events,[]);
  assert.equal(segment(tomorrow).workstationId,'ws-imu-f1');
  assign([]);
  assert.equal(segment(tomorrow).campusArea,true);
  setUserWorkstations(db,admin,uid,[{workstationId:'ws-imu-a1',isPrimary:true}]);
  assert.equal(segment().campusArea,true);
  assert.equal(segment(tomorrow).workstationId,'ws-imu-a1');
  assert.equal(punch('out','12:00',dorm).location_id,dorm);
});

