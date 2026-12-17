import { createHash } from 'node:crypto';
import { buildInfoCard } from '../../src/services/cards.mjs';
import { sendCardMessage } from '../../src/services/feishu-api.mjs';

export function createNotices(db, state, config, send = sendCardMessage) {
  state.exec(`CREATE TABLE IF NOT EXISTS notices(
    id TEXT PRIMARY KEY, uid TEXT NOT NULL, month TEXT NOT NULL, kind TEXT NOT NULL,
    created INTEGER NOT NULL, delivery TEXT NOT NULL)`);
  const jobs = new Set();
  function record(user, slip, kind) {
    const key = createHash('sha256')
      .update([config.appId, slip.id, kind, user.id].join('/'))
      .digest('hex')
      .slice(0, 40);
    const stored = state
      .prepare('INSERT OR IGNORE INTO notices VALUES(?,?,?,?,?,?)')
      .run(key, user.id, slip.month, kind, Date.now(), 'local');
    if (!stored.changes || config.mode !== 'feishu' || !user.union_id) return;
    const paid = kind === 'paid';
    const card = buildInfoCard(
      config,
      paid ? '工资已登记发放' : '收到工资领取申请',
      slip.month,
      paid ? '登录后可核对发放记录。' : '请登录后核对申请。',
      paid ? '查看工资单' : '查看申请',
      config.baseUrl + '/#' + (paid ? 'mine' : 'team') + '/' + slip.month,
      'green',
    );
    const update = (status) => state.prepare('UPDATE notices SET delivery=? WHERE id=?').run(status, key);
    const job = Promise.resolve()
      .then(() =>
        send({ appId: config.appId, appSecret: config.appSecret, unionId: user.union_id, card, uuid: key }),
      )
      .then(
        () => update('sent'),
        () => update('failed'),
      )
      .catch(() => console.error('[payroll] 通知状态更新失败'))
      .finally(() => jobs.delete(job));
    jobs.add(job);
  }
  return {
    list: (uid) =>
      state
        .prepare('SELECT kind,month,created FROM notices WHERE uid=? ORDER BY created DESC LIMIT 12')
        .all(uid),
    close: () => Promise.allSettled(jobs),
    notify(slip, user) {
      // A message failure must never cause a second financial mutation.
      try {
        if (slip.status === 'paid') return record(user, slip, 'paid');
        const leads = user.role !== 'org_admin' && user.member_type !== 'teacher' ? user.group_id : null;
        const reviewers = db
          .prepare(
            `SELECT DISTINCT u.id,u.union_id FROM users u
          LEFT JOIN group_admins ga ON ga.user_id=u.id WHERE u.id!=? AND u.active=1 AND u.feishu_status='active'
          AND (u.role='org_admin' OR u.member_type='teacher' OR ga.group_id=?)`,
          )
          .all(user.id, leads);
        for (const reviewer of reviewers) record(reviewer, slip, 'requested');
      } catch {
        console.error('[payroll] 通知记录失败');
      }
    },
  };
}
