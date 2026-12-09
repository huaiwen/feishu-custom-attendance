import { createHash } from 'node:crypto';
import { assert, assertObject } from './errors.mjs';
import { clockParts, shanghaiTimestampMs } from './geo.mjs';
import { loadScheduleContext, resolveUserDaySchedule, isEffectivelyExempt } from './schedule-engine.mjs';
import { loadRecordsAndCorrections, evaluateUserDayNodes, buildAttendanceReport, STATUS_LABELS } from './attendance.mjs';
import { runAutoSpotChecks } from './presence.mjs';

const MINUTE = 60_000;
const WINDOW = 5 * MINUTE;

export const DEFAULT_REMINDER_PREFS = {
  checkinEnabled: true,
  reminderMode: 'low_noise', // 'low_noise' | 'standard'
  beforeMinutes: 15,
  signoutRescueEnabled: true,
  adminDigestEnabled: true,
  adminDigestTimes: ['10:00', '15:00', '19:00'],
  adminDigestOnlyAnomalies: true,
};

export function cardLink(config, url) {
  return {
    type: 'open_url',
    default_url: url,
    pc_url: `https://applink.feishu.cn/client/web_app/open?${new URLSearchParams({
      appId: config.appId,
      mode: 'appCenter',
      reload: 'true',
      lk_target_url: url,
    })}`,
  };
}

export function buildInfoCard(config, title, subtitle, details, buttonText, url, template = 'blue') {
  return {
    schema: '2.0',
    config: {
      width_mode: 'compact',
      enable_forward: false,
      update_multi: true,
      summary: { content: `${title} · ${subtitle}` },
    },
    header: {
      title: { tag: 'plain_text', content: title },
      subtitle: { tag: 'plain_text', content: subtitle },
      template,
    },
    body: {
      direction: 'vertical',
      padding: '12px',
      vertical_spacing: '12px',
      elements: [
        { tag: 'div', text: { tag: 'plain_text', content: details } },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: buttonText },
          type: 'primary_filled',
          width: 'fill',
          size: 'large',
          behaviors: [cardLink(config, url)],
        },
      ],
    },
  };
}

export function getReminderPreferences(db, userId, role) {
  const row = userId ? db.prepare('SELECT * FROM reminder_preferences WHERE user_id = ?').get(userId) : null;
  const base = {
    checkinEnabled: row ? Boolean(row.checkin_enabled) : DEFAULT_REMINDER_PREFS.checkinEnabled,
    reminderMode: row?.reminder_mode === 'standard' ? 'standard' : 'low_noise',
    beforeMinutes: row?.before_minutes ?? DEFAULT_REMINDER_PREFS.beforeMinutes,
    signoutRescueEnabled: row ? Boolean(row.signout_rescue_enabled ?? 1) : DEFAULT_REMINDER_PREFS.signoutRescueEnabled,
    adminDigestEnabled: row ? Boolean(row.admin_digest_enabled) : DEFAULT_REMINDER_PREFS.adminDigestEnabled,
    adminDigestTimes: row ? JSON.parse(row.admin_digest_times_json) : DEFAULT_REMINDER_PREFS.adminDigestTimes,
    adminDigestOnlyAnomalies: row ? Boolean(row.admin_digest_only_anomalies) : DEFAULT_REMINDER_PREFS.adminDigestOnlyAnomalies,
  };
  if (role === 'user') {
    return {
      checkinEnabled: base.checkinEnabled,
      reminderMode: base.reminderMode,
      beforeMinutes: base.beforeMinutes,
      signoutRescueEnabled: base.signoutRescueEnabled,
    };
  }
  return base;
}

export function saveReminderPreferences(db, userId, role, input) {
  assertObject(input);
  assert(typeof input.checkinEnabled === 'boolean', '签到提醒开关必须是布尔值');
  const reminderMode = input.reminderMode === 'standard' ? 'standard' : 'low_noise';
  assert([15, 30].includes(input.beforeMinutes), '提前提醒时间请选择 15 或 30 分钟');
  const signoutRescueEnabled = input.signoutRescueEnabled === undefined ? true : Boolean(input.signoutRescueEnabled);
  let adminDigestEnabled = DEFAULT_REMINDER_PREFS.adminDigestEnabled;
  let adminDigestTimes = DEFAULT_REMINDER_PREFS.adminDigestTimes;
  let adminDigestOnlyAnomalies = DEFAULT_REMINDER_PREFS.adminDigestOnlyAnomalies;

  if (role !== 'user') {
    adminDigestEnabled = Boolean(input.adminDigestEnabled ?? true);
    adminDigestOnlyAnomalies = Boolean(input.adminDigestOnlyAnomalies ?? true);
    if (Array.isArray(input.adminDigestTimes)) {
      const cleaned = [...new Set(input.adminDigestTimes.filter(t => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(t)))].sort();
      assert(cleaned.length >= 1 && cleaned.length <= 4, '管理员异常汇总提醒请配置 1 至 4 个时间点');
      adminDigestTimes = cleaned;
    }
  }

  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO reminder_preferences(
      user_id, checkin_enabled, reminder_mode, before_minutes, signout_rescue_enabled,
      admin_digest_enabled, admin_digest_times_json, admin_digest_only_anomalies, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      checkin_enabled = excluded.checkin_enabled,
      reminder_mode = excluded.reminder_mode,
      before_minutes = excluded.before_minutes,
      signout_rescue_enabled = excluded.signout_rescue_enabled,
      admin_digest_enabled = excluded.admin_digest_enabled,
      admin_digest_times_json = excluded.admin_digest_times_json,
      admin_digest_only_anomalies = excluded.admin_digest_only_anomalies,
      updated_at = excluded.updated_at
  `).run(
    userId,
    input.checkinEnabled ? 1 : 0,
    reminderMode,
    input.beforeMinutes,
    signoutRescueEnabled ? 1 : 0,
    adminDigestEnabled ? 1 : 0,
    JSON.stringify(adminDigestTimes),
    adminDigestOnlyAnomalies ? 1 : 0,
    now,
  );
  return getReminderPreferences(db, userId, role);
}

export function buildPersonalCheckinCard(config, { node, dayNodes, date, key, test = false, variant = 'standard' }) {
  const remaining = dayNodes.filter(n => n.status === 'pending');
  const completed = dayNodes.filter(n => Boolean(n.record)).length;
  const total = dayNodes.filter(n => !['on_leave', 'in_class'].includes(n.status)).length;

  const isDone = Boolean(node?.record);
  const label = node?.kind === 'in' ? '签到' : '签退';
  const isRescue = variant === 'signout_rescue' && !isDone;
  const isLowNoiseIn = variant === 'low_noise_in' && !isDone;
  const title = test
    ? '签到小助手 · 测试提醒'
    : isDone
      ? `${label}成功`
      : isRescue
        ? '✨ 防白干提醒 · 别让灵石溜走'
        : isLowNoiseIn
          ? '轻提醒 · 别忘签到领灵石'
          : `${label}提醒`;
  const template = isDone ? 'green' : isRescue ? 'purple' : 'blue';
  const progress = remaining.length > 0
    ? `今日还剩 ${remaining.length} 次待签到/签退`
    : total > 0 ? '今日签到签退已全部完成' : '今日无须签到';

  const lines = [`日期：${date}`];
  if (node) {
    lines.push(`节点：${node.scheduledTime} ${label}`);
    lines.push(`基地工位：${node.locationName}${node.workstationLabel ? `（${node.workstationLabel}）` : ''}`);
    if (isRescue) {
      lines.push('本时段你已签到，快点一下签退锁定这段灵石时长，别白干啦！');
    } else if (isLowNoiseIn) {
      lines.push('已过本时段起始时间 5 分钟，若已在工位请顺手点一下开始攒灵石。');
    }
    if (isDone) {
      const t = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(node.record.punchedAt));
      lines.push(`实际时间：${t} · ${STATUS_LABELS[node.record.status] || node.record.status}`);
    }
  }
  lines.push(`${progress}（已完成 ${completed} / ${total}）`);

  const canPunch = Boolean(node && !isDone && !node.overdue && !test && key);
  const targetUrl = canPunch
    ? `${config.baseUrl}/#punch=${key}`
    : isDone
      ? `${config.baseUrl}/#reports`
      : `${config.baseUrl}/#checkin`;

  return {
    schema: '2.0',
    config: { width_mode: 'compact', enable_forward: false, update_multi: true, summary: { content: `${title} · ${progress}` } },
    header: { title: { tag: 'plain_text', content: title }, template, padding: '12px' },
    body: {
      direction: 'vertical',
      padding: '12px',
      vertical_spacing: '12px',
      elements: [
        { tag: 'div', text: { tag: 'plain_text', content: lines.join('\n') } },
        ...(remaining.length ? [{
          tag: 'div',
          text: {
            tag: 'plain_text',
            text_size: 'notation',
            text_color: 'grey',
            content: '今日待处理：\n' + remaining.map(n => `${n.scheduledTime} ${n.kind === 'in' ? '签到' : '签退'} · ${n.locationShortName}${n.workstationLabel ? ` (${n.workstationLabel})` : ''}`).join('\n'),
          },
        }] : []),
        {
          tag: 'button',
          text: {
            tag: 'plain_text',
            content: canPunch
              ? (isRescue ? '立即签退锁定灵石' : node?.kind === 'in' ? '立即定位签到领灵石' : '立即定位签退')
              : isDone ? '查看签到签退记录' : '打开签到小助手',
          },
          type: 'primary_filled',
          width: 'fill',
          size: 'large',
          behaviors: [cardLink(config, targetUrl)],
        },
      ],
    },
  };
}

export function buildWidgetPayload(db, user, now = new Date()) {
  const today = clockParts(now).date;
  const ctx = loadScheduleContext(db, [user.id], today, today);
  const daySchedule = resolveUserDaySchedule(user, today, ctx);
  const { recordsMap, correctionsMap } = loadRecordsAndCorrections(db, [user.id], today, today);
  const nodes = evaluateUserDayNodes(user, daySchedule, recordsMap, correctionsMap, now);

  const actionable = nodes.filter(n => !['on_leave', 'in_class'].includes(n.status));
  const punches = actionable.map(n => ({
    time: n.scheduledTime,
    kind: n.kind,
    locationName: n.workstationLabel ? `${n.locationShortName}·${n.workstationLabel}` : n.locationName,
    expired: n.status === 'missing',
    done: Boolean(n.record),
  }));
  const remaining = punches.filter(p => !p.done);
  const completed = punches.length - remaining.length;

  const ledGroups = db.prepare(`
    SELECT g.id, g.name FROM group_admins ga
    JOIN attendance_groups g ON g.id = ga.group_id
    WHERE ga.user_id = ?
  `).all(user.id);
  const leadGroup = ledGroups.find(g => g.id === user.group_id) || ledGroups[0] || null;

  return {
    date: today,
    total: punches.length,
    completed,
    leadership: leadGroup ? { groupName: leadGroup.name, groupCount: ledGroups.length } : null,
    punches,
    remaining,
    exempt: isEffectivelyExempt(user, ctx.groupsById),
    inClassCount: nodes.filter(n => n.status === 'in_class').length,
    onLeaveCount: nodes.filter(n => n.status === 'on_leave').length,
  };
}

export function createReminderService({ db, config, sendCard, updateCard, now = Date.now }) {
  let running = false;

  const deliver = async ({ key, userId, openId, type, card, meta = {} }) => {
    const ts = now();
    const iso = new Date(ts).toISOString();
    const version = createHash('sha256').update(JSON.stringify(card)).digest('hex');

    db.prepare(`
      INSERT INTO reminder_deliveries(key, user_id, open_id, type, status, card_version, meta_json, attempts, attempted_at, updated_at)
      VALUES (?, ?, ?, ?, 'pending', ?, ?, 1, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        attempts = reminder_deliveries.attempts + 1,
        status = 'pending',
        card_version = excluded.card_version,
        meta_json = excluded.meta_json,
        attempted_at = excluded.attempted_at,
        updated_at = excluded.updated_at
    `).run(key, userId || null, openId, type, version, JSON.stringify(meta), ts, iso);

    try {
      const messageId = await sendCard({ openId, card, uuid: key });
      db.prepare(`
        UPDATE reminder_deliveries SET status = 'sent', message_id = ?, sent_at = ?, error = '', error_code = '', updated_at = ?
        WHERE key = ?
      `).run(messageId, now(), new Date(now()).toISOString(), key);
      if (userId) {
        db.prepare("UPDATE users SET app_reachable = 'ok' WHERE id = ? AND app_reachable != 'ok'").run(userId);
      }
      return { status: 'sent', messageId };
    } catch (err) {
      const code = err.feishuCode ? String(err.feishuCode) : (err.message?.match(/错误码 (\d+)/)?.[1] || '');
      const errorText = code === '230013'
        ? '该成员不在飞书应用可用范围内（230013），已暂停自动重试；请在飞书后台补充可用范围'
        : (err.message || '飞书提醒发送失败');

      db.prepare(`
        UPDATE reminder_deliveries SET status = 'failed', error = ?, error_code = ?, updated_at = ?
        WHERE key = ?
      `).run(errorText, code, new Date(now()).toISOString(), key);

      // Circuit-break 230013 so we never spam retries and immediately warn admins in UI!
      if (code === '230013' && userId) {
        db.prepare("UPDATE users SET app_reachable = 'out_of_scope' WHERE id = ?").run(userId);
      }
      return { status: 'failed', error: errorText, errorCode: code };
    }
  };

  const run = async () => {
    if (running || !config.remindersEnabled || config.mode !== 'feishu') return;
    running = true;
    try {
      const currentMs = now();
      const nowDate = new Date(currentMs);
      const clock = clockParts(nowDate);
      const today = clock.date;

      // 1. Personal check-in reminders (skip exempt, out_of_scope, on_leave, in_class, already punched)
      const activeUsers = db.prepare(`
        SELECT * FROM users WHERE active = 1 AND feishu_status = 'active' AND open_id IS NOT NULL AND open_id != ''
      `).all();

      const ctx = loadScheduleContext(db, activeUsers.map(u => u.id), today, today);
      const { recordsMap, correctionsMap } = loadRecordsAndCorrections(db, activeUsers.map(u => u.id), today, today);

      for (const user of activeUsers) {
        if (isEffectivelyExempt(user, ctx.groupsById) || user.app_reachable === 'out_of_scope') continue;
        const pref = getReminderPreferences(db, user.id, user.role);
        if (!pref.checkinEnabled) continue;

        const daySchedule = resolveUserDaySchedule(user, today, ctx);
        const dayNodes = evaluateUserDayNodes(user, daySchedule, recordsMap, correctionsMap, nowDate);

        for (const node of dayNodes) {
          if (node.status !== 'pending' || node.missingLocation) continue;
          const scheduledMs = shanghaiTimestampMs(today, node.scheduledTime);
          const hasSegIn = node.kind === 'out'
            && dayNodes.some(n => n.segmentIndex === node.segmentIndex && n.kind === 'in' && Boolean(n.record));

          const triggers = [];
          if (pref.reminderMode === 'standard') {
            triggers.push({
              dueAt: scheduledMs - pref.beforeMinutes * MINUTE,
              variant: 'standard',
              keyTag: 'checkin',
            });
            if (pref.signoutRescueEnabled && hasSegIn) {
              triggers.push({
                dueAt: scheduledMs + 15 * MINUTE,
                variant: 'signout_rescue',
                keyTag: 'rescue',
              });
            }
          } else {
            // low_noise: never disturb before shift; gently nudge missed sign-in (+5m) or rescue unclosed sign-out (+15m)
            if (node.kind === 'in') {
              triggers.push({
                dueAt: scheduledMs + 5 * MINUTE,
                variant: 'low_noise_in',
                keyTag: 'low_in',
              });
            } else if (pref.signoutRescueEnabled && hasSegIn) {
              triggers.push({
                dueAt: scheduledMs + 15 * MINUTE,
                variant: 'signout_rescue',
                keyTag: 'rescue',
              });
            }
          }

          for (const trig of triggers) {
            if (currentMs < trig.dueAt || currentMs >= trig.dueAt + WINDOW) continue;
            const key = createHash('sha256')
              .update(`${trig.keyTag}:${user.id}:${today}:${node.segmentIndex}:${node.kind}:${node.scheduledTime}`)
              .digest('hex').slice(0, 40);

            const prev = db.prepare('SELECT status, attempts, attempted_at FROM reminder_deliveries WHERE key = ?').get(key);
            if (prev && (prev.status === 'sent' || prev.attempts >= 3 || currentMs - prev.attempted_at < MINUTE)) continue;

            const card = buildPersonalCheckinCard(config, { node, dayNodes, date: today, key, variant: trig.variant });
            await deliver({
              key,
              userId: user.id,
              openId: user.open_id,
              type: 'checkin',
              card,
              meta: { date: today, segmentIndex: node.segmentIndex, kind: node.kind, variant: trig.variant },
            });
          }
        }
      }

      // 2. Admin anomaly digest reminders (calm summary instead of per-node spam!)
      const managers = activeUsers.filter(u =>
        u.app_reachable !== 'out_of_scope'
        && (u.role === 'org_admin' || u.role === 'group_admin' || config.adminOpenIds.includes(u.open_id)),
      );

      for (const mgr of managers) {
        const pref = getReminderPreferences(db, mgr.id, mgr.role === 'user' ? 'org_admin' : mgr.role);
        if (!pref.adminDigestEnabled) continue;
        for (const hhmm of pref.adminDigestTimes || []) {
          const dueAt = shanghaiTimestampMs(today, hhmm);
          if (currentMs < dueAt || currentMs >= dueAt + WINDOW) continue;

          const key = createHash('sha256').update(`digest:${mgr.id}:${today}:${hhmm}`).digest('hex').slice(0, 40);
          const prev = db.prepare('SELECT status, attempts, attempted_at FROM reminder_deliveries WHERE key = ?').get(key);
          if (prev && (prev.status === 'sent' || prev.attempts >= 2 || currentMs - prev.attempted_at < MINUTE)) continue;

          const isOrg = mgr.role === 'org_admin' || config.adminOpenIds.includes(mgr.open_id);
          const managedGroups = db.prepare('SELECT group_id FROM group_admins WHERE user_id = ?').all(mgr.id).map(r => r.group_id);
          const scopedUsers = isOrg
            ? activeUsers
            : activeUsers.filter(u => u.group_id && managedGroups.includes(u.group_id));

          const report = buildAttendanceReport(db, scopedUsers, { from: today, to: today }, nowDate);
          const issues = report.anomalies.filter(n => ['missing', 'late', 'early'].includes(n.status));
          if (pref.adminDigestOnlyAnomalies && issues.length === 0) continue;

          const lines = issues.length > 0
            ? issues.slice(0, 12).map(n =>
              `· ${n.userName}｜${n.locationShortName}${n.workstationLabel ? `(${n.workstationLabel})` : ''}｜${n.scheduledTime} ${n.kind === 'in' ? '签到' : '签退'}「${STATUS_LABELS[n.status]}」`,
            )
            : ['当前暂无未签到、晚到或提前签退异常。'];
          if (issues.length > 12) lines.push(`…共 ${issues.length} 条异常，点击查看完整报告`);

          const card = buildInfoCard(
            config,
            '签到签退异常汇总',
            `${today} ${hhmm} · ${issues.length} 条需关注`,
            lines.join('\n'),
            '查看签到报告',
            `${config.baseUrl}/#reports`,
            issues.length > 0 ? 'orange' : 'green',
          );
          await deliver({ key, userId: mgr.id, openId: mgr.open_id, type: 'digest', card, meta: { date: today, hhmm, issueCount: issues.length } });
        }
      }

      await runAutoSpotChecks(db, { config, sendCard, now: nowDate });
    } finally {
      running = false;
    }
  };

  const notifyCorrectionSubmitted = async (reqRow, applicant) => {
    if (!config.remindersEnabled || config.mode !== 'feishu') return;
    const reviewers = db.prepare(`
      SELECT DISTINCT u.* FROM users u
      LEFT JOIN group_admins ga ON ga.user_id = u.id
      WHERE u.active = 1 AND u.open_id IS NOT NULL AND u.open_id != '' AND u.app_reachable != 'out_of_scope'
        AND (u.role = 'org_admin' OR (ga.group_id = ? AND ? != ''))
    `).all(applicant.group_id || '', applicant.group_id || '');

    for (const r of reviewers) {
      const key = createHash('sha256').update(`corr:${reqRow.id}:${r.id}`).digest('hex').slice(0, 40);
      const card = buildInfoCard(
        config,
        '新的补签 / 异常申诉',
        `${applicant.name} · ${reqRow.date}`,
        `基地工位：${reqRow.location_name}${reqRow.workstation_label ? `（${reqRow.workstation_label}）` : ''}\n节点：${reqRow.requested_time} ${reqRow.kind === 'in' ? '签到' : '签退'}（原状态：${STATUS_LABELS[reqRow.original_status] || reqRow.original_status}）\n申诉说明：${reqRow.reason_detail}`,
        '前往审核处理',
        `${config.baseUrl}/#corrections`,
        'blue',
      );
      await deliver({ key, userId: r.id, openId: r.open_id, type: 'correction', card, meta: { correctionId: reqRow.id } }).catch(() => {});
    }
  };

  const syncCompletedCard = async (userId, date, segmentIndex, kind) => {
    if (!config.remindersEnabled || !updateCard || config.mode !== 'feishu') return;
    const rows = db.prepare(`
      SELECT * FROM reminder_deliveries
      WHERE user_id = ? AND type = 'checkin' AND status = 'sent' AND message_id != ''
      ORDER BY sent_at DESC LIMIT 10
    `).all(userId);
    const match = rows.find(r => {
      try {
        const meta = JSON.parse(r.meta_json);
        return meta.date === date && meta.segmentIndex === segmentIndex && meta.kind === kind;
      } catch { return false; }
    });
    if (!match) return;
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    if (!user) return;
    const nowDate = new Date(now());
    const ctx = loadScheduleContext(db, [user.id], date, date);
    const daySchedule = resolveUserDaySchedule(user, date, ctx);
    const { recordsMap, correctionsMap } = loadRecordsAndCorrections(db, [user.id], date, date);
    const dayNodes = evaluateUserDayNodes(user, daySchedule, recordsMap, correctionsMap, nowDate);
    const node = dayNodes.find(n => n.segmentIndex === segmentIndex && n.kind === kind);
    if (!node) return;
    const card = buildPersonalCheckinCard(config, { node, dayNodes, date, key: match.key });
    try {
      await updateCard({ messageId: match.message_id, card });
      const version = createHash('sha256').update(JSON.stringify(card)).digest('hex');
      db.prepare('UPDATE reminder_deliveries SET card_version = ?, updated_at = ? WHERE key = ?')
        .run(version, new Date(now()).toISOString(), match.key);
    } catch { /* non-fatal: punch already persisted */ }
  };

  const sendTest = async user => {
    assert(config.remindersEnabled, '飞书提醒尚未启用，请联系组织管理员', 503);
    assert(Boolean(user?.open_id), '当前账号未绑定飞书 Open ID', 400);
    const currentMs = now();
    const recent = db.prepare(`
      SELECT attempted_at FROM reminder_deliveries WHERE type = 'test' AND open_id = ? ORDER BY attempted_at DESC LIMIT 1
    `).get(user.open_id);
    assert(!recent || currentMs - recent.attempted_at >= WINDOW, '测试提醒每 5 分钟可发送一次，请稍后重试', 429);

    const today = clockParts(new Date(currentMs)).date;
    const ctx = loadScheduleContext(db, [user.id], today, today);
    const daySchedule = resolveUserDaySchedule(user, today, ctx);
    const { recordsMap, correctionsMap } = loadRecordsAndCorrections(db, [user.id], today, today);
    const dayNodes = evaluateUserDayNodes(user, daySchedule, recordsMap, correctionsMap, new Date(currentMs));
    const card = buildPersonalCheckinCard(config, { node: dayNodes[0] || null, dayNodes, date: today, test: true });
    const key = createHash('sha256').update(`test:${user.open_id}:${currentMs}`).digest('hex').slice(0, 40);
    return deliver({ key, userId: user.id, openId: user.open_id, type: 'test', card });
  };

  return { run, notifyCorrectionSubmitted, syncCompletedCard, sendTest };
}
