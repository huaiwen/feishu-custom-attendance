import { CorrectionArea } from '../components/CorrectionArea';
import { SeatMapLink } from '../components/SeatMap';
import { labelsFor } from '../terms';
import React, { useEffect, useState } from 'react';
import { CheckCircle2, XCircle, Wrench, Radio, Wifi, AlertTriangle } from 'lucide-react';
import { api, formatShanghaiDateTime, formatShanghaiTime } from '../api/client';
import type { BootstrapData, UserProfile } from '../types';
import { StatusTag, nodeStatus } from '../components/StatusTag';
import { Drawer } from '../components/Drawer';

interface ManualNode {
  correctionAreas?: Array<{ id: string; name: string }>;
  segmentIndex: number;
  start: string;
  end: string;
  scheduledTime: string;
  status: string;
  location: string;
  kind: 'in' | 'out';
  punchedAt: string | null;
}
function deliveryMessage(status: string) {
  if (status === 'demo') return '（演示环境不发送飞书消息）';
  if (status === 'sent') return '，已发送机器人通知';
  return '，机器人通知未送达，请核对成员的飞书应用可用范围';
}

interface Props {
  showSpots?: boolean;
  onAppeal: () => void;
  boot: BootstrapData;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

const SPOT_STATUS_MAP: Record<string, { label: string; tone: string }> = {
  pending: { label: '待确认', tone: 'blue' },
  passed: { label: '已通过', tone: 'green' },
  missed: { label: '已超时', tone: 'amber' },
  excused: { label: '合理免扣', tone: 'teal' },
  voided: { label: '不在位·已作废', tone: 'red' },
};

export function CorrectionsPage({ boot, onToast, onAppeal, showSpots }: Props) {
  const labels = labelsFor(boot);
  const isManager = boot.session.role !== 'user';
  const [tab, setTab] = useState<'corrections' | 'spotChecks'>(showSpots ? 'spotChecks' : 'corrections');
  const [statusFilter, setStatusFilter] = useState<'all' | 'pending'>('all');
  const [items, setItems] = useState<any[]>([]);
  const [spotChecks, setSpotChecks] = useState<any[]>([]);
  const [trustMap, setTrustMap] = useState<Record<string, { tier: string; label: string; multiplier: number; reason: string }>>({});
  const [spotTargetUserId, setSpotTargetUserId] = useState('');
  const [triggeringSpot, setTriggeringSpot] = useState(false);
  const [users, setUsers] = useState<UserProfile[]>([]);
  const [loading, setLoading] = useState(true);

  // Review drawer
  const [reviewing, setReviewing] = useState<any>(null);
  const [reviewNote, setReviewNote] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Admin direct manual fix drawer
  const [manualOpen, setManualOpen] = useState(false);
  const [mUserId, setMUserId] = useState('');
  const [mDate, setMDate] = useState(boot.today);
  const [mSeg, setMSeg] = useState(0);
  const [mKind, setMKind] = useState<'in' | 'out'>('in');
  const [mStatus, setMStatus] = useState<'normal' | 'late' | 'early'>('normal');
  const [mNote, setMNote] = useState('');

  const [options, setOptions] = useState<ManualNode[]>([]);
  const [optionError, setOptionError] = useState('');
  const [reading, setReading] = useState(false);
  const [editTime, setEditTime] = useState(false);
  const [newTime, setNewTime] = useState('');
  const [version, setVersion] = useState(0);
  const choice = options.find(n => n.segmentIndex === mSeg && n.kind === mKind);
  const keepTime = Boolean(choice?.punchedAt && !editTime);
  const futureTime = Boolean(!keepTime && newTime && Date.parse(`${mDate}T${newTime}:00+08:00`) > Date.now());
  useEffect(() => {
    let disposed = false;
    setOptions([]); setOptionError('');
    if (!manualOpen || !mUserId || !mDate) return;
    setReading(true);
    api<{ options: ManualNode[] }>(`/api/attendance/manual-correct?${new URLSearchParams({ userId: mUserId, date: mDate })}`)
      .then(res => {
        if (disposed) return;
        setOptions(res.options);
        const first = res.options.find(n => ['missing', 'late', 'early'].includes(n.status)) || res.options[0];
        if (first) { setMSeg(first.segmentIndex); setMKind(first.kind); }
      })
      .catch(e => { if (!disposed) setOptionError(e.message); })
      .finally(() => { if (!disposed) setReading(false); });
    return () => { disposed = true; };
  }, [manualOpen, mUserId, mDate, version]);
  useEffect(() => {
    setEditTime(false); setMStatus('normal'); setMNote('');
    setNewTime(choice?.punchedAt ? formatShanghaiTime(choice.punchedAt) : choice?.scheduledTime || '');
  }, [choice]);
  const request = React.useRef(0);
  const load = async () => {
    const serial = ++request.current;
    setLoading(true);
    try {
      const q = statusFilter === 'pending' ? '?status=pending' : '';
      const [cRes, sRes, uRes] = await Promise.all([
        api<{ corrections: any[] }>(`/api/corrections${q}`),
        api<{ spotChecks: any[]; trustMap?: Record<string, any> }>('/api/spot-checks'),
        isManager ? api<{ users: UserProfile[] }>('/api/users') : Promise.resolve({ users: [] }),
      ]);
      if (serial !== request.current) return;
      setItems(cRes.corrections);
      setSpotChecks(sRes.spotChecks || []);
      setTrustMap(sRes.trustMap || {});
      setUsers(uRes.users);
      if (!mUserId && uRes.users.length > 0) setMUserId(uRes.users[0].id);
      if (!spotTargetUserId && uRes.users.length > 0) setSpotTargetUserId(uRes.users[0].id);
    } catch (e: any) {
      onToast(e.message || '加载补签记录失败', 'error');
    } finally {
      if (serial === request.current) setLoading(false);
    }
  };

  useEffect(() => { load(); }, [statusFilter]);

  const handleTriggerSpotCheck = async () => {
    if (!spotTargetUserId) return onToast('请先选择成员', 'error');
    setTriggeringSpot(true);
    try {
      await api('/api/spot-checks/trigger', { userId: spotTargetUserId });
      onToast('已向该成员发送在位抽查通知', 'success');
      await load();
    } catch (e: any) {
      onToast(e.message || '发起抽查失败', 'error');
    } finally {
      setTriggeringSpot(false);
    }
  };

  const handleReviewSpotCheck = async (id: string, action: 'excused' | 'voided') => {
    if (action === 'voided' && !confirm(`确定标记为「不在位」？该时段的累计工时与${labels.reward}将被作废。`)) return;
    try {
      await api(`/api/spot-checks/${encodeURIComponent(id)}/review`, { action });
      onToast(action === 'voided' ? '已标记不在位并作废本段工时' : '已标记合理免扣', 'success');
      await load();
    } catch (e: any) {
      onToast(e.message || '操作失败', 'error');
    }
  };

  const handleReview = async (decision: 'approved' | 'rejected') => {
    if (!reviewing) return;
    setSubmitting(true);
    try {
      const result = await api(`/api/corrections/${encodeURIComponent(reviewing.id)}/review`, {
        decision, reviewNote,
        expected: { inTime: reviewing.inTime, outTime: reviewing.outTime, inStatus: reviewing.inStatus, outStatus: reviewing.outStatus },
      });
      onToast((decision === 'approved' ? '已通过补签申诉' : '已驳回补签申诉') + deliveryMessage(result.notification), ['sent','demo'].includes(result.notification) ? 'success' : 'error');
      setReviewing(null);
      setReviewNote('');
      await load();
    } catch (e: any) {
      if (e.status === 409) { setReviewing(null); await load(); }
      onToast(e.message, 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const handleManualFix = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!choice || submitting || futureTime || reading) return;
    const userName = users.find(u => u.id === mUserId)?.name;
    const proposed = keepTime ? formatShanghaiTime(choice.punchedAt) : newTime;
    if (!confirm(`${userName} · ${mDate} ${mKind === 'in' ? '签到' : '签退'}\n${nodeStatus(choice.status,mKind)} ${formatShanghaiTime(choice.punchedAt)} → ${nodeStatus(mStatus,mKind)} ${proposed}\n确认修正并通知本人？`)) return;
    setSubmitting(true);
    try {
      const result = await api('/api/attendance/manual-correct', {
        userId: mUserId, date: mDate, segmentIndex: mSeg, kind: mKind, status: mStatus, note: mNote,
        correctionArea: new FormData(e.currentTarget as HTMLFormElement).get('correctionArea') || undefined,
        time: keepTime ? undefined : newTime, expected: choice,
      });
      onToast('打卡记录已修正' + deliveryMessage(result.notification), ['sent','demo'].includes(result.notification) ? 'success' : 'error');
      setManualOpen(false);
      setMNote('');
      await load();
    } catch (e: any) {
      onToast(e.message, 'error');
      if (e.status === 409 && e.message.includes('刷新')) setVersion(v => v + 1);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div>
      <div className="ud-tabs">
        <button className={`ud-tab ${tab === 'corrections' ? 'active' : ''}`} onClick={() => setTab('corrections')}>
          补签与异常申诉（{items.length}）
        </button>
        <button className={`ud-tab ${tab === 'spotChecks' ? 'active' : ''}`} onClick={() => setTab('spotChecks')}>
          <Radio size={13} style={{ marginRight: 4, verticalAlign: -2 }} />在位抽查 · 签到彩蛋（{spotChecks.length}）
        </button>
      </div>

      {tab === 'spotChecks' ? (
        <div className="ud-card">
          {isManager && (
            <div className="ud-toolbar">
              <select
                className="ud-select"
                style={{ width: 200 }}
                value={spotTargetUserId}
                onChange={e => setSpotTargetUserId(e.target.value)}
              >
                {users.map(u => <option key={u.id} value={u.id}>{u.name}{u.researchGroup ? ` · ${u.researchGroup}` : ''}</option>)}
              </select>
              <button type="button" className="ud-btn sm primary" disabled={boot.session.previewing || triggeringSpot || !spotTargetUserId} onClick={handleTriggerSpotCheck}>
                <Radio size={13} />{triggeringSpot ? '发送中…' : '立即发起在位抽查'}
              </button>
              <span style={{ fontSize: 12, color: 'var(--ink-secondary)', marginLeft: 'auto' }}>
                校内日班按排班概率抽查，仅限白天已签到、未签退的时段。常规班按信用调整概率。
              </span>
            </div>
          )}

          <div className="ud-table-wrap desktop-only-table">
            <table className="ud-table">
              <thead>
                <tr>
                  <th>成员</th>
                  <th>日期 / 核验区域</th>
                  <th>抽查时间 / 方式</th>
                  <th>状态</th>
                  <th>定位与网络环境</th>
                  {isManager && <th>复核处理</th>}
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <tr><td colSpan={isManager ? 6 : 5} style={{ textAlign: 'center', padding: 36, color: 'var(--ink-secondary)' }}>加载中…</td></tr>
                ) : spotChecks.length === 0 ? (
                  <tr><td colSpan={isManager ? 6 : 5} style={{ textAlign: 'center', padding: 40, color: 'var(--ink-secondary)' }}>暂无在位抽查记录。</td></tr>
                ) : spotChecks.map(sc => {
                  const st = SPOT_STATUS_MAP[sc.status] || { label: sc.status, tone: 'gray' };
                  return (
                    <tr key={sc.id}>
                      <td>
                        <strong>{sc.userName}</strong>
                        {sc.employeeNo && <div style={{ fontSize: 11, color: 'var(--ink-secondary)' }}>{sc.employeeNo}</div>}
                        {trustMap[sc.userId] && (
                          <div style={{ marginTop: 3 }}>
                            <span
                              className={`ud-tag ${trustMap[sc.userId].tier === 'high' ? 'green' : trustMap[sc.userId].tier === 'watch' ? 'amber' : 'gray'}`}
                              title={trustMap[sc.userId].reason}
                            >
                              {trustMap[sc.userId].label}
                            </span>
                          </div>
                        )}
                      </td>
                      <td>
                        <div className="tabular" style={{ fontWeight: 500 }}>{sc.date} · 第 {sc.segmentIndex + 1} 段</div>
                        <div style={{ fontSize: 11, color: 'var(--ink-secondary)' }}>
                          {sc.locationName}{sc.workstationLabel && <SeatMapLink boot={boot} locationId={sc.locationId} focusUserId={sc.userId} initialDate={sc.date}>{sc.workstationLabel}</SeatMapLink>}
                        </div>
                      </td>
                      <td className="tabular" style={{ fontSize: 12 }}>
                        <div>{formatShanghaiTime(sc.triggeredAt)} – {formatShanghaiTime(sc.expiresAt)}</div>
                        <div style={{ fontSize: 11, color: 'var(--ink-secondary)' }}>
                          {sc.triggerMode === 'auto' ? '系统随机抽查' : '管理员手动抽查'}
                        </div>
                      </td>
                      <td>
                        <span className={`ud-tag ${st.tone}`}>{st.label}</span>
                        {sc.bonusEggs > 0 && (
                          <div style={{ marginTop: 3, display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                            <span className="ud-tag purple">+{sc.bonusEggs} {labels.reward}</span>
                          </div>
                        )}
                        {sc.respondedAt && (
                          <div className="tabular" style={{ fontSize: 11, color: 'var(--ink-tertiary)', marginTop: 2 }}>
                            确认于 {formatShanghaiTime(sc.respondedAt)}
                          </div>
                        )}
                      </td>
                      <td style={{ fontSize: 12 }}>
                        {sc.distance !== null && sc.distance !== undefined ? (
                          <div>距{labels.site} {sc.distance}m</div>
                        ) : <span style={{ color: 'var(--ink-tertiary)' }}>未响应</span>}
                        {sc.clientSubnet && (
                          <div className="tabular" style={{ fontSize: 11, color: 'var(--ink-secondary)', display: 'flex', alignItems: 'center', gap: 4, marginTop: 2 }}>
                            <Wifi size={11} />{sc.clientSubnet}{sc.networkType ? ` · ${sc.networkType}` : ''}
                          </div>
                        )}
                        {sc.networkAnomaly && (
                          <div style={{ marginTop: 3 }}>
                            <span className="ud-tag amber" style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                              <AlertTriangle size={11} />网络异常：{sc.networkAnomalyReason}
                            </span>
                          </div>
                        )}
                      </td>
                      {isManager && (
                        <td>
                          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                            {sc.status !== 'excused' && sc.status !== 'passed' && (
                              <button className="ud-btn text sm" onClick={() => handleReviewSpotCheck(sc.id, 'excused')}>
                                合理免扣
                              </button>
                            )}
                            {sc.status !== 'voided' && (
                              <button className="ud-btn text sm" style={{ color: 'var(--red-ink)' }} onClick={() => handleReviewSpotCheck(sc.id, 'voided')}>
                                作废工时
                              </button>
                            )}
                          </div>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Mobile Card List for Spot Checks */}
          <div className="mobile-card-list">
            {loading ? (
              <div style={{ textAlign: 'center', padding: 28, color: 'var(--ink-secondary)' }}>加载中…</div>
            ) : spotChecks.length === 0 ? (
              <div style={{ textAlign: 'center', padding: 28, color: 'var(--ink-secondary)', fontSize: 13 }}>暂无在位抽查记录</div>
            ) : spotChecks.map(sc => {
              const st = SPOT_STATUS_MAP[sc.status] || { label: sc.status, tone: 'gray' };
              return (
                <div key={sc.id} className="mobile-row-card">
                  <div className="mobile-row-head">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <strong style={{ fontSize: 14 }}>{sc.userName}</strong>
                      {trustMap[sc.userId] && (
                        <span className={`ud-tag ${trustMap[sc.userId].tier === 'high' ? 'green' : trustMap[sc.userId].tier === 'watch' ? 'amber' : 'gray'}`}>
                          {trustMap[sc.userId].label}
                        </span>
                      )}
                    </div>
                    <span className={`ud-tag ${st.tone}`}>{st.label}</span>
                  </div>
                  <div className="mobile-row-meta tabular">
                    <span>{sc.date} · {formatShanghaiTime(sc.triggeredAt).slice(0, 5)}–{formatShanghaiTime(sc.expiresAt).slice(0, 5)}</span>
                    <span>{sc.locationName}{sc.workstationLabel && <SeatMapLink boot={boot} locationId={sc.locationId} focusUserId={sc.userId} initialDate={sc.date}>{sc.workstationLabel}</SeatMapLink>}</span>
                    {sc.distance !== null && sc.distance !== undefined && <span>距{labels.site} {sc.distance}m</span>}
                    {sc.bonusEggs > 0 && <span className="ud-tag purple">+{sc.bonusEggs} {labels.reward}</span>}
                  </div>
                  {sc.networkAnomaly && (
                    <div>
                      <span className="ud-tag amber"><AlertTriangle size={11} />网络异常：{sc.networkAnomalyReason}</span>
                    </div>
                  )}
                  {isManager && (
                    <div className="mobile-row-foot">
                      <span style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>{sc.triggerMode === 'auto' ? '系统随机' : '手动抽查'}</span>
                      <div style={{ display: 'flex', gap: 8 }}>
                        {sc.status !== 'excused' && sc.status !== 'passed' && (
                          <button className="ud-btn sm" onClick={() => handleReviewSpotCheck(sc.id, 'excused')}>合理免扣</button>
                        )}
                        {sc.status !== 'voided' && (
                          <button className="ud-btn sm danger" onClick={() => handleReviewSpotCheck(sc.id, 'voided')}>作废工时</button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ) : (
      <div className="ud-card">
        <div className="ud-toolbar">
          <div style={{ display: 'flex', gap: 6 }}>
            <button className={`ud-btn sm ${statusFilter === 'all' ? 'primary' : ''}`} onClick={() => setStatusFilter('all')}>
              全部申诉（{items.length}）
            </button>
            <button className={`ud-btn sm ${statusFilter === 'pending' ? 'primary' : ''}`} onClick={() => setStatusFilter('pending')}>
              仅看待审核
            </button>
          </div>
          {!isManager && <button className="ud-btn primary sm" onClick={onAppeal}>去申请补签</button>}
          {isManager && !boot.session.previewing && (
            <button className="ud-btn sm" style={{ marginLeft: 'auto' }} onClick={() => setManualOpen(true)}>
              <Wrench size={13} />管理员人工补签 / 修正
            </button>
          )}
        </div>

        <div className="ud-table-wrap desktop-only-table">
          <table className="ud-table">
            <thead>
              <tr>
                <th>成员</th>
                <th>日期 / 节点</th>
                <th>应签到{labels.site}与工位</th>
                <th>原状态 / 申诉原因</th>
                <th>状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr><td colSpan={6} style={{ textAlign: 'center', padding: 36, color: 'var(--ink-secondary)' }}>加载中…</td></tr>
              ) : items.length === 0 ? (
                <tr><td colSpan={6} style={{ textAlign: 'center', padding: 40, color: 'var(--ink-secondary)' }}>暂无补签或异常申诉记录。成员可在「今日签到」或「签到报告」中针对缺卡、晚到或早退节点直接发起。</td></tr>
              ) : items.map(item => (
                <tr key={item.id}>
                  <td>
                    <strong>{item.userName}</strong>
                    {item.employeeNo && <div style={{ fontSize: 11, color: 'var(--ink-secondary)' }}>{item.employeeNo}</div>}
                  </td>
                  <td className="tabular">
                    <div><strong>{item.date}</strong></div>
                    <div style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                      第 {item.segmentIndex + 1} 段 · {item.kind === 'in' ? '签到' : '签退'}（{item.requestedTime}）
                    </div>
                  </td>
                  <td>
                    <div style={{ fontSize: 12, fontWeight: 500 }}>{item.locationName || '—'}</div>
                    {item.workstationLabel && <div style={{ fontSize: 11, color: 'var(--ink-secondary)' }}><SeatMapLink boot={boot} locationId={item.locationId} focusUserId={item.userId} initialDate={item.date}>{item.workstationLabel}</SeatMapLink></div>}
                  </td>
                  <td>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                      <StatusTag kind={item.kind} status={item.originalStatus} />
                      <span className="ud-tag gray">{item.reasonLabel}</span>
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--ink-secondary)', maxWidth: 260 }}>{item.reasonDetail}</div>
                  </td>
                  <td>
                    <StatusTag status={item.status} text={item.status === 'pending' ? '待审核' : undefined} />
                    {item.usedCoupon && (
                      <div style={{ marginTop: 3 }}>
                        <span className="ud-tag purple">忘签补救卡自核</span>
                      </div>
                    )}
                    {item.reviewerName && (
                      <div style={{ fontSize: 11, color: 'var(--ink-tertiary)', marginTop: 3 }}>
                        {item.reviewerName} · {formatShanghaiDateTime(item.reviewedAt)}
                      </div>
                    )}
                  </td>
                  <td>
                    {item.status === 'pending' && item.canReview && !boot.session.previewing ? (
                      <button className="ud-btn sm primary" onClick={() => { setReviewing(item); setReviewNote(''); }}>
                        审核
                      </button>
                    ) : (
                      <span style={{ fontSize: 12, color: 'var(--ink-tertiary)' }}>{item.reviewNote || '—'}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {/* Mobile Card List for Corrections */}
        <div className="mobile-card-list">
          {loading ? (
            <div style={{ textAlign: 'center', padding: 28, color: 'var(--ink-secondary)' }}>加载中…</div>
          ) : items.length === 0 ? (
            <div style={{ textAlign: 'center', padding: 28, color: 'var(--ink-secondary)', fontSize: 13 }}>暂无补签或异常申诉记录{!isManager && <p>点“去申请补签”，在异常明细中选择要补的签到或签退。</p>}</div>
          ) : items.map(item => (
            <div key={item.id} className="mobile-row-card">
              <div className="mobile-row-head">
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <strong style={{ fontSize: 14 }}>{item.userName}</strong>
                  <StatusTag kind={item.kind} status={item.originalStatus} />
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  {item.usedCoupon && <span className="ud-tag purple">补救卡</span>}
                  <StatusTag status={item.status} text={item.status === 'pending' ? '待审核' : undefined} />
                </div>
              </div>
              <div className="mobile-row-meta tabular">
                <span>{item.date} · {item.kind === 'in' ? '签到' : '签退'}（{item.requestedTime}）</span>
                <span>{item.locationName || '—'}{item.workstationLabel && <SeatMapLink boot={boot} locationId={item.locationId} focusUserId={item.userId} initialDate={item.date}>{item.workstationLabel}</SeatMapLink>}</span>
              </div>
              <div style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                <strong>{item.reasonLabel}：</strong>{item.reasonDetail}
              </div>
              {item.status === 'pending' && item.canReview && !boot.session.previewing ? (
                <div className="mobile-row-foot">
                  <span style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>待审核</span>
                  <button className="ud-btn sm primary" onClick={() => { setReviewing(item); setReviewNote(''); }}>
                    立即审核
                  </button>
                </div>
              ) : item.reviewNote ? (
                <div style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>审核说明：{item.reviewNote}</div>
              ) : null}
            </div>
          ))}
        </div>
      </div>
      )}

      {/* Review Drawer */}
      <Drawer
        open={Boolean(reviewing)}
        title="审核补签 / 异常申诉"
        subtitle={reviewing ? `${reviewing.userName} · ${reviewing.date} ${reviewing.kind === 'in' ? '签到' : '签退'}` : ''}
        onClose={() => setReviewing(null)}
        footer={
          <>
            <button type="button" className="ud-btn danger" disabled={submitting} onClick={() => handleReview('rejected')}>
              <XCircle size={14} />驳回
            </button>
            <button type="button" className="ud-btn primary" disabled={submitting} onClick={() => handleReview('approved')}>
              <CheckCircle2 size={14} />通过并修正为正常
            </button>
          </>
        }
      >
        {reviewing && (
          <div style={{ display: 'grid', gap: 12 }}>
            <div style={{ padding: 12, borderRadius: 8, background: 'var(--bg-sidebar)', fontSize: 13, lineHeight: 1.8 }}>
              <div><strong>第 {reviewing.segmentIndex + 1} 段 · {reviewing.kind === 'in' ? '补签到' : '补签退'}</strong></div>
              <div>当前签到 {reviewing.inTime ? formatShanghaiTime(reviewing.inTime) : '无记录'}　签退 {reviewing.outTime ? formatShanghaiTime(reviewing.outTime) : '无记录'}</div>
              <div><strong>{labels.site}与工位：</strong>{reviewing.locationName}{reviewing.workstationLabel && <SeatMapLink boot={boot} locationId={reviewing.locationId} focusUserId={reviewing.userId} initialDate={reviewing.date}>{reviewing.workstationLabel}</SeatMapLink>}</div>
              <div><strong>原节点状态：</strong><StatusTag kind={reviewing.kind} status={reviewing.originalStatus} /></div>
              <div><strong>申诉原因：</strong>{reviewing.reasonLabel}</div>
              <div><strong>详细说明：</strong>{reviewing.reasonDetail}</div>
              <div><strong>申请补签时间：</strong>{reviewing.requestedTime}</div>
            </div>
            <div className="ud-field">
              <label className="ud-field-label">审核备注（选填）</label>
              <textarea className="ud-textarea" value={reviewNote} onChange={e => setReviewNote(e.target.value)} placeholder="例如：已核实在场，同意补签" />
            </div>
          </div>
        )}
      </Drawer>

      {/* Admin Direct Manual Fix Drawer */}
      <Drawer
        open={manualOpen}
        title="管理员直接补签 / 修正"
        subtitle="默认保留已有打卡时间。修正会记录操作日志并通知成员。"
        onClose={() => setManualOpen(false)}
        footer={
          <>
            <button type="button" className="ud-btn" onClick={() => setManualOpen(false)}>取消</button>
            <button type="submit" form="manual-fix-form" className="ud-btn primary" disabled={submitting || reading || !choice || futureTime || !mNote.trim() || (!keepTime && !newTime)}>确认修正</button>
          </>
        }
      >
        <form id="manual-fix-form" onSubmit={handleManualFix}>
          <CorrectionArea key={`${mUserId}:${mDate}:${choice?.segmentIndex ?? ''}`} areas={choice?.correctionAreas} />
          <div className="ud-field">
            <label className="ud-field-label">成员 *</label>
            <select className="ud-select" aria-label="修正成员" value={mUserId} onChange={e => { setOptions([]); setMUserId(e.target.value); }} required>
              {users.map(u => <option key={u.id} value={u.id}>{u.name} {u.employeeNo ? `(${u.employeeNo})` : ''}</option>)}
            </select>
          </div>
          <label className="ud-field">日期
            <input type="date" className="ud-input" max={boot.today} value={mDate} onChange={e => { setOptions([]); setMDate(e.target.value); }} required />
          </label>
          {reading ? <p>正在核对排班…</p> : !options.length ? (
            <div className="ud-banner">{optionError || '当天没有可修正的排班节点，请选择其他日期。'}</div>
          ) : (
            <>
              <label className="ud-field">排班与节点
                <select className="ud-select" aria-label="排班与节点" value={`${mSeg}:${mKind}`} onChange={e => {
                  const n = options.find(o => `${o.segmentIndex}:${o.kind}` === e.target.value);
                  if (n) { setMSeg(n.segmentIndex); setMKind(n.kind); }
                }}>
                  {options.map(n => <option key={`${n.segmentIndex}:${n.kind}`} value={`${n.segmentIndex}:${n.kind}`}>
                    第 {n.segmentIndex + 1} 段 {n.start}–{n.end} · {n.kind === 'in' ? '签到' : '签退'} · {nodeStatus(n.status,n.kind)}
                  </option>)}
                </select>
              </label>
              {choice && <div className="ud-banner">
                <div>{choice.location}<br />原记录　{nodeStatus(choice.status,mKind)} · {choice.punchedAt ? formatShanghaiTime(choice.punchedAt) : '无打卡时间'}</div>
              </div>}
              <label className="ud-field">修正为
                <select className="ud-select" aria-label="修正状态" value={mStatus} onChange={e => setMStatus(e.target.value as typeof mStatus)}>
                  <option value="normal">正常</option>
                  {mKind === 'in' ? <option value="late">晚到</option> : <option value="early">提前签退</option>}
                </select>
              </label>
              {choice?.punchedAt && <label><input type="checkbox" checked={editTime} onChange={e => setEditTime(e.target.checked)} /> 同时修改打卡时间</label>}
              {!keepTime && <label className="ud-field">实际打卡时间（北京时间）
                <input className="ud-input" type="time" required value={newTime} onChange={e => setNewTime(e.target.value)} />
              </label>}
              {futureTime && <div className="ud-banner danger" role="alert">不能补录未来时间，请核对实际打卡时间。</div>}
            </>
          )}
          <div className="ud-field">
            <label className="ud-field-label">修正原因说明 *</label>
            <textarea className="ud-textarea" value={mNote} onChange={e => setMNote(e.target.value)} required placeholder="例如：现场开会确认在岗，人工补录正常" />
          </div>
        </form>
      </Drawer>
    </div>
  );
}
