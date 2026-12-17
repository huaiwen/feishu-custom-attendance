import { useState } from 'react';
import { api } from '../api/client';
import type { DisplayTerms } from '../terms';
import type { BootstrapData } from '../types';

interface Props {
  boot: BootstrapData;
  onChange: (terms: DisplayTerms) => void;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

export function TermsSettings({ boot, onChange, onToast }: Props) {
  const [site, setSite] = useState(boot.terms.site);
  const [busy, setBusy] = useState(false);
  const save = async (changes: {site:string}) => {
    if (busy) return;
    setBusy(true);
    try {
      const { terms } = await api<{ terms: DisplayTerms }>('/api/settings/terms', { ...changes, version: boot.terms.version }, 'PUT');
      onChange(terms);
      if (changes.site !== undefined) setSite(terms.site);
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
        <p>名称可用 1 至 8 个汉字、字母或数字。</p>
        <form onSubmit={e => { e.preventDefault(); void save({ site: site.trim() }); }}>
          <label>地点统称<input aria-label="地点统称" className="ud-input" maxLength={8} required placeholder="基地、地点、园区" value={site} onChange={e => setSite(e.target.value)} /></label>
          <button className="ud-btn primary" disabled={busy || !site.trim() || site.trim() === boot.terms.site}>保存地点统称</button>
        </form>
        <p>立即更新导航、报表和后续提醒。每个具体地点的名称仍在“{boot.terms.site}与工位”中编辑。</p>
      </div>
    </section>
  );
}
