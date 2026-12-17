import { payrollFixture } from './payroll-fixture.mjs';
import { courseFixture } from './timetable-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createAttendanceServer } from '../src/server.mjs';
import { runAutoSpotChecks } from '../src/services/presence.mjs';

const day = '2026-12-15', month = day.slice(0,7);
const instant = (hm,date=day) => new Date(date+'T'+hm+'+08:00');
const origin = 'https://lab.invalid';
const admin = 'admin', student = 'lin', lead = 'lead', manager = 'site';
const who = { admin:'模拟管理员', lead:'组长甲', site:'基地负责人', teacher:'模拟教师', lin:'乌兰其其', bai:'乙同学', other:'组长乙' };

// Exercise the production session and permission paths entirely on loopback.
// Only the directory, Feishu sessions, clock and messaging are simulated.
async function fixture(t) {
  t.mock.timers.enable({apis:['Date'], now:+instant('07:30')});
  const cards = [], updates = [];
  const sendCard = async message => {
    cards.push(message);
    return 'om_fixture'+cards.length;
  };
  const env = {FEISHU_APP_ID:'cli_fixture', FEISHU_APP_SECRET:'fixture', ADMIN_OPEN_IDS:'ou_admin',
    PORT:'0', BASE_URL:origin, REMINDERS_ENABLED:'true'};
  const {server, db, config} = createAttendanceServer({env,dbPath:':memory:',
    feishuMocks:{sendCard,updateCard:async opts => { updates.push(opts); }}});
  assert.equal(config.mode,'feishu');
  assert.equal(config.dbPath,':memory:');
  t.after(async()=>{
    if(server.listening) await new Promise(r=>server.close(r));
    if(db.isOpen) db.close();
  });
  const stamp = new Date().toISOString();
  for(const id of ['ga','gb']) db.prepare('INSERT INTO attendance_groups(id,name,created_at,updated_at) VALUES (?,?,?,?)').run(id,id,stamp,stamp);
  for(const [id,name] of Object.entries(who)) {
    const group = ['lin','bai'].includes(id) ? 'ga' : id==='other' ? 'gb' : null;
    const role = id===admin ? 'org_admin' : [lead,manager,'other'].includes(id) ? 'group_admin' : 'user';
    db.prepare("INSERT INTO users(id,open_id,name,group_id,member_type,role,app_reachable,created_at,updated_at) VALUES(?,?,?,?,?,?,'ok',?,?)")
      .run(id,'ou_'+id,name,group,id==='teacher'?'teacher':'phd',role,stamp,stamp);
    db.prepare('INSERT INTO sessions(id,open_id,expires_at,created_at) VALUES(?,?,?,?)')
      .run('sid-'+id,'ou_'+id,Date.now()+45*86400000,stamp);
  }
  db.prepare("INSERT INTO group_admins(group_id,user_id) VALUES('ga','lead'),('gb','other')").run();
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  let ttPort;
  const pay=await payrollFixture(t,db,{sendCard});
  const call = async (user,path,body,method=body?'POST':'GET',expected=200) => {
    const salary=/^(withdrawals|slip|reports\/eggs|payroll-locations|locations\/[^/]+\/reward)/.test(path);
    if (path==='payroll-locations') path='locations';
    const course=/^(academic-calendar|course-change-requests|users\/me\/(exam-)?courses)/.test(path);
    if(course && !ttPort) ttPort=await courseFixture(t,db,origin,sendCard);
    const {status,raw} = await new Promise((resolve,reject)=>{
      const req=http.request({hostname:'127.0.0.1',port:salary?pay.port:course?ttPort:server.address().port,path:(salary?'/payroll/api/':course?'/timetable/api/':'/api/')+path,method,
        headers:{Host:new URL(origin).host,Origin:origin,Cookie:(salary?'payroll_session=pay-':course?'timetable_session=sid-':'attendance_session=sid-')+user,'Content-Type':'application/json'}}, res=>{
          const parts=[];
          res.on('data',c=>parts.push(c));
          res.on('end',()=>resolve({status:res.statusCode,raw:Buffer.concat(parts).toString()}));
        });
      req.on('error',reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
    assert.equal(status,expected,[user,method,path,raw.slice(0,260)].join(' '));
    return path.includes('.csv') ? raw : JSON.parse(raw);
  };
  const at=(hm,date)=>t.mock.timers.setTime(+instant(hm,date));
  const add = async (name,longitude,fullHours) => {
    const loc = {name,shortName:name,latitude:40.8,longitude,radius:100,coordinateSystem:'gcj02',
      indoorTolerant:false,adminIds:[manager]};
    const {id}=await call(admin,'locations',loc);
    await call(admin,'locations/'+id+'/reward',{fullHours,eggUnitRmb:50,expectedUnit:50,expectedFullHours:8},'PUT');
    return {...loc,id};
  };
  const school = await add('教学区',111.69,6);
  const dorm = await add('宿舍区',111.72,8);
  const area = {locationMode:'campus', locationIds:[school.id,dorm.id],campusSpotProb:100};
  const rule = {scopeType:'group',scopeId:'ga',name:'校内日班',weekdays:[1,2,3,4,5],effectiveFrom:day,
    segments:[{...area,start:'09:00',end:'12:00'},{...area,start:'14:30',end:'17:30'}]};
  const {id:ruleId}=await call(lead,'schedule-rules',rule);
  const geo = loc => ({latitude:loc.latitude,longitude:loc.longitude,coordinateSystem:'gcj02',
    accuracy:8,locatedAt:new Date().toISOString(),networkType:'wifi'});
  const punch=(kind,segmentIndex,loc,expected=200,user=student)=>
    call(user,'checkin',{kind,segmentIndex,...geo(loc)},'POST',expected);
  const today=(user=student)=>call(user,'checkin/today');
  const report=(query='',user=lead)=>call(user,'reports/eggs?from='+day+'&to='+day+'&userId=lin'+query);
  const cycle=()=>runAutoSpotChecks(db,{config,sendCard,now:new Date()});
  return {at, cards, updates, call, school, dorm, rule, ruleId, geo, punch, today, report, cycle};
}

test('日班跨地点签到、自动抽查、调整奖励、次日生效与跨月结算走同一套规则', async t=>{
  const {at,cards,updates,call,school,dorm,geo,punch,today,report,cycle} = await fixture(t);
  assert.equal((await today()).nodes.length,4);
  assert.equal((await call(manager,'me')).session.role,'user');
  at('09:00');
  await punch('in',0,{...school,latitude:40.9},400);
  await punch('in',0,school);
  await punch('in',0,school,409);
  let pending;
  for (let minute=560;minute<705;minute+=5) {
    at(String(Math.floor(minute/60)).padStart(2,'0')+':'+String(minute%60).padStart(2,'0'));
    if((await cycle()).triggered) {
      pending=(await today()).pendingSpotChecks[0];
      break;
    }
  }
  assert.ok(pending);
  assert.equal((await cycle()).triggered,0);
  const confirm='spot-checks/'+pending.id+'/confirm';
  const passed=await call(student,confirm,geo(dorm));
  assert.equal(passed.spotCheck.locationId,dorm.id);
  assert.equal(passed.spotCheck.bonusEggs,undefined);
  assert.equal((await today()).pendingSpotChecks.length,0);
  at('12:00');
  await punch('out',0,dorm);
  at('14:30');
  await punch('in',1,dorm);
  at('17:30');
  await punch('out',1,school);
  const stats=await today();
  assert.equal(stats.eggSummary.today.hours,6);
  assert.equal(stats.eggSummary.today.completedShare,0.875);
  assert.equal(stats.eggSummary.today.eggs,undefined);
  assert.equal(stats.eggSummary.month.eggs,undefined);
  const mine=async()=> (await call(student,'slip?month='+month)).slip;
  assert.equal((await mine()).workStones,43.75);
  assert.equal((await mine()).totalStones,44.75);
  assert.equal((await report()).totals.eggs,44.75);
  assert.equal((await report('&locationId='+school.id)).totals.eggs,25);
  assert.equal((await report('&locationId='+dorm.id)).totals.eggs,19.75);
  assert.match(await call(lead,'reports/eggs.csv?from='+day+'&to='+day+'&userId=lin'),/44\.75/);
  const calendar=await call(student,'reports/calendar?month='+month);
  const slip=await mine();
  const detail=slip.days.find(d=>d.date===day);
  assert.equal(calendar.summary.workEggs,undefined);
  assert.equal(calendar.summary.eggs,undefined);
  assert.equal(slip.totalStones,44.75);
  assert.deepEqual([detail.workEggs,detail.bonusEggs,detail.eggs],[43.75,1,44.75]);
  assert.equal(slip.days.filter(d=>d.bonusEggs).length,1);
  const url='locations/'+dorm.id+'/reward';
  const patch={expectedUnit:50,expectedFullHours:8,eggUnitRmb:50,fullHours:6};
  // 教师已与组织管理员融合，普通成员/组长/基地负责人仍无权修改奖励标准
  for(const user of [student,lead,manager]) await call(user,url,patch,'PUT',403);
  const {hoursEffectiveFrom}=await call(admin,url,patch,'PUT');
  assert.equal(hoursEffectiveFrom,'2026-12-16');
  assert.equal((await mine()).totalStones,44.75);
  at('20:00');
  assert.equal((await cycle()).triggered,0);
  await call(lead,'spot-checks/trigger',{userId:student},'POST',409);
  await call(student,'withdrawals/request',{month},'POST',409);
  at('08:00','2026-12-16');
  assert.equal((await call(admin,'payroll-locations')).locations.find(r=>r.name===dorm.name).fullHours,6);
  at('09:00','2027-01-01');
  const req=await call(student,'withdrawals/request',{month});
  assert.equal(req.withdrawal.totalStones,44.75);
  const pay={userId:student,month,expectedAmount:44.75};
  await call('other','withdrawals/mark-paid',pay,'POST',403);
  await call(lead,'withdrawals/mark-paid',{...pay,expectedAmount:50},'POST',409);
  const {withdrawal}=await call(lead,'withdrawals/mark-paid',pay);
  assert.equal(withdrawal.amountRmb,44.75);
  await call(admin,'withdrawals/mark-paid',pay,'POST',409);
  assert.equal((await mine()).status,'paid');
  const recipients = title => cards.filter(m=>title.test(m.card.header.title.content)).map(m=>m.openId || m.unionId).sort();
  assert.deepEqual(recipients(/在校确认/),['ou_lin']);
  assert.equal(updates.length,1);
  assert.deepEqual(recipients(/工资领取申请/),['on_admin','on_lead','on_teacher']);
  assert.deepEqual(recipients(/已登记发放/),['on_lin']);
});

test('漏签到补签和组长修正均回执本人，负责人和其他组无权代审', async t=>{
  const {call,at,school,dorm,punch,cards,today,report}=await fixture(t);
  at('12:00');
  await punch('out',0,dorm);
  const data={date:day,kind:'in',segmentIndex:0,reasonType:'forgot',reasonDetail:'漏签，申请补录'};
  await call(student,'corrections',data,'POST',400);
  const {correction}=await call(student,'corrections',{...data,correctionArea:school.id});
  const path='corrections/'+correction.id+'/review';
  const review={decision:'approved'};
  for (const user of [manager,'other',student]) await call(user,path,review,'POST',403);
  const receipt=await call(lead,path,review);
  assert.equal(receipt.correction.status,'approved');
  assert.equal((await report()).totals.eggs,25);
  at('17:32');
  const manual={userId:student,date:day,segmentIndex:1,kind:'in',correctionArea:dorm.id,note:'核实签到',status:'normal'};
  for(const user of [manager,'other',student]) await call(user,'attendance/manual-correct',manual,'POST',403);
  const c=await call(lead,'attendance/manual-correct',manual);
  await call(lead,'attendance/manual-correct',{...manual,kind:'out',note:'核实签退'});
  assert.equal((await call(student,'slip?month='+month)).slip.workStones,43.75);
  assert.equal(c.notification,'sent');
  assert.equal(receipt.notification,'sent');
  const personal=cards.filter(m=>/已通过|已被管理员修正/.test(m.card.header.title.content));
  assert.deepEqual(personal.map(m=>m.openId),['ou_lin','ou_lin','ou_lin']);
  const notifications=(await today()).recentNotifications;
  assert.deepEqual(notifications.map(n=>n.title).sort(),personal.map(m=>m.card.header.title.content).sort());
});

test('常规课表与个人考试周在真实权限下分别交教师和本组组长审核', async t=>{
  const {call,at,today}=await fixture(t);
  const semesterStart='2026-08-31';
  await call('teacher','academic-calendar',{semesterStart,weekCount:20},'PUT');
  const lesson={weekday:2,slotIndex:1,courseName:'离散数学',semesterStart,startWeek:1,endWeek:16};
  const mine='users/me/courses';
  await call(student,mine,{courses:[lesson]},'PUT');
  at('09:00');
  assert.equal((await today()).nodes[0].status,'in_class');
  assert.notEqual((await today('bai')).nodes[0].status,'in_class');
  const apply=async change=>{
    const {request}=await call(student,'course-change-requests',{reason:'核对教学周调整',...change});
    return 'course-change-requests/'+request.id+'/review';
  };
  const revise=await apply({kind:'regular',courses:[{...lesson,endWeek:15}]});
  const approve={decision:'approved'};
  await call(lead,revise,approve,'POST',403);
  assert.equal((await today()).nodes[0].status,'in_class');
  await call('teacher',revise,approve);
  assert.notEqual((await today()).nodes[0].status,'in_class');
  const exam={examStartDate:'2026-12-28',examEndDate:'2027-01-03',
    courses:[{examDate:'2026-12-29',slotIndex:1,courseName:'信息安全'}]};
  await call(student,'users/me/exam-courses',exam,'PUT');
  const edit=await apply({kind:'exam',...exam,courses:[{...exam.courses[0],slotIndex:3}]});
  await call('other',edit,approve,'POST',403);
  await call(lead,edit,approve);
  at('15:00','2026-12-29');
  const nodes=(await today()).nodes;
  assert.notEqual(nodes[0].status,'in_class');
  assert.equal(nodes[2].status,'in_class');
  assert.notEqual((await today('bai')).nodes[2].status,'in_class');
});

test('当日分配和撤销工位到次日切换，工位、围栏、日历与历史明细一致', async t=>{
  const {call,at,today,punch,school,dorm,report}=await fixture(t);
  const seat={locationId:school.id,code:'A1',isPrimary:true};
  const assign=workstations=>call(admin,'users/lin/workstations',{workstations},'PUT');
  at('09:00');
  await punch('in',0,dorm);
  await assign([seat]);
  assert.equal((await today()).nodes[0].campusArea,true);
  at('12:00');
  await punch('out',0,dorm);
  at('09:00','2026-12-16');
  assert.equal((await today()).nodes[0].campusArea,false);
  await punch('in',0,dorm,400);
  await punch('in',0,school);
  const map=await call(manager,'workstations/map?date=2026-12-16&locationId='+school.id);
  assert.match(JSON.stringify(map),/乌兰其其/);
  await assign([]);
  assert.equal((await today()).nodes[0].campusArea,false);
  at('12:00','2026-12-16');
  await punch('out',0,school);
  at('09:00','2026-12-17');
  assert.equal((await today()).nodes[0].campusArea,true);
  await punch('in',0,dorm);
  assert.equal((await report()).totals.eggs,18.75);
  assert.equal((await call(student,'slip?month='+month)).slip.workStones,43.75);
});

test('抽查先由学生首页或组长列表发现超时，原机器人卡片都要关闭且不重复更新', async t=>{
  const {call,at,school,punch,today,cycle,updates}=await fixture(t);
  const scenarios=[['09:00','10:00','10:16'],['14:30','15:00','15:16']];
  for(const [index,[start,check,after]] of scenarios.entries()){
    at(start);
    await punch('in',index,school);
    at(check);
    const {spotCheck}=await call(lead,'spot-checks/trigger',{userId:student,segmentIndex:index});
    assert.equal((await today()).pendingSpotChecks[0].id,spotCheck.id);
    at(after);
    if (index===0) assert.equal((await today()).pendingSpotChecks.length,0);
    else assert.equal((await call(lead,'spot-checks?status=missed')).spotChecks.length,2);
    await cycle();
    assert.equal(updates.length,index+1);
    assert.ok(!updates[index].card.body.elements.some(el=>el.tag==='button'));
    await call(student,'spot-checks/'+spotCheck.id+'/confirm',{},'POST',409);
    if(!index) {at('12:00');await punch('out',0,school);}
  }
});

test('组长人工复核后关闭旧抽查待办，结果通知直达抽查记录，再次复核时工时同步',async t=>{
  const {call,at,school,punch,today,report,updates,cards}=await fixture(t);
  at('09:00');
  await punch('in',0,school);
  at('10:00');
  const {spotCheck}=await call(lead,'spot-checks/trigger',{userId:student});
  const path='spot-checks/'+spotCheck.id+'/review';
  assert.equal((await today()).pendingSpotChecks.length,1);
  await call('other',path,{action:'voided'},'POST',403);
  await call(lead,path,{action:'excused'});
  const state=await today();
  assert.equal(state.pendingSpotChecks.length,0);
  assert.equal(state.recentNotifications.filter(n=>n.category==='spot_check' && n.targetView==='checkin').length,0);
  assert.equal(updates.length,1);
  assert.ok(!updates[0].card.body.elements.some(el=>el.tag==='button'));
  assert.equal(state.recentNotifications.find(n=>n.category==='spot_check').targetView,'corrections/spots');
  assert.match(JSON.stringify(cards.at(-1).card),/#corrections\/spots/);
  at('12:00');
  await punch('out',0,school);
  assert.equal((await report()).totals.eggs,25);
  await call(lead,path,{action:'voided'});
  assert.equal((await report()).totals.eggs,0);
  assert.equal((await call(student,'slip?month='+month)).slip.workStones,0);
  await call(lead,path,{action:'excused'});
  assert.equal((await report()).totals.eggs,25);
});

