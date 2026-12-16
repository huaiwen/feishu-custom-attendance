import React from 'react';
import { createRoot } from 'react-dom/client';
import './styles/feishu-ud.css';
import './styles/mobile.css';
import './styles/timetable.css';
import './styles/seat-map.css';
import './styles/campus.css';
import './styles/reward-hours.css';
import { App } from './App';

class AppErrorBoundary extends React.Component<{ children: React.ReactNode }, { hasError: boolean; message: string }> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: '' };
  }
  static getDerivedStateFromError(error: Error) {
    return { hasError: true, message: error?.message || '页面渲染出现意外错误' };
  }
  componentDidCatch(error: Error) {
    console.error('[AppErrorBoundary]', error);
  }
  render() {
    if (this.state.hasError) {
      return (
        <div style={{ minHeight: '100dvh', display: 'grid', placeItems: 'center', padding: 24, background: '#f5f6f7' }}>
          <div style={{ maxWidth: 400, width: '100%', background: '#fff', borderRadius: 12, padding: 24, border: '1px solid #dee0e3', textAlign: 'center' }}>
            <h2 style={{ fontSize: 17, fontWeight: 600, marginBottom: 8, color: '#1f2329' }}>页面加载遇到一点问题</h2>
            <p style={{ fontSize: 13, color: '#646a73', marginBottom: 16, lineHeight: 1.6 }}>{this.state.message}</p>
            <button
              type="button"
              className="ud-btn primary"
              onClick={() => window.location.reload()}
            >
              重新加载页面
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </React.StrictMode>,
);
