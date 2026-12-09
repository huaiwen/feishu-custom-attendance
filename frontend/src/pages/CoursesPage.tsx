import React, { useEffect, useState } from 'react';
import { BookOpen, Save, Trash2, Info } from 'lucide-react';
import { api } from '../api/client';
import type { BootstrapData, CourseItem, UserProfile } from '../types';
import { Drawer } from '../components/Drawer';

interface Props {
  boot: BootstrapData;
  onToast: (msg: string, type?: 'info' | 'success' | 'error') => void;
}

const WEEKDAYS = [
  { num: 1, label: '周一' },
  { num: 2, label: '周二' },
  { num: 3, label: '周三' },
  { num: 4, label: '周四' },
  { num: 5, label: '周五' },
  { num: 6, label: '周六' },
  { num: 7, label: '周日' },
];

export function CoursesPage({ boot, onToast }: Props) {
  const isManager = boot.session.role !== 'user';
  const [users, setUsers] = useState<UserProfile[]>([]);
  const [targetUserId, setTargetUserId] = useState<string>(boot.session.userId || 'me');
  const [courses, setCourses] = useState<CourseItem[]>([]);
  const [dirty, setDirty] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  // Cell editor drawer
  const [editingCell, setEditingCell] = useState<{ weekday: number; slotIndex: number } | null>(null);
  const [courseName, setCourseName] = useState('');
  const [classroom, setClassroom] = useState('');
  const [weekParity, setWeekParity] = useState<'all' | 'odd' | 'even'>('all');

  useEffect(() => {
    if (isManager) {
      api<{ users: UserProfile[] }>('/api/users').then(res => {
        setUsers(res.users);
        if (!boot.session.userId && res.users.length > 0) {
          setTargetUserId(res.users[0].id);
        }
      }).catch(() => {});
    }
  }, [isManager]);

  const loadCourses = async (uid = targetUserId) => {
    if (!uid) return;
    setLoading(true);
    try {
      const res = await api<{ courses: CourseItem[] }>(`/api/users/${encodeURIComponent(uid)}/courses`);
      setCourses(res.courses);
      setDirty(false);
    } catch (e: any) {
      onToast(e.message || '加载课表失败', 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { loadCourses(targetUserId); }, [targetUserId]);

  const findCourse = (weekday: number, slotIndex: number) =>
    courses.find(c => c.weekday === weekday && c.slotIndex === slotIndex);

  const openCell = (weekday: number, slotIndex: number) => {
    const existing = findCourse(weekday, slotIndex);
    setEditingCell({ weekday, slotIndex });
    setCourseName(existing?.courseName || '');
    setClassroom(existing?.classroom || '');
    setWeekParity(existing?.weekParity || 'all');
  };

  const applyCell = (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingCell || !courseName.trim()) return;
    setCourses(prev => [
      ...prev.filter(c => !(c.weekday === editingCell.weekday && c.slotIndex === editingCell.slotIndex)),
      {
        weekday: editingCell.weekday,
        slotIndex: editingCell.slotIndex,
        courseName: courseName.trim(),
        classroom: classroom.trim(),
        weekParity,
      },
    ]);
    setDirty(true);
    setEditingCell(null);
  };

  const removeCell = () => {
    if (!editingCell) return;
    setCourses(prev => prev.filter(c => !(c.weekday === editingCell.weekday && c.slotIndex === editingCell.slotIndex)));
    setDirty(true);
    setEditingCell(null);
  };

  const handleSaveAll = async () => {
    setSaving(true);
    try {
      const res = await api<{ courses: CourseItem[] }>(`/api/users/${encodeURIComponent(targetUserId)}/courses`, { courses }, 'PUT');
      setCourses(res.courses);
      setDirty(false);
      onToast('课表已保存，上下线与共享工位状态已自动联动更新', 'success');
    } catch (err: any) {
      onToast(err.message || '保存失败', 'error');
    } finally {
      setSaving(false);
    }
  };

  const slotInfo = editingCell ? boot.classSlots.find(s => s.index === editingCell.slotIndex) : null;
  const dayInfo = editingCell ? WEEKDAYS.find(w => w.num === editingCell.weekday) : null;

  return (
    <div>
      <div className="ud-banner">
        <Info size={16} style={{ flexShrink: 0, marginTop: 2 }} />
        <div>
          按照 <strong>内蒙古大学作息时间</strong>（上午 08:00–09:40、10:00–11:40；下午 14:00–15:40、16:00–17:40），点击对应时间格标出「什么课、在哪上」后保存即可。
          标记有课的时段将自动显示为 <strong>「上课中」并免登（不计未上线）</strong>，同时把你绑定的共享/固定工位在该半天自动释放给同组同学。
        </div>
      </div>

      <div className="ud-card">
        <div className="ud-toolbar">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <BookOpen size={16} color="var(--lark-blue)" />
            <strong style={{ fontSize: 14 }}>每周课表标记（已标 {courses.length} 节大课）</strong>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginLeft: 'auto', flexWrap: 'wrap' }}>
            {isManager && users.length > 0 && (
              <select
                className="ud-select"
                style={{ width: 180 }}
                value={targetUserId}
                onChange={e => setTargetUserId(e.target.value)}
              >
                {users.map(u => (
                  <option key={u.id} value={u.id}>
                    {u.name}{u.id === boot.session.userId ? '（本人）' : ''}
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              className={`ud-btn primary ${dirty ? '' : ''}`}
              disabled={saving || !dirty}
              onClick={handleSaveAll}
            >
              <Save size={14} />{saving ? '保存中…' : dirty ? '保存课表变更' : '已保存'}
            </button>
          </div>
        </div>

        <div className="ud-table-wrap">
          {loading ? (
            <div style={{ padding: 40, textAlign: 'center', color: 'var(--ink-secondary)' }}>正在加载课表…</div>
          ) : (
            <table className="course-grid">
              <thead>
                <tr>
                  <th style={{ width: 120 }}>节次 / 时间</th>
                  {WEEKDAYS.map(w => <th key={w.num}>{w.label}</th>)}
                </tr>
              </thead>
              <tbody>
                {boot.classSlots.map(slot => (
                  <tr key={slot.index}>
                    <td style={{ padding: '10px 12px', background: 'var(--bg-sidebar)', verticalAlign: 'middle' }}>
                      <div style={{ fontWeight: 600, fontSize: 13 }}>{slot.label}</div>
                      <div style={{ fontSize: 11, color: 'var(--ink-secondary)' }} className="tabular">
                        {slot.start}–{slot.end}
                      </div>
                    </td>
                    {WEEKDAYS.map(w => {
                      const item = findCourse(w.num, slot.index);
                      return (
                        <td key={w.num} className="course-slot-cell">
                          <button
                            type="button"
                            className={`course-cell-btn ${item ? 'has-course' : ''}`}
                            onClick={() => openCell(w.num, slot.index)}
                          >
                            {item ? (
                              <>
                                <div style={{ fontWeight: 600, fontSize: 12, color: 'var(--lark-blue-hover)', lineHeight: 1.3 }}>
                                  {item.courseName}
                                </div>
                                {item.classroom && (
                                  <div style={{ fontSize: 11, color: 'var(--ink-secondary)' }}>{item.classroom}</div>
                                )}
                                {item.weekParity !== 'all' && (
                                  <span className="ud-tag blue" style={{ fontSize: 10, padding: '0 4px', marginTop: 2 }}>
                                    {item.weekParity === 'odd' ? '单周' : '双周'}
                                  </span>
                                )}
                              </>
                            ) : (
                              <span style={{ fontSize: 11, color: 'var(--ink-tertiary)', textAlign: 'center', width: '100%' }}>
                                + 标记有课
                              </span>
                            )}
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      <Drawer
        open={Boolean(editingCell)}
        title={editingCell ? `${dayInfo?.label} · ${slotInfo?.label}` : ''}
        subtitle={slotInfo ? `内蒙古大学作息：${slotInfo.start} – ${slotInfo.end}` : ''}
        onClose={() => setEditingCell(null)}
        footer={
          <>
            {editingCell && findCourse(editingCell.weekday, editingCell.slotIndex) && (
              <button type="button" className="ud-btn danger" style={{ marginRight: 'auto' }} onClick={removeCell}>
                <Trash2 size={14} />清除此节
              </button>
            )}
            <button type="button" className="ud-btn" onClick={() => setEditingCell(null)}>取消</button>
            <button type="submit" form="course-cell-form" className="ud-btn primary">确定</button>
          </>
        }
      >
        <form id="course-cell-form" onSubmit={applyCell}>
          <div className="ud-field">
            <label className="ud-field-label">课程名称 *</label>
            <input
              className="ud-input"
              placeholder="例如：高级机器学习 / 专业英语 / 学术讨论课"
              value={courseName}
              onChange={e => setCourseName(e.target.value)}
              autoFocus
              required
            />
          </div>
          <div className="ud-field">
            <label className="ud-field-label">上课地点（选填）</label>
            <input
              className="ud-input"
              placeholder="例如：主楼 302 / 南校区 / 计算机楼 205"
              value={classroom}
              onChange={e => setClassroom(e.target.value)}
            />
          </div>
          <div className="ud-field">
            <label className="ud-field-label">周次规律</label>
            <select className="ud-select" value={weekParity} onChange={e => setWeekParity(e.target.value as any)}>
              <option value="all">每周都有</option>
              <option value="odd">仅单周</option>
              <option value="even">仅双周</option>
            </select>
          </div>
        </form>
      </Drawer>
    </div>
  );
}
