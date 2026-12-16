import test from 'node:test';
import assert from 'node:assert/strict';
import { createAttendanceServer } from '../src/server.mjs';
import { buildSeatMap } from '../src/services/seat-map.mjs';
import { upsertScheduleOverrides } from '../src/services/schedule-engine.mjs';
import { adminDirectCorrect } from '../src/services/attendance.mjs';

const day = '2026-12-09', locationId = 'loc-imu-cs';
const admin = { role: 'org_admin', userId: 'demo-admin', name: '测试管理员' };
const student = { role: 'user', userId: 'demo-stu1', managedGroupIds: [], managedLocationIds: [] };
const lead = { ...student, role: 'group_admin', userId: 'demo-lead', managedGroupIds: ['grp-lab'] };
const at = time => new Date(`${day}T${time}:00+08:00`);
const seat = (map,code) => map.workstations.find(s => s.code === code);
const who = (map,code,id) => seat(map,code).occupants.find(p => p.userId === id);

function fixture(t) {
  const { db, server, config } = createAttendanceServer({ env: { PORT: '0' }, dbPath: ':memory:',
    feishuMocks: { sendCard: async () => { throw Error('禁止对外发送'); } } });
  assert.equal(config.mode, 'demo');
  assert.equal(config.dbPath, ':memory:');
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    if (db.isOpen) db.close();
  });
  db.exec("DELETE FROM user_courses; UPDATE users SET name='欧阳小雨' WHERE id='demo-stu2'");
  const plan = (userId, pairs) => upsertScheduleOverrides(db, { userId, date: day,
    isRestDay: !pairs.length, segments: pairs.map(([start,end]) => ({ start, end, locationId })) });
  const fix = (kind, status = 'normal') => adminDirectCorrect(db, admin,
    { userId: student.userId, date: day, kind, status, segmentIndex: 0, note: '模拟核对' }, at('19:00'));
  const read = (time = '15:00', period = 'day', session = admin) =>
    buildSeatMap(db,session,{ locationId, date:day, period },at(time));
  plan(student.userId,[['08:00','10:00']]);
  plan('demo-stu2',[['16:00','18:00']]);
  return { db, server, plan, fix, read };
}

test('工位图保留原坐标、跨格地标和空座，全天逐人显示共享工位', t => {
  const { db, read, fix } = fixture(t);
  const layout = { rows: 8, cols: 5, cells: [
    { id:'door', kind:'landmark', landmarkType:'door', label:'入口', row:0, col:0, colSpan:2, rowSpan:1 },
    { id:'seat', kind:'desk', workstationId:'ws-imu-f2', row:6, col:4, colSpan:1, rowSpan:1 },
  ] };
  db.prepare('UPDATE locations SET layout_json=? WHERE id=?').run(JSON.stringify(layout),locationId);
  fix('in'); fix('out');
  const before = db.prepare('SELECT total_changes() v').get().v;
  const map = read(), f2 = seat(map,'F2');
  assert.deepEqual(map.layout,layout);
  assert.equal(f2.occupants.length,2);
  assert.equal(f2.conflict,false);
  assert.equal(who(map,'F2',student.userId).label,'已签退');
  assert.equal(who(map,'F2','demo-stu2').name,'欧阳小雨');
  assert.equal(who(map,'F2','demo-stu2').label,'待签到');
  assert.equal(seat(map,'A1').occupants.length,0);
  assert.equal(who(read('15:00','pm'),'F2',student.userId).label,'无排班');
  assert.equal(who(read('15:00','am'),'F2',student.userId).events.length,2);
  assert.equal(db.prepare('SELECT total_changes() v').get().v,before);
});

test('签到和签退各自计算，过期缺卡、修正、休息和冲突不会串人', t => {
  const { read, fix, plan } = fixture(t);
  const status = time => who(read(time),'F2',student.userId).label;
  assert.equal(status('07:00'),'待签到');
  assert.equal(status('15:00'),'未签到');
  fix('in','late');
  assert.equal(status('09:02'),'迟到已签');
  assert.equal(status('15:00'),'未签退');
  assert.equal(who(read('21:00'),'F2','demo-stu2').label,'未签到');
  plan('demo-stu2',[['09:00','11:00']]);
  assert.equal(seat(read('09:00'),'F2').conflict,true);
  fix('out');
  assert.equal(seat(read(),'F2').conflict,false);
  plan('demo-stu2',[]);
  assert.equal(who(read(),'F2','demo-stu2').label,'无排班');
  plan(student.userId,[]);
  assert.equal(status('15:00'),'已签退');
});

test('同房间临时换座只在认领的座位上显示该时段打卡，下午不占位', t => {
  const { db, read, fix } = fixture(t);
  db.prepare("INSERT INTO workstation_bookings (id,workstation_id,user_id,date,period,created_at) VALUES ('temp','ws-imu-t1',?,?,'am',?)")
    .run(student.userId,day,at('07:00').toISOString());
  fix('in');
  const map = read('09:00');
  assert.equal(who(map,'T1',student.userId).label,'已签到');
  assert.equal(who(map,'F2',student.userId).label,'其他工位');
  assert.equal(who(map,'F2',student.userId).events.length,0);
  assert.equal(seat(read('15:00','pm'),'T1').occupants.length,0);
});

test('个人、组长、地点负责人和组织管理员各自只读授权范围，不带工号、备注或坐标', t => {
  const { db, read } = fixture(t);
  db.exec("UPDATE users SET group_id='default-group' WHERE id='demo-stu2'");
  const mine = read('15:00','day',student), group = read('15:00','day',lead);
  assert.equal(mine.personal,true);
  assert.deepEqual(mine.workstations.flatMap(w => w.occupants).map(p => p.userId),[student.userId]);
  assert.equal(seat(group,'F2').restricted,true);
  assert.ok(group.team.otherLocationMembers.length);
  for (const map of [mine, group]) {
    assert.doesNotMatch(JSON.stringify(map), /欧阳小雨|demo-stu2|employeeNo|latitude|longitude|openId|note|punchedIp/);
  }
  const manager = { ...student, managedLocationIds:[locationId] };
  assert.equal(seat(read('15:00','day',manager),'F2').occupants.length,2);
  assert.equal(read().manageRoom,true);
  assert.throws(() => buildSeatMap(db,manager,{ locationId:'loc-jiwei-bd',date:day }),/仅可查看/);
  assert.throws(() => buildSeatMap(db,admin,{ locationId,date:day,period:'week' }),/全天/);
  assert.throws(() => buildSeatMap(db,admin,{ locationId,date:'2026-02-30' }),/日期/);
});

test('工位图 HTTP 接口遵守预览角色、无座用户权限和日期校验', async t => {
  const { server } = fixture(t);
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const get = async (who, params, preview) => {
    const headers = { 'X-Demo-User': 'ou_demo_'+who };
    if (preview) headers['X-Attendance-Preview'] = preview;
    return fetch(`http://127.0.0.1:${server.address().port}/api/workstations/map?locationId=${locationId}&${params}`,{headers});
  };
  assert.equal((await get('stu4','')).status,403);
  assert.equal((await get('admin','period=bad')).status,400);
  assert.equal((await get('admin','date=x')).status,400);
  const own = await (await get('stu1','date='+day)).json();
  assert.equal(own.period,'day');
  assert.ok(own.personal);
  assert.equal((await (await get('admin','date='+day,'group:grp-lab')).json()).group,true);
  assert.equal((await (await get('admin','date='+day)).json()).manageRoom,true);
});
