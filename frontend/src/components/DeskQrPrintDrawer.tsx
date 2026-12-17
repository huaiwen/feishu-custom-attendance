import React, { useEffect, useMemo, useState } from 'react';
import QRCode from 'qrcode';
import { Printer, RefreshCw, QrCode, ExternalLink } from 'lucide-react';
import { api } from '../api/client';
import type { BootstrapData, DeskQrSheetItem } from '../types';
import { Drawer } from './Drawer';

interface Props {
  boot: BootstrapData;
  open: boolean;
  locationId: string;
  locationName: string;
  onClose: () => void;
  onSimulateScan?: (token: string) => void;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

function escapeHtml(raw: string): string {
  return String(raw || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function DeskQrPrintDrawer({ boot, open, locationId, locationName, onClose, onSimulateScan, onToast }: Props) {
  const [items, setItems] = useState<DeskQrSheetItem[]>([]);
  const [svgs, setSvgs] = useState<Record<string, string>>({});
  const [siteLabel, setSiteLabel] = useState('基地');
  const [filterType, setFilterType] = useState<'all' | 'shared_flex' | 'dedicated'>('all');
  const [loading, setLoading] = useState(false);
  const [rotatingId, setRotatingId] = useState('');

  const renderSvgs = async (list: DeskQrSheetItem[]) => {
    const entries = await Promise.all(
      list.map(async item => {
        try {
          const svg = await QRCode.toString(item.qrUrl, {
            type: 'svg',
            margin: 1,
            errorCorrectionLevel: 'M',
            color: { dark: '#1f2329', light: '#ffffff' },
          });
          return [item.id, svg] as const;
        } catch {
          return [item.id, ''] as const;
        }
      }),
    );
    setSvgs(Object.fromEntries(entries));
  };

  const load = async () => {
    setLoading(true);
    try {
      const q = new URLSearchParams();
      if (locationId) q.set('locationId', locationId);
      const res = await api<{ items: DeskQrSheetItem[]; terms?: { reward?: string; site?: string } }>(
        `/api/workstations/qr-sheet?${q}`,
      );
      setItems(res.items || []);
      if (res.terms?.site) setSiteLabel(res.terms.site);
      await renderSvgs(res.items || []);
    } catch (e: any) {
      onToast(e.message || '加载工位二维码失败', 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) void load();
  }, [open, locationId]);

  const visibleItems = useMemo(() => {
    if (filterType === 'shared_flex') return items.filter(i => i.seatType === 'shared' || i.seatType === 'flexible');
    if (filterType === 'dedicated') return items.filter(i => i.seatType === 'dedicated');
    return items;
  }, [items, filterType]);

  const handleRotate = async (item: DeskQrSheetItem) => {
    if (rotatingId || boot.session.previewing) return;
    if (!confirm(`确定重置工位「${item.displayCode}」的二维码？旧桌牌将立即失效，需重新打印粘贴。`)) return;
    setRotatingId(item.id);
    try {
      const res = await api<{ qrToken: string; qrUrl: string }>(
        `/api/workstations/${encodeURIComponent(item.id)}/qr/rotate`,
        {},
        'POST',
      );
      const next = items.map(it => it.id === item.id ? { ...it, qrToken: res.qrToken, qrUrl: res.qrUrl } : it);
      setItems(next);
      const svg = await QRCode.toString(res.qrUrl, {
        type: 'svg',
        margin: 1,
        errorCorrectionLevel: 'M',
        color: { dark: '#1f2329', light: '#ffffff' },
      });
      setSvgs(prev => ({ ...prev, [item.id]: svg }));
      onToast(`已重置 ${item.displayCode} 的二维码，旧码已作废`, 'success');
    } catch (e: any) {
      onToast(e.message || '重置失败', 'error');
    } finally {
      setRotatingId('');
    }
  };

  const handlePrintA4 = () => {
    if (visibleItems.length === 0) return;
    const win = window.open('', '_blank', 'width=960,height=760');
    if (!win) {
      onToast('浏览器拦截了打印窗口，请允许弹窗后重试', 'error');
      return;
    }
    const cardsHtml = visibleItems.map(item => `
      <div class="qr-card">
        <div class="qr-head">
          <div class="qr-code-title">${escapeHtml(item.displayCode)}</div>
          <span class="qr-badge">${escapeHtml(item.seatTypeLabel)}</span>
        </div>
        <div class="qr-sub">${escapeHtml(item.locationShortName)}${item.buildingRoom ? ` · ${escapeHtml(item.buildingRoom)}` : ''}${item.zone ? ` · ${escapeHtml(item.zone)}` : ''}</div>
        <div class="qr-box">${svgs[item.id] || ''}</div>
        <div class="qr-tip">飞书「扫一扫」认领空座 / 签到签退</div>
        <div class="qr-meta">需在现场电子围栏内 · 按本${escapeHtml(siteLabel)}标准（满 ${item.fullHours}h）计时与核算补助</div>
      </div>
    `).join('');

    win.document.write(`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<title>${escapeHtml(locationName)} - 工位打卡二维码桌牌</title>
<style>
  @page { size: A4 portrait; margin: 10mm; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif; color: #1f2329; background: #fff; }
  .toolbar { padding: 12px 16px; border-bottom: 1px solid #dee0e3; display: flex; justify-content: space-between; align-items: center; background: #f7f8fa; }
  .toolbar button { padding: 8px 16px; border: 0; border-radius: 6px; background: #3370ff; color: #fff; font-size: 14px; font-weight: 600; cursor: pointer; }
  .grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 8mm; padding: 8mm; }
  .qr-card { border: 1.2px dashed #b9c0cb; border-radius: 10px; padding: 12px 14px; display: flex; flex-direction: column; align-items: center; text-align: center; break-inside: avoid; page-break-inside: avoid; }
  .qr-head { width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .qr-code-title { font-size: 20px; font-weight: 800; letter-spacing: 0.4px; }
  .qr-badge { font-size: 11px; padding: 2px 7px; border-radius: 4px; background: #e8f1ff; color: #245bdb; font-weight: 600; }
  .qr-sub { width: 100%; text-align: left; font-size: 11px; color: #646a73; margin: 2px 0 8px; }
  .qr-box { width: 42mm; height: 42mm; display: grid; place-items: center; }
  .qr-box svg { width: 100%; height: 100%; }
  .qr-tip { margin-top: 8px; font-size: 13px; font-weight: 600; color: #1f2329; }
  .qr-meta { margin-top: 2px; font-size: 11px; color: #646a73; }
  @media print {
    .toolbar { display: none; }
    .grid { padding: 0; gap: 6mm; }
  }
</style>
</head>
<body>
  <div class="toolbar">
    <div><strong>${escapeHtml(locationName)}</strong> · 共 ${visibleItems.length} 张工位桌牌（A4 每页 6–8 张，沿虚线裁剪）</div>
    <button onclick="window.print()">打印 / 存为 PDF</button>
  </div>
  <div class="grid">${cardsHtml}</div>
</body>
</html>`);
    win.document.close();
  };

  return (
    <Drawer
      open={open}
      title={`工位二维码与桌牌打印 · ${locationName}`}
      subtitle={`所有工位均已生成独立防伪二维码，空闲时支持无固定工位或无排班同学扫码认领打卡`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="ud-btn" onClick={onClose}>关闭</button>
          <button type="button" className="ud-btn primary" disabled={loading || visibleItems.length === 0} onClick={handlePrintA4}>
            <Printer size={14} />打印 / 导出 A4 桌牌（{visibleItems.length} 张）
          </button>
        </>
      }
    >
      <div className="ud-banner" style={{ marginBottom: 12 }}>
        <QrCode size={18} style={{ flexShrink: 0 }} />
        <div>
          <strong>使用与防作弊说明</strong>：每张桌牌对应唯一工位 Token。同学用飞书「扫一扫」扫码即可自动认领空闲工位并签到/签退（无排班日同样有效，按本{siteLabel}满额时长与补助标准统一核算）；提交时仍强制核验现场 GPS 电子围栏。如贴纸外泄可点击下方「重置」立即作废旧码。
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 12, flexWrap: 'wrap' }}>
        <button type="button" className={`ud-btn sm ${filterType === 'all' ? 'primary' : ''}`} onClick={() => setFilterType('all')}>
          全部工位（{items.length}）
        </button>
        <button type="button" className={`ud-btn sm ${filterType === 'shared_flex' ? 'primary' : ''}`} onClick={() => setFilterType('shared_flex')}>
          共享与临时（{items.filter(i => i.seatType !== 'dedicated').length}）
        </button>
        <button type="button" className={`ud-btn sm ${filterType === 'dedicated' ? 'primary' : ''}`} onClick={() => setFilterType('dedicated')}>
          固定工位（{items.filter(i => i.seatType === 'dedicated').length}）
        </button>
      </div>

      {loading ? (
        <div style={{ padding: 40, textAlign: 'center', color: 'var(--ink-secondary)' }}>正在生成工位二维码…</div>
      ) : visibleItems.length === 0 ? (
        <div style={{ padding: 40, textAlign: 'center', color: 'var(--ink-secondary)' }}>当前筛选下暂无工位</div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))', gap: 10 }}>
          {visibleItems.map(item => (
            <div
              key={item.id}
              style={{
                border: '1px solid var(--border-card)',
                borderRadius: 10,
                padding: 12,
                background: 'var(--bg-surface)',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 6,
              }}
            >
              <div style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
                <strong style={{ fontSize: 14 }}>{item.displayCode}</strong>
                <span className={`ud-tag ${item.seatType === 'flexible' ? 'blue' : item.seatType === 'shared' ? 'purple' : 'gray'}`} style={{ fontSize: 11 }}>
                  {item.seatTypeLabel}
                </span>
              </div>
              <div style={{ width: '100%', fontSize: 11, color: 'var(--ink-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {item.assignees.length > 0 ? `归属：${item.assignees.join('、')}` : '当前未分配固定人员'}
              </div>
              <div
                style={{ width: 132, height: 132, padding: 4, borderRadius: 8, border: '1px solid var(--border-subtle)', background: '#fff' }}
                dangerouslySetInnerHTML={{ __html: svgs[item.id] || '' }}
              />
              <div style={{ width: '100%', display: 'flex', gap: 6, justifyContent: 'center', marginTop: 2 }}>
                {onSimulateScan && (
                  <button
                    type="button"
                    className="ud-btn sm"
                    style={{ flex: 1 }}
                    onClick={() => { onClose(); onSimulateScan(item.qrToken); }}
                  >
                    <ExternalLink size={12} />扫码测试
                  </button>
                )}
                {!boot.session.previewing && (
                  <button
                    type="button"
                    className="ud-btn ghost sm"
                    disabled={rotatingId === item.id}
                    onClick={() => handleRotate(item)}
                    title="重置此工位二维码并作废旧贴纸"
                  >
                    <RefreshCw size={12} />重置
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </Drawer>
  );
}
