import { EGG_FULL_HOURS, EGG_MIN_HOURS_EXCLUSIVE, fullHoursFor, loadRewardHours } from './reward-hours.mjs';
import { CAMPUS_ID, DAY_END, DAY_START, matchCampusLocation, hasCampusRule } from './campus.mjs';
import { displayTerms } from './terms.mjs';
import { randomUUID } from 'node:crypto';
import { formatPrefixedSeatCode, withTransaction, writeAuditLog } from '../db/index.mjs';
import { assert, assertObject, cleanText } from './errors.mjs';
import { clockParts, timeToMinutes, validDate, enumerateDates, evaluateLocation, shanghaiTimestampMs } from './geo.mjs';
import { loadScheduleContext, resolveUserDaySchedule, isEffectivelyExempt } from './schedule-engine.mjs';
import { evaluateNetworkContext, getVoidedSegmentKeys, computeUserTrustProfile } from './presence.mjs';

export const EGG_UNIT_RMB = 50;
export { EGG_FULL_HOURS, EGG_MIN_HOURS_EXCLUSIVE };
export const STREAK_REWARD_CYCLE = 3;

export function formatEggCount(val) {
  const n = Math.round((Number(val) || 0) * 100) / 100;
  if (n <= 0) return '0';
  if (Number.isInteger(n)) return String(n);
  return String(Number(n.toFixed(2)));
}

export function getPreviousMonthStr(yyyyMm) {
  const [y, m] = yyyyMm.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 2, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function getNextMonthStartStr(yyyyMm) {
  const [y, m] = yyyyMm.split('-').map(Number);
  const d = new Date(Date.UTC(y, m, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

export function effectiveHoursToEggStats(effectiveHours, dailyMaxStones = EGG_UNIT_RMB, fullHours = EGG_FULL_HOURS) {
  const hrs = Math.max(0, Number(effectiveHours) || 0);
  const stones = Math.round(((hrs / fullHours) * dailyMaxStones) * 100) / 100;
  return {
    eggs: stones,
    eggLabel: formatEggCount(stones),
    eggDecimal: stones,
    rewardRmb: stones,
  };
}

export function computeDayEggStats(dayNodes, { date = '', now = new Date(), voidedSegs = null, locationId = '' } = {}) {
  const bySeg = new Map();
  let punchedCount = 0;
  for (const n of dayNodes || []) {
    if (n.record?.punchedAt) punchedCount++;
    if (!bySeg.has(n.segmentIndex)) {
      bySeg.set(n.segmentIndex, {
        inNode: null,
        outNode: null,
        eggUnitRmb: Number(n.eggUnitRmb ?? EGG_UNIT_RMB),
        userId: n.userId || '',
      });
    }
    const entry = bySeg.get(n.segmentIndex);
    if (n.eggUnitRmb !== undefined && n.eggUnitRmb !== null) entry.eggUnitRmb = Number(n.eggUnitRmb);
    if (n.kind === 'in') entry.inNode = n;
    else if (n.kind === 'out') entry.outNode = n;
  }

  const todayStr = clockParts(now).date;
  const nowMs = now.getTime();
  let completedMs = 0;
  let ongoingMs = 0;
  let pairedSegments = 0;
  let voidedSegments = 0;
  const completed = [];
  const ongoing = [];

  for (const [segIdx, { inNode, outNode, eggUnitRmb, userId }] of bySeg.entries()) {
    const isVoided = Boolean(voidedSegs && date && voidedSegs.has(`${userId}:${date}:${segIdx}`));
    if (isVoided) {
      voidedSegments++;
      continue;
    }
    const inAt = inNode?.record?.punchedAt ? new Date(inNode.record.punchedAt).getTime() : NaN;
    const outAt = outNode?.record?.punchedAt ? new Date(outNode.record.punchedAt).getTime() : NaN;
    // The check-in owns the rate for this shift, even if checkout is at another allowed site.
    const fullHours = inNode?.fullHours ?? EGG_FULL_HOURS;
    const unit = inNode?.eggUnitRmb ?? eggUnitRmb;
    if (Number.isFinite(inAt) && Number.isFinite(outAt) && outAt > inAt) {
      pairedSegments++;
      completed.push({ start: inAt, end: outAt, index: segIdx, locationId: inNode.locationId, fullHours, unit: Number.isFinite(unit) ? unit : EGG_UNIT_RMB });
    } else if (Number.isFinite(inAt) && !Number.isFinite(outAt) && !outNode?.overdue && outNode?.status !== 'missing' && date && date === todayStr && nowMs > inAt) {
      ongoing.push({ start: inAt, end: Math.min(nowMs, inAt + 24 * 3_600_000), index: segIdx, fullHours });
    }
  }

  const HOUR_MS = 3_600_000;
  // Earlier check-in owns overlapping time, with the segment index breaking ties.
  // Pending time is only the extra coverage beyond confirmed work.
  const byStart = (a, b) => a.start - b.start || a.index - b.index;
  const validSegs = [];
  let coveredTo = -Infinity;
  for (const seg of completed.sort(byStart)) {
    const ms = seg.end - Math.max(coveredTo, seg.start);
    if (ms <= 0) continue;
    coveredTo = seg.end;
    completedMs += ms;
    validSegs.push({ ...seg, start: seg.end - ms, ms, share: ms / (seg.fullHours * HOUR_MS) });
  }
  let pendingShare = 0;
  coveredTo = -Infinity;
  for (const seg of ongoing.sort(byStart)) {
    const start = Math.max(coveredTo, seg.start);
    if (seg.end <= start) continue;
    coveredTo = seg.end;
    const overlap = validSegs.reduce((sum, done) =>
      sum + Math.max(0, Math.min(seg.end, done.end) - Math.max(start, done.start)), 0);
    const ms = seg.end - start - overlap;
    ongoingMs += ms;
    pendingShare += ms / (seg.fullHours * HOUR_MS);
  }
  // Sum fractions of each site's daily goal before applying one daily cap.
  // A site-filtered report keeps the same denominator as the all-site report.
  const scoped = locationId ? validSegs.filter(s => s.locationId === locationId) : validSegs;
  const rawHours = scoped.reduce((total, s) => total + s.ms, 0) / HOUR_MS;
  const share = validSegs.reduce((sum, seg) => sum + seg.share, 0);
  const cap = Math.max(1, share);
  const qualified = completedMs > EGG_MIN_HOURS_EXCLUSIVE * HOUR_MS;
  const effectiveHours = qualified ? rawHours / cap : 0;
  const tier = !effectiveHours ? 'none' : share >= 1 - 1e-12 ? 'full' : 'partial';
  const rewardRmbRaw = qualified ? scoped.reduce((sum, s) => sum + s.share * s.unit, 0) / cap : 0;

  const rewardRmb = Math.round(rewardRmbRaw * 100) / 100;
  // 1 灵石 = 1 元
  const eggs = rewardRmb;

  return {
    date,
    hours: Math.round(rawHours * 100) / 100,
    effectiveHours,
    completedShare: Math.min(1, share),
    projectedShare: Math.min(1, share + pendingShare),
    projectedMinutes: (completedMs + ongoingMs) / 60000,
    fullHourTargets: [...new Set(scoped.map(s => s.fullHours))].sort((a,b) => a-b),
    ongoingHours: Math.round((ongoingMs / HOUR_MS) * 100) / 100,
    eggs,
    tier,
    eggLabel: formatEggCount(eggs),
    eggDecimal: eggs,
    rewardRmb,
    rewardRmbRaw,
    punchedCount,
    totalNodes: (dayNodes || []).length,
    pairedSegments,
    voidedSegments,
  };
}

export function buildUserEggSummary(db, user, now = new Date(), { awardCoupons = true } = {}) {
  const today = clockParts(now).date;
  const from = `${today.slice(0, 7)}-01`;
  const dates = enumerateDates(from, today);
  const ctx = loadScheduleContext(db, [user.id], from, today);
  const { recordsMap, correctionsMap } = loadRecordsAndCorrections(db, [user.id], from, today);
  const voidedSegs = getVoidedSegmentKeys(db, [user.id], from, today);
  const primaryWs = (ctx.workstationsByUser.get(user.id) || []).find(w => w.is_primary) || (ctx.workstationsByUser.get(user.id) || [])[0] || null;
  const primaryLoc = primaryWs ? ctx.locationsById.get(primaryWs.location_id) : null;
  const displayUnitRmb = Number(primaryLoc?.egg_unit_rmb ?? EGG_UNIT_RMB);

  let totalHours = 0;
  let totalEffectiveHours = 0;
  let totalRewardRaw = 0;
  let fullDays = 0;
  let partialDays = 0;
  const { reward } = displayTerms(db, today);
  let missedCheckout = false;
  let todayRates = [];
  let todayStats = computeDayEggStats([], { date: today, now, voidedSegs });
  const daily = [];

  for (const date of dates) {
    const daySchedule = resolveUserDaySchedule(user, date, ctx);
    const dayNodes = evaluateUserDayNodes(user, daySchedule, recordsMap, correctionsMap, now);
    const stats = computeDayEggStats(dayNodes, { date, now, voidedSegs });
    if (date === today) {
      todayStats = stats;
      const rates = new Map();
      for (const node of dayNodes.filter(n => n.kind === 'in')) {
        if (node.campusArea && !node.record) {
          for (const id of node.allowedLocationIds) {
            const loc = ctx.locationsById.get(id);
            if (loc && !loc.archived) rates.set(id, { name: loc.short_name || loc.name,
              fullHours: fullHoursFor(ctx.hoursHistory, id, date), unit: Number(loc.egg_unit_rmb ?? EGG_UNIT_RMB) });
          }
        } else if (!node.missingLocation && node.locationId !== CAMPUS_ID) {
          rates.set(node.locationId, {name: node.locationShortName, fullHours: node.fullHours, unit: node.eggUnitRmb});
        }
      }
      todayRates = [...rates.values()];
      missedCheckout = dayNodes.some(n => n.kind === 'out' && n.status === 'missing'
        && dayNodes.some(other => other.segmentIndex === n.segmentIndex && other.kind === 'in' && other.record));
    }
    totalHours += stats.hours;
    totalEffectiveHours += stats.effectiveHours;
    totalRewardRaw += stats.rewardRmbRaw;
    if (stats.tier === 'full') fullDays++;
    else if (stats.tier === 'partial') partialDays++;
    if (stats.hours > 0 || stats.eggs > 0) {
      daily.push({
        date,
        hours: stats.hours,
        eggs: stats.eggs,
        eggLabel: stats.eggLabel,
        rewardRmb: stats.rewardRmb,
        tier: stats.tier,
      });
    }
  }

  // Bonus spirit stones from passed/excused spot checks ("签到彩蛋")
  const bonusMonthRow = db.prepare(`
    SELECT COALESCE(SUM(bonus_eggs), 0) AS total
    FROM spot_checks
    WHERE user_id = ? AND date >= ? AND date <= ? AND status IN ('passed', 'excused')
  `).get(user.id, from, today);
  const bonusTodayRow = db.prepare(`
    SELECT COALESCE(SUM(bonus_eggs), 0) AS total
    FROM spot_checks
    WHERE user_id = ? AND date = ? AND status IN ('passed', 'excused')
  `).get(user.id, today);
  const monthBonusEggs = Math.round(Number(bonusMonthRow?.total || 0) * 100) / 100;
  const todayBonusEggs = Math.round(Number(bonusTodayRow?.total || 0) * 100) / 100;

  const monthWorkEggs = Math.round(totalRewardRaw * 100) / 100;
  const monthEggs = Math.round((monthWorkEggs + monthBonusEggs) * 100) / 100;
  const monthRewardRmb = monthEggs;

  // Spirit Stone charging ring + "almost there" nudge
  const projectedHours = Math.round(todayStats.projectedMinutes / 60 * 100) / 100;
  const toPercent = share => share >= 1 - 1e-12 ? 100 : Math.min(99, Math.round(100 * share));
  const completedPercent = toPercent(todayStats.completedShare);
  const percent = toPercent(todayStats.projectedShare);
  const distinctRates = new Set(todayRates.map(r => `${r.fullHours}/${r.unit}`));
  const mixedRates = distinctRates.size > 1;
  const fullHours = todayRates[0]?.fullHours ?? fullHoursFor(ctx.hoursHistory, primaryLoc?.id, today);
  const unit = todayRates[0]?.unit ?? displayUnitRmb;
  let stage = 'idle';
  let nextTargetHours = EGG_MIN_HOURS_EXCLUSIVE;
  let minutesToNext = EGG_MIN_HOURS_EXCLUSIVE * 60 + 1;
  let hint = '';
  const duration = n => [Math.floor(n / 60) && `${Math.floor(n / 60)} 小时`, n % 60 && `${n % 60} 分钟`].filter(Boolean).join(' ');
  if (percent === 100) {
    stage = 'full';
    nextTargetHours = null;
    minutesToNext = 0;
    hint = todayStats.tier === 'full'
      ? `今日已满额，共 ${todayStats.eggLabel} ${reward}`
      : '本段签退后即可满额，记得按时签退';
  } else if (todayStats.projectedMinutes > EGG_MIN_HOURS_EXCLUSIVE * 60) {
    stage = 'gathering';
    nextTargetHours = mixedRates ? null : fullHours;
    minutesToNext = mixedRates ? null : Math.max(1, Math.ceil((1 - todayStats.projectedShare) * fullHours * 60 - 1e-9));
    hint = mixedRates ? '各时段按签到地点折算，合计最多一份日奖励。'
      : `再累计 ${duration(minutesToNext)} 即可满额，今日上限 ${unit} ${reward}`;
  } else if (todayStats.projectedMinutes > 0) {
    stage = 'warming';
    minutesToNext = Math.floor(EGG_MIN_HOURS_EXCLUSIVE * 60 - todayStats.projectedMinutes) + 1;
    hint = `再累计 ${duration(minutesToNext)}，超过 2 小时开始按比例计发${reward}`;
  } else {
    hint = !todayRates.length ? '当日累计超过 2 小时，按签到地点的时长和上限计发。'
      : mixedRates ? '超过 2 小时按比例计发，每段按签到地点折算，全天合计封顶。'
      : `超过 2 小时按比例计发，满 ${fullHours} 小时可得 ${unit} ${reward}，下月初可领取`;
  }

  if (missedCheckout) hint = '有未签退的时段，工时待确认。请选择对应的签退节点申请补签。';

  // Consecutive valid check-in streak (freezes on rest days, class days, leave days).
  // Stop at the first break or the first saved punch, never a moving cutoff.
  const minPunchRow = db.prepare('SELECT MIN(date) AS min_date FROM punch_records WHERE user_id = ? AND date <= ?').get(user.id, today);
  const floorDate = minPunchRow?.min_date;

  let streakDays = 0;
  let confirmedStreakDays = 0;
  const confirmedDates = []; // latest first

  if (minPunchRow?.min_date) {
    let chunkEnd = today;
    let broke = false;
    while (!broke && chunkEnd >= floorDate) {
      const endObj = new Date(`${chunkEnd}T12:00:00Z`);
      endObj.setUTCDate(endObj.getUTCDate() - 59);
      const rawStart = endObj.toISOString().slice(0, 10);
      const chunkStart = rawStart < floorDate ? floorDate : rawStart;
      const chunkDates = enumerateDates(chunkStart, chunkEnd);
      const useMainCtx = chunkStart >= from && chunkEnd <= today;
      const chunkCtx = useMainCtx ? ctx : loadScheduleContext(db, [user.id], chunkStart, chunkEnd);
      const chunkRecs = useMainCtx ? { recordsMap, correctionsMap } : loadRecordsAndCorrections(db, [user.id], chunkStart, chunkEnd);
      const chunkVoided = useMainCtx ? voidedSegs : getVoidedSegmentKeys(db, [user.id], chunkStart, chunkEnd);

      for (let i = chunkDates.length - 1; i >= 0; i--) {
        const d = chunkDates[i];
        const sched = resolveUserDaySchedule(user, d, chunkCtx);
        const nodes = evaluateUserDayNodes(user, sched, chunkRecs.recordsMap, chunkRecs.correctionsMap, now);
        const st = computeDayEggStats(nodes, { date: d, now, voidedSegs: chunkVoided });
        const isFrozen = nodes.length === 0 || nodes.every(n => ['on_leave', 'in_class'].includes(n.status));
        if (d === today) {
          if (st.tier !== 'none') {
            streakDays++;
            confirmedStreakDays++;
            confirmedDates.push(d);
          } else if (todayStats.projectedMinutes > EGG_MIN_HOURS_EXCLUSIVE * 60) {
            streakDays++;
          }
          continue;
        }
        if (isFrozen) continue;
        if (st.tier !== 'none') {
          streakDays++;
          confirmedStreakDays++;
          confirmedDates.push(d);
        } else {
          broke = true;
          break;
        }
      }

      if (chunkStart <= floorDate) break;
      const prevEnd = new Date(`${chunkStart}T12:00:00Z`);
      prevEnd.setUTCDate(prevEnd.getUTCDate() - 1);
      chunkEnd = prevEnd.toISOString().slice(0, 10);
    }
  }

  // Idempotently award 1 makeup coupon for every STREAK_REWARD_CYCLE (3) confirmed consecutive check-in days
  let justUnlockedCoupon = false;
  const effectiveAnchor = confirmedDates.at(-1);
  if (awardCoupons && effectiveAnchor && confirmedStreakDays >= STREAK_REWARD_CYCLE && !isEffectivelyExempt(user, ctx.groupsById)) {
    const nowIso = now.toISOString();
    withTransaction(db, () => {
      // A backfill may extend the start or join two previously rewarded runs.
      // Count all existing grants in the run, including old start-anchored
      // rows and spent cards. Anchor new grants to the day they were earned
      // so a correction shortening the run cannot replay the remaining days.
      const issued = db.prepare(`
        SELECT COUNT(*) AS n FROM streak_rewards
        WHERE user_id = ? AND reward_type = 'makeup_coupon' AND anchor_date BETWEEN ? AND ?
      `).get(user.id, effectiveAnchor, today).n;
      for (let m = (issued + 1) * STREAK_REWARD_CYCLE; m <= confirmedStreakDays; m += STREAK_REWARD_CYCLE) {
        const ins = db.prepare(`
          INSERT OR IGNORE INTO streak_rewards(user_id, anchor_date, milestone_days, reward_type, created_at)
          VALUES (?, ?, ?, 'makeup_coupon', ?)
        `).run(user.id, confirmedDates[confirmedStreakDays - m], m, nowIso);
        if (ins.changes > 0) {
          db.prepare('UPDATE users SET makeup_coupons = makeup_coupons + 1, updated_at = ? WHERE id = ?')
            .run(nowIso, user.id);
          justUnlockedCoupon = true;
        }
      }
    });
  }

  const freshUser = db.prepare('SELECT makeup_coupons, focus_status, focus_status_date FROM users WHERE id = ?').get(user.id) || {};
  const streakDaysToNext = STREAK_REWARD_CYCLE - (streakDays % STREAK_REWARD_CYCLE);
  const streakProgressInCycle = streakDays % STREAK_REWARD_CYCLE;
  const trust = computeUserTrustProfile(db, user.id, now);

  const currentMonth = today.slice(0, 7);
  const prevMonth = getPreviousMonthStr(currentMonth);
  const prevMonthSettlement = computeUserMonthSettlement(db, user, prevMonth, now);

  return {
    unitRmb: unit,
    fullHours,
    rates: todayRates,
    mixedRates,
    nextWithdrawDate: getNextMonthStartStr(currentMonth),
    prevMonthWithdrawal: prevMonthSettlement,
    today: {
      ...todayStats,
      bonusEggs: todayBonusEggs,
      projectedHours,
      percent,
      completedPercent,
      stage,
      nextTargetHours,
      minutesToNext,
      hint,
    },
    cultivation: {
      streakDays,
      confirmedStreakDays,
      streakRewardCycle: STREAK_REWARD_CYCLE,
      streakProgressInCycle,
      streakDaysToNext,
      justUnlockedCoupon,
      makeupCoupons: Number(freshUser.makeup_coupons || 0),
      focusStatus: freshUser.focus_status_date === today ? (freshUser.focus_status || '') : '',
      trust,
    },
    month: {
      month: currentMonth,
      from,
      to: today,
      totalHours: Math.round(totalHours * 100) / 100,
      workEggs: monthWorkEggs,
      bonusEggs: monthBonusEggs,
      eggs: monthEggs,
      eggLabel: formatEggCount(monthEggs),
      eggDecimal: monthEggs,
      rewardRmb: monthRewardRmb,
      fullDays,
      partialDays,
      qualifiedDays: fullDays + partialDays,
      daily: daily.reverse(),
    },
  };
}

export function computeUserMonthSettlement(db, user, monthStr, now = new Date()) {
  const today = clockParts(now).date;
  const currentMonth = today.slice(0, 7);
  const [year, month] = monthStr.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const from = `${monthStr}-01`;
  const to = `${monthStr}-${String(lastDay).padStart(2, '0')}`;
  const dates = enumerateDates(from, to);

  const ctx = loadScheduleContext(db, [user.id], from, to);
  const { recordsMap, correctionsMap } = loadRecordsAndCorrections(db, [user.id], from, to);
  const voidedSegs = getVoidedSegmentKeys(db, [user.id], from, to);
  let workRaw = 0;
  for (const d of dates) {
    const sched = resolveUserDaySchedule(user, d, ctx);
    const nodes = evaluateUserDayNodes(user, sched, recordsMap, correctionsMap, now);
    workRaw += computeDayEggStats(nodes, { date: d, now, voidedSegs }).rewardRmbRaw;
  }
  const bonusRow = db.prepare(`
    SELECT COALESCE(SUM(bonus_eggs), 0) AS total
    FROM spot_checks
    WHERE user_id = ? AND date >= ? AND date <= ? AND status IN ('passed', 'excused')
  `).get(user.id, from, to);

  const workStones = Math.round(workRaw * 100) / 100;
  const bonusStones = Math.round(Number(bonusRow?.total || 0) * 100) / 100;
  const totalStones = Math.round((workStones + bonusStones) * 100) / 100;

  const existing = db.prepare('SELECT * FROM spirit_withdrawals WHERE user_id = ? AND month = ?').get(user.id, monthStr);
  const isCompletedMonth = monthStr < currentMonth;
  let status = 'none';
  if (existing) {
    status = existing.status; // requested | paid
  } else if (isCompletedMonth && totalStones > 0) {
    status = 'available';
  } else if (!isCompletedMonth && totalStones > 0) {
    status = 'accruing';
  }

  const paid = existing?.status === 'paid';
  return {
    id: existing?.id || null,
    month: monthStr,
    workStones: paid ? Number(existing.work_stones) : workStones,
    bonusStones: paid ? Number(existing.bonus_stones) : bonusStones,
    totalStones: paid ? Number(existing.total_stones) : totalStones,
    amountRmb: paid ? Number(existing.amount_rmb) : totalStones,
    calculatedStones: totalStones,
    difference: existing ? Math.round((totalStones - existing.total_stones) * 100) / 100 : 0,
    status,
    canRequest: isCompletedMonth && !existing && totalStones > 0,
    availableFrom: getNextMonthStartStr(monthStr),
    requestedAt: existing?.requested_at || null,
    paidAt: existing?.paid_at || null,
    note: existing?.note || '',
  };
}

export function requestMonthlyWithdrawal(db, user, monthStr, now = new Date()) {
  const month = cleanText(monthStr, '领取月份', 10, true);
  assert(/^\d{4}-(0[1-9]|1[0-2])$/.test(month), '月份格式须为 YYYY-MM');
  const yr = Number(month.slice(0, 4));
  assert(yr >= 2020 && yr <= 2100, '领取年份超出有效范围');
  const today = clockParts(now).date;
  const { reward } = displayTerms(db, month);
  const currentMonth = today.slice(0, 7);
  assert(month < currentMonth, `${month} 尚未结束，请于下月初（${getNextMonthStartStr(month)}）起申请领取${reward}`, 409);

  return withTransaction(db, () => {
    const existing = db.prepare('SELECT * FROM spirit_withdrawals WHERE user_id = ? AND month = ?').get(user.id, month);
    if (existing) {
      return computeUserMonthSettlement(db, user, month, now);
    }
    const calc = computeUserMonthSettlement(db, user, month, now);
    assert(calc.totalStones > 0, `${month} 没有可领取的${reward}余额`, 409);

    const id = randomUUID();
    const ts = now.toISOString();
    db.prepare(`
      INSERT INTO spirit_withdrawals(
        id, user_id, month, work_stones, bonus_stones, total_stones, amount_rmb,
        status, note, requested_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'requested', '', ?, ?)
    `).run(id, user.id, month, calc.workStones, calc.bonusStones, calc.totalStones, calc.totalStones, ts, ts);

    writeAuditLog(db, {
      actorId: user.id,
      actorName: user.name,
      action: 'withdrawal.request',
      targetType: 'spirit_withdrawal',
      targetId: id,
      summary: `${user.name} 申请领取 ${month} ${reward}：${calc.totalStones} ${reward}`,
    });

    return computeUserMonthSettlement(db, user, month, now);
  });
}

export function markWithdrawalPaid(db, actor, { userId, month, note = '', expectedAmount }, now = new Date()) {
  const uid = cleanText(userId, '成员', 100, true);
  const m = cleanText(month, '结算月份', 10, true);
  assert(/^\d{4}-(0[1-9]|1[0-2])$/.test(m), '月份格式须为 YYYY-MM');
  const yr = Number(m.slice(0, 4));
  assert(yr >= 2020 && yr <= 2100, '结算年份超出有效范围');
  const currentMonth = clockParts(now).date.slice(0, 7);
  const { reward } = displayTerms(db, m);
  assert(m < currentMonth, `${m} 尚未结束，请于下月初（${getNextMonthStartStr(m)}）起结算发放`, 409);
  const cleanNote = cleanText(note, '发放备注', 200);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(uid);
  assert(Boolean(user), '成员不存在', 404);

  return withTransaction(db, () => {
    const ts = now.toISOString();
    const existing = db.prepare('SELECT * FROM spirit_withdrawals WHERE user_id = ? AND month = ?').get(uid, m);
    assert(existing?.status !== 'paid', '该月已发放，不能重复标记', 409);
    const calc = computeUserMonthSettlement(db, user, m, now);
    const amount = calc.totalStones;
    assert(amount > 0, `${user.name} 在 ${m} 无可发放${reward}`, 409);
    const confirmed = expectedAmount === undefined ? existing?.total_stones : expectedAmount;
    assert(confirmed === undefined || confirmed === amount, `应发金额已变化，当前应发 ${amount} ${reward}，请刷新后重新核对`, 409);
    let targetId;
    if (existing) {
      targetId = existing.id;
      const upd = db.prepare(`
        UPDATE spirit_withdrawals SET status = 'paid', paid_by = ?, paid_at = ?, note = ?, updated_at = ?,
          work_stones = ?, bonus_stones = ?, total_stones = ?, amount_rmb = ?
        WHERE id = ? AND status = 'requested'
      `).run(actor.userId || null, ts, cleanNote || existing.note, ts,
        calc.workStones, calc.bonusStones, amount, amount, existing.id);
      assert(upd.changes === 1, '该月领取状态已变化，请刷新后重试', 409);
    } else {
      targetId = randomUUID();
      db.prepare(`
        INSERT INTO spirit_withdrawals(
          id, user_id, month, work_stones, bonus_stones, total_stones, amount_rmb,
          status, note, requested_at, paid_by, paid_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'paid', ?, ?, ?, ?, ?)
      `).run(targetId, uid, m, calc.workStones, calc.bonusStones, calc.totalStones, calc.totalStones, cleanNote, ts, actor.userId || null, ts, ts);
    }

    writeAuditLog(db, {
      actorId: actor.userId,
      actorName: actor.name,
      action: 'withdrawal.paid',
      targetType: 'spirit_withdrawal',
      targetId,
      summary: `标记已发放 ${user.name} ${m} ${reward}领取：${amount} ${reward}`,
      detail: { requestedStones: existing?.total_stones ?? null, paidStones: amount, difference: calc.difference },
    });

    return computeUserMonthSettlement(db, user, m, now);
  });
}

export function listMonthWithdrawals(db, userIds, monthStr) {
  if (!userIds.length || !/^\d{4}-\d{2}$/.test(monthStr || '')) return {};
  const placeholders = userIds.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT w.*, p.name AS paid_by_name
    FROM spirit_withdrawals w
    LEFT JOIN users p ON p.id = w.paid_by
    WHERE w.user_id IN (${placeholders}) AND w.month = ?
  `).all(...userIds, monthStr);
  const map = {};
  for (const r of rows) {
    map[r.user_id] = {
      id: r.id,
      month: r.month,
      workStones: Number(r.work_stones),
      bonusStones: Number(r.bonus_stones),
      totalStones: Number(r.total_stones),
      amountRmb: Number(r.amount_rmb),
      status: r.status,
      note: r.note || '',
      requestedAt: r.requested_at,
      paidAt: r.paid_at,
      paidByName: r.paid_by_name || '',
    };
  }
  return map;
}

export function latestPunch(nodes) {
  return nodes.filter(n => n.record?.punchedAt).sort((a, b) =>
    Date.parse(b.record.punchedAt) - Date.parse(a.record.punchedAt)
    || b.segmentIndex - a.segmentIndex || b.kind.localeCompare(a.kind))[0];
}

export function buildBaseCompanionStats(db, user, todayNodes = [], now = new Date()) {
  const today = clockParts(now).date;
  const activeNodeLoc = latestPunch(todayNodes)?.locationId
    || todayNodes.find(n => n.locationId && n.locationId !== CAMPUS_ID)?.locationId
    || null;
  let locationId = activeNodeLoc;
  if (!locationId) {
    const ws = db.prepare(`
      SELECT w.location_id FROM workstation_assignments wa
      JOIN workstations w ON w.id = wa.workstation_id
      WHERE wa.user_id = ?
      ORDER BY wa.is_primary DESC LIMIT 1
    `).get(user.id);
    locationId = ws?.location_id || null;
  }
  if (!locationId) return null;
  const loc = db.prepare('SELECT id, name, short_name FROM locations WHERE id = ?').get(locationId);
  if (!loc) return null;

  // Resolve the latest event across bases before filtering by location. ISO
  // timestamps from a correction and the GPS client can have different offsets.
  const rows = db.prepare(`
    SELECT pr.user_id, pr.kind, pr.segment_index, u.group_id, pr.location_id, pr.scheduled_end, u.focus_status, u.focus_status_date
    FROM punch_records pr JOIN users u ON u.id = pr.user_id
    WHERE pr.date = ? AND u.active = 1
    ORDER BY julianday(pr.punched_at) DESC, pr.segment_index DESC, pr.kind DESC
  `).all(today);
  const seen = new Set();
  const focusByUser = new Map();
  const onlineUserIds = new Set();
  const voidedSet = getVoidedSegmentKeys(db, [...new Set(rows.map(r => r.user_id))], today, today);
  const afterDay = clockParts(now).minutes > DAY_END;
  const campusCtx = afterDay && rows.length ? loadScheduleContext(db, [...new Set(rows.map(r => r.user_id))], today, today) : null;
  for (const r of rows) {
    if (seen.has(r.user_id)) continue;
    seen.add(r.user_id);
    if (r.location_id !== locationId || r.kind !== 'in' || clockParts(now).minutes > timeToMinutes(r.scheduled_end) + 120) continue;
    if (voidedSet.has(`${r.user_id}:${today}:${r.segment_index}`)) continue;
    if (campusCtx && resolveUserDaySchedule({id:r.user_id, group_id:r.group_id}, today, campusCtx)
      .segments[r.segment_index]?.locationMode === 'campus') continue;
    onlineUserIds.add(r.user_id);
    if (r.focus_status && r.focus_status_date === today) focusByUser.set(r.user_id, r.focus_status);
  }
  const tagCounts = new Map();
  for (const uid of onlineUserIds) {
    const tag = focusByUser.get(uid);
    if (tag) tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
  }
  const topFocusTags = [...tagCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([tag, count]) => ({ tag, count }));

  return {
    locationId: loc.id,
    locationShortName: loc.short_name || loc.name,
    onlineCount: onlineUserIds.size,
    selfOnline: onlineUserIds.has(user.id),
    topFocusTags,
  };
}

export function buildUserMonthlyCalendar(db, user, monthStr, now = new Date()) {
  const today = clockParts(now).date;
  const targetMonth = /^\d{4}-\d{2}$/.test(monthStr || '') ? monthStr : today.slice(0, 7);
  const [year, month] = targetMonth.split('-').map(Number);
  assert(year >= 2020 && year <= 2100 && month >= 1 && month <= 12, '月份格式须为 YYYY-MM');
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const from = `${targetMonth}-01`;
  const to = `${targetMonth}-${String(lastDay).padStart(2, '0')}`;
  const dates = enumerateDates(from, to);

  const ctx = loadScheduleContext(db, [user.id], from, to);
  const { recordsMap, correctionsMap } = loadRecordsAndCorrections(db, [user.id], from, to);
  const voidedSegs = getVoidedSegmentKeys(db, [user.id], from, to);
  const primaryWs = (ctx.workstationsByUser.get(user.id) || []).find(w => w.is_primary) || (ctx.workstationsByUser.get(user.id) || [])[0] || null;
  const primaryLoc = primaryWs ? ctx.locationsById.get(primaryWs.location_id) : null;
  const displayUnitRmb = Number(primaryLoc?.egg_unit_rmb ?? EGG_UNIT_RMB);

  let totalHours = 0;
  let totalEffectiveHours = 0;
  let totalRewardRaw = 0;
  let fullDays = 0;
  let partialDays = 0;
  const bonuses = db.prepare(`
    SELECT date, SUM(bonus_eggs) AS total FROM spot_checks
    WHERE user_id = ? AND date >= ? AND date <= ? AND status IN ('passed', 'excused')
    GROUP BY date
  `).all(user.id, from, to);
  const bonusByDay = new Map(bonuses.map(b => [b.date, Math.round(b.total * 100) / 100]));
  let normalDays = 0;
  let missingDays = 0;
  let lateEarlyDays = 0;
  let leaveDays = 0;
  let classDays = 0;
  let restDays = 0;

  const days = [];
  for (const date of dates) {
    const daySchedule = resolveUserDaySchedule(user, date, ctx);
    const dayNodes = evaluateUserDayNodes(user, daySchedule, recordsMap, correctionsMap, now);
    const egg = computeDayEggStats(dayNodes, { date, now, voidedSegs });
    const dObj = new Date(`${date}T12:00:00Z`);
    const jsDay = dObj.getUTCDay();
    const weekday = jsDay === 0 ? 7 : jsDay;
    const isToday = date === today;
    const isFuture = date > today;

    let dayStatus = 'rest';
    let dayStatusLabel = '休息';
    if (daySchedule.exempt && !dayNodes.length) {
      dayStatus = 'exempt';
      dayStatusLabel = '免签';
    } else if (dayNodes.length === 0) {
      dayStatus = 'rest';
      dayStatusLabel = '休息';
      restDays++;
    } else {
      const statuses = dayNodes.map(n => n.status);
      const hasMissing = statuses.includes('missing');
      const hasLateEarly = statuses.includes('late') || statuses.includes('early');
      const hasNormal = statuses.includes('normal');
      const hasPending = statuses.includes('pending');
      const allLeave = statuses.every(s => s === 'on_leave');
      const allClass = statuses.every(s => s === 'in_class');
      const allLeaveOrClass = statuses.every(s => s === 'on_leave' || s === 'in_class');

      if (hasMissing) {
        dayStatus = 'missing';
        const missingKinds = new Set(dayNodes.filter(n => n.status === 'missing').map(n => n.kind));
        dayStatusLabel = missingKinds.size > 1 ? '签到签退均有缺卡' : missingKinds.has('out') ? '未签退' : '未签到';
        missingDays++;
      } else if (hasLateEarly) {
        dayStatus = 'late_early';
        dayStatusLabel = statuses.includes('late') && statuses.includes('early')
          ? '晚到/提前签退'
          : statuses.includes('late') ? '晚到' : '提前签退';
        lateEarlyDays++;
      } else if (allLeave) {
        dayStatus = 'on_leave';
        dayStatusLabel = '已请假';
        leaveDays++;
      } else if (allClass) {
        dayStatus = 'in_class';
        dayStatusLabel = '上课中';
        classDays++;
      } else if (allLeaveOrClass) {
        dayStatus = 'on_leave';
        dayStatusLabel = '请假/上课';
        leaveDays++;
      } else if (hasPending && !hasNormal) {
        dayStatus = 'pending';
        dayStatusLabel = isFuture ? '已排班' : '待签到';
      } else if (hasPending && hasNormal) {
        dayStatus = 'partial';
        dayStatusLabel = '进行中';
      } else {
        dayStatus = 'normal';
        dayStatusLabel = '正常';
        normalDays++;
      }
    }

    totalHours += egg.hours;
    totalEffectiveHours += egg.effectiveHours;
    totalRewardRaw += egg.rewardRmbRaw;
    if (egg.tier === 'full') fullDays++;
    else if (egg.tier === 'partial') partialDays++;

    const bonusEggs = bonusByDay.get(date) || 0;
    const eggs = Math.round((egg.eggs + bonusEggs) * 100) / 100;
    days.push({
      date,
      dayOfMonth: Number(date.slice(8, 10)),
      weekday,
      isToday,
      isFuture,
      isRestDay: daySchedule.isRestDay && !dayNodes.length,
      exempt: daySchedule.exempt && !dayNodes.length,
      sourceLabel: dayNodes.length && !daySchedule.segments.length ? '历史打卡' : daySchedule.sourceLabel || '',
      dayStatus,
      dayStatusLabel,
      hours: egg.hours,
      fullHourTargets: egg.fullHourTargets,
      ongoingHours: egg.ongoingHours,
      workEggs: egg.eggs,
      bonusEggs,
      eggs,
      eggLabel: formatEggCount(eggs),
      rewardRmb: eggs,
      tier: egg.tier,
      nodes: dayNodes,
    });
  }

  const sumWorkEggs = Math.round(totalRewardRaw * 100) / 100;
  const sumBonusEggs = Math.round(bonuses.reduce((sum,b) => sum + b.total, 0) * 100) / 100;
  const sumEggs = Math.round((sumWorkEggs + sumBonusEggs) * 100) / 100;
  const sumRewardRmb = sumEggs;
  const withdrawal = computeUserMonthSettlement(db, user, targetMonth, now);

  return {
    month: targetMonth,
    from,
    to,
    today,
    user: {
      id: user.id,
      name: user.name,
      employeeNo: user.employee_no || '',
      memberType: user.member_type || 'phd',
      departmentPath: user.department_path || '',
      exemptAttendance: isEffectivelyExempt(user, ctx.groupsById),
    },
    withdrawal,
    summary: {
      unitRmb: displayUnitRmb,
      fullHourTargets: [...new Set(days.flatMap(day => day.fullHourTargets))].sort((a,b) => a-b),
      totalHours: Math.round(totalHours * 100) / 100,
      workEggs: sumWorkEggs,
      bonusEggs: sumBonusEggs,
      eggs: sumEggs,
      eggLabel: formatEggCount(sumEggs),
      eggDecimal: sumEggs,
      rewardRmb: sumRewardRmb,
      fullDays,
      partialDays,
      qualifiedDays: fullDays + partialDays,
      normalDays,
      missingDays,
      lateEarlyDays,
      leaveDays,
      classDays,
      restDays,
    },
    days,
  };
}

export const MEMBER_TYPE_LABELS = {
  teacher: '教师',
  phd: '博士研究生',
  master: '硕士研究生',
  staff: '科研助理/行政',
  visitor: '访问学者/其他',
};

export const STATUS_LABELS = {
  normal: '正常',
  late: '晚到',
  early: '提前签退',
  missing: '未签到',
  pending: '待签到',
  on_leave: '已请假',
  in_class: '上课中',
  exempt: '免签',
};

export const CORRECTION_REASONS = {
  gps_drift: '室内/现场定位漂移',
  forgot: '忘记签到/签退',
  official_business: '临时公务/外勤',
  device_issue: '手机或网络故障',
  other: '其他原因',
};

export function statusLabel(status, kind) {
  if (kind === 'out' && status === 'missing') return '未签退';
  if (kind === 'out' && status === 'pending') return '待签退';
  return STATUS_LABELS[status] || status;
}

export function nodeWindowState(date, segment, kind, now = new Date()) {
  const clock = clockParts(now);
  const start = timeToMinutes(segment.start);
  const end = timeToMinutes(segment.end);

  const campus = segment.locationMode === 'campus';
  const openMinutes = kind === 'in' ? Math.max(campus ? DAY_START : 0, start - 60) : start;

  if (date < clock.date) return { inWindow: false, overdue: true, notOpenYet: false };
  if (date > clock.date) return { inWindow: false, overdue: false, notOpenYet: true };

  if (kind === 'in') {
    if (clock.minutes < openMinutes) return { inWindow: false, overdue: false, notOpenYet: true };
    if (clock.minutes >= end) return { inWindow: false, overdue: true, notOpenYet: false };
    return { inWindow: true, overdue: false, notOpenYet: false };
  }
  if (clock.minutes < start) return { inWindow: false, overdue: false, notOpenYet: true };
  // 校内日班：若班次正好 18:00 结束，留 30 分钟签退缓冲（至 18:30）避免 60 秒断崖；其余班次维持日间 18:00 截止
  const campusOutDeadline = end === DAY_END ? DAY_END + 30 : Math.min(DAY_END, end + 120);
  if (clock.minutes > (campus ? campusOutDeadline : end + 120)) return { inWindow: false, overdue: true, notOpenYet: false };
  return { inWindow: true, overdue: false, notOpenYet: false };
}

export function evaluateUserDayNodes(user, daySchedule, recordsMap, correctionsMap, now = new Date()) {
  const saved = recordsMap.get(`${user.id}:${daySchedule.date}`);
  const segments = new Map(daySchedule.segments.map(s => [s.segmentIndex, s]));
  // Records keep their original shift and location. A removed shift contributes
  // only its actual punches, never a new missing punch or a reminder.
  for (const [index, pair] of saved || []) {
    const first = pair.in || pair.out;
    const current = segments.get(index);
    const sameShift = current?.start === first.scheduled_start && current?.end === first.scheduled_end;
    segments.set(index, {
      ...(sameShift ? current : {}),
      segmentIndex: index, start: first.scheduled_start, end: first.scheduled_end,
      locationId: sameShift && current.campusArea ? current.locationId : first.location_id,
      locationName: sameShift && current.campusArea ? current.locationName : first.location_name,
      locationShortName: sameShift && current.campusArea ? current.locationShortName :
        current?.locationId === first.location_id ? current.locationShortName : first.location_name,
      workstationLabel: first.workstation_label,
      fullHours: first.saved_full_hours, eggUnitRmb: first.saved_rate, historicalOnly: !sameShift,
    });
  }
  const nodes = [];
  for (const seg of segments.values()) {
    for (const kind of ['in', 'out']) {
      const key = `${user.id}:${daySchedule.date}:${seg.segmentIndex}:${kind}`;
      const record = saved?.get(seg.segmentIndex)?.[kind] || null;
      if (!record && seg.historicalOnly) continue;
      const correction = correctionsMap.get(key) || null;
      const onLeave = kind === 'in' ? seg.inOnLeave : seg.outOnLeave;
      const leaveId = kind === 'in' ? seg.inLeaveId : seg.outLeaveId;
      const inClass = Boolean(seg.inClassExempt);
      const scheduledTime = kind === 'in' ? seg.start : seg.end;
      const win = nodeWindowState(daySchedule.date, seg, kind, now);

      let status;
      if (record) {
        status = record.status;
      } else if (onLeave) {
        status = 'on_leave';
      } else if (inClass) {
        status = 'in_class';
      } else if (win.overdue) {
        status = 'missing';
      } else {
        status = 'pending';
      }

      nodes.push({
        key,
        userId: user.id,
        userName: user.name,
        employeeNo: user.employee_no || '',
        memberType: user.member_type || 'phd',
        groupId: user.group_id || '',
        researchGroup: user.research_group || '',
        advisorName: user.advisor_name || '',
        date: daySchedule.date,
        segmentIndex: seg.segmentIndex,
        scheduledStart: seg.start,
        scheduledEnd: seg.end,
        scheduledTime,
        kind,
        locationId: record?.location_id || seg.locationId || '',
        locationName: record?.location_name || seg.locationName || '未绑定地点',
        locationShortName: (seg.campusArea && record?.location_name) || seg.locationShortName || record?.location_name || '未绑地点',
        campusDay: seg.locationMode === 'campus',
        campusArea: Boolean(seg.campusArea),
        allowedLocationIds: seg.campusArea ? seg.locationIds : undefined,
        correctionAreas: !record && seg.campusArea ? seg.correctionAreas : undefined,
        locationColor: seg.locationColor || '#245fdf',
        fullHours: seg.fullHours ?? EGG_FULL_HOURS,
        eggUnitRmb: Number(seg.eggUnitRmb ?? EGG_UNIT_RMB),
        workstationLabel: record?.workstation_label || seg.workstationLabel || '',
        missingLocation: !record && seg.missingLocation,
        status,
        onLeave,
        leaveId,
        inClass,
        courses: seg.courses || [],
        inWindow: win.inWindow,
        overdue: win.overdue,
        notOpenYet: win.notOpenYet,
        record: record ? {
          id: record.id,
          punchedAt: record.punched_at,
          status: record.status,
          distance: record.distance,
          accuracy: record.accuracy,
          gpsTolerantUsed: Boolean(record.gps_tolerant_used),
          source: record.source,
          clientIp: record.client_ip || '',
          clientSubnet: record.client_subnet || '',
          networkType: record.network_type || '',
          networkAnomaly: Boolean(record.network_anomaly),
          networkAnomalyReason: record.network_anomaly_reason || '',
          correctionId: record.correction_id || null,
          note: record.note || '',
        } : null,
        correction: correction ? {
          id: correction.id,
          status: correction.status,
          reasonType: correction.reason_type,
          reasonDetail: correction.reason_detail,
          reviewNote: correction.review_note,
          createdAt: correction.created_at,
        } : null,
      });
    }
  }
  return nodes;
}

export function loadRecordsAndCorrections(db, userIds, from, to) {
  const recordsMap = new Map();
  const correctionsMap = new Map();
  if (userIds.length === 0) return { recordsMap, correctionsMap };

  const placeholders = userIds.map(() => '?').join(',');
  const records = db.prepare(`
    SELECT p.*, COALESCE(CAST(k.value AS REAL), l.egg_unit_rmb, 50) AS saved_rate
    FROM punch_records p
    LEFT JOIN kv_meta k ON k.key = 'punch_rate:' || p.id
    LEFT JOIN locations l ON l.id = p.location_id
    WHERE p.user_id IN (${placeholders}) AND p.date >= ? AND p.date <= ?
  `).all(...userIds, from, to);
  const hoursHistory = loadRewardHours(db);
  for (const r of records) {
    r.saved_full_hours = fullHoursFor(hoursHistory, r.location_id, r.date);
    const key = `${r.user_id}:${r.date}`;
    if (!recordsMap.has(key)) recordsMap.set(key, new Map());
    const day = recordsMap.get(key);
    if (!day.has(r.segment_index)) day.set(r.segment_index, {});
    day.get(r.segment_index)[r.kind] = r;
  }

  const corrections = db.prepare(`
    SELECT * FROM correction_requests
    WHERE user_id IN (${placeholders}) AND date >= ? AND date <= ?
    ORDER BY created_at DESC
  `).all(...userIds, from, to);
  for (const c of corrections) {
    const key = `${c.user_id}:${c.date}:${c.segment_index}:${c.kind}`;
    if (!correctionsMap.has(key)) correctionsMap.set(key, c);
  }
  return { recordsMap, correctionsMap };
}

export function submitPunch(db, { userId, date, segmentIndex, kind, locationInput, source = 'feishu', clientIp = '', networkType = '', preview = false, now = new Date() }) {
  const clock = clockParts(now);
  const targetDate = date || clock.date;
  assert(validDate(targetDate), '日期无效');
  assert(targetDate === clock.date, '只能对当天排班提交签到/签退');
  assert(kind === 'in' || kind === 'out', '节点类型应为签到或签退');
  assert(Number.isInteger(segmentIndex) && segmentIndex >= 0, '排班时段无效');

  const user = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(userId);
  assert(Boolean(user) && user.feishu_status === 'active', '成员不存在或已停用', 403);

  const ctx = loadScheduleContext(db, [user.id], targetDate, targetDate);
  assert(!isEffectivelyExempt(user, ctx.groupsById), '你当前已设置为免签，无需提交签到/签退');
  const daySchedule = resolveUserDaySchedule(user, targetDate, ctx);
  assert(!daySchedule.isRestDay && daySchedule.segments.length > 0, '今天暂无排班，无需签到');

  const segment = daySchedule.segments[segmentIndex];
  assert(Boolean(segment), '指定的时段不存在');
  const onLeave = kind === 'in' ? segment.inOnLeave : segment.outOnLeave;
  const hasExistingIn = kind === 'out' && Boolean(
    db.prepare("SELECT id FROM punch_records WHERE user_id = ? AND date = ? AND segment_index = ? AND kind = 'in'")
      .get(user.id, targetDate, segmentIndex),
  );
  // 半段请假（已签到、后半段请假）：允许签退以结算实际在岗工时，避免状态机死锁
  assert(!onLeave || hasExistingIn, '该时段已通过请假审批，已自动免签');
  const endMin = timeToMinutes(segment.end);
  if (segment.locationMode === 'campus') {
    assert(!segment.missingLocation, '校内日班尚未配置可用区域，请联系管理员');
    assert(!segment.inClassExempt, '当前时段上课或考试免签');
    const maxCampusMin = kind === 'out' && endMin === DAY_END ? DAY_END + 30 : DAY_END;
    assert(clock.minutes >= DAY_START && clock.minutes <= maxCampusMin, '校内日班仅在白天开放，晚上无需打卡');
  }
  assert(!segment.missingLocation && segment.locationId, `尚未绑定主工位或工作${displayTerms(db, targetDate).site}，请联系管理员设置工位`);

  const campus = segment.campusArea;
  let location = ctx.locationsById.get(segment.locationId);
  assert(campus || location && !location.archived, '排班地点不存在，请联系管理员');

  const start = timeToMinutes(segment.start);
  const end = endMin;
  const win = nodeWindowState(targetDate, segment, kind, now);
  assert(
    win.inWindow,
    kind === 'in'
      ? '签到须在开始前 60 分钟至本时段结束前完成'
      : segment.locationMode === 'campus'
        ? (end === DAY_END ? '校内日班 18:00 班次签退须在 18:30 前完成' : '校内日班签退须在 18:00 前完成')
        : '签退须在本时段开始至结束后 120 分钟内完成',
  );

  // Strict zero-grace rule
  const status = kind === 'in' && clock.minutes > start
    ? 'late'
    : kind === 'out' && clock.minutes < end
      ? 'early'
      : 'normal';

  let geo;
  if (campus) {
    ({ location, geo } = matchCampusLocation(segment.locationIds.map(id => ctx.locationsById.get(id)), locationInput, now));
  } else {
    geo = evaluateLocation(location, locationInput, now);
  }
  const net = evaluateNetworkContext(db, {
    campus,
    userId: user.id,
    locationId: location.id,
    date: targetDate,
    segmentIndex,
    clientIp,
    networkType,
  });

  const record = {
    id: randomUUID(),
    user_id: user.id,
    group_id: user.group_id || '',
    date: targetDate,
    segment_index: segmentIndex,
    kind,
    scheduled_start: segment.start,
    scheduled_end: segment.end,
    punched_at: now.toISOString(),
    status,
    location_id: location.id,
    location_name: location.name,
    workstation_label: segment.workstationLabel || '',
    distance: geo.distance,
    accuracy: geo.accuracy,
    gps_tolerant_used: geo.gpsTolerantUsed ? 1 : 0,
    // Area attendance may include residences. Validate the fix in memory,
    // retaining the matched site and accuracy without the student's coordinates.
    latitude: campus ? null : locationInput.latitude,
    longitude: campus ? null : locationInput.longitude,
    coordinate_system: locationInput.coordinateSystem,
    located_at: locationInput.locatedAt,
    source,
    client_ip: net.clientIp,
    client_subnet: net.clientSubnet,
    network_type: net.networkType,
    network_anomaly: net.networkAnomaly ? 1 : 0,
    network_anomaly_reason: net.networkAnomalyReason,
    correction_id: null,
    note: '',
    created_at: now.toISOString(),
  };

  if (preview) return { preview: true, record };

  return withTransaction(db, () => {
    const existing = db.prepare(`
      SELECT id FROM punch_records WHERE user_id = ? AND date = ? AND segment_index = ? AND kind = ?
    `).get(user.id, targetDate, segmentIndex, kind);
    assert(!existing, '该时段已完成此次签到签退，请勿重复提交', 409);

    const paired = db.prepare(`
      SELECT kind, punched_at FROM punch_records WHERE user_id = ? AND date = ? AND segment_index = ? AND kind != ?
    `).get(user.id, targetDate, segmentIndex, kind);
    if (paired) {
      const pairedMs = Date.parse(paired.punched_at);
      if (kind === 'out') {
        assert(now.getTime() >= pairedMs, '签退时间不能早于签到时间', 409);
      } else {
        assert(now.getTime() <= pairedMs, '该时段已签退，请勿倒序补签到，如需调整请提交补签申诉', 409);
      }
    }

    db.prepare(`
      INSERT INTO punch_records(
        id, user_id, group_id, date, segment_index, kind, scheduled_start, scheduled_end,
        punched_at, status, location_id, location_name, workstation_label,
        distance, accuracy, gps_tolerant_used, latitude, longitude, coordinate_system, located_at,
        source, client_ip, client_subnet, network_type, network_anomaly, network_anomaly_reason,
        correction_id, note, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.id, record.user_id, record.group_id, record.date, record.segment_index, record.kind,
      record.scheduled_start, record.scheduled_end, record.punched_at, record.status,
      record.location_id, record.location_name, record.workstation_label,
      record.distance, record.accuracy, record.gps_tolerant_used,
      record.latitude, record.longitude, record.coordinate_system, record.located_at,
      record.source, record.client_ip, record.client_subnet, record.network_type,
      record.network_anomaly, record.network_anomaly_reason,
      record.correction_id, record.note, record.created_at,
    );
    // 正常签退时关闭该段尚未结束的 pending 抽查，避免已签退人员被后续超时误判
    if (kind === 'out') {
      const pendingSpots = db.prepare(`
        SELECT id FROM spot_checks WHERE user_id = ? AND date = ? AND segment_index = ? AND status = 'pending'
      `).all(user.id, targetDate, segmentIndex);
      for (const sp of pendingSpots) {
        db.prepare("UPDATE spot_checks SET status = 'excused', note = '成员已正常签退，自动关闭待办', updated_at = ? WHERE id = ?")
          .run(now.toISOString(), sp.id);
        db.prepare('DELETE FROM kv_meta WHERE key = ?').run('spot-areas:' + sp.id);
      }
    }
    return { preview: false, record };
  });
}

// A manual arrival has no GPS fix. Never silently apply the default rate
// or let a client pick a site outside the scheduled areas.
function correctionArea(areas, selected) {
  if (!areas) return null;
  const area = areas.find(a => a.id === selected) || (!selected && areas.length === 1 ? areas[0] : null);
  assert(area, '请从当天允许的区域中选择实际签到地点', 400);
  return area;
}

export function createCorrectionRequest(db, user, input, now = new Date()) {
  assertObject(input);
  const date = cleanText(input.date, '日期', 20, true);
  assert(validDate(date), '日期格式须为 YYYY-MM-DD');
  const segmentIndex = Number(input.segmentIndex);
  assert(Number.isInteger(segmentIndex) && segmentIndex >= 0, '时段序号无效');
  const kind = input.kind;
  assert(kind === 'in' || kind === 'out', '节点类型应为签到或签退');
  const reasonType = cleanText(input.reasonType, '申诉原因', 40, true);
  assert(Object.hasOwn(CORRECTION_REASONS, reasonType), '请选择有效的申诉原因类型');
  const reasonDetail = cleanText(input.reasonDetail, '详细说明', 500, true);
  const requestedTime = input.requestedTime ? cleanText(input.requestedTime, '补签时间', 10) : '';
  if (requestedTime) timeToMinutes(requestedTime);
  const useCoupon = Boolean(input.useCoupon);

  return withTransaction(db, () => {
    const paid = db.prepare("SELECT id FROM spirit_withdrawals WHERE user_id = ? AND month = ? AND status = 'paid'")
      .get(user.id, date.slice(0, 7));
    assert(!paid, '该月奖励已发放封账，不能再提交补签申诉', 409);

    const ctx = loadScheduleContext(db, [user.id], date, date);
    const daySchedule = resolveUserDaySchedule(user, date, ctx);
    const { recordsMap, correctionsMap } = loadRecordsAndCorrections(db, [user.id], date, date);
    const nodes = evaluateUserDayNodes(user, daySchedule, recordsMap, correctionsMap, now);
    const node = nodes.find(n => n.segmentIndex === segmentIndex && n.kind === kind);
    assert(Boolean(node), '未找到对应的排班节点', 404);
    const area = correctionArea(node.correctionAreas, input.correctionArea);
    if (area) { node.locationId = area.id; node.locationName = area.name; }
    assert(!node.missingLocation && Boolean(node.locationId) && node.locationId !== CAMPUS_ID,
      `尚未绑定有效工作${displayTerms(db, date).site}，无法提交补签申诉`, 409);
    assert(['missing', 'late', 'early'].includes(node.status), '只有缺卡、晚到或提前签退的节点可以提交补签申诉', 409);

    const dupPending = db.prepare(`
      SELECT id FROM correction_requests
      WHERE user_id = ? AND date = ? AND segment_index = ? AND kind = ? AND status = 'pending'
    `).get(user.id, date, segmentIndex, kind);
    assert(!dupPending, '该节点已有待审核的补签申诉，请勿重复提交', 409);

    const id = randomUUID();
    const ts = now.toISOString();
    let finalTime = requestedTime || node.scheduledTime;

    if (useCoupon) {
      // A card restores the scheduled boundary only. Older clients may send
      // a slightly early arrival within the regular check-in window.
      const minutes = timeToMinutes(finalTime);
      const scheduled = timeToMinutes(node.scheduledTime);
      assert(kind === 'in' ? minutes >= scheduled - 60 && minutes <= scheduled : minutes === scheduled,
        '补救卡仅可按该时段排班时间补签，其他时间请提交人工审核', 409);
      finalTime = node.scheduledTime;
      const target = shanghaiTimestampMs(date, finalTime);
      assert(target <= now.getTime(), '不能使用补救卡补签未来时间，请到排班时间后再试', 409);
      const other = nodes.find(n => n.segmentIndex === segmentIndex && n.kind !== kind)?.record;
      if (other) {
        const otherAt = Date.parse(other.punchedAt);
        assert(kind === 'in' ? target < otherAt : target > otherAt, '签到必须早于签退，请提交人工审核', 409);
      }
      const deduct = db.prepare('UPDATE users SET makeup_coupons = makeup_coupons - 1, updated_at = ? WHERE id = ? AND makeup_coupons >= 1').run(ts, user.id);
      assert(deduct.changes === 1, '当前没有可用的「忘签补救卡」（每连续签到满 3 天自动获赠 1 张）', 409);

      db.prepare(`
        INSERT INTO correction_requests(
          id, user_id, date, segment_index, kind, original_status, reason_type, reason_detail,
          requested_time, location_id, location_name, workstation_label, status, used_coupon,
          review_note, reviewed_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', 1, '使用「忘签补救卡」自动核验通过', ?, ?, ?)
      `).run(
        id, user.id, date, segmentIndex, kind, node.status, reasonType, reasonDetail,
        finalTime, node.locationId, node.locationName, node.workstationLabel, ts, ts, ts,
      );

      const seg = daySchedule.segments[segmentIndex];
      const scheduledStart = seg?.start || finalTime || '09:00';
      const scheduledEnd = seg?.end || finalTime || '18:00';
      const punchedAt = `${date}T${finalTime}:00+08:00`;
      const noteText = `忘签补救卡自动补签（原：${statusLabel(node.status, node.kind)}；${CORRECTION_REASONS[reasonType] || reasonType}）`;

      const existing = db.prepare(`
        SELECT id FROM punch_records WHERE user_id = ? AND date = ? AND segment_index = ? AND kind = ?
      `).get(user.id, date, segmentIndex, kind);

      if (existing) {
        db.prepare(`
          UPDATE punch_records SET punched_at = ?, status = 'normal', source = 'coupon_correction', correction_id = ?, note = ?
          WHERE id = ?
        `).run(punchedAt, id, noteText, existing.id);
      } else {
        db.prepare(`
          INSERT INTO punch_records(
            id, user_id, group_id, date, segment_index, kind, scheduled_start, scheduled_end,
            punched_at, status, location_id, location_name, workstation_label,
            source, correction_id, note, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'normal', ?, ?, ?, 'coupon_correction', ?, ?, ?)
        `).run(
          randomUUID(), user.id, user.group_id || '', date, segmentIndex, kind,
          scheduledStart, scheduledEnd, punchedAt,
          node.locationId || seg?.locationId || '', node.locationName || seg?.locationName || '补签地点',
          node.workstationLabel || seg?.workstationLabel || '',
          id, noteText, ts,
        );
      }

      writeAuditLog(db, {
        actorId: user.id,
        actorName: user.name,
        action: 'correction.coupon_auto_approve',
        targetType: 'correction_request',
        targetId: id,
        summary: `${user.name} 使用「忘签补救卡」自动补签 ${date} ${kind === 'in' ? '签到' : '签退'}（免审批）`,
        detail: { userId: user.id, date, segmentIndex, kind, reasonType },
      });

      return db.prepare('SELECT * FROM correction_requests WHERE id = ?').get(id);
    }

    db.prepare(`
      INSERT INTO correction_requests(
        id, user_id, date, segment_index, kind, original_status, reason_type, reason_detail,
        requested_time, location_id, location_name, workstation_label, status, used_coupon, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)
    `).run(
      id, user.id, date, segmentIndex, kind, node.status, reasonType, reasonDetail,
      finalTime, node.locationId, node.locationName, node.workstationLabel, ts, ts,
    );
    return db.prepare('SELECT * FROM correction_requests WHERE id = ?').get(id);
  });
}

export function reviewCorrectionRequest(db, reviewer, requestId, input, now = new Date()) {
  assertObject(input);
  const decision = input.decision;
  assert(decision === 'approved' || decision === 'rejected', '审核结论须为通过或驳回');
  const reviewNote = cleanText(input.reviewNote, '审核意见', 300);

  return withTransaction(db, () => {
    const reqRow = db.prepare('SELECT * FROM correction_requests WHERE id = ?').get(requestId);
    assert(Boolean(reqRow), '补签申诉不存在', 404);
    assert(reqRow.status === 'pending', '该补签申诉已处理', 409);
    if (decision === 'approved') {
      const paid = db.prepare("SELECT id FROM spirit_withdrawals WHERE user_id = ? AND month = ? AND status = 'paid'")
        .get(reqRow.user_id, reqRow.date.slice(0, 7));
      assert(!paid, '该月奖励已发放封账，不能再通过补签申诉', 409);
    }
    if (decision === 'approved' && input.expected !== undefined) {
      assertObject(input.expected);
      const pair = db.prepare('SELECT kind, punched_at, status FROM punch_records WHERE user_id = ? AND date = ? AND segment_index = ?')
        .all(reqRow.user_id, reqRow.date, reqRow.segment_index);
      for (const kind of ['in', 'out']) {
        const record = pair.find(p => p.kind === kind);
        assert(input.expected[kind + 'Time'] === (record?.punched_at ?? null) &&
          input.expected[kind + 'Status'] === (record?.status ?? null),
          '该时段记录已更新，请重新核对后审核', 409);
      }
    }

    const targetUser = db.prepare('SELECT * FROM users WHERE id = ?').get(reqRow.user_id);
    assert(Boolean(targetUser), '申请人不存在', 404);

    const ts = now.toISOString();
    db.prepare(`
      UPDATE correction_requests
      SET status = ?, reviewer_id = ?, review_note = ?, reviewed_at = ?, updated_at = ?
      WHERE id = ?
    `).run(decision, reviewer.userId || null, reviewNote, ts, ts, requestId);

    if (decision === 'approved') {
      const ctx = loadScheduleContext(db, [targetUser.id], reqRow.date, reqRow.date);
      const daySchedule = resolveUserDaySchedule(targetUser, reqRow.date, ctx);
      const seg = daySchedule.segments[reqRow.segment_index];
      const scheduledStart = seg?.start || reqRow.requested_time || '09:00';
      const scheduledEnd = seg?.end || reqRow.requested_time || '18:00';
      const punchTime = reqRow.requested_time || (reqRow.kind === 'in' ? scheduledStart : scheduledEnd);
      const punchedAt = `${reqRow.date}T${punchTime}:00+08:00`;
      validateCorrectionTime(db, targetUser.id, reqRow.date, reqRow.segment_index, reqRow.kind, Date.parse(punchedAt), now, { start: scheduledStart, end: scheduledEnd });

      const existing = db.prepare(`
        SELECT * FROM punch_records WHERE user_id = ? AND date = ? AND segment_index = ? AND kind = ?
      `).get(targetUser.id, reqRow.date, reqRow.segment_index, reqRow.kind);

      const noteText = `补签通过（原：${statusLabel(reqRow.original_status, reqRow.kind)}；${CORRECTION_REASONS[reqRow.reason_type] || reqRow.reason_type}）${reviewNote ? ` · ${reviewNote}` : ''}`;

      if (existing) {
        db.prepare(`
          UPDATE punch_records
          SET punched_at = ?, status = 'normal', source = 'manual_correction', correction_id = ?,
              network_anomaly = 0, network_anomaly_reason = '', note = ?
          WHERE id = ?
        `).run(punchedAt, requestId, noteText, existing.id);
      } else {
        const resolvedLocId = reqRow.location_id || seg?.locationId || '';
        assert(Boolean(resolvedLocId) && resolvedLocId !== CAMPUS_ID, `缺少有效的工作${displayTerms(db, reqRow.date).site}，无法补录记录`, 409);
        db.prepare(`
          INSERT INTO punch_records(
            id, user_id, group_id, date, segment_index, kind, scheduled_start, scheduled_end,
            punched_at, status, location_id, location_name, workstation_label,
            source, correction_id, note, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'normal', ?, ?, ?, 'manual_correction', ?, ?, ?)
        `).run(
          randomUUID(), targetUser.id, targetUser.group_id || '', reqRow.date, reqRow.segment_index, reqRow.kind,
          scheduledStart, scheduledEnd, punchedAt,
          resolvedLocId, reqRow.location_name || seg?.locationName || '补签地点',
          reqRow.workstation_label || seg?.workstationLabel || '',
          requestId, noteText, ts,
        );
      }
    }

    writeAuditLog(db, {
      actorId: reviewer.userId,
      actorName: reviewer.name,
      action: decision === 'approved' ? 'correction.approve' : 'correction.reject',
      targetType: 'correction_request',
      targetId: requestId,
      summary: `${decision === 'approved' ? '通过' : '驳回'} ${targetUser.name} ${reqRow.date} ${reqRow.kind === 'in' ? '签到' : '签退'}补签申诉`,
      detail: { userId: targetUser.id, date: reqRow.date, segmentIndex: reqRow.segment_index, kind: reqRow.kind, reviewNote },
    });

    return db.prepare('SELECT * FROM correction_requests WHERE id = ?').get(requestId);
  });
}

export function correctionOptions(db, user, date, now) {
  assert(validDate(date), '日期格式须为 YYYY-MM-DD');
  const ctx = loadScheduleContext(db, [user.id], date, date);
  const { recordsMap, correctionsMap } = loadRecordsAndCorrections(db, [user.id], date, date);
  return evaluateUserDayNodes(user, resolveUserDaySchedule(user, date, ctx), recordsMap, correctionsMap, now)
    .map(n => ({
      segmentIndex: n.segmentIndex, kind: n.kind, start: n.scheduledStart, end: n.scheduledEnd,
      location: n.locationName, correctionAreas: n.correctionAreas, status: n.status, punchedAt: n.record?.punchedAt || null,
      scheduledTime: n.scheduledTime,
    }));
}

function validateCorrectionTime(db, userId, date, index, kind, at, now, shiftBounds = null) {
  assert(Number.isFinite(at) && at <= now.getTime(), '不能补录未来时间', 409);
  if (shiftBounds?.start && shiftBounds?.end) {
    const minAllowed = shanghaiTimestampMs(date, shiftBounds.start) - 120 * 60_000;
    const maxAllowed = shanghaiTimestampMs(date, shiftBounds.end) + 180 * 60_000;
    assert(at >= minAllowed && at <= maxAllowed, `补签时间偏离本段排班（${shiftBounds.start}–${shiftBounds.end}）过大，请核对后重试`, 400);
  }
  const other = db.prepare('SELECT punched_at FROM punch_records WHERE user_id = ? AND date = ? AND segment_index = ? AND kind != ?')
    .get(userId, date, index, kind);
  if (other) {
    const pairedAt = Date.parse(other.punched_at);
    assert(kind === 'in' ? at < pairedAt : at > pairedAt, '签到必须早于签退，请核对时间', 409);
  }
}

export function adminDirectCorrect(db, actor, input, now = new Date()) {
  assertObject(input);
  const userId = cleanText(input.userId, '成员', 100, true);
  const date = cleanText(input.date, '日期', 20, true);
  assert(validDate(date), '日期格式须为 YYYY-MM-DD');
  const segmentIndex = Number(input.segmentIndex);
  assert(Number.isInteger(segmentIndex) && segmentIndex >= 0, '时段序号无效');
  const kind = input.kind;
  assert(kind === 'in' || kind === 'out', '节点类型无效');
  const targetStatus = input.status || 'normal';
  assert(['normal', 'late', 'early'].includes(targetStatus), '目标状态无效');
  const note = cleanText(input.note, '修正说明', 300, true);

  return withTransaction(db, () => {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    assert(Boolean(user), '成员不存在', 404);

    assert(kind === 'in' ? targetStatus !== 'early' : targetStatus !== 'late', '节点类型与修正状态不匹配');
    const option = correctionOptions(db, user, date, now).find(n => n.segmentIndex === segmentIndex && n.kind === kind);
    assert(option, '该日期时段不存在排班', 404);
    const existing = db.prepare(`
      SELECT id, punched_at, status FROM punch_records WHERE user_id = ? AND date = ? AND segment_index = ? AND kind = ?
    `).get(user.id, date, segmentIndex, kind);
    if (input.expected !== undefined) {
      const expected = input.expected;
      assert(expected && ['start','end','status','punchedAt','location'].every(k => expected[k] === option[k]),
        '该节点已变化，请刷新后重新核对', 409);
    }
    const ts = now.toISOString();
    const editingTime = input.time != null && input.time !== '';
    if (editingTime) timeToMinutes(input.time);
    const punchedAt = !editingTime && existing ? existing.punched_at
      : `${date}T${input.time || option.scheduledTime}:00+08:00`;
    validateCorrectionTime(db, userId, date, segmentIndex, kind, Date.parse(punchedAt), now, { start: option.start, end: option.end });
    if (existing) {
      db.prepare(`
        UPDATE punch_records SET punched_at = ?, status = ?, source = 'manual_correction',
          network_anomaly = 0, network_anomaly_reason = '', note = ? WHERE id = ?
      `).run(punchedAt, targetStatus, `管理员修正：${note}`, existing.id);
    } else {
      const ctx = loadScheduleContext(db, [user.id], date, date);
      const seg = resolveUserDaySchedule(user, date, ctx).segments[segmentIndex];
      const area = correctionArea(option.correctionAreas, input.correctionArea);
      assert(seg && seg.start === option.start && seg.end === option.end, '排班已变化，请刷新后核对', 409);
      const resolvedLocId = area?.id || seg.locationId || '';
      assert(Boolean(resolvedLocId) && resolvedLocId !== CAMPUS_ID, `该成员尚未绑定有效工作${displayTerms(db, date).site}，无法人工补录`, 409);
      db.prepare(`
        INSERT INTO punch_records(
          id, user_id, group_id, date, segment_index, kind, scheduled_start, scheduled_end,
          punched_at, status, location_id, location_name, workstation_label,
          source, note, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual_correction', ?, ?)
      `).run(
        randomUUID(), user.id, user.group_id || '', date, segmentIndex, kind,
        seg.start, seg.end, punchedAt, targetStatus,
        resolvedLocId, area?.name || seg.locationName || '排班地点', seg.workstationLabel || '',
        `管理员补录：${note}`, ts,
      );
    }

    writeAuditLog(db, {
      actorId: actor.userId,
      actorName: actor.name,
      action: 'attendance.manual_correct',
      targetType: 'punch_record',
      targetId: `${user.id}:${date}:${segmentIndex}:${kind}`,
      summary: `管理员人工修正 ${user.name} ${date} ${kind === 'in' ? '签到' : '签退'} 为 ${STATUS_LABELS[targetStatus]}`,
      detail: { userId, date, segmentIndex, kind, targetStatus, note,
        previousStatus: option.status, previousTime: option.punchedAt, punchedAt },
    });

    return { ok: true, previousStatus: option.status, previousTime: option.punchedAt, punchedAt };
  });
}

export function buildAttendanceReport(db, users, { from, to, locationId = '', status = '', search = '' }, now = new Date()) {
  const dates = enumerateDates(from, to);
  const userIds = users.map(u => u.id);
  const ctx = loadScheduleContext(db, userIds, from, to);
  const { recordsMap, correctionsMap } = loadRecordsAndCorrections(db, userIds, from, to);
  const voidedSegs = getVoidedSegmentKeys(db, userIds, from, to);

  const byUserMap = new Map();
  const byLocationMap = new Map();
  const allNodes = [];
  const anomalies = [];

  const blankCounts = () => ({
    expected: 0,
    normal: 0,
    late: 0,
    early: 0,
    missing: 0,
    pending: 0,
    onLeave: 0,
    inClass: 0,
    corrected: 0,
    tolerantPunches: 0,
  });

  const totals = {
    ...blankCounts(),
    totalUsers: 0,
    exemptUsers: 0,
    totalHours: 0,
    totalEffectiveHours: 0,
    totalRewardRaw: 0,
    workEggs: 0,
    bonusEggs: 0,
    networkAnomalies: 0,
    eggs: 0,
    eggLabel: '0',
    eggDecimal: 0,
    rewardRmb: 0,
    fullDays: 0,
    partialDays: 0,
    qualifiedDays: 0,
    eggUnitRmb: EGG_UNIT_RMB,
  };

  // Preload spot-check bonus stones in [from, to] (filtered by locationId when scoped)
  const bonusByUser = new Map();
  if (userIds.length > 0) {
    const ph = userIds.map(() => '?').join(',');
    const bRows = db.prepare(`
      SELECT user_id, COALESCE(SUM(bonus_eggs), 0) AS total
      FROM spot_checks
      WHERE user_id IN (${ph}) AND date >= ? AND date <= ? AND status IN ('passed', 'excused')
        ${locationId ? 'AND location_id = ?' : ''}
      GROUP BY user_id
    `).all(...userIds, from, to, ...(locationId ? [locationId] : []));
    for (const r of bRows) bonusByUser.set(r.user_id, Math.round(Number(r.total || 0) * 100) / 100);
  }

  const query = search.trim().toLowerCase();
  const matches = (...fields) => fields.some(v => v && String(v).toLowerCase().includes(query));
  for (const user of users) {
    const userWs = ctx.workstationsByUser.get(user.id) || [];
    const primaryWs = userWs.find(w => w.is_primary) || userWs[0] || null;
    const primaryLoc = primaryWs ? ctx.locationsById.get(primaryWs.location_id) : null;
    const primaryWorkstationLabel = primaryWs
      ? [formatPrefixedSeatCode(primaryLoc?.seat_prefix, primaryWs.code), primaryWs.building_room].filter(Boolean).join(' · ') : '';
    const nodesForDate = date => evaluateUserDayNodes(user, resolveUserDaySchedule(user, date, ctx), recordsMap, correctionsMap, now);
    // Match members only within the caller's authorized scope, including desks
    // recorded before a move. Page, CSV and totals share this exact population.
    if (query && !matches(user.name, user.employee_no, user.research_group, user.advisor_name,
      user.department_path, user.job_title, primaryLoc?.short_name, primaryLoc?.name, primaryWorkstationLabel)
      && !dates.some(date => nodesForDate(date).some(n => (!locationId || n.locationId === locationId)
        && matches(n.locationName, n.locationShortName, n.workstationLabel)))) continue;
    totals.totalUsers++;

    const effectiveExempt = isEffectivelyExempt(user, ctx.groupsById);
    if (effectiveExempt) totals.exemptUsers++;

    const uSummary = {
      userId: user.id,
      name: user.name,
      employeeNo: user.employee_no || '',
      avatarUrl: user.avatar_url || '',
      memberType: user.member_type || 'phd',
      departmentPath: user.department_path || '',
      researchGroup: user.research_group || '',
      advisorName: user.advisor_name || '',
      groupId: user.group_id || '',
      exemptAttendance: effectiveExempt,
      exemptReason: user.exempt_reason || (effectiveExempt ? '教师组免签' : ''),
      primaryLocationId: primaryWs?.location_id || '',
      primaryLocationName: primaryLoc?.short_name || primaryLoc?.name || '',
      primaryEggUnitRmb: Number(primaryLoc?.egg_unit_rmb ?? EGG_UNIT_RMB),
      fullHourTargets: [],
      primaryWorkstationLabel,
      ...blankCounts(),
      attendanceRate: null,
      totalHours: 0,
      totalEffectiveHours: 0,
      totalRewardRaw: 0,
      networkAnomalies: 0,
      eggs: 0,
      eggLabel: '0',
      eggDecimal: 0,
      rewardRmb: 0,
      fullDays: 0,
      partialDays: 0,
      qualifiedDays: 0,
    };

    for (const date of dates) {
      const dayNodes = nodesForDate(date);
      const scopedDayNodes = locationId ? dayNodes.filter(n => n.locationId === locationId) : dayNodes;
      const dayEgg = computeDayEggStats(dayNodes, { date, now, voidedSegs, locationId });
      for (const h of dayEgg.fullHourTargets) {
        if (!uSummary.fullHourTargets.includes(h)) uSummary.fullHourTargets.push(h);
      }
      uSummary.totalHours += dayEgg.hours;
      uSummary.totalEffectiveHours += dayEgg.effectiveHours;
      uSummary.totalRewardRaw += dayEgg.rewardRmbRaw;
      if (dayEgg.tier === 'full') uSummary.fullDays++;
      else if (dayEgg.tier === 'partial') uSummary.partialDays++;

      for (const node of scopedDayNodes) {

        const locKey = node.locationId || '__unbound__';
        if (!byLocationMap.has(locKey)) {
          byLocationMap.set(locKey, {
            locationId: node.locationId,
            locationName: locKey === CAMPUS_ID ? '校内日班 · 未核验位置' : node.locationName,
            locationShortName: locKey === CAMPUS_ID ? '校内日班' : node.locationShortName,
            locationColor: node.locationColor,
            ...blankCounts(),
            attendanceRate: null,
          });
        }
        const locBucket = byLocationMap.get(locKey);
        const isCorrected = node.record?.source === 'manual_correction' || node.record?.source === 'coupon_correction';
        const isTolerant = Boolean(node.record?.gpsTolerantUsed);

        const bump = bucket => {
          if (node.status === 'on_leave') { bucket.onLeave++; return; }
          if (node.status === 'in_class') { bucket.inClass++; return; }
          bucket.expected++;
          if (node.status === 'normal') bucket.normal++;
          else if (node.status === 'late') bucket.late++;
          else if (node.status === 'early') bucket.early++;
          else if (node.status === 'missing') bucket.missing++;
          else if (node.status === 'pending') bucket.pending++;
          if (isCorrected) bucket.corrected++;
          if (isTolerant) bucket.tolerantPunches++;
        };

        bump(totals);
        bump(uSummary);
        bump(locBucket);

        if (!status || node.status === status) allNodes.push(node);
        if (node.record?.networkAnomaly) {
          uSummary.networkAnomalies++;
          totals.networkAnomalies++;
        }
        if (['missing', 'late', 'early'].includes(node.status) || isCorrected || node.record?.networkAnomaly) {
          if (!status || node.status === status) anomalies.push(node);
        }
      }
    }

    const finished = uSummary.normal + uSummary.late + uSummary.early + uSummary.missing;
    uSummary.attendanceRate = finished > 0 ? Math.round(((uSummary.normal + uSummary.late + uSummary.early) / finished) * 1000) / 10 : null;
    uSummary.totalHours = Math.round(uSummary.totalHours * 100) / 100;
    uSummary.fullHourTargets.sort((a,b) => a-b);
    uSummary.qualifiedDays = uSummary.fullDays + uSummary.partialDays;
    uSummary.workEggs = Math.round(uSummary.totalRewardRaw * 100) / 100;
    uSummary.bonusEggs = bonusByUser.get(user.id) || 0;
    uSummary.eggs = Math.round((uSummary.workEggs + uSummary.bonusEggs) * 100) / 100;
    uSummary.eggLabel = formatEggCount(uSummary.eggs);
    uSummary.eggDecimal = uSummary.eggs;
    uSummary.rewardRmb = uSummary.eggs;

    totals.totalHours += uSummary.totalHours;
    totals.totalEffectiveHours += uSummary.totalEffectiveHours;
    totals.totalRewardRaw += uSummary.totalRewardRaw;
    totals.workEggs += uSummary.workEggs;
    totals.bonusEggs += uSummary.bonusEggs;
    totals.fullDays += uSummary.fullDays;
    totals.partialDays += uSummary.partialDays;
    totals.qualifiedDays += uSummary.qualifiedDays;
    byUserMap.set(user.id, uSummary);
  }

  for (const loc of byLocationMap.values()) {
    const finished = loc.normal + loc.late + loc.early + loc.missing;
    loc.attendanceRate = finished > 0 ? Math.round(((loc.normal + loc.late + loc.early) / finished) * 1000) / 10 : null;
  }
  const totalFinished = totals.normal + totals.late + totals.early + totals.missing;
  totals.attendanceRate = totalFinished > 0 ? Math.round(((totals.normal + totals.late + totals.early) / totalFinished) * 1000) / 10 : null;
  totals.totalHours = Math.round(totals.totalHours * 100) / 100;
  totals.workEggs = Math.round(totals.workEggs * 100) / 100;
  totals.bonusEggs = Math.round(totals.bonusEggs * 100) / 100;
  totals.eggs = Math.round((totals.workEggs + totals.bonusEggs) * 100) / 100;
  totals.eggLabel = formatEggCount(totals.eggs);
  totals.eggDecimal = totals.eggs;
  totals.rewardRmb = totals.eggs;

  const priority = { missing: 0, late: 1, early: 2, normal: 3 };
  anomalies.sort((a, b) => b.date.localeCompare(a.date) || (priority[a.status] ?? 9) - (priority[b.status] ?? 9) || a.userName.localeCompare(b.userName, 'zh-CN'));
  allNodes.sort((a, b) => b.date.localeCompare(a.date) || a.scheduledTime.localeCompare(b.scheduledTime) || a.userName.localeCompare(b.userName, 'zh-CN'));

  const byUser = [...byUserMap.values()].sort((a, b) => b.missing - a.missing || (b.late + b.early) - (a.late + a.early) || a.name.localeCompare(b.name, 'zh-CN'));
  const byLocation = [...byLocationMap.values()].sort((a, b) => b.expected - a.expected);

  return {
    from,
    to,
    generatedAt: now.toISOString(),
    totals,
    byLocation,
    byUser,
    anomalies,
    nodes: allNodes,
  };
}

export function buildDashboard(db, visibleUsers, now = new Date()) {
  const today = clockParts(now).date;
  const report = buildAttendanceReport(db, visibleUsers, { from: today, to: today }, now);

  const visibleIds = new Set(visibleUsers.map(u => u.id));
  const groupsObjMap = new Map(db.prepare('SELECT id, name FROM attendance_groups').all().map(g => [g.id, g]));
  const groupsMap = new Map([...groupsObjMap.entries()].map(([id, g]) => [id, g.name]));
  const userNodesMap = new Map();
  for (const n of report.nodes) {
    if (!userNodesMap.has(n.userId)) userNodesMap.set(n.userId, []);
    userNodesMap.get(n.userId).push(n);
  }
  const campusCtx = loadScheduleContext(db, [...visibleIds], today, today);
  const areaUsers = new Set(visibleUsers.filter(u =>
    userNodesMap.get(u.id)?.some(n => n.campusArea) ||
    (!userNodesMap.get(u.id)?.length && !campusCtx.workstationsByUser.has(u.id) && hasCampusRule(u, today, campusCtx))
  ).map(u => u.id));
  const byUserSummaryMap = new Map(report.byUser.map(u => [u.userId, u]));
  const wsAssignedSet = new Set(
    db.prepare('SELECT DISTINCT user_id FROM workstation_assignments').all().map(r => r.user_id),
  );

  const voidedSegs = getVoidedSegmentKeys(db, visibleUsers.map(u => u.id), today, today);
  const memberRoster = visibleUsers.map(u => {
    const uSum = byUserSummaryMap.get(u.id);
    const uNodes = userNodesMap.get(u.id) || [];
    const dayEgg = computeDayEggStats(uNodes, { date: today, now, voidedSegs });
    const last = latestPunch(uNodes);
    const latestPunchAt = last?.record?.punchedAt || null;

    // Determine real-time presence status
    let todayStatus = 'rest';
    let todayStatusLabel = '今日无排班';
    const hasMissing = uNodes.some(n => n.status === 'missing');
    const hasLateOrEarly = uNodes.some(n => n.status === 'late' || n.status === 'early');
    const hasInWithoutOut = last?.kind === 'in'
      && !voidedSegs.has(`${u.id}:${today}:${last.segmentIndex}`)
      && clockParts(now).minutes <= timeToMinutes(last.scheduledEnd) + 120
      && (!last.campusDay || clockParts(now).minutes <= (timeToMinutes(last.scheduledEnd) === DAY_END ? DAY_END + 30 : DAY_END));
    const hasAnyPunch = Boolean(last);
    const allDone = uNodes.length > 0 && uNodes.every(n => n.record || ['on_leave', 'in_class'].includes(n.status));
    const allClass = uNodes.length > 0 && uNodes.every(n => n.status === 'in_class');
    const allLeave = uNodes.length > 0 && uNodes.every(n => n.status === 'on_leave');
    const allExcused = uNodes.length > 0 && uNodes.every(n => ['on_leave', 'in_class'].includes(n.status));

    const effExempt = isEffectivelyExempt(u, groupsObjMap);
    if (effExempt) {
      todayStatus = 'exempt';
      todayStatusLabel = '免签';
    } else if (uNodes.length === 0) {
      todayStatus = 'rest';
      todayStatusLabel = '今日无排班';
    } else if (hasMissing) {
      todayStatus = 'missing';
      const kinds = new Set(uNodes.filter(n => n.status === 'missing').map(n => n.kind));
      const label = kinds.size > 1 ? '有缺卡' : kinds.has('out') ? '未签退' : '未签到';
      todayStatusLabel = hasInWithoutOut ? `${last.campusArea ? '已签到' : '在岗'} · ${label}` : label;
    } else if (hasInWithoutOut) {
      todayStatus = hasLateOrEarly ? 'late' : 'online';
      todayStatusLabel = last.campusArea
        ? (last.status === 'late' ? '晚到签到' : hasLateOrEarly ? '已签到 · 曾有异常' : '已签到')
        : last.status === 'late' ? '晚到在岗' : hasLateOrEarly ? '在岗 · 曾有异常' : '在岗中';
    } else if (hasLateOrEarly) {
      todayStatus = 'late';
      todayStatusLabel = '晚到/提前签退';
    } else if (allClass) {
      todayStatus = 'in_class';
      todayStatusLabel = '上课中';
    } else if (allLeave) {
      todayStatus = 'on_leave';
      todayStatusLabel = '已请假';
    } else if (allExcused) {
      todayStatus = 'on_leave';
      todayStatusLabel = '请假/上课';
    } else if (allDone || hasAnyPunch) {
      todayStatus = 'signed_out';
      todayStatusLabel = allDone ? '今日已完成' : '已签退';
    } else {
      todayStatus = 'pending';
      todayStatusLabel = '待签到';
    }

    return {
      userId: u.id,
      name: u.name,
      employeeNo: u.employee_no || '',
      memberType: u.member_type || 'phd',
      groupId: u.group_id || '',
      groupName: u.group_id ? (groupsMap.get(u.group_id) || '') : '未分组',
      isOnline: hasInWithoutOut && !effExempt,
      researchGroup: u.research_group || '',
      exemptAttendance: effExempt,
      hasWorkstation: wsAssignedSet.has(u.id),
      campusArea: areaUsers.has(u.id),
      lastArea: last?.campusArea && last.locationId !== CAMPUS_ID && last.record?.distance != null ? last.locationName : '',
      primaryLocationId: uSum?.primaryLocationId || '',
      primaryLocationName: uSum?.primaryLocationName || '',
      primaryWorkstationLabel: uSum?.primaryWorkstationLabel || '',
      todayStatus,
      todayStatusLabel,
      latestPunchAt,
      todayHours: dayEgg.hours,
      ongoingHours: dayEgg.ongoingHours,
      focusStatus: u.focus_status_date === today ? (u.focus_status || '') : '',
    };
  });

  const rosterOrder = { missing: 0, late: 1, online: 2, pending: 3, signed_out: 4, in_class: 4, on_leave: 4, rest: 5, exempt: 6 };
  memberRoster.sort((a, b) => (rosterOrder[a.todayStatus] ?? 9) - (rosterOrder[b.todayStatus] ?? 9) || a.name.localeCompare(b.name, 'zh-CN'));

  const rosterSummary = {
    total: memberRoster.length,
    online: memberRoster.filter(m => m.isOnline).length,
    missing: memberRoster.filter(m => m.todayStatus === 'missing').length,
    late: memberRoster.filter(m => m.todayStatus === 'late').length,
    pending: memberRoster.filter(m => m.todayStatus === 'pending').length,
    excused: memberRoster.filter(m => m.todayStatus === 'in_class' || m.todayStatus === 'on_leave').length,
    unboundCount: memberRoster.filter(m => !m.hasWorkstation && !m.campusArea && !m.exemptAttendance && m.memberType !== 'teacher').length,
  };

  const pendingCorrections = db.prepare(`
    SELECT c.*, u.name AS user_name, u.employee_no, u.member_type
    FROM correction_requests c
    JOIN users u ON u.id = c.user_id
    WHERE c.status = 'pending'
    ORDER BY c.created_at DESC
  `).all().filter(c => visibleIds.has(c.user_id));

  const unreachableUsers = visibleUsers
    .filter(u => u.app_reachable === 'out_of_scope')
    .map(u => ({ id: u.id, name: u.name, departmentPath: u.department_path }));

  const groupAdminUserIds = new Set(
    db.prepare('SELECT DISTINCT user_id FROM group_admins').all().map(r => r.user_id),
  );
  const teacherGroupIds = new Set(
    db.prepare('SELECT id, name FROM attendance_groups').all()
      .filter(g => /教师|老师/.test(g.name || ''))
      .map(g => g.id),
  );
  const unboundWorkstationUsers = visibleUsers
    .filter(u =>
      !u.exempt_attendance
      && u.member_type !== 'teacher'
      && u.role !== 'org_admin'
      && u.role !== 'group_admin'
      && !groupAdminUserIds.has(u.id)
      && !(u.group_id && teacherGroupIds.has(u.group_id)),
    )
    .filter(u => !wsAssignedSet.has(u.id) && !areaUsers.has(u.id))
    .map(u => ({ id: u.id, name: u.name }));

  const unmatchedApprovals = db.prepare(`
    SELECT COUNT(*) AS c FROM approval_requests WHERE user_id IS NULL
  `).get().c;

  const siteCards = report.byLocation.map(loc => {
    const locNodes = report.nodes.filter(n => (n.locationId || '__unbound__') === (loc.locationId || '__unbound__'));
    return {
      ...loc,
      attentionList: locNodes
        .filter(n => ['missing', 'late', 'early'].includes(n.status))
        .map(n => ({
          userId: n.userId,
          userName: n.userName,
          employeeNo: n.employeeNo,
          memberType: n.memberType,
          workstationLabel: n.workstationLabel,
          campusArea: n.campusArea,
          scheduledTime: n.scheduledTime,
          kind: n.kind,
          status: n.status,
          punchedAt: n.record?.punchedAt || null,
        })),
    };
  });

  return {
    today,
    generatedAt: now.toISOString(),
    totals: report.totals,
    rosterSummary,
    memberRoster,
    siteCards,
    todayAnomalies: report.anomalies,
    pendingCorrectionsCount: pendingCorrections.length,
    pendingCorrections: pendingCorrections.slice(0, 10),
    alerts: {
      unreachableUsers,
      unboundWorkstationUsers,
      unmatchedApprovals,
    },
  };
}

export function csvCell(value) {
  let text = String(value ?? '');
  if (/^[\s]*[=+@-]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

export function formatReportCsv(report, { site = '基地' } = {}) {
  const header = [
    '日期', '姓名', '工号', '身份', '课题组', '指导教师',
    '班次时段', '节点', site === '基地' ? '基地/地点' : site, '工位编号',
    '状态', '实际时间', '距中心(米)', '精度(米)', '室内宽容', '网络出口/类型', '网络异常', '来源/备注',
  ];
  const rows = [header];
  for (const n of report.nodes) {
    const punchedAtStr = n.record?.punchedAt
      ? new Date(n.record.punchedAt).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' })
      : '';
    const remark = n.record?.note
      || (n.onLeave ? '飞书请假审批通过免签'
        : n.inClass ? `上课中：${(n.courses || []).map(c => `${c.courseName}${c.classroom ? `(${c.classroom})` : ''}`).join('、')}`
          : '');
    const netLabel = n.record?.clientSubnet
      ? `${n.record.clientSubnet}${n.record.networkType ? ` (${n.record.networkType})` : ''}`
      : '';
    rows.push([
      n.date,
      n.userName,
      n.employeeNo,
      MEMBER_TYPE_LABELS[n.memberType] || n.memberType,
      n.researchGroup,
      n.advisorName,
      `${n.scheduledStart}-${n.scheduledEnd}`,
      n.kind === 'in' ? '签到' : '签退',
      n.locationName,
      n.workstationLabel || (n.campusArea ? '校内日班' : '未指定工位'),
      statusLabel(n.status, n.kind),
      punchedAtStr,
      n.record?.distance ?? '',
      n.record?.accuracy ?? '',
      n.record?.gpsTolerantUsed ? '是' : n.record ? '否' : '',
      netLabel,
      n.record?.networkAnomaly ? (n.record.networkAnomalyReason || '异常') : n.record ? '正常' : '',
      remark,
    ]);
  }
  return '\ufeff' + rows.map(row => row.map(csvCell).join(',')).join('\r\n');
}

export function formatEggsCsv(report, { site = '基地', reward = '灵石' } = {}) {
  const header = [
    '姓名', '工号', '身份', '课题组', '指导教师', `主${site}/工位`, `主${site}日上限(${reward}/天)`, '满额时长(小时)',
    '统计区间', '累计工时(小时)', '网络异常次数', '满额天数', '超过2小时按比例天数',
    `有效得${reward}天数`, `工时${reward}`, `签到彩蛋${reward}`, `合计${reward}`,
  ];
  const rangeLabel = `${report.from} ~ ${report.to}`;
  const rows = [header];
  for (const u of report.byUser) {
    rows.push([
      u.name,
      u.employeeNo,
      MEMBER_TYPE_LABELS[u.memberType] || u.memberType,
      u.researchGroup,
      u.advisorName,
      [u.primaryLocationName, u.primaryWorkstationLabel].filter(Boolean).join(' · '),
      u.primaryLocationId ? u.primaryEggUnitRmb ?? EGG_UNIT_RMB : '',
      u.fullHourTargets?.join('、') || '',
      rangeLabel,
      u.totalHours.toFixed(2),
      u.networkAnomalies || 0,
      u.fullDays,
      u.partialDays,
      u.qualifiedDays,
      Number(u.workEggs || 0).toFixed(2),
      Number(u.bonusEggs || 0).toFixed(2),
      u.eggDecimal.toFixed(2),
    ]);
  }
  rows.push([
    '合计', '', '', '', '', '', '', '',
    rangeLabel,
    report.totals.totalHours.toFixed(2),
    report.totals.networkAnomalies || 0,
    report.totals.fullDays,
    report.totals.partialDays,
    report.totals.qualifiedDays,
    Number(report.totals.workEggs || 0).toFixed(2),
    Number(report.totals.bonusEggs || 0).toFixed(2),
    report.totals.eggDecimal.toFixed(2),
  ]);
  return '\ufeff' + rows.map(row => row.map(csvCell).join(',')).join('\r\n');
}
