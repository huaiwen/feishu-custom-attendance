import React, { useSyncExternalStore, useState, useEffect } from 'react';
import { CalendarDays, Search, X } from 'lucide-react';

const mobile = window.matchMedia('(max-width: 820px)');
function subscribe(listener: () => void) {
  mobile.addEventListener('change', listener);
  return () => mobile.removeEventListener('change', listener);
}
export function useMobile() {
  return useSyncExternalStore(subscribe, () => mobile.matches);
}

export function MobileSearch({ value, setValue, label, hint }: {
  value: string; setValue: (v: string) => void; label: string; hint: string;
}) {
  return <div className="m-search">
    <Search size={17} aria-hidden="true" />
    <input type="text" inputMode="search" aria-label={label} placeholder={hint} value={value}
      onChange={e => setValue(e.target.value)} />
    {value && <button type="button" aria-label="清空搜索" onClick={() => setValue('')}><X size={16}/></button>}
  </div>;
}

const SUPPORTS_MONTH_INPUT = (() => {
  try {
    const el = document.createElement('input');
    el.setAttribute('type', 'month');
    return el.type === 'month';
  } catch {
    return false;
  }
})();

// The native iOS date editor can be wider than a grid cell. Keep the picker
// interactive but draw a predictable, localized value in its allotted width.
export function MobileDate({ value, onChange, label, type = 'date', min, max, disabled }: {
  value: string; onChange: (value: string) => void; label: string;
  type?: 'month' | 'date'; min?: string; max?: string; disabled?: boolean;
}) {
  if (type === 'month' && !SUPPORTS_MONTH_INPUT) {
    const m = /^(\d{4})-(\d{2})$/.exec(value || '');
    const nowYear = new Date().getFullYear();
    const curYear = m ? Number(m[1]) : nowYear;
    const curMonth = m ? Number(m[2]) : new Date().getMonth() + 1;
    const minYear = min && /^\d{4}/.test(min) ? Math.min(Number(min.slice(0, 4)), curYear) : nowYear - 2;
    const maxYear = max && /^\d{4}/.test(max) ? Math.max(Number(max.slice(0, 4)), curYear) : nowYear + 3;
    const years: number[] = [];
    for (let y = minYear; y <= maxYear; y++) years.push(y);
    return (
      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }} aria-label={label}>
        <select
          className="ud-select"
          disabled={disabled}
          aria-label={`${label}年份`}
          value={curYear}
          onChange={e => onChange(`${e.target.value}-${String(curMonth).padStart(2, '0')}`)}
        >
          {years.map(y => <option key={y} value={y}>{y} 年</option>)}
        </select>
        <select
          className="ud-select"
          disabled={disabled}
          aria-label={`${label}月份`}
          value={curMonth}
          onChange={e => onChange(`${curYear}-${String(Number(e.target.value)).padStart(2, '0')}`)}
        >
          {Array.from({ length: 12 }, (_, i) => i + 1).map(mo => (
            <option key={mo} value={mo}>{mo} 月</option>
          ))}
        </select>
      </div>
    );
  }
  const date = (value || '').split('-');
  const validMonth = type === 'month' && date.length >= 2 && /^\d{4}$/.test(date[0]) && /^\d{1,2}$/.test(date[1]);
  const text = value ? (type === 'month' ? (validMonth ? `${date[0]} 年 ${Number(date[1])} 月` : value) : date.join('/')) : label;
  return <label className="m-native-field">
    <CalendarDays aria-hidden="true" size={16} />
    <span aria-hidden="true">{text}</span>
    <input type={type} value={value} aria-label={label} min={min} max={max} required disabled={disabled}
      onChange={e => { if (e.target.value) onChange(e.target.value); }} />
  </label>;
}

export function useVisibleRows(scope: string, count = 10) {
  const [limit, setLimit] = useState(count);
  useEffect(() => { setLimit(count); }, [scope, count]);
  return { limit, more: (total: number) => total > limit
    ? <button type="button" className="m-next" onClick={() => setLimit(n => n + count)}>
        再显示 {Math.min(total - limit, count)} 条 · 还剩 {total - limit} 条
      </button> : null };
}
