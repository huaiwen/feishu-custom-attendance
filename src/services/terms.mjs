import { getMeta, setMeta, withTransaction, writeAuditLog } from '../db/index.mjs';
import { assert, assertObject } from './errors.mjs';
import { requireOrgAdmin } from './access.mjs';
import { clockParts } from './geo.mjs';

const KEY = 'display.terms.v1';

export function getTerms(db) {
  return getMeta(db, KEY, { site: '基地', rewards: {}, version: 0 });
}

// Each entry starts a new period. Past months keep their own terminology.
export function rewardFor(terms, date) {
  const month = date.slice(0, 7);
  const effective = Object.keys(terms.rewards).filter(m => m <= month).sort().at(-1);
  return effective ? terms.rewards[effective] : '灵石';
}

export function displayTerms(db, date, end = date) {
  const terms = getTerms(db);
  const reward = rewardFor(terms, date);
  const mixed = Object.entries(terms.rewards).some(([m, name]) =>
    m > date.slice(0, 7) && m <= end.slice(0, 7) && name !== reward);
  return { site: terms.site, reward: mixed ? '奖励' : reward };
}

function label(text) {
  assert(typeof text === 'string' && /^[\p{L}\p{N}]{1,8}$/u.test(text.trim()), '名称请填写 1 至 8 个汉字、字母或数字');
  return text.trim();
}

export function updateTerms(db, actor, body, now = new Date()) {
  requireOrgAdmin(actor);
  assert(!actor.previewing, '预览模式不可保存', 403);
  assertObject(body);
  return withTransaction(db, () => {
    const prev = getTerms(db);
    assert(body.version === prev.version, '显示名称已被其他管理员修改，请刷新后重试', 409);
    const next = { ...prev, rewards: { ...prev.rewards }, version: prev.version + 1 };
    assert(body.site !== undefined || body.reward !== undefined, '请选择要修改的名称');
    if (body.site !== undefined) next.site = label(body.site);
    if (body.reward !== undefined) {
      const m = body.month;
      assert(typeof m === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(m) &&
        m >= clockParts(now).date.slice(0, 7), '只能调整本月及以后月份的奖励名称');
      if (body.reward === null) delete next.rewards[m];
      else next.rewards[m] = label(body.reward);
    }
    setMeta(db, KEY, next);
    writeAuditLog(db, { actorId: actor.userId, actorName: actor.name, action: 'display.terms',
      targetType: 'settings', targetId: KEY, summary: '更新应用显示名称', detail: { prev, next } });
    return next;
  });
}
