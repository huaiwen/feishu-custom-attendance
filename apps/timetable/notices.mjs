import { randomUUID } from 'node:crypto';
import { buildInfoCard } from '../../src/services/cards.mjs';
import { sendCardMessage } from '../../src/services/feishu-api.mjs';

export function createNotices(db, state, config, send = sendCardMessage) {
  const pending = new Set();
  function record(uid, title, body, view) {
    const user = db.prepare("SELECT union_id FROM users WHERE id=? AND active=1 AND feishu_status='active'").get(uid);
    if (!user) return;
    const id = randomUUID();
    state.prepare('INSERT INTO notices VALUES(?,?,?,?,?,?,?)').run(id,uid,title,body,view,Date.now(),'local');
    if (config.mode !== 'feishu' || !user.union_id) return;
    const card = buildInfoCard(config,title,'我的课表',body,view === 'requests' ? '查看变更' : '查看课表',config.baseUrl+'/#'+view);
    const result = status => state.prepare('UPDATE notices SET delivered=? WHERE id=?').run(status,id);
    const job = Promise.resolve().then(() => send({ appId:config.appId, appSecret:config.appSecret,
      unionId:user.union_id, card, uuid:id })).then(()=>result('sent'),()=>result('failed')).finally(()=>pending.delete(job));
    pending.add(job);
  }
  return {
    close: () => Promise.allSettled(pending),
    list: uid => state.prepare('SELECT id,title,body,created FROM notices WHERE uid=? ORDER BY created DESC LIMIT 8').all(uid),
    submitted(req, applicant) {
      let reviewers = req.kind === 'exam' ? db.prepare(`SELECT u.id FROM users u JOIN group_admins g ON g.user_id=u.id
        WHERE u.active=1 AND u.feishu_status='active' AND g.group_id=? AND u.id!=?`).all(applicant.group_id,applicant.id) : [];
      if (!reviewers.length) reviewers = db.prepare(`SELECT id FROM users WHERE active=1
        AND (role='org_admin' OR member_type='teacher') AND id!=?`).all(applicant.id);
      for (const {id} of reviewers) record(id, applicant.name+' 申请修改'+(req.kind==='exam'?'考试安排':'常规课表'),req.reason,'requests');
    },
    reviewed(req, applicant, reviewer) {
      record(applicant.id,(req.kind==='exam'?'考试':'课程')+'变更'+(req.status==='approved'?'已通过':'已驳回'),
        reviewer.name+(req.reviewNote?' · '+req.reviewNote:''),'requests');
    },
    unlocked(uid, kind, actor) {
      if (uid !== actor.userId) record(uid,(kind==='exam'?'考试安排':'常规课表')+'已解锁',actor.name+' 已允许你重新提交一次。','week');
    },
  };
}
