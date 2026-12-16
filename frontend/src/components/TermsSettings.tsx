import { MobileDate, useMobile } from './MobileUI';
import { useState } from 'react';
import { api } from '../api/client';
import { labelsFor, type DisplayTerms } from '../terms';
import type { BootstrapData } from '../types';

interface Props {
  boot: BootstrapData;
  onChange: (terms: DisplayTerms) => void;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

export function TermsSettings({ boot, onChange, onToast }: Props) {
  const mobile = useMobile();
  const first = boot.today.slice(0, 7);
  const [month, setMonth] = useState(first);
  const [name, setName] = useState(labelsFor(boot).reward);
  const [site, setSite] = useState(boot.terms.site);
  const [busy, setBusy] = useState(false);
  const selected = labelsFor(boot, month);
  const entries = Object.entries(boot.terms.rewards).sort(([a], [b]) => a.localeCompare(b));
  const choose = (m: string) => { setMonth(m); setName(labelsFor(boot, m).reward); };
  const save = async (changes: { site?: string; month?: string; reward?: string | null }) => {
    if (busy) return;
    setBusy(true);
    try {
      const { terms } = await api<{ terms: DisplayTerms }>('/api/settings/terms', { ...changes, version: boot.terms.version }, 'PUT');
      onChange(terms);
      if (changes.site !== undefined) setSite(terms.site);
      if (changes.month) setName(labelsFor({ ...boot, terms }, changes.month).reward);
      onToast('显示名称已保存', 'success');
    } catch (e: any) {
      onToast(e.message, 'error');
      if (e?.status === 409) {
        api<BootstrapData>('/api/me').then(fresh => {
          if (fresh?.terms) onChange(fresh.terms);
        }).catch(() => {});
      }
    }
    finally { setBusy(false); }
  };
  return (
    <section className="ud-card terms-settings">
      <div className="ud-card-head"><h3>显示名称</h3><span className="ud-tag blue">全组织</span></div>
      <div className="ud-card-body">
        <p>只改显示文字，不改变奖励数值、发放规则和打卡记录。名称可用 1 至 8 个汉字、字母或数字。</p>
        <form onSubmit={e => { e.preventDefault(); void save({ month, reward: name.trim() }); }}>
          {mobile ? <div className="m-month"><span>生效月份</span>
            <MobileDate label="生效月份" type="month" value={month} min={first} disabled={busy} onChange={choose} />
          </div> : <label>生效月份<input aria-label="生效月份" className="ud-input" type="month" disabled={busy} value={month} required min={first} onChange={e => choose(e.target.value)} /></label>}
          <label>奖励名称<input aria-label="奖励名称" className="ud-input" value={name} placeholder="零食、鸡蛋、补助" required maxLength={8} onChange={e => setName(e.target.value)} /></label>
          <button className="ud-btn primary" disabled={busy || !name.trim() || !month || month < first || selected.reward === name.trim()}>保存奖励名称</button>
        </form>
        <p>从所选月份起沿用，直到下一次改名。已结束的月份不可修改。不同名称跨月合计时统一显示“奖励”。</p>
        {entries.map(([m, value]) => (
          <div className="terms-period" key={m}>
            <span>{m} 起　<strong>{value}</strong></span>
            {m >= first && <button type="button" className="ud-btn sm" disabled={busy} onClick={() => {
              if (confirm(`移除 ${m} 的“${value}”设置并沿用上一名称？`)) { choose(m); void save({ month: m, reward: null }); }
            }}>取消此次改名</button>}
          </div>
        ))}
        <form onSubmit={e => { e.preventDefault(); void save({ site: site.trim() }); }}>
          <label>地点统称<input aria-label="地点统称" className="ud-input" maxLength={8} required placeholder="基地、地点、园区" value={site} onChange={e => setSite(e.target.value)} /></label>
          <button className="ud-btn primary" disabled={busy || !site.trim() || site.trim() === boot.terms.site}>保存地点统称</button>
        </form>
        <p>立即更新导航、报表和后续提醒。每个具体地点的名称仍在“{boot.terms.site}与工位”中编辑。</p>
      </div>
    </section>
  );
}
