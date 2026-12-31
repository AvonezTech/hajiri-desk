import { EventEmitter } from 'node:events';
import {
  AttendanceStatus,
  type DeviceInfo,
  type DeviceRecord,
  type SyncEvent,
  type SyncRunLog,
  type ZkFingerprint,
  type ZkUser,
} from '../../shared/types';
import type { LocalDatabase } from '../db/database';
import { HajiriApiClient } from '../hajiri/client';
import { createZkClient, isSimulatedDevice, type IZkClient } from '../zkteco';

export type ZkClientFactory = (device: DeviceRecord) => IZkClient;
export type HajiriClientFactory = (db: LocalDatabase) => HajiriApiClient;

interface LiveMonitorSession {
  deviceId: number;
  client: IZkClient;
  stop: () => Promise<void>;
}

export class SyncEngine extends EventEmitter {
  private readonly db: LocalDatabase;
  private readonly zkFactory: ZkClientFactory;
  private readonly hajiriFactory: HajiriClientFactory;

  private isSyncing = false;
  private schedulerTimer: NodeJS.Timeout | null = null;
  private roleSyncTimer: NodeJS.Timeout | null = null;
  private nextAutoSyncAt: string | null = null;

  // Per-device exclusivity lock: ZKTeco terminals only tolerate one active TCP session at a time
  private activeDeviceLocks = new Set<number>();
  private liveSessions = new Map<number, LiveMonitorSession>();
  private liveDesired = new Set<number>();
  private liveReconnectTimers = new Map<number, NodeJS.Timeout>();
  private liveReconnectAttempts = new Map<number, number>();
  private pushQueue: Promise<unknown> = Promise.resolve();
  private pendingRoleChanges = new Map<string, number>();

  constructor(
    db: LocalDatabase,
    zkFactory: ZkClientFactory = createZkClient,
    hajiriFactory: HajiriClientFactory = (database) => new HajiriApiClient(database.getSettings())
  ) {
    super();
    this.db = db;
    this.zkFactory = zkFactory;
    this.hajiriFactory = hajiriFactory;
  }

  private emitSyncEvent(event: Omit<SyncEvent, 'timestamp'>): void {
    const full: SyncEvent = {
      ...event,
      timestamp: new Date().toISOString(),
    };
    this.emit('event', full);
  }

  getStatus() {
    const settings = this.db.getSettings();
    return {
      isSyncing: this.isSyncing || this.activeDeviceLocks.size > 0,
      autoSyncEnabled: settings.autoSyncEnabled,
      autoSyncIntervalMinutes: settings.autoSyncIntervalMinutes,
      nextAutoSyncAt: this.nextAutoSyncAt,
      liveDeviceIds: Array.from(this.liveSessions.keys()),
      reconnectingDeviceIds: Array.from(this.liveReconnectTimers.keys()),
    };
  }

  configureScheduler(): void {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
      this.nextAutoSyncAt = null;
    }
    if (this.roleSyncTimer) {
      clearInterval(this.roleSyncTimer);
      this.roleSyncTimer = null;
    }

    const settings = this.db.getSettings();
    // Directory roles are checked independently of the attendance sync schedule.
    if (settings.syncUsersToDevice && settings.hajiriBaseUrl && settings.hajiriApiKey) {
      this.roleSyncTimer = setInterval(() => {
        if (this.isSyncing || this.activeDeviceLocks.size > 0) return;
        void this.syncRolesFromHajiri().catch(() => {
          // An offline server or terminal is retried on the next check.
        });
      }, 30_000);
    }
    if (!settings.autoSyncEnabled) {
      return;
    }

    const minutes = Math.max(1, Number(settings.autoSyncIntervalMinutes) || 10);
    const intervalMs = minutes * 60 * 1000;
    this.nextAutoSyncAt = new Date(Date.now() + intervalMs).toISOString();

    this.schedulerTimer = setInterval(() => {
      this.nextAutoSyncAt = new Date(Date.now() + intervalMs).toISOString();
      if (this.isSyncing) {
        return;
      }
      this.emitSyncEvent({
        type: 'scheduler:tick',
        message: `Scheduled sync triggered (every ${minutes}m)`,
      });
      void this.syncAll('scheduled').catch(() => {
        // Error already logged to sync_logs and emitted
      });
    }, intervalMs);
  }

  async shutdown(): Promise<void> {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    if (this.roleSyncTimer) {
      clearInterval(this.roleSyncTimer);
      this.roleSyncTimer = null;
    }
    this.liveDesired.clear();
    for (const timer of this.liveReconnectTimers.values()) {
      clearTimeout(timer);
    }
    this.liveReconnectTimers.clear();
    this.liveReconnectAttempts.clear();

    for (const deviceId of Array.from(this.liveSessions.keys())) {
      await this.detachLiveSession(deviceId);
    }
  }

  /**
   * Acquires exclusive access to a physical terminal. If Live Monitor is currently holding
   * the terminal's single TCP slot, it pauses Live Monitor cleanly and resumes it afterward.
   */
  private async withDeviceLock<T>(deviceId: number, operation: () => Promise<T>): Promise<T> {
    if (this.activeDeviceLocks.has(deviceId)) {
      throw new Error(`Terminal #${deviceId} is busy with another operation. Try again in a moment.`);
    }

    this.activeDeviceLocks.add(deviceId);
    const shouldResumeLive = this.liveDesired.has(deviceId);

    if (shouldResumeLive) {
      this.clearReconnectTimer(deviceId);
      await this.detachLiveSession(deviceId);
    }

    try {
      return await operation();
    } finally {
      this.activeDeviceLocks.delete(deviceId);
      if (shouldResumeLive && this.liveDesired.has(deviceId)) {
        void this.attachLiveSession(deviceId).catch((err) => {
          this.scheduleLiveReconnect(deviceId, err instanceof Error ? err.message : String(err));
        });
      }
    }
  }

  private async connectWithRetry(client: IZkClient, maxAttempts = 2): Promise<void> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await client.connect();
        return;
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        // Never retry wrong CommKey authentication errors
        if (/authentication failed|commkey/i.test(msg) || attempt === maxAttempts) {
          throw err;
        }
        await client.disconnect().catch(() => {});
        await new Promise((r) => setTimeout(r, 700 * attempt));
      }
    }
    throw lastErr;
  }

  // ==================== Single Hardware Utilities ====================

  async testDeviceConnection(deviceId: number): Promise<DeviceInfo> {
    const device = this.db.getDeviceById(deviceId);
    if (!device) throw new Error(`Device #${deviceId} not found`);

    return this.withDeviceLock(deviceId, async () => {
      const client = this.zkFactory(device);
      try {
        await this.connectWithRetry(client, 2);
        const info = await client.getInfo();
        this.db.updateDevice(device.id, {
          serial_number: info.serialNumber || device.serial_number,
          firmware_version: info.firmwareVersion,
          platform: info.platform,
          last_seen_at: new Date().toISOString(),
          last_error: null,
        });
        return info;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.db.updateDevice(device.id, { last_error: msg });
        throw err;
      } finally {
        await client.disconnect().catch(() => {});
      }
    });
  }

  async beepDevice(deviceId: number, voiceIndex = 24): Promise<void> {
    const device = this.db.getDeviceById(deviceId);
    if (!device) throw new Error(`Device #${deviceId} not found`);

    await this.withDeviceLock(deviceId, async () => {
      const client = this.zkFactory(device);
      try {
        await this.connectWithRetry(client, 2);
        await client.testVoice(voiceIndex);
        this.db.updateDevice(device.id, { last_seen_at: new Date().toISOString(), last_error: null });
      } finally {
        await client.disconnect().catch(() => {});
      }
    });
  }

  async syncDeviceClock(deviceId: number): Promise<{ previousTime: string; newTime: string; driftSeconds: number }> {
    const device = this.db.getDeviceById(deviceId);
    if (!device) throw new Error(`Device #${deviceId} not found`);

    return this.withDeviceLock(deviceId, async () => {
      const client = this.zkFactory(device);
      try {
        await this.connectWithRetry(client, 2);
        const infoBefore = await client.getInfo();
        const now = new Date();
        await client.setTime(now);
        const infoAfter = await client.getInfo();
        this.db.updateDevice(device.id, { last_seen_at: new Date().toISOString(), last_error: null });
        return {
          previousTime: infoBefore.deviceTime,
          newTime: infoAfter.deviceTime,
          driftSeconds: infoBefore.clockDriftSeconds,
        };
      } finally {
        await client.disconnect().catch(() => {});
      }
    });
  }

  // ==================== Live Monitor with Auto-Reconnect ====================

  private clearReconnectTimer(deviceId: number): void {
    const timer = this.liveReconnectTimers.get(deviceId);
    if (timer) {
      clearTimeout(timer);
      this.liveReconnectTimers.delete(deviceId);
    }
  }

  private async detachLiveSession(deviceId: number): Promise<void> {
    const session = this.liveSessions.get(deviceId);
    if (!session) return;
    this.liveSessions.delete(deviceId);
    await session.stop().catch(() => {});
    await session.client.disconnect().catch(() => {});
  }

  private scheduleLiveReconnect(deviceId: number, reason: string): void {
    if (!this.liveDesired.has(deviceId)) return;
    if (this.liveReconnectTimers.has(deviceId)) return;

    const device = this.db.getDeviceById(deviceId);
    if (!device) {
      this.liveDesired.delete(deviceId);
      return;
    }

    const attempts = (this.liveReconnectAttempts.get(deviceId) ?? 0) + 1;
    this.liveReconnectAttempts.set(deviceId, attempts);
    const delayMs = Math.min(30_000, 3000 * Math.pow(2, Math.min(attempts - 1, 4)));

    this.emitSyncEvent({
      type: 'live:status',
      deviceId: device.id,
      deviceName: device.name,
      stage: 'reconnecting',
      message: `Live stream disconnected on ${device.name} (${reason}). Retrying in ${Math.round(delayMs / 1000)}s...`,
    });

    const timer = setTimeout(() => {
      this.liveReconnectTimers.delete(deviceId);
      if (!this.liveDesired.has(deviceId)) return;
      if (this.activeDeviceLocks.has(deviceId)) {
        this.scheduleLiveReconnect(deviceId, 'Terminal busy');
        return;
      }

      void this.attachLiveSession(deviceId)
        .then(() => {
          this.liveReconnectAttempts.delete(deviceId);
          this.emitSyncEvent({
            type: 'live:status',
            deviceId: device.id,
            deviceName: device.name,
            stage: 'connected',
            message: `Live punch monitor reconnected on ${device.name}`,
          });
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          this.scheduleLiveReconnect(deviceId, msg);
        });
    }, delayMs);

    this.liveReconnectTimers.set(deviceId, timer);
  }

  private async attachLiveSession(deviceId: number): Promise<void> {
    if (this.liveSessions.has(deviceId)) return;
    const device = this.db.getDeviceById(deviceId);
    if (!device) throw new Error(`Device #${deviceId} not found`);

    const client = this.zkFactory(device);
    try {
      await client.connect();
      const stop = await client.startRealTimeLog(
        (raw) => {
          const freshDevice = this.db.getDeviceById(deviceId) ?? device;
          const resolvedStatus = this.resolveAttendanceStatus(raw.status, raw.user_id);
          this.db.insertAttendanceBatch([
            {
              device_id: freshDevice.id,
              device_remote_id: freshDevice.remote_id,
              device_serial: freshDevice.serial_number,
              uid: raw.uid,
              user_id: raw.user_id,
              timestamp: raw.timestamp,
              status: resolvedStatus,
              punch: raw.punch,
              synced: false,
            },
          ]);

          this.db.updateDevice(freshDevice.id, {
            last_seen_at: new Date().toISOString(),
            last_error: null,
          });

          this.emitSyncEvent({
            type: 'punch:live',
            deviceId: freshDevice.id,
            deviceName: freshDevice.name,
            message: `Live punch recorded for badge #${raw.user_id} at ${raw.timestamp}`,
            payload: { ...raw, device_id: freshDevice.id, device_name: freshDevice.name },
          });

          // Push immediately to Hajiri in serialized background queue
          void this.pushUnsyncedToHajiri(freshDevice.id).catch(() => {});
        },
        (err) => {
          this.liveSessions.delete(deviceId);
          void client.disconnect().catch(() => {});
          if (this.liveDesired.has(deviceId)) {
            this.scheduleLiveReconnect(deviceId, err?.message || 'Socket closed');
          }
        }
      );

      this.liveSessions.set(deviceId, { deviceId, client, stop });
      this.liveReconnectAttempts.delete(deviceId);
    } catch (err) {
      await client.disconnect().catch(() => {});
      throw err;
    }
  }

  async startLiveMonitor(deviceId: number): Promise<void> {
    if (this.liveSessions.has(deviceId)) return;
    const device = this.db.getDeviceById(deviceId);
    if (!device) throw new Error(`Device #${deviceId} not found`);
    if (this.activeDeviceLocks.has(deviceId)) {
      throw new Error(`Terminal "${device.name}" is currently syncing. Wait for sync to finish first.`);
    }

    this.liveDesired.add(deviceId);
    this.clearReconnectTimer(deviceId);
    try {
      await this.attachLiveSession(deviceId);
      this.emitSyncEvent({
        type: 'live:status',
        deviceId: device.id,
        deviceName: device.name,
        stage: 'connected',
        message: `Live punch monitor active on ${device.name}`,
      });
    } catch (err) {
      this.liveDesired.delete(deviceId);
      throw err;
    }
  }

  async stopLiveMonitor(deviceId: number): Promise<void> {
    this.liveDesired.delete(deviceId);
    this.clearReconnectTimer(deviceId);
    this.liveReconnectAttempts.delete(deviceId);
    await this.detachLiveSession(deviceId);
  }

  // ==================== Hajiri Server Sync Helpers ====================

  private async requireScopedHajiri(hajiri: HajiriApiClient): Promise<void> {
    const health = await hajiri.checkHealth();
    if (!health.ok) throw new Error(health.error || 'Hajiri server is unavailable');
    if (health.organization === null) {
      throw new Error('Hajiri connection is not tied to a Filament organization. Pair with the code from that organization’s Devices screen.');
    }
  }

  async pullDevicesFromHajiri(): Promise<DeviceRecord[]> {
    const hajiri = this.hajiriFactory(this.db);
    await this.requireScopedHajiri(hajiri);
    const remoteDevices = await hajiri.getDevices();
    const localDevices = this.db.listDevices();
    const groups = new Map<string, typeof remoteDevices>();
    for (const remote of remoteDevices) {
      const serial = remote.serial_number?.trim();
      const key = serial ? `serial:${serial}` : `address:${remote.ip}:${remote.port}`;
      const group = groups.get(key) ?? [];
      group.push(remote);
      groups.set(key, group);
    }

    const synced: DeviceRecord[] = [];
    for (const group of groups.values()) {
      const serial = group[0].serial_number?.trim();
      const local = serial
        ? localDevices.find((device) => device.serial_number === serial)
        : undefined;
      const usable = group.filter((device) => !/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(device.ip));
      const candidates = usable.length > 0 ? usable : group;
      const remote = candidates.find((device) => device.id === local?.remote_id) ??
        [...candidates].sort((a, b) =>
          Date.parse(b.last_synced_at ?? '') - Date.parse(a.last_synced_at ?? '') ||
          (a.id ?? 0) - (b.id ?? 0)
        )[0];
      const saved = this.db.upsertDevice({
        remote_id: remote.id ?? null,
        name: remote.name || `Terminal ${remote.ip}`,
        serial_number: remote.serial_number ?? null,
        ip: remote.ip,
        port: remote.port || 4370,
        timeout: remote.timeout || 15,
        password: remote.password ?? 0,
        force_udp: Boolean(remote.force_udp),
        ommit_ping: Boolean(remote.ommit_ping),
        encoding: remote.encoding || 'UTF-8',
        is_active: remote.is_active !== false,
      });
      synced.push(saved);
    }
    return synced;
  }

  /**
   * Ensures a physical terminal is linked with a Hajiri server Device record and keeps its IP/serial up to date.
   */
  /**
   * Normalizes ZKTeco attendance verification mode (`status`).
   * Older ZKTeco firmware (e.g. K40 / JZ4725_TFT Ver 6.60 with `~ExtendFmt=0`) stores
   * byte 26 as `0` for 1:N fingerprint punches even when the user has no PIN password set.
   */
  private resolveAttendanceStatus(
    rawStatus: number,
    userId: string,
    deviceUsers?: ZkUser[],
    deviceTemplates?: ZkFingerprint[]
  ): number {
    if (rawStatus !== AttendanceStatus.PASSWORD) {
      return rawStatus;
    }

    const user =
      deviceUsers?.find((u) => u.user_id === userId) ??
      this.db.getUserByUserId(userId) ??
      undefined;
    const hasPassword = Boolean(user?.password && user.password.trim() !== '');
    if (hasPassword) {
      return AttendanceStatus.PASSWORD;
    }

    const hasFingerprint = deviceTemplates
      ? deviceTemplates.some((t) => t.user_id === userId)
      : this.db.listFingerprints(userId).length > 0;
    const hasCard = Boolean(user && user.card > 0);

    if (hasFingerprint || !hasCard) {
      return AttendanceStatus.FINGERPRINT;
    }

    return AttendanceStatus.CARD;
  }

  private async reconcileDeviceWithHajiri(
    device: DeviceRecord,
    info: DeviceInfo,
    hajiri: HajiriApiClient
  ): Promise<DeviceRecord> {
    if (isSimulatedDevice(device)) return device;

    try {
      const serial = info.serialNumber || device.serial_number;
      const desiredName =
        device.name && !device.name.startsWith('Terminal ')
          ? device.name
          : info.deviceName && info.deviceName !== 'ZKTeco Terminal'
          ? `${info.deviceName} (${device.ip})`
          : device.name;

      if (device.remote_id) {
        await hajiri.updateDevice(device.remote_id, {
          name: desiredName,
          serial_number: serial,
          ip: device.ip,
          port: device.port,
          timeout: device.timeout,
          password: device.password,
          force_udp: device.force_udp,
          is_active: device.is_active,
        });
        this.db.reconcileDeviceRemoteId(device.id, device.remote_id, serial);
        return this.db.getDeviceById(device.id) ?? device;
      }

      // Check if Hajiri already has this terminal by serial number or IP
      const remoteDevices = await hajiri.getDevices();
      const matched =
        (serial ? remoteDevices.find((d) => d.serial_number && d.serial_number === serial) : undefined) ??
        remoteDevices.find((d) => d.ip === device.ip);

      if (matched?.id) {
        await hajiri.updateDevice(matched.id, {
          name: desiredName || matched.name || undefined,
          serial_number: serial,
          ip: device.ip,
          port: device.port,
        });
        this.db.reconcileDeviceRemoteId(device.id, matched.id, serial);
        return this.db.getDeviceById(device.id) ?? device;
      }

      // Otherwise register it automatically so Filament shows live device metadata
      const created = await hajiri.createDevice({
        name: desiredName,
        serial_number: serial,
        ip: device.ip,
        port: device.port,
        timeout: device.timeout,
        password: device.password,
        force_udp: device.force_udp,
        ommit_ping: device.ommit_ping,
        encoding: device.encoding,
        is_active: device.is_active,
      });

      if (created?.id) {
        this.db.reconcileDeviceRemoteId(device.id, created.id, serial);
        return this.db.getDeviceById(device.id) ?? device;
      }
    } catch {
      // Non-fatal: local staging and attendance push will still proceed
    }

    return device;
  }

  async pullDirectoryFromHajiri(): Promise<{ users: number; fingerprints: number }> {
    const hajiri = this.hajiriFactory(this.db);
    await this.requireScopedHajiri(hajiri);
    const [remoteUsers, remoteFingerprints] = await Promise.all([
      hajiri.getUsers(),
      hajiri.getFingerprints(),
    ]);
    const userCount = this.db.upsertUsers(remoteUsers);
    const fpCount = this.db.upsertFingerprints(remoteFingerprints, true);
    return { users: userCount, fingerprints: fpCount };
  }

  /** Check Hajiri for role edits and apply them to every active terminal. */
  async syncRolesFromHajiri(): Promise<number> {
    if (this.isSyncing || this.activeDeviceLocks.size > 0) return 0;
    this.isSyncing = true;
    try {
      const hajiri = this.hajiriFactory(this.db);
      await this.requireScopedHajiri(hajiri);
      const remoteUsers = await hajiri.getUsers();
      const localUsers = new Map(this.db.listUsers().map((user) => [String(user.user_id), user]));
      for (const user of remoteUsers) {
        const key = String(user.user_id);
        if (this.pendingRoleChanges.has(key) ||
            (localUsers.get(key)?.privilege !== undefined && localUsers.get(key)?.privilege !== user.privilege)) {
          this.pendingRoleChanges.set(key, user.privilege);
        }
      }
      this.db.upsertUsers(remoteUsers);
      if (this.pendingRoleChanges.size === 0) return 0;

      let updated = 0;
      let allDevicesSucceeded = true;
      for (const device of this.db.listDevices().filter((item) => item.is_active)) {
        try {
          updated += await this.withDeviceLock(device.id, async () => {
            const client = this.zkFactory(device);
            let frozen = false;
            try {
              await this.connectWithRetry(client);
              await client.disableDevice();
              frozen = true;
              const deviceUsers = await client.getUsers();
              let count = 0;
              for (const existing of deviceUsers) {
                const role = this.pendingRoleChanges.get(String(existing.user_id));
                if (role === undefined || existing.privilege === role) continue;
                await client.setUser({ ...existing, privilege: role });
                count++;
              }
              return count;
            } finally {
              if (frozen) await client.enableDevice().catch(() => {});
              await client.disconnect().catch(() => {});
            }
          });
        } catch {
          allDevicesSucceeded = false;
        }
      }
      if (allDevicesSucceeded) this.pendingRoleChanges.clear();
      return updated;
    } finally {
      this.isSyncing = false;
    }
  }

  async restoreFromHajiri(): Promise<{ users: number; fingerprints: number; devices: number; attendance: number; alreadyLocal: number }> {
    const hajiri = this.hajiriFactory(this.db);
    await this.requireScopedHajiri(hajiri);
    const directory = await this.pullDirectoryFromHajiri();
    const devices = await this.pullDevicesFromHajiri();
    let attendance = 0;
    let alreadyLocal = 0;
    for (let page = 1; ; page++) {
      const response = await hajiri.getAttendanceRecords({ page, perPage: 500 });
      if (!Array.isArray(response.data)) throw new Error('Invalid attendance response from Hajiri');
      const result = this.db.insertAttendanceBatch(response.data.map((record) => ({
        device_id: devices.find((device) => device.remote_id === record.device_id)?.id ?? null,
        device_remote_id: record.device_id ?? null,
        device_serial: record.device_serial ?? null,
        uid: 0,
        user_id: String(record.user_id),
        timestamp: record.timestamp,
        status: Number(record.status),
        punch: Number(record.punch),
        synced: true,
      })));
      attendance += result.inserted;
      alreadyLocal += result.duplicates;
      if (page >= (response.meta?.last_page ?? 1) || response.data.length === 0) break;
    }
    return { ...directory, devices: devices.length, attendance, alreadyLocal };
  }

  pushUnsyncedToHajiri(deviceId?: number): Promise<{
    pushedPunches: number;
    skippedPunches: number;
    unknownUsers: string[];
    pushedFingerprints: number;
  }> {
    const run = this.pushQueue.then(
      () => this.executePushUnsyncedToHajiri(deviceId),
      () => this.executePushUnsyncedToHajiri(deviceId)
    );
    this.pushQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async executePushUnsyncedToHajiri(deviceId?: number): Promise<{
    pushedPunches: number;
    skippedPunches: number;
    unknownUsers: string[];
    pushedFingerprints: number;
  }> {
    const hajiri = this.hajiriFactory(this.db);
    await this.requireScopedHajiri(hajiri);
    const settings = this.db.getSettings();
    const directory = settings.requireHajiriAccountForUpload
      ? await hajiri.getUsers()
      : null;
    const registered = directory
      ? new Set(directory.filter((user) => user.is_active !== false).map((user) => user.user_id))
      : null;
    const fingerprintAllowed = directory
      ? new Set(directory.filter((user) => user.is_active !== false && user.allow_fingerprint !== false).map((user) => user.user_id))
      : null;
    const unsynced = this.db.getUnsyncedAttendance(deviceId)
      .filter((record) => !registered || registered.has(record.user_id));

    let pushedPunches = 0;
    let skippedPunches = 0;
    const unknownSet = new Set<string>();

    // Chunk into batches of 200 for reliable transmission
    const chunkSize = 200;
    for (let i = 0; i < unsynced.length; i += chunkSize) {
      const chunk = unsynced.slice(i, i + chunkSize);
      const res = await hajiri.pushAttendanceRecords(
        chunk.map((r) => ({
          user_id: r.user_id,
          timestamp: r.timestamp,
          status: r.status,
          punch: r.punch,
          device_id: r.device_remote_id,
          device_serial: r.device_serial,
        }))
      );

      if (!res.success) {
        throw new Error(res.message || 'Hajiri rejected attendance batch');
      }

      const unknown = new Set(res.unknown_users || []);
      unknown.forEach((u) => unknownSet.add(u));

      // Mark only records accepted (known users or deduplicated) as synced; keep unknown-user records unsynced for review
      const acceptedIds = chunk.filter((r) => !unknown.has(r.user_id)).map((r) => r.id);
      this.db.markAttendanceSynced(acceptedIds);

      pushedPunches += res.inserted ?? acceptedIds.length;
      skippedPunches += res.skipped ?? 0;
    }

    let pushedFingerprints = 0;
    if (settings.pushFingerprintsToServer) {
      // A previous upload may have been skipped by Hajiri but marked synced by an older bridge.
      this.db.requeueMissingFingerprints(await hajiri.getFingerprints());
      const unsyncedFps = this.db.getUnsyncedFingerprints()
        .filter((fingerprint) => !fingerprintAllowed || fingerprintAllowed.has(fingerprint.user_id));
      const fpChunkSize = 50;
      for (let i = 0; i < unsyncedFps.length; i += fpChunkSize) {
        const fpChunk = unsyncedFps.slice(i, i + fpChunkSize);
        const fpRes = await hajiri.pushFingerprints(fpChunk);
        if (!fpRes.success) {
          throw new Error(fpRes.message || 'Hajiri rejected fingerprint batch');
        }
        if ((fpRes.skipped ?? 0) === 0 && fpRes.saved === fpChunk.length) {
          this.db.markFingerprintsSynced(fpChunk.map((f) => f.id!).filter(Boolean));
          pushedFingerprints += fpRes.saved;
          continue;
        }

        // The API reports only a skipped count, so isolate failures before acknowledging them.
        for (const fingerprint of fpChunk) {
          const single = await hajiri.pushFingerprints([fingerprint]);
          if (!single.success) throw new Error(single.message || 'Hajiri rejected fingerprint');
          if (single.saved === 1 && (single.skipped ?? 0) === 0) {
            this.db.markFingerprintsSynced(fingerprint.id ? [fingerprint.id] : []);
            pushedFingerprints++;
          }
        }
      }
    }

    return {
      pushedPunches,
      skippedPunches,
      unknownUsers: Array.from(unknownSet),
      pushedFingerprints,
    };
  }

  // ==================== Safe Incremental Device Sync ====================

  async syncDevice(
    deviceId: number,
    trigger: SyncRunLog['trigger'] = 'manual',
    options: { pullOnly?: boolean } = {}
  ): Promise<SyncRunLog> {
    const initialDevice = this.db.getDeviceById(deviceId);
    if (!initialDevice) {
      throw new Error(`Device #${deviceId} not found`);
    }

    return this.withDeviceLock(deviceId, async () => {
      let device = this.db.getDeviceById(deviceId) ?? initialDevice;
      const settings = this.db.getSettings();
      const run = this.db.createSyncLog({
        device_id: device.id,
        device_name: device.name,
        trigger,
        message: `Connecting to ${device.name} (${device.ip}:${device.port})`,
      });

      this.emitSyncEvent({
        type: 'sync:start',
        deviceId: device.id,
        deviceName: device.name,
        stage: 'connect',
        message: `Starting sync for ${device.name}`,
      });

      const notes: string[] = [];
      let pulledPunches = 0;
      let pushedPunches = 0;
      let skippedPunches = 0;
      let pulledFingerprints = 0;
      let pushedFingerprints = 0;
      let syncedUsers = 0;
      let clearedDeviceLogs = false;
      let clockSynced = false;

      const client = this.zkFactory(device);
      let deviceFrozen = false;

      try {
        await this.connectWithRetry(client, 2);
        const info = await client.getInfo();
        const serial = info.serialNumber || device.serial_number || `ZK-${device.ip}`;

        device =
          this.db.updateDevice(device.id, {
            serial_number: serial,
            firmware_version: info.firmwareVersion,
            platform: info.platform,
            last_seen_at: new Date().toISOString(),
            last_error: null,
          }) ?? device;

        if (settings.beepOnSync) {
          await client.testVoice(24).catch(() => {});
        }

        // Freeze terminal scanner/keypad safely during read/write operations
        await client.disableDevice().catch(() => {});
        deviceFrozen = true;

        // 1. Sync device clock if drifted past threshold
        if (settings.syncDeviceClock && Math.abs(info.clockDriftSeconds) > settings.clockDriftThresholdSeconds) {
          this.emitSyncEvent({
            type: 'sync:progress',
            deviceId: device.id,
            deviceName: device.name,
            stage: 'clock',
            message: `Correcting terminal clock drift (${info.clockDriftSeconds}s)`,
          });
          await client.setTime(new Date());
          clockSynced = true;
          notes.push(`Clock adjusted (was ${info.deviceTime}, drifted by ${info.clockDriftSeconds}s)`);
        }

        // 2. Pull users, attendance logs, and fingerprint templates from terminal
        this.emitSyncEvent({
          type: 'sync:progress',
          deviceId: device.id,
          deviceName: device.name,
          stage: 'pull-device',
          message: `Reading users, punches, and templates from ${device.name}`,
        });

        const deviceUsers = await client.getUsers();
        if (deviceUsers.length > 0) {
          this.db.upsertUsers(deviceUsers);
        }

        const deviceTemplates = await client.getTemplates(deviceUsers);
        if (deviceTemplates.length > 0) {
          pulledFingerprints = this.db.upsertFingerprints(deviceTemplates, false);
          notes.push(`Read ${deviceTemplates.length} fingerprint templates from terminal`);
        }

        const rawAttendances = await client.getAttendances();
        const staged = this.db.insertAttendanceBatch(
          rawAttendances.map((a) => ({
            device_id: device.id,
            device_remote_id: device.remote_id,
            device_serial: serial,
            uid: a.uid,
            user_id: a.user_id,
            timestamp: a.timestamp,
            status: this.resolveAttendanceStatus(a.status, a.user_id, deviceUsers, deviceTemplates),
            punch: a.punch,
            synced: false,
          }))
        );
        pulledPunches = staged.inserted;
        notes.push(`Terminal held ${rawAttendances.length} punches (${staged.inserted} new staged locally)`);

        // 3. Reconcile device + push staged attendance & fingerprints to Hajiri server (unless pull-only)
        let serverConfirmedAttendance = false;
        if (!options.pullOnly) {
          this.emitSyncEvent({
            type: 'sync:progress',
            deviceId: device.id,
            deviceName: device.name,
            stage: 'push-server',
            message: `Uploading staged records to Hajiri (${settings.hajiriBaseUrl})`,
          });

          try {
            const hajiri = this.hajiriFactory(this.db);
            await this.requireScopedHajiri(hajiri);
            device = await this.reconcileDeviceWithHajiri(device, info, hajiri);

            const pushResult = await this.pushUnsyncedToHajiri(device.id);
            pushedPunches = pushResult.pushedPunches;
            skippedPunches = pushResult.skippedPunches;
            pushedFingerprints = pushResult.pushedFingerprints;
            serverConfirmedAttendance =
              pushResult.unknownUsers.length === 0 &&
              this.db.getUnsyncedAttendance(device.id).length === 0;

            if (pushResult.unknownUsers.length > 0) {
              notes.push(
                `Warning: ${pushResult.unknownUsers.length} badge ID(s) rejected by Hajiri (missing HRMS employee or disallowed attendance method) (${pushResult.unknownUsers.join(', ')}) — retained in local unsynced queue`
              );
            }

            // 4. Safe gated attendance-log clear (ONLY if explicitly enabled AND server verified 100% of punches)
            if (settings.clearAttendanceAfterSync && serverConfirmedAttendance && rawAttendances.length > 0) {
              this.emitSyncEvent({
                type: 'sync:progress',
                deviceId: device.id,
                deviceName: device.name,
                stage: 'clear-logs',
                message: `Clearing verified attendance logs on ${device.name}`,
              });
              await client.clearAttendanceLog();
              clearedDeviceLogs = true;
              notes.push('Cleared verified attendance logs from terminal');
            }

            // 5. Pull authoritative users & templates from Hajiri and incrementally diff-push to terminal
            if (settings.syncUsersToDevice || settings.syncFingerprintsToDevice) {
              this.emitSyncEvent({
                type: 'sync:progress',
                deviceId: device.id,
                deviceName: device.name,
                stage: 'sync-directory',
                message: `Syncing Hajiri employee directory incrementally to ${device.name}`,
              });

              await this.pullDirectoryFromHajiri();
              const canonicalUsers = this.db.listUsers();

              let terminalUidMap = new Map<string, number>();
              for (const u of deviceUsers) {
                terminalUidMap.set(String(u.user_id), u.uid);
              }

              let wroteToTerminal = false;
              if (settings.syncUsersToDevice) {
                const userPush = await this.incrementalPushUsers(client, deviceUsers, canonicalUsers);
                syncedUsers = userPush.updated;
                terminalUidMap = userPush.userIdToUid;
                if (syncedUsers > 0) {
                  wroteToTerminal = true;
                  notes.push(`Incrementally updated ${syncedUsers} user slot(s) on terminal`);
                }
              }

              if (settings.syncFingerprintsToDevice) {
                const canonicalFps = this.db.listFingerprints();
                const writtenFps = await this.incrementalPushTemplates(
                  client,
                  deviceTemplates,
                  canonicalFps,
                  terminalUidMap
                );
                if (writtenFps > 0) {
                  wroteToTerminal = true;
                  notes.push(`Incrementally uploaded ${writtenFps} biometric template(s) to terminal`);
                }
              }

              if (wroteToTerminal) {
                await client.refreshData().catch(() => {});
              }
            }
          } catch (serverErr) {
            const serverMsg = serverErr instanceof Error ? serverErr.message : String(serverErr);
            notes.push(`Hajiri server unreachable (staged safely offline): ${serverMsg}`);

            const partial = this.db.updateSyncLog(run.id, {
              status: 'partial',
              finished_at: new Date().toISOString(),
              pulled_punches: pulledPunches,
              pushed_punches: pushedPunches,
              skipped_punches: skippedPunches,
              pulled_fingerprints: pulledFingerprints,
              pushed_fingerprints: pushedFingerprints,
              synced_users: syncedUsers,
              cleared_device_logs: clearedDeviceLogs,
              clock_synced: clockSynced,
              message: `Pulled ${pulledPunches} new punches offline; Hajiri sync incomplete (${serverMsg})`,
              details: notes.join('\n'),
            })!;

            this.emitSyncEvent({
              type: 'sync:complete',
              deviceId: device.id,
              deviceName: device.name,
              message: partial.message,
            });
            return partial;
          }
        }

        if (settings.beepOnSync) {
          await client.testVoice(24).catch(() => {});
        }

        const nowIso = new Date().toISOString();
        this.db.updateDevice(device.id, {
          last_synced_at: nowIso,
          last_seen_at: nowIso,
          last_error: null,
        });

        const remainingPunches = options.pullOnly ? 0 : this.db.getUnsyncedAttendance(device.id).length;
        const finished = this.db.updateSyncLog(run.id, {
          status: remainingPunches > 0 ? 'partial' : 'success',
          finished_at: nowIso,
          pulled_punches: pulledPunches,
          pushed_punches: pushedPunches,
          skipped_punches: skippedPunches,
          pulled_fingerprints: pulledFingerprints,
          pushed_fingerprints: pushedFingerprints,
          synced_users: syncedUsers,
          cleared_device_logs: clearedDeviceLogs,
          clock_synced: clockSynced,
          message: options.pullOnly
            ? `Pulled ${pulledPunches} new punches from ${device.name}`
            : `Synced ${device.name}: ${pulledPunches} pulled, ${pushedPunches} uploaded, ${syncedUsers} users updated${remainingPunches > 0 ? `; ${remainingPunches} punch(es) still pending in Hajiri` : ''}`,
          details: notes.join('\n'),
        })!;

        this.emitSyncEvent({
          type: 'sync:complete',
          deviceId: device.id,
          deviceName: device.name,
          message: finished.message,
        });

        return finished;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.db.updateDevice(device.id, { last_error: msg });

        const failed = this.db.updateSyncLog(run.id, {
          status: 'failed',
          finished_at: new Date().toISOString(),
          pulled_punches: pulledPunches,
          pushed_punches: pushedPunches,
          skipped_punches: skippedPunches,
          pulled_fingerprints: pulledFingerprints,
          pushed_fingerprints: pushedFingerprints,
          synced_users: syncedUsers,
          cleared_device_logs: clearedDeviceLogs,
          clock_synced: clockSynced,
          message: `Sync failed for ${device.name}: ${msg}`,
          details: [...notes, `Error: ${msg}`].join('\n'),
        })!;

        this.emitSyncEvent({
          type: 'sync:error',
          deviceId: device.id,
          deviceName: device.name,
          message: failed.message,
        });

        return failed;
      } finally {
        if (deviceFrozen) {
          await client.enableDevice().catch(() => {});
        }
        await client.disconnect().catch(() => {});
      }
    });
  }

  private async incrementalPushUsers(
    client: IZkClient,
    deviceUsers: ZkUser[],
    canonicalUsers: ZkUser[]
  ): Promise<{ updated: number; userIdToUid: Map<string, number> }> {
    const byUserId = new Map<string, ZkUser>();
    const uidOwner = new Map<number, string>();
    const userIdToUid = new Map<string, number>();

    for (const u of deviceUsers) {
      const key = String(u.user_id);
      byUserId.set(key, u);
      uidOwner.set(u.uid, key);
      userIdToUid.set(key, u.uid);
    }

    const allocateUid = (preferred: number, userId: string): number => {
      if (preferred > 0 && preferred < 65535) {
        const owner = uidOwner.get(preferred);
        if (!owner || owner === userId) {
          uidOwner.set(preferred, userId);
          return preferred;
        }
      }
      let candidate = 1;
      while (uidOwner.has(candidate) && candidate < 65535) {
        candidate++;
      }
      if (candidate >= 65535) {
        throw new Error('Terminal UID capacity (65,534 users) reached');
      }
      uidOwner.set(candidate, userId);
      return candidate;
    };

    let updated = 0;
    for (const target of canonicalUsers) {
      const key = String(target.user_id);
      if (target.is_active === false) {
        const existing = byUserId.get(key);
        if (existing) {
          await client.deleteUser(existing.uid).catch(() => {});
          uidOwner.delete(existing.uid);
          userIdToUid.delete(key);
          updated++;
        }
        continue;
      }

      const existing = byUserId.get(key);
      const assignedUid = existing ? existing.uid : allocateUid(target.uid, key);
      userIdToUid.set(key, assignedUid);

      const changed =
        !existing ||
        existing.name !== target.name ||
        existing.privilege !== target.privilege ||
        existing.card !== target.card ||
        existing.group_id !== target.group_id ||
        (Boolean(target.password) && existing.password !== target.password);

      if (changed) {
        await client.setUser({
          ...target,
          uid: assignedUid,
          // Preserve terminal PIN password if Hajiri does not store passwords
          password: target.password || existing?.password || '',
        });
        updated++;
      }
    }
    return { updated, userIdToUid };
  }

  private async incrementalPushTemplates(
    client: IZkClient,
    deviceTemplates: ZkFingerprint[],
    canonicalTemplates: ZkFingerprint[],
    userIdToUid: Map<string, number>
  ): Promise<number> {
    const existingMap = new Map<string, string>();
    for (const t of deviceTemplates) {
      existingMap.set(`${t.user_id}:${t.fid}`, t.template);
    }

    let uploaded = 0;
    for (const tpl of canonicalTemplates) {
      const key = `${tpl.user_id}:${tpl.fid}`;
      if (existingMap.get(key) === tpl.template) continue;

      const terminalUid = userIdToUid.get(String(tpl.user_id));
      if (!terminalUid) continue; // Only upload templates for users present on this terminal

      await client.saveUserTemplate({
        ...tpl,
        uid: terminalUid,
      });
      uploaded++;
    }
    return uploaded;
  }

  async syncAll(trigger: SyncRunLog['trigger'] = 'manual'): Promise<SyncRunLog[]> {
    if (this.isSyncing) {
      throw new Error('A sync cycle is already running');
    }

    this.isSyncing = true;
    const results: SyncRunLog[] = [];

    try {
      const settings = this.db.getSettings();

      if (settings.pullDevicesFromServer) {
        try {
          await this.pullDevicesFromHajiri();
        } catch {
          // Continue with locally known devices even if Hajiri server is offline
        }
      }

      const activeDevices = this.db.listDevices().filter((d) => d.is_active);

      for (const device of activeDevices) {
        // Per-device isolated execution: one offline terminal never stops subsequent terminals
        const log = await this.syncDevice(device.id, trigger);
        results.push(log);
      }

      // Also flush any remaining unsynced records not tied to an active device
      if (this.db.getUnsyncedAttendance().length > 0) {
        try {
          await this.pushUnsyncedToHajiri();
        } catch {
          // Will retry on next cycle
        }
      }

      return results;
    } finally {
      this.isSyncing = false;
    }
  }
}
