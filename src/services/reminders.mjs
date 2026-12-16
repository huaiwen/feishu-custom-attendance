import { DAY_END, DAY_START, hasCampusRule } from './campus.mjs';
import { displayTerms } from './terms.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { assert, assertObject } from './errors.mjs';
import { addDays, clockParts, shanghaiTimestampMs } from './geo.mjs';
import { loadScheduleContext, resolveUserDaySchedule, isEffectivelyExempt } from './schedule-engine.mjs';
import { loadRecordsAndCorrections, evaluateUserDayNodes, buildAttendanceReport, STATUS_LABELS, statusLabel } from './attendance.mjs';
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
  const header = {
    title: { tag: 'plain_text', content: title },
    template,
  };
  if (subtitle) {
    header.subtitle = { tag: 'plain_text', content: subtitle };
  }
  const elements = [
    { tag: 'div', text: { tag: 'plain_text', content: details } },
  ];
  if (buttonText && url) {
    elements.push({
      tag: 'button',
      text: { tag: 'plain_text', content: buttonText },
      type: 'primary_filled',
      width: 'fill',
      size: 'large',
      behaviors: [cardLink(config, url)],
    });
  }
  return {
    schema: '2.0',
    config: {
      width_mode: 'compact',
      enable_forward: false,
      update_multi: true,
      summary: { content: subtitle ? `${title} · ${subtitle}` : title },
    },
    header,
    body: {
      direction: 'vertical',
      padding: '12px',
      vertical_spacing: '12px',
      elements,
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

export function buildPersonalCheckinCard(config, { node, dayNodes, date, key, test = false, variant = 'standard', site = '基地', reward = '灵石' }) {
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
        ? `✨ 防白干提醒 · 别让${reward}溜走`
        : isLowNoiseIn
          ? `轻提醒 · 别忘签到领${reward}`
          : `${label}提醒`;
  const template = isDone ? 'green' : isRescue ? 'purple' : 'blue';
  const progress = remaining.length > 0
    ? `今日还剩 ${remaining.length} 次待签到/签退`
    : total > 0 ? '今日签到签退已全部完成' : '今日无须签到';

  const lines = [`日期：${date}`];
  if (node) {
    lines.push(`节点：${node.scheduledTime} ${label}`);
    lines.push(`${node.campusArea ? '校内任选' : site + '工位'}：${node.locationName}${node.workstationLabel ? `（${node.workstationLabel}）` : ''}`);
    if (isRescue) {
      lines.push(`本时段你已签到，快点一下签退锁定这段${reward}时长，别白干啦！`);
    } else if (isLowNoiseIn) {
      lines.push(`已过本时段起始时间 5 分钟，${node.campusArea ? '请在任一允许区域签到' : '若已在工位请顺手点一下开始攒' + reward}。`);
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
              ? (isRescue ? `立即签退锁定${reward}` : node?.kind === 'in' ? `立即定位签到领${reward}` : '立即定位签退')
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

export function recordNotification(db, {
  userId,
  category,
  title,
  body,
  actionLabel = '',
  targetView = '',
  tone = 'blue',
  actorName = '',
  dedupKey = '',
  createdAt = new Date().toISOString(),
}) {
  if (!userId || !title) return null;
  if (dedupKey) {
    const existing = db.prepare('SELECT id FROM notifications WHERE user_id = ? AND dedup_key = ? LIMIT 1').get(userId, dedupKey);
    if (existing) return existing.id;
  }
  const id = randomUUID();
  db.prepare(`
    INSERT INTO notifications(id, user_id, category, title, body, action_label, target_view, tone, actor_name, dedup_key, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    userId,
    category || 'system',
    String(title).slice(0, 120),
    String(body || '').slice(0, 1200),
    String(actionLabel || '').slice(0, 40),
    String(targetView || '').replace(/^#/, '').slice(0, 40),
    ['blue', 'green', 'orange', 'purple', 'red'].includes(tone) ? tone : 'blue',
    String(actorName || '').slice(0, 60),
    String(dedupKey || '').slice(0, 80),
    createdAt,
  );
  return id;
}

export function countUnreadNotifications(db, userId) {
  if (!userId) return 0;
  const row = db.prepare('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND read_at IS NULL').get(userId);
  return Number(row?.c || 0);
}

export function listUserNotifications(db, userId, { limit = 30, unreadOnly = false } = {}) {
  if (!userId) return { notifications: [], unreadCount: 0 };
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30));
  const rows = db.prepare(`
    SELECT * FROM notifications
    WHERE user_id = ? ${unreadOnly ? 'AND read_at IS NULL' : ''}
    ORDER BY CASE WHEN read_at IS NULL THEN 0 ELSE 1 END, created_at DESC
    LIMIT ?
  `).all(userId, safeLimit);
  return {
    unreadCount: countUnreadNotifications(db, userId),
    notifications: rows.map(r => ({
      id: r.id,
      category: r.category,
      title: r.title,
      body: r.body,
      actionLabel: r.action_label,
      targetView: r.target_view,
      tone: r.tone,
      actorName: r.actor_name,
      readAt: r.read_at,
      read: Boolean(r.read_at),
      createdAt: r.created_at,
    })),
  };
}

export function markNotificationsRead(db, userId, { id = '', all = false } = {}, now = new Date()) {
  if (!userId) return { unreadCount: 0 };
  const ts = now.toISOString();
  if (all) {
    db.prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL').run(ts, userId);
  } else if (id) {
    db.prepare('UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ? AND read_at IS NULL').run(ts, id, userId);
  }
  return { unreadCount: countUnreadNotifications(db, userId) };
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
  const unreadNotificationsCount = countUnreadNotifications(db, user.id);
  const latestRow = db.prepare(`
    SELECT id, category, title, body, target_view, created_at
    FROM notifications
    WHERE user_id = ? AND read_at IS NULL
    ORDER BY created_at DESC LIMIT 1
  `).get(user.id);

  return {
    date: today,
    siteLabel: displayTerms(db, today).site,
    total: punches.length,
    completed,
    leadership: leadGroup ? { groupName: leadGroup.name, groupCount: ledGroups.length } : null,
    punches,
    remaining,
    exempt: isEffectivelyExempt(user, ctx.groupsById),
    inClassCount: nodes.filter(n => n.status === 'in_class').length,
    onLeaveCount: nodes.filter(n => n.status === 'on_leave').length,
    unreadNotificationsCount,
    latestNotification: latestRow ? {
      id: latestRow.id,
      category: latestRow.category,
      title: latestRow.title,
      summary: latestRow.body.split('\n')[0] || latestRow.title,
      targetView: latestRow.target_view || '',
      createdAt: latestRow.created_at,
    } : null,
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
          if (node.campusDay && (clock.minutes < DAY_START || clock.minutes >= (node.kind === 'out' && node.scheduledEnd === '18:00' ? DAY_END + 30 : DAY_END))) continue;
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

            const card = buildPersonalCheckinCard(config, { ...displayTerms(db, today), node, dayNodes, date: today, key, variant: trig.variant });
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
      const allActiveRoster = db.prepare('SELECT * FROM users WHERE active = 1').all();
      const groupAdminUserIds = new Set(db.prepare('SELECT DISTINCT user_id FROM group_admins').all().map(r => r.user_id));
      const managers = activeUsers.filter(u =>
        u.app_reachable !== 'out_of_scope'
        && (u.role === 'org_admin' || u.member_type === 'teacher' || groupAdminUserIds.has(u.id) || config.adminOpenIds.includes(u.open_id)),
      );

      for (const mgr of managers) {
        const isOrg = mgr.role === 'org_admin' || mgr.member_type === 'teacher' || config.adminOpenIds.includes(mgr.open_id);
        const pref = getReminderPreferences(db, mgr.id, isOrg ? 'org_admin' : 'group_admin');
        if (!pref.adminDigestEnabled) continue;
        for (const hhmm of pref.adminDigestTimes || []) {
          const dueAt = shanghaiTimestampMs(today, hhmm);
          if (currentMs < dueAt || currentMs >= dueAt + WINDOW) continue;

          const key = createHash('sha256').update(`digest:${mgr.id}:${today}:${hhmm}`).digest('hex').slice(0, 40);
          const prev = db.prepare('SELECT status, attempts, attempted_at FROM reminder_deliveries WHERE key = ?').get(key);
          if (prev && (prev.status === 'sent' || prev.attempts >= 2 || currentMs - prev.attempted_at < MINUTE)) continue;

          const managedGroups = db.prepare('SELECT group_id FROM group_admins WHERE user_id = ?').all(mgr.id).map(r => r.group_id);
          if (!isOrg && managedGroups.length === 0) continue;
          const scopedUsers = isOrg
            ? allActiveRoster
            : allActiveRoster.filter(u => u.group_id && managedGroups.includes(u.group_id));

          const report = buildAttendanceReport(db, scopedUsers, { from: today, to: today }, nowDate);
          if (report.nodes.length === 0) continue; // 节假日或全员无排班不推送空汇总
          const issues = report.anomalies.filter(n => ['missing', 'late', 'early'].includes(n.status));
          if (pref.adminDigestOnlyAnomalies && issues.length === 0) continue;

          const lines = issues.length > 0
            ? issues.slice(0, 12).map(n =>
              `· ${n.userName}｜${n.locationShortName}${n.workstationLabel ? `(${n.workstationLabel})` : ''}｜${n.scheduledTime} ${n.kind === 'in' ? '签到' : '签退'}「${statusLabel(n.status, n.kind)}」`,
            )
            : ['当前暂无缺卡、晚到或提前签退异常。'];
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

      await runAutoSpotChecks(db, { config, sendCard, updateCard, now: nowDate });
      db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(currentMs);
      db.prepare('DELETE FROM oauth_nonces WHERE expires_at <= ?').run(currentMs);
    } finally {
      running = false;
    }
  };

  const canPushBot = user => Boolean(
    config.remindersEnabled && config.mode === 'feishu' && user?.open_id && user.app_reachable !== 'out_of_scope',
  );

  const notifyCorrectionSubmitted = async (reqRow, applicant) => {
    const reviewers = db.prepare(`
      SELECT DISTINCT u.* FROM users u
      LEFT JOIN group_admins ga ON ga.user_id = u.id
      WHERE u.active = 1 AND u.id != ?
        AND (u.role = 'org_admin' OR (ga.group_id = ? AND ? != ''))
    `).all(applicant.id, applicant.group_id || '', applicant.group_id || '');

    const details = `申请人：${applicant.name}\n${reqRow.workstation_label ? displayTerms(db, reqRow.date).site + '工位' : '考勤范围'}：${reqRow.location_name}${reqRow.workstation_label ? `（${reqRow.workstation_label}）` : ''}\n节点：${reqRow.date} ${reqRow.requested_time} ${reqRow.kind === 'in' ? '签到' : '签退'}（原状态：${statusLabel(reqRow.original_status, reqRow.kind)}）\n申诉说明：${reqRow.reason_detail}`;
    const createdAt = new Date(now()).toISOString();
    for (const r of reviewers) {
      const key = createHash('sha256').update(`corr:${reqRow.id}:${r.id}`).digest('hex').slice(0, 40);
      recordNotification(db, {
        userId: r.id,
        category: 'correction',
        title: '新的补签 / 异常申诉',
        body: details,
        actionLabel: '前往审核处理',
        targetView: 'corrections',
        tone: 'blue',
        actorName: applicant.name,
        dedupKey: key,
        createdAt,
      });
      if (!canPushBot(r)) continue;
      const card = buildInfoCard(
        config,
        '新的补签 / 异常申诉',
        `${applicant.name} · ${reqRow.date}`,
        details,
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
    const matches = rows.filter(r => {
      try {
        const meta = JSON.parse(r.meta_json);
        return meta.date === date && meta.segmentIndex === segmentIndex && meta.kind === kind;
      } catch { return false; }
    });
    if (matches.length === 0) return;
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    if (!user) return;
    const nowDate = new Date(now());
    const ctx = loadScheduleContext(db, [user.id], date, date);
    const daySchedule = resolveUserDaySchedule(user, date, ctx);
    const { recordsMap, correctionsMap } = loadRecordsAndCorrections(db, [user.id], date, date);
    const dayNodes = evaluateUserDayNodes(user, daySchedule, recordsMap, correctionsMap, nowDate);
    const node = dayNodes.find(n => n.segmentIndex === segmentIndex && n.kind === kind);
    if (!node) return;
    for (const match of matches) {
      const card = buildPersonalCheckinCard(config, { ...displayTerms(db, date), node, dayNodes, date, key: match.key });
      try {
        await updateCard({ messageId: match.message_id, card });
        const version = createHash('sha256').update(JSON.stringify(card)).digest('hex');
        db.prepare('UPDATE reminder_deliveries SET card_version = ?, updated_at = ? WHERE key = ?')
          .run(version, new Date(now()).toISOString(), match.key);
      } catch { /* non-fatal: punch already persisted */ }
    }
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
    const card = buildPersonalCheckinCard(config, { ...displayTerms(db, today), node: dayNodes[0] || null, dayNodes, date: today, test: true });
    const key = createHash('sha256').update(`test:${user.open_id}:${currentMs}`).digest('hex').slice(0, 40);
    return deliver({ key, userId: user.id, openId: user.open_id, type: 'test', card });
  };

  const notifyCourseChangeSubmitted = async (req, applicant) => {
    let reviewers = [];
    if (req.kind === 'regular') {
      reviewers = db.prepare(`
        SELECT DISTINCT u.* FROM users u
        WHERE u.active = 1 AND u.id != ?
          AND (u.role = 'org_admin' OR u.member_type = 'teacher')
      `).all(applicant.id);
    } else {
      reviewers = db.prepare(`
        SELECT DISTINCT u.* FROM users u
        JOIN group_admins ga ON ga.user_id = u.id
        WHERE u.active = 1 AND ga.group_id = ? AND ? != '' AND u.id != ?
      `).all(applicant.group_id || '', applicant.group_id || '', applicant.id);
      if (reviewers.length === 0) {
        reviewers = db.prepare(`
          SELECT DISTINCT u.* FROM users u
          WHERE u.active = 1 AND (u.role = 'org_admin' OR u.member_type = 'teacher') AND u.id != ?
        `).all(applicant.id);
      }
    }

    const kindLabel = req.kind === 'regular' ? '常规课表' : '考试周课表';
    const approverHint = req.kind === 'regular' ? '需教师（管理员）审批' : '需组长审批';
    const bodyText = `申请人：${applicant.name}（${approverHint}）\n申请类型：${kindLabel}修改\n修改原因：${req.reason}\n请前往「我的课表 → 变更审批」核对变更明细并处理。`;
    const tone = req.kind === 'regular' ? 'purple' : 'blue';
    const createdAt = new Date(now()).toISOString();
    for (const r of reviewers) {
      const key = createHash('sha256').update(`course_req:${req.id}:${r.id}`).digest('hex').slice(0, 40);
      recordNotification(db, {
        userId: r.id,
        category: 'course_change',
        title: `新的${kindLabel}修改申请`,
        body: bodyText,
        actionLabel: '前往审批课表变更',
        targetView: 'courses',
        tone,
        actorName: applicant.name,
        dedupKey: key,
        createdAt,
      });
      if (!canPushBot(r)) continue;
      const card = buildInfoCard(
        config,
        `新的${kindLabel}修改申请`,
        `${applicant.name} · ${approverHint}`,
        bodyText,
        '前往审批课表变更',
        `${config.baseUrl}/#courses`,
        tone,
      );
      await deliver({ key, userId: r.id, openId: r.open_id, type: 'course_change', card, meta: { requestId: req.id } }).catch(() => {});
    }
  };

  const notifyCourseChangeReviewed = async (req, applicant, reviewer) => {
    if (!applicant?.id) return;
    const kindLabel = req.kind === 'regular' ? '常规课表' : '考试周课表';
    const approved = req.status === 'approved';
    const key = createHash('sha256').update(`course_rev:${req.id}:${req.status}`).digest('hex').slice(0, 40);
    const title = `${kindLabel}修改${approved ? '已通过' : '已驳回'}`;
    const bodyText = approved
      ? `你提交的${kindLabel}修改申请已同意，新课表已立即生效并重新锁定。${req.reviewNote ? `\n审核意见：${req.reviewNote}` : ''}\n审批人：${reviewer?.name || '管理员'}`
      : `你提交的${kindLabel}修改申请未通过。${req.reviewNote ? `\n驳回原因：${req.reviewNote}` : ''}\n审批人：${reviewer?.name || '管理员'}`;
    const tone = approved ? 'green' : 'orange';
    recordNotification(db, {
      userId: applicant.id,
      category: 'course_change',
      title,
      body: bodyText,
      actionLabel: '查看最新课表',
      targetView: 'courses',
      tone,
      actorName: reviewer?.name || '管理员',
      dedupKey: key,
      createdAt: new Date(now()).toISOString(),
    });
    if (!canPushBot(applicant)) return;
    const card = buildInfoCard(
      config,
      title,
      `审批人：${reviewer?.name || '管理员'}`,
      bodyText,
      '查看最新课表',
      `${config.baseUrl}/#courses`,
      tone,
    );
    await deliver({ key, userId: applicant.id, openId: applicant.open_id, type: 'course_change', card, meta: { requestId: req.id } }).catch(() => {});
  };

  const formatNameList = names => {
    const uniq = [...new Set((names || []).filter(Boolean))];
    if (uniq.length <= 12) return uniq.join('、');
    return `${uniq.slice(0, 12).join('、')} 等共 ${uniq.length} 人`;
  };

  const getActiveUser = userId => {
    if (!userId) return null;
    return db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(userId) || null;
  };

  const notifyPermissionChanged = async ({ targetUserId, scopeLabel = '考勤组', scopeName = '', detail, actor, buttonText = '立即体验', targetHash = '#dashboard' }) => {
    if (!targetUserId || targetUserId === actor?.userId) return;
    const target = getActiveUser(targetUserId);
    if (!target) return;
    const lines = [];
    if (scopeName) lines.push(`${scopeLabel}：${scopeName}`);
    lines.push(`权限变更：${detail}`);
    lines.push(`操作人：${actor?.name || '组织管理员'}`);
    const bodyText = lines.join('\n');
    const ts = now();
    const key = createHash('sha256').update(`perm:${target.id}:${scopeName}:${detail}:${ts}`).digest('hex').slice(0, 40);
    recordNotification(db, {
      userId: target.id,
      category: 'permission',
      title: '权限变更',
      body: bodyText,
      actionLabel: buttonText || '',
      targetView: buttonText ? targetHash.replace(/^#/, '') : '',
      tone: 'blue',
      actorName: actor?.name || '组织管理员',
      dedupKey: key,
      createdAt: new Date(ts).toISOString(),
    });
    if (!canPushBot(target)) return;
    const card = buildInfoCard(
      config,
      '权限变更',
      '',
      bodyText,
      buttonText || '',
      buttonText ? `${config.baseUrl}/${targetHash}` : '',
      'blue',
    );
    await deliver({ key, userId: target.id, openId: target.open_id, type: 'permission', card, meta: { scopeName, detail } }).catch(() => {});
  };

  const notifyManagedGroupChanged = async ({ groupId, groupName = '', addedNames = [], removedNames = [], changeSummary = '', actor }) => {
    if (!groupId) return;
    const grp = groupName ? { id: groupId, name: groupName } : db.prepare('SELECT id, name FROM attendance_groups WHERE id = ?').get(groupId);
    if (!grp) return;
    const lines = [`考勤组：${grp.name}`];
    if (addedNames.length > 0) lines.push(`增加成员：${formatNameList(addedNames)}`);
    if (removedNames.length > 0) lines.push(`移除成员：${formatNameList(removedNames)}`);
    if (changeSummary) lines.push(`变更内容：${changeSummary}`);
    if (lines.length <= 1) return;
    lines.push(`操作人：${actor?.name || '组织管理员'}`);
    const bodyText = lines.join('\n');

    const leaders = db.prepare(`
      SELECT DISTINCT u.* FROM users u
      JOIN group_admins ga ON ga.user_id = u.id
      WHERE ga.group_id = ? AND u.active = 1
    `).all(groupId).filter(u => u.id !== actor?.userId);

    const ts = now();
    const createdAt = new Date(ts).toISOString();
    for (const leader of leaders) {
      const key = createHash('sha256').update(`grp_chg:${groupId}:${leader.id}:${lines.join('|')}:${ts}`).digest('hex').slice(0, 40);
      recordNotification(db, {
        userId: leader.id,
        category: 'group_change',
        title: '你管理的考勤组发生了变更',
        body: bodyText,
        actionLabel: '查看实时看板',
        targetView: 'dashboard',
        tone: 'blue',
        actorName: actor?.name || '组织管理员',
        dedupKey: key,
        createdAt,
      });
      if (!canPushBot(leader)) continue;
      const card = buildInfoCard(
        config,
        '你管理的考勤组发生了变更',
        '',
        bodyText,
        '查看实时看板',
        `${config.baseUrl}/#dashboard`,
        'blue',
      );
      await deliver({ key, userId: leader.id, openId: leader.open_id, type: 'group_change', card, meta: { groupId } }).catch(() => {});
    }
  };

  const notifyUserMembershipChanged = async ({ targetUserId, detail, actor, buttonText = '立即体验', targetHash = '#checkin' }) => {
    if (!targetUserId || targetUserId === actor?.userId) return;
    const target = getActiveUser(targetUserId);
    if (!target) return;
    const ts = now();
    const bodyText = `${detail}\n操作人：${actor?.name || '管理员'}`;
    const key = createHash('sha256').update(`member_chg:${target.id}:${detail}:${ts}`).digest('hex').slice(0, 40);
    recordNotification(db, {
      userId: target.id,
      category: 'member_change',
      title: '你的考勤分组/规则已更新',
      body: bodyText,
      actionLabel: buttonText || '',
      targetView: targetHash.replace(/^#/, ''),
      tone: 'blue',
      actorName: actor?.name || '管理员',
      dedupKey: key,
      createdAt: new Date(ts).toISOString(),
    });
    if (!canPushBot(target)) return;
    const card = buildInfoCard(
      config,
      '你的考勤分组/规则已更新',
      '',
      bodyText,
      buttonText,
      `${config.baseUrl}/${targetHash}`,
      'blue',
    );
    await deliver({ key, userId: target.id, openId: target.open_id, type: 'member_change', card }).catch(() => {});
  };

  const notifyCorrectionReviewed = async (corrRow, applicant, reviewer) => {
    const target = getActiveUser(applicant?.id || corrRow?.user_id);
    if (!target) return;
    const approved = corrRow.status === 'approved';
    const nodeLabel = `${corrRow.date} ${corrRow.requested_time || ''} ${corrRow.kind === 'in' ? '签到' : '签退'}`.trim();
    const lines = [
      `补签节点：${nodeLabel}`,
      `审核结果：${approved ? '已通过（节点已修正，工时按签到签退配对计算）' : '已驳回'}`,
      `审核人：${reviewer?.name || '管理员'}`,
    ];
    if (corrRow.review_note) lines.push(`审核意见：${corrRow.review_note}`);
    const bodyText = lines.join('\n');
    const title = `补签申诉${approved ? '已通过' : '已驳回'}`;
    const tone = approved ? 'green' : 'orange';
    const key = createHash('sha256').update(`corr_rev:${corrRow.id}:${corrRow.status}`).digest('hex').slice(0, 40);
    recordNotification(db, {
      userId: target.id,
      category: 'correction',
      title,
      body: bodyText,
      actionLabel: '查看签到记录',
      targetView: `reports/day/${corrRow.date}`,
      tone,
      actorName: reviewer?.name || '管理员',
      dedupKey: key,
      createdAt: new Date(now()).toISOString(),
    });
    // A record change is a transaction receipt, independent of scheduled nudges.
    if (config.mode !== 'feishu') return { status: 'demo' };
    if (!target.open_id || target.feishu_status !== 'active') return { status: 'unavailable' };
    const card = buildInfoCard(
      config,
      title,
      corrRow.date,
      bodyText,
      '查看签到记录',
      `${config.baseUrl}/#reports/day/${corrRow.date}`,
      tone,
    );
    return deliver({ key, userId: target.id, openId: target.open_id, type: 'correction', card, meta: { correctionId: corrRow.id } });
  };

  const notifyManualCorrection = async ({ targetUserId, date, kind, targetStatus, note, actor, segmentIndex, previousStatus, previousTime, punchedAt }) => {
    if (!targetUserId) return;
    const target = getActiveUser(targetUserId);
    if (!target) return;
    const lines = [
      `调整节点：${date} ${kind === 'in' ? '签到' : '签退'}`,
      ...(punchedAt ? [
        `第 ${Number(segmentIndex) + 1} 段 · ${previousTime ? clockParts(new Date(previousTime)).time : '无记录'} → ${clockParts(new Date(punchedAt)).time}`,
      ] : []),
      `修正状态：${previousStatus ? statusLabel(previousStatus, kind) + ' → ' : ''}${statusLabel(targetStatus, kind)}`,
      `修正说明：${note}`,
      `操作人：${actor?.name || '管理员'}`,
    ];
    const bodyText = lines.join('\n');
    const ts = now();
    const key = createHash('sha256').update(`manual_corr:${target.id}:${date}:${segmentIndex}:${kind}:${ts}:${randomUUID()}`).digest('hex').slice(0, 40);
    recordNotification(db, {
      userId: target.id,
      category: 'correction',
      title: '签到记录已被管理员修正',
      body: bodyText,
      actionLabel: '查看签到记录',
      targetView: `reports/day/${date}`,
      tone: 'blue',
      actorName: actor?.name || '管理员',
      dedupKey: key,
      createdAt: new Date(ts).toISOString(),
    });
    // A record change is a transaction receipt, independent of scheduled nudges.
    if (config.mode !== 'feishu') return { status: 'demo' };
    if (!target.open_id || target.feishu_status !== 'active') return { status: 'unavailable' };
    const card = buildInfoCard(
      config,
      '签到记录已被管理员修正',
      date,
      bodyText,
      '查看签到记录',
      `${config.baseUrl}/#reports/day/${date}`,
      'blue',
    );
    return deliver({ key, userId: target.id, openId: target.open_id, type: 'correction', card });
  };

  const notifyScheduleOverride = async ({ userIds, dates, isRestDay, segments = [], note = '', actor }) => {
    const sortedDates = [...new Set(dates || [])].sort();
    if (sortedDates.length === 0) return;
    const dateLabel = sortedDates.length === 1
      ? sortedDates[0]
      : `${sortedDates[0]} 等共 ${sortedDates.length} 天`;
    const changeDesc = isRestDay
      ? '调整为休息日（无需签到）'
      : `单日调班：${segments.map(s => `${s.start}–${s.end}`).join('、')}`;
    const ts = now();
    const createdAt = new Date(ts).toISOString();
    for (const uid of [...new Set(userIds || [])]) {
      if (!uid || uid === actor?.userId) continue;
      const target = getActiveUser(uid);
      if (!target) continue;
      const lines = [
        `生效日期：${dateLabel}`,
        `排班变更：${changeDesc}`,
      ];
      if (!isRestDay && segments?.[0]?.locationMode === 'campus') {
        lines.push('校内日班仅白天打卡和随机抽查。请在排班中查看当天的允许区域或主工位。');
      }
      if (note) lines.push(`调班备注：${note}`);
      lines.push(`操作人：${actor?.name || '管理员'}`);
      const bodyText = lines.join('\n');
      const key = createHash('sha256').update(`override:${uid}:${dateLabel}:${ts}`).digest('hex').slice(0, 40);
      recordNotification(db, {
        userId: target.id,
        category: 'schedule_change',
        title: '你的排班发生了变更',
        body: bodyText,
        actionLabel: '查看我的排班',
        targetView: 'schedules',
        tone: 'blue',
        actorName: actor?.name || '管理员',
        dedupKey: key,
        createdAt,
      });
      if (!canPushBot(target)) continue;
      const card = buildInfoCard(
        config,
        '你的排班发生了变更',
        dateLabel,
        bodyText,
        '查看我的排班',
        `${config.baseUrl}/#schedules`,
        'blue',
      );
      await deliver({ key, userId: target.id, openId: target.open_id, type: 'schedule_change', card }).catch(() => {});
    }
  };

  const notifyWorkstationsChanged = async ({ targetUserId, workstations = [], actor }) => {
    if (!targetUserId || targetUserId === actor?.userId) return;
    const target = getActiveUser(targetUserId);
    if (!target) return;
    const wsDesc = workstations.length > 0
      ? workstations.map(w => `${w.locationShortName || w.locationName} · ${w.displayCode || w.code}${w.isPrimary ? '（主工位）' : ''}`).join('\n')
      : '当前已解除工位绑定';
    const lines = [
      `最新工位：\n${wsDesc}`,
      `操作人：${actor?.name || '管理员'}`,
    ];
    const ts = now();
    const today = clockParts(new Date(ts)).date;
    const tomorrow = addDays(today, 1);
    const ctx = loadScheduleContext(db, [target.id], today, tomorrow);
    if (hasCampusRule(target, today, ctx) || hasCampusRule(target, tomorrow, ctx)) {
      lines.push(`今天的校内日班按原安排完成。${tomorrow} 起，校内日班${workstations.length ? '按主工位所在地点考勤' : '可在允许的校内区域任选一处打卡'}。`);
    }
    const bodyText = lines.join('\n');
    const key = createHash('sha256').update(`ws_chg:${target.id}:${wsDesc}:${ts}`).digest('hex').slice(0, 40);
    recordNotification(db, {
      userId: target.id,
      category: 'workstation_change',
      title: '你的工位绑定发生了变更',
      body: bodyText,
      actionLabel: '进入今日签到',
      targetView: 'checkin',
      tone: 'blue',
      actorName: actor?.name || '管理员',
      dedupKey: key,
      createdAt: new Date(ts).toISOString(),
    });
    if (!canPushBot(target)) return;
    const card = buildInfoCard(
      config,
      '你的工位绑定发生了变更',
      '',
      bodyText,
      '进入今日签到',
      `${config.baseUrl}/#checkin`,
      'blue',
    );
    await deliver({ key, userId: target.id, openId: target.open_id, type: 'workstation_change', card }).catch(() => {});
  };

  const notifyWithdrawalRequested = async (withdrawal, applicant) => {
    const reviewers = db.prepare(`
      SELECT DISTINCT u.* FROM users u
      LEFT JOIN group_admins ga ON ga.user_id = u.id
      WHERE u.active = 1 AND u.id != ?
        AND (u.role = 'org_admin' OR (ga.group_id = ? AND ? != ''))
    `).all(applicant.id, applicant.group_id || '', applicant.group_id || '');
    const { reward } = displayTerms(db, withdrawal.month);
    const bodyText = `申请人：${applicant.name}\n结算月份：${withdrawal.month}\n申请领取：${withdrawal.totalStones} ${reward}（工时 ${withdrawal.workStones} + 彩蛋 ${withdrawal.bonusStones}）`;
    const createdAt = new Date(now()).toISOString();
    for (const r of reviewers) {
      const key = createHash('sha256').update(`wd_req:${withdrawal.id}:${r.id}`).digest('hex').slice(0, 40);
      recordNotification(db, {
        userId: r.id,
        category: 'withdrawal',
        title: reward === '灵石' ? '新的灵石提现申请' : `新的${reward}领取申请`,
        body: bodyText,
        actionLabel: '前往核对发放',
        targetView: 'reports',
        tone: 'purple',
        actorName: applicant.name,
        dedupKey: key,
        createdAt,
      });
      if (!canPushBot(r)) continue;
      const card = buildInfoCard(
        config,
        reward === '灵石' ? '新的灵石提现申请' : `新的${reward}领取申请`,
        `${applicant.name} · ${withdrawal.month}`,
        bodyText,
        '前往核对发放',
        `${config.baseUrl}/#reports`,
        'purple',
      );
      await deliver({ key, userId: r.id, openId: r.open_id, type: 'withdrawal', card, meta: { withdrawalId: withdrawal.id } }).catch(() => {});
    }
  };

  const notifyWithdrawalPaid = async (withdrawal, applicant, actor) => {
    const { reward } = displayTerms(db, withdrawal.month);
    const target = getActiveUser(applicant?.id);
    if (!target) return;
    const lines = [
      `结算月份：${withdrawal.month}`,
      `已发放：${withdrawal.totalStones} ${reward}`,
      `经办人：${actor?.name || '管理员'}`,
    ];
    if (withdrawal.note) lines.push(`发放备注：${withdrawal.note}`);
    const bodyText = lines.join('\n');
    const key = createHash('sha256').update(`wd_paid:${withdrawal.id || `${target.id}:${withdrawal.month}`}`).digest('hex').slice(0, 40);
    recordNotification(db, {
      userId: target.id,
      category: 'withdrawal',
      title: reward === '灵石' ? '灵石提现已发放' : `${reward}已发放`,
      body: bodyText,
      actionLabel: '查看月历明细',
      targetView: 'reports',
      tone: 'green',
      actorName: actor?.name || '管理员',
      dedupKey: key,
      createdAt: new Date(now()).toISOString(),
    });
    if (!canPushBot(target)) return;
    const card = buildInfoCard(
      config,
      reward === '灵石' ? '灵石提现已发放' : `${reward}已发放`,
      withdrawal.month,
      bodyText,
      '查看月历明细',
      `${config.baseUrl}/#reports`,
      'green',
    );
    await deliver({ key, userId: target.id, openId: target.open_id, type: 'withdrawal', card }).catch(() => {});
  };

  const notifySpotCheckReviewed = async (sc, actor) => {
    const target = getActiveUser(sc?.userId);
    if (!target) return;
    const isVoided = sc.status === 'voided';
    const statusText = isVoided
      ? `确认不在位（本时段工时与${displayTerms(db, sc.date).reward}已作废）`
      : sc.status === 'excused'
        ? '标记合理（免扣本时段工时）'
        : '人工复核通过';
    const lines = [
      `抽查日期：${sc.date} · 第 ${sc.segmentIndex + 1} 段`,
      `复核结果：${statusText}`,
      `复核人：${actor?.name || '管理员'}`,
    ];
    if (sc.note) lines.push(`复核说明：${sc.note}`);
    const bodyText = lines.join('\n');
    const ts = now();
    const key = createHash('sha256').update(`sc_rev:${sc.id}:${sc.status}:${ts}`).digest('hex').slice(0, 40);
    const tone = isVoided ? 'orange' : 'green';
    recordNotification(db, {
      userId: target.id,
      category: 'spot_check',
      title: '在位抽查复核结果通知',
      body: bodyText,
      actionLabel: '查看抽查记录',
      targetView: 'corrections/spots',
      tone,
      actorName: actor?.name || '管理员',
      dedupKey: key,
      createdAt: new Date(ts).toISOString(),
    });
    if (!canPushBot(target)) return;
    const card = buildInfoCard(
      config,
      '在位抽查复核结果通知',
      sc.date,
      bodyText,
      '查看抽查记录',
      `${config.baseUrl}/#corrections/spots`,
      tone,
    );
    await deliver({ key, userId: target.id, openId: target.open_id, type: 'spot_check_review', card }).catch(() => {});
  };

  return {
    run,
    notifyCorrectionSubmitted,
    notifyCorrectionReviewed,
    notifyManualCorrection,
    notifyCourseChangeSubmitted,
    notifyCourseChangeReviewed,
    notifyPermissionChanged,
    notifyManagedGroupChanged,
    notifyUserMembershipChanged,
    notifyScheduleOverride,
    notifyWorkstationsChanged,
    notifyWithdrawalRequested,
    notifyWithdrawalPaid,
    notifySpotCheckReviewed,
    syncCompletedCard,
    sendTest,
  };
}
