import * as lark from '@larksuiteoapi/node-sdk';
import { createHash } from 'node:crypto';
import { getMeta, setMeta } from '../db/index.mjs';
import { AppError, assert } from './errors.mjs';
import { evaluateLocation } from './geo.mjs';
import { sendCardMessage } from './feishu-api.mjs';
import { buildInfoCard } from './reminders.mjs';

const CODE_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;
export const WORKFLOW_LABELS = { leave: '请假', overtime: '加班' };
export const APPROVAL_STATUSES = {
  PENDING: '审批中',
  APPROVED: '已通过',
  REJECTED: '已拒绝',
  CANCELED: '已撤回',
  DELETED: '已停用',
  REVERTED: '已撤销',
};

const sha40 = v => createHash('sha256').update(JSON.stringify(v ?? null)).digest('hex').slice(0, 40);

// Structured, secret-free operational logger (fixes black-box logging from v0.x)
const safeLogger = {
  error: (...args) => {
    const code = args.map(a => a?.response?.data?.code || a?.code).find(Number.isInteger);
    console.error(`[feishu-sdk] error${code ? ` code=${code}` : ''}`);
  },
  warn: () => {},
  info: () => {},
  debug: () => {},
  trace: () => {},
};

export function approvalLink(id, { form = false, desktop = false } = {}) {
  assert(CODE_PATTERN.test(id || ''), '审批编号不正确');
  const path = form
    ? `${desktop ? 'pc/pages/create-form' : 'pages/approval-form'}/index?id=${id}`
    : `${desktop ? 'pc/pages/in-process' : 'pages/detail'}/index?instanceId=${id}`;
  return `https://applink.feishu.cn/client/mini_program/open?${new URLSearchParams({
    appId: 'cli_9cb844403dbb9108',
    ...(desktop ? { mode: 'appCenter' } : {}),
    path,
  })}`;
}

export function workflowLedgerUrl(config) {
  const { appToken, tableId } = config.workflows;
  return appToken && tableId
    ? `https://feishu.cn/base/${encodeURIComponent(appToken)}?table=${encodeURIComponent(tableId)}`
    : null;
}

export function parseApprovalRanges(formJson) {
  let fields;
  try { fields = JSON.parse(formJson); } catch { throw new AppError('审批时间格式不正确，请检查原审批单'); }
  assert(Array.isArray(fields), '审批表单格式不正确');

  const ranges = [];
  const validIso = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(v) && Number.isFinite(Date.parse(v));
  const pushRange = (start, end) => {
    assert(validIso(start) && validIso(end) && Date.parse(end) > Date.parse(start), '审批起止时间不完整，请检查原审批单');
    ranges.push({ start: new Date(start).toISOString(), end: new Date(end).toISOString() });
  };

  const walk = (items, depth = 0) => {
    assert(Array.isArray(items) && depth <= 6 && items.length <= 200, '审批表单结构不支持');
    const dates = items.filter(f => f?.type === 'date');
    const starts = dates.filter(f => ['widgetLeaveGroupStartTime', 'widgetWorkGroupStartTime'].includes(f.id) || /开始时间/.test(f.name || ''));
    const ends = dates.filter(f => ['widgetLeaveGroupEndTime', 'widgetWorkGroupEndTime'].includes(f.id) || /结束时间/.test(f.name || ''));
    if (starts.length || ends.length) {
      assert(starts.length === 1 && ends.length === 1, '审批中有多组未配对时间');
      pushRange(starts[0].value, ends[0].value);
    }
    for (const f of items) {
      if (Array.isArray(f)) { walk(f, depth + 1); continue; }
      if (f?.type === 'dateInterval') pushRange(f.value?.start, f.value?.end);
      else if (['leaveGroup', 'leaveGroupV2', 'workGroup', 'fieldList'].includes(f?.type)) {
        if (Array.isArray(f.value)) walk(f.value, depth + 1);
        else if (f.value && typeof f.value === 'object') pushRange(f.value.start, f.value.end);
      }
    }
  };
  walk(fields);
  assert(ranges.length > 0 && ranges.length <= 30, '未识别到有效的审批时段');
  ranges.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  for (let i = 1; i < ranges.length; i++) {
    assert(Date.parse(ranges[i].start) >= Date.parse(ranges[i - 1].end), '审批时段存在重叠');
  }
  return ranges;
}

export async function unwrapFeishuSdk(promise, alreadyDoneCode) {
  let result;
  try {
    result = await promise;
  } catch (err) {
    if (Number.isInteger(alreadyDoneCode) && err?.response?.data?.code === alreadyDoneCode) return {};
    const code = err?.response?.data?.code;
    throw new AppError(`飞书接口请求失败${Number.isInteger(code) ? `（${code}）` : ''}`, 502);
  }
  if (Number.isInteger(alreadyDoneCode) && result?.code === alreadyDoneCode) return {};
  if (result?.code !== 0) {
    throw new AppError(`飞书接口操作失败${Number.isInteger(result?.code) ? `（${result.code}）` : ''}`, 502);
  }
  return result.data || {};
}

export function createFeishuSdkApi(config) {
  lark.defaultHttpInstance.defaults.timeout = 10_000;
  const client = new lark.Client({
    appId: config.appId,
    appSecret: config.appSecret,
    appType: lark.AppType.SelfBuild,
    domain: lark.Domain.Feishu,
    logger: safeLogger,
  });
  const tablePath = { app_token: config.workflows.appToken, table_id: config.workflows.tableId };
  let cachedPrimaryCalendarId = null;

  return {
    instance: id => unwrapFeishuSdk(client.approval.instance.get({
      path: { instance_id: id },
      params: { user_id_type: 'open_id', locale: 'zh-CN', nested_mutable_group: true },
    })),
    subscribe: code => unwrapFeishuSdk(client.approval.approval.subscribe({ path: { approval_code: code } }), 1390007),
    send: opts => sendCardMessage({ appId: config.appId, appSecret: config.appSecret, ...opts }),
    async contact(openId) {
      const data = await unwrapFeishuSdk(client.contact.user.get({
        path: { user_id: openId },
        params: { user_id_type: 'open_id', department_id_type: 'open_department_id' },
      }));
      return data.user || null;
    },
    async createCalendar({ summary, range, locationName, key }) {
      if (!cachedPrimaryCalendarId) {
        const primary = await unwrapFeishuSdk(client.calendar.calendar.primary({ params: { user_id_type: 'open_id' } }));
        cachedPrimaryCalendarId = primary.calendars?.[0]?.calendar?.calendar_id || null;
      }
      assert(Boolean(cachedPrimaryCalendarId), '应用主日历尚未就绪', 502);
      const data = await unwrapFeishuSdk(client.calendar.calendarEvent.create({
        path: { calendar_id: cachedPrimaryCalendarId },
        params: { user_id_type: 'open_id', idempotency_key: key },
        data: {
          summary,
          description: '来自签到小助手的已通过审批',
          start_time: { timestamp: String(Math.floor(Date.parse(range.start) / 1000)), timezone: 'Asia/Shanghai' },
          end_time: { timestamp: String(Math.floor(Date.parse(range.end) / 1000)), timezone: 'Asia/Shanghai' },
          visibility: 'private',
          attendee_ability: 'none',
          free_busy_status: 'busy',
          need_notification: false,
          vchat: { vc_type: 'no_meeting' },
          ...(locationName ? { location: { name: locationName } } : {}),
        },
      }));
      assert(Boolean(data.event?.event_id), '飞书未返回日程 ID', 502);
      return { calendarId: cachedPrimaryCalendarId, eventId: data.event.event_id };
    },
    inviteCalendar: ({ calendarId, eventId }, openId) => unwrapFeishuSdk(client.calendar.calendarEventAttendee.create({
      path: { calendar_id: calendarId, event_id: eventId },
      params: { user_id_type: 'open_id' },
      data: { attendees: [{ type: 'user', user_id: openId }], need_notification: true },
    })),
    deleteCalendar: ({ calendarId, eventId }) => unwrapFeishuSdk(client.calendar.calendarEvent.delete({
      path: { calendar_id: calendarId, event_id: eventId },
      params: { need_notification: 'true' },
    }), 193003),
    async archive({ fields, recordId, key }) {
      if (!recordId) {
        const found = await unwrapFeishuSdk(client.bitable.appTableRecord.search({
          path: tablePath,
          params: { page_size: 2 },
          data: {
            field_names: ['业务编号'],
            filter: { conjunction: 'and', conditions: [{ field_name: '业务编号', operator: 'is', value: [fields['业务编号']] }] },
          },
        }));
        if ((found.items?.length || 0) > 1) throw new AppError('台账存在重复业务编号', 409);
        recordId = found.items?.[0]?.record_id;
      }
      const digest = createHash('sha256').update(key).digest('hex');
      const clientToken = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
      const data = await unwrapFeishuSdk(recordId
        ? client.bitable.appTableRecord.update({ path: { ...tablePath, record_id: recordId }, data: { fields } })
        : client.bitable.appTableRecord.create({ path: tablePath, params: { client_token: clientToken }, data: { fields } }));
      assert(Boolean(data.record?.record_id), '多维表格未返回记录编号', 502);
      return data.record.record_id;
    },
  };
}

export function formatApprovalArchiveFields(row, user) {
  const ranges = JSON.parse(row.ranges_json || '[]');
  const verifications = JSON.parse(row.verifications_json || '[]');
  const calendars = JSON.parse(row.calendars_json || '[]');
  return {
    '业务编号': `approval:${row.id}`,
    '类型': WORKFLOW_LABELS[row.kind] || row.kind,
    '员工': user?.name || row.user_name || row.open_id,
    '部门': user?.department_path || '',
    '开始': ranges.map(v => v.start).join('\n'),
    '结束': ranges.map(v => v.end).join('\n'),
    '地点': verifications.map(v => v.locationName).join('、'),
    '状态': APPROVAL_STATUSES[row.status] || row.status,
    '日历': calendars.some(c => c.invited) ? '已同步' : row.calendar_wanted ? '同步中' : '未同步',
  };
}

export function createWorkflowService({ db, config, api, now = Date.now }) {
  let running = false;
  const settings = config.workflows;
  const kindForCode = code => Object.keys(WORKFLOW_LABELS).find(k => settings.definitions[k]?.code === code);

  const enqueueJob = (id, type, payload) => {
    const ts = new Date(now()).toISOString();
    db.prepare(`
      INSERT OR IGNORE INTO workflow_jobs(id, type, payload_json, status, attempts, next_at, error, created_at, updated_at)
      VALUES (?, ?, ?, 'pending', 0, 0, '', ?, ?)
    `).run(id, type, JSON.stringify(payload), ts, ts);
  };

  /**
   * Store or update an approval instance from Feishu native API.
   * CRITICAL FIX vs v0.x: NEVER silently drop approvals when the applicant isn't in local `users` yet!
   * We store it with user_id = NULL so admins immediately see it and auto-rebind after directory sync.
   */
  const syncInstance = async (instanceId, expectedCode) => {
    const data = await api.instance(instanceId);
    assert(data.instance_code === instanceId && data.approval_code === expectedCode, '审批实例与定义不匹配', 403);
    const kind = kindForCode(data.approval_code);
    if (!kind) return null;

    const openId = data.open_id || '';
    const localUser = /^ou_[a-zA-Z0-9]+$/.test(openId)
      ? db.prepare('SELECT * FROM users WHERE open_id = ?').get(openId)
      : null;

    let ranges = [];
    let parseError = '';
    try { ranges = parseApprovalRanges(data.form); } catch (e) { parseError = e.message; }
    const status = data.reverted ? 'REVERTED' : data.status;
    assert(Object.hasOwn(APPROVAL_STATUSES, status), '审批状态不支持');

    const prev = db.prepare('SELECT * FROM approval_requests WHERE id = ?').get(instanceId);
    const prevRangesHash = prev ? sha40(JSON.parse(prev.ranges_json || '[]')) : '';
    const nextRangesHash = sha40(ranges);
    let verifications = prev ? JSON.parse(prev.verifications_json || '[]') : [];
    let calendarWanted = prev ? prev.calendar_wanted : 0;
    if (prevRangesHash !== nextRangesHash || status !== 'APPROVED') {
      verifications = [];
    }
    if (status !== 'APPROVED') calendarWanted = 0;

    const updatedAt = new Date(now()).toISOString();
    const userName = localUser?.name || data.user_name || prev?.user_name || '';

    db.prepare(`
      INSERT INTO approval_requests(
        id, kind, open_id, user_id, user_name, status, ranges_json, parse_error,
        verifications_json, calendar_wanted, calendars_json, calendar_checked_hash,
        notified_hash, sync_error, retry_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', '', '', '', 0, ?)
      ON CONFLICT(id) DO UPDATE SET
        user_id = excluded.user_id,
        user_name = excluded.user_name,
        status = excluded.status,
        ranges_json = excluded.ranges_json,
        parse_error = excluded.parse_error,
        verifications_json = excluded.verifications_json,
        calendar_wanted = excluded.calendar_wanted,
        updated_at = excluded.updated_at
    `).run(
      instanceId, kind, openId, localUser?.id || null, userName, status,
      JSON.stringify(ranges), parseError, JSON.stringify(verifications), calendarWanted, updatedAt,
    );

    const versionHash = sha40([status, ranges, parseError]);
    if (localUser && localUser.active && localUser.app_reachable !== 'out_of_scope' && (!prev || prev.notified_hash !== versionHash)) {
      enqueueJob(`notice:${instanceId}:${versionHash}`, 'notice', { instanceId, versionHash });
    }
    return db.prepare('SELECT * FROM approval_requests WHERE id = ?').get(instanceId);
  };

  const acceptApprovalEvent = data => {
    if (!settings.enabled || !kindForCode(data.approval_code) || !CODE_PATTERN.test(data.instance_code || '')) return;
    if (config.tenantKey && data.tenant_key !== config.tenantKey) return;
    if (data.app_id && data.app_id !== config.appId) return;
    setMeta(db, 'workflow_last_event_at', new Date(now()).toISOString());
    if (['DELETED', 'REVERTED'].includes(data.status)) {
      db.prepare("UPDATE approval_requests SET status = ?, calendar_wanted = 0, verifications_json = '[]', updated_at = ? WHERE id = ?")
        .run(data.status, new Date(now()).toISOString(), data.instance_code);
    }
    const jobId = `event:${sha40([data.event_id || data.uuid, data.instance_code, data.operate_time, data.status])}`;
    enqueueJob(jobId, 'approval', { instanceId: data.instance_code, code: data.approval_code });
  };

  const acceptContactEvent = (changeType, data) => {
    if (!settings.enabled) return;
    if (config.tenantKey && data.tenant_key !== config.tenantKey) return;
    const openId = data.object?.open_id;
    if (!/^ou_[a-zA-Z0-9]+$/.test(openId || '')) return;
    setMeta(db, 'workflow_last_event_at', new Date(now()).toISOString());
    if (changeType === 'deleted') {
      db.prepare("UPDATE users SET feishu_status = 'resigned', active = 0, updated_at = ? WHERE open_id = ?")
        .run(new Date(now()).toISOString(), openId);
    }
    enqueueJob(`contact:${sha40([changeType, data.event_id, openId])}`, 'contact', { change: changeType, openId });
  };

  const requestCalendarSync = async (instanceId, openId, input = {}) => {
    assert(settings.enabled, '审批与日历联动尚未启用', 503);
    const prev = db.prepare('SELECT * FROM approval_requests WHERE id = ?').get(instanceId);
    const localUser = db.prepare("SELECT * FROM users WHERE open_id = ? AND active = 1 AND feishu_status = 'active'").get(openId);
    assert(Boolean(prev && localUser && prev.open_id === openId), '只能操作本人的审批申请', 403);

    const fresh = await syncInstance(instanceId, settings.definitions[prev.kind].code);
    assert(Boolean(fresh && fresh.status === 'APPROVED'), '审批通过后才可以加入日历', 409);
    assert(!fresh.parse_error, fresh.parse_error);

    const ranges = JSON.parse(fresh.ranges_json || '[]');
    const verifications = JSON.parse(fresh.verifications_json || '[]');

    if (fresh.kind === 'overtime') {
      const idx = Number(input.rangeIndex);
      assert(Number.isInteger(idx) && ranges[idx], '请选择加班时段');
      const range = ranges[idx];
      const t = now();
      assert(t >= Date.parse(range.start) && t <= Date.parse(range.end), '请在获批的加班时段内到现场核验位置');
      const loc = db.prepare('SELECT * FROM locations WHERE id = ? AND archived = 0').get(input.locationId);
      const geo = evaluateLocation(loc, input, new Date(t));
      const nextVerifs = [
        ...verifications.filter(v => v.rangeIndex !== idx),
        { rangeIndex: idx, locationId: loc.id, locationName: loc.name, at: new Date(t).toISOString(), ...geo },
      ];
      db.prepare('UPDATE approval_requests SET verifications_json = ?, calendar_wanted = 1, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(nextVerifs), new Date(t).toISOString(), instanceId);
    } else {
      db.prepare('UPDATE approval_requests SET calendar_wanted = 1, updated_at = ? WHERE id = ?')
        .run(new Date(now()).toISOString(), instanceId);
    }
    return { queued: true };
  };

  const handleCardAction = data => {
    const instanceId = data.action?.value?.instanceId;
    const openId = data.operator?.open_id;
    if (data.action?.value?.action !== 'sync_calendar' || !CODE_PATTERN.test(instanceId || '')) {
      return { toast: { type: 'error', content: '无效的日历操作' } };
    }
    try {
      assert(settings.enabled, '审批联动尚未启用', 503);
      const r = db.prepare('SELECT * FROM approval_requests WHERE id = ?').get(instanceId);
      assert(Boolean(r && r.open_id === openId && r.kind === 'leave' && r.status === 'APPROVED'), '请打开请假与加班页确认最新状态');
      enqueueJob(`calendar-action:${instanceId}:${sha40(data.event_id || data.token)}`, 'calendar-action', { instanceId, openId });
      return { toast: { type: 'success', content: '正在核对审批并同步日历，稍后刷新可查看结果' } };
    } catch (e) {
      return { toast: { type: 'error', content: e instanceof AppError ? e.message : '操作未完成，请重试' } };
    }
  };

  const syncCalendarForRow = async row => {
    let current = row;
    if (!['DELETED', 'REVERTED'].includes(current.status)) {
      current = await syncInstance(current.id, settings.definitions[current.kind].code);
    }
    if (!current) return;
    let calendars = JSON.parse(current.calendars_json || '[]');
    const ranges = JSON.parse(current.ranges_json || '[]');
    const verifications = JSON.parse(current.verifications_json || '[]');

    if (current.status !== 'APPROVED' || current.parse_error) {
      for (const ev of calendars) await api.deleteCalendar(ev);
      if (calendars.length) {
        db.prepare("UPDATE approval_requests SET calendars_json = '[]', updated_at = ? WHERE id = ?")
          .run(new Date(now()).toISOString(), current.id);
      }
      return;
    }

    // Remove obsolete events
    const keep = [];
    for (const ev of calendars) {
      const range = ranges[ev.index];
      const obsolete = !range || ev.start !== range.start || ev.end !== range.end
        || (current.kind === 'overtime' && !verifications.some(v => v.rangeIndex === ev.index));
      if (obsolete) {
        await api.deleteCalendar(ev);
      } else {
        keep.push(ev);
      }
    }
    calendars = keep;
    db.prepare('UPDATE approval_requests SET calendars_json = ? WHERE id = ?').run(JSON.stringify(calendars), current.id);

    for (let idx = 0; idx < ranges.length; idx++) {
      const range = ranges[idx];
      const proof = verifications.find(v => v.rangeIndex === idx);
      if (current.kind === 'overtime' && !proof) continue;
      let ev = calendars.find(c => c.index === idx && c.start === range.start && c.end === range.end);
      if (!ev) {
        const created = await api.createCalendar({
          summary: WORKFLOW_LABELS[current.kind],
          range,
          locationName: proof?.locationName,
          key: sha40([current.id, idx, range]),
        });
        ev = { ...created, index: idx, ...range, invited: false };
        calendars.push(ev);
        db.prepare('UPDATE approval_requests SET calendars_json = ? WHERE id = ?').run(JSON.stringify(calendars), current.id);
      }
      if (!ev.invited) {
        await api.inviteCalendar(ev, current.open_id);
        ev.invited = true;
        db.prepare('UPDATE approval_requests SET calendars_json = ? WHERE id = ?').run(JSON.stringify(calendars), current.id);
      }
    }
  };

  const syncArchiveRecord = async (businessKey, fields) => {
    const contentHash = sha40(fields);
    const prev = db.prepare('SELECT * FROM bitable_archive WHERE business_key = ?').get(businessKey);
    if (prev?.content_hash === contentHash) return false;
    const recordId = await api.archive({ fields, recordId: prev?.record_id, key: sha40(businessKey) });
    db.prepare(`
      INSERT INTO bitable_archive(business_key, record_id, content_hash, synced_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(business_key) DO UPDATE SET record_id = excluded.record_id, content_hash = excluded.content_hash, synced_at = excluded.synced_at
    `).run(businessKey, recordId, contentHash, new Date(now()).toISOString());
    return true;
  };

  /**
   * Background queue runner — STRICTLY ZERO DISK WRITES when idle!
   */
  const run = async () => {
    if (running || !settings.enabled || !api) return;
    running = true;
    try {
      const subs = getMeta(db, 'workflow_subscriptions', []);
      for (const def of Object.values(settings.definitions)) {
        if (def.code && !subs.includes(def.code)) {
          await api.subscribe(def.code);
          subs.push(def.code);
          setMeta(db, 'workflow_subscriptions', subs);
        }
      }

      const currentMs = now();
      const pendingJobs = db.prepare(`
        SELECT * FROM workflow_jobs WHERE status != 'done' AND next_at <= ? ORDER BY created_at ASC LIMIT 20
      `).all(currentMs);

      for (const job of pendingJobs) {
        try {
          let payload;
          try {
            payload = JSON.parse(job.payload_json || '{}');
          } catch {
            db.prepare("UPDATE workflow_jobs SET status = 'done', error = '任务数据损坏（JSON解析失败）', updated_at = ? WHERE id = ?")
              .run(new Date(now()).toISOString(), job.id);
            continue;
          }
          if (job.type === 'approval') {
            await syncInstance(payload.instanceId, payload.code);
          } else if (job.type === 'notice') {
            const row = db.prepare('SELECT * FROM approval_requests WHERE id = ?').get(payload.instanceId);
            if (row && row.notified_hash !== payload.versionHash) {
              const approved = row.status === 'APPROVED' && !row.parse_error;
              let ranges = [];
              try { ranges = JSON.parse(row.ranges_json || '[]'); } catch { ranges = []; }
              const firstDateLabel = ranges.length && Number.isFinite(Date.parse(ranges[0].start))
                ? clockParts(new Date(ranges[0].start)).date
                : '审批状态更新';
              const card = buildInfoCard(
                config,
                `${WORKFLOW_LABELS[row.kind]}${APPROVAL_STATUSES[row.status]}`,
                firstDateLabel,
                approved
                  ? row.kind === 'leave'
                    ? '审批已通过，对应时段已自动免签。点击下方按钮可将请假同步至飞书日历。'
                    : '加班审批已通过。抵达现场后打开本页核验位置即可加入飞书日历。'
                  : row.parse_error || '请在飞书审批中查看详情。',
                approved ? (row.kind === 'leave' ? '加入我的日历' : '核验加班地点') : '查看申请',
                `${config.baseUrl}/#requests`,
                approved ? 'green' : 'blue',
              );
              if (approved && row.kind === 'leave') {
                card.body.elements[1].behaviors = [{ type: 'callback', value: { action: 'sync_calendar', instanceId: row.id } }];
              }
              await api.send({ openId: row.open_id, card, uuid: sha40(job.id) });
              db.prepare('UPDATE approval_requests SET notified_hash = ? WHERE id = ?').run(payload.versionHash, row.id);
            }
          } else if (job.type === 'calendar-action') {
            await requestCalendarSync(payload.instanceId, payload.openId);
          } else if (job.type === 'contact') {
            if (payload.change !== 'deleted') {
              const user = await api.contact(payload.openId);
              if (user) {
                const status = user.status?.is_resigned ? 'resigned' : user.status?.is_exited ? 'exited' : user.status?.is_frozen ? 'frozen' : 'active';
                const tsNow = new Date(now()).toISOString();
                db.prepare(`
                  UPDATE users SET
                    name = COALESCE(NULLIF(?, ''), name),
                    employee_no = CASE WHEN ? != '' THEN ? ELSE employee_no END,
                    job_title = CASE WHEN ? != '' THEN ? ELSE job_title END,
                    avatar_url = CASE WHEN ? != '' THEN ? ELSE avatar_url END,
                    feishu_status = ?,
                    active = CASE WHEN ? != 'active' THEN 0 ELSE active END,
                    feishu_synced_at = ?,
                    updated_at = ?
                  WHERE open_id = ?
                `).run(
                  user.name || '', user.employee_no || '', user.employee_no || '',
                  user.job_title || '', user.job_title || '',
                  user.avatar?.avatar_240 || '', user.avatar?.avatar_240 || '',
                  status, status, tsNow, tsNow, payload.openId,
                );
                if (status !== 'active') {
                  const localU = db.prepare('SELECT id FROM users WHERE open_id = ?').get(payload.openId);
                  if (localU) {
                    db.prepare("UPDATE users SET role = 'user' WHERE id = ?").run(localU.id);
                    db.prepare('DELETE FROM group_admins WHERE user_id = ?').run(localU.id);
                    db.prepare('DELETE FROM location_admins WHERE user_id = ?').run(localU.id);
                    db.prepare('DELETE FROM workstation_assignments WHERE user_id = ?').run(localU.id);
                  }
                  db.prepare('DELETE FROM sessions WHERE open_id = ?').run(payload.openId);
                }
              }
            }
          }
          db.prepare("UPDATE workflow_jobs SET status = 'done', error = '', updated_at = ? WHERE id = ?")
            .run(new Date(now()).toISOString(), job.id);
        } catch (err) {
          const attempts = job.attempts + 1;
          const nextAt = now() + Math.min(3_600_000, 30_000 * 2 ** Math.min(attempts, 7));
          const finalStatus = err instanceof AppError && err.status < 500 ? 'done' : 'pending';
          db.prepare('UPDATE workflow_jobs SET status = ?, attempts = ?, next_at = ?, error = ?, updated_at = ? WHERE id = ?')
            .run(finalStatus, attempts, nextAt, err.message || '联动重试中', new Date(now()).toISOString(), job.id);
        }
      }

      // Sync pending calendars & Bitable archive ONLY for dirty rows
      const approvalRows = db.prepare('SELECT * FROM approval_requests').all();
      let archivedCount = 0;
      for (const r of approvalRows) {
        const sig = sha40([r.status, r.ranges_json, r.verifications_json, r.calendars_json]);
        const hasCalendars = r.calendars_json && r.calendars_json !== '[]';
        if ((r.calendar_wanted || hasCalendars) && r.calendar_checked_hash !== sig && r.retry_at <= currentMs) {
          try {
            await syncCalendarForRow(r);
            const refreshed = db.prepare('SELECT * FROM approval_requests WHERE id = ?').get(r.id);
            const newSig = sha40([refreshed.status, refreshed.ranges_json, refreshed.verifications_json, refreshed.calendars_json]);
            db.prepare("UPDATE approval_requests SET calendar_checked_hash = ?, sync_error = '', retry_at = 0 WHERE id = ?")
              .run(newSig, r.id);
          } catch {
            db.prepare('UPDATE approval_requests SET sync_error = ?, retry_at = ? WHERE id = ?')
              .run('日历同步未完成，将自动重试', currentMs + 60_000, r.id);
          }
        }
        if (archivedCount < 25) {
          try {
            const latest = db.prepare('SELECT * FROM approval_requests WHERE id = ?').get(r.id);
            const u = latest.user_id ? db.prepare('SELECT * FROM users WHERE id = ?').get(latest.user_id) : null;
            if (await syncArchiveRecord(`approval:${r.id}`, formatApprovalArchiveFields(latest, u))) archivedCount++;
          } catch (archiveErr) {
            setMeta(db, 'workflow_last_error', `审批归档失败(${r.id}): ${archiveErr?.message || '未知错误'}`);
          }
        }
      }

      // Archive unarchived punches AND re-sync punches modified by corrections (bounded batch)
      const punchesToArchive = db.prepare(`
        SELECT p.*, u.name AS user_name, u.department_path
        FROM punch_records p
        JOIN users u ON u.id = p.user_id
        LEFT JOIN bitable_archive b ON b.business_key = 'punch:' || p.id
        WHERE b.business_key IS NULL
           OR p.source IN ('manual_correction', 'coupon_correction')
        ORDER BY CASE WHEN b.business_key IS NULL THEN 0 ELSE 1 END, COALESCE(b.synced_at, '') ASC, p.created_at DESC LIMIT 200
      `).all();
      let punchArchived = 0;
      for (const p of punchesToArchive) {
        if (punchArchived >= 25) break;
        const statusLabel = { normal: '正常', late: '晚到', early: '提前签退' }[p.status] || p.status;
        try {
          if (await syncArchiveRecord(`punch:${p.id}`, {
            '业务编号': `punch:${p.id}`,
            '类型': p.kind === 'in' ? '签到' : '签退',
            '员工': p.user_name,
            '部门': p.department_path || '',
            '开始': p.punched_at,
            '结束': '',
            '地点': p.workstation_label ? `${p.location_name}（${p.workstation_label}）` : p.location_name,
            '状态': statusLabel,
            '日历': '不写入日历',
          })) punchArchived++;
        } catch (archiveErr) {
          setMeta(db, 'workflow_last_error', `签到归档失败(${p.id}): ${archiveErr?.message || '未知错误'}`);
        }
      }

      // Only clear stored error if one was actually set (ZERO idle disk write!)
      if (getMeta(db, 'workflow_last_error', '')) {
        setMeta(db, 'workflow_last_error', '');
      }
    } catch (err) {
      setMeta(db, 'workflow_last_error', err.message || '联动暂未完成，系统将自动重试');
    } finally {
      running = false;
    }
  };

  const startEvents = () => {
    if (!settings.enabled || config.mode !== 'feishu') return null;
    const ws = new lark.WSClient({
      appId: config.appId,
      appSecret: config.appSecret,
      domain: lark.Domain.Feishu,
      logger: safeLogger,
    });
    const eventDispatcher = new lark.EventDispatcher({ logger: safeLogger }).register({
      approval_instance: data => acceptApprovalEvent(data),
      'card.action.trigger': data => handleCardAction(data),
      'contact.user.created_v3': data => acceptContactEvent('created', data),
      'contact.user.updated_v3': data => acceptContactEvent('updated', data),
      'contact.user.deleted_v3': data => acceptContactEvent('deleted', data),
    });
    ws.start({ eventDispatcher }).catch(() => console.error('[feishu-ws] 长连接建立失败，请检查配置'));
    return ws;
  };

  return {
    acceptApprovalEvent,
    acceptContactEvent,
    handleCardAction,
    requestCalendarSync,
    syncInstance,
    run,
    startEvents,
  };
}
