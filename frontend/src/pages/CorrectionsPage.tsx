import React, { useEffect, useState } from 'react';
import { CheckCircle2, XCircle, Wrench, Radio, Wifi, AlertTriangle } from 'lucide-react';
import { api, formatShanghaiDateTime, formatShanghaiTime } from '../api/client';
import type { BootstrapData, UserProfile } from '../types';
import { StatusTag } from '../components/StatusTag';
import { Drawer } from '../components/Drawer';

interface Props {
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

export function CorrectionsPage({ boot, onToast }: Props) {
  const isManager = boot.session.role !== 'user';
  const [tab, setTab] = useState<'corrections' | 'spotChecks'>('corrections');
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

  const load = async () => {
    setLoading(true);
    try {
      const q = statusFilter === 'pending' ? '?status=pending' : '';
      const [cRes, sRes, uRes] = await Promise.all([
        api<{ corrections: any[] }>(`/api/corrections${q}`),
        api<{ spotChecks: any[]; trustMap?: Record<string, any> }>('/api/spot-checks'),
        isManager ? api<{ users: UserProfile[] }>('/api/users') : Promise.resolve({ users: [] }),
      ]);
      setItems(cRes.corrections);
      setSpotChecks(sRes.spotChecks || []);
      setTrustMap(sRes.trustMap || {});
      setUsers(uRes.users);
      if (!mUserId && uRes.users.length > 0) setMUserId(uRes.users[0].id);
      if (!spotTargetUserId && uRes.users.length > 0) setSpotTargetUserId(uRes.users[0].id);
    } catch (e: any) {
      onToast(e.message || '加载补签记录失败', 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, [statusFilter]);

  const handleTriggerSpotCheck = async () => {
    if (!spotTargetUserId) return onToast('请先选择成员', 'error');
    setTriggeringSpot(true);
    try {
      await api('/api/spot-checks/trigger', { userId: spotTargetUserId, windowMin: 15 });
      onToast('已向该成员发送在位抽查通知', 'success');
      await load();
    } catch (e: any) {
      onToast(e.message || '发起抽查失败', 'error');
    } finally {
      setTriggeringSpot(false);
    }
  };

  const handleReviewSpotCheck = async (id: string, action: 'excused' | 'voided') => {
    if (action === 'voided' && !confirm('确定标记为「不在位」？该时段的累计工时与灵石将被作废。')) return;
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
      await api(`/api/corrections/${encodeURIComponent(reviewing.id)}/review`, { decision, reviewNote });
      onToast(decision === 'approved' ? '已通过补签申诉，记录已更新为正常' : '已驳回该补签申诉', 'success');
      setReviewing(null);
      setReviewNote('');
      await load();
    } catch (e: any) {
      onToast(e.message, 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const handleManualFix = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      await api('/api/attendance/manual-correct', {
        userId: mUserId, date: mDate, segmentIndex: Number(mSeg), kind: mKind, status: mStatus, note: mNote,
      });
      onToast('已人工修正该签到签退节点并记录审计日志', 'success');
      setManualOpen(false);
      setMNote('');
    } catch (e: any) {
      onToast(e.message, 'error');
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
              <button type="button" className="ud-btn sm primary" disabled={triggeringSpot || !spotTargetUserId} onClick={handleTriggerSpotCheck}>
                <Radio size={13} />{triggeringSpot ? '发送中…' : '立即发起在位抽查'}
              </button>
              <span style={{ fontSize: 12, color: 'var(--ink-secondary)', marginLeft: 'auto' }}>
                自动抽查按信用自适应（高信用 0.35× 低打扰 · 异常样本 1.8× 重点核验）
              </span>
            </div>
          )}

          <div className="ud-table-wrap desktop-only-table">
            <table className="ud-table">
              <thead>
                <tr>
                  <th>成员</th>
                  <th>日期 / 基地工位</th>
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
                          {sc.locationName}{sc.workstationLabel ? ` · ${sc.workstationLabel}` : ''}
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
                            <span className="ud-tag purple">+{sc.bonusEggs} 灵石</span>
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
                          <div>距基地 {sc.distance}m</div>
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
                    <span>{sc.locationName}{sc.workstationLabel ? ` · ${sc.workstationLabel}` : ''}</span>
                    {sc.distance !== null && sc.distance !== undefined && <span>距基地 {sc.distance}m</span>}
                    {sc.bonusEggs > 0 && <span className="ud-tag purple">+{sc.bonusEggs} 灵石</span>}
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
          {isManager && (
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
                <th>应签到基地与工位</th>
                <th>原状态 / 申诉原因</th>
                <th>状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr><td colSpan={6} style={{ textAlign: 'center', padding: 36, color: 'var(--ink-secondary)' }}>加载中…</td></tr>
              ) : items.length === 0 ? (
                <tr><td colSpan={6} style={{ textAlign: 'center', padding: 40, color: 'var(--ink-secondary)' }}>暂无补签或异常申诉记录。成员可在「今日签到」或「签到报告」中针对未签到/晚到节点直接发起。</td></tr>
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
                    {item.workstationLabel && <div style={{ fontSize: 11, color: 'var(--ink-secondary)' }}>{item.workstationLabel}</div>}
                  </td>
                  <td>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                      <StatusTag status={item.originalStatus} />
                      <span className="ud-tag gray">{item.reasonLabel}</span>
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--ink-secondary)', maxWidth: 260 }}>{item.reasonDetail}</div>
                  </td>
                  <td>
                    <StatusTag status={item.status} />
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
                    {item.status === 'pending' && item.canReview ? (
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
            <div style={{ textAlign: 'center', padding: 28, color: 'var(--ink-secondary)', fontSize: 13 }}>暂无补签或异常申诉记录</div>
          ) : items.map(item => (
            <div key={item.id} className="mobile-row-card">
              <div className="mobile-row-head">
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <strong style={{ fontSize: 14 }}>{item.userName}</strong>
                  <StatusTag status={item.originalStatus} />
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  {item.usedCoupon && <span className="ud-tag purple">补救卡</span>}
                  <StatusTag status={item.status} />
                </div>
              </div>
              <div className="mobile-row-meta tabular">
                <span>{item.date} · {item.kind === 'in' ? '签到' : '签退'}（{item.requestedTime}）</span>
                <span>{item.locationName || '—'}{item.workstationLabel ? ` · ${item.workstationLabel}` : ''}</span>
              </div>
              <div style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                <strong>{item.reasonLabel}：</strong>{item.reasonDetail}
              </div>
              {item.status === 'pending' && item.canReview ? (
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
              <div><strong>地点与工位：</strong>{reviewing.locationName}{reviewing.workstationLabel ? `（${reviewing.workstationLabel}）` : ''}</div>
              <div><strong>原节点状态：</strong><StatusTag status={reviewing.originalStatus} /></div>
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
        subtitle="无需等待成员申诉，直接修正任意排班节点的签到签退状态并留痕审计"
        onClose={() => setManualOpen(false)}
        footer={
          <>
            <button type="button" className="ud-btn" onClick={() => setManualOpen(false)}>取消</button>
            <button type="submit" form="manual-fix-form" className="ud-btn primary" disabled={submitting}>确认修正</button>
          </>
        }
      >
        <form id="manual-fix-form" onSubmit={handleManualFix}>
          <div className="ud-field">
            <label className="ud-field-label">成员 *</label>
            <select className="ud-select" value={mUserId} onChange={e => setMUserId(e.target.value)} required>
              {users.map(u => <option key={u.id} value={u.id}>{u.name} {u.employeeNo ? `(${u.employeeNo})` : ''}</option>)}
            </select>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div className="ud-field">
              <label className="ud-field-label">日期 *</label>
              <input type="date" className="ud-input" value={mDate} onChange={e => setMDate(e.target.value)} required />
            </div>
            <div className="ud-field">
              <label className="ud-field-label">时段序号</label>
              <select className="ud-select" value={mSeg} onChange={e => setMSeg(Number(e.target.value))}>
                <option value={0}>第 1 时段（上午）</option>
                <option value={1}>第 2 时段（下午）</option>
                <option value={2}>第 3 时段</option>
              </select>
            </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div className="ud-field">
              <label className="ud-field-label">节点类型</label>
              <select className="ud-select" value={mKind} onChange={e => setMKind(e.target.value as any)}>
                <option value="in">签到</option>
                <option value="out">签退</option>
              </select>
            </div>
            <div className="ud-field">
              <label className="ud-field-label">修正为状态</label>
              <select className="ud-select" value={mStatus} onChange={e => setMStatus(e.target.value as any)}>
                <option value="normal">正常</option>
                <option value="late">晚到</option>
                <option value="early">提前签退</option>
              </select>
            </div>
          </div>
          <div className="ud-field">
            <label className="ud-field-label">修正原因说明 *</label>
            <textarea className="ud-textarea" value={mNote} onChange={e => setMNote(e.target.value)} required placeholder="例如：现场开会确认在岗，人工补录正常" />
          </div>
        </form>
      </Drawer>
    </div>
  );
}
