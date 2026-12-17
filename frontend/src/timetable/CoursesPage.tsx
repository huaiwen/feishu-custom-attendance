import { WeeklyTimetable, dayOfWeek, describeWeeks } from './WeeklyTimetable';
import { MobileDate, useMobile } from '../components/MobileUI';
import React, { useEffect, useMemo, useState } from 'react';
import {
  ChevronDown, Unlock,
  CheckCircle2, XCircle, Send, Settings2,
} from 'lucide-react';
import { api, formatShanghaiDateTime } from '../api/client';
import type {
  BootstrapData, CourseBundle, CourseChangeRequest, CourseItem, ExamCourseItem, UserProfile,
} from './types';
import { Drawer } from '../components/Drawer';
import { StatusTag } from '../components/StatusTag';

interface Props {
  boot: BootstrapData;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

const WEEKDAY_NAME: Record<number, string> = {
  1: '周一', 2: '周二', 3: '周三', 4: '周四', 5: '周五', 6: '周六', 7: '周日',
};

function describeCourseDiff(req: CourseChangeRequest, slots: BootstrapData['classSlots']) {
  const slotLabel = (idx: number) => slots.find(s => s.index === idx)?.label || `第${idx}大节`;
  const lines: Array<{ kind: 'added' | 'removed' | 'changed' | 'meta'; text: string }> = [];

  if (req.kind === 'exam') {
    const prevRange = `${req.prevSnapshot?.examStartDate || '未设'} ~ ${req.prevSnapshot?.examEndDate || '未设'}`;
    const nextRange = `${req.payload?.examStartDate || '未设'} ~ ${req.payload?.examEndDate || '未设'}`;
    if (prevRange !== nextRange) {
      lines.push({ kind: 'meta', text: `考试周日期：${prevRange} → ${nextRange}` });
    }
    const prevMap = new Map<string, any>();
    for (const c of req.prevSnapshot?.courses || []) prevMap.set(`${c.examDate}:${c.slotIndex}`, c);
    const nextMap = new Map<string, any>();
    for (const c of req.payload?.courses || []) nextMap.set(`${c.examDate}:${c.slotIndex}`, c);

    for (const [k, prev] of prevMap.entries()) {
      const next = nextMap.get(k);
      if (!next) {
        lines.push({ kind: 'removed', text: `${prev.examDate} ${slotLabel(prev.slotIndex)}：${prev.courseName}${prev.classroom ? `（${prev.classroom}）` : ''}` });
      } else if (prev.courseName !== next.courseName || (prev.classroom || '') !== (next.classroom || '')) {
        lines.push({ kind: 'changed', text: `${prev.examDate} ${slotLabel(prev.slotIndex)}：${prev.courseName} → ${next.courseName}${next.classroom ? `（${next.classroom}）` : ''}` });
      }
    }
    for (const [k, next] of nextMap.entries()) {
      if (!prevMap.has(k)) {
        lines.push({ kind: 'added', text: `${next.examDate} ${slotLabel(next.slotIndex)}：${next.courseName}${next.classroom ? `（${next.classroom}）` : ''}` });
      }
    }
    return lines;
  }

  const describe = (c: CourseItem) => `${WEEKDAY_NAME[c.weekday]} ${slotLabel(c.slotIndex)} · ${c.courseName} · ${describeWeeks(c)}${c.classroom ? ' · ' + c.classroom : ''}`;
  const key = (c: CourseItem) => JSON.stringify([c.weekday, c.slotIndex, c.courseName, c.classroom, c.semesterStart, c.startWeek, c.endWeek, c.weekParity]);
  const prev = new Map((req.prevSnapshot?.courses || []).map(c => [key(c), c]));
  const next = new Map((req.payload?.courses || []).map(c => [key(c), c]));
  for (const [id, c] of prev) if (!next.has(id)) lines.push({ kind:'removed', text:describe(c) });
  for (const [id, c] of next) if (!prev.has(id)) lines.push({ kind:'added', text:describe(c) });
  return lines;
}

export function CoursesPage({ boot, onToast }: Props) {
  const isTeacher = Boolean(boot.session.isTeacher || boot.session.role === 'org_admin');
  const isManager = boot.session.role !== 'user' || isTeacher;

  const [tab, setTab] = useState<'week' | 'requests'>(location.hash === '#requests' ? 'requests' : 'week');
  const [users, setUsers] = useState<UserProfile[]>([]);
  const [targetUserId, setTargetUserId] = useState<string>(boot.session.userId || 'me');
  const [bundle, setBundle] = useState<CourseBundle | null>(null);
  const [requests, setRequests] = useState<CourseChangeRequest[]>([]);
  const [reqFilter, setReqFilter] = useState<'all' | 'pending'>('all');
  const [reqKindFilter, setReqKindFilter] = useState<'all' | 'regular' | 'exam'>('all');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  // Regular timetable draft state
  const [courses, setCourses] = useState<CourseItem[]>([]);
  const [regularDirty, setRegularDirty] = useState(false);
  const [regularDraftingChange, setRegularDraftingChange] = useState(false);

  // Exam timetable draft state
  const [examStartDate, setExamStartDate] = useState('');
  const [examEndDate, setExamEndDate] = useState('');
  const [examCourses, setExamCourses] = useState<ExamCourseItem[]>([]);
  const [examDirty, setExamDirty] = useState(false);
  const [examDraftingChange, setExamDraftingChange] = useState(false);

  const [calendarOpen, setCalendarOpen] = useState(false);
  const [termStart, setTermStart] = useState('');
  const [termWeeks, setTermWeeks] = useState(20);
  const latest = React.useRef(0);

  // Change request submission drawer
  const [changeReasonOpen, setChangeReasonOpen] = useState<'regular' | 'exam' | null>(null);
  const [changeReason, setChangeReason] = useState('');

  // Approval review drawer
  const [reviewingReq, setReviewingReq] = useState<CourseChangeRequest | null>(null);
  const [reviewNote, setReviewNote] = useState('');

  useEffect(() => {
    if (!isManager) return;
    const url = '/api/users';
    api<{ users: UserProfile[] }>(url).then(res => {
      setUsers(res.users || []);
      if (!boot.session.userId && res.users.length > 0) {
        setTargetUserId(res.users[0].id);
      }
    }).catch(() => {});
  }, [isManager, isTeacher, boot.session.role, boot.session.userId]);

  const loadRequests = async () => {
    try {
      const res = await api<{ requests: CourseChangeRequest[] }>('/api/course-change-requests');
      setRequests(res.requests || []);
    } catch (err: any) { onToast(err.message || '无法加载申请', 'error'); }
  };

  const loadBundle = async (uid: string, preserve?: 'regular' | 'exam' | 'both') => {
    if (!uid) return;
    const request = ++latest.current;
    if (!preserve) { setLoading(true); setBundle(null); }
    try {
      const res = await api<CourseBundle>(`/api/users/${encodeURIComponent(uid)}/courses`);
      if (request !== latest.current) return;
      setBundle(res);
      if (preserve !== 'regular' && !(preserve === 'both' && regularDirty)) {
        setCourses(res.regular.courses);
        setRegularDirty(false);
        setRegularDraftingChange(false);
      }
      if (preserve !== 'exam' && !(preserve === 'both' && examDirty)) {
        setExamStartDate(res.exam.examStartDate);
        setExamEndDate(res.exam.examEndDate);
        setExamCourses(res.exam.courses);
        setExamDirty(false);
        setExamDraftingChange(false);
      }
    } catch (e: any) {
      if (request === latest.current) onToast(e.message || '加载课表失败', 'error');
    } finally {
      if (request === latest.current) setLoading(false);
    }
  };

  useEffect(() => {
    void loadBundle(targetUserId);
    void loadRequests();
    return () => { latest.current++; };
  }, [targetUserId, boot.session.userId, boot.session.role]);

  const regularLocked = Boolean(bundle?.regular?.locked);
  const examLocked = Boolean(bundle?.exam?.locked);
  const regularPending = bundle?.regular?.pendingRequest || null;
  const examPending = bundle?.exam?.pendingRequest || null;
  const isViewingOther = Boolean(targetUserId && targetUserId !== 'me' && targetUserId !== boot.session.userId);
  const canUnlockRegular = isTeacher && (boot.session.role === 'org_admin' || isViewingOther);
  const canUnlockExam = isManager && (boot.session.role === 'org_admin' || isViewingOther);

  const mayEdit = !isViewingOther || isTeacher;
  const canEditRegularCells = mayEdit && !saving && !regularPending && (!regularLocked || regularDraftingChange);
  const canEditExamCells = !saving && !isViewingOther && !examPending && (!examLocked || examDraftingChange);

  const pendingReviewCount = useMemo(
    () => requests.filter(r => r.status === 'pending' && r.canReview).length,
    [requests],
  );
  const myPendingCount = useMemo(
    () => requests.filter(r => r.status === 'pending' && r.userId === boot.session.userId).length,
    [requests, boot.session.userId],
  );

  const filteredRequests = useMemo(() => {
    return requests.filter(r => {
      if (reqFilter === 'pending' && r.status !== 'pending') return false;
      if (reqKindFilter !== 'all' && r.kind !== reqKindFilter) return false;
      return true;
    });
  }, [requests, reqFilter, reqKindFilter]);

  // First-time initial lock for Regular timetable
  const handleInitialLockRegular = async () => {
    if (!confirm('确认提交课程？首次提交后会锁定，之后修改需教师（管理员）审批。')) return;
    setSaving(true);
    try {
      const res = await api<CourseBundle>(`/api/users/${encodeURIComponent(targetUserId)}/courses`, { courses }, 'PUT');
      setBundle(res);
      setCourses(res.regular.courses);
      setRegularDirty(false);
      onToast('常规课表已生效', 'success');
    } catch (err: any) {
      onToast(err.message || '保存失败', 'error');
    } finally {
      setSaving(false);
    }
  };

  // First-time initial lock for Exam-week timetable
  const handleInitialLockExam = async () => {
    if (!examStartDate || !examEndDate || examStartDate > examEndDate) {
      return onToast('请先设置有效的考试周起止日期', 'error');
    }
    if (!confirm(`确认提交 ${examStartDate} 至 ${examEndDate} 的 ${examCourses.length} 场考试？这段时间暂停常规课程，之后修改需组长审批。`)) return;
    setSaving(true);
    try {
      const res = await api<CourseBundle>(`/api/users/${encodeURIComponent(targetUserId)}/exam-courses`, {
        examStartDate,
        examEndDate,
        courses: examCourses,
      }, 'PUT');
      setBundle(res);
      setExamCourses(res.exam.courses);
      setExamDirty(false);
      onToast('考试周课表已提交并锁定生效', 'success');
    } catch (err: any) {
      onToast(err.message || '保存失败', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleSubmitChangeRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!changeReasonOpen || !changeReason.trim()) return;
    setSaving(true);
    try {
      const body: any = {
        kind: changeReasonOpen,
        reason: changeReason.trim(),
        ...(isViewingOther ? { userId: targetUserId } : {}),
      };
      if (changeReasonOpen === 'regular') {
        body.courses = courses;
      } else {
        body.examStartDate = examStartDate;
        body.examEndDate = examEndDate;
        body.courses = examCourses;
      }
      await api('/api/course-change-requests', body, 'POST');
      onToast(
        changeReasonOpen === 'regular'
          ? '常规课表修改申请已提交，等待教师（管理员）审批'
          : '考试周课表修改申请已提交，等待组长审批',
        'success',
      );
      setChangeReasonOpen(null);
      setChangeReason('');
      await Promise.all([loadBundle(targetUserId, changeReasonOpen === 'regular' ? 'exam' : 'regular'), loadRequests()]);
    } catch (err: any) {
      onToast(err.message || '提交申请失败', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleReviewRequest = async (decision: 'approved' | 'rejected') => {
    if (!reviewingReq) return;
    setSaving(true);
    try {
      await api(`/api/course-change-requests/${encodeURIComponent(reviewingReq.id)}/review`, {
        decision,
        reviewNote,
      }, 'POST');
      onToast(decision === 'approved' ? '已同意该课表修改申请，新课表已立即生效' : '已驳回该课表修改申请', 'success');
      setReviewingReq(null);
      setReviewNote('');
      await Promise.all([loadBundle(targetUserId, 'both'), loadRequests()]);
    } catch (err: any) {
      onToast(err.message || '审核失败', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleCancelRequest = async (reqId: string) => {
    if (!confirm('确定撤回这条课表修改申请吗？')) return;
    try {
      await api(`/api/course-change-requests/${encodeURIComponent(reqId)}/cancel`, {}, 'POST');
      onToast('已撤回课表修改申请', 'success');
      await Promise.all([loadBundle(targetUserId, 'both'), loadRequests()]);
    } catch (err: any) {
      onToast(err.message || '撤回失败', 'error');
    }
  };

  const handleUnlock = async (kind: 'regular' | 'exam') => {
    const label = kind === 'regular' ? '常规课表' : '考试周课表';
    if (!confirm(`确定解锁该成员的${label}吗？解锁后对方可重新直接设置一次并再次自动锁定。`)) return;
    try {
      const res = await api<CourseBundle>(`/api/users/${encodeURIComponent(targetUserId)}/courses/unlock`, { kind }, 'POST');
      setBundle(res);
      onToast(`已解锁${label}`, 'success');
    } catch (err: any) {
      onToast(err.message || '解锁失败', 'error');
    }
  };

  const openCalendar = () => {
    if (!bundle) return;
    setTermStart(bundle.calendar.semesterStart);
    setTermWeeks(bundle.calendar.weekCount);
    setCalendarOpen(true);
  };
  const saveCalendar = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!termStart || new Date(termStart).getUTCDay() !== 1) return onToast('第 1 周请选择周一', 'error');
    if (!confirm('确认修改全员课表使用的学期？已保存的课程和考试仍按原日期生效。')) return;
    setSaving(true);
    try {
      await api('/api/academic-calendar', { semesterStart: termStart, weekCount: termWeeks }, 'PUT');
      setCalendarOpen(false);
      await loadBundle(targetUserId);
      onToast('学期设置已更新', 'success');
    } catch (e: any) { onToast(e.message || '保存失败', 'error'); }
    finally { setSaving(false); }
  };

  function actions(kind: 'regular' | 'exam') {
    if (!bundle) return null;
    const regular = kind === 'regular';
    const locked = regular ? regularLocked : examLocked;
    const dirty = regular ? regularDirty : examDirty;
    const pending = regular ? regularPending : examPending;
    const drafting = regular ? regularDraftingChange : examDraftingChange;
    const startDraft = regular ? setRegularDraftingChange : setExamDraftingChange;
    const unlock = regular ? canUnlockRegular : canUnlockExam;
    const label = regular ? '课程' : '考试';
    const reviewer = regular ? '教师' : '组长';
    const allowed = regular ? mayEdit : !isViewingOther;
    function reset() {
      if (!bundle || (dirty && !confirm('放弃这部分尚未提交的修改？'))) return;
      if (regular) {
        setCourses(bundle.regular.courses);
        setRegularDirty(false);
      } else {
        setExamStartDate(bundle.exam.examStartDate);
        setExamEndDate(bundle.exam.examEndDate);
        setExamCourses(bundle.exam.courses);
        setExamDirty(false);
      }
      startDraft(false);
    }
    return <div className="week-actions">
      <span><strong>{label}</strong>　{pending ? '待' + reviewer + '审批' : dirty ? '草稿未提交' : locked ? '已锁定' : !allowed ? '本人填写' : '未提交'}</span>
      {<>
        {pending ? <>
          {pending.canReview && <button className="ud-btn" disabled={saving} onClick={()=>{setReviewingReq(pending);setReviewNote('');}}>审核</button>}
          {pending.canCancel && <button className="ud-btn" disabled={saving} onClick={()=>handleCancelRequest(pending.id)}>撤回申请</button>}
        </> : <>
          {locked && !drafting && unlock && <button className="ud-btn" disabled={saving} onClick={()=>handleUnlock(kind)}><Unlock size={14}/>解锁</button>}
          {allowed && (drafting ? <>
            <button className="ud-btn" disabled={saving} onClick={reset}>取消</button>
            <button className="ud-btn primary" disabled={saving || !dirty} onClick={()=>{setChangeReason('');setChangeReasonOpen(kind);}}>提交{reviewer}审批</button>
          </> : locked ? <button className="ud-btn" disabled={saving} onClick={()=>startDraft(true)}>申请修改{label}</button>
            : <>
              {dirty && <button className="ud-btn" disabled={saving} onClick={reset}>重置</button>}
              <button className="ud-btn primary" disabled={saving || (regular ? !dirty && courses.length === 0 : !examStartDate || !examEndDate)}
                onClick={regular ? handleInitialLockRegular : handleInitialLockExam}>提交{label}</button>
            </>)}
        </>}
      </>}
    </div>;
  }

  const mobile = useMobile();
  const anyUnsaved = regularDirty || examDirty;
  useEffect(() => {
    if (!anyUnsaved) return;
    const guard = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = true; };
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, [anyUnsaved]);
  useEffect(() => {
    const refresh = () => { if (!document.hidden && !saving) {
      void loadRequests();
      if (!anyUnsaved && !regularDraftingChange && !examDraftingChange && !calendarOpen) void loadBundle(targetUserId, 'both');
    }};
    document.addEventListener('visibilitychange',refresh);
    return () => document.removeEventListener('visibilitychange',refresh);
  }, [targetUserId,saving,anyUnsaved,regularDraftingChange,examDraftingChange,calendarOpen]);

  return (
    <div className="courses-page">
      {/* Sub-tabs */}
      <div className="ud-tabs timetable-tabs">
        <button className={`ud-tab ${tab === 'week' ? 'active' : ''}`} onClick={() => setTab('week')}>周课表{(regularDirty || examDirty) && ' · 草稿'}</button>
        <button className={`ud-tab ${tab === 'requests' ? 'active' : ''}`} onClick={() => {setTab('requests'); void loadRequests();}}>
          {mobile ? (isManager ? '变更审批' : '我的申请') : (isManager ? '课表变更审批' : '我的变更申请')}
          {(pendingReviewCount > 0 || myPendingCount > 0) && (
            <span className="ud-tag red" style={{ marginLeft: 5, padding: '0 6px', fontSize: 10 }}>
              {pendingReviewCount || myPendingCount}
            </span>
          )}
        </button>
      </div>

      {/* Member selector bar for managers/teachers when viewing regular or exam tab */}
      {tab !== 'requests' && isManager && (users.length > 0 || boot.session.userId) && (
        <div className="ud-card" style={{ marginBottom: 12 }}>
          <div className="ud-toolbar course-target" style={{ padding: '10px 14px' }}>
            <span style={{ fontSize: 13, color: 'var(--ink-secondary)' }}>{mobile ? '查看成员' : '当前查看课表：'}</span>
            <label className={mobile ? 'm-picker' : undefined}>
              {mobile && <><span>{(users.find(u=>u.id===targetUserId)?.name || boot.session.name)}{targetUserId===boot.session.userId && '（本人）'}</span><ChevronDown size={16}/></>}
              <select
              className="ud-select"
              aria-label="查看成员课表" disabled={saving} style={{ width: 200 }}
              value={targetUserId}
              onChange={e => {
                const nextId = e.target.value;
                if (anyUnsaved && !confirm('当前课表草稿尚未提交，切换成员将丢失未保存的修改，确定继续？')) return;
                setTargetUserId(nextId);
              }}
            >
              {boot.session.userId && !users.some(u => u.id === boot.session.userId) && (
                <option value={boot.session.userId}>{boot.session.name}（本人）</option>
              )}
              {users.map(u => (
                <option key={u.id} value={u.id}>
                  {u.name}{u.id === boot.session.userId ? '（本人）' : ''}
                </option>
              ))}
            </select></label>
            {isTeacher && (
              <button type="button" className="ud-btn sm" style={{ marginLeft: 'auto' }} disabled={!bundle || saving || anyUnsaved} onClick={openCalendar}>
                <Settings2 size={13} />
                学期设置
              </button>
            )}
          </div>
        </div>
      )}

      {tab === 'week' && (loading ? <p className="week-hint">正在加载课表…</p> : !bundle ?
        <button className="ud-btn" onClick={()=>loadBundle(targetUserId)}>重新加载课表</button> : <>
        <WeeklyTimetable key={targetUserId + bundle.calendar.semesterStart + bundle.calendar.weekCount}
          boot={boot} calendar={bundle.calendar} courses={courses} exams={examCourses}
          period={{start:examStartDate,end:examEndDate}} own={!isViewingOther}
          editCourses={canEditRegularCells} editExams={canEditExamCells}
          onCourses={items => {setCourses(items);setRegularDirty(true);}}
          onExams={(items, period) => {
            setExamCourses(items);setExamStartDate(period.start);setExamEndDate(period.end);setExamDirty(true);
          }}/>
        <section className="ud-card week-save">
          {actions('regular')}
          {actions('exam')}
          <p>课程和考试分别提交。首次提交后锁定，课程修改由教师（管理员）审批，考试修改由组长审批。</p>
        </section>
      </>)}

      {/* ==================== TAB 3: CHANGE REQUESTS & APPROVALS ==================== */}
      {tab === 'requests' && (
        <div className="ud-card">
          <div className="ud-toolbar" style={{ flexWrap: 'wrap', gap: 8 }}>
            <div style={{ display: 'flex', gap: 6 }}>
              <button className={`ud-btn sm ${reqFilter === 'all' ? 'primary' : ''}`} onClick={() => setReqFilter('all')}>
                全部（{requests.length}）
              </button>
              <button className={`ud-btn sm ${reqFilter === 'pending' ? 'primary' : ''}`} onClick={() => setReqFilter('pending')}>
                仅看待审核
              </button>
            </div>
            <div style={{ display: 'flex', gap: 6, marginLeft: 'auto', flexWrap: 'wrap' }}>
              <select className="ud-select" style={{ width: 140 }} value={reqKindFilter} onChange={e => setReqKindFilter(e.target.value as any)}>
                <option value="all">全部课表类型</option>
                <option value="regular">常规课表（教师/管理员）</option>
                <option value="exam">考试周课表（组长）</option>
              </select>
            </div>
          </div>

          <div className="ud-card-body">
            {filteredRequests.length === 0 ? (
              <div style={{ textAlign: 'center', padding: 40, color: 'var(--ink-secondary)', fontSize: 13 }}>
                暂无课表修改申请记录。
              </div>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12 }}>
                {filteredRequests.map(req => {
                  const diffLines = describeCourseDiff(req, boot.classSlots);
                  return (
                    <div key={req.id} style={{ padding: 14, borderRadius: 8, border: '1px solid var(--border-card)', background: 'var(--bg-surface)', display: 'grid', gap: 10 }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <strong style={{ fontSize: 14 }}>{req.userName}</strong>
                          {req.groupName && <span style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>{req.groupName}</span>}
                          <span className={`ud-tag ${req.kind === 'regular' ? 'purple' : 'blue'}`}>
                            {req.kind === 'regular' ? '常规课表 · 需教师审批' : '考试周课表 · 组长可审'}
                          </span>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <StatusTag status={req.status} text={req.status === 'pending' ? '待审核' : req.status === 'canceled' ? '已撤回' : undefined} />
                          <span className="tabular" style={{ fontSize: 11, color: 'var(--ink-tertiary)' }}>
                            {formatShanghaiDateTime(req.createdAt)}
                          </span>
                        </div>
                      </div>

                      <div style={{ fontSize: 13 }}>
                        <strong style={{ color: 'var(--ink-secondary)' }}>修改原因：</strong>{req.reason}
                      </div>

                      <div style={{ padding: '10px 12px', borderRadius: 6, background: 'var(--bg-sidebar)', display: 'grid', gap: 4, fontSize: 12 }}>
                        <div style={{ fontWeight: 600, color: 'var(--ink-secondary)', marginBottom: 2 }}>变更内容对比：</div>
                        {diffLines.length === 0 ? (
                          <div style={{ color: 'var(--ink-tertiary)' }}>课程条目无实质增删变化</div>
                        ) : diffLines.map((line, i) => (
                          <div
                            key={i}
                            style={{
                              color: line.kind === 'added'
                                ? 'var(--green-ink)'
                                : line.kind === 'removed'
                                  ? 'var(--red-ink)'
                                  : line.kind === 'changed'
                                    ? 'var(--amber-ink)'
                                    : 'var(--lark-blue)',
                            }}
                          >
                            {line.kind === 'added' ? '+ 新增：' : line.kind === 'removed' ? '- 移除：' : line.kind === 'changed' ? '~ 调整：' : '• '}
                            {line.text}
                          </div>
                        ))}
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
                        <div style={{ color: 'var(--ink-secondary)' }}>
                          {req.reviewerName ? (
                            <>审批人：{req.reviewerName} · {formatShanghaiDateTime(req.reviewedAt)}{req.reviewNote ? ` · 意见：${req.reviewNote}` : ''}</>
                          ) : (
                            <>等待{req.kind === 'regular' ? '教师（管理员）' : '所在分组组长'}审批</>
                          )}
                        </div>
                        <div style={{ display: 'flex', gap: 8 }}>
                          {req.canCancel && (
                            <button type="button" className="ud-btn sm" onClick={() => handleCancelRequest(req.id)}>
                              撤回
                            </button>
                          )}
                          {req.canReview && (
                            <button
                              type="button"
                              className="ud-btn sm primary"
                              onClick={() => { setReviewingReq(req); setReviewNote(''); }}
                            >
                              审核处理
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Submit Course Change Request Drawer */}
      <Drawer
        open={Boolean(changeReasonOpen)}
        title={changeReasonOpen === 'regular' ? '提交常规课表修改申请' : '提交考试周课表修改申请'}
        subtitle={changeReasonOpen === 'regular' ? '需教师（管理员）审批同意后新课表才会生效' : '需所在分组组长审批同意后新考试安排才会生效'}
        onClose={() => setChangeReasonOpen(null)}
        footer={
          <>
            <button type="button" className="ud-btn" onClick={() => setChangeReasonOpen(null)}>取消</button>
            <button type="submit" form="course-change-reason-form" className="ud-btn primary" disabled={saving || !changeReason.trim()}>
              <Send size={13} />{saving ? '提交中…' : '确认提交审批'}
            </button>
          </>
        }
      >
        <form id="course-change-reason-form" onSubmit={handleSubmitChangeRequest}>
          <div className="ud-field">
            <label className="ud-field-label">修改原因说明 *</label>
            <textarea
              className="ud-textarea"
              value={changeReason}
              onChange={e => setChangeReason(e.target.value)}
              placeholder={changeReasonOpen === 'regular'
                ? '例如：补选了周三上午《计算机视觉》，或原周二课程调课至周四'
                : '例如：《机器学习》考试改期至周五下午，补充考场信息'}
              required
            />
          </div>
        </form>
      </Drawer>

      {/* Review Approval Drawer */}
      <Drawer
        open={Boolean(reviewingReq)}
        title="审批课表修改申请"
        subtitle={reviewingReq ? `${reviewingReq.userName} · ${reviewingReq.kind === 'regular' ? '常规课表（教师/管理员审批）' : '考试周课表（组长审批）'}` : ''}
        onClose={() => setReviewingReq(null)}
        footer={
          <>
            <button type="button" className="ud-btn danger" disabled={saving} onClick={() => handleReviewRequest('rejected')}>
              <XCircle size={14} />驳回
            </button>
            <button type="button" className="ud-btn primary" disabled={saving} onClick={() => handleReviewRequest('approved')}>
              <CheckCircle2 size={14} />同意并立即生效
            </button>
          </>
        }
      >
        {reviewingReq && (
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12 }}>
            <div style={{ padding: 12, borderRadius: 8, background: 'var(--bg-sidebar)', fontSize: 13, lineHeight: 1.7 }}>
              <div><strong>申请人：</strong>{reviewingReq.userName}{reviewingReq.groupName ? `（${reviewingReq.groupName}）` : ''}</div>
              <div><strong>课表类型：</strong>{reviewingReq.kind === 'regular' ? '常规课表' : '考试周课表'}</div>
              <div><strong>修改原因：</strong>{reviewingReq.reason}</div>
            </div>
            <div style={{ padding: 12, borderRadius: 8, border: '1px solid var(--border-subtle)', fontSize: 12, display: 'grid', gap: 4 }}>
              <strong>具体变更明细：</strong>
              {describeCourseDiff(reviewingReq, boot.classSlots).map((l, idx) => (
                <div
                  key={idx}
                  style={{
                    color: l.kind === 'added' ? 'var(--green-ink)' : l.kind === 'removed' ? 'var(--red-ink)' : l.kind === 'changed' ? 'var(--amber-ink)' : 'var(--lark-blue)',
                  }}
                >
                  {l.kind === 'added' ? '+ 新增：' : l.kind === 'removed' ? '- 移除：' : l.kind === 'changed' ? '~ 调整：' : '• '}
                  {l.text}
                </div>
              ))}
            </div>
            <div className="ud-field">
              <label className="ud-field-label">审批意见（选填）</label>
              <textarea
                className="ud-textarea"
                value={reviewNote}
                onChange={e => setReviewNote(e.target.value)}
                placeholder="例如：已核对教务选课/考试通知，同意修改"
              />
            </div>
          </div>
        )}
      </Drawer>

      <Drawer open={calendarOpen} title="学期设置" subtitle="全员共用，考试周由每个人自己填" onClose={()=>setCalendarOpen(false)}
        footer={<><button className="ud-btn" onClick={()=>setCalendarOpen(false)}>取消</button>
          <button className="ud-btn primary" form="calendar-form" type="submit" disabled={saving}>保存学期</button></>}>
        <form id="calendar-form" className="week-form" onSubmit={saveCalendar}>
          <div>第 1 周的周一
            {mobile ? <MobileDate label="第 1 周的周一" value={termStart} onChange={setTermStart}/> :
              <input aria-label="第 1 周的周一" className="ud-input" type="date" value={termStart} onChange={e=>setTermStart(e.target.value)} required/>}
          </div>
          <label>学期周数<input className="ud-input" type="number" min={1} max={52} required value={termWeeks||''} onChange={e=>setTermWeeks(Number(e.target.value))}/></label>
          {termStart && termWeeks > 0 && termWeeks <= 52 && <p className="week-hint">学期结束于 {dayOfWeek(termStart,termWeeks,7)}。已保存的课程和考试保留原日期。</p>}
          <a className="week-link" href="https://uaa.imu.edu.cn/info/1032/2863.htm" target="_blank" rel="noopener noreferrer">查看内大教务处 2026 年校历</a>
        </form>
      </Drawer>
    </div>
  );
}
