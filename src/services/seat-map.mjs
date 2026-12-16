import { assert } from './errors.mjs';
import { clockParts, validDate } from './geo.mjs';
import { isManager, isOrgAdmin, managesLocation, canViewUser } from './access.mjs';
import { groupSeatAssignments, listWorkstations, parseLayoutJson } from './workstations.mjs';
import { getEffectiveDayCourses, isEffectivelyExempt, loadScheduleContext, resolveUserDaySchedule } from './schedule-engine.mjs';
import { evaluateUserDayNodes, loadRecordsAndCorrections, latestPunch } from './attendance.mjs';

const periodMatches = (start, end, period) => period === 'day' || (period === 'am' ? start < '13:00' : (end || start) > '13:00');
const summary = (state, label) => ({ state, label });

// The label describes this person's punches at this location, independently of
// the other people sharing the desk. Keep all selected shift events for details.
function describeAttendance(nodes, elsewhere, exempt, courses, otherDesk) {
  const last = latestPunch(nodes);
  const missingIn = nodes.some(n => n.kind === 'in' && n.status === 'missing');
  const missingOut = nodes.some(n => n.kind === 'out' && n.status === 'missing');
  if (missingIn && !nodes.some(n => n.kind === 'in' && n.record)) return summary('missing', '未签到');
  if (missingOut || missingIn) return summary('missing', missingIn ? '已签缺卡' : '未签退');
  if (last) {
    if (last.kind === 'out') return last.status === 'early' ? summary('late', '提前签退') : summary('out', '已签退');
    return last.status === 'late' ? summary('late', '迟到已签') : summary('in', '已签到');
  }
  if (exempt) return summary('excused', '免签');
  if (nodes.some(n => n.kind === 'in' && n.status === 'pending')) return summary('pending','待签到');
  if (nodes.length && nodes.every(n => n.status === 'on_leave')) return summary('excused','已请假');
  if (nodes.some(n => n.status === 'in_class') || (!nodes.length && courses.length))
    return summary('excused', courses.some(c => c.isExam) ? '考试' : '上课');
  if (otherDesk) return summary('other', '其他工位');
  if (elsewhere) return summary('other', '其他地点');
  return summary('rest','无排班');
}

export function buildSeatMap(db, session, { locationId, date, period = 'day' }, now = new Date()) {
  assert(validDate(date), '请选择有效日期');
  assert(['day','am','pm'].includes(period), '请选择全天、上午或下午');
  const room = db.prepare('SELECT id, name, short_name, seat_prefix, layout_json FROM locations WHERE id = ? AND archived = 0').get(locationId);
  assert(room, '找不到该地点', 404);
  const manageRoom = managesLocation(session, locationId);
  const group = isManager(session) && !isOrgAdmin(session);
  const personal = !manageRoom && !group;
  let team = null;
  if (group && session.managedGroupIds.length) {
    const members = db.prepare(`SELECT id FROM users WHERE active=1 AND group_id IN (${session.managedGroupIds.map(() => '?').join(',')})`).all(...session.managedGroupIds);
    const { locationCounts, otherLocationMembers, unboundMembers } = groupSeatAssignments(db, members.map(m => m.id), locationId, date);
    team = { locationCounts, otherLocationMembers, unboundMembers: unboundMembers.map(m => m.userName) };
  }
  const desks = listWorkstations(db, { locationId });
  const bookings = db.prepare(`SELECT b.user_id, b.workstation_id, b.period FROM workstation_bookings b
    JOIN workstations w ON w.id=b.workstation_id AND w.active=1
    JOIN users u ON u.id=b.user_id AND u.active=1
    WHERE w.location_id=? AND b.date=? AND (?='day' OR b.period IN (?, 'full'))`)
    .all(locationId,date,period,period);
  const assignments = new Map(desks.map(d => [d.id, new Map(d.assignees.map(a => [a.userId, '']))]));
  for (const b of bookings) {
    const at = assignments.get(b.workstation_id);
    if (!at) continue;
    // A morning and an afternoon booking on one seat count as one person.
    if (!at.has(b.user_id)) at.set(b.user_id, b.period);
    else if (at.get(b.user_id) && at.get(b.user_id) !== b.period) at.set(b.user_id, 'full');
  }
  const assigned = new Set([...assignments.values()].flatMap(a=>[...a.keys()]));
  if (personal) assert(assigned.has(session.userId), '仅可查看本人所在房间的工位图', 403);
  const people = assigned.size ? db.prepare(`SELECT * FROM users WHERE active=1 AND id IN (${[...assigned].map(()=>'?').join(',')})`).all(...assigned) : [];
  const visible = people.filter(u => manageRoom || canViewUser(session,u));
  const ids = visible.map(u=>u.id);
  const ctx = loadScheduleContext(db, ids, date, date);
  const {recordsMap,correctionsMap} = loadRecordsAndCorrections(db,ids,date,date);
  const memberData = new Map(visible.map(user => {
    const schedule = resolveUserDaySchedule(user,date,ctx);
    const all = evaluateUserDayNodes(user,schedule,recordsMap,correctionsMap,now);
    const courses = getEffectiveDayCourses(user.id,date,ctx);
    const seats = new Map(schedule.segments.map(s => [s.segmentIndex, s.workstationId]));
    return [user.id, { user, all, courses, seats }];
  }));

  const workstations = desks.map(d => {
    const occupants = [];
    let restricted = false;
    const activeSlots = [];
    for (const [userId,booking] of assignments.get(d.id)) {
      const data = memberData.get(userId);
      if (!data) { if (!personal) restricted = true; continue; }
      const {user,all,courses,seats} = data;
      const scope = booking && booking !== 'full' ? booking : period;
      const shifts = all.filter(n => periodMatches(n.scheduledStart, n.scheduledEnd, scope));
      const here = shifts.filter(n => n.locationId === locationId);
      const nodes = here.filter(n => {
        if (n.campusArea) return false;
        // A temporary booking can be in the same room as the regular desk.
        const deskId = seats.get(n.segmentIndex);
        if (deskId) return deskId === d.id;
        const savedCode = n.workstationLabel?.split(' · ')[0]?.replace(/（临时）$/, '');
        return !savedCode || savedCode === d.displayCode;
      });
      const state = !nodes.length && shifts.some(n => n.campusArea)
        ? summary('other', '校内日班')
        : describeAttendance(nodes, shifts.some(n => n.locationId !== locationId),
        isEffectivelyExempt(user,ctx.groupsById), courses.filter(c=>scope==='day'||c.period===scope), here.length > nodes.length);
      const events = nodes.map(n=>({
        kind:n.kind, time:n.scheduledTime, status:n.status, punchedAt:n.record?.punchedAt || null,
      })).sort((a,b)=>a.time.localeCompare(b.time));
      if (booking) {
        const bookingSignedOut = nodes.some(n => n.kind === 'out' && n.record);
        if (!bookingSignedOut) {
          activeSlots.push({userId, start:booking === 'pm' ? '13:00' : '00:00',end:booking === 'am' ? '13:00' : '24:00'});
        }
      } else {
        for (const n of nodes.filter(n=>n.kind==='in' && !['on_leave','in_class'].includes(n.status))) {
          if (!nodes.some(other=>other.segmentIndex===n.segmentIndex && other.kind==='out' && other.record))
            activeSlots.push({userId,start:n.scheduledStart,end:n.scheduledEnd});
        }
      }
      occupants.push({ userId, name:user.name, mine:userId===session.userId,
        inGroup:group && session.managedGroupIds.includes(user.group_id), booking, events, ...state });
    }
    const conflict = activeSlots.some(a=>new Set(activeSlots.filter(b=>b.start<=a.start && b.end>a.start).map(b=>b.userId)).size>d.capacity);
    return { id:d.id, code:d.code, displayCode:d.displayCode, buildingRoom:d.buildingRoom, zone:d.zone,
      seatType:d.seatType, capacity:d.capacity, occupants, conflict, restricted };
  });
  return { locationId, name:room.name, shortName:room.short_name || room.name, prefix:room.seat_prefix,
    layout:parseLayoutJson(room.layout_json), date, period, updatedAt:clockParts(now).time,
    personal, group, manageRoom, team, workstations };
}
