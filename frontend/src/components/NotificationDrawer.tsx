import React, { useCallback, useEffect, useState } from 'react';
import { Bell, Check, CheckCheck, RefreshCw, ArrowRight } from 'lucide-react';
import { api, formatShanghaiDateTime } from '../api/client';
import type { WorkbenchNotification } from '../types';
import { Drawer } from './Drawer';

interface NotificationDrawerProps {
  open: boolean;
  previewing?: boolean;
  onClose: () => void;
  onNavigate: (view: string) => void;
  onRead: () => void;
  onUnreadChange: (count: number) => void;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

const CATEGORY_LABELS: Record<string, string> = {
  permission: '权限变更',
  group_change: '考勤组变更',
  member_change: '分组/规则',
  correction: '补签与修正',
  course_change: '课表审批',
  schedule_change: '排班变更',
  workstation_change: '工位变更',
  withdrawal: '奖励发放',
  spot_check: '在位抽查',
};

export function NotificationDrawer({
  open,
  previewing = false,
  onClose,
  onNavigate,
  onRead,
  onUnreadChange,
  onToast,
}: NotificationDrawerProps) {
  const [items, setItems] = useState<WorkbenchNotification[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [filter, setFilter] = useState<'all' | 'unread'>('all');
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [marking, setMarking] = useState(false);
  const request = React.useRef(0);

  const load = useCallback(async () => {
    const id = ++request.current;
    setLoading(true);
    setLoadError('');
    setItems([]);
    try {
      const res = await api<{ notifications: WorkbenchNotification[]; unreadCount: number }>(
        `/api/notifications?limit=50&unreadOnly=${filter === 'unread' ? '1' : '0'}`,
      );
      if (request.current !== id) return;
      setItems(res.notifications || []);
      setUnreadCount(res.unreadCount || 0);
      onUnreadChange(res.unreadCount || 0);
    } catch (e: any) {
      if (request.current === id) setLoadError(e.message || '加载工作台提醒失败');
    } finally {
      if (request.current === id) setLoading(false);
    }
  }, [filter, onUnreadChange]);

  useEffect(() => {
    if (open) void load();
    return () => { request.current++; };
  }, [open, load]);

  const markRead = async (id?: string) => {
    if (previewing || marking || (!id && !unreadCount)) return;
    setMarking(true);
    try {
      const res = await api<{ unreadCount: number }>('/api/notifications/read', id ? { id } : { all: true });
      setUnreadCount(res.unreadCount);
      onUnreadChange(res.unreadCount);
      onRead();
      setItems(prev => {
        const now = new Date().toISOString();
        const next = prev.map(item => (!id || item.id === id ? { ...item, read: true, readAt: item.readAt || now } : item));
        return filter === 'unread' ? next.filter(i => !i.read) : next;
      });
      if (!id) onToast('已全部标为已读', 'success');
    } catch (e: any) {
      onToast(e.message || '标记已读失败，请重试', 'error');
    } finally {
      setMarking(false);
    }
  };

  const handleAction = async (item: WorkbenchNotification) => {
    if (!item.read && !previewing) {
      void markRead(item.id);
    }
    if (item.targetView) {
      onClose();
      onNavigate(item.targetView);
    }
  };

  return (
    <Drawer
      open={open}
      title="工作台消息提醒"
      subtitle={loadError ? '暂时无法读取最新消息' : loading ? '正在读取…' : unreadCount > 0 ? `有 ${unreadCount} 条未读提醒` : '权限、分组、排班、课表与审批动态'}
      onClose={onClose}
      footer={
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%' }}>
          <button type="button" className="ud-btn sm" onClick={load} disabled={loading || marking}>
            <RefreshCw size={13} />刷新
          </button>
          <button
            type="button"
            className="ud-btn sm"
            onClick={() => markRead()}
            disabled={previewing || loading || marking || !!loadError || unreadCount === 0}
          >
            <CheckCheck size={14} />全部标为已读
          </button>
        </div>
      }
    >
      <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
        <button
          type="button"
          className={`ud-btn sm ${filter === 'all' ? 'primary' : ''}`}
          disabled={marking}
          onClick={() => setFilter('all')}
        >
          全部提醒
        </button>
        <button
          type="button"
          className={`ud-btn sm ${filter === 'unread' ? 'primary' : ''}`}
          disabled={marking}
          onClick={() => setFilter('unread')}
        >
          未读{unreadCount > 0 ? ` (${unreadCount})` : ''}
        </button>
      </div>

      {loading && items.length === 0 ? (
        <div style={{ textAlign: 'center', padding: 36, color: 'var(--ink-secondary)', fontSize: 13 }}>
          正在读取消息提醒…
        </div>
      ) : loadError ? (
        <div role="alert" style={{ padding: 24, display: 'grid', gap: 12, justifyItems: 'center' }}>
          <span>{loadError}</span>
          <button type="button" className="ud-btn" onClick={load}>重新加载</button>
        </div>
      ) : items.length === 0 ? (
        <div style={{ textAlign: 'center', padding: 40, color: 'var(--ink-secondary)', display: 'grid', gap: 8, justifyItems: 'center' }}>
          <Bell size={28} color="var(--ink-tertiary)" />
          <div style={{ fontSize: 14, fontWeight: 500, color: 'var(--ink-primary)' }}>
            {filter === 'unread' ? '暂无未读提醒' : '还没有收到消息提醒'}
          </div>
          <div style={{ fontSize: 12 }}>
            {filter === 'unread' ? '切到全部提醒可以查看历史消息。' : '管理员修正打卡或处理补签申请后，可在这里查看结果。'}
          </div>
        </div>
      ) : (
        <div style={{ display: 'grid', gap: 12 }}>
          {items.map(item => (
            <div key={item.id} className={`notif-card tone-${item.tone} ${item.read ? 'is-read' : 'is-unread'}`}>
              <div className="notif-card-head">
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  {!item.read && <span className="notif-dot" aria-label="未读" />}
                  <strong className="notif-card-title">{item.title}</strong>
                </div>
                <span className="notif-card-cat">{CATEGORY_LABELS[item.category] || '提醒'}</span>
              </div>
              <div className="notif-card-body">
                <div className="notif-card-text">{item.body}</div>
                <div className="notif-card-foot">
                  <span className="notif-card-time tabular">{formatShanghaiDateTime(item.createdAt)}</span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    {!item.read && !previewing && (
                      <button type="button" className="ud-btn ghost sm" style={{ fontSize: 12, padding: '0 6px' }} disabled={marking} onClick={() => markRead(item.id)}>
                        <Check size={12} />标为已读
                      </button>
                    )}
                    {item.targetView && (
                      <button type="button" className="ud-btn sm" disabled={marking} onClick={() => handleAction(item)}>
                        {item.actionLabel || '立即查看'} <ArrowRight size={12} />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </Drawer>
  );
}
