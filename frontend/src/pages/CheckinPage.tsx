import React, { useEffect, useMemo, useState } from 'react';
import {
  MapPin, CheckCircle2, Clock, BookOpen, ShieldCheck, AlertCircle,
  Armchair, CalendarOff, Sparkles, RefreshCw,
} from 'lucide-react';
import { api, acquirePosition, formatShanghaiTime } from '../api/client';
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
}

export function CheckinPage({ boot, onToast, onNavigate }: CheckinPageProps) {
  const [data, setData] = useState<TodayPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [punching, setPunching] = useState(false);
  const [punchPhase, setPunchPhase] = useState('');
  const [liveClock, setLiveClock] = useState('');
  const [selectedNodeKey, setSelectedNodeKey] = useState('');

  // Correction appeal drawer
  const [appealNode, setAppealNode] = useState<AttendanceNode | null>(null);
  const [reasonType, setReasonType] = useState('gps_drift');
  const [reasonDetail, setReasonDetail] = useState('');
  const [requestedTime, setRequestedTime] = useState('');
  const [submittingAppeal, setSubmittingAppeal] = useState(false);

  const load = async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api<TodayPayload>('/api/checkin/today');
      setData(res);
    } catch (e: any) {
      setError(e.message || '读取今日考勤失败');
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
    if (activeNode.kind === 'out' && currentMinutes < schedMin) return '提前下线';
    return null;
  }, [activeNode, currentMinutes]);

  const handlePunch = async () => {
    if (!activeNode || punching) return;
    if (boot.session.previewing) {
      onToast('角色预览仅供查看，无法提交上线/下线', 'error');
      return;
    }
    setPunching(true);
    setPunchPhase('正在通过飞书获取位置…');
    try {
      const fix = await acquirePosition(boot.mode);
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
      });
      const rec = res.record;
      const statusText = rec.status === 'normal' ? '正常' : rec.status === 'late' ? '晚到' : '提前下线';
      onToast(`${activeNode.kind === 'in' ? '上线' : '下线'}成功（${statusText} · 距中心 ${rec.distance}m）`, 'success');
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
    setPunchPhase('正在使用演示基地坐标模拟上线/下线…');
    try {
      const locs = await api<{ locations: any[] }>('/api/locations');
      const loc = locs.locations.find(l => l.id === activeNode.locationId);
      if (!loc) throw new Error('未找到对应的演示考勤地点');
      await api('/api/checkin', {
        date: activeNode.date,
        segmentIndex: activeNode.segmentIndex,
        kind: activeNode.kind,
        latitude: loc.latitude,
        longitude: loc.longitude,
        accuracy: 15,
        coordinateSystem: loc.coordinateSystem || 'gcj02',
        locatedAt: new Date().toISOString(),
      });
      onToast(`演示${activeNode.kind === 'in' ? '上线' : '下线'}成功`, 'success');
      setSelectedNodeKey('');
      await load();
    } catch (e: any) {
      onToast(e.message || '演示操作失败', 'error');
    } finally {
      setPunching(false);
      setPunchPhase('');
    }
  };

  const openAppeal = (node: AttendanceNode) => {
    setAppealNode(node);
    setReasonType('gps_drift');
    setReasonDetail('');
    setRequestedTime(node.scheduledTime);
  };

  const submitAppeal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!appealNode) return;
    setSubmittingAppeal(true);
    try {
      await api('/api/corrections', {
        date: appealNode.date,
        segmentIndex: appealNode.segmentIndex,
        kind: appealNode.kind,
        reasonType,
        reasonDetail,
        requestedTime,
      });
      onToast('补登申诉已提交，等待组长或管理员审核', 'success');
      setAppealNode(null);
      await load();
    } catch (err: any) {
      onToast(err.message || '提交失败', 'error');
    } finally {
      setSubmittingAppeal(false);
    }
  };

  if (loading) {
    return <div className="checkin-wrap"><div className="ud-card"><div className="ud-card-body" style={{ textAlign: 'center', padding: 48, color: 'var(--ink-secondary)' }}>正在加载今日考勤…</div></div></div>;
  }

  if (error || !data) {
    return (
      <div className="checkin-wrap">
        <div className="ud-banner danger">
          <AlertCircle size={18} style={{ flexShrink: 0, marginTop: 2 }} />
          <div>
            <div style={{ fontWeight: 600 }}>暂时无法读取今日上下线状态</div>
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
      {/* Compact Feishu Native User & Workstation Header */}
      <div className="checkin-profile-card">
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
          <div className="lark-avatar lg">
            {boot.session.avatarUrl ? <img src={boot.session.avatarUrl} alt="" /> : data.user.name.slice(-1)}
          </div>
          <div style={{ minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <strong style={{ fontSize: 15 }}>{data.user.name}</strong>
              {data.user.employeeNo && <span className="ud-tag gray">{data.user.employeeNo}</span>}
              {data.user.exemptAttendance && <span className="ud-tag purple">免登</span>}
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
                    {node.kind === 'in' ? '上线' : '下线'} {node.scheduledTime}
                  </span>
                  <StatusTag status={node.status} text={node.status === 'pending' ? (node.kind === 'in' ? '待上线' : '待下线') : undefined} />
                </div>
                <div style={{ fontSize: 11, color: 'var(--ink-secondary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', width: '100%' }}>
                  {node.record
                    ? `${formatShanghaiTime(node.record.punchedAt)} ${node.kind === 'in' ? '已上线' : '已下线'}`
                    : node.status === 'in_class'
                      ? `上课中·${node.courses[0]?.courseName || ''}`
                      : node.status === 'on_leave'
                        ? '已请假免登'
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
                <span className="punch-circle-label">免登</span>
              </div>
            </div>
            <div>
              <div style={{ fontWeight: 600, fontSize: 15 }}>已开启免登</div>
              <p style={{ fontSize: 13, color: 'var(--ink-secondary)', marginTop: 4 }}>
                {data.user.exemptReason || '组织管理员已为你配置免登权限，无需日常上下线。'}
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
              <div style={{ fontWeight: 600, fontSize: 15 }}>{data.schedule.sourceLabel || '今日未安排考勤班次'}</div>
              <p style={{ fontSize: 13, color: 'var(--ink-secondary)', marginTop: 4 }}>
                今日无需上下线；如需临时来实验室，可去「工位」查看空闲工位。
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
              今日所有上线/下线节点均已完成，辛苦了！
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
                    <span className="punch-circle-label">{activeNode.kind === 'in' ? '已上线' : '已下线'}</span>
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
                    <span className="punch-circle-clock">自动免登</span>
                  </>
                ) : activeNode.status === 'missing' ? (
                  <>
                    <Clock size={32} />
                    <span className="punch-circle-label">未上线</span>
                    <span className="punch-circle-clock">{activeNode.scheduledTime}</span>
                  </>
                ) : (
                  <>
                    <span className="punch-circle-label">
                      {punching ? '定位中…' : activeNode.kind === 'in' ? '立即上线' : '立即下线'}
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
                  ? '尚未绑定工位与考勤地点，请联系管理员'
                  : `${activeNode.locationName}${activeNode.workstationLabel ? ` · ${activeNode.workstationLabel}` : ''}`}
              </span>
            </div>

            <div style={{ fontSize: 12, color: 'var(--ink-secondary)', lineHeight: 1.6 }}>
              {activeNode.status === 'in_class' ? (
                <>已标记课程：{activeNode.courses.map(c => `${c.courseName}（${c.start}-${c.end}${c.classroom ? ` · ${c.classroom}` : ''}）`).join('；')}</>
              ) : activeNode.status === 'on_leave' ? (
                <>飞书请假审批已通过，本时段自动免登且不计未上线。</>
              ) : activeNode.record ? (
                <>
                  状态：<StatusTag status={activeNode.record.status} />
                  {activeNode.record.distance !== null && <> · 距中心 {activeNode.record.distance} 米（误差 ±{activeNode.record.accuracy} 米）</>}
                  {activeNode.record.gpsTolerantUsed && <> · 已启用室内 GPS 宽容</>}
                </>
              ) : activeNode.notOpenYet ? (
                <>尚未进入有效窗口（上线可提前 60 分钟，下线在本时段开始后开放）。</>
              ) : activeNode.status === 'missing' ? (
                <>该时段窗口已结束。如因定位漂移或临时公务未能上线，可直接发起补登申诉。</>
              ) : (
                <>本时段 {activeNode.scheduledStart}–{activeNode.scheduledEnd} · 纯 GPS 核验（已开启室内精度宽容）</>
              )}
            </div>

            {/* Inline Quick Actions */}
            <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 8 }}>
              {boot.mode === 'demo' && canTapCircle && (
                <button type="button" className="ud-btn sm" onClick={handleDemoQuickPunch} disabled={punching}>
                  <Sparkles size={13} />演示环境一键{activeNode.kind === 'in' ? '上线' : '下线'}
                </button>
              )}
              {['missing', 'late', 'early'].includes(activeNode.status) && !activeNode.correction && (
                <button type="button" className="ud-btn sm primary" onClick={() => openAppeal(activeNode)}>
                  申请补登 / 异常申诉
                </button>
              )}
              {activeNode.correction && (
                <span className="ud-tag blue">
                  补登申诉：{activeNode.correction.status === 'pending' ? '审核中' : activeNode.correction.status === 'approved' ? '已通过' : '已驳回'}
                </span>
              )}
            </div>
          </>
        ) : null}
      </div>

      {/* Quick Utility Shortcuts (Workstations + Courses) */}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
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
            <div style={{ fontWeight: 600, fontSize: 13 }}>工位与临时预约</div>
            <div style={{ fontSize: 11, color: 'var(--ink-secondary)' }}>
              {data.todayBookings.length ? `今日已约 ${data.todayBookings[0].code}` : '查看共享与空余工位'}
            </div>
          </div>
        </button>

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
            <div style={{ fontSize: 11, color: 'var(--ink-secondary)' }}>标记上课中自动免登与释位</div>
          </div>
        </button>
      </div>

      {/* Appeal Drawer */}
      <Drawer
        open={Boolean(appealNode)}
        title="申请补登 / 异常申诉"
        subtitle={appealNode ? `${appealNode.date} · ${appealNode.scheduledTime} ${appealNode.kind === 'in' ? '上线' : '下线'} · ${appealNode.locationName}` : ''}
        onClose={() => setAppealNode(null)}
        footer={
          <>
            <button type="button" className="ud-btn" onClick={() => setAppealNode(null)}>取消</button>
            <button type="submit" form="appeal-form" className="ud-btn primary" disabled={submittingAppeal}>
              {submittingAppeal ? '提交中…' : '提交审核'}
            </button>
          </>
        }
      >
        <form id="appeal-form" onSubmit={submitAppeal}>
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
              placeholder="例如：在计算机学院 402 工位室内 GPS 漂移超出围栏，实际 08:55 已到岗。"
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
