import React, { useEffect, useState } from 'react';
import { ExternalLink, RefreshCw, MapPin, Download } from 'lucide-react';
import { api, acquirePosition, formatShanghaiDateTime, isMobileClient } from '../api/client';
import type { BootstrapData } from '../types';
import { StatusTag } from '../components/StatusTag';

interface Props {
  boot: BootstrapData;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

export function WorkflowsPage({ boot, onToast }: Props) {
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [busyId, setBusyId] = useState('');
  const [overtimeLocs, setOvertimeLocs] = useState<Record<string, string>>({});

  const load = async () => {
    setLoading(true);
    setLoadError('');
    try {
      const res = await api('/api/workflows');
      setData(res);
    } catch (e: any) {
      const msg = e.message || '加载审批记录失败';
      setLoadError(msg);
      onToast(msg, 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, []);

  const pickLink = (item: any) => (isMobileClient() ? (item?.url || item?.nativeUrl) : (item?.desktopUrl || item?.nativeDesktopUrl));

  const syncLeaveCalendar = async (reqId: string) => {
    setBusyId(reqId);
    try {
      await api(`/api/workflows/${encodeURIComponent(reqId)}/calendar`, {});
      onToast('已加入日程，稍后可查看状态', 'success');
      await load();
    } catch (e: any) {
      onToast(e.message, 'error');
    } finally {
      setBusyId('');
    }
  };

  const verifyOvertime = async (reqId: string, rangeIndex: number) => {
    const locId = overtimeLocs[`${reqId}:${rangeIndex}`] || data?.locations?.[0]?.id;
    if (!locId) return onToast('请先选择加班地点', 'error');
    setBusyId(`${reqId}:${rangeIndex}`);
    try {
      const fix = await acquirePosition(boot.mode);
      await api(`/api/workflows/${encodeURIComponent(reqId)}/calendar`, {
        rangeIndex,
        locationId: locId,
        latitude: fix.latitude,
        longitude: fix.longitude,
        accuracy: fix.accuracy,
        coordinateSystem: fix.coordinateSystem,
        locatedAt: new Date(fix.timestamp).toISOString(),
      });
      onToast('到场确认成功，正在加入日程', 'success');
      await load();
    } catch (e: any) {
      onToast(e.message, 'error');
    } finally {
      setBusyId('');
    }
  };

  if (loading && !data) {
    return <div className="ud-card"><div className="ud-card-body" style={{ textAlign: 'center', padding: 40, color: 'var(--ink-secondary)' }}>正在加载申请记录…</div></div>;
  }
  if (!data) {
    return (
      <div className="ud-card">
        <div className="ud-card-body" style={{ textAlign: 'center', padding: 40, color: 'var(--red-ink)', display: 'grid', gap: 12, justifyItems: 'center' }}>
          <span>{loadError || '加载申请记录失败'}</span>
          <button type="button" className="ud-btn sm" onClick={load}><RefreshCw size={13} />重新加载</button>
        </div>
      </div>
    );
  }

  return (
    <div>
      {/* Feishu Approval Launch Cards */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 14, marginBottom: 18 }}>
        {[
          { kind: 'leave', title: '请假申请', desc: '审批通过后对应时段自动免签，可加入个人日程。', btn: '发起请假' },
          { kind: 'overtime', title: '加班申请', desc: '审批通过后到场确认即可记录并加入日程。', btn: '发起加班' },
        ].map(card => (
          <div key={card.kind} className="ud-card">
            <div className="ud-card-body">
              <h3 style={{ fontSize: 15, marginBottom: 6 }}>{card.title}</h3>
              <p style={{ fontSize: 13, color: 'var(--ink-secondary)', marginBottom: 14 }}>{card.desc}</p>
              {data.enabled && data.definitions?.[card.kind] ? (
                <a className="ud-btn primary" href={pickLink(data.definitions[card.kind])}>
                  <ExternalLink size={14} />{card.btn}
                </a>
              ) : (
                <button className="ud-btn" disabled>暂未开放</button>
              )}
            </div>
          </div>
        ))}
      </div>

      <div className="ud-card">
        <div className="ud-toolbar">
          <strong>申请记录（{data.requests.length}）</strong>
          <div style={{ display: 'flex', gap: 8, marginLeft: 'auto' }}>
            <button className="ud-btn sm" onClick={load}><RefreshCw size={13} />刷新</button>
            {!boot.session.previewing && boot.session.role !== 'user' && (
              <a className="ud-btn sm" href="/api/workflows.csv" download><Download size={13} />导出记录</a>
            )}
          </div>
        </div>

        <div className="ud-card-body">
          {data.requests.length === 0 ? (
            <div style={{ textAlign: 'center', padding: 36, color: 'var(--ink-secondary)' }}>
              暂无申请记录，提交后审批进度会自动更新在这里。
            </div>
          ) : (
            <div style={{ display: 'grid', gap: 12 }}>
              {data.requests.map((r: any) => (
                <div key={r.id} style={{ padding: 14, borderRadius: 8, border: '1px solid var(--border-card)', background: 'var(--bg-surface)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, marginBottom: 10 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <strong>{r.kind === 'leave' ? '请假' : '加班'}</strong>
                      <span style={{ color: 'var(--ink-secondary)', fontSize: 13 }}>{r.userName}</span>
                      {r.unmatched && <span className="ud-tag amber">待同步成员档案</span>}
                    </div>
                    <StatusTag status={r.status} />
                  </div>

                  {r.error ? (
                    <div className="ud-banner danger" style={{ marginBottom: 8 }}>{r.error}</div>
                  ) : (
                    <div style={{ display: 'grid', gap: 8, marginBottom: 10 }}>
                      {r.ranges.map((range: any, idx: number) => {
                        const proof = r.verified.find((v: any) => v.rangeIndex === idx);
                        return (
                          <div key={idx} style={{ padding: '10px 12px', borderRadius: 6, background: 'var(--bg-sidebar)', fontSize: 13 }}>
                            <div className="tabular" style={{ fontWeight: 500 }}>
                              {formatShanghaiDateTime(range.start)} — {formatShanghaiDateTime(range.end)}
                            </div>
                            {r.kind === 'overtime' && (
                              <div style={{ marginTop: 6 }}>
                                {proof ? (
                                  <span className="ud-tag green">已在 {proof.locationName} 现场核验（{formatShanghaiDateTime(proof.at)}）</span>
                                ) : r.isOwn && r.status === 'APPROVED' ? (
                                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginTop: 6 }}>
                                    <select
                                      className="ud-select"
                                      style={{ width: 200 }}
                                      value={overtimeLocs[`${r.id}:${idx}`] || data.locations?.[0]?.id || ''}
                                      onChange={e => setOvertimeLocs({ ...overtimeLocs, [`${r.id}:${idx}`]: e.target.value })}
                                    >
                                      {data.locations.map((l: any) => <option key={l.id} value={l.id}>{l.name}</option>)}
                                    </select>
                                    <button
                                      className="ud-btn sm primary"
                                      disabled={busyId === `${r.id}:${idx}`}
                                      onClick={() => verifyOvertime(r.id, idx)}
                                    >
                                      <MapPin size={13} />{busyId === `${r.id}:${idx}` ? '定位确认中…' : '到场确认并加日程'}
                                    </button>
                                  </div>
                                ) : null}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, fontSize: 12, color: 'var(--ink-secondary)' }}>
                    <a href={pickLink(r)}>查看审批单</a>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      {r.isOwn && r.kind === 'leave' && r.status === 'APPROVED' && !r.error && r.calendarStatus === 'none' && (
                        <button className="ud-btn sm primary" disabled={busyId === r.id} onClick={() => syncLeaveCalendar(r.id)}>
                          加入日程
                        </button>
                      )}
                      {r.calendarStatus === 'synced' && <span className="ud-tag green">已加入日程</span>}
                      {r.calendarStatus === 'pending' && <span className="ud-tag blue">日程同步中</span>}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
