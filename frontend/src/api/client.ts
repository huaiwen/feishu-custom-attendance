/// <reference types="vite/client" />
const base = import.meta.env.BASE_URL.replace(/\/$/, '');
let previewRoleHeader = '';
let demoUserHeader = '';

export function setPreviewRoleHeader(val: string) {
  previewRoleHeader = val;
}

export function setDemoUserHeader(val: string) {
  demoUserHeader = val;
}

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function api<T = any>(path: string, body?: unknown, method?: string): Promise<T> {
  const actualMethod = method || (body === undefined ? 'GET' : 'POST');
  if (previewRoleHeader && actualMethod !== 'GET' && actualMethod !== 'HEAD') {
    throw new ApiError('角色预览仅供查看，请切回组织管理员后再操作', 403);
  }
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (previewRoleHeader) headers['X-Attendance-Preview'] = previewRoleHeader;
  if (demoUserHeader) headers['X-Demo-User'] = demoUserHeader;

  const init: RequestInit = { method: actualMethod, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  const res = await fetch(base + path, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ApiError(data.error || '请求失败，请稍后重试', res.status);
  }
  return data as T;
}

declare global {
  interface Window {
    h5sdk?: any;
    tt?: any;
    AMap?: any;
    _AMapSecurityConfig?: any;
    __attendanceMapReady?: () => void;
  }
}

let feishuSdkPromise: Promise<void> | null = null;
let feishuAuthPromise: Promise<void> | null = null;

export function isFeishuClient(): boolean {
  return /Lark|Feishu/i.test(navigator.userAgent);
}

export function isMobileClient(): boolean {
  return /iPhone|iPad|Android|Mobile/i.test(navigator.userAgent);
}

export function loadFeishuSdk(): Promise<void> {
  if (window.h5sdk) return Promise.resolve();
  if (!feishuSdkPromise) {
    feishuSdkPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      const timer = setTimeout(() => {
        script.remove();
        feishuSdkPromise = null;
        reject(new Error('飞书组件加载超时，请重试'));
      }, 15_000);
      script.src = base + '/vendor/feishu-h5-sdk-1.5.48.js';
      script.onload = () => {
        clearTimeout(timer);
        if (!window.h5sdk) {
          feishuSdkPromise = null;
          reject(new Error('飞书组件未就绪，请从飞书工作台重新打开'));
          return;
        }
        resolve();
      };
      script.onerror = () => {
        clearTimeout(timer);
        feishuSdkPromise = null;
        reject(new Error('飞书组件加载失败，请检查网络'));
      };
      document.head.append(script);
    });
  }
  return feishuSdkPromise;
}

export async function nativeFeishuLogin(): Promise<void> {
  const [bootstrap] = await Promise.all([
    api<{ appId: string; nonce: string }>('/api/auth/bootstrap'),
    loadFeishuSdk(),
  ]);
  const code = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('飞书免登超时，请点击登录重试')), 15_000);
    const ok = (res: { code: string }) => { clearTimeout(timer); resolve(res.code); };
    const fail = (err: any) => {
      clearTimeout(timer);
      const errno = Number(err?.errno);
      reject(new Error(`飞书免登授权失败${Number.isInteger(errno) ? `（错误码 ${errno}）` : ''}，请点击登录按钮重试`));
    };
    const legacy = () => {
      if (!window.tt?.requestAuthCode) {
        clearTimeout(timer);
        reject(new Error('当前飞书版本不支持免登，请点击登录按钮'));
        return;
      }
      window.tt.requestAuthCode({ appId: bootstrap.appId, success: ok, fail });
    };
    window.h5sdk.ready(() => {
      if (!window.tt?.requestAccess) return legacy();
      window.tt.requestAccess({
        appID: bootstrap.appId,
        scopeList: [],
        success: ok,
        fail: (err: any) => (Number(err?.errno) === 103 ? legacy() : fail(err)),
      });
    });
  });
  await api('/auth/feishu', { nonce: bootstrap.nonce, code });
}

async function prepareFeishuJsapi(): Promise<void> {
  if (!feishuAuthPromise) {
    feishuAuthPromise = (async () => {
      const [, cfg] = await Promise.all([
        loadFeishuSdk(),
        api(`/api/feishu/jsapi-config?url=${encodeURIComponent(location.href.split('#')[0])}`),
      ]);
      if (!window.h5sdk || !window.tt) throw new Error('请在手机飞书工作台中打开应用后定位');
      await new Promise<void>((resolve, reject) => {
        let ready = false;
        let authed = false;
        const timer = setTimeout(() => reject(new Error('飞书定位鉴权超时，请重新打开应用')), 15_000);
        const fail = () => { clearTimeout(timer); reject(new Error('飞书定位鉴权失败，请检查 H5 可信域名与权限')); };
        const done = () => { if (ready && authed) { clearTimeout(timer); resolve(); } };
        window.h5sdk.error(fail);
        window.h5sdk.ready(() => { ready = true; done(); });
        window.h5sdk.config({ ...cfg, onSuccess: () => { authed = true; done(); }, onFail: fail });
      });
    })().catch(err => {
      feishuAuthPromise = null;
      throw err;
    });
  }
  return feishuAuthPromise;
}

export interface GeoFix {
  latitude: number;
  longitude: number;
  accuracy: number;
  timestamp: number;
  coordinateSystem: 'gcj02' | 'wgs84';
}

export async function acquireNetworkType(): Promise<string> {
  try {
    if (isFeishuClient() && window.tt?.getNetworkType) {
      return await new Promise<string>(resolve => {
        const timer = setTimeout(() => resolve(''), 1500);
        window.tt.getNetworkType({
          success: (res: any) => {
            clearTimeout(timer);
            resolve(String(res?.networkType || '').toLowerCase());
          },
          fail: () => {
            clearTimeout(timer);
            resolve('');
          },
        });
      });
    }
    const conn = (navigator as any)?.connection || (navigator as any)?.mozConnection || (navigator as any)?.webkitConnection;
    if (conn) return String(conn.type || conn.effectiveType || '').toLowerCase();
  } catch { /* ignore */ }
  return '';
}

export async function acquirePosition(mode: 'feishu' | 'demo'): Promise<GeoFix> {
  if (mode === 'feishu') {
    if (!isFeishuClient()) throw new Error('请在手机飞书工作台中打开应用进行 GPS 签到/签退');
    await prepareFeishuJsapi();
    return new Promise<GeoFix>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('飞书定位超时，请靠近窗边或开启高精度定位重试')), 20_000);
      window.tt.getLocation({
        timeout: 6,
        cacheTimeout: 0,
        accuracy: 'best',
        success: (res: any) => {
          clearTimeout(timer);
          if (!['wgs84', 'gcj02'].includes(res.type)) {
            return reject(new Error('飞书返回定位格式不可用，请更新飞书客户端'));
          }
          const rawTs = Number(res.timestamp);
          const timestamp = Number.isFinite(rawTs) && rawTs > 0
            ? (rawTs < 1e12 ? rawTs * 1000 : rawTs)
            : Date.now();
          const fix: GeoFix = {
            latitude: Number(res.latitude),
            longitude: Number(res.longitude),
            accuracy: Number(res.horizontalAccuracy ?? res.accuracy),
            timestamp,
            coordinateSystem: res.type,
          };
          if (![fix.latitude, fix.longitude, fix.accuracy].every(Number.isFinite) || fix.accuracy <= 0) {
            return reject(new Error('定位数据不完整，请重试'));
          }
          resolve(fix);
        },
        fail: () => {
          clearTimeout(timer);
          reject(new Error('飞书定位失败，请检查手机定位权限是否开启'));
        },
      });
    });
  }

  return new Promise<GeoFix>((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('当前浏览器不支持定位'));
    navigator.geolocation.getCurrentPosition(
      pos => resolve({
        latitude: pos.coords.latitude,
        longitude: pos.coords.longitude,
        accuracy: pos.coords.accuracy,
        timestamp: pos.timestamp,
        coordinateSystem: 'wgs84',
      }),
      err => reject(new Error(({
        1: '浏览器定位权限未开启，请允许访问位置',
        2: '暂时无法获取位置，请稍后重试',
        3: '获取位置超时，请重试',
      } as Record<number, string>)[err.code] || '获取位置失败')),
      { enableHighAccuracy: true, maximumAge: 0, timeout: 15_000 },
    );
  });
}

export function closeFeishuWindow() {
  if (typeof window.tt?.closeWindow === 'function') {
    window.tt.closeWindow();
  }
}

export function extractDeskTokenFromQr(raw: string): string {
  const text = String(raw || '').trim();
  if (!text) return '';
  const direct = text.match(/#desk=([A-Za-z0-9_-]+)/);
  if (direct) return direct[1];
  try {
    const parsed = new URL(text);
    const target = parsed.searchParams.get('lk_target_url');
    if (target) {
      const nested = decodeURIComponent(target).match(/#desk=([A-Za-z0-9_-]+)/);
      if (nested) return nested[1];
    }
    const qDesk = parsed.searchParams.get('desk');
    if (qDesk && /^[A-Za-z0-9_-]{8,120}$/.test(qDesk)) return qDesk;
  } catch { /* fallback below */ }
  if (/^[A-Za-z0-9_-]{12,120}$/.test(text)) return text;
  return '';
}

export async function scanFeishuQrCode(): Promise<string> {
  if (!isFeishuClient()) {
    throw new Error('请在手机飞书中使用“扫一扫”扫描工位二维码，或在飞书工作台内点击扫码打卡');
  }
  await prepareFeishuJsapi();
  if (typeof window.tt?.scanCode !== 'function') {
    throw new Error('当前飞书版本不支持应用内扫码，请直接使用飞书右上角“扫一扫”扫描工位桌牌');
  }
  return new Promise<string>((resolve, reject) => {
    window.tt.scanCode({
      scanType: ['qrCode'],
      barCodeInput: false,
      success: (res: any) => {
        const result = String(res?.result || '').trim();
        if (!result) return reject(new Error('未识别到二维码内容，请对准工位桌牌重试'));
        resolve(result);
      },
      fail: (err: any) => {
        const msg = String(err?.errMsg || err?.errString || '');
        if (/cancel/i.test(msg)) return reject(new Error('已取消扫码'));
        reject(new Error('调起飞书扫码失败，请直接使用飞书右上角“扫一扫”扫描工位桌牌'));
      },
    });
  });
}

let amapSdkPromise: Promise<any> | null = null;
export function loadAmapSdk(): Promise<any> {
  if (window.AMap?.Map) return Promise.resolve(window.AMap);
  if (!amapSdkPromise) {
    amapSdkPromise = (async () => {
      const cfg = await api<{ key: string }>('/api/maps/config');
      window._AMapSecurityConfig = { serviceHost: `${location.origin}/_AMapService` };
      return new Promise((resolve, reject) => {
        const script = document.createElement('script');
        const fail = () => {
          clearTimeout(timer);
          script.remove();
          delete window.__attendanceMapReady;
          reject(new Error('高德地图加载失败，请检查网络后重试'));
        };
        const timer = setTimeout(fail, 20_000);
        window.__attendanceMapReady = () => {
          clearTimeout(timer);
          delete window.__attendanceMapReady;
          if (!window.AMap?.Map) {
            reject(new Error('高德地图脚本初始化失败，请检查密钥与服务配置'));
            return;
          }
          resolve(window.AMap);
        };
        script.src = `https://webapi.amap.com/maps?v=2.0&key=${encodeURIComponent(cfg.key)}&plugin=AMap.ToolBar,AMap.Scale,AMap.PlaceSearch&callback=__attendanceMapReady`;
        script.onerror = fail;
        document.head.append(script);
      });
    })().catch(err => {
      amapSdkPromise = null;
      throw err;
    });
  }
  return amapSdkPromise;
}

export function formatShanghaiTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '—';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(d);
}

export function formatShanghaiDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '—';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(d);
}
