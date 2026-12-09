import React, { useEffect, useMemo, useState } from 'react';
import {
  MapPin, CheckCircle2, Clock, BookOpen, ShieldCheck, AlertCircle,
  Armchair, CalendarOff, Sparkles, RefreshCw, Gem, Flame, Ticket, Users,
} from 'lucide-react';
import { api, acquirePosition, acquireNetworkType, formatShanghaiTime } from '../api/client';
import type { AttendanceNode, BootstrapData, UserWorkstation } from '../types';
import { StatusTag } from '../components/StatusTag';
import { Drawer } from '../components/Drawer';

interface CheckinPageProps {
  boot: BootstrapData;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
  onNavigate: (view: string) => void;
}

interface TodayPayload {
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
    unitRmb: number;
    nextWithdrawDate?: string;
    prevMonthWithdrawal?: {
      id: string | null;
      month: string;
      workStones: number;
      bonusStones: number;
      totalStones: number;
      amountRmb: number;
      status: 'none' | 'accruing' | 'available' | 'requested' | 'paid';
      canRequest: boolean;
      availableFrom: string;
      requestedAt: string | null;
      paidAt: string | null;
    };
    today: {
      hours: number;
      ongoingHours: number;
      projectedHours?: number;
      percent?: number;
      completedPercent?: number;
      stage?: 'idle' | 'warming' | 'gathering' | 'full';
      hint?: string;
      bonusEggs?: number;
      eggs: number;
      tier: 'full' | 'partial' | 'none';
      eggLabel: string;
      eggDecimal: number;
      rewardRmb: number;
      punchedCount: number;
      totalNodes: number;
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
      from: string;
      to: string;
      totalHours: number;
      workEggs?: number;
      eggs: number;
      eggLabel: string;
      eggDecimal: number;
      bonusEggs?: number;
      rewardRmb: number;
      fullDays: number;
      partialDays: number;
      qualifiedDays: number;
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
    id: string;
    date: string;
    locationName: string;
    workstationLabel: string;
    expiresAt: string;
  }>;
}

const FOCUS_TAG_PRESETS = ['写论文', '调代码', '看文献', '做实验', '欢迎讨论', '专注勿扰'];

export function CheckinPage({ boot, onToast, onNavigate }: CheckinPageProps) {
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
  const [requestingWithdraw, setRequestingWithdraw] = useState(false);

  const load = async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api<TodayPayload>('/api/checkin/today');
      setData(res);
    } catch (e: any) {
      setError(e.message || '读取今日签到签退状态失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, [boot.session.userId, boot.session.role]);

  // Live Beijing ticking clock for authentic Feishu circular punch button
  useEffect(() => {
    const update = () => {
      setLiveClock(new Intl.DateTimeFormat('zh-CN', {
        timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
      }).format(new Date()));
    };
    update();
    const t = setInterval(update, 1000);
    return () => clearInterval(t);
  }, []);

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

  const willBeAbnormal = useMemo(() => {
    if (!activeNode || activeNode.status !== 'pending') return null;
    const [sh, sm] = activeNode.scheduledTime.split(':').map(Number);
    const schedMin = (sh || 0) * 60 + (sm || 0);
    if (activeNode.kind === 'in' && currentMinutes > schedMin) return '晚到';
    if (activeNode.kind === 'out' && currentMinutes < schedMin) return '提前签退';
    return null;
  }, [activeNode, currentMinutes]);

  const handlePunch = async () => {
    if (!activeNode || punching) return;
    if (boot.session.previewing) {
      onToast('角色预览仅供查看，无法提交签到/签退', 'error');
      return;
    }
    setPunching(true);
    setPunchPhase('正在通过飞书获取位置…');
    try {
      const [fix, networkType] = await Promise.all([
        acquirePosition(boot.mode),
        acquireNetworkType(),
      ]);
      setPunchPhase('正在校验基地围栏…');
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
      setSelectedNodeKey('');
      await load();
    } catch (e: any) {
      onToast(e.message || '操作失败，请重试', 'error');
    } finally {
      setPunching(false);
      setPunchPhase('');
    }
  };

  const handleDemoQuickPunch = async () => {
    if (!activeNode || punching || boot.mode !== 'demo') return;
    setPunching(true);
    setPunchPhase('正在使用演示基地坐标模拟签到/签退…');
    try {
      const locs = await api<{ locations: any[] }>('/api/locations');
      const loc = locs.locations.find(l => l.id === activeNode.locationId);
      if (!loc) throw new Error('未找到对应的演示基地地点');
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
      setSelectedNodeKey('');
      await load();
    } catch (e: any) {
      onToast(e.message || '演示操作失败', 'error');
    } finally {
      setPunching(false);
      setPunchPhase('');
    }
  };

  const handleConfirmSpotCheck = async (spotId: string) => {
    if (boot.session.previewing) return onToast('角色预览仅供查看，无法提交确认', 'error');
    setConfirmingSpotId(spotId);
    try {
      let payload: any;
      if (boot.mode === 'demo') {
        const locs = await api<{ locations: any[] }>('/api/locations');
        const loc = locs.locations[0];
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
      const sc = res.spotCheck;
      if (Number(sc?.bonusEggs || 0) > 0) {
        onToast(`✨ 确认在位！顺手领到 +${sc.bonusEggs} 灵石（= ¥${sc.bonusEggs}）`, 'success');
      } else {
        onToast('在位确认已提交', 'success');
      }
      await load();
    } catch (e: any) {
      onToast(e.message || '抽查确认失败', 'error');
    } finally {
      setConfirmingSpotId('');
    }
  };

  const handleRequestWithdrawal = async (month: string) => {
    if (boot.session.previewing || requestingWithdraw) return;
    setRequestingWithdraw(true);
    try {
      const res = await api<{ withdrawal: any }>('/api/withdrawals/request', { month });
      onToast(`已提交 ${month} 提现申请（${res.withdrawal.totalStones} 灵石 = ¥${res.withdrawal.amountRmb}），等待发放`, 'success');
      await load();
    } catch (e: any) {
      onToast(e.message || '提交提现申请失败', 'error');
    } finally {
      setRequestingWithdraw(false);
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
        reasonDetail,
        requestedTime,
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
            <button className="ud-btn sm" style={{ marginTop: 10 }} onClick={load}>重试</button>
          </div>
        </div>
      </div>
    );
  }

  const primaryWs = data.workstations.find(w => w.isPrimary) || data.workstations[0];
  const allCompleted = data.nodes.length > 0 && data.nodes.every(n => n.status !== 'pending' && n.status !== 'missing');
  const canTapCircle = Boolean(activeNode && activeNode.status === 'pending' && activeNode.inWindow && !activeNode.missingLocation);

  const weekdayCn = ['日', '一', '二', '三', '四', '五', '六'][new Date(`${data.today}T12:00:00Z`).getUTCDay()];

  return (
    <div className="checkin-wrap">
      {/* Active Spot-Check Egg Card */}
      {data.pendingSpotChecks && data.pendingSpotChecks.length > 0 && (
        <div className="ud-card" style={{ marginBottom: 12, borderColor: '#b388ff', background: 'linear-gradient(135deg, #f7f3ff 0%, #fff8eb 100%)' }}>
          <div className="ud-card-body" style={{ padding: '14px 16px', display: 'grid', gap: 10 }}>
            {data.pendingSpotChecks.map(sc => (
              <div key={sc.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 14, color: 'var(--purple-ink)' }}>
                    <Sparkles size={15} />
                    <span>签到彩蛋 · 你没溜吧？（{formatShanghaiTime(sc.expiresAt)} 前确认）</span>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--ink-secondary)', marginTop: 3 }}>
                    {sc.locationName}{sc.workstationLabel ? ` · ${sc.workstationLabel}` : ''} · 在工位点一下确认，顺手领 +1 灵石
                  </div>
                </div>
                <button
                  type="button"
                  className="ud-btn primary sm"
                  style={{ background: '#7f3bf5', borderColor: '#7f3bf5' }}
                  disabled={confirmingSpotId === sc.id}
                  onClick={() => handleConfirmSpotCheck(sc.id)}
                >
                  <Gem size={13} />{confirmingSpotId === sc.id ? '定位确认中…' : '我在工位！领彩蛋'}
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Compact Feishu Native User & Workstation Header + Continuous Check-in Welfare */}
      <div className="checkin-profile-card" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
            <div className="lark-avatar lg">
              {boot.session.avatarUrl ? <img src={boot.session.avatarUrl} alt="" /> : data.user.name.slice(-1)}
            </div>
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <strong style={{ fontSize: 15 }}>{data.user.name}</strong>
                {data.user.employeeNo && <span className="ud-tag gray">{data.user.employeeNo}</span>}
                {data.user.exemptAttendance && <span className="ud-tag purple">免签</span>}
                {!data.user.exemptAttendance && data.eggSummary?.cultivation && (
                  <span className="ud-tag amber" style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                    <Flame size={11} />
                    连续签到 {data.eggSummary.cultivation.streakDays} 天
                  </span>
                )}
                {!data.user.exemptAttendance && (data.eggSummary?.cultivation?.makeupCoupons || 0) > 0 && (
                  <span className="ud-tag teal" style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                    <Ticket size={11} />忘签补救卡 ×{data.eggSummary?.cultivation?.makeupCoupons}
                  </span>
                )}
              </div>
              <div style={{ fontSize: 12, color: 'var(--ink-secondary)', marginTop: 3 }}>
                {data.today} 周{weekdayCn} · {primaryWs ? `${primaryWs.locationShortName} ${primaryWs.label}` : '暂未绑定主工位'}
              </div>
            </div>
          </div>
          <button className="ud-btn ghost sm" onClick={load} title="刷新状态">
            <RefreshCw size={15} />
          </button>
        </div>

        {/* Continuous Check-in Welfare Strip */}
        {!data.user.exemptAttendance && data.eggSummary?.cultivation && (() => {
          const c = data.eggSummary.cultivation;
          const cycle = c.streakRewardCycle || 5;
          const prog = c.streakProgressInCycle ?? (c.streakDays % cycle);
          const toNext = c.streakDaysToNext ?? (cycle - prog);
          return (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', padding: '7px 10px', borderRadius: 8, background: 'var(--bg-sidebar)', fontSize: 11, color: 'var(--ink-secondary)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <Ticket size={13} color="var(--teal-ink)" />
                <span>
                  <strong style={{ color: 'var(--ink-primary)' }}>连签福利：</strong>
                  每连签满 {cycle} 天赠 1 张「忘签补救卡」（免审批补签 · 周末/上课/请假不断档）
                </span>
              </div>
              <span className="tabular" style={{ fontWeight: 600, color: 'var(--teal-ink)', whiteSpace: 'nowrap' }}>
                {c.justUnlockedCoupon
                  ? '🎉 刚解锁 1 张补救卡！'
                  : `进度 ${prog}/${cycle} 天 · 再连签 ${toNext} 天领卡`}
              </span>
            </div>
          );
        })()}
      </div>

      {/* Shift Progress Strip (Feishu Native Attendance Style) */}
      {data.nodes.length > 0 && (
        <div className="checkin-timeline">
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
                className={`checkin-step ${cls}`}
                onClick={() => setSelectedNodeKey(node.key)}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%' }}>
                  <span style={{ fontSize: 12, fontWeight: 600 }} className="tabular">
                    {node.kind === 'in' ? '签到' : '签退'} {node.scheduledTime}
                  </span>
                  <StatusTag status={node.status} text={node.status === 'pending' ? (node.kind === 'in' ? '待签到' : '待签退') : undefined} />
                </div>
                <div style={{ fontSize: 11, color: 'var(--ink-secondary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', width: '100%' }}>
                  {node.record
                    ? `${formatShanghaiTime(node.record.punchedAt)} ${node.kind === 'in' ? '已签到' : '已签退'}`
                    : node.status === 'in_class'
                      ? `上课中·${node.courses[0]?.courseName || ''}`
                      : node.status === 'on_leave'
                        ? '已请假免签'
                        : node.locationShortName}
                </div>
              </button>
            );
          })}
        </div>
      )}

      {/* Main Circular Check-in Hero Card */}
      <div className="checkin-hero-card">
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
        ) : data.schedule.isRestDay || data.nodes.length === 0 ? (
          <>
            <div className="punch-circle-wrap">
              <div className="punch-circle-halo" />
              <div className="punch-circle-btn muted" style={{ cursor: 'default' }}>
                <CalendarOff size={34} />
                <span className="punch-circle-label">今日休息</span>
              </div>
            </div>
            <div>
              <div style={{ fontWeight: 600, fontSize: 15 }}>{data.schedule.sourceLabel || '今日未安排排班时段'}</div>
              <p style={{ fontSize: 13, color: 'var(--ink-secondary)', marginTop: 4 }}>
                今日无排班，好好休息或自由安排科研进度。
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
              <div className={`punch-circle-halo ${punching ? 'pulsing' : ''} ${activeNode.record ? 'done' : willBeAbnormal ? 'warn' : ''}`} />
              <button
                type="button"
                className={`punch-circle-btn ${activeNode.record ? 'done' : !canTapCircle ? 'muted' : willBeAbnormal ? 'warn' : ''}`}
                disabled={!canTapCircle || punching}
                onClick={handlePunch}
              >
                {activeNode.record ? (
                  <>
                    <CheckCircle2 size={34} />
                    <span className="punch-circle-label">{activeNode.kind === 'in' ? '已签到' : '已签退'}</span>
                    <span className="punch-circle-clock">{formatShanghaiTime(activeNode.record.punchedAt)}</span>
                  </>
                ) : activeNode.status === 'in_class' ? (
                  <>
                    <BookOpen size={32} />
                    <span className="punch-circle-label">上课中</span>
                    <span className="punch-circle-clock">{activeNode.courses[0]?.start}</span>
                  </>
                ) : activeNode.status === 'on_leave' ? (
                  <>
                    <CheckCircle2 size={32} />
                    <span className="punch-circle-label">已请假</span>
                    <span className="punch-circle-clock">自动免签</span>
                  </>
                ) : activeNode.status === 'missing' ? (
                  <>
                    <Clock size={32} />
                    <span className="punch-circle-label">未签到</span>
                    <span className="punch-circle-clock">{activeNode.scheduledTime}</span>
                  </>
                ) : (
                  <>
                    {!punching && activeNode.kind === 'in' && <Gem size={22} style={{ marginBottom: 2 }} />}
                    <span className="punch-circle-label" style={{ fontSize: 19 }}>
                      {punching ? '定位中…' : activeNode.kind === 'in' ? '签到领灵石' : '签退攒时长'}
                    </span>
                    <span className="punch-circle-clock">{liveClock}</span>
                    {willBeAbnormal && !punching && (
                      <span style={{ fontSize: 11, background: 'rgba(0,0,0,0.18)', padding: '1px 8px', borderRadius: 99 }}>
                        当前将记为{willBeAbnormal}
                      </span>
                    )}
                  </>
                )}
              </button>
            </div>

            {punchPhase && (
              <div style={{ fontSize: 13, color: 'var(--lark-blue)', fontWeight: 500 }}>{punchPhase}</div>
            )}

            {/* Location & Workstation Capsule */}
            <div className="checkin-loc-pill">
              <MapPin size={15} color={activeNode.missingLocation ? 'var(--red)' : 'var(--lark-blue)'} style={{ flexShrink: 0 }} />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {activeNode.missingLocation
                  ? '尚未绑定工位与工作基地，请联系管理员'
                  : `${activeNode.locationName}${activeNode.workstationLabel ? ` · ${activeNode.workstationLabel}` : ''}`}
              </span>
            </div>

            <div style={{ fontSize: 12, color: 'var(--ink-secondary)', lineHeight: 1.6 }}>
              {activeNode.status === 'in_class' ? (
                <>已标记课程：{activeNode.courses.map(c => `${c.courseName}（${c.start}-${c.end}${c.classroom ? ` · ${c.classroom}` : ''}）`).join('；')}</>
              ) : activeNode.status === 'on_leave' ? (
                <>已请假，本时段免签。</>
              ) : activeNode.record ? (
                <>
                  状态：<StatusTag status={activeNode.record.status} />
                  {activeNode.record.distance !== null && <> · 距基地 {activeNode.record.distance} 米</>}
                </>
              ) : activeNode.notOpenYet ? (
                <>暂未到时间（签到可提前 1 小时，签退在本时段开始后开放）。</>
              ) : activeNode.status === 'missing' ? (
                <>该时段已结束，如有特殊情况可直接发起补签。</>
              ) : (
                <>本时段 {activeNode.scheduledStart}–{activeNode.scheduledEnd}</>
              )}
            </div>

            {/* Inline Quick Actions */}
            <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 8 }}>
              {boot.mode === 'demo' && canTapCircle && (
                <button type="button" className="ud-btn sm" onClick={handleDemoQuickPunch} disabled={punching}>
                  <Sparkles size={13} />演示环境一键{activeNode.kind === 'in' ? '签到' : '签退'}
                </button>
              )}
              {['missing', 'late', 'early'].includes(activeNode.status) && !activeNode.correction && (
                <button type="button" className="ud-btn sm primary" onClick={() => openAppeal(activeNode)}>
                  申请补签 / 异常申诉
                </button>
              )}
              {activeNode.correction && (
                <span className="ud-tag blue">
                  补签申诉：{activeNode.correction.status === 'pending' ? '审核中' : activeNode.correction.status === 'approved' ? '已通过' : '已驳回'}
                </span>
              )}
            </div>
          </>
        ) : null}
      </div>

      {/* Monthly Spirit Stone Ledger Card */}
      {data.eggSummary && !data.user.exemptAttendance && (
        <div className="ud-card" style={{ marginBottom: 14 }}>
          <div className="ud-card-body" style={{ padding: '14px 16px', display: 'grid', gap: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 14 }}>
                <Gem size={16} color="var(--purple-ink)" />
                <span>本月灵石账本（{data.eggSummary.month.month}）</span>
              </div>
              <span className="ud-tag purple">1 灵石 = 1 元 · 满8h得{data.eggSummary.unitRmb}灵石</span>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '12px 14px', borderRadius: 10, background: 'var(--bg-sidebar)', flexWrap: 'wrap' }}>
              <div>
                <div style={{ fontSize: 11, color: 'var(--ink-secondary)' }}>本月已攒灵石（下月初可提现）</div>
                <div className="tabular" style={{ fontSize: 26, fontWeight: 700, color: 'var(--purple-ink)', marginTop: 2, display: 'flex', alignItems: 'baseline', gap: 6 }}>
                  <Gem size={18} style={{ alignSelf: 'center' }} />
                  <span>{data.eggSummary.month.eggLabel}</span>
                  <span style={{ fontSize: 13, fontWeight: 500 }}>灵石</span>
                  <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--green-ink)' }}>
                    （= ¥{data.eggSummary.month.rewardRmb.toFixed(data.eggSummary.month.rewardRmb % 1 === 0 ? 0 : 2)}）
                  </span>
                </div>
              </div>
              <div style={{ textAlign: 'right', fontSize: 11, color: 'var(--ink-secondary)' }}>
                <div>提现开放日</div>
                <div className="tabular" style={{ fontWeight: 600, color: 'var(--ink-primary)', marginTop: 2 }}>
                  {data.eggSummary.nextWithdrawDate || '下月 1 日'}
                </div>
              </div>
            </div>

            {/* Previous Month Cash-Out Banner */}
            {data.eggSummary.prevMonthWithdrawal && data.eggSummary.prevMonthWithdrawal.totalStones > 0 && (() => {
              const pw = data.eggSummary.prevMonthWithdrawal;
              return (
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', padding: '10px 12px', borderRadius: 8, background: pw.status === 'paid' ? 'var(--green-bg)' : 'var(--blue-bg)', border: `1px solid ${pw.status === 'paid' ? 'rgba(46,161,33,0.25)' : 'rgba(51,112,255,0.22)'}` }}>
                  <div style={{ fontSize: 12 }}>
                    <strong style={{ color: pw.status === 'paid' ? 'var(--green-ink)' : 'var(--lark-blue)' }}>
                      上月（{pw.month}）{pw.totalStones} 灵石（¥{pw.amountRmb}）
                    </strong>
                    <span style={{ color: 'var(--ink-secondary)', marginLeft: 6 }}>
                      {pw.status === 'paid' ? '已发放完成' : pw.status === 'requested' ? '提现申请已提交，待发放' : '已可提现'}
                    </span>
                  </div>
                  {pw.canRequest ? (
                    <button
                      type="button"
                      className="ud-btn primary sm"
                      disabled={requestingWithdraw}
                      onClick={() => handleRequestWithdrawal(pw.month)}
                    >
                      {requestingWithdraw ? '提交中…' : '申请提现'}
                    </button>
                  ) : (
                    <span className={`ud-tag ${pw.status === 'paid' ? 'green' : 'blue'}`}>
                      {pw.status === 'paid' ? '已发放' : '待发放'}
                    </span>
                  )}
                </div>
              );
            })()}

            {/* Today's Spirit Stone Charging Ring & Almost-There Nudge */}
            {(() => {
              const td = data.eggSummary.today;
              const pct = td.percent ?? Math.min(100, Math.round((td.hours / 8) * 100));
              const compPct = td.completedPercent ?? Math.min(100, Math.round((td.hours / 8) * 100));
              const radius = 26;
              const circ = 2 * Math.PI * radius;
              const ringColor = pct >= 100 ? 'var(--green)' : td.stage === 'gathering' ? '#7f3bf5' : 'var(--lark-blue)';
              return (
                <div style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '12px 14px', borderRadius: 10, background: 'var(--bg-sidebar)' }}>
                  <div style={{ position: 'relative', width: 64, height: 64, flexShrink: 0 }}>
                    <svg width="64" height="64" viewBox="0 0 64 64" style={{ transform: 'rotate(-90deg)' }}>
                      <circle cx="32" cy="32" r={radius} fill="none" stroke="var(--border-subtle)" strokeWidth="6" />
                      {pct > compPct && (
                        <circle
                          cx="32" cy="32" r={radius} fill="none"
                          stroke={ringColor} strokeOpacity="0.28" strokeWidth="6" strokeLinecap="round"
                          strokeDasharray={circ}
                          strokeDashoffset={circ * (1 - pct / 100)}
                        />
                      )}
                      <circle
                        cx="32" cy="32" r={radius} fill="none"
                        stroke={ringColor} strokeWidth="6" strokeLinecap="round"
                        strokeDasharray={circ}
                        strokeDashoffset={circ * (1 - compPct / 100)}
                        style={{ transition: 'stroke-dashoffset 0.35s ease' }}
                      />
                    </svg>
                    <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center' }}>
                      <Gem size={14} color={ringColor} />
                      <span className="tabular" style={{ fontSize: 11, fontWeight: 700, color: 'var(--ink-primary)', lineHeight: 1.1, marginTop: 1 }}>{pct}%</span>
                    </div>
                  </div>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
                      <span style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                        今日已锁定 <strong className="tabular" style={{ color: 'var(--ink-primary)' }}>{td.hours}h</strong>
                        {td.ongoingHours > 0 && (
                          <span style={{ color: 'var(--lark-blue)' }}>（进行中 +{td.ongoingHours}h）</span>
                        )}
                      </span>
                      <span className="tabular" style={{ fontSize: 12, fontWeight: 600, color: td.eggs > 0 ? 'var(--purple-ink)' : 'var(--ink-tertiary)' }}>
                        {td.eggs > 0 ? `${td.eggLabel} 灵石` : '0 灵石'}
                      </span>
                    </div>
                    <div style={{ fontSize: 12, fontWeight: 500, color: td.stage === 'full' ? 'var(--green-ink)' : 'var(--purple-ink)', marginTop: 5, lineHeight: 1.45 }}>
                      {td.hint || `超过 2h 按时长比例折算，满 8h 得 ${data.eggSummary.unitRmb} 灵石`}
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10, color: 'var(--ink-tertiary)', marginTop: 6 }} className="tabular">
                      <span>0h</span>
                      <span style={{ color: (td.projectedHours ?? td.hours) > 2 ? 'var(--purple-ink)' : undefined }}>2h 起算</span>
                      <span style={{ color: (td.projectedHours ?? td.hours) >= 4 ? 'var(--purple-ink)' : undefined }}>4h ({data.eggSummary.unitRmb / 2})</span>
                      <span style={{ color: (td.projectedHours ?? td.hours) >= 8 ? 'var(--green-ink)' : undefined }}>8h ({data.eggSummary.unitRmb}灵石)</span>
                    </div>
                  </div>
                </div>
              );
            })()}

            <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, fontSize: 11, borderTop: '1px solid var(--border-subtle)', paddingTop: 10 }}>
              <span className="ud-tag green">满8h ×{data.eggSummary.month.fullDays}天</span>
              <span className="ud-tag purple">比例(&gt;2h) ×{data.eggSummary.month.partialDays}天</span>
              {(data.eggSummary.month.bonusEggs || 0) > 0 && (
                <span className="ud-tag amber">签到彩蛋 +{data.eggSummary.month.bonusEggs}灵石</span>
              )}
              <span style={{ marginLeft: 'auto', color: 'var(--ink-secondary)' }} className="tabular">
                本月共 {data.eggSummary.month.totalHours}h
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Lightweight Companion Atmosphere & Focus Status Card */}
      {data.companionStats && !data.user.exemptAttendance && (
        <div className="ud-card" style={{ marginBottom: 14 }}>
          <div className="ud-card-body" style={{ padding: '12px 14px', display: 'grid', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
                <Users size={15} color="var(--lark-blue)" />
                <span>
                  {data.companionStats.onlineCount > 0 ? (
                    <>当前 <strong>{data.companionStats.locationShortName}</strong> 有 <strong className="tabular" style={{ color: 'var(--lark-blue)' }}>{data.companionStats.onlineCount}</strong> 位同学正在工位干活</>
                  ) : (
                    <>当前 <strong>{data.companionStats.locationShortName}</strong> 静悄悄的，来抢个头香吧</>
                  )}
                </span>
              </div>
              {data.companionStats.topFocusTags.length > 0 && (
                <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                  {data.companionStats.topFocusTags.map(t => (
                    <span key={t.tag} className="ud-tag gray">{t.tag} ×{t.count}</span>
                  ))}
                </div>
              )}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>我的今日状态：</span>
              {FOCUS_TAG_PRESETS.map(tag => {
                const active = data.eggSummary?.cultivation?.focusStatus === tag;
                return (
                  <button
                    key={tag}
                    type="button"
                    disabled={savingFocus}
                    onClick={() => handleSetFocusStatus(tag)}
                    style={{
                      border: `1px solid ${active ? 'var(--lark-blue)' : 'var(--border-card)'}`,
                      background: active ? 'var(--blue-bg)' : 'var(--bg-surface)',
                      color: active ? 'var(--lark-blue)' : 'var(--ink-secondary)',
                      borderRadius: 99,
                      padding: '2px 9px',
                      fontSize: 11,
                      fontWeight: active ? 600 : 400,
                      cursor: 'pointer',
                    }}
                  >
                    {tag}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* Quick Utility Shortcuts */}
      <div style={{ display: 'grid', gridTemplateColumns: boot.session.role !== 'user' ? '1fr 1fr' : '1fr', gap: 10 }}>
        {boot.session.role !== 'user' && (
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
              <div style={{ fontWeight: 600, fontSize: 13 }}>房间工位看板</div>
              <div style={{ fontSize: 11, color: 'var(--ink-secondary)' }}>查看各基地在线与共享工位</div>
            </div>
          </button>
        )}

        <button
          type="button"
          className="ud-card"
          style={{ padding: '12px 14px', textAlign: 'left', display: 'flex', alignItems: 'center', gap: 10 }}
          onClick={() => onNavigate('courses')}
        >
          <div style={{ width: 34, height: 34, borderRadius: 8, background: 'var(--teal-bg)', color: 'var(--teal-ink)', display: 'grid', placeItems: 'center', flexShrink: 0 }}>
            <BookOpen size={18} />
          </div>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 600, fontSize: 13 }}>我的课表标记</div>
            <div style={{ fontSize: 11, color: 'var(--ink-secondary)' }}>标记上课中自动免签</div>
          </div>
        </button>
      </div>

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
                    立即自动核验通过并恢复该节点工时，免等待审核、零打扰老师（记录同步留档）。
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
            <input type="time" className="ud-input" value={requestedTime} onChange={e => setRequestedTime(e.target.value)} required />
          </div>
          <div className="ud-field">
            <label className="ud-field-label">详细说明</label>
            <textarea
              className="ud-textarea"
              placeholder="例如：08:55 已到工位，当时室内定位未刷新。"
              value={reasonDetail}
              onChange={e => setReasonDetail(e.target.value)}
              required
            />
            <span className="ud-field-hint">无需上传照片（满足涉密/政府办公场所规定），提交后飞书卡片自动通知组长/管理员。</span>
          </div>
        </form>
      </Drawer>
    </div>
  );
}
