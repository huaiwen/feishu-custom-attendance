export interface BootstrapData {
  mode: 'feishu' | 'demo';
  today: string;
  session: {userId: string; name: string; role: 'user' | 'group_admin' | 'org_admin'; isTeacher: boolean};
  classSlots: ClassSlot[];
  demoUsers?: {id:string; name:string; openId:string}[];
}
export type UserProfile = {id:string; name:string};

export interface ClassSlot {
  index: number;
  label: string;
  period: 'am' | 'pm';
  start: string;
  end: string;
}

export interface CourseItem {
  id?: string;
  weekday: number;
  slotIndex: number;
  courseName: string;
  classroom: string;
  weekParity: 'all' | 'odd' | 'even';
  semesterStart?: string;
  startWeek?: number;
  endWeek?: number;
  note?: string;
}

export interface ExamCourseItem {
  id?: string;
  examDate: string;
  slotIndex: number;
  courseName: string;
  classroom: string;
  note?: string;
}

export interface CourseChangeRequest {
  id: string;
  userId: string;
  userName: string;
  employeeNo: string;
  groupId: string;
  groupName: string;
  kind: 'regular' | 'exam';
  approverScope: 'teacher_group' | 'group_leader';
  approverLabel: string;
  status: 'pending' | 'approved' | 'rejected' | 'canceled';
  reason: string;
  payload: {
    courses?: any[];
    examStartDate?: string;
    examEndDate?: string;
  };
  prevSnapshot: {
    courses?: any[];
    examStartDate?: string;
    examEndDate?: string;
  };
  reviewerId: string | null;
  reviewerName: string;
  reviewNote: string;
  reviewedAt: string | null;
  createdAt: string;
  updatedAt: string;
  canReview: boolean;
  canCancel: boolean;
}

export interface AcademicCalendar { semesterStart: string; weekCount: number }

export interface CourseBundle {
  calendar: AcademicCalendar;
  slots: ClassSlot[];
  courses: CourseItem[];
  regular: {
    courses: CourseItem[];
    locked: boolean;
    lockedAt: string | null;
    pendingRequest: CourseChangeRequest | null;
  };
  exam: {
    courses: ExamCourseItem[];
    locked: boolean;
    lockedAt: string | null;
    examStartDate: string;
    examEndDate: string;
    pendingRequest: CourseChangeRequest | null;
  };
}
