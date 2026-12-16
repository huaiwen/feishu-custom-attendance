import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = resolve(SRC_DIR, '..');
export const TIMEZONE = 'Asia/Shanghai';

const CODE_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

export function parseWorkflowConfig(env = process.env) {
  const raw = env.FEISHU_WORKFLOWS_ENABLED;
  if (raw && !['true', 'false'].includes(raw)) {
    throw new Error('FEISHU_WORKFLOWS_ENABLED 必须为 true 或 false');
  }
  const enabled = raw === 'true';
  const definitions = {};
  for (const kind of ['leave', 'overtime']) {
    const prefix = `FEISHU_${kind.toUpperCase()}_APPROVAL_`;
    const code = env[`${prefix}CODE`]?.trim() || '';
    const id = env[`${prefix}ID`]?.trim() || '';
    if ((code && !CODE_PATTERN.test(code)) || (id && !/^\d{1,30}$/.test(id))) {
      throw new Error('审批配置格式不正确');
    }
    if (enabled && (!code || !id)) {
      throw new Error('开启审批联动前，请配置请假和加班的审批编号');
    }
    definitions[kind] = { code, id };
  }
  const appToken = env.FEISHU_BITABLE_APP_TOKEN?.trim() || '';
  const tableId = env.FEISHU_BITABLE_TABLE_ID?.trim() || '';
  if ((appToken && !/^[a-zA-Z0-9]{10,100}$/.test(appToken)) || (tableId && !/^tbl[a-zA-Z0-9]{5,100}$/.test(tableId))) {
    throw new Error('多维表格配置格式不正确');
  }
  if (enabled && (!appToken || !tableId)) {
    throw new Error('开启审批联动前，请配置审批多维表格');
  }
  if (enabled && definitions.leave.code === definitions.overtime.code) {
    throw new Error('请假和加班需要不同的审批定义');
  }
  return { enabled, definitions, appToken, tableId };
}

export function loadConfig(env = process.env, options = {}) {
  const requiredFeishu = ['FEISHU_APP_ID', 'FEISHU_APP_SECRET', 'BASE_URL', 'ADMIN_OPEN_IDS'];
  const feishuEnabled = requiredFeishu.some(k => Boolean(env[k]?.trim()));
  if (feishuEnabled && !requiredFeishu.every(k => Boolean(env[k]?.trim()))) {
    throw new Error('飞书模式需要同时配置 FEISHU_APP_ID、FEISHU_APP_SECRET、BASE_URL、ADMIN_OPEN_IDS');
  }

  let baseUrl = '';
  if (feishuEnabled) {
    let parsed;
    try {
      parsed = new URL(env.BASE_URL.trim());
    } catch {
      throw new Error('BASE_URL 必须是有效的 HTTPS 根地址，例如 https://14.103.72.107:8443');
    }
    if (parsed.protocol !== 'https:' || parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.username || parsed.password) {
      throw new Error('BASE_URL 必须是 HTTPS 根地址，例如 https://14.103.72.107:8443');
    }
    baseUrl = parsed.origin;
  }

  const rawPort = env.PORT === undefined ? undefined : String(env.PORT).trim();
  const port = rawPort === undefined || rawPort === '' ? 4173 : Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('PORT 必须是有效端口');
  }
  if (!feishuEnabled && env.HOST && env.HOST !== '127.0.0.1') {
    throw new Error('本地演示只允许监听 127.0.0.1；请先配置飞书身份验证再对外部署');
  }

  const adminOpenIds = (env.ADMIN_OPEN_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (feishuEnabled && (!adminOpenIds.length || adminOpenIds.some(id => !/^ou_[a-zA-Z0-9]+$/.test(id)))) {
    throw new Error('ADMIN_OPEN_IDS 必须包含有效的管理员 Open ID（ou_ 开头）');
  }

  const amapKey = env.AMAP_JS_KEY?.trim() || '';
  const amapSecurityCode = env.AMAP_SECURITY_JS_CODE?.trim() || '';
  if (Boolean(amapKey) !== Boolean(amapSecurityCode)) {
    throw new Error('高德地图需要同时配置 AMAP_JS_KEY 和 AMAP_SECURITY_JS_CODE');
  }
  if ([amapKey, amapSecurityCode].some(v => v && !/^[a-zA-Z0-9_-]{16,128}$/.test(v))) {
    throw new Error('高德地图配置格式不正确');
  }

  if (env.REMINDERS_ENABLED && !['true', 'false'].includes(env.REMINDERS_ENABLED)) {
    throw new Error('REMINDERS_ENABLED 必须为 true 或 false');
  }
  if (env.REMINDERS_ENABLED === 'true' && !feishuEnabled) {
    throw new Error('飞书提醒需要先配置飞书应用');
  }

  const workflows = parseWorkflowConfig(env);
  if (workflows.enabled && !feishuEnabled) {
    throw new Error('审批联动需要先配置飞书应用');
  }

  const widgetOrigin = env.FEISHU_WIDGET_ORIGIN?.trim() || '';
  if (widgetOrigin) {
    let parsed;
    try {
      parsed = new URL(widgetOrigin);
    } catch {
      throw new Error('FEISHU_WIDGET_ORIGIN 格式无效，请填写完整 HTTPS 飞书企业域名');
    }
    if (!feishuEnabled || parsed.protocol !== 'https:' || parsed.origin !== widgetOrigin || (!parsed.hostname.endsWith('.feishu.cn') && !parsed.hostname.endsWith('.larksuite.com'))) {
      throw new Error('工作台小组件需要飞书应用和完整 HTTPS 飞书企业域名');
    }
  }

  const trustedProxyIps = (env.TRUSTED_PROXY_IPS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

  const mode = feishuEnabled ? 'feishu' : 'demo';
  const dbPath = options.dbPath || env.DB_PATH?.trim() || join(PROJECT_ROOT, 'data', mode === 'demo' ? 'demo.db' : 'attendance.db');

  return {
    mode,
    host: feishuEnabled ? (env.HOST?.trim() || '127.0.0.1') : '127.0.0.1',
    port,
    baseUrl,
    dbPath,
    appId: env.FEISHU_APP_ID?.trim() || '',
    appSecret: env.FEISHU_APP_SECRET?.trim() || '',
    adminOpenIds,
    tenantKey: env.FEISHU_TENANT_KEY?.trim() || '',
    amapKey,
    amapSecurityCode,
    remindersEnabled: env.REMINDERS_ENABLED === 'true',
    workflows,
    widgetOrigin,
    trustedProxyIps,
  };
}
