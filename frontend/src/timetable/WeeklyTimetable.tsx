import React, { useState } from 'react';
import { ChevronLeft, ChevronRight, ChevronDown, Plus } from 'lucide-react';
import type { AcademicCalendar, BootstrapData, CourseItem, ExamCourseItem } from './types';
import { Drawer } from '../components/Drawer';
import { useMobile } from '../components/MobileUI';

type Period = { start: string; end: string };
type Props = {
  boot: BootstrapData; calendar: AcademicCalendar;
  courses: CourseItem[]; exams: ExamCourseItem[]; period: Period;
  editCourses: boolean; editExams: boolean; own: boolean;
  onCourses: (courses: CourseItem[]) => void;
  onExams: (items: ExamCourseItem[], period: Period) => void;
};
type Entry = { day: number; slot: number; date: string; inExam: boolean; course?: CourseItem; exam?: ExamCourseItem };
const weekdays = ['周一','周二','周三','周四','周五','周六','周日'];
const shortDate = (date: string) => date.slice(5).replace('-', '/');
export function dayOfWeek(start: string, week: number, day = 1) {
  const base = Date.parse(start);
  if (!Number.isFinite(base)) return '';
  return new Date(base + ((week - 1) * 7 + day - 1) * 86400000).toISOString().slice(0, 10);
}
export function weekOf(start: string, date: string) {
  const s = Date.parse(start);
  const d = Date.parse(date);
  if (!Number.isFinite(s) || !Number.isFinite(d)) return 1;
  return 1 + Math.floor((d - s) / 604800000);
}
function matchesWeek(item: CourseItem, date: string) {
  let week: number;
  if (item.semesterStart && item.startWeek && item.endWeek) {
    week = weekOf(item.semesterStart, date);
    if (week < item.startWeek || week > item.endWeek) return false;
  } else {
    // Older courses have no semester boundary. Keep the server's ISO parity.
    const thursday = new Date(date);
    thursday.setUTCDate(thursday.getUTCDate() + 4 - (thursday.getUTCDay() || 7));
    week = 1 + Math.floor((thursday.getTime() - Date.UTC(thursday.getUTCFullYear(),0,1)) / 604800000);
  }
  return item.weekParity === 'all' || (item.weekParity === 'odd') === (week % 2 === 1);
}
export function describeWeeks(c: CourseItem) {
  const range = c.startWeek ? c.startWeek === c.endWeek ? `第 ${c.startWeek} 周` : `第 ${c.startWeek}–${c.endWeek} 周` : '不限周次';
  return range + (c.weekParity === 'odd' ? ' · 单周' : c.weekParity === 'even' ? ' · 双周' : '');
}

export function WeeklyTimetable({ boot, calendar, courses, exams, period, own, editCourses, editExams, onCourses, onExams }: Props) {
  const mobile = useMobile();
  const { semesterStart: start, weekCount: count } = calendar;
  const current = weekOf(start, boot.today);
  const clamp = (n: number) => Math.min(count, Math.max(1, n));
  const [week, setWeek] = useState(clamp(current));
  const [editing, setEditing] = useState<Entry | null>(null);
  const [name, setName] = useState('');
  const [place, setPlace] = useState('');
  const [parity, setParity] = useState<CourseItem['weekParity']>('all');
  const [range, setRange] = useState([1, Math.min(16, count)]);
  const [examRange, setExamRange] = useState<number[] | null>(null);
  const [error, setError] = useState('');
  const dateAt = (w: number, day = 1) => dayOfWeek(start, w, day);
  const numbers = Array.from({ length: count }, (_, i) => i + 1);
  const slotLabel = (slot: number) => boot.classSlots.find(s => s.index === slot)?.label;
  const examPeriod = period.start ? [weekOf(start, period.start), weekOf(start, period.end)] : null;
  const oldPeriod = !!examPeriod && (examPeriod[0] < 1 || examPeriod[1] > count);
  const inExam = (date: string) => !!period.start && date >= period.start && date <= period.end;
  const makeCell = (day: number, slot: number): Entry => {
    const date = dateAt(week, day);
    return { day, slot, date, inExam: inExam(date),
      course: courses.find(c => c.weekday === day && c.slotIndex === slot && matchesWeek(c, date)),
      exam: exams.find(c => c.examDate === date && c.slotIndex === slot) };
  };
  const grid = boot.classSlots.map(s => weekdays.map((_, i) => makeCell(i + 1, s.index)));
  const active = grid.flat().filter(c => c.inExam ? c.exam : c.course).sort((a,b) => a.day - b.day || a.slot - b.slot);
  const open = (cell: Entry) => {
    const item = cell.inExam ? cell.exam : cell.course;
    const existing = cell.inExam ? null : cell.course;
    setEditing(cell);
    setName(item?.courseName || '');
    setPlace(item?.classroom || '');
    setParity(existing?.weekParity || 'all');
    const selected = clamp(weekOf(start,cell.date));
    const others = courses.filter(c => c !== existing && c.weekday === cell.day && c.slotIndex === cell.slot);
    const previous = Math.max(0,...others.map(c => c.endWeek || 0).filter(w => w < selected));
    const following = Math.min(count + 1,...others.map(c => c.startWeek || 0).filter(w => w > selected));
    setRange(existing?.startWeek ? [clamp(existing.startWeek),clamp(existing.endWeek!)] :
      [previous + 1, Math.min(following - 1, Math.max(selected,Math.min(16,count)))]);
    setError('');
  };
  const canEdit = editing?.inExam ? editExams : editCourses;
  const existing = editing?.inExam ? editing.exam : editing?.course;
  function saveCell(event: React.FormEvent) {
    event.preventDefault();
    if (!editing || !canEdit) return;
    const courseName = name.trim(), classroom = place.trim();
    if (!courseName) return setError('请填写名称');
    const { day, slot, date, inExam: exam, course } = editing;
    if (exam) {
      onExams([...exams.filter(c => c !== editing.exam), {
        examDate: date, slotIndex: slot, courseName, classroom, note: editing.exam?.note,
      }], period);
    } else {
      const [startWeek, endWeek] = range;
      const next = { weekday: day, slotIndex: slot, courseName, classroom, note: course?.note, weekParity: parity, semesterStart: start, startWeek, endWeek };
      const weeks = numbers.filter(n => matchesWeek(next,dateAt(n,day)));
      if (!weeks.length) return setError('请核对起止周和单双周，当前范围没有上课日期。');
      const rest = courses.filter(c => c !== course);
      const conflict = rest.find(c => c.weekday === day && c.slotIndex === slot &&
        (!c.semesterStart || weeks.some(w => matchesWeek(c,dateAt(w,day)))));
      if (conflict) return setError(`与「${conflict.courseName}」的${describeWeeks(conflict)}重叠，请调整周次。`);
      onCourses([...rest,next]);
      if (!weeks.includes(week)) setWeek(weeks[0]);
    }
    setEditing(null);
  }
  const remove = () => {
    if (!editing || !canEdit) return;
    if (editing.inExam) onExams(exams.filter(c => c !== editing.exam), period);
    else onCourses(courses.filter(c => c !== editing.course));
    setEditing(null);
  };
  const savePeriod = () => {
    if (!examRange || !editExams) return;
    const [a,b] = examRange;
    if (a > b || b - a >= 4) return setError('个人考试周可连续选择 1 至 4 周。');
    const next = {start: dateAt(a), end: dateAt(b,7)};
    const outside = exams.filter(e => e.examDate < next.start || e.examDate > next.end);
    if (outside.length) return setError(`「${outside[0].courseName}」在新范围之外，请先在原课表移除或调整考试。`);
    onExams(exams,next);
    setWeek(a);
    setExamRange(null);
  };
  const weekFields = (v: number[], update:(n:number[])=>void) => <div className="week-fields">
    {['开始周','结束周'].map((label,i) => <label key={label}>{label}
      <select className="ud-select" aria-label={label} value={v[i]} onChange={e => {
        const n = Number(e.target.value);
        update(i ? [Math.min(n, v[0]), n] : [n, Math.max(n, v[1])]);
        setError('');
      }}>
        {numbers.map(n => <option key={n} value={n}>第 {n} 周</option>)}
      </select>
    </label>)}
    <span>{dateAt(v[0])} 至 {dateAt(v[1],7)}</span>
  </div>;
  const openRange = () => {
    setError('');
    setExamRange(examPeriod && !oldPeriod ? examPeriod : [week, week]);
  };
  const periodText = !examPeriod ? '未填写' : oldPeriod || dateAt(examPeriod[0]) !== period.start || dateAt(examPeriod[1], 7) !== period.end
    ? period.start + ' 至 ' + period.end
    : examPeriod[0] === examPeriod[1] ? `第 ${examPeriod[0]} 周` : `第 ${examPeriod[0]}–${examPeriod[1]} 周`;
  return <section className="ud-card weekly-planner">
    <div className="week-controls">
      <button className="ud-btn" aria-label="上一周" disabled={week === 1} onClick={()=>setWeek(week - 1)}><ChevronLeft size={17}/></button>
      <label className="week-jump">
        <select aria-label="选择教学周" value={week} onChange={e=>setWeek(Number(e.target.value))}>
          {numbers.map(n=><option key={n} value={n}>第 {n} 周</option>)}
        </select>
        <ChevronDown size={16} aria-hidden="true"/>
        <span>{shortDate(dateAt(week))} – {shortDate(dateAt(week,7))}</span>
      </label>
      <button className="ud-btn" aria-label="下一周" disabled={week === count} onClick={()=>setWeek(week + 1)}><ChevronRight size={17}/></button>
    </div>
    <div className="exam-period">
      <span>{own ? '我的考试周' : '考试周'}　<strong>{periodText}</strong></span>
      {editExams ? <button type="button" className="week-link" onClick={openRange}>{examPeriod ? '调整考试周' : '填写考试周'}</button> :
        examPeriod && !oldPeriod ? <button className="week-link" onClick={()=>setWeek(examPeriod[0])}>查看考试</button> : null}
    </div>
    {grid[0]?.some(c=>c.inExam) && <p className="week-hint">考试周内暂停常规课程，仅显示已安排的考试。</p>}
    <table key={week} className="week-grid" aria-label={`第 ${week} 周课表`}>
      <thead><tr><th scope="col">节次</th>{weekdays.map((label,i) =>
        <th scope="col" key={label} className={dateAt(week,i+1)===boot.today?'is-today':''}>
          {label}<small>{dateAt(week,i+1).slice(-2)}</small>
        </th>)}</tr></thead>
      <tbody>{grid.map((cells,index) => <tr key={index}>
        <th scope="row">{boot.classSlots[index].index*2-1}–{boot.classSlots[index].index*2}
          <small>{boot.classSlots[index].start}</small>{!mobile && <small>{boot.classSlots[index].end}</small>}</th>
        {cells.map(cell => {
          const item = cell.inExam ? cell.exam : cell.course;
          const enabled = cell.inExam ? editExams : editCourses;
          const kind = cell.inExam ? '考试' : '课程';
          return <td key={cell.day}><button type="button" className={item ? (cell.inExam ? 'has-exam' : 'has-course') : ''}
            aria-label={`${weekdays[cell.day-1]} ${slotLabel(cell.slot)} ${item?.courseName || (enabled ? '添加' : '无') + kind}`}
            disabled={!item && !enabled} onClick={()=>open(cell)}>
            {item ? (mobile ? <span>{cell.inExam ? '考' : item.courseName.slice(0,2)}</span> : <span>{item.courseName}{item.classroom && <small>{item.classroom}</small>}</span>) : enabled ? <Plus size={15} aria-hidden="true"/> : '–'}
          </button></td>;
        })}
      </tr>)}</tbody>
    </table>
    <div className="week-agenda">
      {!active.length ? <p>{grid[0]?.some(c=>c.inExam) ? '本周暂无考试' : '本周暂无课程'}{(grid[0]?.some(c=>c.inExam) ? editExams : editCourses) && '，点上方空格添加。'}</p> :
        active.map(cell => {
          const item = cell.inExam ? cell.exam! : cell.course!;
          const slot = boot.classSlots.find(s=>s.index===cell.slot);
          return <button key={cell.date+cell.slot} onClick={()=>open(cell)}>
            <strong>{cell.inExam ? '考试 · ' : ''}{item.courseName}</strong>
            <span>{weekdays[cell.day-1] || ''}　{slot ? `${slot.start}–${slot.end}` : ''}{item.classroom && ' · '+item.classroom}</span>
            {!cell.inExam && <span>{describeWeeks(cell.course!)}</span>}
          </button>;
        })}
    </div>
    {!!(courses.length || exams.length) && <details className="week-all">
      <summary>全部安排 · {courses.length} 门课，{exams.length} 场考试</summary>
      {courses.map((c,i) => <button key={i} onClick={()=>open({day:c.weekday,slot:c.slotIndex,date:dateAt(c.startWeek||1,c.weekday),course:c,inExam:false})}>
        <strong>{c.courseName}</strong>
        <span>{weekdays[c.weekday-1]} · {slotLabel(c.slotIndex)} · {describeWeeks(c)}{c.semesterStart && c.semesterStart !== start && ' · 其他学期'}</span>
      </button>)}
      {exams.map(c=><button key={c.examDate+c.slotIndex} onClick={()=>open({day:new Date(c.examDate).getUTCDay()||7,slot:c.slotIndex,date:c.examDate,exam:c,inExam:true})}>
        <strong>考试 · {c.courseName}</strong><span>{c.examDate} · {slotLabel(c.slotIndex)}</span>
      </button>)}
    </details>}

    <Drawer open={!!examRange} title="我的考试周" subtitle="只影响自己的课表和免签" onClose={()=>setExamRange(null)}
      footer={<><button className="ud-btn" onClick={()=>setExamRange(null)}>取消</button>
        <button className="ud-btn primary" onClick={savePeriod}>确定周次</button></>}>
      {examRange && weekFields(examRange,setExamRange)}
      <p className="week-hint">选好起止周后，在周历里点对应节次添加考试。考试周内仅按考试安排计算考勤。</p>
      {error && <p role="alert" className="week-error">{error}</p>}
    </Drawer>
    <Drawer open={!!editing} title={editing ? `${weekdays[editing.day-1] || ''} · ${slotLabel(editing.slot)}` : ''}
      subtitle={editing ? (() => { const s = boot.classSlots.find(x => x.index === editing.slot); return `${editing.date}${s ? `　${s.start}–${s.end}` : ''}`; })() : ''}
      onClose={()=>setEditing(null)} footer={<>
        {existing && canEdit && <button className="ud-btn danger" onClick={remove}>移除</button>}
        <button className="ud-btn" onClick={()=>setEditing(null)}>{canEdit ? '取消' : '关闭'}</button>
        {canEdit && <button className="ud-btn primary" type="submit" form="week-entry">加入课表</button>}
      </>}>
      {editing && <form id="week-entry" className="week-form" onSubmit={saveCell}>
        <label>{editing.inExam ? '考试科目' : '课程名称'}<input className="ud-input" aria-label={editing.inExam ? '考试科目' : '课程名称'} required maxLength={80} value={name}
          disabled={!canEdit} onChange={e=>setName(e.target.value)} placeholder={editing.inExam ? '例如：数值分析期末考试' : '例如：高级机器学习'}/></label>
        <label>{editing.inExam ? '考场（选填）' : '教室（选填）'}<input className="ud-input" value={place} disabled={!canEdit} maxLength={80}
          placeholder="例如：主楼 302" onChange={e=>setPlace(e.target.value)}/></label>
        {editing.inExam ? <p className="week-hint">第 {weekOf(start,editing.date)} 周，仅此场考试</p> : canEdit ? <>
          {weekFields(range,setRange)}
          <label>上课频率<select className="ud-select" aria-label="上课频率" value={parity} onChange={e=>setParity(e.target.value as CourseItem['weekParity'])}>
            <option value="all">每周</option><option value="odd">单周</option><option value="even">双周</option>
          </select></label>
        </> : editing.course && <p>{describeWeeks(editing.course)}</p>}
        {error && <p role="alert" className="week-error">{error}</p>}
        {canEdit && <p className="week-hint">加入后是草稿，回到周历提交才会生效。</p>}
      </form>}
    </Drawer>
  </section>;
}
