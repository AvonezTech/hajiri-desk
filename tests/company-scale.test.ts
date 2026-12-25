import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { LocalDatabase } from '../src/server/db/database';
import { SyncEngine } from '../src/server/sync/engine';
import { createExpressApp } from '../src/server/app';
import {
  buildFingerprintMark,
  encodeUser72,
  encodeZkTime,
  parseAttendanceBuffer,
  parseTemplatesBuffer,
  parseUsersBuffer,
  type IZkClient,
  type ZkAttendanceRaw,
} from '../src/server/zkteco';
import type { DeviceInfo, DeviceRecord, ZkFingerprint, ZkUser } from '../src/shared/types';

/**
 * High-volume in-memory ZKTeco terminal with 50 users, PIN passwords, 100 templates (~130KB), and 1,100 punches.
 */
class FiftyUserTerminalMock implements IZkClient {
  public users = new Map<number, ZkUser>();
  public templates = new Map<string, ZkFingerprint>();
  public attendances: ZkAttendanceRaw[] = [];
  public refreshCalls = 0;

  constructor(private readonly serial: string, startUserIdx: number, endUserIdx: number) {
    // Seed 50 users with PIN passwords (e.g. "1234") and 2 templates each
    for (let i = 1; i <= 50; i++) {
      // Intentionally offset terminal UID (i + 100) to test UID collision & template UID remapping!
      const terminalUid = i + 100;
      const userId = String(i);
      this.users.set(terminalUid, {
        uid: terminalUid,
        user_id: userId,
        name: `Old Name ${i}`,
        privilege: i === 1 ? 14 : 0,
        password: `${1000 + i}`, // PIN password enrolled on hardware
        group_id: '1',
        card: 500000 + i,
      });

      if (i >= startUserIdx && i <= endUserIdx) {
        for (const fid of [0, 6]) {
          const tpl = `${i.toString(16).padStart(4, '0')}${fid.toString(16).padStart(2, '0')}53533231`.repeat(130); // ~1300 bytes hex
          this.templates.set(`${terminalUid}:${fid}`, {
            uid: terminalUid,
            user_id: userId,
            fid,
            size: tpl.length / 2,
            valid: 1,
            template: tpl,
            mark: buildFingerprintMark(tpl),
          });
        }

        // 22 punches per employee (11 days * 2 punches) mixing fingerprint (1), PIN (0), card (2)
        for (let d = 1; d <= 11; d++) {
          const day = String(d).padStart(2, '0');
          const status = i % 3 === 0 ? 0 : i % 3 === 1 ? 1 : 2;
          this.attendances.push(
            { uid: terminalUid, user_id: userId, timestamp: `2026-12-${day} 09:25:00`, status, punch: 0 },
            { uid: terminalUid, user_id: userId, timestamp: `2026-12-${day} 17:35:00`, status, punch: d % 2 }
          );
        }
      }
    }
  }

  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  async disableDevice(): Promise<void> {}
  async enableDevice(): Promise<void> {}
  async refreshData(): Promise<void> {
    this.refreshCalls++;
  }
  async getTime(): Promise<Date> {
    return new Date();
  }
  async setTime(): Promise<void> {}
  async getInfo(): Promise<DeviceInfo> {
    return {
      serialNumber: this.serial,
      deviceName: 'K40-Company',
      firmwareVersion: 'Ver 6.60',
      platform: 'JZ4725_TFT',
      macAddress: '00:17:61:AA:BB:CC',
      userCount: this.users.size,
      fpCount: this.templates.size,
      attendanceCount: this.attendances.length,
      userCapacity: 1000,
      fpCapacity: 1000,
      attendanceCapacity: 80000,
      deviceTime: '2026-12-21 15:00:00',
      clockDriftSeconds: 0,
      protocol: 'tcp',
    };
  }
  async getUsers(): Promise<ZkUser[]> {
    return Array.from(this.users.values());
  }
  async setUser(user: ZkUser): Promise<void> {
    this.users.set(user.uid, { ...user });
  }
  async deleteUser(uid: number): Promise<void> {
    this.users.delete(uid);
  }
  async getTemplates(): Promise<ZkFingerprint[]> {
    return Array.from(this.templates.values());
  }
  async saveUserTemplate(finger: ZkFingerprint): Promise<void> {
    this.templates.set(`${finger.uid}:${finger.fid}`, { ...finger });
  }
  async getAttendances(): Promise<ZkAttendanceRaw[]> {
    return [...this.attendances];
  }
  async clearAttendanceLog(): Promise<void> {
    this.attendances = [];
  }
  async testVoice(): Promise<void> {}
  async startRealTimeLog(): Promise<() => Promise<void>> {
    return async () => {};
  }
}

describe('50-employee company scale & protocol stress tests', () => {
  let db: LocalDatabase;
  let server: http.Server;
  let baseUrl = '';
  let attendanceBatchCalls = 0;
  let fingerprintBatchCalls = 0;
  let totalReceivedAttendance = 0;
  let totalReceivedFingerprints = 0;

  beforeEach(async () => {
    db = await LocalDatabase.open(null);
    attendanceBatchCalls = 0;
    fingerprintBatchCalls = 0;
    totalReceivedAttendance = 0;
    totalReceivedFingerprints = 0;

    const canonicalUsers: ZkUser[] = Array.from({ length: 50 }, (_, idx) => {
      const id = idx + 1;
      return {
        uid: id,
        user_id: String(id),
        name: `Employee ${id}`,
        privilege: id === 1 ? 14 : 0,
        password: '', // Hajiri doesn't send PIN passwords — terminal PINs must be preserved!
        group_id: '1',
        card: 500000 + id,
        is_active: true,
      };
    });

    const receivedFpMap = new Map<string, Record<string, unknown>>();

    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        res.setHeader('Content-Type', 'application/json');

        if (req.url === '/api/devices' && req.method === 'GET') {
          res.end(JSON.stringify({ success: true, data: [] }));
          return;
        }
        if (req.url === '/api/devices' && req.method === 'POST') {
          res.statusCode = 201;
          res.end(JSON.stringify({ success: true, data: { id: 10, ...body } }));
          return;
        }
        if (req.url?.startsWith('/api/devices/') && req.method === 'PATCH') {
          res.end(JSON.stringify({ success: true, data: { id: 10, ...body } }));
          return;
        }
        if (req.url === '/api/users' && req.method === 'GET') {
          res.end(JSON.stringify({ success: true, data: canonicalUsers }));
          return;
        }
        if (req.url === '/api/fingerprints' && req.method === 'GET') {
          res.end(JSON.stringify({ success: true, data: Array.from(receivedFpMap.values()) }));
          return;
        }
        if (req.url === '/api/fingerprints/bulk' && req.method === 'POST') {
          fingerprintBatchCalls++;
          const list = Array.isArray(body.data) ? body.data : [];
          for (const item of list) {
            receivedFpMap.set(`${item.user_id}:${item.fid}`, { ...item, uid: Number(item.user_id) });
          }
          totalReceivedFingerprints += list.length;
          res.end(JSON.stringify({ success: true, saved: list.length, skipped: 0 }));
          return;
        }
        if (req.url === '/api/attendance-records/bulk' && req.method === 'POST') {
          attendanceBatchCalls++;
          const list = Array.isArray(body.data) ? body.data : [];
          totalReceivedAttendance += list.length;
          res.end(JSON.stringify({ success: true, inserted: list.length, skipped: 0, unknown_users: [] }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ success: false }));
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });

    db.updateSettings({
      hajiriBaseUrl: baseUrl,
      pullDevicesFromServer: false,
      syncDeviceClock: false,
      beepOnSync: false,
      syncUsersToDevice: true,
      syncFingerprintsToDevice: true,
      pushFingerprintsToServer: true,
    });
  });

  afterEach(async () => {
    db.close();
    await new Promise<void>((done) => server.close(() => done()));
  });

  it('binary codec round-trips 50 users, 100 templates (~130KB), and 2,200 attendance punches', () => {
    // 50 users (3,600 bytes)
    const userChunks = Array.from({ length: 50 }, (_, i) =>
      encodeUser72({
        uid: i + 1,
        user_id: String(i + 1),
        name: `Staff ${i + 1}`,
        privilege: i === 0 ? 14 : 0,
        password: `${2000 + i}`,
        group_id: '1',
        card: 800000 + i,
      })
    );
    const userPayload = Buffer.concat(userChunks);
    const userPrefixed = Buffer.alloc(4 + userPayload.length);
    userPrefixed.writeUInt32LE(userPayload.length, 0);
    userPayload.copy(userPrefixed, 4);
    const parsedUsers = parseUsersBuffer(userPrefixed);
    expect(parsedUsers).toHaveLength(50);
    expect(parsedUsers[49].password).toBe('2049');

    // 100 templates (~130KB)
    const tplParts: Buffer[] = [];
    const uidMap = new Map<number, string>();
    for (let i = 1; i <= 50; i++) {
      uidMap.set(i, String(i));
      for (const fid of [0, 6]) {
        const rawTpl = Buffer.alloc(1300, (i + fid) & 0xff);
        const rec = Buffer.alloc(6 + rawTpl.length);
        rec.writeUInt16LE(rec.length, 0);
        rec.writeUInt16LE(i, 2);
        rec.writeUInt8(fid, 4);
        rec.writeUInt8(1, 5);
        rawTpl.copy(rec, 6);
        tplParts.push(rec);
      }
    }
    const tplBody = Buffer.concat(tplParts);
    const tplPrefixed = Buffer.alloc(4 + tplBody.length);
    tplPrefixed.writeUInt32LE(tplBody.length, 0);
    tplBody.copy(tplPrefixed, 4);
    const parsedTpls = parseTemplatesBuffer(tplPrefixed, uidMap);
    expect(parsedTpls).toHaveLength(100);
    expect(parsedTpls[99].size).toBe(1300);

    // 2,200 attendance punches (88,000 bytes)
    const attParts: Buffer[] = [];
    const baseDt = new Date(2026, 11, 1, 9, 0, 0);
    for (let i = 0; i < 2200; i++) {
      const rec = Buffer.alloc(40, 0);
      const uid = (i % 50) + 1;
      rec.writeUInt16LE(uid, 0);
      rec.write(String(uid), 2, 'ascii');
      rec.writeUInt8(i % 3, 26); // 0=PW, 1=FP, 2=Card
      rec.writeUInt32LE(encodeZkTime(new Date(baseDt.getTime() + i * 60000)), 27);
      rec.writeUInt8(i % 2, 31);
      attParts.push(rec);
    }
    const attBody = Buffer.concat(attParts);
    const attPrefixed = Buffer.alloc(4 + attBody.length);
    attPrefixed.writeUInt32LE(attBody.length, 0);
    attBody.copy(attPrefixed, 4);
    const parsedAtt = parseAttendanceBuffer(attPrefixed);
    expect(parsedAtt).toHaveLength(2200);
  });

  it('syncs 50 employees, 100 templates (chunked), 1,100+ punches, preserves PIN passwords, and exports full CSV', async () => {
    const devA = db.upsertDevice({ name: 'Gate A K40', ip: '192.0.2.10', port: 4370 });
    const devB = db.upsertDevice({ name: 'Gate B K20', ip: '192.0.2.11', port: 4370 });

    // Gate A holds staff 1..25 (50 templates, 550 punches), Gate B holds staff 26..50 (50 templates, 550 punches)
    const mockA = new FiftyUserTerminalMock('SN-GATE-A', 1, 25);
    const mockB = new FiftyUserTerminalMock('SN-GATE-B', 26, 50);

    const engine = new SyncEngine(db, (device: DeviceRecord) =>
      device.id === devA.id ? mockA : mockB
    );

    const logs = await engine.syncAll('manual');
    expect(logs).toHaveLength(2);
    expect(logs.every((l) => l.status === 'success')).toBe(true);

    // All 1,100 punches uploaded in chunked batches of 200
    expect(totalReceivedAttendance).toBe(1100);
    expect(attendanceBatchCalls).toBe(6); // 3 chunks per terminal (200+200+150)

    // All 100 templates uploaded in chunked batches of 50
    expect(totalReceivedFingerprints).toBe(100);
    expect(fingerprintBatchCalls).toBe(2);

    // Verify Gate B received templates 1..25 from Gate A via Hajiri, mapped to Gate B's terminal UIDs (101..125)!
    expect(mockB.templates.size).toBe(100);
    expect(mockB.templates.has('101:0')).toBe(true);
    expect(mockB.refreshCalls).toBeGreaterThanOrEqual(1);

    // Verify terminal PIN passwords were preserved even though employee names were updated from Hajiri!
    expect(mockA.users.get(101)?.name).toBe('Employee 1');
    expect(mockA.users.get(101)?.password).toBe('1001');
    expect(mockB.users.get(150)?.name).toBe('Employee 50');
    expect(mockB.users.get(150)?.password).toBe('1050');

    // Verify 2nd sync is completely idempotent
    const logs2 = await engine.syncAll('manual');
    expect(logs2.every((l) => l.pulled_punches === 0 && l.pushed_punches === 0)).toBe(true);

    // Verify full CSV export exports ALL 1,100 rows (no 1,000-row truncation!)
    const app = createExpressApp(db, engine);
    const agent = request.agent(app);
    await agent.post('/api/auth/setup').send({ password: 'test-office-password' }).expect(200);
    const csvRes = await agent.get('/api/attendance/export.csv').expect(200);
    const lines = csvRes.text.trim().split('\n');
    expect(lines).toHaveLength(1101); // 1 header + 1,100 punches

    await engine.shutdown();
  });
});
