import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { withTransaction, setMeta, writeAuditLog } from '../db/index.mjs';

const OPEN_API = 'https://open.feishu.cn/open-apis';
const credentialsCache = new Map();

function checkCreds(appId, appSecret) {
  if (!appId?.trim() || !appSecret?.trim()) throw new Error('缺少飞书应用凭证');
}

function cacheEntry(value, lifetimeSec, obtainedAt) {
  if (typeof value !== 'string' || !value || !Number.isFinite(lifetimeSec) || lifetimeSec <= 0) {
    throw new Error('飞书凭证响应不完整');
  }
  return { value, expiresAt: obtainedAt + (lifetimeSec - Math.min(60, lifetimeSec / 10)) * 1000 };
}

function jsonPost(body, extraHeaders = {}) {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders },
    body: JSON.stringify(body),
  };
}

const pendingTokens = new Map();

export async function feishuFetch(fetchFn, url, options, label) {
  let response;
  let data;
  try {
    response = await fetchFn(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(10_000) });
    const rawText = await response.text();
    try {
      data = rawText ? JSON.parse(rawText) : {};
    } catch {
      const err = new Error(`${label}失败（HTTP ${response.status}），请稍后重试`);
      err.feishuCode = null;
      err.httpStatus = response.status;
      throw err;
    }
  } catch (caught) {
    if (caught?.httpStatus) throw caught;
    const err = new Error(`${label}失败，请检查网络后重试`);
    err.feishuCode = null;
    throw err;
  }
  if (!response.ok || data?.code !== 0) {
    const code = Number.isInteger(data?.code) ? data.code : null;
    const err = new Error(`${label}失败${code !== null ? `（错误码 ${code}）` : `（HTTP ${response.status}）`}，请检查应用配置与权限`);
    err.feishuCode = code;
    err.httpStatus = response.status;
    throw err;
  }
  return data;
}

export async function getTenantToken({ appId, appSecret, fetch = globalThis.fetch, forceRefresh = false }) {
  checkCreds(appId, appSecret);
  const key = `tenant:${appId}:${createHash('sha256').update(appSecret).digest('hex')}`;
  let cached = credentialsCache.get(key);
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }
  if (!pendingTokens.has(key)) {
    pendingTokens.set(key, (async () => {
      const obtainedAt = Date.now();
      const data = await feishuFetch(fetch, `${OPEN_API}/auth/v3/tenant_access_token/internal`, jsonPost({ app_id: appId, app_secret: appSecret }), '获取飞书应用凭证');
      const entry = cacheEntry(data.tenant_access_token, data.expire, obtainedAt);
      credentialsCache.set(key, entry);
      return entry.value;
    })().finally(() => pendingTokens.delete(key)));
  }
  return pendingTokens.get(key);
}

export async function exchangeCode({ appId, appSecret, redirectUri, code, includeTokens = false, fetch = globalThis.fetch }) {
  checkCreds(appId, appSecret);
  if (!code?.trim()) throw new Error('缺少飞书登录授权码');
  const token = await feishuFetch(fetch, `${OPEN_API}/authen/v2/oauth/token`, jsonPost({
    grant_type: 'authorization_code',
    client_id: appId,
    client_secret: appSecret,
    code,
    ...(redirectUri ? { redirect_uri: redirectUri } : {}),
  }), '飞书登录');
  if (typeof token.access_token !== 'string' || !token.access_token) throw new Error('飞书登录响应缺少访问凭证');
  const user = await feishuFetch(fetch, `${OPEN_API}/authen/v1/user_info`, {
    headers: { Authorization: `Bearer ${token.access_token}` },
  }, '读取飞书身份');
  if (!user.data?.open_id || !user.data?.name || !user.data?.tenant_key) {
    throw new Error('飞书身份响应不完整，请重新登录');
  }
  return {
    ...(includeTokens ? { tokens: { access: token.access_token, refresh: token.refresh_token, expires: Date.now() + Number(token.expires_in) * 1000 } } : {}),
    openId: user.data.open_id,
    unionId: user.data.union_id || '',
    userId: user.data.user_id || '',
    name: user.data.name,
    enName: user.data.en_name || '',
    avatarUrl: user.data.avatar_middle || user.data.avatar_url || '',
    employeeNo: user.data.employee_no || '',
    tenantKey: user.data.tenant_key,
  };
}

export async function exchangeBlockCode({ appId, appSecret, code, fetch = globalThis.fetch }) {
  checkCreds(appId, appSecret);
  if (!code?.trim()) throw new Error('缺少工作台登录授权码');
  const key = `block:${appId}:${createHash('sha256').update(appSecret).digest('hex')}`;
  let cached = credentialsCache.get(key);
  let tokenVal = cached && cached.expiresAt > Date.now() ? cached.value : null;
  if (!tokenVal) {
    if (!pendingTokens.has(key)) {
      pendingTokens.set(key, (async () => {
        const obtainedAt = Date.now();
        const data = await feishuFetch(fetch, `${OPEN_API}/auth/v3/app_access_token/internal`, jsonPost({ app_id: appId, app_secret: appSecret }), '获取工作台应用凭证');
        const entry = cacheEntry(data.app_access_token, data.expire, obtainedAt);
        credentialsCache.set(key, entry);
        return entry.value;
      })().finally(() => pendingTokens.delete(key)));
    }
    tokenVal = await pendingTokens.get(key);
  }
  const result = await feishuFetch(fetch, `${OPEN_API}/mina/v2/tokenLoginValidate`, jsonPost({ code }, { Authorization: `Bearer ${tokenVal}` }), '工作台登录');
  if (!/^ou_[a-zA-Z0-9]+$/.test(result.data?.open_id || '') || !result.data?.tenant_key) {
    throw new Error('工作台身份响应不完整');
  }
  return { openId: result.data.open_id, tenantKey: result.data.tenant_key };
}

export async function getJsapiConfig({ appId, appSecret, url, fetch = globalThis.fetch }) {
  checkCreds(appId, appSecret);
  const parsed = new URL(url);
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error('网页地址格式不正确');
  }
  const key = `jsapi:${appId}:${createHash('sha256').update(appSecret).digest('hex')}`;
  if (!credentialsCache.has(key)) credentialsCache.set(key, {});
  const cache = credentialsCache.get(key);
  if (!cache.ticket || cache.ticket.expiresAt <= Date.now()) {
    if (!cache.pending) {
      cache.pending = (async () => {
        if (!cache.token || cache.token.expiresAt <= Date.now()) {
          const obtainedAt = Date.now();
          const data = await feishuFetch(fetch, 'https://accounts.feishu.cn/oauth/v3/token', jsonPost({
            grant_type: 'client_credentials', client_id: appId, client_secret: appSecret,
          }), '获取飞书应用凭证');
          cache.token = cacheEntry(data.access_token, data.expires_in, obtainedAt);
        }
        const obtainedAt = Date.now();
        const data = await feishuFetch(fetch, `${OPEN_API}/jssdk/ticket/get`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${cache.token.value}`, 'Content-Type': 'application/json; charset=utf-8' },
        }, '获取飞书定位凭证');
        cache.ticket = cacheEntry(data.data?.ticket, data.data?.expire_in, obtainedAt);
      })().finally(() => { cache.pending = null; });
    }
    await cache.pending;
  }
  const timestamp = Date.now();
  const nonceStr = randomBytes(16).toString('hex');
  const signature = createHash('sha1')
    .update(`jsapi_ticket=${cache.ticket.value}&noncestr=${nonceStr}&timestamp=${timestamp}&url=${url.split('#')[0]}`)
    .digest('hex');
  return { appId, timestamp, nonceStr, signature, jsApiList: ['getLocation', 'getNetworkType', 'requestAccess'] };
}

function normalizeFeishuUser(raw, deptNamesMap, fallbackDeptIds = []) {
  if (!raw?.open_id || !/^ou_[a-zA-Z0-9]+$/.test(raw.open_id) || !raw.name?.trim()) {
    throw new Error('人员姓名或身份不完整，请开通“获取用户基本信息”权限');
  }
  const deptIds = [...new Set([...(raw.department_ids || []), ...fallbackDeptIds].filter(Boolean))];
  const departmentPath = deptIds.map(id => deptNamesMap.get(id)).filter(Boolean).join(' / ');
  const status = raw.status?.is_resigned
    ? 'resigned'
    : raw.status?.is_exited
      ? 'exited'
      : raw.status?.is_frozen
        ? 'frozen'
        : 'active';

  return {
    openId: raw.open_id,
    unionId: raw.union_id || '',
    userId: raw.user_id || '',
    name: raw.name.trim(),
    enName: raw.en_name || '',
    avatarUrl: raw.avatar?.avatar_240 || raw.avatar?.avatar_origin || raw.avatar?.avatar_72 || '',
    employeeNo: raw.employee_no || '',
    departmentIds: deptIds,
    departmentPath,
    jobTitle: raw.job_title || '',
    feishuWorkStation: raw.work_station || '',
    feishuStatus: status,
    hasEmployeeNoField: Object.hasOwn(raw, 'employee_no'),
    hasDepartmentField: Object.hasOwn(raw, 'department_ids'),
    hasEmploymentField: Object.hasOwn(raw, 'job_title') || Object.hasOwn(raw, 'work_station'),
  };
}

export async function fetchFeishuDirectory({ appId, appSecret, fetch = globalThis.fetch }) {
  const token = await getTenantToken({ appId, appSecret, fetch });
  const get = async (path, params = []) => {
    const query = new URLSearchParams([['user_id_type', 'open_id'], ['department_id_type', 'open_department_id'], ...params]);
    const data = await feishuFetch(fetch, `${OPEN_API}/contact/v3/${path}?${query}`, {
      headers: { Authorization: `Bearer ${token}` },
    }, '读取组织通讯录');
    if (!data.data || typeof data.data !== 'object') throw new Error('组织通讯录响应不完整');
    return data.data;
  };

  const departments = new Map();
  const users = new Map();
  const directIds = new Set();
  const pendingDepts = new Set();
  let groupScopes = false;

  const paginate = async (path, params, visit) => {
    let pageToken = '';
    const seen = new Set();
    do {
      const data = await get(path, [...params, ['page_size', '50'], ...(pageToken ? [['page_token', pageToken]] : [])]);
      visit(data);
      if (!data.has_more) break;
      if (!data.page_token || seen.has(data.page_token) || seen.size >= 200) {
        throw new Error('组织分页异常，请缩小通讯录授权范围后重试');
      }
      pageToken = data.page_token;
      seen.add(pageToken);
    } while (pageToken);
  };

  await paginate('scopes', [], data => {
    for (const id of data.user_ids || []) directIds.add(id);
    for (const id of data.department_ids || []) pendingDepts.add(id);
    groupScopes ||= Boolean(data.group_ids?.length);
  });

  const rawSamples = [];
  for (const deptId of pendingDepts) {
    if (departments.has(deptId)) continue;
    if (departments.size >= 1000) throw new Error('组织部门数量过多，请缩小通讯录授权范围');
    const deptData = await get(`departments/${encodeURIComponent(deptId)}`);
    const dept = deptData.department;
    if (!dept?.name) throw new Error('部门名称缺失，请开通“获取部门基础信息”权限');
    departments.set(deptId, {
      id: deptId,
      name: dept.name,
      parentId: dept.parent_department_id || '',
      memberCount: Number(dept.member_count || 0),
    });

    await paginate(`departments/${encodeURIComponent(deptId)}/children`, [['fetch_child', 'false']], page => {
      for (const child of page.items || []) {
        if (child.open_department_id) pendingDepts.add(child.open_department_id);
      }
    });

    await paginate('users/find_by_department', [['department_id', deptId]], page => {
      for (const raw of page.items || []) {
        if (rawSamples.length < 3) rawSamples.push(raw);
        if (!raw?.open_id || !raw?.name?.trim()) continue;
        const normalized = normalizeFeishuUser(raw, new Map(), [deptId]);
        const prev = users.get(normalized.openId);
        users.set(normalized.openId, {
          ...normalized,
          departmentIds: [...new Set([...(prev?.departmentIds || []), ...normalized.departmentIds])],
        });
      }
    });
  }

  const directList = [...directIds].filter(id => !users.has(id));
  for (let i = 0; i < directList.length; i += 50) {
    const batch = directList.slice(i, i + 50);
    const data = await get('users/batch', batch.map(id => ['user_ids', id]));
    for (const raw of data.items || []) {
      if (rawSamples.length < 3) rawSamples.push(raw);
      if (!raw?.open_id || !raw?.name?.trim()) continue;
      const normalized = normalizeFeishuUser(raw, new Map(), []);
      users.set(normalized.openId, normalized);
    }
  }

  const deptNameMap = new Map([...departments.values()].map(d => [d.id, d.name]));
  const finalUsers = [...users.values()].map(u => ({
    ...u,
    departmentPath: u.departmentIds.map(id => deptNameMap.get(id)).filter(Boolean).join(' / '),
  }));

  const capabilities = {
    employeeNoSynced: rawSamples.some(r => Object.hasOwn(r, 'employee_no')),
    departmentIdsSynced: rawSamples.some(r => Object.hasOwn(r, 'department_ids')),
    employmentInfoSynced: rawSamples.some(r => Object.hasOwn(r, 'job_title') || Object.hasOwn(r, 'work_station')),
    checkedAt: new Date().toISOString(),
  };

  return {
    departments: [...departments.values()],
    users: finalUsers,
    capabilities,
    notice: groupScopes ? '当前显示按部门和成员授权的人员；若缺少成员，请在飞书后台补充通讯录权限范围。' : '',
  };
}

/**
 * Sync Feishu directory departments + refresh Feishu-owned fields on existing local users.
 * NEVER overwrites local profile fields (member_type, advisor, research_group, group_id, workstations, exempt).
 * Also auto-binds any previously unmatched approval requests!
 */
export function applyDirectorySync(db, directory, actor, { importOpenIds = null, targetGroupId = null, adminOpenIds = [] } = {}) {
  const now = new Date().toISOString();
  return withTransaction(db, () => {
    const upsertDept = db.prepare(`
      INSERT INTO departments(id, name, parent_id, member_count, synced_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, parent_id = excluded.parent_id, member_count = excluded.member_count, synced_at = excluded.synced_at
    `);
    for (const d of directory.departments || []) {
      upsertDept.run(d.id, d.name, d.parentId || '', d.memberCount || 0, now);
    }

    let updatedCount = 0;
    let importedCount = 0;
    const byOpenId = new Map((directory.users || []).map(u => [u.openId, u]));

    // 1. Update all existing local users that appear in directory
    const existingUsers = db.prepare('SELECT * FROM users WHERE open_id IS NOT NULL').all();
    const updateFeishuFields = db.prepare(`
      UPDATE users SET
        union_id = COALESCE(NULLIF(?, ''), union_id),
        user_id = COALESCE(NULLIF(?, ''), user_id),
        name = ?,
        en_name = COALESCE(NULLIF(?, ''), en_name),
        avatar_url = COALESCE(NULLIF(?, ''), avatar_url),
        employee_no = CASE WHEN ? != '' THEN ? ELSE employee_no END,
        department_ids = CASE WHEN ? != '[]' THEN ? ELSE department_ids END,
        department_path = CASE WHEN ? != '' THEN ? ELSE department_path END,
        job_title = CASE WHEN ? != '' THEN ? ELSE job_title END,
        feishu_work_station = CASE WHEN ? != '' THEN ? ELSE feishu_work_station END,
        feishu_status = ?,
        feishu_synced_at = ?,
        updated_at = ?
      WHERE id = ?
    `);

    for (const local of existingUsers) {
      const remote = byOpenId.get(local.open_id);
      if (!remote) continue;
      const deptIdsJson = JSON.stringify(remote.departmentIds || []);
      const remoteStatus = remote.feishuStatus || 'active';
      updateFeishuFields.run(
        remote.unionId, remote.userId, remote.name, remote.enName, remote.avatarUrl,
        remote.employeeNo, remote.employeeNo,
        deptIdsJson, deptIdsJson,
        remote.departmentPath, remote.departmentPath,
        remote.jobTitle, remote.jobTitle,
        remote.feishuWorkStation, remote.feishuWorkStation,
        remoteStatus, now, now, local.id,
      );
      if (remoteStatus !== 'active') {
        db.prepare("UPDATE users SET active = 0, role = 'user', updated_at = ? WHERE id = ?").run(now, local.id);
        db.prepare('DELETE FROM group_admins WHERE user_id = ?').run(local.id);
        db.prepare('DELETE FROM location_admins WHERE user_id = ?').run(local.id);
        db.prepare('DELETE FROM workstation_assignments WHERE user_id = ?').run(local.id);
        if (local.open_id) db.prepare('DELETE FROM sessions WHERE open_id = ?').run(local.open_id);
      }
      updatedCount++;
    }

    // 2. Import selected openIds if requested
    if (Array.isArray(importOpenIds) && importOpenIds.length > 0) {
      const insertUser = db.prepare(`
        INSERT INTO users(
          id, open_id, union_id, user_id, name, en_name, avatar_url, employee_no,
          department_ids, department_path, job_title, feishu_work_station, feishu_status,
          feishu_synced_at, member_type, group_id, role, active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, 1, ?, ?)
      `);
      for (const openId of importOpenIds) {
        const remote = byOpenId.get(openId);
        if (!remote || (remote.feishuStatus && remote.feishuStatus !== 'active')) continue;
        const existing = db.prepare('SELECT * FROM users WHERE open_id = ?').get(openId);
        if (existing) {
          db.prepare('UPDATE users SET active = 1, group_id = COALESCE(?, group_id), updated_at = ? WHERE id = ?')
            .run(targetGroupId, now, existing.id);
        } else {
          const isAdmin = adminOpenIds.includes(openId);
          const inferredType = isAdmin ? 'teacher'
            : /博士/.test(remote.departmentPath) ? 'phd'
              : /硕士/.test(remote.departmentPath) ? 'master' : 'phd';
          const role = isAdmin ? 'org_admin' : 'user';
          insertUser.run(
            randomUUID(), remote.openId, remote.unionId, remote.userId, remote.name, remote.enName,
            remote.avatarUrl, remote.employeeNo, JSON.stringify(remote.departmentIds || []),
            remote.departmentPath, remote.jobTitle, remote.feishuWorkStation, now,
            inferredType, targetGroupId || null, role, now, now,
          );
        }
        importedCount++;
      }
    }

    // 3. Backfill any previously unmatched approval_requests whose open_id now exists locally
    const unmatched = db.prepare('SELECT id, open_id FROM approval_requests WHERE user_id IS NULL').all();
    let reboundApprovals = 0;
    for (const req of unmatched) {
      const matched = db.prepare('SELECT id, name FROM users WHERE open_id = ? AND active = 1').get(req.open_id);
      if (matched) {
        db.prepare('UPDATE approval_requests SET user_id = ?, user_name = ? WHERE id = ?')
          .run(matched.id, matched.name, req.id);
        reboundApprovals++;
      }
    }

    if (directory.capabilities) {
      setMeta(db, 'feishu_directory_capabilities', directory.capabilities);
    }
    setMeta(db, 'feishu_last_sync_at', now);

    writeAuditLog(db, {
      actorId: actor?.userId || null,
      actorName: actor?.name || '系统',
      action: importOpenIds ? 'feishu.directory.import' : 'feishu.directory.sync',
      targetType: 'directory',
      summary: importOpenIds
        ? `从飞书导入 ${importedCount} 位成员，同步 ${updatedCount} 位成员资料`
        : `全量同步飞书通讯录：${directory.departments?.length || 0} 个部门，更新 ${updatedCount} 位成员`,
      detail: { importedCount, updatedCount, reboundApprovals },
    });

    return { departmentsCount: directory.departments?.length || 0, updatedCount, importedCount, reboundApprovals, capabilities: directory.capabilities };
  });
}

export async function sendCardMessage({ appId, appSecret, openId, unionId, card, uuid, fetch = globalThis.fetch }) {
  if (!(unionId ? /^on_[a-zA-Z0-9]+$/.test(unionId) : /^ou_[a-zA-Z0-9]+$/.test(openId)) || card?.schema !== '2.0') {
    throw new Error('提醒卡片参数格式不正确');
  }
  const content = JSON.stringify(card);
  if (Buffer.byteLength(content) > 30 * 1024) throw new Error('提醒卡片内容超长');
  const token = await getTenantToken({ appId, appSecret, fetch });
  const data = await feishuFetch(fetch, `${OPEN_API}/im/v1/messages?receive_id_type=${unionId ? 'union_id' : 'open_id'}`, jsonPost(
    { receive_id: unionId || openId, msg_type: 'interactive', content, uuid },
    { Authorization: `Bearer ${token}` },
  ), '发送飞书卡片');
  if (!data.data?.message_id) throw new Error('飞书未返回消息 ID');
  return data.data.message_id;
}

export async function updateCardMessage({ appId, appSecret, messageId, card, fetch = globalThis.fetch }) {
  if (!/^om_[a-zA-Z0-9]+$/.test(messageId) || card?.schema !== '2.0') {
    throw new Error('卡片更新参数格式不正确');
  }
  const content = JSON.stringify(card);
  const token = await getTenantToken({ appId, appSecret, fetch });
  await feishuFetch(fetch, `${OPEN_API}/im/v1/messages/${messageId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json; charset=utf-8', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ content }),
  }, '更新飞书卡片');
}
