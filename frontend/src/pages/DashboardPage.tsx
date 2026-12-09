import React, { useEffect, useState } from 'react';
import { AlertTriangle, MapPin, CheckCircle2, FileWarning, ArrowRight, RefreshCw, Armchair } from 'lucide-react';
import { api } from '../api/client';
import type { BootstrapData } from '../types';
import { StatusTag } from '../components/StatusTag';

interface Props {
  boot: BootstrapData;
  onNavigate: (view: string) => void;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

export function DashboardPage({ boot, onNavigate, onToast }: Props) {
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);

  const load = async () => {
    setLoading(true);
    try {
      const res = await api('/api/dashboard');
      setData(res);
    } catch (e: any) {
      onToast(e.message || '加载实时看板失败', 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, [boot.session.role]);

  if (loading || !data) {
    return <div className="ud-card"><div className="ud-card-body" style={{ textAlign: 'center', padding: 48, color: 'var(--ink-secondary)' }}>正在汇总各基地实时在线状态…</div></div>;
  }

  const { totals, siteCards, pendingCorrectionsCount, alerts } = data;

  return (
    <div>
      {alerts.unreachableUsers.length > 0 && (
        <div className="ud-banner danger">
          <AlertTriangle size={17} style={{ flexShrink: 0, marginTop: 2 }} />
          <div style={{ flex: 1 }}>
            <strong>{alerts.unreachableUsers.length} 位成员不在飞书应用可用范围内（错误码 230013）</strong>
            <div style={{ fontSize: 12, marginTop: 2 }}>
              受影响成员：{alerts.unreachableUsers.map((u: any) => u.name).join('、')}。系统已自动暂停重复推送，请在飞书开放平台补充应用可用范围。
            </div>
          </div>
          <button className="ud-btn sm" onClick={() => onNavigate('integration')}>查看诊断</button>
        </div>
      )}

      {alerts.unmatchedApprovals > 0 && (
        <div className="ud-banner warn">
          <FileWarning size={17} style={{ flexShrink: 0, marginTop: 2 }} />
          <div style={{ flex: 1 }}>
            有 <strong>{alerts.unmatchedApprovals}</strong> 条飞书原生请假/加班审批记录尚未匹配到本地成员，请先同步飞书通讯录并导入对应成员。
          </div>
          <button className="ud-btn sm" onClick={() => onNavigate('users')}>去同步成员</button>
        </div>
      )}

      {/* Top KPI Strip */}
      <div className="ud-kpi-grid">
        <div className="ud-kpi">
          <div className="ud-kpi-label">今日应上线节点</div>
          <div className="ud-kpi-value">{totals.expected}</div>
          <div className="ud-kpi-sub">共 {totals.totalUsers} 人（免登 {totals.exemptUsers} 人）</div>
        </div>
        <div className="ud-kpi">
          <div className="ud-kpi-label">正常在线</div>
          <div className="ud-kpi-value green">{totals.normal}</div>
          <div className="ud-kpi-sub">待上线/下线 {totals.pending} 次</div>
        </div>
        <div className="ud-kpi">
          <div className="ud-kpi-label">未上线 / 晚到提前下线</div>
          <div className={`ud-kpi-value ${totals.missing + totals.late + totals.early > 0 ? 'red' : ''}`}>
            {totals.missing} / {totals.late + totals.early}
          </div>
          <div className="ud-kpi-sub">零宽限规则 · 异常一目了然</div>
        </div>
        <div className="ud-kpi">
          <div className="ud-kpi-label">上课中 / 已请假</div>
          <div className="ud-kpi-value blue">{totals.inClass} / {totals.onLeave}</div>
          <div className="ud-kpi-sub">自动免登不计未上线</div>
        </div>
        <div className="ud-kpi" style={{ cursor: 'pointer' }} onClick={() => onNavigate('corrections')}>
          <div className="ud-kpi-label">待审核补登申诉</div>
          <div className={`ud-kpi-value ${pendingCorrectionsCount > 0 ? 'amber' : ''}`}>{pendingCorrectionsCount}</div>
          <div className="ud-kpi-sub" style={{ color: 'var(--lark-blue)' }}>点击前往审核 →</div>
        </div>
      </div>

      {/* Per-Base Live Attendance Section Header */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12, flexWrap: 'wrap', gap: 10 }}>
        <h2 style={{ fontSize: 15, fontWeight: 600 }}>各基地今日明细（{data.today}）</h2>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <button className="ud-btn sm" onClick={load}><RefreshCw size={13} />刷新</button>
          <button className="ud-btn sm" onClick={() => onNavigate('workstations')}>
            <Armchair size={13} />工位看板
          </button>
          <button className="ud-btn sm primary" onClick={() => onNavigate('reports')}>
            多维上下线报告 <ArrowRight size={13} />
          </button>
        </div>
      </div>
      {siteCards.length === 0 ? (
        <div className="ud-card">
          <div className="ud-card-body" style={{ textAlign: 'center', padding: 40, color: 'var(--ink-secondary)' }}>
            今日暂无已生效排班。请前往「排班管理」为管理分组设置常规周规则，并为成员绑定工位。
          </div>
        </div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 14, marginBottom: 20 }}>
          {siteCards.map((site: any) => (
            <div key={site.locationId || site.locationName} className="ud-card">
              <div className="ud-card-head">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                  <span style={{ width: 10, height: 10, borderRadius: 3, background: site.locationColor, flexShrink: 0 }} />
                  <h3 style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{site.locationName}</h3>
                </div>
                <span className="ud-tag gray tabular">应上线 {site.expected}</span>
              </div>
              <div className="ud-card-body">
                <div style={{ display: 'flex', gap: 14, fontSize: 12, marginBottom: 12, flexWrap: 'wrap' }}>
                  <span>正常 <strong style={{ color: 'var(--green-ink)' }}>{site.normal}</strong></span>
                  <span>晚到/提前下线 <strong style={{ color: 'var(--amber-ink)' }}>{site.late + site.early}</strong></span>
                  <span>未上线 <strong style={{ color: 'var(--red-ink)' }}>{site.missing}</strong></span>
                  <span>上课中 <strong style={{ color: 'var(--teal-ink)' }}>{site.inClass}</strong></span>
                  <span>请假 <strong style={{ color: 'var(--lark-blue)' }}>{site.onLeave}</strong></span>
                </div>

                {site.attentionList.length === 0 ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--green-ink)', background: 'var(--green-bg)', padding: '8px 10px', borderRadius: 6 }}>
                    <CheckCircle2 size={14} />本基地目前无未上线或晚到异常
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {site.attentionList.map((item: any, idx: number) => (
                      <div key={idx} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '7px 10px', borderRadius: 6, background: 'var(--bg-sidebar)', fontSize: 12 }}>
                        <div style={{ minWidth: 0 }}>
                          <strong>{item.userName}</strong>
                          <span style={{ color: 'var(--ink-secondary)', marginLeft: 6 }}>
                            {item.workstationLabel || '未指定工位'}
                          </span>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                          <span className="tabular" style={{ color: 'var(--ink-secondary)' }}>
                            {item.scheduledTime} {item.kind === 'in' ? '上线' : '下线'}
                          </span>
                          <StatusTag status={item.status} />
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {alerts.unboundWorkstationUsers.length > 0 && (
        <div className="ud-banner">
          <MapPin size={16} style={{ flexShrink: 0, marginTop: 2 }} />
          <div style={{ flex: 1 }}>
            还有 <strong>{alerts.unboundWorkstationUsers.length}</strong> 位需上线成员尚未绑定工位（{alerts.unboundWorkstationUsers.slice(0, 6).map((u: any) => u.name).join('、')}{alerts.unboundWorkstationUsers.length > 6 ? ' 等' : ''}），绑定后即可自动匹配基地排班。
          </div>
          <button className="ud-btn sm primary" onClick={() => onNavigate('users')}>去绑定工位</button>
        </div>
      )}
    </div>
  );
}
