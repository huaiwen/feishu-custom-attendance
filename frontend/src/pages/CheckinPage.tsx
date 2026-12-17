import { CorrectionArea } from '../components/CorrectionArea';
import { SeatMapLink } from '../components/SeatMap';
import { useLiveRefresh } from '../useLiveRefresh';
import { labelsFor } from '../terms';
import React, { useEffect, useMemo, useState } from 'react';
import {
  MapPin, CheckCircle2, Clock, BookOpen, ShieldCheck, AlertCircle, QrCode,
  Armchair, CalendarOff, Sparkles, RefreshCw, Gem, Flame, Ticket, Users, ChevronRight, ChevronDown,
} from 'lucide-react';
import { api, acquirePosition, acquireNetworkType, extractDeskTokenFromQr, scanFeishuQrCode, formatShanghaiDateTime, formatShanghaiTime } from '../api/client';
import type { AttendanceNode, BootstrapData, UserWorkstation, WorkbenchNotification } from '../types';
import { StatusTag } from '../components/StatusTag';
import { Drawer } from '../components/Drawer';

interface CheckinPageProps {
  boot: BootstrapData;
  refreshSeq?: number;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
  onNavigate: (view: string) => void;
  onUnreadChange?: (count: number) => void;
  onOpenDeskQr?: (token: string) => void;
}

interface TodayPayload {
  campusDay?: boolean;
  today: string;
  now: string;
  user: {
    id: string;
    name: string;
    employeeNo: string;
    memberType: string;
    exemptAttendance: boolean;
    exemptReason: string;
  };
  workstations: UserWorkstation[];
  todayBookings: Array<{ id: string; code: string; building_room: string; location_name: string; period: string }>;
  schedule: {
    source: string;
    sourceLabel: string;
    isRestDay: boolean;
    exempt: boolean;
    segments: any[];
  };
  nodes: AttendanceNode[];
  eggSummary?: {
    today: {
      hours: number; ongoingHours: number;
    };
    cultivation?: {
      streakDays: number;
      confirmedStreakDays?: number;
      streakRewardCycle?: number;
      streakProgressInCycle?: number;
      streakDaysToNext?: number;
      justUnlockedCoupon?: boolean;
      makeupCoupons: number;
      focusStatus: string;
      trust?: {
        tier: 'high' | 'normal' | 'watch';
        label: string;
        multiplier: number;
        reason: string;
      };
    };
    month: {
      month: string;
      totalHours: number;
    };
  };
  companionStats?: {
    locationId: string;
    locationShortName: string;
    onlineCount: number;
    selfOnline: boolean;
    topFocusTags: Array<{ tag: string; count: number }>;
  } | null;
  pendingSpotChecks?: Array<{
    campusArea?: boolean;
    id: string;
    date: string;
    locationId?: string | null;
    locationName: string;
    workstationLabel: string;
    expiresAt: string;
  }>;
  recentNotifications?: WorkbenchNotification[];
  unreadNotificationsCount?: number;
}

const FOCUS_TAG_PRESETS = ['写论文', '调代码', '看文献', '做实验', '欢迎讨论', '专注勿扰'];

export function CheckinPage({ boot, refreshSeq = 0, onToast, onNavigate, onUnreadChange, onOpenDeskQr }: CheckinPageProps) {
  const labels = labelsFor(boot);
  const [data, setData] = useState<TodayPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [punching, setPunching] = useState(false);
  const [punchPhase, setPunchPhase] = useState('');
  const [confirmingSpotId, setConfirmingSpotId] = useState('');
  const [liveClock, setLiveClock] = useState('');
  const [selectedNodeKey, setSelectedNodeKey] = useState('');

  // Correction appeal drawer
  const [appealNode, setAppealNode] = useState<AttendanceNode | null>(null);
  const [reasonType, setReasonType] = useState('gps_drift');
  const [reasonDetail, setReasonDetail] = useState('');
  const [requestedTime, setRequestedTime] = useState('');
  const [useCoupon, setUseCoupon] = useState(false);
  const [submittingAppeal, setSubmittingAppeal] = useState(false);
  const [savingFocus, setSavingFocus] = useState(false);
  const [streakOpen, setStreakOpen] = useState(false);
  const [focusOpen, setFocusOpen] = useState(false);
  const [earlyConfirmMode, setEarlyConfirmMode] = useState<'real' | 'demo' | null>(null);
  const [manualQrOpen, setManualQrOpen] = useState(false);
  const [manualQrInput, setManualQrInput] = useState('');
  const [scanningQr, setScanningQr] = useState(false);

  const loadId = React.useRef(0);
  const serverOffset = React.useRef(0);
  const [stale, setStale] = useState(false);
  const load = async (quiet = false) => {
    const id = ++loadId.current;
    if (!quiet) { setLoading(true); setError(''); }
    try {
      const res = await api<TodayPayload>('/api/checkin/today');
      if (id !== loadId.current) return;
      setStale(false);
      setError('');
      // Match the time source that actually accepts or rejects a punch.
      const serverTime = Date.parse(res.now);
      if (Number.isFinite(serverTime)) serverOffset.current = serverTime - Date.now();
      setData(res);
      if (typeof res.unreadNotificationsCount === 'number') {
        onUnreadChange?.(res.unreadNotificationsCount);
      }
    } catch (e: any) {
      if (id !== loadId.current) return;
      if (quiet && data) { setStale(true); return; }
      setError(e.message || '读取今日签到签退状态失败');
    } finally {
      if (id === loadId.current) setLoading(false);
    }
  };

  useEffect(() => { load(); }, [boot.session.userId, boot.session.role, refreshSeq]);

  useLiveRefresh(() => { if (!punching && !loading && !confirmingSpotId && !submittingAppeal) void load(true); }, 30000, true);
  const successTimer = React.useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(successTimer.current), []);
  const showCompleted = (key: string) => {
    window.clearTimeout(successTimer.current);
    setSelectedNodeKey(key);
    successTimer.current = window.setTimeout(() => setSelectedNodeKey(''), 6000);
  };

  // Live Beijing ticking clock for authentic Feishu circular punch button
  const [liveDate, setLiveDate] = useState('');
  useEffect(() => {
    const update = () => {
      const nowSh = new Date(Date.now() + serverOffset.current);
      setLiveClock(new Intl.DateTimeFormat('zh-CN', {
        timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
      }).format(nowSh));
      setLiveDate(new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
      }).format(nowSh));
    };
    update();
    const t = setInterval(update, 1000);
    return () => clearInterval(t);
  }, [data?.now]);

  // Automatically pick the most natural next node to punch
  const activeNode = useMemo(() => {
    if (!data?.nodes.length) return null;
    if (selectedNodeKey) {
      const found = data.nodes.find(n => n.key === selectedNodeKey);
      if (found) return found;
    }
    return data.nodes.find(n => n.status === 'pending' && n.inWindow)
      || data.nodes.find(n => n.status === 'pending')
      || data.nodes.find(n => n.status === 'missing')
      || data.nodes[data.nodes.length - 1];
  }, [data, selectedNodeKey]);

  const currentMinutes = useMemo(() => {
    if (!liveClock) return 0;
    const [h, m] = liveClock.split(':').map(Number);
    return (h || 0) * 60 + (m || 0);
  }, [liveClock]);

  const liveWindow = useMemo(() => {
    if (!activeNode) return { inWindow: false, notOpenYet: false, overdue: false };
    if (!liveClock || !data) {
      return { inWindow: activeNode.inWindow, notOpenYet: activeNode.notOpenYet, overdue: activeNode.overdue };
    }
    const curDate = liveDate || data.today;
    if (activeNode.date < curDate) return { inWindow: false, notOpenYet: false, overdue: true };
    if (activeNode.date > curDate) return { inWindow: false, notOpenYet: true, overdue: false };
    const [sh, sm] = activeNode.scheduledStart.split(':').map(Number);
    const [eh, em] = activeNode.scheduledEnd.split(':').map(Number);
    const startMin = (sh || 0) * 60 + (sm || 0);
    const endMin = (eh || 0) * 60 + (em || 0);
    if (activeNode.kind === 'in') {
      if (currentMinutes < Math.max(activeNode.campusDay ? 360 : 0, startMin - 60)) return { inWindow: false, notOpenYet: true, overdue: false };
      if (currentMinutes >= endMin) return { inWindow: false, notOpenYet: false, overdue: true };
      return { inWindow: true, notOpenYet: false, overdue: false };
    }
    if (activeNode.adHoc) {
      if (currentMinutes < startMin) return { inWindow: false, notOpenYet: true, overdue: false };
      return { inWindow: true, notOpenYet: false, overdue: false };
    }
    if (currentMinutes < startMin) return { inWindow: false, notOpenYet: true, overdue: false };
    const campusOutDeadline = endMin === 1080 ? 1110 : Math.min(1080, endMin + 120);
    if (currentMinutes > (activeNode.campusDay ? campusOutDeadline : endMin + 120)) return { inWindow: false, notOpenYet: false, overdue: true };
    return { inWindow: true, notOpenYet: false, overdue: false };
  }, [activeNode, currentMinutes, liveClock, liveDate, data]);

  const willBeAbnormal = useMemo(() => {
    if (!activeNode || activeNode.status !== 'pending' || !liveWindow.inWindow || activeNode.adHoc) return null;
    const [sh, sm] = activeNode.scheduledTime.split(':').map(Number);
    const schedMin = (sh || 0) * 60 + (sm || 0);
    if (activeNode.kind === 'in' && currentMinutes > schedMin) return '晚到';
    if (activeNode.kind === 'out' && currentMinutes < schedMin) return '提前签退';
    return null;
  }, [activeNode, currentMinutes, liveWindow.inWindow]);

  const handleScanDeskQr = async () => {
    if (!onOpenDeskQr || scanningQr) return;
    if (boot.session.previewing) {
      onToast('角色预览仅供查看，无法扫码打卡', 'error');
      return;
    }
    if (boot.mode === 'demo') {
      setManualQrInput('');
      setManualQrOpen(true);
      return;
    }
    setScanningQr(true);
    try {
      const raw = await scanFeishuQrCode();
      const token = extractDeskTokenFromQr(raw);
      if (!token) {
        onToast('未能从二维码中识别到工位信息，请扫描工位桌牌上的专用二维码', 'error');
        return;
      }
      onOpenDeskQr(token);
    } catch (e: any) {
      if (e?.message !== '已取消扫码') {
        onToast(e?.message || '调起扫码失败，请使用飞书右上角“扫一扫”', 'error');
      }
    } finally {
      setScanningQr(false);
    }
  };

  const handleSubmitManualQr = (e: React.FormEvent) => {
    e.preventDefault();
    const token = extractDeskTokenFromQr(manualQrInput);
    if (!token) {
      onToast('请输入有效的工位二维码链接或 Token', 'error');
      return;
    }
    setManualQrOpen(false);
    setManualQrInput('');
    onOpenDeskQr?.(token);
  };

  const executePunch = async () => {
    if (!activeNode || punching) return;
    setPunching(true);
    setPunchPhase(boot.mode === 'demo' ? '正在获取模拟位置…' : '正在通过飞书获取位置…');
    try {
      const [fix, networkType] = await Promise.all([
        acquirePosition(boot.mode),
        acquireNetworkType(),
      ]);
      setPunchPhase(`正在校验${labels.site}围栏…`);
      const res = await api<{ record: any }>('/api/checkin', {
        date: activeNode.date,
        segmentIndex: activeNode.segmentIndex,
        kind: activeNode.kind,
        latitude: fix.latitude,
        longitude: fix.longitude,
        accuracy: fix.accuracy,
        coordinateSystem: fix.coordinateSystem,
        locatedAt: new Date(fix.timestamp).toISOString(),
        networkType,
      });
      const rec = res.record;
      const statusText = rec.status === 'normal' ? '正常' : rec.status === 'late' ? '晚到' : '提前签退';
      onToast(`${activeNode.kind === 'in' ? '签到' : '签退'}成功（${statusText} · 距中心 ${rec.distance}m）`, 'success');
      showCompleted(activeNode.key);
      await load(true);
    } catch (e: any) {
      onToast(e.message || '操作失败，请重试', 'error');
    } finally {
      setPunching(false);
      setPunchPhase('');
    }
  };

  const handlePunch = async () => {
    if (!activeNode || punching) return;
    if (boot.session.previewing) {
      onToast('角色预览仅供查看，无法提交签到/签退', 'error');
      return;
    }
    if (willBeAbnormal === '提前签退') {
      setEarlyConfirmMode('real');
      return;
    }
    await executePunch();
  };

  const executeDemoQuickPunch = async () => {
    if (!activeNode || punching || boot.mode !== 'demo') return;
    setPunching(true);
    setPunchPhase(`正在使用演示${labels.site}坐标模拟签到/签退…`);
    try {
      const locs = await api<{ locations: any[] }>('/api/locations');
      const loc = locs.locations.find(l => l.id === activeNode.locationId || activeNode.allowedLocationIds?.includes(l.id));
      if (!loc) throw new Error(`未找到对应的演示${labels.site}`);
      await api('/api/checkin', {
        date: activeNode.date,
        segmentIndex: activeNode.segmentIndex,
        kind: activeNode.kind,
        latitude: loc.latitude,
        longitude: loc.longitude,
        accuracy: 15,
        coordinateSystem: loc.coordinateSystem || 'gcj02',
        locatedAt: new Date().toISOString(),
        networkType: 'wifi',
      });
      onToast(`演示${activeNode.kind === 'in' ? '签到' : '签退'}成功`, 'success');
      showCompleted(activeNode.key);
      await load(true);
    } catch (e: any) {
      onToast(e.message || '演示操作失败', 'error');
    } finally {
      setPunching(false);
      setPunchPhase('');
    }
  };

  const handleDemoQuickPunch = async () => {
    if (!activeNode || punching || boot.mode !== 'demo') return;
    if (willBeAbnormal === '提前签退') {
      setEarlyConfirmMode('demo');
      return;
    }
    await executeDemoQuickPunch();
  };

  const handleConfirmSpotCheck = async (spotId: string, spotLocationId?: string | null) => {
    if (boot.session.previewing) return onToast('角色预览仅供查看，无法提交确认', 'error');
    setConfirmingSpotId(spotId);
    try {
      let payload: any;
      if (boot.mode === 'demo') {
        const locs = await api<{ locations: any[] }>('/api/locations');
        const loc = (spotLocationId && locs.locations.find(l => l.id === spotLocationId)) || locs.locations[0];
        if (!loc) throw new Error(`未找到对应的演示工作${labels.site}`);
        payload = {
          latitude: loc.latitude,
          longitude: loc.longitude,
          accuracy: 15,
          coordinateSystem: loc.coordinateSystem || 'gcj02',
          locatedAt: new Date().toISOString(),
          networkType: 'wifi',
        };
      } else {
        const [fix, networkType] = await Promise.all([
          acquirePosition(boot.mode),
          acquireNetworkType(),
        ]);
        payload = {
          latitude: fix.latitude,
          longitude: fix.longitude,
          accuracy: fix.accuracy,
          coordinateSystem: fix.coordinateSystem,
          locatedAt: new Date(fix.timestamp).toISOString(),
          networkType,
        };
      }
      const res = await api<{ spotCheck: any }>(`/api/spot-checks/${encodeURIComponent(spotId)}/confirm`, payload);
      const target = data?.pendingSpotChecks?.find(p => p.id === spotId)?.campusArea ? '在校' : '在位';
        onToast(`${target}确认已提交`, 'success');
      await load();
    } catch (e: any) {
      onToast(e.message || '抽查确认失败', 'error');
      if (e.status === 409) await load(true);
    } finally {
      setConfirmingSpotId('');
    }
  };

  const handleSetFocusStatus = async (tag: string) => {
    if (boot.session.previewing || savingFocus) return;
    const current = data?.eggSummary?.cultivation?.focusStatus || '';
    const next = current === tag ? '' : tag;
    setSavingFocus(true);
    try {
      await api('/api/me/focus-status', { focusStatus: next }, 'PUT');
      await load();
    } catch (e: any) {
      onToast(e.message || '状态更新失败', 'error');
    } finally {
      setSavingFocus(false);
    }
  };

  const openAppeal = (node: AttendanceNode) => {
    setAppealNode(node);
    setReasonType('gps_drift');
    setReasonDetail('');
    setRequestedTime(node.scheduledTime);
    setUseCoupon(false);
  };

  const submitAppeal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!appealNode) return;
    setSubmittingAppeal(true);
    try {
      const res = await api<{ correction: any }>('/api/corrections', {
        date: appealNode.date,
        segmentIndex: appealNode.segmentIndex,
        kind: appealNode.kind,
        reasonType,
        correctionArea: new FormData(e.currentTarget as HTMLFormElement).get('correctionArea') || undefined,
        reasonDetail,
        requestedTime: useCoupon ? appealNode.scheduledTime : requestedTime,
        useCoupon,
      });
      if (res.correction?.status === 'approved') {
        onToast('已使用「忘签补救卡」自动补签通过，无需等待审核！', 'success');
      } else {
        onToast('补签申诉已提交，等待组长或管理员审核', 'success');
      }
      setAppealNode(null);
      await load();
    } catch (err: any) {
      onToast(err.message || '提交失败', 'error');
    } finally {
      setSubmittingAppeal(false);
    }
  };

  if (loading) {
    return <div className="checkin-wrap"><div className="ud-card"><div className="ud-card-body" style={{ textAlign: 'center', padding: 48, color: 'var(--ink-secondary)' }}>正在加载今日签到签退状态…</div></div></div>;
  }

  if (error || !data) {
    return (
      <div className="checkin-wrap">
        <div className="ud-banner danger">
          <AlertCircle size={18} style={{ flexShrink: 0, marginTop: 2 }} />
          <div>
            <div style={{ fontWeight: 600 }}>暂时无法读取今日签到签退状态</div>
            <div style={{ marginTop: 4 }}>{error}</div>
            <button className="ud-btn sm" style={{ marginTop: 10 }} onClick={() => load()}>重试</button>
          </div>
        </div>
      </div>
    );
  }

  const primaryWs = data.workstations.find(w => w.isPrimary) || data.workstations[0];
  const area = data.schedule.segments.find(s => s.campusArea);
  const campusDay = data.nodes.length ? data.nodes.some(n => n.campusDay) : data.campusDay;
  const needsSetup = !campusDay && !boot.session.groupId && !data.nodes.length && !data.user.exemptAttendance;
  const allCompleted = data.nodes.length > 0 && data.nodes.every(n => n.status !== 'pending' && n.status !== 'missing');
  const canTapCircle = Boolean(activeNode && !boot.session.previewing && activeNode.status === 'pending' && liveWindow.inWindow && !activeNode.missingLocation);

  const weekdayCn = ['日', '一', '二', '三', '四', '五', '六'][new Date(`${data.today}T12:00:00Z`).getUTCDay()];

  return (
    <div className="checkin-wrap">
      {stale && <div role="status" className="ud-banner">网络异常，当前显示上一次的状态。<button className="ud-btn sm" onClick={() => load()}>重新获取</button></div>}
      {/* Active Spot-Check Egg Card */}
      {data.pendingSpotChecks && data.pendingSpotChecks.length > 0 && (
        <div className="ud-card" style={{ marginBottom: 12, borderColor: '#b388ff', background: 'linear-gradient(135deg, #f7f3ff 0%, #fff8eb 100%)' }}>
          <div className="ud-card-body" style={{ padding: '14px 16px', display: 'grid', gap: 10 }}>
            {data.pendingSpotChecks.map(sc => {
              const expired = Date.parse(sc.expiresAt) <= Date.now() + serverOffset.current;
              return (
              <div key={sc.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 14, color: 'var(--purple-ink)' }}>
                    <Sparkles size={15} />
                    <span>签到彩蛋 · {sc.campusArea ? '在校确认' : '在位确认'}（{formatShanghaiTime(sc.expiresAt)} 前确认）</span>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--ink-secondary)', marginTop: 3 }}>
                    {sc.locationName}{sc.workstationLabel && sc.locationId && <SeatMapLink boot={boot} locationId={sc.locationId} focusUserId={data.user.id} initialDate={sc.date}>{sc.workstationLabel}</SeatMapLink>} · {sc.campusArea ? '任选一个区域确认定位' : `请在指定${labels.site}确认定位`}
                  </div>
                </div>
                <button
                  type="button"
                  className="ud-btn primary sm"
                  style={expired ? { background: 'var(--ink-tertiary)', borderColor: 'var(--ink-tertiary)' } : { background: '#7f3bf5', borderColor: '#7f3bf5' }}
                  disabled={expired || boot.session.previewing || !!confirmingSpotId}
                  onClick={() => handleConfirmSpotCheck(sc.id, sc.locationId || area?.locationIds?.[0])}
                >
                  <Gem size={13} />{expired ? '已超时' : confirmingSpotId === sc.id ? '定位确认中…' : sc.campusArea ? '确认在校' : '确认在位'}
                </button>
              </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Compact Single-Row Profile Header (Streak welfare expands on tap) */}
      <div className="checkin-profile-card">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            <div className="lark-avatar">
              {boot.session.avatarUrl ? <img src={boot.session.avatarUrl} alt="" /> : data.user.name.slice(0, 1)}
            </div>
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <strong style={{ fontSize: 15, whiteSpace: 'nowrap' }}>{data.user.name}</strong>
                {data.user.exemptAttendance && <span className="ud-tag purple">免签</span>}
              </div>
              <div style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>周{weekdayCn}{campusDay ? ' · 校内日班' : !primaryWs && ' · 未绑工位'}</div>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            {!data.user.exemptAttendance && data.eggSummary?.cultivation && (
              <button
                type="button"
                data-tour="streak-badge"
                className="ud-tag amber"
                style={{ cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 3, padding: '4px 8px' }}
                onClick={() => setStreakOpen(v => !v)}
                aria-expanded={streakOpen}
                aria-label="查看连续签到福利"
                title="点击展开连续签到福利"
              >
                <Flame size={12} />
                <span className="tabular">连签 {data.eggSummary.cultivation.streakDays} 天</span>
                {(data.eggSummary.cultivation.makeupCoupons || 0) > 0 && (
                  <span style={{ marginLeft: 2, color: 'var(--teal-ink)', fontWeight: 700 }}>· 补救卡×{data.eggSummary.cultivation.makeupCoupons}</span>
                )}
                <ChevronDown size={12} style={{ transform: streakOpen ? 'rotate(180deg)' : 'none', transition: 'transform 0.15s' }} />
              </button>
            )}
            <button className="ud-btn ghost sm" style={{ padding: '0 6px' }} onClick={() => load()} title="刷新">
              <RefreshCw size={14} />
            </button>
          </div>
        </div>

        {primaryWs && <div className="my-seat-links">
          {data.workstations.map(w => <SeatMapLink boot={boot} key={w.workstationId}
            locationId={w.locationId} focusDeskId={w.workstationId}>
            {w.isPrimary && data.workstations.length > 1 ? '主工位' : '工位图'} · {w.displayCode || w.code}
          </SeatMapLink>)}
        </div>}

        {/* Expandable Continuous Check-in Welfare Panel */}
        {!data.user.exemptAttendance && data.eggSummary?.cultivation && (streakOpen || data.eggSummary.cultivation.justUnlockedCoupon) && (() => {
          const c = data.eggSummary.cultivation;
          const cycle = c.streakRewardCycle || 3;
          const prog = c.streakProgressInCycle ?? (c.streakDays % cycle);
          const toNext = c.streakDaysToNext ?? (cycle - prog);
          return (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', padding: '8px 10px', borderRadius: 8, background: 'var(--bg-sidebar)', fontSize: 12, color: 'var(--ink-secondary)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Ticket size={14} color="var(--teal-ink)" style={{ flexShrink: 0 }} />
                <span>
                  每连签满 <strong style={{ color: 'var(--ink-primary)' }}>{cycle} 天</strong> 赠 1 张「忘签补救卡」（免审批补签 · 周末/上课/请假不断档）
                </span>
              </div>
              <span className="tabular" style={{ fontWeight: 600, color: 'var(--teal-ink)' }}>
                {c.justUnlockedCoupon ? '🎉 刚解锁 1 张补救卡！' : `当前 ${prog}/${cycle} · 再连签 ${toNext} 天领卡`}
              </span>
            </div>
          );
        })()}
      </div>

      {/* Main Circular Check-in Hero Card (Immediately prominent on mobile) */}
      <div className="checkin-hero-card" data-tour="punch-hero">
        {data.user.exemptAttendance ? (
          <>
            <div className="punch-circle-wrap">
              <div className="punch-circle-halo done" />
              <div className="punch-circle-btn done" style={{ cursor: 'default' }}>
                <ShieldCheck size={36} />
                <span className="punch-circle-label">免签</span>
              </div>
            </div>
            <div>
              <div style={{ fontWeight: 600, fontSize: 15 }}>已开启免签</div>
              <p style={{ fontSize: 13, color: 'var(--ink-secondary)', marginTop: 4 }}>
                {data.user.exemptReason || '组织管理员已为你配置免签权限，无需日常签到签退。'}
              </p>
            </div>
          </>
        ) : data.nodes.length === 0 ? (
          <>
            <div className="punch-circle-wrap">
              <div className="punch-circle-halo" />
              <div className="punch-circle-btn muted" style={{ cursor: 'default' }}>
                <CalendarOff size={34} />
                <span className="punch-circle-label">{needsSetup ? '待分组' : '今日休息'}</span>
              </div>
            </div>
            <div>
              <div style={{ fontWeight: 600, fontSize: 15 }}>{data.schedule.sourceLabel || '今日未安排排班时段'}</div>
              <p style={{ fontSize: 13, color: 'var(--ink-secondary)', marginTop: 4 }}>
                 {needsSetup ? '暂未加入考勤组，但你也可以直接扫描空闲工位二维码在岗打卡；如需固定分组与排班请联系组织管理员。' : '今日无排班，来现场空工位扫码同样可以计时打卡并按基地标准计发奖励。'}
              </p>
            </div>
          </>
        ) : allCompleted && !selectedNodeKey ? (
          <>
            <div className="punch-circle-wrap">
              <div className="punch-circle-halo done" />
              <div className="punch-circle-btn done" style={{ cursor: 'default' }}>
                <CheckCircle2 size={38} />
                <span className="punch-circle-label">今日已完成</span>
                <span className="punch-circle-clock">{liveClock}</span>
              </div>
            </div>
            <div style={{ fontSize: 13, color: 'var(--ink-secondary)' }}>
              今日所有签到/签退节点均已完成，辛苦了！
            </div>
          </>
        ) : activeNode ? (
          <>
            <div className="punch-circle-wrap">
              <div className={`punch-circle-halo ${punching ? 'pulsing' : ''} ${activeNode.record ? (activeNode.record.status === 'late' || activeNode.record.status === 'early' ? 'warn' : 'done') : willBeAbnormal ? 'warn' : ''}`} />
              <button
                type="button"
                className={`punch-circle-btn ${activeNode.record ? (activeNode.record.status === 'late' || activeNode.record.status === 'early' ? 'warn' : 'done') : !canTapCircle ? 'muted' : willBeAbnormal ? 'warn' : ''}`}
                disabled={!canTapCircle || punching}
                onClick={handlePunch}
              >
                {activeNode.record ? (
                  <>
                    {activeNode.record.status === 'late' || activeNode.record.status === 'early'
                      ? <AlertCircle size={32} />
                      : <CheckCircle2 size={32} />}
                    <span className="punch-circle-label">
                      {activeNode.kind === 'in'
                        ? (activeNode.record.status === 'late' ? '迟到已签' : '已签到')
                        : (activeNode.record.status === 'early' ? '已提前签退' : '已签退')}
                    </span>
                    <span className="punch-circle-clock">{formatShanghaiTime(activeNode.record.punchedAt)}</span>
                  </>
                ) : activeNode.status === 'in_class' ? (
                  <>
                    <BookOpen size={30} />
                    <span className="punch-circle-label">上课中</span>
                    <span className="punch-circle-clock">{activeNode.courses[0]?.start}</span>
                  </>
                ) : activeNode.status === 'on_leave' ? (
                  <>
                    <CheckCircle2 size={30} />
                    <span className="punch-circle-label">已请假</span>
                    <span className="punch-circle-clock">自动免签</span>
                  </>
                ) : activeNode.status === 'missing' ? (
                  <>
                    <Clock size={30} />
                    <span className="punch-circle-label">{activeNode.kind === 'out' ? '未签退' : '未签到'}</span>
                    <span className="punch-circle-clock">{activeNode.scheduledTime}</span>
                  </>
                ) : (
                  <>
                    {!punching && activeNode.kind === 'in' && <Gem size={20} style={{ marginBottom: 1 }} />}
                    <span className="punch-circle-label" style={{ fontSize: 18 }}>
                      {punching ? '定位中…' : activeNode.kind === 'in' ? '签到' : willBeAbnormal ? '提前签退' : '签退'}
                    </span>
                    <span className="punch-circle-clock">{liveClock}</span>
                    {willBeAbnormal && !punching && (
                      <span style={{ fontSize: 12, background: 'rgba(0,0,0,0.25)', padding: '1px 7px', borderRadius: 99 }}>
                        {willBeAbnormal === '提前签退' ? `计划 ${activeNode.scheduledEnd}` : '将记为晚到'}
                      </span>
                    )}
                  </>
                )}
              </button>
            </div>

            {punchPhase && (
              <div style={{ fontSize: 12, color: 'var(--lark-blue)', fontWeight: 500 }}>{punchPhase}</div>
            )}

            {/* Location & Workstation Capsule */}
            {activeNode.campusDay && <div className="day-hint">
              {area ? '签到、抽查、签退可在以下区域任选' : '按今日主工位签到、抽查和签退'} · 18:00 后关闭打卡
            </div>}
            <div className="checkin-loc-pill">
              <MapPin size={14} color={activeNode.missingLocation ? 'var(--red)' : 'var(--lark-blue)'} style={{ flexShrink: 0 }} />
              <span style={{ minWidth: 0, whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
                {activeNode.missingLocation
                  ? activeNode.campusDay ? '日班区域不可用，请联系管理员' : `尚未绑定工位与工作${labels.site}，请联系管理员`
                  : activeNode.workstationLabel && activeNode.locationId
                    ? <SeatMapLink boot={boot} locationId={activeNode.locationId} focusUserId={data.user.id}>{activeNode.locationShortName || activeNode.locationName} · {activeNode.workstationLabel.split(' · ')[0]}</SeatMapLink>
                    : area?.locationName || activeNode.locationShortName || activeNode.locationName}
              </span>
            </div>

            <div style={{ fontSize: 12, color: 'var(--ink-secondary)', lineHeight: 1.5 }}>
              {activeNode.status === 'in_class' ? (
                <>上课中：{activeNode.courses.map(c => `${c.courseName}（${c.start}-${c.end}）`).join('；')}</>
              ) : activeNode.status === 'on_leave' ? (
                <>已请假，本时段免签</>
              ) : activeNode.record ? (
                <>
                  <StatusTag status={activeNode.record.status} />
                  {activeNode.adHoc && <> · 自由扫码</>}
                  {activeNode.record.distance !== null && <> · 距{labels.site} {activeNode.record.distance}m</>}
                </>
              ) : activeNode.adHoc ? (
                <>自由扫码在岗中（离开时点上方按钮或再扫桌牌即可签退）</>
              ) : liveWindow.notOpenYet ? (
                <>暂未到时间（签到可提前 1 小时开放）</>
              ) : activeNode.status === 'missing' || liveWindow.overdue ? (
                <>该时段已结束，可直接发起补签</>
              ) : (
                <>本时段 {activeNode.scheduledStart}–{activeNode.scheduledEnd}</>
              )}
            </div>

            {/* Inline Quick Actions */}
            {(boot.mode === 'demo' && canTapCircle) || (['missing', 'late', 'early'].includes(activeNode.status) && (!activeNode.correction || activeNode.correction.status === 'rejected')) || activeNode.correction ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 8 }}>
                {boot.mode === 'demo' && canTapCircle && (
                  <button type="button" className="ud-btn sm" onClick={handleDemoQuickPunch} disabled={punching || boot.session.previewing}>
                    <Sparkles size={13} />演示一键{activeNode.kind === 'in' ? '签到' : '签退'}
                  </button>
                )}
                {['missing', 'late', 'early'].includes(activeNode.status) && (!activeNode.correction || activeNode.correction.status === 'rejected') && (
                  <button
                    type="button"
                    className="ud-btn sm primary"
                    disabled={boot.session.previewing}
                    onClick={() => openAppeal(activeNode)}
                  >
                    {activeNode.correction?.status === 'rejected' ? '重新申诉 / 补救卡' : '申请补签 / 申诉'}
                  </button>
                )}
                {activeNode.correction && (
                  <span className={`ud-tag ${activeNode.correction.status === 'rejected' ? 'red' : 'blue'}`}>
                    补签：{activeNode.correction.status === 'pending' ? '审核中' : activeNode.correction.status === 'approved' ? '已通过' : '已驳回'}
                  </span>
                )}
              </div>
            ) : null}
          </>
        ) : null}

        {/* Desk QR Scan Check-in Action (Works for unbound desks, shared seats, and unscheduled days) */}
        {!data.user.exemptAttendance && onOpenDeskQr && (
          <div style={{ display: 'flex', justifyContent: 'center', width: '100%', marginTop: 2 }}>
            <button
              type="button"
              className="ud-btn sm"
              disabled={scanningQr || punching || boot.session.previewing}
              onClick={handleScanDeskQr}
              style={{ borderColor: 'var(--lark-blue-border)', color: 'var(--lark-blue)', background: 'var(--lark-blue-tint)' }}
            >
              <QrCode size={14} />
              {scanningQr ? '正在调起扫码…' : '扫工位二维码打卡（空座认领 / 无排班可用）'}
            </button>
          </div>
        )}

        {/* Compact Integrated 4-Node Strip inside Hero Card */}
        {data.nodes.length > 0 && (
          <div className="checkin-node-strip">
            {data.nodes.map(node => {
              const isSelected = activeNode?.key === node.key;
              const cls = node.record
                ? 'done'
                : node.status === 'missing'
                  ? 'missing'
                  : ['on_leave', 'in_class'].includes(node.status)
                    ? 'excused'
                    : isSelected ? 'active' : '';
              return (
                <button
                  key={node.key}
                  type="button"
                  className={`checkin-node-pill ${cls}`}
                  onClick={() => { window.clearTimeout(successTimer.current); setSelectedNodeKey(node.key); }}
                >
                  <span className="tabular" style={{ fontSize: 12, fontWeight: 600, color: 'var(--ink-primary)' }}>
                    {node.adHoc ? (node.kind === 'in' ? '扫码签' : '扫码退') : `${node.scheduledTime} ${node.kind === 'in' ? '签' : '退'}`}
                  </span>
                  <span style={{ fontSize: 11, color: node.record ? (node.record.status === 'late' || node.record.status === 'early' ? 'var(--amber-ink)' : 'var(--green-ink)') : node.status === 'missing' ? 'var(--red-ink)' : 'var(--ink-secondary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '100%' }}>
                    {node.record
                      ? formatShanghaiTime(node.record.punchedAt).slice(0, 5)
                      : node.status === 'in_class'
                        ? '上课免签'
                        : node.status === 'on_leave'
                          ? '请假免签'
                          : node.status === 'missing'
                            ? (node.kind === 'out' ? '未签退' : '未签到')
                            : isSelected ? '当前' : '待操作'}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {data.eggSummary && !needsSetup && !data.user.exemptAttendance && (
        <div className="ud-card" data-tour="hours-ledger">
          <div className="ud-card-body" style={{ display:'flex',alignItems:'center',justifyContent:'space-between',gap:8 }}>
            <div>今日工时 <strong>{data.eggSummary.today.hours} h</strong>
              <div className="ud-field-hint">本月累计 {data.eggSummary.month.totalHours} h</div>
            </div>
            <button type="button" className="ud-btn text sm" onClick={()=>onNavigate('reports')}>月历明细 <ChevronRight size={13}/></button>
          </div>
        </div>
      )}

      {/* Ultra-Clean Companion & Collapsible Focus Status Row */}
      {data.companionStats && !data.user.exemptAttendance && (
        <div className="ud-card">
          <div className="ud-card-body companion-status" style={{ padding: '11px 14px', display: 'grid', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--ink-secondary)', minWidth: 0 }}>
                <Users size={14} color="var(--lark-blue)" style={{ flexShrink: 0 }} />
                <span style={{ overflowWrap: 'anywhere', lineHeight: 1.5 }}>
                  {data.companionStats.onlineCount > 0 ? (
                    <>{data.companionStats.locationShortName} <strong className="tabular" style={{ color: 'var(--lark-blue)' }}>{data.companionStats.onlineCount}</strong> 位同学已签到</>
                  ) : (
                    <>{data.companionStats.locationShortName} 暂无人在线</>
                  )}
                </span>
              </div>
              <button
                type="button"
                className="ud-tag blue"
                style={{ cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 3, flexShrink: 0 }}
                onClick={() => setFocusOpen(v => !v)}
              >
                <span>{data.eggSummary?.cultivation?.focusStatus || '设今日状态'}</span>
                <ChevronDown size={12} style={{ transform: focusOpen ? 'rotate(180deg)' : 'none', transition: 'transform 0.15s' }} />
              </button>
            </div>

            {focusOpen && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', paddingTop: 4, borderTop: '1px solid var(--border-subtle)' }}>
                {FOCUS_TAG_PRESETS.map(tag => {
                  const active = data.eggSummary?.cultivation?.focusStatus === tag;
                  return (
                    <button
                      key={tag}
                      type="button"
                      disabled={savingFocus}
                      onClick={() => { handleSetFocusStatus(tag); setFocusOpen(false); }}
                      style={{
                        border: `1px solid ${active ? 'var(--lark-blue)' : 'var(--border-card)'}`,
                        background: active ? 'var(--blue-bg)' : 'var(--bg-surface)',
                        color: active ? 'var(--lark-blue)' : 'var(--ink-secondary)',
                        borderRadius: 99,
                        padding: '4px 11px',
                        fontSize: 12,
                        fontWeight: active ? 600 : 400,
                        cursor: 'pointer',
                      }}
                    >
                      {tag}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

        {(boot.session.role !== 'user' || !!boot.session.managedLocationIds?.length) && (
          <button
            type="button"
            className="ud-card"
            style={{ padding: '12px 14px', textAlign: 'left', display: 'flex', alignItems: 'center', gap: 10 }}
            onClick={() => onNavigate('workstations')}
          >
            <div style={{ width: 34, height: 34, borderRadius: 8, background: 'var(--purple-bg)', color: 'var(--purple-ink)', display: 'grid', placeItems: 'center', flexShrink: 0 }}>
              <Armchair size={18} />
            </div>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 600, fontSize: 13 }}>房间工位图</div>
              <div style={{ fontSize: 11, color: 'var(--ink-secondary)' }}>查看各{labels.site}在线与共享工位</div>
            </div>
          </button>
        )}

      {/* In-app Early Checkout Confirmation Drawer (replaces blocking window.confirm) */}
      <Drawer
        open={earlyConfirmMode !== null}
        title="确认提前签退"
        subtitle={activeNode ? `计划 ${activeNode.scheduledEnd} 签退` : ''}
        onClose={() => setEarlyConfirmMode(null)}
        footer={(
          <>
            <button type="button" className="ud-btn" onClick={() => setEarlyConfirmMode(null)}>继续在岗</button>
            <button
              type="button"
              className="ud-btn primary"
              style={{ background: 'var(--amber-ink)', borderColor: 'var(--amber-ink)' }}
              disabled={punching}
              onClick={async () => {
                const mode = earlyConfirmMode;
                setEarlyConfirmMode(null);
                if (mode === 'demo') await executeDemoQuickPunch();
                else if (mode === 'real') await executePunch();
              }}
            >
              确认提前签退
            </button>
          </>
        )}
      >
        <p style={{ fontSize: 13, lineHeight: 1.7, color: 'var(--ink-secondary)' }}>
          当前早于计划签退时间（<strong className="tabular">{activeNode?.scheduledEnd}</strong>），现在操作将记为「提前签退」，本段工时按实际签到至签退时间核算。确定现在签退吗？
        </p>
      </Drawer>

      {/* Appeal Drawer */}
      <Drawer
        open={Boolean(appealNode)}
        title="申请补签 / 异常申诉"
        subtitle={appealNode ? `${appealNode.date} · ${appealNode.scheduledTime} ${appealNode.kind === 'in' ? '签到' : '签退'} · ${appealNode.locationName}` : ''}
        onClose={() => setAppealNode(null)}
        footer={
          <>
            <button type="button" className="ud-btn" onClick={() => setAppealNode(null)}>取消</button>
            <button type="submit" form="appeal-form" className="ud-btn primary" disabled={submittingAppeal}>
              {submittingAppeal ? '提交中…' : useCoupon ? '使用补救卡立即通过' : '提交审核'}
            </button>
          </>
        }
      >
        <form id="appeal-form" onSubmit={submitAppeal}>
          <CorrectionArea key={appealNode?.segmentIndex} areas={appealNode?.correctionAreas} />
          {(data.eggSummary?.cultivation?.makeupCoupons || 0) > 0 && (
            <div style={{ marginBottom: 14, padding: '10px 12px', borderRadius: 8, background: 'var(--purple-bg)', border: '1px solid #d9c2ff' }}>
              <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={useCoupon}
                  onChange={e => setUseCoupon(e.target.checked)}
                  style={{ marginTop: 2 }}
                />
                <div>
                  <div style={{ fontWeight: 600, fontSize: 13, color: 'var(--purple-ink)' }}>
                    使用 1 张「忘签补救卡」（当前剩余 {data.eggSummary?.cultivation?.makeupCoupons} 张）
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--ink-secondary)', marginTop: 2 }}>
                    按排班时间自动补签，不能补未来时间。如需修改实际时间，请取消勾选后提交审核。
                  </div>
                </div>
              </label>
            </div>
          )}
          <div className="ud-field">
            <label className="ud-field-label">申诉原因</label>
            <select className="ud-select" value={reasonType} onChange={e => setReasonType(e.target.value)}>
              {Object.entries(boot.correctionReasons).map(([k, label]) => (
                <option key={k} value={k}>{label}</option>
              ))}
            </select>
          </div>
          <div className="ud-field">
            <label className="ud-field-label">实际到岗/离岗时间</label>
            <input type="time" className="ud-input" disabled={useCoupon} value={useCoupon ? appealNode?.scheduledTime || '' : requestedTime} onChange={e => setRequestedTime(e.target.value)} required />
          </div>
          <div className="ud-field">
            <label className="ud-field-label">详细说明</label>
            <textarea
              className="ud-textarea"
              placeholder="例如 08:55 已到指定区域，当时室内定位未刷新。"
              value={reasonDetail}
              onChange={e => setReasonDetail(e.target.value)}
              required
            />
            <span className="ud-field-hint">无需上传照片（满足涉密/政府办公场所规定），提交后飞书卡片自动通知组长/管理员。</span>
          </div>
        </form>
      </Drawer>

      <Drawer
        open={manualQrOpen}
        title="模拟扫描工位二维码"
        subtitle="本地演示模式下可输入工位二维码链接或 Token；正式环境直接用飞书“扫一扫”即可"
        onClose={() => setManualQrOpen(false)}
        footer={
          <>
            <button type="button" className="ud-btn" onClick={() => setManualQrOpen(false)}>取消</button>
            <button type="submit" form="manual-qr-form" className="ud-btn primary" disabled={!manualQrInput.trim()}>
              识别工位
            </button>
          </>
        }
      >
        <form id="manual-qr-form" onSubmit={handleSubmitManualQr}>
          <div className="ud-field">
            <label className="ud-field-label">工位二维码链接或 Token</label>
            <input
              type="text"
              className="ud-input"
              placeholder="粘贴 #desk=... 链接或工位 Token"
              value={manualQrInput}
              onChange={e => setManualQrInput(e.target.value)}
              required
            />
            <span className="ud-field-hint">提示：管理员可在「{labels.site}与工位 → 配置工位 → 工位二维码 / 打印桌牌」中查看并测试任意工位二维码。</span>
          </div>
        </form>
      </Drawer>
    </div>
  );
}
