import type { DeviceInfo, ZkFingerprint, ZkUser } from '../../shared/types';
import {
  buildFingerprintMark,
  formatLocalDateTime,
  type ZkAttendanceRaw,
} from './protocol';
import type { IZkClient } from './client';

interface SimulatedDeviceState {
  serialNumber: string;
  deviceName: string;
  clockOffsetMs: number;
  users: Map<number, ZkUser>;
  templates: Map<string, ZkFingerprint>;
  attendances: ZkAttendanceRaw[];
}

const simulatorStore = new Map<string, SimulatedDeviceState>();

function getOrCreateState(key: string, name?: string): SimulatedDeviceState {
  let state = simulatorStore.get(key);
  if (!state) {
    const now = new Date();
    const morningIn = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 4, 12);
    const secondIn = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 17, 45);
    const breakOut = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 13, 2, 10);

    const sampleTpl = '535332300001a4f98c12e04b77c2910d'.repeat(32); // 1024 hex chars = 512 bytes

    const users = new Map<number, ZkUser>([
      [
        1,
        {
          uid: 1,
          user_id: '1',
          name: 'Aarav Sharma',
          privilege: 14,
          password: '',
          group_id: '1',
          card: 4019283,
        },
      ],
      [
        2,
        {
          uid: 2,
          user_id: '2',
          name: 'Prakriti Adhikari',
          privilege: 0,
          password: '',
          group_id: '1',
          card: 4019284,
        },
      ],
      [
        3,
        {
          uid: 3,
          user_id: '3',
          name: 'Bikash Thapa',
          privilege: 0,
          password: '',
          group_id: '2',
          card: 4019285,
        },
      ],
    ]);

    const templates = new Map<string, ZkFingerprint>([
      [
        '1:6',
        {
          uid: 1,
          user_id: '1',
          fid: 6,
          size: sampleTpl.length / 2,
          valid: 1,
          template: sampleTpl,
          mark: buildFingerprintMark(sampleTpl),
        },
      ],
    ]);

    state = {
      serialNumber: `SIM-K20-${key.replace(/[^a-zA-Z0-9]/g, '').slice(-6).toUpperCase() || '001'}`,
      deviceName: name || 'K20 Pro (Simulator)',
      clockOffsetMs: 92_000, // Simulate 92s drift so clock sync can be tested!
      users,
      templates,
      attendances: [
        {
          uid: 1,
          user_id: '1',
          timestamp: formatLocalDateTime(morningIn),
          status: 1,
          punch: 0,
        },
        {
          uid: 2,
          user_id: '2',
          timestamp: formatLocalDateTime(secondIn),
          status: 1,
          punch: 0,
        },
        {
          uid: 1,
          user_id: '1',
          timestamp: formatLocalDateTime(breakOut),
          status: 2,
          punch: 2,
        },
      ],
    };
    simulatorStore.set(key, state);
  }
  return state;
}

export function injectSimulatedPunch(
  key: string,
  punch: Partial<ZkAttendanceRaw> & { user_id: string }
): ZkAttendanceRaw {
  const state = getOrCreateState(key);
  const record: ZkAttendanceRaw = {
    uid: punch.uid ?? (Number.parseInt(punch.user_id, 10) || 1),
    user_id: punch.user_id,
    timestamp: punch.timestamp ?? formatLocalDateTime(new Date()),
    status: punch.status ?? 1,
    punch: punch.punch ?? 0,
  };
  state.attendances.push(record);
  return record;
}

export class SimulatedZKTecoClient implements IZkClient {
  private readonly state: SimulatedDeviceState;
  private connected = false;

  constructor(key: string, name?: string) {
    this.state = getOrCreateState(key, name);
  }

  async connect(): Promise<void> {
    this.connected = true;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
  }

  private assertConnected() {
    if (!this.connected) throw new Error('Simulated ZKTeco device not connected');
  }

  async disableDevice(): Promise<void> {
    this.assertConnected();
  }

  async enableDevice(): Promise<void> {
    this.assertConnected();
  }

  async refreshData(): Promise<void> {
    this.assertConnected();
  }

  async getTime(): Promise<Date> {
    this.assertConnected();
    return new Date(Date.now() + this.state.clockOffsetMs);
  }

  async setTime(date: Date): Promise<void> {
    this.assertConnected();
    this.state.clockOffsetMs = date.getTime() - Date.now();
  }

  async getInfo(): Promise<DeviceInfo> {
    this.assertConnected();
    const dt = await this.getTime();
    return {
      serialNumber: this.state.serialNumber,
      deviceName: this.state.deviceName,
      firmwareVersion: 'Ver 6.60 Apr 2024 (Sim)',
      platform: 'ZMM220_TFT',
      macAddress: '00:17:61:C0:FF:EE',
      userCount: this.state.users.size,
      fpCount: this.state.templates.size,
      attendanceCount: this.state.attendances.length,
      userCapacity: 3000,
      fpCapacity: 3000,
      attendanceCapacity: 100000,
      deviceTime: formatLocalDateTime(dt),
      clockDriftSeconds: Math.round(this.state.clockOffsetMs / 1000),
      protocol: 'simulated',
    };
  }

  async getUsers(): Promise<ZkUser[]> {
    this.assertConnected();
    return Array.from(this.state.users.values());
  }

  async setUser(user: ZkUser): Promise<void> {
    this.assertConnected();
    this.state.users.set(user.uid, { ...user });
  }

  async deleteUser(uid: number): Promise<void> {
    this.assertConnected();
    this.state.users.delete(uid);
    for (const key of Array.from(this.state.templates.keys())) {
      if (key.startsWith(`${uid}:`)) {
        this.state.templates.delete(key);
      }
    }
  }

  async getTemplates(): Promise<ZkFingerprint[]> {
    this.assertConnected();
    return Array.from(this.state.templates.values());
  }

  async saveUserTemplate(finger: ZkFingerprint): Promise<void> {
    this.assertConnected();
    this.state.templates.set(`${finger.uid}:${finger.fid}`, {
      ...finger,
      mark: finger.mark || buildFingerprintMark(finger.template),
    });
  }

  async getAttendances(): Promise<ZkAttendanceRaw[]> {
    this.assertConnected();
    return [...this.state.attendances];
  }

  async clearAttendanceLog(): Promise<void> {
    this.assertConnected();
    this.state.attendances = [];
  }

  async testVoice(_index = 24): Promise<void> {
    this.assertConnected();
  }

  async startRealTimeLog(
    onPunch: (record: ZkAttendanceRaw) => void,
    _onDisconnect?: (err?: Error) => void
  ): Promise<() => Promise<void>> {
    this.assertConnected();
    let tick = 0;
    const interval = setInterval(() => {
      const userList = Array.from(this.state.users.values());
      const user = userList[tick % Math.max(1, userList.length)];
      tick++;
      if (!user) return;
      const record: ZkAttendanceRaw = {
        uid: user.uid,
        user_id: user.user_id,
        timestamp: formatLocalDateTime(new Date()),
        status: tick % 3 === 0 ? 2 : 1,
        punch: tick % 2 === 0 ? 1 : 0,
      };
      this.state.attendances.push(record);
      onPunch(record);
    }, 8000);

    return async () => {
      clearInterval(interval);
    };
  }
}
