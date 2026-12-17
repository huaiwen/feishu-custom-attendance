import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, setMeta } from '../src/db/index.mjs';
import { createTimetableServer } from '../apps/timetable/server.mjs';
import { getAcademicCalendar, getUserCourseBundle, saveAcademicCalendar, saveUserRegularCourses,
  saveUserExamCourses, createCourseChangeRequest, reviewCourseChangeRequest } from '../apps/timetable/courses.mjs';
import { getEffectiveDayCourses, loadScheduleContext } from '../src/services/schedule-engine.mjs';
import { buildWorkstationBoard } from '../src/services/workstations.mjs';
import { buildAttendanceReport } from '../src/services/attendance.mjs';

const admin = { userId: 'demo-admin', name: '张老师', role: 'org_admin' };
const student = { userId: 'demo-stu3', name: '范海鹏', role: 'user' };
const first = '2026-08-31';
const row = { weekday: 1, slotIndex: 1, courseName: '算法设计', semesterStart: first, startWeek: 1, endWeek: 16 };
function fixture(t) {
  const db = openDatabase(':memory:', { mode: 'demo' });
  t.after(() => db.close());
  return db;
}
function at(db, date, user = student.userId) {
  return getEffectiveDayCourses(user, date, loadScheduleContext(db, [user], date, date));
}

test('内大校历按周一计周，跨年单双周及学期边界不受自然年重置影响', t => {
  const db = fixture(t);
  assert.deepEqual(getAcademicCalendar(db), { semesterStart: first, weekCount: 20 });
  saveUserRegularCourses(db, student, student.userId, [{ ...row, endWeek: 20, weekParity: 'odd' }]);
  for (const date of ['2026-08-31','2026-12-21','2027-01-04']) assert.equal(at(db,date).length,1, date);
  for (const date of ['2026-08-24','2026-09-07','2026-12-28','2027-01-11','2027-01-18']) assert.equal(at(db,date).length,0,date);
  saveAcademicCalendar(db,admin,{semesterStart:'2027-03-01',weekCount:18});
  assert.equal(at(db,'2027-01-04').length,1);
  assert.equal(at(db,'2027-03-01').length,0);
  assert.throws(()=>saveUserRegularCourses(db,admin,'demo-stu4',[row]),/学期设置已变更/);
});

test('同一格允许分段与单双周交替，重复、倒序、越界、无效频率都不能破坏原课表', t => {
  const db = fixture(t);
  const a = {...row, endWeek:8};
  const b = {...row, startWeek:9, courseName:'应用', weekParity:'odd'};
  const c = {...b, courseName:'实践', weekParity:'even'};
  saveUserRegularCourses(db,student,student.userId,[a,b,c]);
  assert.equal(at(db,'2026-10-19')[0].courseName,'算法设计');
  assert.equal(at(db,'2026-10-26')[0].courseName,'应用');
  assert.equal(at(db,'2026-11-02')[0].courseName,'实践');
  assert.equal(at(db,'2026-12-21').length,0);
  const original=getUserCourseBundle(db,student.userId).regular.courses;
  assert.equal(original.length,3);
  for(const items of [[a,{...b,startWeek:7}], [{...row,startWeek:0}], [{...row,startWeek:17}],
    [{...row,endWeek:21}], [{...row,startWeek:3,endWeek:3,weekParity:'even'}], [{...row,weekParity:'bad'}]]) {
    assert.throws(()=>saveUserRegularCourses(db,admin,student.userId,items,{forceDirect:true}));
    assert.deepEqual(getUserCourseBundle(db,student.userId).regular.courses,original);
  }
  saveUserRegularCourses(db,admin,student.userId,[],{forceDirect:true});
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM kv_meta WHERE key LIKE 'course_weeks:%'").get().n,0);
});

test('个人考试周互不影响，忽略旧全局配置，空白考试格不沿用常规免签', t=>{
  const db=fixture(t);
  setMeta(db,'exam_week_config',{startDate:'2026-12-28',endDate:'2027-01-10'});
  for (const uid of [student.userId,'demo-stu4']) {
    saveUserRegularCourses(db,admin,uid,[{...row,endWeek:20}]);
    assert.equal(getUserCourseBundle(db,uid).exam.examStartDate,'');
  }
  saveUserExamCourses(db,student,student.userId,{examStartDate:'2026-12-28',examEndDate:'2027-01-10',
    courses:[{examDate:'2026-12-28',slotIndex:2,courseName:'数值分析'}]});
  assert.deepEqual(at(db,'2026-12-28').map(c=>[c.slotIndex,c.isExam]),[[2,true]]);
  assert.equal(at(db,'2027-01-04').length,0);
  assert.equal(at(db,'2027-01-04','demo-stu4')[0].isExam,false);
  assert.equal(at(db,'2027-01-11')[0].isExam,false);
});

test('单改课程的结束周也必须等审批，教师批准后考勤与工位同步切换', t=>{
  const db=fixture(t);
  const uid=student.userId;
  const user=db.prepare('SELECT * FROM users WHERE id=?').get(uid);
  saveUserRegularCourses(db,student,uid,[{...row,weekday:3}]);
  const { request }=createCourseChangeRequest(db,student,uid,{kind:'regular',reason:'第十五周结课',
    courses:[{...row,weekday:3,endWeek:15}]});
  assert.equal(request.prevSnapshot.courses[0].endWeek,16);
  assert.equal(request.payload.courses[0].endWeek,15);
  function attendance() {
    const date='2026-12-16';
    const report=buildAttendanceReport(db,[user],{from:date,to:date},new Date('2026-12-16T20:00:00+08:00'));
    const board=buildWorkstationBoard(db,{locationId:'loc-imu-cs',date,period:'am'},new Date('2026-12-16T09:30:00+08:00'));
    const occupant=board.workstations.find(w=>w.code==='F1').assigneeStates.find(s=>s.userId===uid);
    return [report.nodes[0].status,occupant.presence];
  }
  assert.deepEqual(attendance(),['in_class','in_class']);
  reviewCourseChangeRequest(db,admin,request.id,{decision:'approved'});
  const [status,presence]=attendance();
  assert.equal(status,'missing');
  assert.notEqual(presence,'in_class');
});

test('学期设置及考试周接口鉴权，教师不能替他人填写考试周，审批权限独立', async t=>{
  const {server,db,config}=createTimetableServer({dbPath:':memory:',env:{PORT:'0'}});
  assert.equal(config.mode,'demo');
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>server.close(r)));
  const origin=`http://127.0.0.1:${server.address().port}`;
  const put=(user,path,body)=>fetch(origin+'/timetable'+path,{method:'PUT',headers:{Origin:origin,'Content-Type':'application/json','X-Demo-User':`ou_demo_${user}`},body:JSON.stringify(body)});
  const settings={semesterStart:'2027-03-01',weekCount:20};
  for(const who of ['stu3','lead'])assert.equal((await put(who,'/api/academic-calendar',settings)).status,403);
  assert.equal((await put('admin','/api/academic-calendar',{...settings,semesterStart:'2027-03-02'})).status,400);
  assert.equal((await put('admin','/api/academic-calendar',{...settings,weekCount:0})).status,400);
  assert.equal((await put('admin','/api/exam-week',settings)).status,410);
  const exam={examStartDate:'2026-12-28',examEndDate:'2027-01-03',courses:[]};
  assert.equal((await put('admin','/api/users/demo-stu3/exam-courses',exam)).status,403);
  assert.equal((await put('stu3','/api/users/me/exam-courses',exam)).status,200);
  assert.equal((await put('admin','/api/academic-calendar',settings)).status,200);
  assert.deepEqual(getAcademicCalendar(db),settings);
});
