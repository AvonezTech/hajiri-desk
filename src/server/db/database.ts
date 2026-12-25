import fs from 'node:fs';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import path from 'node:path';
import initSqlJs, { type Database, type SqlJsStatic } from 'sql.js';
import {
  DEFAULT_SETTINGS,
  type AppSettings,
  type AttendanceLogRecord,
  type DeviceInput,
  type DeviceRecord,
  type SyncRunLog,
  type ZkFingerprint,
  type ZkUser,
} from '../../shared/types';

let sqlModulePromise: Promise<SqlJsStatic> | null = null;

function normalizeDeviceAddress(ip: string, port?: number): { ip: string; port?: number } {
  const trimmed = ip.trim();
  const match = /^(.*):(\d{1,5})$/.exec(trimmed);
  if (match && isIP(match[1]) === 4) {
    const embeddedPort = Number(match[2]);
    if (embeddedPort >= 1 && embeddedPort <= 65535) {
      return { ip: match[1], port: port ?? embeddedPort };
    }
  }
  return { ip: trimmed, port };
}

function locateWasmFile(file: string): string {
  // Handle packaged Electron asarUnpack first
  if (process.resourcesPath) {
    const asarCandidate = path.join(
      process.resourcesPath,
      'app.asar.unpacked',
      'node_modules',
      'sql.js',
      'dist',
      file
    );
    if (fs.existsSync(asarCandidate)) {
      return asarCandidate;
    }
  }

  // Standard Node resolution (works reliably under npx, global npm install, hoisted node_modules, and pnpm)
  try {
    return require.resolve(`sql.js/dist/${file}`);
  } catch {
    // Fall through to filesystem probes
  }

  const candidates = [
    path.join(process.cwd(), 'node_modules', 'sql.js', 'dist', file),
    path.join(__dirname, '..', 'node_modules', 'sql.js', 'dist', file),
    path.join(__dirname, '..', '..', 'node_modules', 'sql.js', 'dist', file),
    path.join(__dirname, '..', '..', '..', 'node_modules', 'sql.js', 'dist', file),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return file;
}

async function getSqlJs(): Promise<SqlJsStatic> {
  if (!sqlModulePromise) {
    sqlModulePromise = initSqlJs({ locateFile: locateWasmFile });
  }
  return sqlModulePromise;
}

export interface AttendanceQuery {
  search?: string;
  user_id?: string;
  device_id?: number;
  punch?: number;
  synced?: 'all' | 'synced' | 'unsynced';
  from?: string;
  to?: string;
  page?: number;
  perPage?: number;
}

export class LocalDatabase {
  private db!: Database;
  private readonly filePath: string | null;

  private constructor(filePath: string | null) {
    this.filePath = filePath;
  }

  static async open(filePath: string | null): Promise<LocalDatabase> {
    const instance = new LocalDatabase(filePath);
    const SQL = await getSqlJs();

    if (filePath && fs.existsSync(filePath)) {
      const fileBuffer = fs.readFileSync(filePath);
      instance.db = new SQL.Database(fileBuffer);
    } else {
      instance.db = new SQL.Database();
    }

    instance.migrate();
    instance.recoverInterruptedSyncLogs();
    instance.persist();
    return instance;
  }

  /**
   * Marks any stale "running" sync logs left behind by an abrupt crash/restart as failed.
   */
  recoverInterruptedSyncLogs(): void {
    const now = new Date().toISOString();
    this.exec(
      `UPDATE sync_logs
       SET status = 'failed',
           finished_at = ?,
           message = CASE
             WHEN message IS NULL OR message = '' THEN 'Interrupted by application restart'
             ELSE message || ' (interrupted by restart)'
           END
       WHERE status = 'running'`,
      [now]
    );
  }

  getFilePath(): string | null {
    return this.filePath;
  }

  private migrate(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS local_auth (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        salt TEXT NOT NULL,
        password_hash TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS devices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        remote_id INTEGER,
        name TEXT NOT NULL,
        serial_number TEXT,
        ip TEXT NOT NULL UNIQUE,
        port INTEGER NOT NULL DEFAULT 4370,
        timeout INTEGER NOT NULL DEFAULT 15,
        password INTEGER NOT NULL DEFAULT 0,
        force_udp INTEGER NOT NULL DEFAULT 0,
        ommit_ping INTEGER NOT NULL DEFAULT 0,
        encoding TEXT NOT NULL DEFAULT 'UTF-8',
        is_active INTEGER NOT NULL DEFAULT 1,
        is_simulated INTEGER NOT NULL DEFAULT 0,
        firmware_version TEXT,
        platform TEXT,
        last_seen_at TEXT,
        last_synced_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        uid INTEGER NOT NULL,
        user_id TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        privilege INTEGER NOT NULL DEFAULT 0,
        password TEXT NOT NULL DEFAULT '',
        group_id TEXT NOT NULL DEFAULT '',
        card INTEGER NOT NULL DEFAULT 0,
        email TEXT,
        is_active INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS fingerprints (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        uid INTEGER NOT NULL,
        user_id TEXT NOT NULL,
        fid INTEGER NOT NULL,
        size INTEGER NOT NULL,
        valid INTEGER NOT NULL DEFAULT 1,
        template TEXT NOT NULL,
        mark TEXT NOT NULL,
        synced INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(user_id, fid)
      );

      CREATE TABLE IF NOT EXISTS attendance_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        device_id INTEGER,
        device_remote_id INTEGER,
        device_serial TEXT,
        uid INTEGER NOT NULL DEFAULT 0,
        user_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        status INTEGER NOT NULL DEFAULT 1,
        punch INTEGER NOT NULL DEFAULT 0,
        synced INTEGER NOT NULL DEFAULT 0,
        synced_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(user_id, timestamp, punch, status)
      );

      CREATE INDEX IF NOT EXISTS idx_attendance_timestamp ON attendance_records(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_attendance_synced ON attendance_records(synced);
      CREATE INDEX IF NOT EXISTS idx_attendance_user ON attendance_records(user_id);

      CREATE TABLE IF NOT EXISTS sync_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        device_id INTEGER,
        device_name TEXT,
        trigger TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        pulled_punches INTEGER NOT NULL DEFAULT 0,
        pushed_punches INTEGER NOT NULL DEFAULT 0,
        skipped_punches INTEGER NOT NULL DEFAULT 0,
        pulled_fingerprints INTEGER NOT NULL DEFAULT 0,
        pushed_fingerprints INTEGER NOT NULL DEFAULT 0,
        synced_users INTEGER NOT NULL DEFAULT 0,
        cleared_device_logs INTEGER NOT NULL DEFAULT 0,
        clock_synced INTEGER NOT NULL DEFAULT 0,
        message TEXT NOT NULL DEFAULT '',
        details TEXT
      );
    `);
  }

  persist(): void {
    if (!this.filePath) return;
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const data = this.db.export();
    const tmpPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tmpPath, Buffer.from(data));
    fs.renameSync(tmpPath, this.filePath);
  }

  close(): void {
    this.persist();
    this.db.close();
  }

  exportBackup(): Buffer {
    return Buffer.from(this.db.export());
  }

  async importBackup(data: Buffer): Promise<{ users: number; fingerprints: number; devices: number; attendance: number }> {
    const SQL = await getSqlJs();
    let backup: Database;
    try { backup = new SQL.Database(data); }
    catch { throw new Error('This is not a valid Hajiri Desk backup.'); }
    const read = (table: string): Array<Record<string, unknown>> => {
      const stmt = backup.prepare(`SELECT * FROM ${table}`);
      const rows: Array<Record<string, unknown>> = [];
      while (stmt.step()) rows.push(stmt.getAsObject());
      stmt.free();
      return rows;
    };
    try {
      const settings = read('settings');
      const devices = read('devices');
      const users = read('users');
      const fingerprints = read('fingerprints');
      const attendance = read('attendance_records');
      const backupSettings = Object.fromEntries(settings.map((row) => [String(row.key), JSON.parse(String(row.value))])) as Partial<AppSettings>;
      const current = this.getSettings();
      if (current.hajiriApiKey && backupSettings.hajiriApiKey && current.hajiriApiKey !== backupSettings.hajiriApiKey) {
        throw new Error('This backup belongs to a different Hajiri connection.');
      }
      if (!current.hajiriApiKey) this.updateSettings(backupSettings);
      const localIds = new Map<number, number>();
      for (const row of devices) {
        const saved = this.upsertDevice(row as unknown as DeviceInput);
        localIds.set(Number(row.id), saved.id);
      }
      this.upsertUsers(users.map((row) => ({ ...row, is_active: Boolean(row.is_active) })) as unknown as ZkUser[]);
      this.upsertFingerprints(fingerprints as unknown as ZkFingerprint[]);
      const result = this.insertAttendanceBatch(attendance.map((row) => ({
        device_id: row.device_id == null ? null : localIds.get(Number(row.device_id)) ?? null,
        device_remote_id: row.device_remote_id == null ? null : Number(row.device_remote_id),
        device_serial: row.device_serial == null ? null : String(row.device_serial),
        uid: Number(row.uid), user_id: String(row.user_id), timestamp: String(row.timestamp),
        status: Number(row.status), punch: Number(row.punch), synced: Boolean(row.synced),
      })));
      return { users: users.length, fingerprints: fingerprints.length, devices: devices.length, attendance: result.inserted };
    } catch (error) {
      if (error instanceof Error && /different Hajiri connection/.test(error.message)) throw error;
      throw new Error(`Cannot import this Hajiri Desk backup: ${error instanceof Error ? error.message : String(error)}`);
    } finally { backup.close(); }
  }

  private queryAll<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): T[] {
    const stmt = this.db.prepare(sql);
    stmt.bind(params as (string | number | Uint8Array | null)[]);
    const rows: T[] = [];
    while (stmt.step()) {
      rows.push(stmt.getAsObject() as T);
    }
    stmt.free();
    return rows;
  }

  private queryOne<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): T | null {
    const rows = this.queryAll<T>(sql, params);
    return rows[0] ?? null;
  }

  private exec(sql: string, params: unknown[] = []): void {
    const stmt = this.db.prepare(sql);
    stmt.run(params as (string | number | Uint8Array | null)[]);
    stmt.free();
  }

  private lastInsertId(): number {
    const row = this.queryOne<{ id: number }>('SELECT last_insert_rowid() AS id');
    return Number(row?.id ?? 0);
  }

  // ==================== Settings ====================

  hasLocalPassword(): boolean {
    return this.queryOne<{ id: number }>('SELECT id FROM local_auth WHERE id = 1') !== null;
  }

  setLocalPassword(password: string): void {
    if (password.length < 12 || password.length > 256) {
      throw new Error('Use a password between 12 and 256 characters.');
    }
    const salt = randomBytes(32).toString('hex');
    const hash = scryptSync(password, salt, 64).toString('hex');
    this.exec('INSERT INTO local_auth (id, salt, password_hash) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET salt = excluded.salt, password_hash = excluded.password_hash', [salt, hash]);
    this.persist();
  }

  verifyLocalPassword(password: string): boolean {
    const row = this.queryOne<{ salt: string; password_hash: string }>('SELECT salt, password_hash FROM local_auth WHERE id = 1');
    if (!row || typeof password !== 'string' || password.length > 256) return false;
    const expected = Buffer.from(row.password_hash, 'hex');
    const actual = scryptSync(password, row.salt, expected.length);
    return timingSafeEqual(expected, actual);
  }

  getSettings(): AppSettings {
    const rows = this.queryAll<{ key: string; value: string }>('SELECT key, value FROM settings');
    const merged: Record<string, unknown> = { ...DEFAULT_SETTINGS };
    for (const row of rows) {
      try {
        merged[row.key] = JSON.parse(row.value);
      } catch {
        merged[row.key] = row.value;
      }
    }
    return merged as unknown as AppSettings;
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    const current = this.getSettings();
    const next: AppSettings = { ...current, ...patch };
    for (const [key, value] of Object.entries(next)) {
      this.exec(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        [key, JSON.stringify(value)]
      );
    }
    this.persist();
    return next;
  }

  // ==================== Devices ====================

  private mapDevice(row: Record<string, unknown>): DeviceRecord {
    return {
      id: Number(row.id),
      remote_id: row.remote_id !== null && row.remote_id !== undefined ? Number(row.remote_id) : null,
      name: String(row.name),
      serial_number: row.serial_number ? String(row.serial_number) : null,
      ip: String(row.ip),
      port: Number(row.port),
      timeout: Number(row.timeout),
      password: Number(row.password),
      force_udp: Boolean(row.force_udp),
      ommit_ping: Boolean(row.ommit_ping),
      encoding: String(row.encoding || 'UTF-8'),
      is_active: Boolean(row.is_active),
      is_simulated: Boolean(row.is_simulated),
      firmware_version: row.firmware_version ? String(row.firmware_version) : null,
      platform: row.platform ? String(row.platform) : null,
      last_seen_at: row.last_seen_at ? String(row.last_seen_at) : null,
      last_synced_at: row.last_synced_at ? String(row.last_synced_at) : null,
      last_error: row.last_error ? String(row.last_error) : null,
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  listDevices(): DeviceRecord[] {
    return this.queryAll('SELECT * FROM devices ORDER BY id ASC').map((r) => this.mapDevice(r));
  }

  getDeviceById(id: number): DeviceRecord | null {
    const row = this.queryOne('SELECT * FROM devices WHERE id = ?', [id]);
    return row ? this.mapDevice(row) : null;
  }

  getDeviceByIp(ip: string): DeviceRecord | null {
    const row = this.queryOne('SELECT * FROM devices WHERE ip = ?', [ip]);
    return row ? this.mapDevice(row) : null;
  }

  getDeviceByRemoteId(remoteId: number): DeviceRecord | null {
    const row = this.queryOne('SELECT * FROM devices WHERE remote_id = ?', [remoteId]);
    return row ? this.mapDevice(row) : null;
  }

  getDeviceBySerial(serial: string): DeviceRecord | null {
    if (!serial || !serial.trim()) return null;
    const row = this.queryOne('SELECT * FROM devices WHERE serial_number = ?', [serial.trim()]);
    return row ? this.mapDevice(row) : null;
  }

  reconcileDeviceRemoteId(localDeviceId: number, remoteId: number, serial?: string | null): void {
    this.exec(
      `UPDATE devices
       SET remote_id = ?, serial_number = COALESCE(?, serial_number), updated_at = ?
       WHERE id = ?`,
      [remoteId, serial ?? null, new Date().toISOString(), localDeviceId]
    );
    this.exec(
      `UPDATE attendance_records
       SET device_remote_id = ?, device_serial = COALESCE(?, device_serial)
       WHERE device_id = ? AND (device_remote_id IS NULL OR device_remote_id != ?)`,
      [remoteId, serial ?? null, localDeviceId, remoteId]
    );
    this.persist();
  }

  upsertDevice(input: DeviceInput): DeviceRecord {
    const { ip: trimmedIp, port } = normalizeDeviceAddress(input.ip, input.port);
    // Match by remote_id -> serial_number -> ip so router DHCP IP changes update cleanly without duplicates
    const existing =
      (input.remote_id ? this.getDeviceByRemoteId(input.remote_id) : null) ??
      (input.serial_number ? this.getDeviceBySerial(input.serial_number) : null) ??
      this.getDeviceByIp(trimmedIp);
    const now = new Date().toISOString();
    const isSimulated = Boolean(input.is_simulated || trimmedIp.startsWith('sim://'));

    if (existing) {
      // Avoid UNIQUE(ip) collision if another stale row temporarily holds trimmedIp
      const ipConflict = this.getDeviceByIp(trimmedIp);
      if (ipConflict && ipConflict.id !== existing.id) {
        this.exec('UPDATE devices SET ip = ? WHERE id = ?', [
          `${ipConflict.ip}#old-${ipConflict.id}`,
          ipConflict.id,
        ]);
      }

      this.exec(
        `UPDATE devices SET
          remote_id = COALESCE(?, remote_id),
          name = ?,
          serial_number = COALESCE(?, serial_number),
          ip = ?,
          port = ?,
          timeout = ?,
          password = ?,
          force_udp = ?,
          ommit_ping = ?,
          encoding = ?,
          is_active = ?,
          is_simulated = ?,
          updated_at = ?
         WHERE id = ?`,
        [
          input.remote_id ?? null,
          input.name?.trim() || existing.name,
          input.serial_number ?? null,
          trimmedIp,
          port ?? existing.port,
          input.timeout ?? existing.timeout,
          input.password ?? existing.password,
          (input.force_udp ?? existing.force_udp) ? 1 : 0,
          (input.ommit_ping ?? existing.ommit_ping) ? 1 : 0,
          input.encoding || existing.encoding,
          (input.is_active ?? existing.is_active) ? 1 : 0,
          isSimulated ? 1 : 0,
          now,
          existing.id,
        ]
      );
      this.persist();
      return this.getDeviceById(existing.id)!;
    }

    this.exec(
      `INSERT INTO devices
        (remote_id, name, serial_number, ip, port, timeout, password, force_udp, ommit_ping, encoding, is_active, is_simulated, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.remote_id ?? null,
        input.name?.trim() || `Terminal ${trimmedIp}`,
        input.serial_number ?? null,
        trimmedIp,
        port ?? 4370,
        input.timeout ?? 15,
        input.password ?? 0,
        input.force_udp ? 1 : 0,
        input.ommit_ping ? 1 : 0,
        input.encoding || 'UTF-8',
        (input.is_active ?? true) ? 1 : 0,
        isSimulated ? 1 : 0,
        now,
        now,
      ]
    );
    const id = this.lastInsertId();
    this.persist();
    return this.getDeviceById(id)!;
  }

  updateDevice(id: number, patch: Partial<DeviceInput & {
    firmware_version?: string | null;
    platform?: string | null;
    last_seen_at?: string | null;
    last_synced_at?: string | null;
    last_error?: string | null;
  }>): DeviceRecord | null {
    const existing = this.getDeviceById(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    const address = patch.ip !== undefined
      ? normalizeDeviceAddress(patch.ip, patch.port ?? existing.port)
      : { ip: existing.ip, port: patch.port ?? existing.port };
    const nextIp = address.ip;
    const nextSimulated =
      patch.is_simulated !== undefined
        ? patch.is_simulated
        : nextIp.startsWith('sim://') || existing.is_simulated;

    this.exec(
      `UPDATE devices SET
        remote_id = ?,
        name = ?,
        serial_number = ?,
        ip = ?,
        port = ?,
        timeout = ?,
        password = ?,
        force_udp = ?,
        ommit_ping = ?,
        encoding = ?,
        is_active = ?,
        is_simulated = ?,
        firmware_version = ?,
        platform = ?,
        last_seen_at = ?,
        last_synced_at = ?,
        last_error = ?,
        updated_at = ?
       WHERE id = ?`,
      [
        patch.remote_id !== undefined ? patch.remote_id : existing.remote_id,
        patch.name !== undefined ? patch.name.trim() : existing.name,
        patch.serial_number !== undefined ? patch.serial_number : existing.serial_number,
        nextIp,
        address.port,
        patch.timeout !== undefined ? patch.timeout : existing.timeout,
        patch.password !== undefined ? patch.password : existing.password,
        (patch.force_udp !== undefined ? patch.force_udp : existing.force_udp) ? 1 : 0,
        (patch.ommit_ping !== undefined ? patch.ommit_ping : existing.ommit_ping) ? 1 : 0,
        patch.encoding !== undefined ? patch.encoding : existing.encoding,
        (patch.is_active !== undefined ? patch.is_active : existing.is_active) ? 1 : 0,
        nextSimulated ? 1 : 0,
        patch.firmware_version !== undefined ? patch.firmware_version : existing.firmware_version,
        patch.platform !== undefined ? patch.platform : existing.platform,
        patch.last_seen_at !== undefined ? patch.last_seen_at : existing.last_seen_at,
        patch.last_synced_at !== undefined ? patch.last_synced_at : existing.last_synced_at,
        patch.last_error !== undefined ? patch.last_error : existing.last_error,
        now,
        id,
      ]
    );
    this.persist();
    return this.getDeviceById(id);
  }

  deleteDevice(id: number): boolean {
    const existing = this.getDeviceById(id);
    if (!existing) return false;
    this.exec('DELETE FROM devices WHERE id = ?', [id]);
    this.persist();
    return true;
  }

  // ==================== Users ====================

  listUsers(search?: string): ZkUser[] {
    const params: unknown[] = [];
    let sql = 'SELECT * FROM users';
    if (search && search.trim()) {
      sql += ' WHERE name LIKE ? OR user_id LIKE ? OR CAST(card AS TEXT) LIKE ?';
      const pattern = `%${search.trim()}%`;
      params.push(pattern, pattern, pattern);
    }
    sql += ' ORDER BY CAST(user_id AS INTEGER) ASC, uid ASC';
    return this.queryAll(sql, params).map((r) => ({
      uid: Number(r.uid),
      user_id: String(r.user_id),
      name: String(r.name),
      privilege: Number(r.privilege),
      password: String(r.password || ''),
      group_id: String(r.group_id || ''),
      card: Number(r.card || 0),
      email: r.email ? String(r.email) : null,
      is_active: Boolean(r.is_active),
    }));
  }

  upsertUsers(users: ZkUser[]): number {
    const now = new Date().toISOString();
    let count = 0;
    this.db.run('BEGIN TRANSACTION');
    try {
      for (const u of users) {
        this.exec(
          `INSERT INTO users (uid, user_id, name, privilege, password, group_id, card, email, is_active, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id) DO UPDATE SET
             uid = excluded.uid,
             name = excluded.name,
             privilege = excluded.privilege,
             password = excluded.password,
             group_id = excluded.group_id,
             card = excluded.card,
             email = COALESCE(excluded.email, users.email),
             is_active = excluded.is_active,
             updated_at = excluded.updated_at`,
          [
            u.uid,
            String(u.user_id),
            u.name,
            u.privilege ?? 0,
            u.password ?? '',
            u.group_id ?? '',
            u.card ?? 0,
            u.email ?? null,
            u.is_active === false ? 0 : 1,
            now,
          ]
        );
        count++;
      }
      this.db.run('COMMIT');
    } catch (err) {
      this.db.run('ROLLBACK');
      throw err;
    }
    this.persist();
    return count;
  }

  // ==================== Fingerprints ====================

  listFingerprints(userId?: string): ZkFingerprint[] {
    const params: unknown[] = [];
    let sql = 'SELECT * FROM fingerprints';
    if (userId) {
      sql += ' WHERE user_id = ?';
      params.push(userId);
    }
    sql += ' ORDER BY CAST(user_id AS INTEGER) ASC, fid ASC';
    return this.queryAll(sql, params).map((r) => ({
      id: Number(r.id),
      uid: Number(r.uid),
      user_id: String(r.user_id),
      fid: Number(r.fid),
      size: Number(r.size),
      valid: Number(r.valid),
      template: String(r.template),
      mark: String(r.mark),
      synced: Boolean(r.synced),
    }));
  }

  getUnsyncedFingerprints(): ZkFingerprint[] {
    return this.queryAll('SELECT * FROM fingerprints WHERE synced = 0 ORDER BY id ASC').map((r) => ({
      id: Number(r.id),
      uid: Number(r.uid),
      user_id: String(r.user_id),
      fid: Number(r.fid),
      size: Number(r.size),
      valid: Number(r.valid),
      template: String(r.template),
      mark: String(r.mark),
      synced: false,
    }));
  }

  upsertFingerprints(fingers: ZkFingerprint[], markSynced = false): number {
    const now = new Date().toISOString();
    let count = 0;
    this.db.run('BEGIN TRANSACTION');
    try {
      for (const f of fingers) {
        this.exec(
          `INSERT INTO fingerprints (uid, user_id, fid, size, valid, template, mark, synced, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id, fid) DO UPDATE SET
             uid = excluded.uid,
             size = excluded.size,
             valid = excluded.valid,
             template = excluded.template,
             mark = excluded.mark,
             synced = CASE WHEN excluded.template != fingerprints.template THEN ? ELSE MAX(fingerprints.synced, ?) END,
             updated_at = excluded.updated_at`,
          [
            f.uid,
            String(f.user_id),
            f.fid,
            f.size,
            f.valid ?? 1,
            f.template,
            f.mark,
            markSynced ? 1 : 0,
            now,
            markSynced ? 1 : 0,
            markSynced ? 1 : 0,
          ]
        );
        count++;
      }
      this.db.run('COMMIT');
    } catch (err) {
      this.db.run('ROLLBACK');
      throw err;
    }
    this.persist();
    return count;
  }

  markFingerprintsSynced(ids: number[]): void {
    if (ids.length === 0) return;
    const placeholders = ids.map(() => '?').join(',');
    this.exec(`UPDATE fingerprints SET synced = 1 WHERE id IN (${placeholders})`, ids);
    this.persist();
  }

  // ==================== Attendance Records ====================

  insertAttendanceBatch(
    records: Array<{
      device_id: number | null;
      device_remote_id: number | null;
      device_serial: string | null;
      uid: number;
      user_id: string;
      timestamp: string;
      status: number;
      punch: number;
      synced?: boolean;
    }>
  ): { inserted: number; duplicates: number } {
    if (records.length === 0) return { inserted: 0, duplicates: 0 };

    const beforeCount = Number(
      this.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM attendance_records')?.c ?? 0
    );

    const now = new Date().toISOString();
    this.db.run('BEGIN TRANSACTION');
    try {
      for (const rec of records) {
        this.exec(
          `INSERT OR IGNORE INTO attendance_records
            (device_id, device_remote_id, device_serial, uid, user_id, timestamp, status, punch, synced, synced_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            rec.device_id,
            rec.device_remote_id,
            rec.device_serial,
            rec.uid,
            String(rec.user_id),
            rec.timestamp,
            rec.status,
            rec.punch,
            rec.synced ? 1 : 0,
            rec.synced ? now : null,
            now,
          ]
        );
      }
      this.db.run('COMMIT');
    } catch (err) {
      this.db.run('ROLLBACK');
      throw err;
    }

    const afterCount = Number(
      this.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM attendance_records')?.c ?? 0
    );
    const inserted = Math.max(0, afterCount - beforeCount);
    const duplicates = Math.max(0, records.length - inserted);

    if (inserted > 0) {
      this.persist();
    }
    return { inserted, duplicates };
  }

  getUnsyncedAttendance(deviceId?: number): AttendanceLogRecord[] {
    const params: unknown[] = [];
    let sql = `
      SELECT a.*, u.name AS user_name, d.name AS device_name
      FROM attendance_records a
      LEFT JOIN users u ON u.user_id = a.user_id
      LEFT JOIN devices d ON d.id = a.device_id
      WHERE a.synced = 0
    `;
    if (deviceId !== undefined) {
      sql += ' AND a.device_id = ?';
      params.push(deviceId);
    }
    sql += ' ORDER BY a.timestamp ASC, a.id ASC';

    return this.queryAll(sql, params).map((r) => this.mapAttendance(r));
  }

  markAttendanceSynced(ids: number[]): void {
    if (ids.length === 0) return;
    const now = new Date().toISOString();
    const placeholders = ids.map(() => '?').join(',');
    this.exec(
      `UPDATE attendance_records SET synced = 1, synced_at = ? WHERE id IN (${placeholders})`,
      [now, ...ids]
    );
    this.persist();
  }

  queryAttendance(query: AttendanceQuery = {}): {
    items: AttendanceLogRecord[];
    total: number;
    page: number;
    perPage: number;
    totalPages: number;
  } {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (query.search && query.search.trim()) {
      conditions.push('(a.user_id LIKE ? OR u.name LIKE ? OR a.device_serial LIKE ? OR d.name LIKE ?)');
      const pat = `%${query.search.trim()}%`;
      params.push(pat, pat, pat, pat);
    }
    if (query.user_id) {
      conditions.push('a.user_id = ?');
      params.push(query.user_id);
    }
    if (query.device_id !== undefined) {
      conditions.push('a.device_id = ?');
      params.push(query.device_id);
    }
    if (query.punch !== undefined) {
      conditions.push('a.punch = ?');
      params.push(query.punch);
    }
    if (query.synced === 'synced') {
      conditions.push('a.synced = 1');
    } else if (query.synced === 'unsynced') {
      conditions.push('a.synced = 0');
    }
    if (query.from) {
      conditions.push('a.timestamp >= ?');
      params.push(query.from);
    }
    if (query.to) {
      conditions.push('a.timestamp <= ?');
      params.push(query.to);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const totalRow = this.queryOne<{ c: number }>(
      `SELECT COUNT(*) AS c
       FROM attendance_records a
       LEFT JOIN users u ON u.user_id = a.user_id
       LEFT JOIN devices d ON d.id = a.device_id
       ${where}`,
      params
    );
    const total = Number(totalRow?.c ?? 0);

    const perPage = query.perPage === 0 ? Math.max(total, 1) : Math.min(Math.max(query.perPage ?? 50, 1), 10000);
    const page = Math.max(query.page ?? 1, 1);
    const offset = (page - 1) * perPage;

    const rows = this.queryAll(
      `SELECT a.*, u.name AS user_name, d.name AS device_name
       FROM attendance_records a
       LEFT JOIN users u ON u.user_id = a.user_id
       LEFT JOIN devices d ON d.id = a.device_id
       ${where}
       ORDER BY a.timestamp DESC, a.id DESC
       LIMIT ? OFFSET ?`,
      [...params, perPage, offset]
    );

    return {
      items: rows.map((r) => this.mapAttendance(r)),
      total,
      page,
      perPage,
      totalPages: Math.max(1, Math.ceil(total / perPage)),
    };
  }

  private mapAttendance(row: Record<string, unknown>): AttendanceLogRecord {
    return {
      id: Number(row.id),
      device_id: row.device_id !== null && row.device_id !== undefined ? Number(row.device_id) : null,
      device_remote_id:
        row.device_remote_id !== null && row.device_remote_id !== undefined
          ? Number(row.device_remote_id)
          : null,
      device_name: row.device_name ? String(row.device_name) : null,
      device_serial: row.device_serial ? String(row.device_serial) : null,
      uid: Number(row.uid ?? 0),
      user_id: String(row.user_id),
      user_name: row.user_name ? String(row.user_name) : null,
      timestamp: String(row.timestamp),
      status: Number(row.status),
      punch: Number(row.punch),
      synced: Boolean(row.synced),
      synced_at: row.synced_at ? String(row.synced_at) : null,
      created_at: String(row.created_at),
    };
  }

  // ==================== Sync Logs ====================

  createSyncLog(input: {
    device_id: number | null;
    device_name: string | null;
    trigger: SyncRunLog['trigger'];
    message?: string;
  }): SyncRunLog {
    const startedAt = new Date().toISOString();
    this.exec(
      `INSERT INTO sync_logs (device_id, device_name, trigger, status, started_at, message)
       VALUES (?, ?, ?, 'running', ?, ?)`,
      [input.device_id, input.device_name, input.trigger, startedAt, input.message ?? 'Sync started']
    );
    const id = this.lastInsertId();
    this.persist();
    return this.getSyncLog(id)!;
  }

  updateSyncLog(
    id: number,
    patch: Partial<Omit<SyncRunLog, 'id' | 'device_id' | 'device_name' | 'trigger' | 'started_at'>>
  ): SyncRunLog | null {
    const existing = this.getSyncLog(id);
    if (!existing) return null;

    this.exec(
      `UPDATE sync_logs SET
        status = ?,
        finished_at = ?,
        pulled_punches = ?,
        pushed_punches = ?,
        skipped_punches = ?,
        pulled_fingerprints = ?,
        pushed_fingerprints = ?,
        synced_users = ?,
        cleared_device_logs = ?,
        clock_synced = ?,
        message = ?,
        details = ?
       WHERE id = ?`,
      [
        patch.status ?? existing.status,
        patch.finished_at !== undefined ? patch.finished_at : existing.finished_at,
        patch.pulled_punches ?? existing.pulled_punches,
        patch.pushed_punches ?? existing.pushed_punches,
        patch.skipped_punches ?? existing.skipped_punches,
        patch.pulled_fingerprints ?? existing.pulled_fingerprints,
        patch.pushed_fingerprints ?? existing.pushed_fingerprints,
        patch.synced_users ?? existing.synced_users,
        (patch.cleared_device_logs ?? existing.cleared_device_logs) ? 1 : 0,
        (patch.clock_synced ?? existing.clock_synced) ? 1 : 0,
        patch.message ?? existing.message,
        patch.details !== undefined ? patch.details : existing.details,
        id,
      ]
    );
    this.persist();
    return this.getSyncLog(id);
  }

  getSyncLog(id: number): SyncRunLog | null {
    const row = this.queryOne('SELECT * FROM sync_logs WHERE id = ?', [id]);
    return row ? this.mapSyncLog(row) : null;
  }

  listSyncLogs(limit = 50): SyncRunLog[] {
    return this.queryAll('SELECT * FROM sync_logs ORDER BY id DESC LIMIT ?', [limit]).map((r) =>
      this.mapSyncLog(r)
    );
  }

  private mapSyncLog(row: Record<string, unknown>): SyncRunLog {
    return {
      id: Number(row.id),
      device_id: row.device_id !== null && row.device_id !== undefined ? Number(row.device_id) : null,
      device_name: row.device_name ? String(row.device_name) : null,
      trigger: String(row.trigger) as SyncRunLog['trigger'],
      status: String(row.status) as SyncRunLog['status'],
      started_at: String(row.started_at),
      finished_at: row.finished_at ? String(row.finished_at) : null,
      pulled_punches: Number(row.pulled_punches ?? 0),
      pushed_punches: Number(row.pushed_punches ?? 0),
      skipped_punches: Number(row.skipped_punches ?? 0),
      pulled_fingerprints: Number(row.pulled_fingerprints ?? 0),
      pushed_fingerprints: Number(row.pushed_fingerprints ?? 0),
      synced_users: Number(row.synced_users ?? 0),
      cleared_device_logs: Boolean(row.cleared_device_logs),
      clock_synced: Boolean(row.clock_synced),
      message: String(row.message ?? ''),
      details: row.details ? String(row.details) : null,
    };
  }

  // ==================== Aggregates ====================

  getCounts() {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const todayPrefix = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const totalDevices = Number(this.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM devices')?.c ?? 0);
    const activeDevices = Number(
      this.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM devices WHERE is_active = 1')?.c ?? 0
    );
    const totalUsers = Number(this.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM users')?.c ?? 0);
    const totalFingerprints = Number(
      this.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM fingerprints')?.c ?? 0
    );
    const totalAttendance = Number(
      this.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM attendance_records')?.c ?? 0
    );
    const unsyncedAttendance = Number(
      this.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM attendance_records WHERE synced = 0')?.c ?? 0
    );
    const todayAttendance = Number(
      this.queryOne<{ c: number }>(
        'SELECT COUNT(*) AS c FROM attendance_records WHERE timestamp LIKE ?',
        [`${todayPrefix}%`]
      )?.c ?? 0
    );
    const lastSyncRun = this.listSyncLogs(1)[0] ?? null;

    return {
      totalDevices,
      activeDevices,
      totalUsers,
      totalFingerprints,
      totalAttendance,
      unsyncedAttendance,
      todayAttendance,
      lastSyncRun,
    };
  }
}
