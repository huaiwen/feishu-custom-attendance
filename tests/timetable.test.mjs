import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { openDatabase } from '../src/db/index.mjs';
import { createTimetableServer } from '../apps/timetable/server.mjs';
import { configFor, CALENDAR_SCOPES } from '../apps/timetable/config.mjs';
import { calendarApi, upcoming, createCalendarSync } from '../apps/timetable/calendar.mjs';
import { saveUserRegularCourses, saveUserExamCourses, createCourseChangeRequest, reviewCourseChangeRequest } from '../apps/timetable/courses.mjs';
import { openState } from '../apps/timetable/storage.mjs';
import { fixtureEnv } from './timetable-fixture.mjs';

const config=configFor(fixtureEnv,':memory:');
const uid='demo-stu3', member={userId:uid,role:'user',name:'学生'}, teacher={role:'org_admin',userId:'demo-admin',name:'教师'};
const lesson={semesterStart:'2026-08-31',weekday:1,slotIndex:1,courseName:'算法',classroom:'教室 2',startWeek:1,endWeek:5,weekParity:'odd'};
const identity={openId:'ou_newapp',unionId:'on_stu3',tenantKey:'test-lab',tokens:{access:'private-access',refresh:'private-refresh',expires:Date.parse('2026-10-01T00:00:00+08:00')}};
function fixture(t) {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-08-31T07:00:00+08:00')});
  const db=openDatabase(':memory:',{mode:'demo'}), state=openState(':memory:');
  t.after(()=>{db.close();state.close();});
  db.exec("UPDATE users SET union_id='on_'||substr(id,6)");
  const calls=[];
  const api={
    ensureCalendar:async token=>{calls.push(['link',token]);return 'private-id';},
    create:async (token,calendar,e,id)=>{calls.push(['create',e.summary,id]);return 'e'+id;},
    patch:async (token,calendar,id,e)=>{calls.push(['patch',e.summary,id]);},
    remove:async (token,calendar,id)=>{calls.push(['delete',id]);},
  };
  const sync=createCalendarSync(db,state,config,api);
  return {db,state,api,sync,calls};
}
test('课程同步按上海时间、单双周和个人考试周展开，不回写历史',t=>{
  const {db}=fixture(t);
  saveUserRegularCourses(db,member,uid,[lesson,{...lesson,weekParity:'even',courseName:'实验'}]);
  saveUserExamCourses(db,member,uid,{examStartDate:'2026-09-07',examEndDate:'2026-09-20',
    courses:[{examDate:'2026-09-08',slotIndex:3,courseName:'期中'}]});
  const list=upcoming(db,uid);
  assert.deepEqual([...list.keys()],['2026-08-31:1','2026-09-08:3','2026-09-21:1','2026-09-28:1']);
  const events=[...list.values()].map(x=>x.event);
  assert.deepEqual(events.map(x=>x.summary),['算法','[考试] 期中','实验','算法']);
  assert.equal(events[0].start_time.timestamp,String(Date.parse('2026-08-31T08:00:00+08:00')/1000));
  assert.equal(events[0].visibility,'private');
  assert.deepEqual(events[0].reminders,[{minutes:15}]);
  assert.equal(upcoming(db,uid,Date.parse('2026-08-31T08:00:00+08:00')).size,3);
});
test('未授权、待审批不会写日历，同一节改教室更新原日程，停课仅撤销受管日程',async t=>{
  const {db,state,calls,sync}=fixture(t);
  saveUserRegularCourses(db,member,uid,[lesson]);
  sync.enqueue(uid);await sync.run();assert.deepEqual(calls,[]);
  sync.connect(uid,identity);
  assert.ok(!JSON.stringify(state.prepare('SELECT * FROM links').all()).includes('private-refresh'));
  await Promise.all([sync.run(),sync.run()]);
  assert.equal(calls.length,4);assert.equal(sync.status(uid).count,3);
  const {request}=createCourseChangeRequest(db,member,uid,{kind:'regular',reason:'更换教室',courses:[{...lesson,classroom:'研讨室',endWeek:3}]});
  sync.enqueue(uid);await sync.run();assert.equal(calls.length,4);
  reviewCourseChangeRequest(db,teacher,request.id,{decision:'approved'});
  sync.enqueue(uid);await sync.run();
  assert.deepEqual(calls.slice(4).map(c=>c[0]),['patch','patch','delete']);
  assert.equal(sync.status(uid).count,2);
  sync.disconnect(uid);assert.equal(state.prepare('SELECT credentials FROM links').get().credentials,null);
  sync.enqueue(uid);await sync.run();assert.equal(calls.length,7);
});
test('断网后重启复用幂等键，授权刷新后不串号，成员停用后停止写入',async t=>{
  const {db,state,api,sync}=fixture(t);
  saveUserRegularCourses(db,member,uid,[{...lesson,endWeek:1}]);
  sync.connect(uid,{...identity,tokens:{...identity.tokens,expires:0}});
  let refresh=0, ids=[];
  api.refresh=async token=>{assert.equal(token,identity.tokens.refresh);refresh++;return {...identity.tokens,access:'new-access'};};
  api.create=async(token,calendar,e,id)=>{
    assert.equal(token,'new-access');ids.push(id);
    if (ids.length===1) throw new Error('network');
    return 'recovered';
  };
  await sync.run();
  assert.match(sync.status(uid).error,/重试/);
  const restart=createCalendarSync(db,state,config,api);
  restart.enqueue(uid);await restart.run();
  assert.equal(refresh,1);
  assert.equal(ids.length,2);assert.equal(ids[0],ids[1]);
  assert.throws(()=>restart.connect(uid,{...identity,openId:'ou_other'}),/不匹配/);
  db.prepare('UPDATE users SET active=0 WHERE id=?').run(uid);
  restart.enqueue(uid);await restart.run();assert.equal(restart.status(uid).enabled,false);
});
test('日程创建响应丢失后发生调课，恢复原日程后更新，不会重复新建',async t=>{
  const {db,api,calls,sync}=fixture(t);
  saveUserRegularCourses(db,member,uid,[{...lesson,endWeek:1}]);
  sync.connect(uid,identity);
  let original;
  api.create=async(token,calendar,e,id)=>{
    if (!original) {original={e,id};throw new Error('timeout');}
    assert.deepEqual({e,id},original);
    return 'recovered';
  };
  await sync.run();
  saveUserRegularCourses(db,teacher,uid,[{...lesson,endWeek:1,courseName:'新课'}],{forceDirect:true});
  sync.enqueue(uid);
  assert.ok(sync.status(uid).pending);
  await sync.run();
  assert.deepEqual(calls.slice(1),[['patch','新课','recovered']]);
  assert.equal(sync.status(uid).count,1);
});
test('日历 API 仅管理带本应用唯一标记的私密日历，分页后可恢复',async()=>{
  const requests=[], data=[
    {calendar_list:[{calendar_id:'unrelated',summary:'我的课表',permissions:'private'}],has_more:true,page_token:'next'},
    {calendar_list:[]},{calendar:{calendar_id:'new@private'}},
    {event:{event_id:'exam'}},{},{},
    {calendar_list:[{calendar_id:'new@private',role:'owner',permissions:'private',description:'我的课表 · 个人课程和考试 · abc'}]},
  ];
  const api=calendarApi(config,async (url,opts)=>{
    requests.push([url,opts.method,JSON.parse(opts.body||'{}')]);
    assert.equal(opts.headers.Authorization,'Bearer local-only');
    return Response.json({code:0,data:data.shift()});
  });
  const c=await api.ensureCalendar('local-only','abc');
  const e=await api.create('local-only',c,{summary:'考试'},'unique');
  await api.patch('local-only',c,e,{summary:'英语考试'});
  await api.remove('local-only',c,e);
  assert.equal(await api.ensureCalendar('local-only','abc'),c);
  assert.equal(c,'new@private');assert.equal(e,'exam');
  assert.equal(requests[2][2].permissions,'private');
  assert.match(requests[3][0],/new%40private\/events\?idempotency_key=unique/);
  assert.deepEqual(requests.map(x=>x[1]),['GET','GET','POST','POST','PATCH','DELETE','GET']);
});

test('跨应用 OAuth 只以唯一 Union ID 识别成员，隔离 Cookie、日历授权和打卡接口',async t=>{
  const {db}=fixture(t);
  const env=fixtureEnv;
  const app=createTimetableServer({db,dbPath:':memory:',env,feishuMocks:{
    exchangeCode:async ({code})=>code==='valid'?identity:code==='wrongTenant'?{...identity,tenantKey:'other'}:
      {...identity,unionId:'on_stu2',openId:'ou_second'},
    calendar:{ensureCalendar:async()=> 'mock'},
  }});
  await new Promise(r=>app.server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>app.server.close(r)));
  const request=(path,cookie='',body,origin=config.origin)=>new Promise((resolve,reject)=>{
    const req=http.request({host:'127.0.0.1',port:app.server.address().port,path:'/timetable'+path,method:body?'POST':'GET',
      headers:{host:'lab.invalid',cookie,origin,'Content-Type':'application/json','X-Demo-User':'ou_demo_admin'}},res=>{
      let raw='';res.on('data',c=>raw+=c);res.on('end',()=>resolve({status:res.statusCode,raw,
        cookie:res.headers['set-cookie']?.[0]?.split(';')[0],location:res.headers.location}));
    });
    req.on('error',reject);req.end(body?JSON.stringify(body):undefined);
  });
  assert.equal((await request('/api/me','attendance_session=ignored')).status,401);
  async function login(code) {
    const init=await request('/api/auth/bootstrap');
    const {nonce,appId}=JSON.parse(init.raw);
    assert.equal(appId,config.appId);
    const login=await request('/auth/feishu',init.cookie,{nonce,code});
    assert.equal((await request('/auth/feishu',init.cookie,{nonce,code})).status,403);
    return login;
  }
  assert.equal((await login('wrongTenant')).status,403);
  db.exec("UPDATE users SET union_id='on_stu3' WHERE id='demo-admin'");
  assert.equal((await login('valid')).status,403);
  db.exec("UPDATE users SET union_id='on_admin' WHERE id='demo-admin'");
  const {cookie}=await login('valid');
  assert.match(cookie,/^timetable_session=/);
  const me=JSON.parse((await request('/api/me',cookie)).raw);
  assert.equal(me.session.userId,uid);assert.equal(me.session.role,'user');
  assert.equal(me.classSlots.length,4);
  assert.equal(db.prepare('SELECT open_id FROM users WHERE id=?').get(uid).open_id,'ou_demo_stu3');
  assert.equal((await request('/api/checkin/today',cookie)).status,404);
  assert.equal((await request('/api/users/demo-stu1/courses',cookie)).status,403);
  assert.equal((await request('/api/calendar',cookie,{action:'sync'},'https://unauthorized.invalid')).status,403);
  assert.equal((await request('/api/users',cookie)).raw,JSON.stringify({users:[{id:uid,name:db.prepare('SELECT name FROM users WHERE id=?').get(uid).name}]}));
  async function authorize(code){
    const start=await request('/auth/calendar',cookie);
    const params=new URL(start.location).searchParams;
    assert.equal(params.get('scope'),CALENDAR_SCOPES.join(' '));
    return request('/auth/callback?state='+params.get('state')+'&code='+code,cookie+'; '+start.cookie);
  }
  assert.equal((await authorize('other')).status,403);
  assert.equal((await authorize('valid')).status,302);
  const result=await request('/api/calendar',cookie);
  assert.equal(JSON.parse(result.raw).enabled,true);assert.ok(!result.raw.includes(identity.tokens.access));
  assert.equal((await request('/auth/logout',cookie,{})).status,200);
  assert.equal((await request('/api/me',cookie)).status,401);
});

test('生产缺配置和错用打卡 App ID 拒绝启动，无演示回退',()=>{
  assert.throws(()=>configFor({NODE_ENV:'production'}));
  assert.throws(()=>configFor({TIMETABLE_STATE_PATH:'/tmp/live.db'}));
  assert.throws(()=>configFor(fixtureEnv,'one.db','./one.db'));
  assert.throws(()=>configFor({...fixtureEnv,FEISHU_APP_ID:fixtureEnv.TIMETABLE_APP_ID}));
  assert.throws(()=>configFor({...fixtureEnv,TIMETABLE_ORIGIN:'http://lab.invalid'}));
});
