import { createPayrollServer } from '../apps/payroll/server.mjs';

export const payrollEnv = {
  PAYROLL_APP_ID: 'cli_payroll',
  PAYROLL_APP_SECRET: 'fake-secret',
  PAYROLL_TENANT_KEY: 'test-lab',
  PAYROLL_ORIGIN: 'https://lab.invalid',
};

export async function payrollFixture(t, db, { demo = false, sendCard = async () => {}, exchangeCode } = {}) {
  const app = createPayrollServer({
    db,
    dbPath: ':memory:',
    env: demo ? {} : payrollEnv,
    feishuMocks: { sendCard, exchangeCode },
  });
  if (!demo) {
    db.exec("UPDATE users SET union_id='on_'||id WHERE union_id=''");
    for (const user of db.prepare('SELECT id,union_id FROM users').all()) {
      app.state
        .prepare('INSERT INTO sessions VALUES(?,?,?,?,?,?)')
        .run(
          'pay-' + user.id,
          user.id,
          user.union_id,
          payrollEnv.PAYROLL_APP_ID,
          payrollEnv.PAYROLL_TENANT_KEY,
          Date.now() + 45 * 86400000,
        );
    }
  }
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => app.server.close(r)));
  return {
    ...app,
    port: app.server.address().port,
    base: 'http://127.0.0.1:' + app.server.address().port + '/payroll',
  };
}
