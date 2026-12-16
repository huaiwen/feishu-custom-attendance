import { labelsFor } from '../terms';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, Sparkles, X } from 'lucide-react';
import type { BootstrapData } from '../types';

export type TourRoleTier = 'user' | 'group_admin' | 'location_admin' | 'org_admin';

interface TourStep {
  title: string;
  body: string;
  view?: string;
  desktopSelector?: string;
  mobileSelector?: string;
}

interface Props {
  boot: BootstrapData;
  activeView: string;
  open: boolean;
  onClose: () => void;
  onNavigate: (view: string) => void;
}

export function resolveTourRoleTier(boot: BootstrapData): TourRoleTier {
  if (boot.session.role === 'org_admin') return 'org_admin';
  const hasLocs = (boot.session.managedLocationIds?.length || 0) > 0;
  if (boot.session.role === 'group_admin' && hasLocs) return 'location_admin';
  if (boot.session.role === 'group_admin') return 'group_admin';
  if (hasLocs) return 'location_admin';
  return 'user';
}

export function getTourStorageKey(boot: BootstrapData): string {
  const tier = resolveTourRoleTier(boot);
  const uid = boot.session.userId || boot.session.openId || 'guest';
  return `daka_tour_done_v1:${uid}:${tier}`;
}

const ROLE_TITLES: Record<TourRoleTier, string> = {
  user: '成员快速上手',
  group_admin: '分组负责人上手指南',
  location_admin: '工位管理员指南',
  org_admin: '组织管理员配置指南',
};

function getStepsForRole(tier: TourRoleTier, labels: ReturnType<typeof labelsFor>): TourStep[] {
  if (tier === 'user') {
    return [
      {
        title: `1. 一键定位，签到领${labels.reward}`,
        body: `在允许范围内点圆形按钮签到或签退。下方可以切换时段，查看当天的地点与工位安排。`,
        view: 'checkin',
        desktopSelector: '[data-tour="punch-hero"]',
        mobileSelector: '[data-tour="punch-hero"]',
      },
      {
        title: `2. 实时看${labels.reward}进度，下月初领取`,
        body: `每日累计超过 2 小时开始按比例计发${labels.reward}。每段按签到${labels.site}的标准折算，下月 1 日起可申请领取。随机抽查通过另加 1 ${labels.reward}。`,
        view: 'checkin',
        desktopSelector: '[data-tour="spirit-ledger"]',
        mobileSelector: '[data-tour="spirit-ledger"]',
      },
      {
        title: '3. 连签满 3 天，自动送「忘签补救卡」',
        body: '点击顶部连签标签可看福利进度：每连续签到满 3 天自动获赠 1 张忘签补救卡（周末、上课、请假自动不断档）。万一忘签，补签时勾选补救卡可直接自动通过。',
        view: 'checkin',
        desktopSelector: '[data-tour="streak-badge"]',
        mobileSelector: '[data-tour="streak-badge"]',
      },
      {
        title: '4. 标好课表，上课自动免签',
        body: '点进「课表」勾选你每周上课的节次，对应时段系统会自动免签、不计未签到，共享工位也会临时腾给同门。',
        view: 'checkin',
        desktopSelector: '[data-tour="nav-courses"]',
        mobileSelector: '[data-tour="mob-courses"]',
      },
      {
        title: '5. 月度日历与低打扰提醒',
        body: `点进「报告」可按月历查看每天签到状态与${labels.reward}明细，也可在「设置」里自定义低打扰或提前提醒，平时尽量不打扰你干活。`,
        view: 'checkin',
        desktopSelector: '[data-tour="nav-reports"]',
        mobileSelector: '[data-tour="mob-reports"]',
      },
    ];
  }

  if (tier === 'group_admin') {
    return [
      {
        title: '1. 实时看板：一眼看清本组在位',
        body: '作为分组负责人，打开「看板」即可掌握本组成员今日已签到、未签到、上课中与请假概况，不用挨个翻记录。',
        view: 'dashboard',
        desktopSelector: '[data-tour="nav-dashboard"]',
        mobileSelector: '[data-tour="mob-dashboard"]',
      },
      {
        title: `2. 你的个人签到与${labels.reward}`,
        body: `日常本人签到同样在「今日签到」完成：点击大圆按钮定位签到/签退，下方卡片实时展示本月${labels.reward}与连签补救卡进度。`,
        view: 'checkin',
        desktopSelector: '[data-tour="punch-hero"]',
        mobileSelector: '[data-tour="punch-hero"]',
      },
      {
        title: '3. 成员与工位（仅管本组）',
        body: '打开「工位图」查看本组成员的座位和签到情况。在成员档案中点「按图选座」，保存后生效。',
        view: 'dashboard',
        desktopSelector: '[data-tour="nav-users"]',
        mobileSelector: '[data-tour="mob-more"]',
      },
      {
        title: '4. 签到报告：支持搜人、查月历与发放',
        body: `在「报告」顶部可直接按姓名、工号或工位搜索组员，点姓名直达个人月历；切到「上月」可核对${labels.reward}并一键标记已发放。`,
        view: 'reports',
        desktopSelector: '[data-tour="report-search"]',
        mobileSelector: '[data-tour="report-search"]',
      },
      {
        title: '5. 补签审核与「你没溜吧？」抽查',
        body: '在「补签与申诉」可审批组员补签，也能手动发起在位抽查；自动抽查会根据近 14 天信用动态调整频率，减少对高信用同学的打扰。',
        view: 'dashboard',
        desktopSelector: '[data-tour="nav-corrections"]',
        mobileSelector: '[data-tour="mob-more"]',
      },
    ];
  }

  if (tier === 'location_admin') {
    return [
      {
        title: `1. ${labels.site}管理员专属：${labels.site}与工位排布`,
        body: `除了分组负责人权限，你还可进入「${labels.site}与工位」维护受托${labels.site}的围栏、信任校园网网段、绘制房间工位排布图，并为该${labels.site}绑定成员工位。`,
        view: 'locations',
        desktopSelector: '[data-tour="nav-locations"]',
        mobileSelector: '[data-tour="mob-more"]',
      },
      {
        title: '2. 房间工位图（只读实时巡检）',
        body: '在「工位图」查看每个座位的姓名与签到情况。点工位看打卡时间，多人共享时逐人显示。',
        view: 'workstations',
        desktopSelector: '[data-tour="nav-workstations"]',
        mobileSelector: '[data-tour="mob-workstations"]',
      },
      {
        title: '3. 实时看板与个人签到',
        body: `「看板」聚焦本组今日出勤与待办；「签到」用于你本人日常定位签到领${labels.reward}。`,
        view: 'checkin',
        desktopSelector: '[data-tour="punch-hero"]',
        mobileSelector: '[data-tour="punch-hero"]',
      },
      {
        title: `4. 签到报告：搜人、查${labels.reward}与领取标记`,
        body: `在「报告」里可直接搜索成员姓名/工号，点击姓名直达月度日历，并按月核对${labels.reward}与网络异常记录。`,
        view: 'reports',
        desktopSelector: '[data-tour="report-search"]',
        mobileSelector: '[data-tour="report-search"]',
      },
    ];
  }

  // org_admin
  return [
    {
      title: `1. ${labels.site}与工位：按${labels.site}设${labels.reward}上限与排布图`,
      body: `在「${labels.site}与工位」为校园、宿舍等地点设置围栏。点击各${labels.site}的奖励金额，分别调整满额时长和每日上限。需要固定工位时，再配置工位图。`,
      view: 'locations',
      desktopSelector: '[data-tour="nav-locations"]',
      mobileSelector: '[data-tour="mob-more"]',
    },
    {
      title: '2. 成员与工位：按飞书组织架构批量导入',
      body: '在「成员与工位」可按飞书部门树勾选导入成员、分配管理分组、设置教师免签，并在「管理分组」里按组开启随机「签到彩蛋」抽查概率。',
      view: 'users',
      desktopSelector: '[data-tour="nav-users"]',
      mobileSelector: '[data-tour="mob-more"]',
    },
    {
      title: '3. 实时看板 & 房间工位图',
      body: `在「工位图」选择${labels.site}，查看每个人的座位和签到状态。可按姓名或工位号查找，点座位看各时段的打卡记录。`,
      view: 'dashboard',
      desktopSelector: '[data-tour="nav-dashboard"]',
      mobileSelector: '[data-tour="mob-dashboard"]',
    },
    {
      title: `4. 签到报告：搜人、核${labels.reward}、标发放`,
      body: `在「签到报告」顶部输入姓名/工号/课题组即可秒搜成员，点姓名看月历；切「上月」可统一核对${labels.reward}与网络异常、导出 CSV 或一键标记发放。`,
      view: 'reports',
      desktopSelector: '[data-tour="report-search"]',
      mobileSelector: '[data-tour="report-search"]',
    },
    {
      title: '5. 飞书与提醒：默认低打扰模式',
      body: '系统默认开启「低打扰 + 防白干签退提醒」，尽量不打扰专心干活的同学；你也可在左下角/更多里切换角色预览，体验不同角色视角。',
      view: 'integration',
      desktopSelector: '[data-tour="nav-integration"]',
      mobileSelector: '[data-tour="mob-more"]',
    },
  ];
}

export function OnboardingTour({ boot, activeView, open, onClose, onNavigate }: Props) {
  const tier = useMemo(() => resolveTourRoleTier(boot), [boot]);
  const steps = useMemo(() => getStepsForRole(tier, labelsFor(boot)), [tier, boot]);
  const [idx, setIdx] = useState(0);
  const [rect, setRect] = useState<{ top: number; left: number; width: number; height: number } | null>(null);
  const [viewport, setViewport] = useState(() => ({ w: window.innerWidth, h: window.innerHeight }));

  const step = steps[idx] || steps[0];

  useEffect(() => {
    if (open) setIdx(0);
  }, [open, tier]);

  // Navigate to the step's target view if needed
  useEffect(() => {
    if (!open || !step?.view) return;
    if (activeView !== step.view) {
      onNavigate(step.view);
    }
  }, [open, step, activeView, onNavigate]);

  const scrolledStepRef = React.useRef('');
  const measure = useCallback(() => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    setViewport({ w, h });
    if (!open || !step) {
      setRect(null);
      return;
    }
    const isMobile = w <= 820;
    const sel = isMobile ? (step.mobileSelector || step.desktopSelector) : (step.desktopSelector || step.mobileSelector);
    if (!sel) {
      setRect(null);
      return;
    }
    const el = document.querySelector(sel) as HTMLElement | null;
    if (!el) {
      setRect(null);
      return;
    }
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) {
      setRect(null);
      return;
    }
    // 仅在切换步骤时滚动一次目标入视口，避免全局 scroll 监听与平滑滚动死循环抖动
    const stepSig = `${idx}:${sel}`;
    const isFixed = getComputedStyle(el).position === 'fixed' || Boolean(el.closest('.lark-mobile-nav, .lark-sidebar'));
    if (!isFixed && scrolledStepRef.current !== stepSig && (r.top < 64 || r.bottom > h - 80)) {
      scrolledStepRef.current = stepSig;
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    const pad = 6;
    setRect({
      top: Math.max(4, r.top - pad),
      left: Math.max(4, r.left - pad),
      width: Math.min(w - 8, r.width + pad * 2),
      height: Math.min(h - 8, r.height + pad * 2),
    });
  }, [open, step, idx]);

  const finish = useCallback(() => {
    try {
      localStorage.setItem(getTourStorageKey(boot), new Date().toISOString());
    } catch { /* ignore */ }
    onClose();
  }, [boot, onClose]);

  useEffect(() => {
    if (!open) { scrolledStepRef.current = ''; return; }
    const t1 = setTimeout(measure, 120);
    const t2 = setTimeout(measure, 420);
    const t3 = setTimeout(measure, 900);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); finish(); }
    };
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    window.addEventListener('keydown', onKey);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
      clearTimeout(t3);
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, idx, activeView, measure, finish]);

  if (!open || !step) return null;

  // Compute safe floating card coordinates
  const cardW = Math.min(340, viewport.w - 24);
  const estCardH = viewport.w <= 420 ? 250 : 215;
  let cardStyle: React.CSSProperties;
  if (!rect) {
    cardStyle = {
      top: Math.max(16, (viewport.h - estCardH) / 2),
      left: Math.max(12, (viewport.w - cardW) / 2),
      width: cardW,
      maxHeight: Math.max(200, viewport.h - 32),
      overflowY: 'auto',
    };
  } else {
    const spaceBelow = viewport.h - (rect.top + rect.height);
    const spaceAbove = rect.top;
    let top: number;
    if (spaceBelow >= estCardH + 18) {
      top = rect.top + rect.height + 12;
    } else if (spaceAbove >= estCardH + 18) {
      top = Math.max(12, rect.top - estCardH - 12);
    } else {
      top = Math.max(12, Math.min(viewport.h - estCardH - 12, (viewport.h - estCardH) / 2));
    }
    const desiredLeft = rect.left + rect.width / 2 - cardW / 2;
    const left = Math.max(12, Math.min(viewport.w - cardW - 12, desiredLeft));
    cardStyle = { top, left, width: cardW, maxHeight: Math.max(200, viewport.h - 24), overflowY: 'auto' };
  }

  return (
    <div className="tour-backdrop" role="dialog" aria-modal="true" aria-label="新手引导" onClick={e => { if (e.target === e.currentTarget) finish(); }}>
      {rect ? (
        <div
          className="tour-spotlight"
          style={{ top: rect.top, left: rect.left, width: rect.width, height: rect.height }}
        />
      ) : (
        <div className="tour-dim-fallback" />
      )}

      <div className="tour-card" style={cardStyle}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <span className="ud-tag purple" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <Sparkles size={12} />{ROLE_TITLES[tier]} · {idx + 1}/{steps.length}
          </span>
          <button type="button" className="ud-btn ghost sm" style={{ padding: '0 4px', height: 24 }} onClick={finish} aria-label="跳过引导">
            <X size={15} />
          </button>
        </div>

        <div style={{ fontWeight: 700, fontSize: 15, color: 'var(--ink-primary)', lineHeight: 1.4 }}>
          {step.title}
        </div>
        <div style={{ fontSize: 13, color: 'var(--ink-secondary)', lineHeight: 1.6 }}>
          {step.body}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 4 }}>
          <button type="button" className="ud-btn text sm" style={{ color: 'var(--ink-tertiary)' }} onClick={finish}>
            跳过
          </button>
          <div style={{ display: 'flex', gap: 6 }}>
            {idx > 0 && (
              <button type="button" className="ud-btn sm" onClick={() => setIdx(i => Math.max(0, i - 1))}>
                <ChevronLeft size={14} />上一步
              </button>
            )}
            {idx < steps.length - 1 ? (
              <button type="button" className="ud-btn primary sm" onClick={() => setIdx(i => i + 1)}>
                下一步<ChevronRight size={14} />
              </button>
            ) : (
              <button type="button" className="ud-btn primary sm" onClick={finish}>
                我知道了
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
