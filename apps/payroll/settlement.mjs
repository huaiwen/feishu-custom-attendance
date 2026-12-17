import { randomUUID } from 'node:crypto';
import { withTransaction, writeAuditLog } from '../../src/db/index.mjs';
import {
  buildUserMonthlyCalendar,
  csvCell,
  MEMBER_TYPE_LABELS,
  EGG_UNIT_RMB,
} from '../../src/services/attendance.mjs';
import { assert, cleanText } from '../../src/services/errors.mjs';
import { clockParts } from '../../src/services/geo.mjs';
import { displayTerms } from '../../src/services/terms.mjs';

export function getNextMonthStartStr(yyyyMm) {
  const [y, m] = yyyyMm.split('-').map(Number);
  const d = new Date(Date.UTC(y, m, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

export function computeUserMonthSettlement(db, user, monthStr, now = new Date(), calendar = null) {
  const today = clockParts(now).date;
  const currentMonth = today.slice(0, 7);
  assert(
    typeof monthStr === 'string' && /^(20[2-9]\d|2100)-(0[1-9]|1[0-2])$/.test(monthStr),
    '月份格式须为 YYYY-MM',
  );
  const { summary } = calendar || buildUserMonthlyCalendar(db, user, monthStr, now);
  const { workEggs: workStones, bonusEggs: bonusStones, eggs: totalStones } = summary;

  const existing = db
    .prepare('SELECT * FROM spirit_withdrawals WHERE user_id = ? AND month = ?')
    .get(user.id, monthStr);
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
    requestedStones: existing?.status === 'requested' ? existing.total_stones : null,
    difference: existing ? Math.round((totalStones - existing.total_stones) * 100) / 100 : 0,
    status,
    canRequest: isCompletedMonth && !existing && totalStones > 0,
    availableFrom: getNextMonthStartStr(monthStr),
    requestedAt: existing?.requested_at || null,
    paidAt: existing?.paid_at || null,
    note: existing?.note || '',
  };
}

export function requestMonthlyWithdrawal(db, user, monthStr, now = new Date(), expectedAmount) {
  const month = cleanText(monthStr, '领取月份', 10, true);
  assert(/^\d{4}-(0[1-9]|1[0-2])$/.test(month), '月份格式须为 YYYY-MM');
  const yr = Number(month.slice(0, 4));
  assert(yr >= 2020 && yr <= 2100, '领取年份超出有效范围');
  const today = clockParts(now).date;
  const { reward } = displayTerms(db, month);
  const currentMonth = today.slice(0, 7);
  assert(
    month < currentMonth,
    `${month} 尚未结束，请于下月初（${getNextMonthStartStr(month)}）起申请领取${reward}`,
    409,
  );

  return withTransaction(db, () => {
    const existing = db
      .prepare('SELECT * FROM spirit_withdrawals WHERE user_id = ? AND month = ?')
      .get(user.id, month);
    if (existing) {
      return computeUserMonthSettlement(db, user, month, now);
    }
    const calc = computeUserMonthSettlement(db, user, month, now);
    assert(calc.totalStones > 0, `${month} 没有可领取的${reward}余额`, 409);

    assert(
      expectedAmount === undefined || expectedAmount === calc.totalStones,
      '金额已变化，请刷新后核对',
      409,
    );
    const id = randomUUID();
    const ts = now.toISOString();
    db.prepare(
      `
      INSERT INTO spirit_withdrawals(
        id, user_id, month, work_stones, bonus_stones, total_stones, amount_rmb,
        status, note, requested_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'requested', '', ?, ?)
    `,
    ).run(id, user.id, month, calc.workStones, calc.bonusStones, calc.totalStones, calc.totalStones, ts, ts);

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

export function markWithdrawalPaid(
  db,
  actor,
  { userId, month, note = '', expectedAmount },
  now = new Date(),
) {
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
    const existing = db
      .prepare('SELECT * FROM spirit_withdrawals WHERE user_id = ? AND month = ?')
      .get(uid, m);
    assert(existing?.status !== 'paid', '该月已发放，不能重复标记', 409);
    const calc = computeUserMonthSettlement(db, user, m, now);
    const amount = calc.totalStones;
    assert(amount > 0, `${user.name} 在 ${m} 无可发放${reward}`, 409);
    const confirmed = expectedAmount === undefined ? existing?.total_stones : expectedAmount;
    assert(
      confirmed === undefined || confirmed === amount,
      `应发金额已变化，当前应发 ${amount} ${reward}，请刷新后重新核对`,
      409,
    );
    let targetId;
    if (existing) {
      targetId = existing.id;
      const upd = db
        .prepare(
          `
        UPDATE spirit_withdrawals SET status = 'paid', paid_by = ?, paid_at = ?, note = ?, updated_at = ?,
          work_stones = ?, bonus_stones = ?, total_stones = ?, amount_rmb = ?
        WHERE id = ? AND status = 'requested'
      `,
        )
        .run(
          actor.userId || null,
          ts,
          cleanNote || existing.note,
          ts,
          calc.workStones,
          calc.bonusStones,
          amount,
          amount,
          existing.id,
        );
      assert(upd.changes === 1, '该月领取状态已变化，请刷新后重试', 409);
    } else {
      targetId = randomUUID();
      db.prepare(
        `
        INSERT INTO spirit_withdrawals(
          id, user_id, month, work_stones, bonus_stones, total_stones, amount_rmb,
          status, note, requested_at, paid_by, paid_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'paid', ?, ?, ?, ?, ?)
      `,
      ).run(
        targetId,
        uid,
        m,
        calc.workStones,
        calc.bonusStones,
        calc.totalStones,
        calc.totalStones,
        cleanNote,
        ts,
        actor.userId || null,
        ts,
        ts,
      );
    }

    writeAuditLog(db, {
      actorId: actor.userId,
      actorName: actor.name,
      action: 'withdrawal.paid',
      targetType: 'spirit_withdrawal',
      targetId,
      summary: `标记已发放 ${user.name} ${m} ${reward}领取：${amount} ${reward}`,
      detail: {
        requestedStones: existing?.total_stones ?? null,
        paidStones: amount,
        difference: calc.difference,
      },
    });

    return computeUserMonthSettlement(db, user, m, now);
  });
}

export function formatEggsCsv(report, { site = '基地', reward = '灵石' } = {}) {
  const header = [
    '姓名',
    '工号',
    '身份',
    '课题组',
    '指导教师',
    `主${site}/工位`,
    `主${site}日上限(${reward}/天)`,
    '满额时长(小时)',
    '统计区间',
    '累计工时(小时)',
    '网络异常次数',
    '满额天数',
    '超过2小时按比例天数',
    `有效得${reward}天数`,
    `工时${reward}`,
    `签到彩蛋${reward}`,
    `合计${reward}`,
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
      u.primaryLocationId ? (u.primaryEggUnitRmb ?? EGG_UNIT_RMB) : '',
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
    '合计',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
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
  return '\ufeff' + rows.map((row) => row.map(csvCell).join(',')).join('\r\n');
}
