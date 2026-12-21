import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalDatabase } from '../src/server/db/database';
import { SyncEngine } from '../src/server/sync/engine';
import { injectSimulatedPunch } from '../src/server/zkteco';

function startMockHajiriServer() {
  const receivedAttendance: Array<Record<string, unknown>> = [];
  const receivedFingerprints: Array<Record<string, unknown>> = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const body = bodyStr ? JSON.parse(bodyStr) : {};
      res.setHeader('Content-Type', 'application/json');

      if (req.url === '/api/health') {
        res.end(
          JSON.stringify({
            success: true,
            service: 'Hajiri Mock',
            status: 'ok',
            counts: { devices: 1, users: 2, fingerprints: 0, attendance_records: receivedAttendance.length },
          })
        );
        return;
      }

      if (req.url === '/api/devices' && req.method === 'GET') {
        res.end(JSON.stringify({ success: true, data: [] }));
        return;
      }

      if (req.url === '/api/users' && req.method === 'GET') {
        res.end(
          JSON.stringify({
            success: true,
            data: [
              { uid: 1, user_id: '1', name: 'Aarav Sharma', privilege: 14, password: '', group_id: '1', card: 4019283 },
              { uid: 2, user_id: '2', name: 'Prakriti Adhikari', privilege: 0, password: '', group_id: '1', card: 4019284 },
              { uid: 4, user_id: '4', name: 'New Hire Kiran', privilege: 0, password: '', group_id: '1', card: 4019299 },
            ],
          })
        );
        return;
      }

      if (req.url === '/api/fingerprints' && req.method === 'GET') {
        res.end(JSON.stringify({ success: true, data: [] }));
        return;
      }

      if (req.url === '/api/fingerprints/bulk' && req.method === 'POST') {
        const list = Array.isArray(body.data) ? body.data : [];
        receivedFingerprints.push(...list);
        res.end(JSON.stringify({ success: true, saved: list.length, skipped: 0 }));
        return;
      }

      if (req.url === '/api/attendance-records/bulk' && req.method === 'POST') {
        const list = Array.isArray(body.data) ? body.data : [];
        const unknownUsers: string[] = [];
        let inserted = 0;
        for (const item of list) {
          if (item.user_id === '999') {
            unknownUsers.push('999');
            continue;
          }
          receivedAttendance.push(item);
          inserted++;
        }
        res.end(
          JSON.stringify({
            success: true,
            inserted,
            skipped: 0,
            unknown_users: unknownUsers,
          })
        );
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ success: false, message: 'Not found' }));
    });
  });

  return new Promise<{
    url: string;
    receivedAttendance: Array<Record<string, unknown>>;
    receivedFingerprints: Array<Record<string, unknown>>;
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        receivedAttendance,
        receivedFingerprints,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

describe('Safe Incremental SyncEngine', () => {
  let db: LocalDatabase;
  let mockServer: Awaited<ReturnType<typeof startMockHajiriServer>>;

  beforeEach(async () => {
    db = await LocalDatabase.open(null);
    mockServer = await startMockHajiriServer();
    db.updateSettings({
      hajiriBaseUrl: mockServer.url,
      pullDevicesFromServer: false,
      syncDeviceClock: true,
      clockDriftThresholdSeconds: 30,
      clearAttendanceAfterSync: false,
      syncUsersToDevice: true,
    });
  });

  afterEach(async () => {
    db.close();
    await mockServer.close();
  });

  it('pulls punches, syncs drifted clock, uploads to Hajiri, and pushes new users incrementally', async () => {
    const dev = db.upsertDevice({
      name: 'Sim Entrance',
      ip: `sim://test-${Date.now()}`,
      port: 4370,
      is_simulated: true,
    });

    const engine = new SyncEngine(db);
    const run = await engine.syncDevice(dev.id, 'manual');

    expect(run.status).toBe('success');
    expect(run.pulled_punches).toBe(3);
    expect(run.pushed_punches).toBe(3);
    expect(run.clock_synced).toBe(true);
    expect(run.cleared_device_logs).toBe(false);
    expect(run.synced_users).toBeGreaterThanOrEqual(1); // New Hire Kiran pushed
    expect(mockServer.receivedAttendance).toHaveLength(3);
    expect(mockServer.receivedFingerprints).toHaveLength(1);

    // Local DB should show all 3 records as synced
    expect(db.getUnsyncedAttendance()).toHaveLength(0);
    expect(db.queryAttendance().total).toBe(3);

    // Second sync should be idempotent (0 new punches pulled)
    const run2 = await engine.syncDevice(dev.id, 'manual');
    expect(run2.pulled_punches).toBe(0);
    expect(run2.clock_synced).toBe(false);
  });

  it('refuses to clear device logs if unknown user punches were rejected by server', async () => {
    db.updateSettings({ clearAttendanceAfterSync: true });
    const ip = `sim://unknown-${Date.now()}`;
    const dev = db.upsertDevice({
      name: 'Sim Gate 2',
      ip,
      port: 4370,
      is_simulated: true,
    });

    injectSimulatedPunch(`${dev.id}:${ip}`, { user_id: '999', punch: 0, status: 1 });

    const engine = new SyncEngine(db);
    const run = await engine.syncDevice(dev.id, 'manual');

    expect(run.status).toBe('success');
    // Must NOT wipe device logs when badge #999 wasn't confirmed by Hajiri!
    expect(run.cleared_device_logs).toBe(false);
    expect(db.getUnsyncedAttendance().map((r) => r.user_id)).toEqual(['999']);
  });

  it('reconciles DHCP IP changes by serial number and recovers interrupted sync logs', async () => {
    const first = db.upsertDevice({
      name: 'Office K40',
      serial_number: '3259153300049',
      ip: '192.168.1.201',
      port: 4370,
    });

    // Router assigns a new IP to the same physical serial number
    const updated = db.upsertDevice({
      name: 'Office K40',
      serial_number: '3259153300049',
      ip: '192.168.1.215',
      port: 4370,
    });

    expect(updated.id).toBe(first.id);
    expect(updated.ip).toBe('192.168.1.215');
    expect(db.listDevices()).toHaveLength(1);

    // Stuck running sync log recovers cleanly on restart
    const stuck = db.createSyncLog({
      device_id: first.id,
      device_name: first.name,
      trigger: 'manual',
      message: 'Mid-sync before crash',
    });
    expect(stuck.status).toBe('running');

    db.recoverInterruptedSyncLogs();
    const recovered = db.getSyncLog(stuck.id);
    expect(recovered?.status).toBe('failed');
    expect(recovered?.finished_at).not.toBeNull();
  });

  it('cleanly pauses and resumes live monitor around a device sync without lock collision', async () => {
    const dev = db.upsertDevice({
      name: 'Sim Live Gate',
      ip: `sim://live-${Date.now()}`,
      port: 4370,
      is_simulated: true,
    });

    const engine = new SyncEngine(db);
    try {
      await engine.startLiveMonitor(dev.id);
      expect(engine.getStatus().liveDeviceIds).toContain(dev.id);

      const run = await engine.syncDevice(dev.id, 'manual');
      expect(run.status).toBe('success');

      // Wait briefly for async live resume after lock release
      await new Promise((r) => setTimeout(r, 50));
      expect(engine.getStatus().liveDeviceIds).toContain(dev.id);
    } finally {
      await engine.shutdown();
    }
  });

  it('normalizes K40 ExtendFmt=0 status=0 fingerprint punches for users without a terminal password', async () => {
    const ip = `sim://k40-status-${Date.now()}`;
    const dev = db.upsertDevice({
      name: 'Office K40',
      ip,
      port: 4370,
      is_simulated: true,
    });

    // User #11 has a fingerprint and no password (exact K40 Ver 6.60 scenario)
    db.upsertUsers([
      { uid: 1, user_id: '1', name: 'Aarav Sharma', privilege: 0, password: '', group_id: '', card: 0 },
    ]);
    injectSimulatedPunch(`${dev.id}:${ip}`, { user_id: '1', punch: 0, status: 0 });

    const engine = new SyncEngine(db);
    const run = await engine.syncDevice(dev.id, 'manual', { pullOnly: true });
    expect(run.status).toBe('success');

    const latest = db.queryAttendance({ user_id: '1' }).items[0];
    expect(latest.status).toBe(1); // Normalized to Fingerprint instead of Password
  });
});
