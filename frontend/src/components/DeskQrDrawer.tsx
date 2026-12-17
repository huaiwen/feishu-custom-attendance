import React, { useEffect, useState } from 'react';
import {
  QrCode, MapPin, CheckCircle2, AlertCircle, Sparkles, Armchair, ShieldCheck, Gem, Clock,
} from 'lucide-react';
import { api, acquireNetworkType, acquirePosition, formatShanghaiTime } from '../api/client';
import type { BootstrapData, DeskQrInspectData } from '../types';
import { Drawer } from './Drawer';

interface Props {
  boot: BootstrapData;
  token: string | null;
  onClose: () => void;
  onPunched: () => void;
  onNavigate?: (view: string) => void;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

export function DeskQrDrawer({ boot, token, onClose, onPunched, onNavigate, onToast }: Props) {
  const [data, setData] = useState<DeskQrInspectData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [phase, setPhase] = useState('');

  const load = async (tk: string) => {
    setLoading(true);
    setError('');
    setData(null);
    try {
      const res = await api<DeskQrInspectData>(`/api/workstations/qr/${encodeURIComponent(tk)}`);
      setData(res);
    } catch (e: any) {
      setError(e.message || '无法识别该工位二维码');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (token) void load(token);
  }, [token]);

  const executePunch = async (demoPunch = false) => {
    if (!token || !data?.canPunch || submitting) return;
    if (boot.session.previewing) {
      onToast('角色预览仅供查看，无法提交打卡', 'error');
      return;
    }
    setSubmitting(true);
    setPhase(demoPunch ? '正在模拟工位定位…' : (boot.mode === 'demo' ? '正在获取浏览器定位…' : '正在通过飞书获取精准定位…'));
    try {
      let body: any = {};
      if (demoPunch) {
        body = { demoPunch: true };
      } else {
        const [fix, networkType] = await Promise.all([
          acquirePosition(boot.mode),
          acquireNetworkType(),
        ]);
        setPhase(`正在校验${data.desk.siteLabel}电子围栏…`);
        body = {
          location: {
            latitude: fix.latitude,
            longitude: fix.longitude,
            accuracy: fix.accuracy,
            coordinateSystem: fix.coordinateSystem,
            locatedAt: new Date(fix.timestamp).toISOString(),
          },
          networkType,
        };
      }
      const res = await api<{ action: string; mode: string; record: any }>(
        `/api/workstations/qr/${encodeURIComponent(token)}/punch`,
        body,
        'POST',
      );
      const isOut = res.action === 'punch_out';
      const dist = res.record?.distance != null ? ` · 距中心 ${res.record.distance}m` : '';
      const modeHint = res.mode === 'adhoc' ? '（自由在岗）' : '';
      onToast(
        `${isOut ? '工位签退' : '工位签到'}成功${modeHint}：${data.desk.displayCode}${dist}`,
        'success',
      );
      onPunched();
      onClose();
    } catch (e: any) {
      onToast(e.message || '扫码打卡失败，请重试', 'error');
    } finally {
      setSubmitting(false);
      setPhase('');
    }
  };

  const actionLabel = !data ? ''
    : data.action === 'punch_out' ? (data.willBeEarly ? '定位并提前签退' : '定位并完成签退')
      : data.action === 'ad_hoc_in' ? '定位并开启自由签到'
        : data.willBeLate ? '定位并补签（记晚到）' : '定位并完成签到';

  return (
    <Drawer
      open={Boolean(token)}
      title="工位扫码打卡"
      subtitle={data ? `${data.desk.locationName} · ${data.desk.displayCode}` : '正在核验工位实时状态'}
      onClose={() => !submitting && onClose()}
      footer={
        <>
          <button type="button" className="ud-btn" disabled={submitting} onClick={onClose}>关闭</button>
          {data?.canPunch && boot.mode === 'demo' && !boot.session.previewing && (
            <button type="button" className="ud-btn" disabled={submitting} onClick={() => executePunch(true)}>
              <Sparkles size={14} />演示一键{data.action === 'punch_out' ? '签退' : '签到'}
            </button>
          )}
          {data?.canPunch && !boot.session.previewing && (
            <button
              type="button"
              className="ud-btn primary"
              disabled={submitting}
              onClick={() => executePunch(false)}
            >
              <MapPin size={14} />{submitting ? (phase || '处理中…') : actionLabel}
            </button>
          )}
        </>
      }
    >
      {loading ? (
        <div style={{ padding: 36, textAlign: 'center', color: 'var(--ink-secondary)' }}>
          正在读取工位二维码与占用状态…
        </div>
      ) : error ? (
        <div className="ud-banner danger">
          <AlertCircle size={18} style={{ flexShrink: 0 }} />
          <div>
            <strong>无法识别此二维码</strong>
            <div style={{ marginTop: 4 }}>{error}</div>
          </div>
        </div>
      ) : data ? (
        <div style={{ display: 'grid', gap: 14 }}>
          {/* Desk Summary Card */}
          <div style={{
            padding: 16,
            borderRadius: 12,
            border: '1px solid var(--border-card)',
            background: 'var(--bg-sidebar)',
            display: 'grid',
            gap: 10,
          }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <div style={{
                  width: 36, height: 36, borderRadius: 10,
                  background: 'var(--lark-blue-soft)', color: 'var(--lark-blue)',
                  display: 'grid', placeItems: 'center',
                }}>
                  <Armchair size={20} />
                </div>
                <div>
                  <div style={{ fontSize: 18, fontWeight: 700, lineHeight: 1.2 }}>{data.desk.displayCode}</div>
                  <div style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                    {data.desk.locationName}{data.desk.buildingRoom ? ` · ${data.desk.buildingRoom}` : ''}
                  </div>
                </div>
              </div>
              <span className={`ud-tag ${data.desk.seatType === 'flexible' ? 'blue' : data.desk.seatType === 'shared' ? 'purple' : 'gray'}`}>
                {data.desk.seatTypeLabel}
              </span>
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, fontSize: 12, color: 'var(--ink-secondary)' }}>
              {data.desk.zone && <span>区域：{data.desk.zone}</span>}
              <span>围栏半径：{data.desk.locationRadius}m{data.desk.indoorTolerant ? '（室内宽容）' : ''}</span>
            </div>

            {/* Work-hour & subsidy rule */}
            <div style={{
              display: 'flex', alignItems: 'center', gap: 8,
              padding: '8px 10px', borderRadius: 8,
              background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)',
              fontSize: 12, color: 'var(--ink-primary)',
            }}>
              <Gem size={14} color="var(--lark-blue)" style={{ flexShrink: 0 }} />
              <span>
                按本{data.desk.siteLabel}标准计时核算：超过 2 小时起按比例计入，满 <strong>{data.desk.fullHours} 小时</strong> 计满额（同日多地点合并封顶 100%，按本{data.desk.siteLabel}标准发补助）
              </span>
            </div>
          </div>

          {/* Status / Action Banner */}
          {data.action === 'exempt' ? (
            <div className="ud-banner success">
              <ShieldCheck size={18} style={{ flexShrink: 0 }} />
              <div>{data.message}</div>
            </div>
          ) : !data.canPunch ? (
            <div className="ud-banner warn">
              <AlertCircle size={18} style={{ flexShrink: 0 }} />
              <div>
                <strong>暂不可在此工位打卡</strong>
                <div style={{ marginTop: 4 }}>{data.message}</div>
                {data.action === 'occupied' && onNavigate && (
                  <button
                    type="button"
                    className="ud-btn sm"
                    style={{ marginTop: 10 }}
                    onClick={() => { onClose(); onNavigate('workstations'); }}
                  >
                    查看工位图寻找空座
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className={`ud-banner ${data.action === 'punch_out' ? 'success' : ''}`}>
              {data.action === 'punch_out'
                ? <CheckCircle2 size={18} style={{ flexShrink: 0 }} />
                : <QrCode size={18} style={{ flexShrink: 0 }} />}
              <div>
                <strong>
                  {data.action === 'punch_out'
                    ? '扫码即可完成签退并释放工位'
                    : data.action === 'ad_hoc_in'
                      ? '无排班自由在岗打卡（自动认领空工位）'
                      : `认领工位并完成排班签到（${data.scheduledStart}–${data.scheduledEnd}）`}
                </strong>
                <div style={{ marginTop: 4 }}>{data.message}</div>
                {data.action === 'punch_out' && data.checkedInAt && (
                  <div style={{ marginTop: 6, fontSize: 12, color: 'var(--ink-secondary)', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <Clock size={12} />已于 {formatShanghaiTime(data.checkedInAt)} 签到
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Anti-cheating notice */}
          <div style={{ fontSize: 12, color: 'var(--ink-tertiary)', lineHeight: 1.6 }}>
            安全校验说明：为防止桌贴被拍照远程代打，扫码仅用于自动锁定工位与时段，提交时仍需通过本{data.desk.siteLabel} GPS 电子围栏与网络环境核验，在岗期间同样参与正常在位抽查。
          </div>
        </div>
      ) : null}
    </Drawer>
  );
}
