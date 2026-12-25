import type {
  AppSettings,
  AttendanceLogRecord,
  DeviceInfo,
  DeviceInput,
  DeviceRecord,
  DiscoveredDevice,
  HajiriHealthResponse,
  OverviewStats,
  SyncEvent,
  SyncRunLog,
  ZkFingerprint,
  ZkUser,
} from '@shared/types';

declare global {
  interface Window {
    hajiriDesk?: {
      apiBaseUrl: string;
      getRuntime: () => Promise<{
        apiBaseUrl: string;
        dataDir: string;
        platform: string;
        version: string;
      }>;
      openDataDir: () => Promise<void>;
      openExternal: (url: string) => Promise<void>;
    };
  }
}

export function getApiBase(): string {
  if (typeof window !== 'undefined' && window.hajiriDesk?.apiBaseUrl) {
    return window.hajiriDesk.apiBaseUrl;
  }
  return '';
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${getApiBase()}${path}`, {
    ...init,
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.success === false) {
    throw new Error(body.message || `Request failed (${res.status})`);
  }
  return body as T;
}

export interface UserWithBiometrics extends ZkUser {
  fingerprint_count: number;
}

export const deskApi = {
  downloadBackup: async () => {
    const response = await fetch(`${getApiBase()}/api/backup`, { credentials: 'include' });
    if (!response.ok) throw new Error('Could not download local backup.');
    const blob = await response.blob();
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `hajiri-desk-${new Date().toISOString().slice(0, 10)}.sqlite`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  },
  importBackup: async (file: File) => {
    const response = await fetch(`${getApiBase()}/api/backup/import`, {
      method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/vnd.sqlite3' }, body: file,
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body.message || 'Could not import local backup.');
    return body as { success: true; data: { users: number; fingerprints: number; devices: number; attendance: number } };
  },
  authStatus: () => requestJson<{ success: true; data: { setupRequired: boolean; authenticated: boolean } }>('/api/auth/status'),
  authSetup: (password: string) => requestJson<{ success: true }>('/api/auth/setup', { method: 'POST', body: JSON.stringify({ password }) }),
  authLogin: (password: string) => requestJson<{ success: true }>('/api/auth/login', { method: 'POST', body: JSON.stringify({ password }) }),
  authLogout: () => requestJson<{ success: true }>('/api/auth/logout', { method: 'POST' }),
  changePassword: (currentPassword: string, newPassword: string) => requestJson<{ success: true }>('/api/auth/change-password', { method: 'POST', body: JSON.stringify({ currentPassword, newPassword }) }),
  getStatus: () =>
    requestJson<{
      success: true;
      data: OverviewStats;
      liveDeviceIds: number[];
      reconnectingDeviceIds?: number[];
      dbPath: string | null;
    }>('/api/status'),

  getSettings: () => requestJson<{ success: true; data: AppSettings }>('/api/settings'),

  updateSettings: (patch: Partial<AppSettings>) =>
    requestJson<{ success: true; data: AppSettings }>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  testHajiri: (override?: Partial<AppSettings>) =>
    requestJson<{ success: true; data: HajiriHealthResponse }>('/api/hajiri/test', {
      method: 'POST',
      body: JSON.stringify(override || {}),
    }),

  pairWithHajiri: (code: string, autoScan = true) =>
    requestJson<{
      success: true;
      data: {
        health: HajiriHealthResponse;
        settings: AppSettings;
        scannedSubnets: string[];
        discoveredCount: number;
        adoptedDevices: DeviceRecord[];
        importedDevices: number;
        directory: { users: number; fingerprints: number };
        syncResults: SyncRunLog[];
        warnings: string[];
      };
    }>('/api/hajiri/pair', {
      method: 'POST',
      body: JSON.stringify({ code, autoScan }),
    }),

  pullDevicesFromHajiri: () =>
    requestJson<{ success: true; data: DeviceRecord[]; count: number }>('/api/hajiri/pull-devices', {
      method: 'POST',
    }),

  pullDirectoryFromHajiri: () =>
    requestJson<{ success: true; data: { users: number; fingerprints: number } }>(
      '/api/hajiri/pull-directory',
      { method: 'POST' }
    ),

  restoreFromHajiri: () =>
    requestJson<{ success: true; data: { users: number; fingerprints: number; devices: number; attendance: number; alreadyLocal: number } }>(
      '/api/hajiri/restore', { method: 'POST' }
    ),

  getLanSubnets: () =>
    requestJson<{
      success: true;
      data: Array<{ interfaceName: string; localIp: string; prefix: string; cidr: string }>;
    }>('/api/network/subnets'),

  discoverDevices: (params?: { subnet?: string; port?: number; password?: number }) =>
    requestJson<{
      success: true;
      scannedSubnets: string[];
      data: DiscoveredDevice[];
    }>('/api/devices/discover', {
      method: 'POST',
      body: JSON.stringify(params || {}),
    }),

  listDevices: () =>
    requestJson<{
      success: true;
      data: DeviceRecord[];
      liveDeviceIds: number[];
      reconnectingDeviceIds?: number[];
    }>('/api/devices'),

  createDevice: (input: DeviceInput & { registerOnServer?: boolean }) =>
    requestJson<{ success: true; data: DeviceRecord }>('/api/devices', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  updateDevice: (id: number, patch: Partial<DeviceInput> & { syncToServer?: boolean }) =>
    requestJson<{ success: true; data: DeviceRecord }>(`/api/devices/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  deleteDevice: (id: number) =>
    requestJson<{ success: true }>(`/api/devices/${id}`, { method: 'DELETE' }),

  testDevice: (id: number) =>
    requestJson<{ success: true; data: DeviceInfo }>(`/api/devices/${id}/test`, { method: 'POST' }),

  beepDevice: (id: number) =>
    requestJson<{ success: true }>(`/api/devices/${id}/beep`, { method: 'POST' }),

  syncDeviceClock: (id: number) =>
    requestJson<{
      success: true;
      data: { previousTime: string; newTime: string; driftSeconds: number };
    }>(`/api/devices/${id}/sync-clock`, { method: 'POST' }),

  syncDevice: (id: number, pullOnly = false) =>
    requestJson<{ success: true; data: SyncRunLog }>(`/api/devices/${id}/sync`, {
      method: 'POST',
      body: JSON.stringify({ pullOnly }),
    }),

  startLiveMonitor: (id: number) =>
    requestJson<{ success: true; liveDeviceIds: number[] }>(`/api/devices/${id}/live/start`, {
      method: 'POST',
    }),

  stopLiveMonitor: (id: number) =>
    requestJson<{ success: true; liveDeviceIds: number[] }>(`/api/devices/${id}/live/stop`, {
      method: 'POST',
    }),

  simulatePunch: (id: number, payload: { user_id: string; punch: number; status: number }) =>
    requestJson<{ success: true; data: unknown }>(`/api/devices/${id}/simulate-punch`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  syncAll: () =>
    requestJson<{ success: true; data: SyncRunLog[] }>('/api/sync/all', { method: 'POST' }),

  pushUnsynced: (deviceId?: number) =>
    requestJson<{
      success: true;
      data: {
        pushedPunches: number;
        skippedPunches: number;
        unknownUsers: string[];
        pushedFingerprints: number;
      };
    }>('/api/sync/push-unsynced', {
      method: 'POST',
      body: JSON.stringify(deviceId ? { device_id: deviceId } : {}),
    }),

  listSyncLogs: (limit = 60) =>
    requestJson<{ success: true; data: SyncRunLog[] }>(`/api/sync/logs?limit=${limit}`),

  queryAttendance: (params: {
    search?: string;
    device_id?: number;
    punch?: number | '';
    synced?: 'all' | 'synced' | 'unsynced';
    from?: string;
    to?: string;
    page?: number;
    perPage?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params.search) qs.set('search', params.search);
    if (params.device_id) qs.set('device_id', String(params.device_id));
    if (params.punch !== undefined && params.punch !== '') qs.set('punch', String(params.punch));
    if (params.synced && params.synced !== 'all') qs.set('synced', params.synced);
    if (params.from) qs.set('from', params.from);
    if (params.to) qs.set('to', params.to);
    if (params.page) qs.set('page', String(params.page));
    if (params.perPage) qs.set('perPage', String(params.perPage));
    return requestJson<{
      success: true;
      items: AttendanceLogRecord[];
      total: number;
      page: number;
      perPage: number;
      totalPages: number;
    }>(`/api/attendance?${qs.toString()}`);
  },

  getCsvExportUrl: (params: {
    search?: string;
    device_id?: number;
    punch?: number | '';
    synced?: 'all' | 'synced' | 'unsynced';
    from?: string;
    to?: string;
  }) => {
    const qs = new URLSearchParams();
    if (params.search) qs.set('search', params.search);
    if (params.device_id) qs.set('device_id', String(params.device_id));
    if (params.punch !== undefined && params.punch !== '') qs.set('punch', String(params.punch));
    if (params.synced && params.synced !== 'all') qs.set('synced', params.synced);
    if (params.from) qs.set('from', params.from);
    if (params.to) qs.set('to', params.to);
    return `${getApiBase()}/api/attendance/export.csv?${qs.toString()}`;
  },

  listUsers: (search?: string) => {
    const qs = search ? `?search=${encodeURIComponent(search)}` : '';
    return requestJson<{ success: true; data: UserWithBiometrics[] }>(`/api/users${qs}`);
  },

  listFingerprints: (userId?: string) => {
    const qs = userId ? `?user_id=${encodeURIComponent(userId)}` : '';
    return requestJson<{ success: true; data: ZkFingerprint[] }>(`/api/fingerprints${qs}`);
  },

  subscribeEvents: (onEvent: (ev: SyncEvent) => void): (() => void) => {
    const source = new EventSource(`${getApiBase()}/api/events`, { withCredentials: true });
    source.onmessage = (msg) => {
      try {
        const parsed = JSON.parse(msg.data) as SyncEvent;
        onEvent(parsed);
      } catch {
        // Ignore keepalive / malformed chunk
      }
    };
    return () => source.close();
  },
};
