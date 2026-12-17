import { createTimetableServer } from '../apps/timetable/server.mjs';

export const fixtureEnv = {
  TIMETABLE_APP_ID:'cli_academic', TIMETABLE_APP_SECRET:'test-only',
  TIMETABLE_TENANT_KEY:'test-lab', TIMETABLE_ENCRYPTION_KEY:'ab'.repeat(32),
  TIMETABLE_ORIGIN:'https://lab.invalid',
};

export async function courseFixture(t, db, origin, sendCard=async()=>{}) {
  const env = {...fixtureEnv,TIMETABLE_ORIGIN:origin};
  const app = createTimetableServer({db,dbPath:':memory:',env,feishuMocks:{sendCard}});
  db.exec("UPDATE users SET union_id='on_'||id WHERE union_id=''");
  for (const u of db.prepare('SELECT id,union_id FROM users').all()) {
    app.state.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?)')
      .run('sid-'+u.id,u.id,u.union_id,'ou_academic_'+u.id,env.TIMETABLE_APP_ID,env.TIMETABLE_TENANT_KEY,Date.now()+45*86400000);
  }
  await new Promise(r=>app.server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>app.server.close(r)));
  return app.server.address().port;
}
