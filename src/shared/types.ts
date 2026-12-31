export enum AttendancePunch {
  CHECK_IN = 0,
  CHECK_OUT = 1,
  BREAK_OUT = 2,
  BREAK_IN = 3,
  OVERTIME_IN = 4,
  OVERTIME_OUT = 5,
  LEAVE = 10,
}

export const PUNCH_LABELS: Record<number, string> = {
  [AttendancePunch.CHECK_IN]: 'Check In',
  [AttendancePunch.CHECK_OUT]: 'Check Out',
  [AttendancePunch.BREAK_OUT]: 'Break Out',
  [AttendancePunch.BREAK_IN]: 'Break In',
  [AttendancePunch.OVERTIME_IN]: 'Overtime In',
  [AttendancePunch.OVERTIME_OUT]: 'Overtime Out',
  [AttendancePunch.LEAVE]: 'Leave',
};

export enum AttendanceStatus {
  PASSWORD = 0,
  FINGERPRINT = 1,
  CARD = 2,
  PIN = 3,
  RFID = 4,
  LEAVE = 10,
  FACE = 15,
}

export const STATUS_LABELS: Record<number, string> = {
  [AttendanceStatus.PASSWORD]: 'Password',
  [AttendanceStatus.FINGERPRINT]: 'Fingerprint',
  [AttendanceStatus.CARD]: 'Card',
  [AttendanceStatus.PIN]: 'PIN',
  [AttendanceStatus.RFID]: 'RFID Card',
  [AttendanceStatus.LEAVE]: 'Leave',
  [AttendanceStatus.FACE]: 'Face',
};

export enum UserPrivilege {
  STAFF = 0,
  ENROLLER = 2,
  MANAGER = 6,
  ADMIN = 14,
}

export const PRIVILEGE_LABELS: Record<number, string> = {
  [UserPrivilege.STAFF]: 'Staff',
  [UserPrivilege.ENROLLER]: 'Enroller',
  [UserPrivilege.MANAGER]: 'Manager',
  [UserPrivilege.ADMIN]: 'Admin',
};

export const FINGER_LABELS: Record<number, string> = {
  0: 'Left Pinky',
  1: 'Left Ring',
  2: 'Left Middle',
  3: 'Left Index',
  4: 'Left Thumb',
  5: 'Right Thumb',
  6: 'Right Index',
  7: 'Right Middle',
  8: 'Right Ring',
  9: 'Right Pinky',
};

export interface DeviceRecord {
  id: number;
  remote_id: number | null;
  name: string;
  serial_number: string | null;
  ip: string;
  port: number;
  timeout: number;
  password: number;
  force_udp: boolean;
  ommit_ping: boolean;
  encoding: string;
  is_active: boolean;
  is_simulated: boolean;
  firmware_version: string | null;
  platform: string | null;
  last_seen_at: string | null;
  last_synced_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface DeviceInput {
  remote_id?: number | null;
  name?: string;
  serial_number?: string | null;
  ip: string;
  port?: number;
  timeout?: number;
  password?: number;
  force_udp?: boolean;
  ommit_ping?: boolean;
  encoding?: string;
  is_active?: boolean;
  is_simulated?: boolean;
}

export interface DeviceInfo {
  serialNumber: string;
  deviceName: string;
  firmwareVersion: string;
  platform: string;
  macAddress: string;
  userCount: number;
  fpCount: number;
  attendanceCount: number;
  userCapacity: number;
  fpCapacity: number;
  attendanceCapacity: number;
  deviceTime: string;
  clockDriftSeconds: number;
  protocol: 'tcp' | 'udp' | 'simulated';
}

export interface ZkUser {
  uid: number;
  user_id: string;
  name: string;
  privilege: number;
  password: string;
  group_id: string;
  card: number;
  email?: string | null;
  is_active?: boolean;
  allow_fingerprint?: boolean;
}

export interface ZkFingerprint {
  id?: number;
  uid: number;
  user_id: string;
  fid: number;
  size: number;
  valid: number;
  template: string; // Hex-encoded binary template (compatible with pyzk / Hajiri)
  mark: string; // First 8 bytes ... last 8 bytes hex preview
  synced?: boolean;
}

export interface AttendanceLogRecord {
  id: number;
  device_id: number | null;
  device_remote_id: number | null;
  device_name: string | null;
  device_serial: string | null;
  uid: number;
  user_id: string;
  user_name: string | null;
  timestamp: string; // YYYY-MM-DD HH:MM:SS
  status: number;
  punch: number;
  synced: boolean;
  synced_at: string | null;
  created_at: string;
}

export interface SyncRunLog {
  id: number;
  device_id: number | null;
  device_name: string | null;
  trigger: 'manual' | 'scheduled' | 'device-pull' | 'push-only';
  status: 'running' | 'success' | 'partial' | 'failed';
  started_at: string;
  finished_at: string | null;
  pulled_punches: number;
  pushed_punches: number;
  skipped_punches: number;
  pulled_fingerprints: number;
  pushed_fingerprints: number;
  synced_users: number;
  cleared_device_logs: boolean;
  clock_synced: boolean;
  message: string;
  details: string | null;
}

export interface AppSettings {
  hajiriBaseUrl: string;
  hajiriApiKey: string;
  allowInsecureTls: boolean;
  autoSyncEnabled: boolean;
  autoSyncIntervalMinutes: number;
  syncDeviceClock: boolean;
  clockDriftThresholdSeconds: number;
  clearAttendanceAfterSync: boolean;
  beepOnSync: boolean;
  syncUsersToDevice: boolean;
  syncFingerprintsToDevice: boolean;
  pushFingerprintsToServer: boolean;
  requireHajiriAccountForUpload: boolean;
  pullDevicesFromServer: boolean;
  allowPairingCodeRecovery: boolean;
  passwordHint: string;
  setupSkipped: boolean;
}

export const DEFAULT_SETTINGS: AppSettings = {
  hajiriBaseUrl: 'https://hajiri.test',
  hajiriApiKey: '',
  allowInsecureTls: true,
  autoSyncEnabled: false,
  autoSyncIntervalMinutes: 10,
  syncDeviceClock: true,
  clockDriftThresholdSeconds: 30,
  clearAttendanceAfterSync: false,
  beepOnSync: true,
  syncUsersToDevice: true,
  syncFingerprintsToDevice: true,
  pushFingerprintsToServer: true,
  requireHajiriAccountForUpload: true,
  pullDevicesFromServer: true,
  allowPairingCodeRecovery: false,
  passwordHint: '',
  setupSkipped: false,
};

export interface AuthStatusInfo {
  setupRequired: boolean;
  authenticated: boolean;
  passwordHint: string;
  recoveryMethods: {
    recoveryKey: boolean;
    pairingCode: boolean;
  };
}

export interface RecoverySettingsInfo {
  hasRecoveryKey: boolean;
  recoveryCreatedAt: string | null;
  allowPairingCodeRecovery: boolean;
  hasPairedOrganizationKey: boolean;
  passwordHint: string;
}

export interface SyncEvent {
  type:
    | 'sync:start'
    | 'sync:progress'
    | 'sync:complete'
    | 'sync:error'
    | 'punch:live'
    | 'live:status'
    | 'scheduler:tick';
  timestamp: string;
  deviceId?: number;
  deviceName?: string;
  stage?: string;
  message: string;
  payload?: Record<string, unknown>;
}

export interface DiscoveredDevice {
  ip: string;
  port: number;
  reachable: boolean;
  verified: boolean;
  authRequired?: boolean;
  error?: string;
  info?: DeviceInfo;
  matchedDeviceId?: number | null;
  matchedBy?: 'ip' | 'serial' | null;
}

export interface OverviewStats {
  totalDevices: number;
  activeDevices: number;
  totalUsers: number;
  totalFingerprints: number;
  totalAttendance: number;
  unsyncedAttendance: number;
  todayAttendance: number;
  isSyncing: boolean;
  autoSyncEnabled: boolean;
  autoSyncIntervalMinutes: number;
  nextAutoSyncAt: string | null;
  lastSyncRun: SyncRunLog | null;
}

export interface HajiriHealthResponse {
  ok: boolean;
  latencyMs: number;
  service?: string;
  serverTime?: string;
  authEnabled?: boolean;
  organization?: { id: number; name: string; slug: string } | null;
  counts?: {
    devices: number;
    users: number;
    fingerprints: number;
    attendance_records: number;
  };
  error?: string;
}
