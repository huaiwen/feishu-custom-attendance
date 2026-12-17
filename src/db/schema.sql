PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS kv_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS departments (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  parent_id TEXT NOT NULL DEFAULT '',
  member_count INTEGER NOT NULL DEFAULT 0,
  synced_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS attendance_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  class_exempt_mode TEXT NOT NULL DEFAULT 'any_overlap',
  spot_check_prob INTEGER NOT NULL DEFAULT 0,
  spot_check_window_min INTEGER NOT NULL DEFAULT 15,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS locations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  short_name TEXT NOT NULL DEFAULT '',
  seat_prefix TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  latitude REAL NOT NULL,
  longitude REAL NOT NULL,
  radius INTEGER NOT NULL DEFAULT 200,
  coordinate_system TEXT NOT NULL DEFAULT 'gcj02',
  indoor_tolerant INTEGER NOT NULL DEFAULT 1,
  color TEXT NOT NULL DEFAULT '#245fdf',
  layout_json TEXT NOT NULL DEFAULT '',
  egg_unit_rmb REAL NOT NULL DEFAULT 50,
  allowed_ips TEXT NOT NULL DEFAULT '',
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  open_id TEXT UNIQUE,
  union_id TEXT NOT NULL DEFAULT '',
  user_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  en_name TEXT NOT NULL DEFAULT '',
  avatar_url TEXT NOT NULL DEFAULT '',
  employee_no TEXT NOT NULL DEFAULT '',
  department_ids TEXT NOT NULL DEFAULT '[]',
  department_path TEXT NOT NULL DEFAULT '',
  job_title TEXT NOT NULL DEFAULT '',
  feishu_work_station TEXT NOT NULL DEFAULT '',
  feishu_status TEXT NOT NULL DEFAULT 'active',
  app_reachable TEXT NOT NULL DEFAULT 'unknown',
  feishu_synced_at TEXT,
  member_type TEXT NOT NULL DEFAULT 'phd',
  advisor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  advisor_name TEXT NOT NULL DEFAULT '',
  research_group TEXT NOT NULL DEFAULT '',
  group_id TEXT REFERENCES attendance_groups(id) ON DELETE SET NULL,
  role TEXT NOT NULL DEFAULT 'user',
  exempt_attendance INTEGER NOT NULL DEFAULT 0,
  exempt_reason TEXT NOT NULL DEFAULT '',
  makeup_coupons INTEGER NOT NULL DEFAULT 0,
  spot_pass_streak INTEGER NOT NULL DEFAULT 0,
  focus_status TEXT NOT NULL DEFAULT '',
  focus_status_date TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_users_group ON users(group_id);
CREATE INDEX IF NOT EXISTS idx_users_active ON users(active, feishu_status);
CREATE INDEX IF NOT EXISTS idx_users_research_group ON users(research_group);

CREATE TABLE IF NOT EXISTS group_admins (
  group_id TEXT NOT NULL REFERENCES attendance_groups(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, user_id)
);

CREATE TABLE IF NOT EXISTS location_admins (
  location_id TEXT NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (location_id, user_id)
);

-- Physical workstations per attendance location (supports dedicated, shared, and flexible/hot desks)
CREATE TABLE IF NOT EXISTS workstations (
  id TEXT PRIMARY KEY,
  location_id TEXT NOT NULL REFERENCES locations(id) ON DELETE RESTRICT,
  zone TEXT NOT NULL DEFAULT '',
  building_room TEXT NOT NULL DEFAULT '',
  code TEXT NOT NULL,
  seat_type TEXT NOT NULL DEFAULT 'dedicated', -- dedicated | shared | flexible
  capacity INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  qr_token TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(location_id, code)
);

CREATE INDEX IF NOT EXISTS idx_workstations_location ON workstations(location_id, active);

-- Member <-> Workstation assignments (a shared desk binds multiple users; a user can hold desks across multiple bases)
CREATE TABLE IF NOT EXISTS workstation_assignments (
  id TEXT PRIMARY KEY,
  workstation_id TEXT NOT NULL REFERENCES workstations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  is_primary INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE(workstation_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_ws_assign_user ON workstation_assignments(user_id);
CREATE INDEX IF NOT EXISTS idx_ws_assign_ws ON workstation_assignments(workstation_id);

-- Temporary / flexible workstation bookings (for hot desks or seats temporarily freed by class/leave)
CREATE TABLE IF NOT EXISTS workstation_bookings (
  id TEXT PRIMARY KEY,
  workstation_id TEXT NOT NULL REFERENCES workstations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  period TEXT NOT NULL DEFAULT 'full', -- am | pm | full
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE(workstation_id, date, period)
);

CREATE INDEX IF NOT EXISTS idx_ws_bookings_date ON workstation_bookings(date, workstation_id);
CREATE INDEX IF NOT EXISTS idx_ws_bookings_user ON workstation_bookings(user_id, date);

-- Student class timetable (IMU 4 major periods/day x Mon-Sun; simple click-to-mark)
-- slot_index: 1 = 08:00-09:40 (1-2节), 2 = 10:00-11:40 (3-4节), 3 = 14:00-15:40 (5-6节), 4 = 16:00-17:40 (7-8节)
CREATE TABLE IF NOT EXISTS user_courses (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  weekday INTEGER NOT NULL,
  slot_index INTEGER NOT NULL,
  course_name TEXT NOT NULL,
  classroom TEXT NOT NULL DEFAULT '',
  week_parity TEXT NOT NULL DEFAULT 'all', -- all | odd | even
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(user_id, weekday, slot_index)
);

CREATE INDEX IF NOT EXISTS idx_user_courses_user ON user_courses(user_id);

-- Exam-week personal timetable (concrete dates within exam period x IMU 4 major periods)
CREATE TABLE IF NOT EXISTS user_exam_courses (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  exam_date TEXT NOT NULL,
  slot_index INTEGER NOT NULL,
  course_name TEXT NOT NULL,
  classroom TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(user_id, exam_date, slot_index)
);

CREATE INDEX IF NOT EXISTS idx_user_exam_courses_user ON user_exam_courses(user_id, exam_date);

-- Per-user lock state for regular & exam-week timetables (one-time self-setup, locked thereafter)
CREATE TABLE IF NOT EXISTS user_course_locks (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, -- regular | exam
  locked INTEGER NOT NULL DEFAULT 0,
  locked_at TEXT,
  exam_start_date TEXT NOT NULL DEFAULT '',
  exam_end_date TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, kind)
);

-- Course modification approval requests (regular -> teacher group, exam -> group leader)
CREATE TABLE IF NOT EXISTS course_change_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, -- regular | exam
  approver_scope TEXT NOT NULL, -- teacher_group | group_leader
  status TEXT NOT NULL DEFAULT 'pending', -- pending | approved | rejected | canceled
  reason TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL,
  prev_snapshot_json TEXT NOT NULL DEFAULT '{}',
  reviewer_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  review_note TEXT NOT NULL DEFAULT '',
  reviewed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_course_reqs_status ON course_change_requests(status, created_at);
CREATE INDEX IF NOT EXISTS idx_course_reqs_user ON course_change_requests(user_id, kind, status);

CREATE TABLE IF NOT EXISTS shift_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  segments_json TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS schedule_rules (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '常规排班规则',
  weekdays_json TEXT NOT NULL,
  segments_json TEXT NOT NULL,
  effective_from TEXT NOT NULL DEFAULT '',
  effective_to TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_schedule_rules_scope ON schedule_rules(scope_type, scope_id, active);

CREATE TABLE IF NOT EXISTS holidays (
  date TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'holiday',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS schedule_overrides (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  is_rest_day INTEGER NOT NULL DEFAULT 0,
  segments_json TEXT NOT NULL DEFAULT '[]',
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(user_id, date)
);

CREATE INDEX IF NOT EXISTS idx_overrides_date ON schedule_overrides(date);

CREATE TABLE IF NOT EXISTS punch_records (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  group_id TEXT NOT NULL DEFAULT '',
  date TEXT NOT NULL,
  segment_index INTEGER NOT NULL,
  kind TEXT NOT NULL,
  scheduled_start TEXT NOT NULL,
  scheduled_end TEXT NOT NULL,
  punched_at TEXT NOT NULL,
  status TEXT NOT NULL,
  location_id TEXT NOT NULL,
  location_name TEXT NOT NULL,
  workstation_label TEXT NOT NULL DEFAULT '',
  distance REAL,
  accuracy REAL,
  gps_tolerant_used INTEGER NOT NULL DEFAULT 0,
  latitude REAL,
  longitude REAL,
  coordinate_system TEXT NOT NULL DEFAULT 'gcj02',
  located_at TEXT,
  source TEXT NOT NULL DEFAULT 'feishu',
  client_ip TEXT NOT NULL DEFAULT '',
  client_subnet TEXT NOT NULL DEFAULT '',
  network_type TEXT NOT NULL DEFAULT '',
  network_anomaly INTEGER NOT NULL DEFAULT 0,
  network_anomaly_reason TEXT NOT NULL DEFAULT '',
  correction_id TEXT,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE(user_id, date, segment_index, kind)
);

CREATE INDEX IF NOT EXISTS idx_punch_records_date ON punch_records(date);
CREATE INDEX IF NOT EXISTS idx_punch_records_user_date ON punch_records(user_id, date);
CREATE INDEX IF NOT EXISTS idx_punch_records_group_date ON punch_records(group_id, date);

CREATE TABLE IF NOT EXISTS correction_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  date TEXT NOT NULL,
  segment_index INTEGER NOT NULL,
  kind TEXT NOT NULL,
  original_status TEXT NOT NULL,
  reason_type TEXT NOT NULL,
  reason_detail TEXT NOT NULL DEFAULT '',
  requested_time TEXT NOT NULL DEFAULT '',
  location_id TEXT NOT NULL DEFAULT '',
  location_name TEXT NOT NULL DEFAULT '',
  workstation_label TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  used_coupon INTEGER NOT NULL DEFAULT 0,
  reviewer_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  review_note TEXT NOT NULL DEFAULT '',
  reviewed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_corrections_status ON correction_requests(status, created_at);
CREATE INDEX IF NOT EXISTS idx_corrections_user ON correction_requests(user_id, date);

CREATE TABLE IF NOT EXISTS approval_requests (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  open_id TEXT NOT NULL,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  user_name TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  ranges_json TEXT NOT NULL DEFAULT '[]',
  parse_error TEXT NOT NULL DEFAULT '',
  verifications_json TEXT NOT NULL DEFAULT '[]',
  calendar_wanted INTEGER NOT NULL DEFAULT 0,
  calendars_json TEXT NOT NULL DEFAULT '[]',
  calendar_checked_hash TEXT NOT NULL DEFAULT '',
  notified_hash TEXT NOT NULL DEFAULT '',
  sync_error TEXT NOT NULL DEFAULT '',
  retry_at INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_approvals_user ON approval_requests(user_id, status);
CREATE INDEX IF NOT EXISTS idx_approvals_open_id ON approval_requests(open_id);

CREATE TABLE IF NOT EXISTS workflow_jobs (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_workflow_jobs_pending ON workflow_jobs(status, next_at);

CREATE TABLE IF NOT EXISTS bitable_archive (
  business_key TEXT PRIMARY KEY,
  record_id TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  synced_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS reminder_preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  checkin_enabled INTEGER NOT NULL DEFAULT 1,
  reminder_mode TEXT NOT NULL DEFAULT 'low_noise',
  before_minutes INTEGER NOT NULL DEFAULT 15,
  signout_rescue_enabled INTEGER NOT NULL DEFAULT 1,
  admin_digest_enabled INTEGER NOT NULL DEFAULT 1,
  admin_digest_times_json TEXT NOT NULL DEFAULT '["10:00","15:00","19:00"]',
  admin_digest_only_anomalies INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS reminder_deliveries (
  key TEXT PRIMARY KEY,
  user_id TEXT,
  open_id TEXT NOT NULL,
  type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  error TEXT NOT NULL DEFAULT '',
  error_code TEXT NOT NULL DEFAULT '',
  message_id TEXT NOT NULL DEFAULT '',
  card_version TEXT NOT NULL DEFAULT '',
  meta_json TEXT NOT NULL DEFAULT '{}',
  attempts INTEGER NOT NULL DEFAULT 0,
  attempted_at INTEGER NOT NULL,
  sent_at INTEGER,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_reminders_user ON reminder_deliveries(user_id, attempted_at);
CREATE INDEX IF NOT EXISTS idx_reminders_type_status ON reminder_deliveries(type, status);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  open_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS oauth_nonces (
  nonce TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  return_to TEXT NOT NULL DEFAULT '/',
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  actor_id TEXT,
  actor_name TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at);

-- Random or manual in-seat spot checks (Feishu bot card + GPS verification)
CREATE TABLE IF NOT EXISTS spot_checks (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  segment_index INTEGER NOT NULL,
  location_id TEXT REFERENCES locations(id) ON DELETE SET NULL,
  location_name TEXT NOT NULL DEFAULT '',
  workstation_label TEXT NOT NULL DEFAULT '',
  trigger_mode TEXT NOT NULL DEFAULT 'auto', -- auto | manual
  triggered_by TEXT,
  triggered_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  responded_at TEXT,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | passed | missed | excused | voided
  distance_meters INTEGER,
  accuracy_meters INTEGER,
  client_ip TEXT NOT NULL DEFAULT '',
  client_subnet TEXT NOT NULL DEFAULT '',
  network_type TEXT NOT NULL DEFAULT '',
  network_anomaly INTEGER NOT NULL DEFAULT 0,
  network_anomaly_reason TEXT NOT NULL DEFAULT '',
  bonus_eggs REAL NOT NULL DEFAULT 0,
  coupon_awarded INTEGER NOT NULL DEFAULT 0,
  message_id TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_spot_checks_user_date ON spot_checks(user_id, date);
CREATE INDEX IF NOT EXISTS idx_spot_checks_status ON spot_checks(status, expires_at);

CREATE TABLE IF NOT EXISTS streak_rewards (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  anchor_date TEXT NOT NULL,
  milestone_days INTEGER NOT NULL,
  reward_type TEXT NOT NULL DEFAULT 'makeup_coupon',
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, anchor_date, milestone_days)
);

CREATE TABLE IF NOT EXISTS spirit_withdrawals (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  month TEXT NOT NULL,
  work_stones REAL NOT NULL DEFAULT 0,
  bonus_stones REAL NOT NULL DEFAULT 0,
  total_stones REAL NOT NULL DEFAULT 0,
  amount_rmb REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'requested', -- requested | paid
  note TEXT NOT NULL DEFAULT '',
  requested_at TEXT NOT NULL,
  paid_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  paid_at TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE(user_id, month)
);

CREATE INDEX IF NOT EXISTS idx_withdrawals_month ON spirit_withdrawals(month, status);

-- In-app workbench notification center (mirrors bot cards & works even when bot push is unavailable)
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  action_label TEXT NOT NULL DEFAULT '',
  target_view TEXT NOT NULL DEFAULT '',
  tone TEXT NOT NULL DEFAULT 'blue',
  actor_name TEXT NOT NULL DEFAULT '',
  dedup_key TEXT NOT NULL DEFAULT '',
  read_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_notifications_user_created ON notifications(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_user_unread ON notifications(user_id, read_at);
CREATE INDEX IF NOT EXISTS idx_notifications_dedup ON notifications(user_id, dedup_key);
CREATE INDEX IF NOT EXISTS idx_punch_records_location ON punch_records(location_id);
CREATE INDEX IF NOT EXISTS idx_group_admins_user ON group_admins(user_id);
CREATE INDEX IF NOT EXISTS idx_location_admins_user ON location_admins(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_open_id ON sessions(open_id);
CREATE INDEX IF NOT EXISTS idx_oauth_nonces_expires ON oauth_nonces(expires_at);
CREATE INDEX IF NOT EXISTS idx_spot_checks_date ON spot_checks(date);
CREATE INDEX IF NOT EXISTS idx_reminder_deliveries_open_attempted ON reminder_deliveries(open_id, attempted_at);
