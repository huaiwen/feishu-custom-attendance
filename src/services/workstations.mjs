import { getAcademicCalendar, getUserRegularCourses, replaceRegularRows, validateRegularCourses } from './courses.mjs';
import { trackCampusSeats, hasCampusRule } from './campus.mjs';
import { getTerms } from './terms.mjs';
import { randomUUID } from 'node:crypto';
import { IMU_CLASS_SLOTS, formatPrefixedSeatCode, withTransaction, writeAuditLog } from '../db/index.mjs';
import { assert, assertObject, cleanText, cleanNumber } from './errors.mjs';
import { validDate, isoWeekday } from './geo.mjs';
import { loadScheduleContext, resolveUserDaySchedule, isEffectivelyExempt, getEffectiveDayCourses } from './schedule-engine.mjs';
import { loadRecordsAndCorrections, evaluateUserDayNodes, latestPunch } from './attendance.mjs';

export const SEAT_TYPE_LABELS = {
  dedicated: '固定工位',
  shared: '共享工位',
  flexible: '临时工位',
};

export function isoWeekNumber(isoDate) {
  const d = new Date(`${isoDate}T00:00:00.000Z`);
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
}

export function courseAppliesOnDate(course, isoDate) {
  if (course.weekday !== isoWeekday(isoDate)) return false;
  const weekNum = course.semesterStart
    ? 1 + Math.floor((Date.parse(isoDate) - Date.parse(course.semesterStart)) / 604800000)
    : isoWeekNumber(isoDate);
  if (course.semesterStart && (weekNum < course.startWeek || weekNum > course.endWeek)) return false;
  if (course.week_parity === 'all' || !course.week_parity) return true;
  return course.week_parity === 'odd' ? weekNum % 2 === 1 : weekNum % 2 === 0;
}

export function parseLayoutJson(raw) {
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object' || !Array.isArray(obj.cells)) return null;
    return {
      cols: Math.max(1, Math.min(16, Number(obj.cols) || 5)),
      rows: Math.max(1, Math.min(20, Number(obj.rows) || 6)),
      cells: obj.cells,
    };
  } catch {
    return null;
  }
}

export function saveLocationLayout(db, actor, locationId, input) {
  const { site } = getTerms(db);
  assertObject(input);
  const loc = db.prepare('SELECT * FROM locations WHERE id = ? AND archived = 0').get(locationId);
  assert(Boolean(loc), `工作${site}不存在`, 404);

  const cols = cleanNumber(Number(input.cols), '网格列数', 1, 16);
  const rows = cleanNumber(Number(input.rows), '网格行数', 1, 20);
  assert(Array.isArray(input.cells) && input.cells.length <= 320, '网格元素数量超限');

  const validDeskIds = new Set(
    db.prepare('SELECT id FROM workstations WHERE location_id = ? AND active = 1').all(locationId).map(r => r.id),
  );

  const seenDeskIds = new Set();
  const cleanedCells = input.cells.map(cell => {
    assertObject(cell, '网格元素格式不正确');
    const row = cleanNumber(Number(cell.row), '行号', 0, rows - 1);
    const col = cleanNumber(Number(cell.col), '列号', 0, cols - 1);
    const rowSpan = cleanNumber(Number(cell.rowSpan ?? 1), '跨行数', 1, rows - row);
    const colSpan = cleanNumber(Number(cell.colSpan ?? 1), '跨列数', 1, cols - col);
    const id = cleanText(cell.id || randomUUID(), '元素ID', 80, true);

    if (cell.kind === 'desk') {
      const workstationId = cleanText(cell.workstationId, '工位', 100, true);
      assert(validDeskIds.has(workstationId), `排布中包含不属于本${site}的工位`);
      assert(!seenDeskIds.has(workstationId), '同一工位不能在排布图中重复放置');
      seenDeskIds.add(workstationId);
      return { id, row, col, rowSpan, colSpan, kind: 'desk', workstationId };
    }
    assert(cell.kind === 'landmark', '网格元素类型须为工位或地标块');
    const landmarkType = ['window', 'office', 'door', 'meeting', 'aisle', 'custom'].includes(cell.landmarkType) ? cell.landmarkType : 'custom';
    const label = cleanText(cell.label, '地标名称', 40, true);
    return { id, row, col, rowSpan, colSpan, kind: 'landmark', landmarkType, label };
  });

  const layout = { cols, rows, cells: cleanedCells };
  db.prepare('UPDATE locations SET layout_json = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(layout), new Date().toISOString(), locationId);

  writeAuditLog(db, {
    actorId: actor.userId,
    actorName: actor.name,
    action: 'location.layout.update',
    targetType: 'location',
    targetId: locationId,
    summary: `更新「${loc.name}」工位排布图（${cols}×${rows}，共 ${cleanedCells.length} 个元素）`,
  });

  return layout;
}

export function listWorkstations(db, { locationId = '', includeInactive = false } = {}) {
  const where = [];
  const params = [];
  if (locationId) { where.push('w.location_id = ?'); params.push(locationId); }
  if (!includeInactive) where.push('w.active = 1');
  const sql = `
    SELECT w.*, l.name AS location_name, l.short_name AS location_short_name,
           l.seat_prefix AS location_seat_prefix, l.color AS location_color
    FROM workstations w
    JOIN locations l ON l.id = w.location_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY l.created_at ASC, w.sort_order ASC, w.zone ASC, w.code ASC
  `;
  const desks = db.prepare(sql).all(...params);
  const assignRows = db.prepare(`
    SELECT a.*, u.name AS user_name, u.employee_no, u.member_type, u.active AS user_active
    FROM workstation_assignments a
    JOIN users u ON u.id = a.user_id
    WHERE u.active = 1
    ORDER BY a.is_primary DESC, a.created_at ASC
  `).all();
  const byDesk = new Map();
  for (const a of assignRows) {
    if (!byDesk.has(a.workstation_id)) byDesk.set(a.workstation_id, []);
    byDesk.get(a.workstation_id).push({
      id: a.id,
      userId: a.user_id,
      userName: a.user_name,
      employeeNo: a.employee_no || '',
      memberType: a.member_type || 'phd',
      isPrimary: Boolean(a.is_primary),
      note: a.note || '',
    });
  }
  return desks.map(d => ({
    id: d.id,
    locationId: d.location_id,
    locationName: d.location_name,
    locationShortName: d.location_short_name || d.location_name,
    seatPrefix: d.location_seat_prefix || '',
    locationColor: d.location_color,
    zone: d.zone,
    buildingRoom: d.building_room,
    code: d.code,
    displayCode: formatPrefixedSeatCode(d.location_seat_prefix, d.code),
    seatType: d.seat_type,
    capacity: d.capacity,
    sortOrder: d.sort_order,
    note: d.note,
    active: Boolean(d.active),
    assignees: byDesk.get(d.id) || [],
  }));
}

export function saveWorkstation(db, actor, id, input) {
  const { site } = getTerms(db);
  assertObject(input);
  const locationId = cleanText(input.locationId, `工作${site}`, 100, true);
  const loc = db.prepare('SELECT * FROM locations WHERE id = ? AND archived = 0').get(locationId);
  assert(Boolean(loc), `请选择有效的工作${site}`);
  const code = cleanText(input.code, '工位编号', 40, true);
  const zone = cleanText(input.zone, '区域/排号', 40);
  const buildingRoom = cleanText(input.buildingRoom, '房间/楼层', 80);
  const seatType = input.seatType || 'dedicated';
  assert(['dedicated', 'shared', 'flexible'].includes(seatType), '工位类型须为固定、共享或临时工位');
  const capacity = input.capacity === undefined ? 1 : cleanNumber(Number(input.capacity), '同时容纳人数', 1, 20);
  const sortOrder = input.sortOrder === undefined ? 0 : cleanNumber(Number(input.sortOrder), '排序值', -999, 9999);
  const note = cleanText(input.note, '备注', 200);
  const rawAssignees = Array.isArray(input.assigneeIds)
    ? input.assigneeIds
    : Array.isArray(input.assigneeUserIds)
      ? input.assigneeUserIds
      : null;
  const assigneeIds = rawAssignees ? [...new Set(rawAssignees.filter(Boolean))] : null;

  const now = new Date().toISOString();
  return withTransaction(db, () => {
    const dup = db.prepare('SELECT id FROM workstations WHERE location_id = ? AND code = ? AND id != ?')
      .get(locationId, code, id || '');
    assert(!dup, `该${site}已存在工位编号「${code}」`, 409);

    const priorUsers = id ? db.prepare('SELECT user_id FROM workstation_assignments WHERE workstation_id=?').all(id) : [];
    const commitHistory = trackCampusSeats(db, [...priorUsers.map(u => u.user_id), ...(assigneeIds || [])]);
    let targetId = id;
    const prevWs = targetId ? db.prepare('SELECT id, location_id FROM workstations WHERE id = ?').get(targetId) : null;
    if (targetId) {
      assert(Boolean(prevWs), '工位不存在', 404);
      db.prepare(`
        UPDATE workstations SET location_id = ?, zone = ?, building_room = ?, code = ?, seat_type = ?, capacity = ?, sort_order = ?, note = ?, updated_at = ?
        WHERE id = ?
      `).run(locationId, zone, buildingRoom, code, seatType, capacity, sortOrder, note, now, targetId);
      // 若工位更换基地，从原基地排布图清理孤儿引用
      if (prevWs.location_id && prevWs.location_id !== locationId) {
        const oldLoc = db.prepare('SELECT id, layout_json FROM locations WHERE id = ?').get(prevWs.location_id);
        const oldLayout = parseLayoutJson(oldLoc?.layout_json);
        if (oldLayout) {
          oldLayout.cells = oldLayout.cells.filter(c => !(c.kind === 'desk' && c.workstationId === targetId));
          db.prepare('UPDATE locations SET layout_json = ? WHERE id = ?').run(JSON.stringify(oldLayout), oldLoc.id);
        }
      }
    } else {
      targetId = randomUUID();
      db.prepare(`
        INSERT INTO workstations(id, location_id, zone, building_room, code, seat_type, capacity, sort_order, note, active, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
      `).run(targetId, locationId, zone, buildingRoom, code, seatType, capacity, sortOrder, note, now, now);
    }

    if (assigneeIds !== null) {
      const prevRows = db.prepare('SELECT user_id, note, is_primary FROM workstation_assignments WHERE workstation_id = ?').all(targetId);
      const prevNoteMap = new Map(prevRows.map(r => [r.user_id, r.note || '']));
      db.prepare('DELETE FROM workstation_assignments WHERE workstation_id = ?').run(targetId);
      const insertAssign = db.prepare(`
        INSERT INTO workstation_assignments(id, workstation_id, user_id, is_primary, note, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (const uid of assigneeIds) {
        assert(Boolean(db.prepare('SELECT id FROM users WHERE id = ? AND active = 1').get(uid)), '包含无效的绑定成员');
        const hasPrimary = db.prepare('SELECT 1 FROM workstation_assignments WHERE user_id = ? AND is_primary = 1').get(uid);
        insertAssign.run(randomUUID(), targetId, uid, hasPrimary ? 0 : 1, prevNoteMap.get(uid) || '', now);
      }
      // 被移除该工位且失去主工位的成员自动递补其剩余最早工位为主工位
      const nextSet = new Set(assigneeIds);
      for (const prev of prevRows) {
        if (!nextSet.has(prev.user_id) && prev.is_primary) {
          const fallback = db.prepare('SELECT id FROM workstation_assignments WHERE user_id = ? ORDER BY created_at ASC LIMIT 1').get(prev.user_id);
          if (fallback) db.prepare('UPDATE workstation_assignments SET is_primary = 1 WHERE id = ?').run(fallback.id);
        }
      }
      if (assigneeIds.length >= 2 && seatType === 'dedicated') {
        db.prepare("UPDATE workstations SET seat_type = 'shared' WHERE id = ?").run(targetId);
      }
    }

    commitHistory();
    const displayCode = formatPrefixedSeatCode(loc.seat_prefix, code);
    writeAuditLog(db, {
      actorId: actor.userId,
      actorName: actor.name,
      action: id ? 'workstation.update' : 'workstation.create',
      targetType: 'workstation',
      targetId,
      summary: `${id ? '更新' : '创建'}工位 ${displayCode}（${SEAT_TYPE_LABELS[seatType]}）`,
      detail: { locationId, code, displayCode, seatType, assigneeIds },
    });

    return listWorkstations(db, { locationId }).find(w => w.id === targetId);
  });
}

export function parseBatchSeatCodes(raw) {
  const tokens = Array.isArray(raw)
    ? raw.flatMap(item => String(item ?? '').split(/[\s,，、;；]+/))
    : typeof raw === 'string'
      ? raw.split(/[\s,，、;；]+/)
      : [];

  const expanded = [];
  for (const token of tokens.map(s => s.trim()).filter(Boolean)) {
    // Support shorthand ranges like A1-A3, F1~F3, T1–T2, or 1-5
    const rangeMatch = token.match(/^([A-Za-z]*)(\d+)[-~–—]\1(\d+)$/);
    if (rangeMatch) {
      const prefix = rangeMatch[1];
      const start = Number(rangeMatch[2]);
      const end = Number(rangeMatch[3]);
      if (Number.isInteger(start) && Number.isInteger(end) && end >= start && end - start < 100) {
        const padLen = rangeMatch[2].length > 1 && rangeMatch[2].startsWith('0') ? rangeMatch[2].length : 0;
        for (let n = start; n <= end; n++) {
          expanded.push(`${prefix}${padLen ? String(n).padStart(padLen, '0') : n}`);
        }
        continue;
      }
    }
    expanded.push(token);
  }
  return [...new Set(expanded)];
}

export function batchCreateWorkstations(db, actor, input) {
  const { site } = getTerms(db);
  assertObject(input);
  const locationId = cleanText(input.locationId, `工作${site}`, 100, true);
  const loc = db.prepare('SELECT * FROM locations WHERE id = ? AND archived = 0').get(locationId);
  assert(Boolean(loc), `请选择有效的工作${site}`);
  const zone = cleanText(input.zone, '区域/排号', 40);
  const buildingRoom = cleanText(input.buildingRoom, '房间/楼层', 80);
  const seatType = input.seatType || 'dedicated';
  assert(['dedicated', 'shared', 'flexible'].includes(seatType), '工位类型无效');
  const parsedCodes = parseBatchSeatCodes(input.codes);
  assert(parsedCodes.length >= 1 && parsedCodes.length <= 100, '请输入 1 至 100 个工位编号');
  const codes = [...new Set(parsedCodes.map(c => cleanText(c, '工位编号', 40, true)))];
  const now = new Date().toISOString();

  return withTransaction(db, () => {
    let created = 0;
    const stmt = db.prepare(`
      INSERT OR IGNORE INTO workstations(id, location_id, zone, building_room, code, seat_type, capacity, sort_order, note, active, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, '', 1, ?, ?)
    `);
    codes.forEach((code, idx) => {
      const info = stmt.run(randomUUID(), locationId, zone, buildingRoom, code, seatType, idx * 10, now, now);
      if (info.changes > 0) created++;
    });
    writeAuditLog(db, {
      actorId: actor.userId,
      actorName: actor.name,
      action: 'workstation.batch_create',
      targetType: 'workstation',
      targetId: locationId,
      summary: `在「${loc.short_name || loc.name}」批量创建 ${created} 个工位`,
      detail: { locationId, codes },
    });
    return { created, totalRequested: codes.length };
  });
}

export function deleteWorkstation(db, actor, id) {
  const ws = db.prepare('SELECT * FROM workstations WHERE id = ?').get(id);
  assert(Boolean(ws), '工位不存在', 404);
  return withTransaction(db, () => {
    const commitHistory = trackCampusSeats(db, db.prepare('SELECT user_id FROM workstation_assignments WHERE workstation_id=?').all(id).map(r => r.user_id));
    // Also clean from location layout_json if placed
    const loc = db.prepare('SELECT id, layout_json FROM locations WHERE id = ?').get(ws.location_id);
    const layout = parseLayoutJson(loc?.layout_json);
    if (layout) {
      layout.cells = layout.cells.filter(c => !(c.kind === 'desk' && c.workstationId === id));
      db.prepare('UPDATE locations SET layout_json = ? WHERE id = ?').run(JSON.stringify(layout), loc.id);
    }
    const affectedPrimary = db.prepare('SELECT user_id FROM workstation_assignments WHERE workstation_id = ? AND is_primary = 1').all(id);
    db.prepare('DELETE FROM workstation_assignments WHERE workstation_id = ?').run(id);
    db.prepare('DELETE FROM workstation_bookings WHERE workstation_id = ?').run(id);
    db.prepare('DELETE FROM workstations WHERE id = ?').run(id);
    for (const row of affectedPrimary) {
      const fallback = db.prepare('SELECT id FROM workstation_assignments WHERE user_id = ? ORDER BY created_at ASC LIMIT 1').get(row.user_id);
      if (fallback) db.prepare('UPDATE workstation_assignments SET is_primary = 1 WHERE id = ?').run(fallback.id);
    }
    commitHistory();
    writeAuditLog(db, {
      actorId: actor.userId,
      actorName: actor.name,
      action: 'workstation.delete',
      targetType: 'workstation',
      targetId: id,
      summary: `删除工位 ${ws.code}`,
    });
    return { ok: true };
  });
}

export function setUserWorkstations(db, actor, userId, items, { canCreateAtLocation = null } = {}) {
  const { site } = getTerms(db);
  assert(Array.isArray(items), '工位绑定列表格式不正确');
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  assert(Boolean(user), '成员不存在', 404);

  const now = new Date().toISOString();
  const apply = () => {
    const commitHistory = trackCampusSeats(db, [userId]);
    db.prepare('DELETE FROM workstation_assignments WHERE user_id = ?').run(userId);
    const seen = new Set();
    let hasPrimary = false;

    const prepared = items.map(item => {
      assertObject(item);
      let workstationId = item.workstationId ? cleanText(item.workstationId, '工位', 100) : '';
      if (!workstationId) {
        const locationId = cleanText(item.locationId, `工作${site}`, 100, true);
        assert(Boolean(db.prepare('SELECT id FROM locations WHERE id = ? AND archived = 0').get(locationId)), `工作${site}无效`);
        const code = cleanText(item.code || item.seatCode, '工位编号', 40, true);
        const buildingRoom = cleanText(item.buildingRoom, '房间/区域', 80);
        const existing = db.prepare('SELECT id FROM workstations WHERE location_id = ? AND code = ?').get(locationId, code);
        if (existing) {
          workstationId = existing.id;
        } else {
          if (canCreateAtLocation) {
            assert(canCreateAtLocation(locationId), `无权在该工作${site}新建工位，请选择已有工位或联系${site}管理员`, 403);
          }
          workstationId = randomUUID();
          const seatType = ['dedicated', 'shared', 'flexible'].includes(item.seatType) ? item.seatType : 'dedicated';
          db.prepare(`
            INSERT INTO workstations(id, location_id, zone, building_room, code, seat_type, capacity, sort_order, note, active, created_at, updated_at)
            VALUES (?, ?, '', ?, ?, ?, 1, 0, '', 1, ?, ?)
          `).run(workstationId, locationId, buildingRoom, code, seatType, now, now);
        }
      } else {
        assert(Boolean(db.prepare('SELECT id FROM workstations WHERE id = ? AND active = 1').get(workstationId)), '选择的工位不存在');
      }
      assert(!seen.has(workstationId), '不能重复绑定同一个工位');
      seen.add(workstationId);
      const isPrimary = Boolean(item.isPrimary) && !hasPrimary;
      if (isPrimary) hasPrimary = true;
      return { workstationId, isPrimary, note: cleanText(item.note, '备注', 200) };
    });

    if (prepared.length > 0 && !hasPrimary) prepared[0].isPrimary = true;

    const insert = db.prepare(`
      INSERT INTO workstation_assignments(id, workstation_id, user_id, is_primary, note, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const p of prepared) {
      insert.run(randomUUID(), p.workstationId, userId, p.isPrimary ? 1 : 0, p.note, now);
      const count = db.prepare(`
        SELECT COUNT(*) AS c FROM workstation_assignments a
        JOIN users u ON u.id = a.user_id AND u.active = 1
        WHERE a.workstation_id = ?
      `).get(p.workstationId).c;
      if (count >= 2) {
        db.prepare("UPDATE workstations SET seat_type = 'shared' WHERE id = ? AND seat_type = 'dedicated'").run(p.workstationId);
      }
    }

    writeAuditLog(db, {
      actorId: actor.userId,
      actorName: actor.name,
      action: 'user.workstations.update',
      targetType: 'user',
      targetId: userId,
      summary: `更新 ${user.name} 的工位绑定（${prepared.length} 个工位）`,
    });

    commitHistory();
    return getUserWorkstations(db, userId);
  };
  return db.isTransaction ? apply() : withTransaction(db, apply);
}

export function getUserWorkstations(db, userId) {
  return db.prepare(`
    SELECT a.id AS assignment_id, a.is_primary, a.note AS assignment_note,
           w.id AS workstation_id, w.location_id, w.zone, w.building_room, w.code, w.seat_type,
           l.name AS location_name, l.short_name AS location_short_name, l.seat_prefix AS location_seat_prefix, l.color AS location_color
    FROM workstation_assignments a
    JOIN workstations w ON w.id = a.workstation_id AND w.active = 1
    JOIN locations l ON l.id = w.location_id
    WHERE a.user_id = ?
    ORDER BY a.is_primary DESC, a.created_at ASC
  `).all(userId).map(r => {
    const displayCode = formatPrefixedSeatCode(r.location_seat_prefix, r.code);
    return {
      assignmentId: r.assignment_id,
      workstationId: r.workstation_id,
      locationId: r.location_id,
      locationName: r.location_name,
      locationShortName: r.location_short_name || r.location_name,
      seatPrefix: r.location_seat_prefix || '',
      locationColor: r.location_color,
      zone: r.zone,
      buildingRoom: r.building_room,
      code: r.code,
      displayCode,
      seatType: r.seat_type,
      isPrimary: Boolean(r.is_primary),
      note: r.assignment_note || '',
      label: [displayCode, r.building_room].filter(Boolean).join(' · '),
    };
  });
}

export const getUserCourses = getUserRegularCourses;

export function saveUserCourses(db, actor, userId, courses) {
  const user = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(userId);
  assert(Boolean(user), '成员不存在', 404);
  const cleaned = validateRegularCourses(courses, getAcademicCalendar(db));
  const now = new Date().toISOString();
  return withTransaction(db, () => {
    replaceRegularRows(db, userId, cleaned, now);
    writeAuditLog(db, {
      actorId: actor.userId,
      actorName: actor.name,
      action: 'user.courses.update',
      targetType: 'user',
      targetId: userId,
      summary: `更新 ${user.name} 的课表（${cleaned.length} 节课程）`,
    });
    return getUserCourses(db, userId);
  });
}

export function createWorkstationBooking(db, actor, userId, input) {
  assertObject(input);
  const workstationId = cleanText(input.workstationId, '工位', 100, true);
  const date = cleanText(input.date, '日期', 20, true);
  assert(validDate(date), '日期格式须为 YYYY-MM-DD');
  const period = ['am', 'pm', 'full'].includes(input.period) ? input.period : 'full';
  const note = cleanText(input.note, '备注', 120);

  const ws = db.prepare(`
    SELECT w.*, l.seat_prefix FROM workstations w JOIN locations l ON l.id = w.location_id AND l.archived = 0
    WHERE w.id = ? AND w.active = 1
  `).get(workstationId);
  assert(Boolean(ws), '所选工位不存在或所属地点已停用', 404);
  const user = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(userId);
  assert(Boolean(user), '成员不存在', 404);

  const conflictPeriods = period === 'full' ? ['am', 'pm', 'full'] : [period, 'full'];
  const placeholders = conflictPeriods.map(() => '?').join(',');

  return withTransaction(db, () => {
    const existing = db.prepare(`
      SELECT b.*, u.name AS user_name FROM workstation_bookings b
      JOIN users u ON u.id = b.user_id AND u.active = 1
      WHERE b.workstation_id = ? AND b.date = ? AND b.period IN (${placeholders})
    `).get(workstationId, date, ...conflictPeriods);
    assert(!existing, `该工位在所选时段已被 ${existing?.user_name || '其他成员'} 预约`, 409);

    const selfDup = db.prepare(`
      SELECT b.id, w.code FROM workstation_bookings b
      JOIN workstations w ON w.id = b.workstation_id
      WHERE b.user_id = ? AND b.date = ? AND b.period IN (${placeholders})
    `).get(userId, date, ...conflictPeriods);
    assert(!selfDup, `该成员在此时段已预约工位 ${selfDup?.code || ''}，请先取消原预约`, 409);

    const id = randomUUID();
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO workstation_bookings(id, workstation_id, user_id, date, period, note, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, workstationId, userId, date, period, note, now);

    const displayCode = formatPrefixedSeatCode(ws.seat_prefix, ws.code);
    writeAuditLog(db, {
      actorId: actor.userId,
      actorName: actor.name,
      action: 'workstation.book',
      targetType: 'workstation_booking',
      targetId: id,
      summary: `${user.name} 认领工位 ${displayCode}（${date} ${period === 'am' ? '上午' : period === 'pm' ? '下午' : '全天'}）`,
    });
    return db.prepare('SELECT * FROM workstation_bookings WHERE id = ?').get(id);
  });
}

export function cancelWorkstationBooking(db, actor, bookingId, canManageAll = false) {
  const row = db.prepare('SELECT * FROM workstation_bookings WHERE id = ?').get(bookingId);
  assert(Boolean(row), '工位预约不存在', 404);
  assert(canManageAll || row.user_id === actor.userId, '只能取消自己的工位预约', 403);
  withTransaction(db, () => {
    db.prepare('DELETE FROM workstation_bookings WHERE id = ?').run(bookingId);
    writeAuditLog(db, {
      actorId: actor.userId,
      actorName: actor.name,
      action: 'workstation.booking.cancel',
      targetType: 'workstation_booking',
      targetId: bookingId,
      summary: `取消工位预约（${row.date} ${row.period}）`,
      detail: { workstationId: row.workstation_id, userId: row.user_id, date: row.date, period: row.period },
    });
  });
  return { ok: true };
}

/**
 * Live workstation occupancy, online/offline status & floorplan board.
 * Color states per desk:
 * - online: assigned or booked user is currently online (normal punch in period)
 * - late: punched in period, but late or early
 * - missing: scheduled for this desk/period and overdue without coming online (未签到!)
 * - conflict: > capacity active users scheduled on a shared desk simultaneously
 * - expected: scheduled & no class, waiting to come online (待签到)
 * - available_temp: assigned users are all in class / on leave / rest -> temporarily free!
 * - available: flexible / unassigned seat ready to book
 */
export function groupSeatAssignments(db, managedUserIds, locationId, date) {
  const managedArr = [...managedUserIds];
  const ph = managedArr.map(() => '?').join(',');
  const managedUsers = db.prepare(`SELECT id, name, employee_no, member_type, group_id, exempt_attendance FROM users WHERE id IN (${ph}) AND active = 1 ORDER BY name COLLATE NOCASE ASC`).all(...managedArr);
  const allAssignRows = db.prepare(`
    SELECT a.user_id, w.location_id, w.code, l.short_name AS loc_short, l.name AS loc_name, l.seat_prefix
    FROM workstation_assignments a
    JOIN workstations w ON w.id = a.workstation_id AND w.active = 1
    JOIN locations l ON l.id = w.location_id AND l.archived = 0
    WHERE a.user_id IN (${ph})
  `).all(...managedArr);
  const assignByUser = new Map();
  const locUserSets = new Map();
  for (const r of allAssignRows) {
    if (!assignByUser.has(r.user_id)) assignByUser.set(r.user_id, []);
    assignByUser.get(r.user_id).push(r);
    if (!locUserSets.has(r.location_id)) locUserSets.set(r.location_id, new Set());
    locUserSets.get(r.location_id).add(r.user_id);
  }
  const locationCounts = {};
  for (const [lid, s] of locUserSets.entries()) locationCounts[lid] = s.size;
  const unboundMembers = [];
  const otherLocationMembers = [];
  const ctx = date && managedArr.length ? loadScheduleContext(db, managedArr, date, date) : null;
  for (const u of managedUsers) {
    const assigns = assignByUser.get(u.id) || [];
    if (assigns.length === 0) {
      if (!u.exempt_attendance && u.member_type !== 'teacher' && !(ctx && hasCampusRule(u, date, ctx))) {
        unboundMembers.push({ userId: u.id, userName: u.name, employeeNo: u.employee_no || '' });
      }
    } else if (locationId && !assigns.some(a => a.location_id === locationId)) {
      const first = assigns[0];
      otherLocationMembers.push({
        userId: u.id,
        userName: u.name,
        locationId: first.location_id,
        locationShortName: first.loc_short || first.loc_name,
        workstationCode: formatPrefixedSeatCode(first.seat_prefix, first.code),
      });
    }
  }
  return { managedUsers, locationCounts, otherLocationMembers, unboundMembers };
}

export function buildWorkstationBoard(db, { locationId, date, period = 'am', managedUserIds = null, allowedLocationIds = null, restrictToScope = false }, now = new Date()) {
  const { site } = getTerms(db);
  assert(validDate(date), '日期格式须为 YYYY-MM-DD');
  assert(period === 'am' || period === 'pm', '时段须为 am（上午）或 pm（下午）');

  const location = locationId
    ? db.prepare('SELECT * FROM locations WHERE id = ? AND archived = 0').get(locationId)
    : null;
  const groupsMap = new Map(db.prepare('SELECT id, name FROM attendance_groups').all().map(g => [g.id, g.name]));

  const desks = listWorkstations(db, { locationId });
  const deskIds = desks.map(d => d.id);
  const userIdsSet = new Set();
  for (const d of desks) for (const a of d.assignees) userIdsSet.add(a.userId);

  const bookings = deskIds.length
    ? db.prepare(`
        SELECT b.*, u.name AS user_name, u.employee_no, u.member_type
        FROM workstation_bookings b
        JOIN users u ON u.id = b.user_id AND u.active = 1
        WHERE b.date = ? AND b.period IN (?, 'full') AND b.workstation_id IN (${deskIds.map(() => '?').join(',')})
      `).all(date, period, ...deskIds)
    : [];
  for (const b of bookings) userIdsSet.add(b.user_id);

  const userIds = [...userIdsSet];
  const usersById = new Map(
    userIds.length
      ? db.prepare(`SELECT * FROM users WHERE id IN (${userIds.map(() => '?').join(',')})`).all(...userIds).map(u => [u.id, u])
      : [],
  );

  const ctx = loadScheduleContext(db, userIds, date, date);
  const { recordsMap, correctionsMap } = loadRecordsAndCorrections(db, userIds, date, date);

  const periodCoursesFor = userId => {
    return getEffectiveDayCourses(userId, date, ctx)
      .filter(c => c.period === period)
      .map(c => ({
        slotIndex: c.slotIndex,
        slotLabel: c.slotLabel,
        start: c.start,
        end: c.end,
        courseName: c.courseName,
        classroom: c.classroom,
        isExam: c.isExam,
      }));
  };

  const evaluateOccupant = (user, deskLocationId) => {
    const canSeeDetails = !restrictToScope
      || (allowedLocationIds && allowedLocationIds.has(deskLocationId))
      || (managedUserIds && managedUserIds.has(user.id));
    const courses = periodCoursesFor(user.id);
    const daySchedule = resolveUserDaySchedule(user, date, ctx);
    const nodes = evaluateUserDayNodes(user, daySchedule, recordsMap, correctionsMap, now);
    // 跨午休连续班次（如 09:00-18:00）按时段交集判断，不再仅看 start < 13:00
    const matchesPeriod = (s, e) => (period === 'am' ? s < '13:00' : e > '13:00');
    const periodSegs = daySchedule.segments.filter(s => matchesPeriod(s.start, s.end));
    const periodNodes = nodes.filter(n => matchesPeriod(n.scheduledStart, n.scheduledEnd));

    const punchedNode = latestPunch(periodNodes);
    const signedOut = punchedNode?.kind === 'out';
    const nextShift = signedOut && periodNodes.some(n => n.kind === 'in' && n.segmentIndex > punchedNode.segmentIndex
      && n.locationId === deskLocationId && ['pending', 'missing'].includes(n.status));
    const hasMissing = periodNodes.some(n => n.status === 'missing');
    const onLeave = periodNodes.length > 0 && periodNodes.every(n => n.status === 'on_leave');
    const inClass = (courses.length > 0 || (periodNodes.length > 0 && periodNodes.every(n => n.status === 'in_class'))) && !punchedNode;
    const atThisLocation = periodSegs.some(s => s.locationId === deskLocationId);

    let presence = 'rest';
    let presenceLabel = '无排班';
    const checkoutMissed = periodNodes.some(n => n.kind === 'out' && n.segmentIndex === punchedNode?.segmentIndex && n.status === 'missing');
    const onlineAt = punchedNode?.kind === 'in' && !punchedNode.campusArea && !checkoutMissed && punchedNode.locationId === deskLocationId ? punchedNode.record.punchedAt : null;

    if (isEffectivelyExempt(user, ctx.groupsById)) {
      presence = 'exempt';
      presenceLabel = '免签';
    } else if (periodSegs.some(s => s.campusArea)) {
      presence = 'other_site';
      presenceLabel = '校内日班';
    } else if (signedOut && !nextShift) {
      presence = 'signed_out';
      presenceLabel = punchedNode.status === 'early' ? '提前签退' : '已签退';
    } else if (onlineAt && punchedNode.status === 'late') {
      presence = 'late';
      presenceLabel = '晚到在线';
    } else if (onlineAt) {
      presence = 'online';
      presenceLabel = '在线';
    } else if (onLeave) {
      presence = 'on_leave';
      presenceLabel = '已请假';
    } else if (inClass) {
      presence = 'in_class';
      presenceLabel = `上课中 · ${courses[0]?.courseName || '已标课程'}`;
    } else if (atThisLocation && hasMissing) {
      presence = 'missing';
      presenceLabel = checkoutMissed ? '未签退' : '未签到';
    } else if (atThisLocation) {
      presence = 'expected';
      presenceLabel = '待签到';
    } else if (periodSegs.length > 0) {
      presence = 'other_site';
      presenceLabel = `今日在 ${periodSegs[0].locationShortName}`;
    }

    return {
      userId: user.id,
      userName: canSeeDetails ? user.name : '其他组占用',
      employeeNo: canSeeDetails ? (user.employee_no || '') : '',
      memberType: user.member_type || 'phd',
      groupId: canSeeDetails ? (user.group_id || '') : '',
      groupName: canSeeDetails && user.group_id ? (groupsMap.get(user.group_id) || '') : '',
      inMyGroup: Boolean(managedUserIds && managedUserIds.has(user.id)),
      presence: canSeeDetails ? presence : (['online', 'late', 'missing', 'expected'].includes(presence) ? 'expected' : 'rest'),
      presenceLabel: canSeeDetails ? presenceLabel : (['online', 'late', 'missing', 'expected'].includes(presence) ? '已占用' : '空闲'),
      onlineAt: canSeeDetails ? onlineAt : null,
      courses: canSeeDetails ? courses : [],
      occupying: ['online', 'late', 'missing', 'expected'].includes(presence),
    };
  };

  const deskLocationMap = new Map(desks.map(d => [d.id, d.locationId]));
  const bookingsByDesk = new Map();
  for (const b of bookings) {
    if (!bookingsByDesk.has(b.workstation_id)) bookingsByDesk.set(b.workstation_id, []);
    const bUser = usersById.get(b.user_id);
    const dLoc = deskLocationMap.get(b.workstation_id) || locationId || '';
    const canSeeBooking = !restrictToScope
      || (allowedLocationIds && allowedLocationIds.has(dLoc))
      || (managedUserIds && managedUserIds.has(b.user_id));
    const bState = bUser ? evaluateOccupant(bUser, dLoc) : null;
    bookingsByDesk.get(b.workstation_id).push({
      id: b.id,
      userId: b.user_id,
      userName: canSeeBooking ? b.user_name : '其他组预约',
      employeeNo: canSeeBooking ? (b.employee_no || '') : '',
      inMyGroup: Boolean(managedUserIds && managedUserIds.has(b.user_id)),
      period: b.period,
      note: canSeeBooking ? (b.note || '') : '',
      presence: bState?.presence || 'expected',
      onlineAt: canSeeBooking ? (bState?.onlineAt || null) : null,
    });
  }

  let conflictCount = 0;
  let onlineCount = 0;
  let missingCount = 0;
  let occupiedCount = 0;
  let availableCount = 0;
  let tempFreedCount = 0;

  const items = desks.map(desk => {
    const assigneeStates = desk.assignees
      .map(a => usersById.get(a.userId))
      .filter(Boolean)
      .map(u => evaluateOccupant(u, desk.locationId));

    const deskBookings = (bookingsByDesk.get(desk.id) || []).filter(b => b.presence !== 'signed_out');
    const activeAssignees = assigneeStates.filter(s => s.occupying);
    // 按 userId 去重，避免固定归属人预约自己工位被重复计数报虚假冲突
    const uniqueActiveUserIds = new Set([
      ...activeAssignees.map(s => s.userId),
      ...deskBookings.map(b => b.userId),
    ]);
    const totalActive = uniqueActiveUserIds.size;

    const anyOnline = activeAssignees.some(s => s.presence === 'online') || deskBookings.some(b => b.presence === 'online');
    const anyLate = activeAssignees.some(s => s.presence === 'late') || deskBookings.some(b => b.presence === 'late');
    const anyMissing = activeAssignees.some(s => s.presence === 'missing') || deskBookings.some(b => b.presence === 'missing');

    let status;
    let statusLabel;
    let canBook = false;

    if (totalActive > desk.capacity) {
      status = 'conflict';
      statusLabel = `共享冲突（${totalActive} 人同用）`;
      conflictCount++;
    } else if (totalActive > 0) {
      occupiedCount++;
      const who = [...activeAssignees.map(a => a.userName), ...deskBookings.map(b => `${b.userName}(临时)`)];
      if (anyLate) {
        status = 'late';
        statusLabel = `晚到/提前签退 · ${who.join('、')}`;
        onlineCount++;
      } else if (anyOnline) {
        status = 'online';
        statusLabel = `在线 · ${who.join('、')}`;
        onlineCount++;
      } else if (anyMissing) {
        status = 'missing';
        statusLabel = `缺卡 · ${who.join('、')}`;
        missingCount++;
      } else {
        status = 'expected';
        statusLabel = `待签到 · ${who.join('、')}`;
      }
    } else if (desk.assignees.length > 0) {
      status = 'available_temp';
      statusLabel = assigneeStates.some(s => s.presence === 'signed_out') ? '已签退 · 临时空闲' : '成员上课中/请假 · 临时空闲';
      canBook = true;
      tempFreedCount++;
      availableCount++;
    } else {
      status = 'available';
      statusLabel = desk.seatType === 'flexible' ? '临时工位 · 空闲可认领' : '空闲未分配';
      canBook = true;
      availableCount++;
    }

    const hasMyGroupMember = assigneeStates.some(s => s.inMyGroup) || deskBookings.some(b => b.inMyGroup);
    const currentExpected = [
      ...activeAssignees.map(a => ({
        userId: a.userId,
        userName: a.userName,
        presence: a.presence,
        presenceLabel: a.presenceLabel,
        onlineAt: a.onlineAt,
        inMyGroup: a.inMyGroup,
        isBooking: false,
      })),
      ...deskBookings.map(b => ({
        userId: b.userId,
        userName: b.userName,
        presence: b.presence,
        presenceLabel: b.presence === 'online' ? '在线' : '临时认领',
        onlineAt: b.onlineAt,
        inMyGroup: b.inMyGroup,
        isBooking: true,
      })),
    ];

    const maskedAssignees = !restrictToScope
      ? desk.assignees
      : desk.assignees.map(a => {
        const canSee = (allowedLocationIds && allowedLocationIds.has(desk.locationId))
          || (managedUserIds && managedUserIds.has(a.userId));
        return canSee
          ? a
          : { ...a, userName: '其他组占用', employeeNo: '', departmentPath: '', note: '' };
      });

    return {
      ...desk,
      assignees: maskedAssignees,
      status,
      statusLabel,
      canBook,
      hasMyGroupMember,
      currentExpected,
      assigneeStates,
      bookings: deskBookings,
    };
  });

  // Group-admin specific rollup: highlight their members' desks, unbound members & members at other sites
  let myGroupSummary = null;
  if (managedUserIds && managedUserIds.size > 0) {
    const { managedUsers, locationCounts, otherLocationMembers, unboundMembers } =
      groupSeatAssignments(db, managedUserIds, locationId, date);

    const myDesks = items.filter(d => d.hasMyGroupMember);
    const seenOnline = new Set();
    const seenMissing = new Set();
    const seenExpected = new Set();
    const seenExcused = new Set();
    for (const d of myDesks) {
      for (const st of d.assigneeStates) {
        if (!st.inMyGroup) continue;
        if (st.presence === 'online' || st.presence === 'late') seenOnline.add(st.userId);
        else if (st.presence === 'missing') seenMissing.add(st.userId);
        else if (st.presence === 'expected') seenExpected.add(st.userId);
        else if (st.presence === 'in_class' || st.presence === 'on_leave') seenExcused.add(st.userId);
      }
    }

    myGroupSummary = {
      totalMembers: managedUsers.length,
      desksHere: myDesks.length,
      online: seenOnline.size,
      missing: seenMissing.size,
      expected: seenExpected.size,
      excused: seenExcused.size,
      unboundMembers,
      otherLocationMembers,
      locationCounts,
    };
  }

  return {
    locationId: locationId || '',
    locationName: location?.name || `全部${site}`,
    locationShortName: location?.short_name || location?.name || `全部${site}`,
    seatPrefix: location?.seat_prefix || '',
    layout: location ? parseLayoutJson(location.layout_json) : null,
    date,
    period,
    slots: IMU_CLASS_SLOTS,
    summary: {
      total: items.length,
      online: onlineCount,
      missing: missingCount,
      occupied: occupiedCount,
      available: availableCount,
      tempFreed: tempFreedCount,
      conflict: conflictCount,
    },
    myGroupSummary,
    workstations: items,
  };
}
