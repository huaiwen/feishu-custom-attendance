import { formatEggsCsv } from '../apps/payroll/settlement.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createAttendanceServer } from '../src/server.mjs';
import { createReminderService, buildWidgetPayload, buildPersonalCheckinCard } from '../src/services/reminders.mjs';
import { triggerSpotCheck, confirmSpotCheck, expirePendingSpotChecks } from '../src/services/presence.mjs';
import { upsertScheduleOverrides } from '../src/services/schedule-engine.mjs';
import { buildWorkstationBoard } from '../src/services/workstations.mjs';
import { adminDirectCorrect, buildUserEggSummary, buildAttendanceReport, formatReportCsv,
  buildDashboard, buildBaseCompanionStats, buildUserMonthlyCalendar,
  correctionOptions, submitPunch, createCorrectionRequest, reviewCorrectionRequest } from '../src/services/attendance.mjs';
import { getTerms, updateTerms, displayTerms } from '../src/services/terms.mjs';

const day = '2026-12-09';
const at = (time) => new Date(`${day}T${time}+08:00`);
const admin = { role:'org_admin', userId:'demo-admin', name:'模拟管理员' };
const uid = 'demo-stu3';
const fix = (time) => ({ latitude:40.814426, longitude:111.689252, accuracy:15,
  coordinateSystem:'gcj02', locatedAt:at(time).toISOString() });
const input = { userId:uid, date:day, segmentIndex:0, kind:'in', note:'模拟核实', status:'normal' };
const config = { mode:'feishu', remindersEnabled:false, baseUrl:'https://test.invalid', appId:'mock' };

function fixture(t) {
  const app = createAttendanceServer({ env:{PORT:'0'}, dbPath:':memory:',
    feishuMocks:{ sendCard:async()=>{throw new Error('禁止外发');} } });
  const db = app.db;
  t.after(async () => {
    if (app.server.listening) await new Promise(r => app.server.close(r));
    if (db.isOpen) db.close();
  });
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(uid);
  const punch = (time='09:24:17') => submitPunch(db,{userId:uid, date:day, kind:'in', segmentIndex:0, source:'demo',now:at(time),locationInput:fix(time)});
  return { ...app, user, punch };
}

async function http(t) {
  const app = fixture(t);
  await new Promise(r=>app.server.listen(0,'127.0.0.1',r));
  const root = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (who,path,method='GET',body,preview) => {
    const headers = {Origin:root, 'Content-Type':'application/json', 'X-Demo-User':'ou_demo_'+who};
    if(preview) headers['X-Attendance-Preview']=preview;
    const res=await fetch(root+'/api/'+path,{method,headers,body:JSON.stringify(body)});
    const result = await res.json();
    return { status:res.status, result };
  };
  return {...app,call};
}

test('奖励和地点称呼按生效月解析，跨年、撤销、历史锁定和并发版本',t=>{
  const {db,punch,user} = fixture(t);
  punch();
  const saved=db.prepare('SELECT * FROM punch_records').all();
  const edit = o => updateTerms(db,admin,{version:getTerms(db).version,...o},at('12:00'));
  edit({site:'地点',month:'2026-12',reward:'零食'});
  edit({month:'2027-01',reward:'鸡蛋'});
  edit({month:'2027-02',reward:'补助'});
  assert.equal(displayTerms(db,'2026-11').reward,'灵石');
  assert.equal(displayTerms(db,day).reward,'零食');
  assert.equal(displayTerms(db,'2027-01').reward,'鸡蛋');
  assert.equal(displayTerms(db,'2027-08').reward,'补助');
  assert.equal(displayTerms(db,day,'2027-02').reward,'奖励');
  assert.throws(()=>edit({month:'2026-11',reward:'覆盖'}),/本月/);
  assert.throws(()=>edit({site:'停用',version:0}),/刷新/);
  assert.throws(()=>edit({site:'=test'}),/名称/);
  edit({month:'2027-01',reward:null});
  assert.equal(displayTerms(db,'2027-01').reward,'零食');
  const report=buildAttendanceReport(db,[user],{from:day,to:day},at('16:00'));
  assert.match(formatEggsCsv(report,displayTerms(db,day)),/合计零食/);
  assert.match(formatReportCsv(report,displayTerms(db,day)),/节点,地点|节点","地点/);
  assert.equal(buildWidgetPayload(db,user,at('11:00')).siteLabel,'地点');
  assert.deepEqual(db.prepare('SELECT * FROM punch_records').all(),saved);
});

test('只有教师/组织管理员可改显示名称，预览、成员、组长都不能写',async t=>{
  const {db,call}=await http(t);
  for(const who of ['stu1','stu4','lead']) assert.equal((await call(who,'settings/terms','PUT',{site:'园区',version:0})).status,403);
  assert.equal((await call('admin','settings/terms','PUT',{site:'园区',version:0},'user')).status,403);
  // 设为教师即融合为组织管理员
  db.exec("UPDATE users SET member_type='teacher' WHERE id='demo-stu4'");
  assert.equal((await call('stu4','settings/terms','PUT',{site:'园区',version:0})).status,200);
  for(const who of ['stu1','stu4','lead','admin']) assert.equal((await call(who,'me')).result.terms.site,'园区');
});

test('修正正常保留到秒的原时间，主动改时间才覆盖，旧页面不能覆盖新记录',t=>{
  const {db,user,punch} = fixture(t);
  punch();
  const original = correctionOptions(db,user,day,at('11:00'))[0];
  assert.equal(original.status,'late');
  const result=adminDirectCorrect(db,admin,{...input,expected:original},at('11:00'));
  assert.equal(result.punchedAt,original.punchedAt);
  assert.equal(Date.parse(result.punchedAt),at('09:24:17').getTime());
  assert.throws(()=>adminDirectCorrect(db,admin,{...input,expected:original},at('11:00')),/变化/);
  const change=adminDirectCorrect(db,admin,{...input,time:'09:26'},at('11:00'));
  assert.equal(Date.parse(change.punchedAt),at('09:26').getTime());
  assert.equal(change.previousTime,original.punchedAt);
});

test('人工修正拦截未到时间、倒序、无效时分和与节点不符的状态',t=>{
  const {db,punch} = fixture(t);
  punch();
  for(const patch of [{kind:'out'}, {time:'12:03'}, {kind:'out',time:'09:21'}, {time:'24:91'}, {status:'early'}, {kind:'out',status:'late'}]) {
    assert.throws(()=>adminDirectCorrect(db,admin,{...input,...patch},at('11:30')));
  }
  assert.equal(db.prepare("SELECT count(*) n FROM punch_records WHERE user_id=?").get(uid).n,1);
  assert.equal(db.prepare("SELECT count(*) n FROM audit_logs WHERE action='attendance.manual_correct'").get().n,0);
});

test('多段排班按当天读回全部八段，成员和跨组组长不能替别人修正',async t=>{
  const {db,call}=await http(t);
  const segments=Array.from({length:8},(_,i)=>({start:(10+i)+':00',end:(10+i)+':40',locationId:'loc-imu-cs'}));
  upsertScheduleOverrides(db,{userId:uid,date:day,segments});
  const url='attendance/manual-correct?userId='+uid+'&date='+day;
  const {result}=await call('lead',url);
  assert.equal(result.options.length,16);
  assert.equal(result.options[15].scheduledTime,'17:40');
  assert.equal((await call('stu1',url)).status,403);
  db.prepare("UPDATE users SET group_id='default-group' WHERE id=?").run(uid);
  assert.equal((await call('lead',url)).status,403);
  assert.equal((await call('lead','attendance/manual-correct','POST',input)).status,403);
  assert.equal((await call('admin',url)).status,200);
});

test('超过签退窗口后进度、工位、同伴、月历、导出与管理看板一致',t=>{
  const {db,user,punch}=fixture(t);
  punch('09:00');
  const early=buildUserEggSummary(db,user,at('13:59')).today;
  assert.ok(early.ongoingHours>0);
  const now=at('14:01');
  const d=buildUserEggSummary(db,user,now).today;
  assert.equal(d.ongoingHours,0);
  assert.equal(d.percent,0);
  assert.match(d.hint,/未签退/);
  const dash=buildDashboard(db,[user],now);
  assert.equal(dash.rosterSummary.online,0);
  assert.equal(dash.memberRoster[0].todayStatusLabel,'未签退');
  const report=buildAttendanceReport(db,[user],{from:day,to:day},now);
  assert.match(formatReportCsv(report),/未签退/);
  assert.equal(buildBaseCompanionStats(db,user,report.nodes,now).selfOnline,false);
  assert.equal(buildUserMonthlyCalendar(db,user,'2026-12',now).days[8].dayStatusLabel,'未签退');
  const board=buildWorkstationBoard(db,{locationId:'loc-imu-cs',date:day,period:'am'},now);
  assert.equal(board.workstations.find(x=>x.code==='F1').status,'missing');
});

test('关闭定时提醒仍发送变更回执，只投递本人，含原时间、新时间与站内记录',async t=>{
  const {db,user}=fixture(t);
  const sent=[];
  const service=createReminderService({db,config,sendCard:async msg=>{sent.push(msg);return 'om_simulated';}});
  const status=await service.notifyManualCorrection({targetUserId:uid,date:day,kind:'out',targetStatus:'normal',previousStatus:'missing',
    segmentIndex:1,previousTime:at('17:52').toISOString(),punchedAt:at('18:00').toISOString(),actor:admin,note:'模拟核实离岗'});
  assert.equal(status.status,'sent');
  assert.equal(sent.length,1);
  assert.equal(sent[0].openId,user.open_id);
  assert.match(JSON.stringify(sent[0].card),/17:52 → 18:00/);
  assert.match(JSON.stringify(sent[0].card),/未签退 → 正常/);
  assert.ok(decodeURIComponent(JSON.stringify(sent[0].card)).includes('#reports/day/'+day));
  assert.equal(db.prepare("SELECT target_view FROM notifications WHERE user_id=?").get(uid).target_view,'reports/day/'+day);
  assert.equal(db.prepare("SELECT count(*) n FROM notifications WHERE user_id=? AND category='correction'").get(uid).n,1);
  const review=await service.notifyCorrectionReviewed({id:'sim',user_id:uid,date:day,kind:'out',requested_time:'18:00',status:'approved'},user,admin);
  assert.equal(review.status,'sent');
  assert.equal(sent[1].openId,user.open_id);
  assert.ok(decodeURIComponent(JSON.stringify(sent[1].card)).includes('#reports/day/'+day));
});

test('机器人发送失败时仍保存站内通知、失败状态与原修正，不报告发送成功',async t=>{
  const {db}=fixture(t);
  adminDirectCorrect(db,admin,input,at('11:30'));
  const service=createReminderService({db,config,sendCard:async()=>{throw Object.assign(new Error('mock'),{feishuCode:230013});}});
  const result=await service.notifyManualCorrection({targetUserId:uid,date:day,kind:'in',targetStatus:'normal',actor:admin,note:'模拟补录'});
  assert.equal(result.status,'failed');
  assert.equal(db.prepare("SELECT status FROM reminder_deliveries WHERE user_id=?").get(uid).status,'failed');
  assert.equal(db.prepare('SELECT count(*) n FROM notifications WHERE user_id=?').get(uid).n,1);
  assert.equal(db.prepare('SELECT count(*) n FROM punch_records WHERE user_id=?').get(uid).n,1);
});

test('地点预览不附带任何组，教师身份与组织管理员融合且组长无权将成员设为教师',async t=>{
  const {db,call}=await http(t);
  const view='loc:loc-imu-cs';
  const s=(await call('admin','me','GET',undefined,view)).result.session;
  assert.deepEqual(s.managedGroupIds,[]);
  assert.deepEqual(s.managedLocationIds,['loc-imu-cs']);
  assert.equal((await call('admin','dashboard','GET',undefined,view)).status,403);
  assert.equal((await call('admin','locations','GET',undefined,view)).result.locations.filter(x=>x.canManage).length,1);
  assert.equal((await call('lead','users/demo-stu2','PATCH',{memberType:'teacher'})).status,403);
  db.exec("UPDATE users SET member_type='teacher' WHERE id='demo-lead'");
  const leadMe = (await call('lead','me')).result.session;
  assert.equal(leadMe.role, 'org_admin');
  assert.equal(leadMe.isTeacher, true);
  const all=(await call('lead','users?scope=courses')).result.users;
  const managed=(await call('lead','users')).result.users;
  assert.equal(all.length, managed.length);
});

test('移除最后一个组长授权才撤下管理入口，单独改组名不清空负责人',async t=>{
  const {call}=await http(t);
  const edit=(id,body)=>call('admin','groups/'+id,'PATCH',body);
  assert.equal((await edit('grp-lab',{name:'模拟组'})).status,200);
  assert.deepEqual((await call('lead','me')).result.session.managedGroupIds,['grp-lab']);
  await edit('default-group',{name:'模拟二组',adminIds:['demo-lead']});
  await edit('grp-lab',{name:'模拟组',adminIds:[]});
  assert.equal((await call('lead','me')).result.session.role,'group_admin');
  await edit('default-group',{name:'模拟二组',adminIds:[]});
  assert.equal((await call('lead','me')).result.session.role,'user');
  assert.equal((await call('lead','dashboard')).status,403);
});

test('成员资料和工位同一事务，错误工位不造成部分保存或错误通知',async t=>{
  const {db,call}=await http(t);
  const name=()=>db.prepare('SELECT research_group FROM users WHERE id=?').get(uid).research_group;
  const old=name();
  const res=await call('lead','users/'+uid,'PATCH',{researchGroup:'模拟更新',workstations:[{workstationId:'no-such-seat'}]});
  assert.ok(res.status>=400 && res.status<500);
  assert.equal(name(),old);
  assert.equal(db.prepare('SELECT count(*) n FROM notifications').get().n,0);
  const status=await call('lead','users/'+uid,'PATCH',{researchGroup:'模拟更新',workstations:[{workstationId:'ws-imu-f1',isPrimary:true}]});
  assert.equal(status.status,200);
  assert.equal(name(),'模拟更新');
});

test('在位确认后只清除对应待办，不再反复提示，过期卡也不再可操作',async t=>{
  const {db,user}=fixture(t);
  const cfg={mode:'demo',baseUrl:'http://localhost'};
  const start=async (i,now)=>triggerSpotCheck(db,{config:cfg,user,date:day,segmentIndex:i,actor:admin,windowMin:15,now});
  const sc=await start(0,at('10:00'));
  const late=await start(1,at('10:01'));
  const unread=()=>db.prepare('SELECT count(*) n FROM notifications WHERE user_id=? AND read_at IS NULL').get(uid).n;
  assert.equal(unread(),2);
  await confirmSpotCheck(db,{config:cfg,userId:uid,spotCheckId:sc.id,locationPayload:fix('10:05'),now:at('10:05')});
  assert.equal(unread(),1);
  expirePendingSpotChecks(db,at('10:17'));
  assert.equal(unread(),0);
  assert.equal(db.prepare('SELECT status FROM spot_checks WHERE id=?').get(late.id).status,'missed');
});

test('卸任组长后仅保留已授权地点，不显示分组看板，改名保留抽查与免签配置',async t=>{
  const {db,call}=await http(t);
  db.prepare("INSERT INTO location_admins(location_id,user_id) VALUES('loc-imu-cs','demo-lead')").run();
  const edit=body=>call('admin','groups/grp-lab','PATCH',body);
  assert.equal((await edit({name:'模拟组',classExemptMode:'none',description:'保留',spotCheckProb:72,spotCheckWindowMin:30})).status,200);
  assert.equal((await edit({name:'新组名',adminIds:[]})).status,200);
  const row=db.prepare("SELECT * FROM attendance_groups WHERE id='grp-lab'").get();
  assert.deepEqual([row.description,row.class_exempt_mode,row.spot_check_prob,row.spot_check_window_min],['保留','none',72,30]);
  const session=(await call('lead','me')).result.session;
  assert.equal(session.role,'user');
  assert.deepEqual(session.managedLocationIds,['loc-imu-cs']);
  assert.deepEqual(session.managedGroupIds,[]);
  assert.equal((await call('lead','dashboard')).status,403);
  assert.equal((await call('lead','locations')).result.locations.filter(l=>l.canManage).length,1);
  assert.equal((await call('lead','workstations/board?locationId=loc-imu-cs')).status,200);
});

test('补签审核看到同段已有时间，不能提前写入未来签退，审批失败保留待办',async t=>{
  const {db,user,punch,call}=await http(t);
  punch('09:24:17');
  const req=createCorrectionRequest(db,user,{date:day,segmentIndex:0,kind:'out',reasonType:'gps_drift',reasonDetail:'模拟签退',requestedTime:'18:00'},at('14:20'));
  const row=(await call('lead','corrections')).result.corrections.find(c=>c.id===req.id);
  assert.equal(Date.parse(row.inTime),at('09:24:17').getTime());
  assert.equal(row.outTime,null);
  assert.throws(()=>reviewCorrectionRequest(db,admin,req.id,{decision:'approved'},at('14:21')),/未来/);
  assert.equal(db.prepare('SELECT status FROM correction_requests WHERE id=?').get(req.id).status,'pending');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM punch_records WHERE user_id=? AND kind='out'").get(uid).n,0);
});

test('地点统称与具体名称可分别修改，审计和校验按新用词显示，地点原名中的基地不被替换',async t=>{
  const {db,call}=await http(t);
  assert.equal((await call('admin','settings/terms','PUT',{site:'园区',version:0})).status,200);
  const loc=(await call('admin','locations')).result.locations.find(l=>l.id==='loc-imu-cs');
  const changed={...loc,name:'模拟基地北区',shortName:'北区'};
  assert.equal((await call('admin','locations/'+loc.id,'PATCH',changed)).status,200);
  const result=(await call('admin','locations')).result.locations.find(l=>l.id===loc.id);
  assert.equal(result.name,'模拟基地北区');
  assert.equal(result.shortName,'北区');
  assert.match(db.prepare("SELECT summary FROM audit_logs WHERE action='location.update'").get().summary,/编辑工作园区：模拟基地北区/);
  const err=await call('admin','locations/'+loc.id,'PATCH',{...changed,name:''});
  assert.match(err.result.error,/园区名称/);
});

test('负责人打开审核后记录已变化，旧审核页不能覆盖新的签到时间或状态',async t=>{
  const {db,user,punch,call}=await http(t);
  punch('09:24:17');
  const req=createCorrectionRequest(db,user,{date:day,segmentIndex:0,kind:'in',reasonType:'gps_drift',reasonDetail:'模拟晚到',requestedTime:'09:00'},at('11:00'));
  const row=(await call('lead','corrections')).result.corrections.find(c=>c.id===req.id);
  const expected={inTime:row.inTime,outTime:row.outTime,inStatus:row.inStatus,outStatus:row.outStatus};
  adminDirectCorrect(db,admin,input,at('11:30'));
  const res=await call('lead','corrections/'+req.id+'/review','POST',{decision:'approved',expected});
  assert.equal(res.status,409);
  assert.match(res.result.error,/记录已更新/);
  assert.equal(db.prepare('SELECT status FROM correction_requests WHERE id=?').get(req.id).status,'pending');
  assert.equal(Date.parse(db.prepare("SELECT punched_at FROM punch_records WHERE user_id=? AND kind='in'").get(uid).punched_at),at('09:24:17').getTime());
});
