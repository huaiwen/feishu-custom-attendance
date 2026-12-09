import React, { useEffect, useState } from 'react';
import { RefreshCw, Bell, CheckCircle2, AlertTriangle, ExternalLink, Shield } from 'lucide-react';
import { api, formatShanghaiDateTime } from '../api/client';
import type { BootstrapData } from '../types';

interface Props {
  boot: BootstrapData;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

export function IntegrationPage({ boot, onToast }: Props) {
  const isOrgAdmin = boot.session.role === 'org_admin';
  const [status, setStatus] = useState<any>(null);
  const [remData, setRemData] = useState<any>(null);
  const [prefs, setPrefs] = useState<any>(null);
  const [syncing, setSyncing] = useState(false);
  const [savingPref, setSavingPref] = useState(false);
  const [testingRem, setTestingRem] = useState(false);

  const load = async () => {
    try {
      const [sRes, rRes] = await Promise.all([
        isOrgAdmin ? api('/api/integration/status') : Promise.resolve(null),
        boot.session.userId ? api('/api/reminders/preferences') : Promise.resolve(null),
      ]);
      setStatus(sRes);
      setRemData(rRes);
      if (rRes?.preferences) setPrefs(rRes.preferences);
    } catch (e: any) {
      onToast(e.message || '加载飞书集成状态失败', 'error');
    }
  };

  useEffect(() => { load(); }, []);

  const handleSync = async () => {
    setSyncing(true);
    try {
      const res = await api<any>('/api/feishu/sync', {});
      onToast(`飞书通讯录同步完成：${res.departmentsCount} 部门，${res.updatedCount} 成员已刷新`, 'success');
      await load();
    } catch (e: any) {
      onToast(e.message, 'error');
    } finally {
      setSyncing(false);
    }
  };

  const handleSavePrefs = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingPref(true);
    try {
      await api('/api/reminders/preferences', prefs, 'PUT');
      onToast('飞书提醒偏好已保存', 'success');
      await load();
    } catch (e: any) {
      onToast(e.message, 'error');
    } finally {
      setSavingPref(false);
    }
  };

  const handleTestReminder = async () => {
    setTestingRem(true);
    try {
      await api('/api/reminders/test', {});
      onToast('测试卡片已发送到你的飞书消息，请查收', 'success');
      await load();
    } catch (e: any) {
      onToast(e.message, 'error');
    } finally {
      setTestingRem(false);
    }
  };

  const caps = status?.directoryCapabilities;

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      {/* Personal & Admin Reminder Preferences */}
      {prefs && (
        <div className="ud-card">
          <div className="ud-card-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Bell size={16} color="var(--lark-blue)" />
              <h3>飞书机器人提醒设置</h3>
            </div>
            <button className="ud-btn sm" disabled={testingRem || !remData?.enabled} onClick={handleTestReminder}>
              {testingRem ? '发送中…' : '发一条测试提醒给我'}
            </button>
          </div>
          <div className="ud-card-body">
            <form onSubmit={handleSavePrefs} style={{ display: 'grid', gap: 14, maxWidth: 560 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 500 }}>
                <input type="checkbox" checked={prefs.checkinEnabled} onChange={e => setPrefs({ ...prefs, checkinEnabled: e.target.checked })} />
                <span>开启飞书互动卡片提醒（已请假 / 上课中 / 已签到自动静默）</span>
              </label>

              {prefs.checkinEnabled && (
                <div style={{ padding: 12, borderRadius: 8, background: 'var(--bg-sidebar)', border: '1px solid var(--border-subtle)', display: 'grid', gap: 10 }}>
                  <div className="ud-field" style={{ marginBottom: 0 }}>
                    <label className="ud-field-label">打扰策略</label>
                    <select
                      className="ud-select"
                      value={prefs.reminderMode || 'low_noise'}
                      onChange={e => setPrefs({ ...prefs, reminderMode: e.target.value })}
                    >
                      <option value="low_noise">低打扰模式（推荐）：平时不提前推，仅签到过点 5 分钟未签时轻提醒</option>
                      <option value="standard">常规模式：每次签到 / 签退前按设定时间提前提醒</option>
                    </select>
                  </div>

                  {prefs.reminderMode === 'standard' && (
                    <div className="ud-field" style={{ marginBottom: 0 }}>
                      <label className="ud-field-label">提前多久提醒</label>
                      <select className="ud-select" style={{ width: 180 }} value={prefs.beforeMinutes} onChange={e => setPrefs({ ...prefs, beforeMinutes: Number(e.target.value) })}>
                        <option value={15}>提前 15 分钟</option>
                        <option value={30}>提前 30 分钟</option>
                      </select>
                    </div>
                  )}

                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                    <input
                      type="checkbox"
                      checked={prefs.signoutRescueEnabled !== false}
                      onChange={e => setPrefs({ ...prefs, signoutRescueEnabled: e.target.checked })}
                    />
                    <span>开启「防白干签退提醒」（已签到但超过签退时间 15 分钟未签退时，推一次提醒锁定灵石）</span>
                  </label>
                </div>
              )}

              {boot.session.role !== 'user' && (
                <div style={{ padding: 12, borderRadius: 8, background: 'var(--bg-sidebar)', border: '1px solid var(--border-subtle)', display: 'grid', gap: 10 }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 500 }}>
                    <input type="checkbox" checked={prefs.adminDigestEnabled} onChange={e => setPrefs({ ...prefs, adminDigestEnabled: e.target.checked })} />
                    <span>管理员定时汇总推送（告别逐节点轰炸，按设定时间点一次汇总异常）</span>
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--ink-secondary)' }}>
                    <input type="checkbox" checked={prefs.adminDigestOnlyAnomalies} onChange={e => setPrefs({ ...prefs, adminDigestOnlyAnomalies: e.target.checked })} />
                    <span>全员无未签到 / 晚到异常时保持静默，不发送打扰消息</span>
                  </label>
                  <div>
                    <div className="ud-field-label" style={{ marginBottom: 4 }}>每日汇总推送时间（逗号分隔，如 10:00,15:00,19:00）</div>
                    <input
                      className="ud-input tabular"
                      value={(prefs.adminDigestTimes || []).join(',')}
                      onChange={e => setPrefs({ ...prefs, adminDigestTimes: e.target.value.split(/[,，\s]+/).filter(Boolean) })}
                    />
                  </div>
                </div>
              )}

              <div>
                <button type="submit" className="ud-btn primary" disabled={savingPref}>
                  {savingPref ? '保存中…' : '保存提醒设置'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Org Admin Feishu Deep Integration Diagnostics */}
      {isOrgAdmin && status && (
        <>
          <div className="ud-card">
            <div className="ud-card-head">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Shield size={16} color="var(--lark-blue)" />
                <h3>飞书 API 接入与通讯录权限自检</h3>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                {boot.mode === 'feishu' && (
                  <button className="ud-btn sm primary" onClick={handleSync} disabled={syncing}>
                    <RefreshCw size={13} />{syncing ? '同步中…' : '立即同步通讯录'}
                  </button>
                )}
                {status.ledgerUrl && (
                  <a className="ud-btn sm" href={status.ledgerUrl} target="_blank" rel="noopener noreferrer">
                    <ExternalLink size={13} />打开多维表格台账
                  </a>
                )}
              </div>
            </div>
            <div className="ud-card-body" style={{ display: 'grid', gap: 12 }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 }}>
                <div style={{ padding: 12, borderRadius: 8, background: 'var(--bg-sidebar)' }}>
                  <div style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>工号字段同步（employee_no）</div>
                  <div style={{ marginTop: 6, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6 }}>
                    {caps?.employeeNoSynced ? (
                      <><CheckCircle2 size={15} color="var(--green-ink)" />已自动同步</>
                    ) : (
                      <><AlertTriangle size={15} color="var(--amber-ink)" />待飞书开通权限</>
                    )}
                  </div>
                  {!caps?.employeeNoSynced && (
                    <div style={{ fontSize: 11, color: 'var(--ink-secondary)', marginTop: 4 }}>
                      在飞书开放平台开通只读权限 <code>contact:user.employee_id:readonly</code> 后点击「立即同步」即可自动回填全员工号。
                    </div>
                  )}
                </div>

                <div style={{ padding: 12, borderRadius: 8, background: 'var(--bg-sidebar)' }}>
                  <div style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>组织部门树与受雇信息</div>
                  <div style={{ marginTop: 6, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6 }}>
                    {caps?.departmentIdsSynced ? (
                      <><CheckCircle2 size={15} color="var(--green-ink)" />已同步</>
                    ) : (
                      <><AlertTriangle size={15} color="var(--amber-ink)" />仅基础字段</>
                    )}
                  </div>
                  {(!caps?.departmentIdsSynced || !caps?.employmentInfoSynced) && (
                    <div style={{ fontSize: 11, color: 'var(--ink-secondary)', marginTop: 4 }}>
                      建议补充开通 <code>contact:user.department:readonly</code> 与 <code>contact:user.employee:readonly</code>。
                    </div>
                  )}
                </div>

                <div style={{ padding: 12, borderRadius: 8, background: 'var(--bg-sidebar)' }}>
                  <div style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>长连接与多维表格台账</div>
                  <div style={{ marginTop: 6, fontWeight: 600 }}>
                    已归档 {status.archivedCount} 条 · 待处理 {status.pendingJobs} 项
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--ink-secondary)', marginTop: 4 }}>
                    最近事件：{status.lastEventAt ? formatShanghaiDateTime(status.lastEventAt) : '尚未收到'}
                  </div>
                </div>
              </div>

              {status.unreachableUsers?.length > 0 && (
                <div className="ud-banner danger" style={{ marginBottom: 0 }}>
                  <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
                  <div>
                    <strong>飞书消息不可达成员（错误码 230013）：</strong>
                    {status.unreachableUsers.map((u: any) => u.name).join('、')}。请在飞书开放平台 → 版本管理与发布 → 可用范围中添加这些成员，系统已自动熔断重复发送。
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Audit Logs */}
          <div className="ud-card">
            <div className="ud-card-head"><h3>最近管理审计日志</h3></div>
            <div className="ud-table-wrap">
              <table className="ud-table">
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>操作人</th>
                    <th>动作</th>
                    <th>说明</th>
                  </tr>
                </thead>
                <tbody>
                  {status.recentAudit?.length === 0 ? (
                    <tr><td colSpan={4} style={{ textAlign: 'center', padding: 24, color: 'var(--ink-secondary)' }}>暂无审计日志</td></tr>
                  ) : status.recentAudit.map((log: any) => (
                    <tr key={log.id}>
                      <td className="tabular" style={{ whiteSpace: 'nowrap', fontSize: 12 }}>{formatShanghaiDateTime(log.created_at)}</td>
                      <td>{log.actor_name || '系统'}</td>
                      <td><span className="ud-tag gray">{log.action}</span></td>
                      <td style={{ fontSize: 12 }}>{log.summary}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
