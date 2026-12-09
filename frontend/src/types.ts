export type UserRole = 'user' | 'group_admin' | 'org_admin';
export type MemberType = 'teacher' | 'phd' | 'master' | 'staff' | 'visitor';
export type SeatType = 'dedicated' | 'shared' | 'flexible';

export interface ClassSlot {
  index: number;
  label: string;
  period: 'am' | 'pm';
  start: string;
  end: string;
}

export interface SessionInfo {
  openId: string;
  userId: string | null;
  name: string;
  avatarUrl: string;
  role: UserRole;
  actualRole: UserRole;
  managedGroupIds: string[];
  managedLocationIds: string[];
  groupId: string | null;
  isBootstrapAdmin: boolean;
  previewing: boolean;
}

export interface BootstrapData {
  mode: 'feishu' | 'demo';
  timezone: string;
  today: string;
  now: string;
  session: SessionInfo;
  classSlots: ClassSlot[];
  memberTypeLabels: Record<string, string>;
  correctionReasons: Record<string, string>;
  previewGroups: Array<{ id: string; name: string }>;
  previewLocations: Array<{ id: string; name: string; shortName: string }>;
  demoUsers?: Array<{ id: string; openId: string; name: string; role: UserRole; memberType: MemberType }>;
  integration: {
    feishuConfigured: boolean;
    appId: string | null;
    mapConfigured: boolean;
    remindersEnabled: boolean;
    workflowsEnabled: boolean;
    ledgerUrl: string | null;
  };
}

export interface UserWorkstation {
  assignmentId: string;
  workstationId: string;
  locationId: string;
  locationName: string;
  locationShortName: string;
  locationColor: string;
  zone: string;
  buildingRoom: string;
  code: string;
  displayCode: string;
  seatPrefix: string;
  seatType: SeatType;
  isPrimary: boolean;
  note: string;
  label: string;
}

export interface UserProfile {
  id: string;
  bound: boolean;
  name: string;
  enName: string;
  avatarUrl: string;
  employeeNo: string;
  departmentPath: string;
  jobTitle: string;
  feishuWorkStation: string;
  feishuStatus: string;
  appReachable: 'unknown' | 'ok' | 'out_of_scope';
  feishuSyncedAt: string | null;
  memberType: MemberType;
  advisorId: string | null;
  advisorName: string;
  researchGroup: string;
  groupId: string | null;
  groupName: string;
  role: UserRole;
  managedGroupIds: string[];
  managedLocationIds?: string[];
  isBootstrapAdmin: boolean;
  exemptAttendance: boolean;
  exemptReason: string;
  notes: string;
  active: boolean;
  workstations: UserWorkstation[];
  coursesCount: number;
}

export interface LayoutCell {
  id: string;
  row: number;
  col: number;
  rowSpan: number;
  colSpan: number;
  kind: 'desk' | 'landmark';
  workstationId?: string;
  landmarkType?: 'window' | 'office' | 'door' | 'meeting' | 'aisle' | 'custom';
  label?: string;
}

export interface LocationLayout {
  cols: number;
  rows: number;
  cells: LayoutCell[];
}

export interface LocationItem {
  id: string;
  name: string;
  shortName: string;
  seatPrefix: string;
  address: string;
  latitude: number;
  longitude: number;
  radius: number;
  coordinateSystem: 'gcj02' | 'wgs84';
  indoorTolerant: boolean;
  color: string;
  eggUnitRmb?: number;
  allowedIps?: string;
  observedSubnets?: Array<{ subnet: string; count: number; lastSeenAt: string }>;
  layout: LocationLayout | null;
  workstationCount: number;
  admins?: Array<{ id: string; name: string }>;
  adminIds?: string[];
  canManage?: boolean;
}

export interface WorkstationItem {
  id: string;
  locationId: string;
  locationName: string;
  locationShortName: string;
  seatPrefix: string;
  locationColor: string;
  zone: string;
  buildingRoom: string;
  code: string;
  displayCode: string;
  seatType: SeatType;
  capacity: number;
  sortOrder: number;
  note: string;
  active: boolean;
  assignees: Array<{
    id: string;
    userId: string;
    userName: string;
    employeeNo: string;
    memberType: string;
    isPrimary: boolean;
    note: string;
  }>;
}

export interface AttendanceNode {
  key: string;
  userId: string;
  userName: string;
  employeeNo: string;
  memberType: string;
  groupId: string;
  researchGroup: string;
  advisorName: string;
  date: string;
  segmentIndex: number;
  scheduledStart: string;
  scheduledEnd: string;
  scheduledTime: string;
  kind: 'in' | 'out';
  locationId: string;
  locationName: string;
  locationShortName: string;
  locationColor: string;
  workstationLabel: string;
  missingLocation: boolean;
  status: 'normal' | 'late' | 'early' | 'missing' | 'pending' | 'on_leave' | 'in_class';
  onLeave: boolean;
  inClass: boolean;
  courses: Array<{ slotIndex: number; slotLabel: string; start: string; end: string; courseName: string; classroom: string }>;
  inWindow: boolean;
  overdue: boolean;
  notOpenYet: boolean;
  record: {
    id: string;
    punchedAt: string;
    status: 'normal' | 'late' | 'early';
    distance: number | null;
    accuracy: number | null;
    gpsTolerantUsed: boolean;
    source: string;
    clientIp?: string;
    clientSubnet?: string;
    networkType?: string;
    networkAnomaly?: boolean;
    networkAnomalyReason?: string;
    correctionId: string | null;
    note: string;
  } | null;
  correction: {
    id: string;
    status: string;
    reasonType: string;
    reasonDetail: string;
    reviewNote: string;
    createdAt: string;
  } | null;
}

export interface CourseItem {
  id?: string;
  weekday: number;
  slotIndex: number;
  courseName: string;
  classroom: string;
  weekParity: 'all' | 'odd' | 'even';
  note?: string;
}
