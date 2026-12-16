import React, { useEffect } from 'react';
import { X } from 'lucide-react';

interface DrawerProps {
  open: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  footer?: React.ReactNode;
  children: React.ReactNode;
}

let openDrawerCount = 0;

export function Drawer({ open, title, subtitle, onClose, footer, children }: DrawerProps) {
  const backdrop = React.useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    openDrawerCount++;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const stack = document.querySelectorAll('.ud-drawer-backdrop');
      if (stack[stack.length-1] !== backdrop.current) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      openDrawerCount = Math.max(0, openDrawerCount - 1);
      if (openDrawerCount === 0) document.body.style.overflow = prevOverflow;
    };
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div ref={backdrop} className="ud-drawer-backdrop" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="ud-drawer" role="dialog" aria-modal="true" aria-label={title}>
        <div className="ud-drawer-head">
          <div>
            <h2>{title}</h2>
            {subtitle && <p style={{ fontSize: 12, color: 'var(--ink-secondary)', marginTop: 2 }}>{subtitle}</p>}
          </div>
          <button type="button" className="ud-btn ghost sm" onClick={onClose} aria-label="关闭">
            <X size={18} />
          </button>
        </div>
        <div className="ud-drawer-body">{children}</div>
        {footer && <div className="ud-drawer-foot">{footer}</div>}
      </div>
    </div>
  );
}
