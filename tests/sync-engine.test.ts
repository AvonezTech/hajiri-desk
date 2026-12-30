import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createExpressApp } from '../src/server/app';
import { LocalDatabase } from '../src/server/db/database';
import { buildPairingCode } from '../src/server/hajiri/pairing';
import { SyncEngine } from '../src/server/sync/engine';
import { createZkClient, injectSimulatedPunch } from '../src/server/zkteco';

function startMockHajiriServer() {
  const receivedAttendance: Array<Record<string, unknown>> = [];
  const receivedFingerprints: Array<Record<string, unknown>> = [];
  const remoteDevices: Array<Record<string, unknown>> = [];
  const remoteUsers = [
    { uid: 1, user_id: '1', name: 'Aarav Sharma', privilege: 14, password: '', group_id: '1', card: 4019283 },
    { uid: 2, user_id: '2', name: 'Prakriti Adhikari', privilege: 0, password: '', group_id: '1', card: 4019284 },
    { uid: 4, user_id: '4', name: 'New Hire Kiran', privilege: 0, password: '', group_id: '1', card: 4019299 },
  ];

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
            organization: req.headers['x-api-key']
              ? { id: 5, name: 'Test Company', slug: 'test-company' }
              : null,
            counts: { devices: 1, users: 2, fingerprints: 0, attendance_records: receivedAttendance.length },
          })
        );
        return;
      }

      if (req.url === '/api/devices' && req.method === 'GET') {
        res.end(JSON.stringify({ success: true, data: remoteDevices }));
        return;
      }

      if (req.url === '/api/users' && req.method === 'GET') {
        res.end(
          JSON.stringify({
            success: true,
            data: remoteUsers,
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
    remoteDevices: Array<Record<string, unknown>>;
    remoteUsers: typeof remoteUsers;
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        receivedAttendance,
        receivedFingerprints,
        remoteDevices,
        remoteUsers,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

describe('Safe Incremental SyncEngine', () => {
  let db: LocalDatabase;
  let mockServer: Awaited<ReturnType<typeof startMockHajiriServer>>;
  let setupEngine: SyncEngine | null = null;

  beforeEach(async () => {
    db = await LocalDatabase.open(null);
    mockServer = await startMockHajiriServer();
    db.updateSettings({
      hajiriBaseUrl: mockServer.url,
      hajiriApiKey: 'test-company-key',
      pullDevicesFromServer: false,
      syncDeviceClock: true,
      clockDriftThresholdSeconds: 30,
      clearAttendanceAfterSync: false,
      syncUsersToDevice: true,
    });
  });

  afterEach(async () => {
    await setupEngine?.shutdown();
    setupEngine = null;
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

  it('pushes a Hajiri staff-to-admin role edit to the terminal on the role check', async () => {
    const device = db.upsertDevice({ name: 'Role terminal', ip: `sim://role-${Date.now()}`, is_simulated: true });
    const engine = new SyncEngine(db);
    await engine.syncDevice(device.id, 'manual');
    mockServer.remoteUsers[1].privilege = 14;

    expect(await engine.syncRolesFromHajiri()).toBe(1);
    const client = createZkClient(device);
    await client.connect();
    try {
      expect((await client.getUsers()).find((user) => user.user_id === '2')?.privilege).toBe(14);
    } finally {
      await client.disconnect();
    }
    expect(await engine.syncRolesFromHajiri()).toBe(0);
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

    expect(run.status).toBe('partial');
    expect(run.message).toContain('1 punch(es) still pending');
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

  it('normalizes an imported terminal address that includes its port', () => {
    const stale = db.upsertDevice({
      remote_id: 89,
      name: 'K40',
      ip: '192.168.1.201:4370',
      port: 4370,
    });

    expect(stale.ip).toBe('192.168.1.201');
    expect(stale.port).toBe(4370);

    const refreshed = db.upsertDevice({
      remote_id: 89,
      name: 'K40',
      ip: '192.168.1.201:4370',
      port: 4370,
    });
    expect(refreshed.id).toBe(stale.id);
    expect(db.listDevices()).toHaveLength(1);

    const edited = db.updateDevice(stale.id, { ip: '192.168.1.202:4370' });
    expect(edited?.ip).toBe('192.168.1.202');
    expect(edited?.port).toBe(4370);
  });

  it('keeps one local mapping when Hajiri returns duplicate records for a serial', async () => {
    mockServer.remoteDevices.push(
      { id: 1, name: 'K40 old', serial_number: 'K40-123', ip: '192.168.1.201', port: 4370, last_synced_at: '2026-12-23T09:00:00Z' },
      { id: 89, name: 'K40 current', serial_number: 'K40-123', ip: '192.168.1.201', port: 4370, last_synced_at: '2026-12-23T10:00:00Z' },
      { id: 105, name: 'K40 malformed', serial_number: 'K40-123', ip: '192.168.1.201:4370', port: 4370, last_synced_at: null },
    );

    const engine = new SyncEngine(db);
    const first = await engine.pullDevicesFromHajiri();
    const second = await engine.pullDevicesFromHajiri();

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(db.listDevices()).toHaveLength(1);
    expect(db.listDevices()[0]).toMatchObject({ remote_id: 89, ip: '192.168.1.201', port: 4370 });
  });

  it('pairs, imports the directory, and performs the first sync in one setup request', async () => {
    mockServer.remoteDevices.push({
      id: 12,
      name: 'Test terminal',
      serial_number: 'TEST-12',
      ip: `sim://setup-${Date.now()}`,
      port: 4370,
    });
    setupEngine = new SyncEngine(db);
    const app = createExpressApp(db, setupEngine);
    const agent = request.agent(app);
    await agent.post('/api/auth/setup').send({ password: 'test-office-password' }).expect(200);
    const code = buildPairingCode({ url: mockServer.url, key: 'test-company-key', autoSync: true });

    const response = await agent
      .post('/api/hajiri/pair')
      .send({ code, autoScan: false })
      .expect(200);

    expect(response.body.data.importedDevices).toBe(1);
    expect(response.body.data.directory.users).toBe(3);
    expect(response.body.data.syncResults).toHaveLength(1);
    expect(response.body.data.syncResults[0].status).toBe('success');
    expect(db.listDevices()).toHaveLength(1);
    expect(db.getSettings().autoSyncEnabled).toBe(true);
  });

  it('refuses an unscoped setup code before importing data', async () => {
    setupEngine = new SyncEngine(db);
    const app = createExpressApp(db, setupEngine);
    const agent = request.agent(app);
    await agent.post('/api/auth/setup').send({ password: 'test-office-password' }).expect(200);
    const code = buildPairingCode({ url: mockServer.url });

    const response = await agent
      .post('/api/hajiri/pair')
      .send({ code, autoScan: false })
      .expect(422);

    expect(response.body.message).toMatch(/organization/i);
    expect(db.listDevices()).toHaveLength(0);
    expect(db.getSettings().autoSyncEnabled).toBe(false);
  });

  it('stages punches locally but does not upload to an unscoped Hajiri API', async () => {
    db.updateSettings({ hajiriApiKey: '' });
    const device = db.upsertDevice({
      name: 'Unscoped test terminal',
      ip: `sim://unscoped-${Date.now()}`,
      is_simulated: true,
    });

    const result = await new SyncEngine(db).syncDevice(device.id, 'manual');

    expect(result.status).toBe('partial');
    expect(result.message).toMatch(/organization/i);
    expect(db.getUnsyncedAttendance().length).toBeGreaterThan(0);
    expect(mockServer.receivedAttendance).toHaveLength(0);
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
