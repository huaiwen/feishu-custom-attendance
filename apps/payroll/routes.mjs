import { withTransaction, writeAuditLog } from '../../src/db/index.mjs';
import { isOrgAdmin, managesGroup, requireManager, requireOrgAdmin } from '../../src/services/access.mjs';
import { AppError, assert, assertObject, cleanNumber } from '../../src/services/errors.mjs';
import { clockParts, validDate } from '../../src/services/geo.mjs';
import { describeRewardHours, loadRewardHours, setRewardHours } from '../../src/services/reward-hours.mjs';
import { displayTerms, getTerms, updateTerms } from '../../src/services/terms.mjs';
import { buildAttendanceReport, buildUserMonthlyCalendar, csvCell } from '../../src/services/attendance.mjs';
import {
  computeUserMonthSettlement,
  requestMonthlyWithdrawal,
  markWithdrawalPaid,
  formatEggsCsv,
} from './settlement.mjs';

const statuses = {
  none: '暂无工资',
  accruing: '累计中',
  available: '可申请',
  requested: '待发放',
  paid: '已发放',
};
function canManage(session, user) {
  return (
    isOrgAdmin(session) ||
    (session.role === 'group_admin' &&
      user.id !== session.userId &&
      user.role !== 'org_admin' &&
      user.member_type !== 'teacher' &&
      managesGroup(session, user.group_id))
  );
}

function scopedUsers(db, session, params) {
  const group = params.get('groupId');
  const target = params.get('userId');
  const search = params.get('search')?.trim().toLowerCase();
  const rows = db
    .prepare(
      `SELECT u.*,g.name AS group_name FROM users u LEFT JOIN attendance_groups g ON g.id=u.group_id
    WHERE u.active=1 AND u.feishu_status='active' ORDER BY g.name,u.name,u.id`,
    )
    .all()
    .filter((u) => canManage(session, u));
  if (target)
    assert(
      rows.some((u) => u.id === target),
      '无权查看该成员工资',
      403,
    );
  return rows.filter(
    (u) =>
      (!target || u.id === target) &&
      (!group || (u.group_id || '__unassigned__') === group) &&
      (!search || [u.name, u.employee_no, u.group_name].join(' ').toLowerCase().includes(search)),
  );
}

function monthRow(db, user, month, now, detail = false) {
  const calendar = buildUserMonthlyCalendar(db, user, month, now);
  const slip = computeUserMonthSettlement(db, user, month, now, calendar);
  const { totalHours, fullDays, partialDays, missingDays } = calendar.summary;
  return {
    userId: user.id,
    name: user.name,
    group: user.group_name || '未分组',
    groupId: user.group_id || '__unassigned__',
    employeeNo: user.employee_no || '',
    totalHours,
    fullDays,
    partialDays,
    missingDays,
    ...slip,
    statusName: statuses[slip.status],
    ...(detail && {
      days: calendar.days
        .filter((d) => d.date <= calendar.today && (d.nodes.length || d.hours || d.bonusEggs))
        .map((d) => ({
          date: d.date,
          hours: d.hours,
          dayStatusLabel: d.dayStatusLabel,
          workEggs: d.workEggs,
          bonusEggs: d.bonusEggs,
          eggs: d.eggs,
          sites: [...new Set(d.nodes.map((n) => n.locationName).filter(Boolean))],
        })),
    }),
  };
}

function monthCsv(rows, reward) {
  const data = [
    [
      '月份',
      '姓名',
      '工号',
      '分组',
      '工时',
      '工时' + reward,
      '抽查' + reward,
      '合计' + reward,
      '登记发放金额（元）',
      '状态',
      '当前核算（元）',
      '差额（元）',
      '申请时间',
      '发放时间',
      '备注',
    ],
  ];
  const date = (iso) => (iso ? new Date(iso).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }) : '');
  for (const r of rows)
    data.push([
      r.month,
      r.name,
      r.employeeNo,
      r.group,
      r.totalHours,
      r.workStones,
      r.bonusStones,
      r.totalStones,
      r.status === 'paid' ? r.amountRmb : '',
      r.statusName,
      r.calculatedStones,
      r.difference,
      date(r.requestedAt),
      date(r.paidAt),
      r.note,
    ]);
  return '\ufeff' + data.map((row) => row.map(csvCell).join(',')).join('\r\n');
}

// Keep multi-query payroll reads on a consistent SQLite snapshot, even when
// the attendance service commits a correction while the report is loading.
function snapshot(db, fn) {
  db.exec('BEGIN');
  try {
    return fn();
  } finally {
    db.exec('ROLLBACK');
  }
}

export function payrollRoutes({ db, session, url, req, res, json, notices, input }) {
  const path = url.pathname;
  const params = url.searchParams;
  const get = req.method === 'GET';
  const now = new Date();
  const nowMs = now.getTime();
  const today = clockParts(now).date;
  const currentMonth = today.slice(0, 7);
  const month = params.get('month') ?? currentMonth;
  const sendCsv = (filename, content) => {
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="' + filename + '.csv"',
    });
    return res.end(content);
  };
  if (get && path === '/api/notices') return json(200, { notices: notices.list(session.userId) });
  if (get && ['/api/slip', '/api/team', '/api/team.csv'].includes(path)) {
    assert(/^(20[2-9]\d|2100)-(0[1-9]|1[0-2])$/.test(month) && month <= currentMonth, '请选择有效的工资月份');
    const terms = displayTerms(db, month);
    if (path === '/api/slip') {
      const uid = params.get('userId') || session.userId;
      const person = db
        .prepare(
          `SELECT u.*,g.name AS group_name FROM users u LEFT JOIN attendance_groups g ON g.id=u.group_id
        WHERE u.id=? AND u.active=1 AND u.feishu_status='active'`,
        )
        .get(uid);
      assert(
        person && (person.id === session.userId || canManage(session, person)),
        '无权查看该成员工资',
        403,
      );
      const slip = snapshot(db, () => monthRow(db, person, month, now, true));
      return json(200, { slip, terms, canManage: canManage(session, person) });
    }
    requireManager(session);
    const status = params.get('status');
    assert(!status || Object.hasOwn(statuses, status), '状态无效');
    const rows = snapshot(db, () =>
      scopedUsers(db, session, params).map((u) => monthRow(db, u, month, now)),
    ).filter((row) => !status || row.status === status);
    if (path === '/api/team.csv') return sendCsv('payroll-' + month, monthCsv(rows, terms.reward));
    return json(200, {
      rows,
      terms,
      locations: db.prepare('SELECT id,name FROM locations WHERE archived=0 ORDER BY name').all(),
    });
  }

  if (get && ['/api/reports/eggs', '/api/reports/eggs.csv'].includes(path)) {
    requireManager(session);
    const from = params.get('from') || currentMonth + '-01';
    const to = params.get('to') || today;
    assert(
      validDate(from) && validDate(to) && from <= to && Date.parse(to) - Date.parse(from) <= 366 * 86400000,
      '请选择一年以内的有效日期范围',
    );
    const filters = new URLSearchParams(params);
    filters.delete('search');
    const report = snapshot(db, () =>
      buildAttendanceReport(
        db,
        scopedUsers(db, session, filters),
        { from, to, locationId: params.get('locationId') || '', search: params.get('search') || '' },
        now,
      ),
    );
    if (path === '/api/reports/eggs') return json(200, { totals: report.totals });
    return sendCsv(
      'reward-settlement-' + from + '_to_' + to,
      formatEggsCsv(report, displayTerms(db, from, to)),
    );
  }

  if (path === '/api/withdrawals/request' && req.method === 'POST') {
    const body = input;
    assert(!body.userId || body.userId === session.userId, '只能申请领取自己的工资', 403);
    const applicant = db
      .prepare("SELECT * FROM users WHERE id=? AND active=1 AND feishu_status='active'")
      .get(session.userId);
    assert(applicant, '当前账号已停用', 403);
    const withdrawal = requestMonthlyWithdrawal(db, applicant, body.month, new Date(), body.expectedAmount);
    if (withdrawal.status === 'requested') notices.notify(withdrawal, applicant);
    return json(200, { withdrawal });
  }
  if (path === '/api/withdrawals/mark-paid' && req.method === 'POST') {
    requireManager(session);
    const body = input;
    assert(
      typeof body.userId === 'string' && Number.isFinite(body.expectedAmount),
      '请核对实际发放金额',
      409,
    );
    const target = db
      .prepare("SELECT * FROM users WHERE id=? AND active=1 AND feishu_status='active'")
      .get(body.userId);
    assert(target && canManage(session, target), '无权登记该成员的发放记录', 403);
    const withdrawal = markWithdrawalPaid(db, session, body, new Date());
    notices.notify(withdrawal, target);
    return json(200, { withdrawal });
  }

  if (path === '/api/locations' && get) {
    requireOrgAdmin(session);
    const history = loadRewardHours(db);
    const locations = db
      .prepare('SELECT id,name,egg_unit_rmb AS eggUnitRmb FROM locations WHERE archived=0 ORDER BY name')
      .all()
      .map((row) => ({ ...row, ...describeRewardHours(history, row.id, today) }));
    return json(200, { locations, terms: getTerms(db) });
  }
  if (path === '/api/settings/terms' && req.method === 'PUT') {
    requireOrgAdmin(session);
    const { version, month, reward } = input;
    return json(200, { terms: updateTerms(db, session, { version, month, reward }, now) });
  }
  const rewardMatch = url.pathname.match(/^\/api\/locations\/([^/]+)\/reward$/);
  if (rewardMatch && req.method === 'PUT') {
    requireOrgAdmin(session);
    const id = decodeURIComponent(rewardMatch[1]);
    const body = input;
    assertObject(body);
    const today = clockParts(new Date(nowMs)).date;
    const unit = cleanNumber(body.eggUnitRmb, '每日奖励上限', 0, 1000);
    assert(Math.round(unit * 100) / 100 === unit, '每日上限最多保留两位小数');
    const hoursEffectiveFrom = withTransaction(db, () => {
      const prev = db.prepare('SELECT * FROM locations WHERE id = ? AND archived = 0').get(id);
      assert(prev, '该地点已停用或不存在', 404);
      assert(
        body.expectedUnit === prev.egg_unit_rmb && body.expectedFullHours !== undefined,
        '奖励设置已变化，请刷新后重试',
        409,
      );
      const from = setRewardHours(db, session, id, body.fullHours, today, body.expectedFullHours);
      if (unit !== prev.egg_unit_rmb) {
        db.prepare('UPDATE locations SET egg_unit_rmb = ?, updated_at = ? WHERE id = ?').run(
          unit,
          new Date(nowMs).toISOString(),
          id,
        );
        writeAuditLog(db, {
          actorId: session.userId,
          actorName: session.name,
          action: 'location.reward',
          targetType: 'location',
          targetId: id,
          summary: `${prev.name}每日奖励上限由 ${prev.egg_unit_rmb} 调整为 ${unit}`,
        });
      }
      return from;
    });
    return json(200, { id, hoursEffectiveFrom });
  }
  throw new AppError('接口不存在', 404);
}
