import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { LocalDatabase } from '../src/server/db/database';
import { SyncEngine } from '../src/server/sync/engine';
import { createExpressApp } from '../src/server/app';
import { buildPairingCode, parsePairingCode } from '../src/server/hajiri/pairing';
import type { Express } from 'express';

describe('Hajiri Desk Express API', () => {
  let db: LocalDatabase;
  let engine: SyncEngine;
  let app: Express;
  let agent: ReturnType<typeof request.agent>;

  beforeEach(async () => {
    db = await LocalDatabase.open(null);
    engine = new SyncEngine(db);
    app = createExpressApp(db, engine);
    agent = request.agent(app);
    await agent.post('/api/auth/setup').send({ password: 'test-office-password' }).expect(200);
  });

  afterEach(async () => {
    await engine.shutdown();
    db.close();
  });

  it('requires a Desk password and expires access on sign out', async () => {
    await request(app).get('/api/settings').expect(401);
    await agent.post('/api/auth/login').send({ password: 'wrong-password' }).expect(401);
    await agent.get('/api/settings').expect(200);
    await agent.post('/api/auth/logout').expect(200);
    await agent.get('/api/settings').expect(401);
    await agent.post('/api/auth/login').send({ password: 'test-office-password' }).expect(200);
    await agent.get('/api/settings').expect(200);
  });

  it('resets a forgotten password with a rotated recovery key', async () => {
    const initial = await agent.get('/api/auth/recovery').expect(200);
    expect(initial.body.data.hasRecoveryKey).toBe(true);

    const rotated = await agent.post('/api/auth/recovery-key')
      .send({ currentPassword: 'test-office-password' }).expect(200);
    const key = rotated.body.data.recoveryKey as string;
    expect(key).toMatch(/^HDK-/);

    await request(app).post('/api/auth/recover')
      .send({ method: 'recovery-key', secret: 'HDK-AAAA-BBBB-CCCC-DDDD', newPassword: 'new-office-password' })
      .expect(401);
    await request(app).post('/api/auth/recover')
      .send({ method: 'recovery-key', secret: key, newPassword: 'new-office-password' })
      .expect(200);
    await agent.get('/api/settings').expect(401);
    await request(app).post('/api/auth/login').send({ password: 'test-office-password' }).expect(401);
    await request(app).post('/api/auth/login').send({ password: 'new-office-password' }).expect(200);
  });

  it('keeps pairing recovery disabled until explicitly enabled', async () => {
    await agent.put('/api/settings').send({ hajiriApiKey: 'office-secret-key' }).expect(200);
    await request(app).post('/api/auth/recover')
      .send({ method: 'pairing-code', secret: 'office-secret-key', newPassword: 'new-office-password' })
      .expect(401);
    await agent.put('/api/settings').send({ allowPairingCodeRecovery: true }).expect(200);
    await request(app).post('/api/auth/recover')
      .send({ method: 'pairing-code', secret: 'office-secret-key', newPassword: 'new-office-password' })
      .expect(200);
  });

  it('returns overview status and manages settings', async () => {
    const status = await agent.get('/api/status').expect(200);
    expect(status.body.success).toBe(true);
    expect(status.body.data.totalDevices).toBe(0);

    const updated = await agent
      .put('/api/settings')
      .send({ hajiriBaseUrl: 'https://hajiri.test', autoSyncIntervalMinutes: 15 })
      .expect(200);
    expect(updated.body.data.autoSyncIntervalMinutes).toBe(15);
    expect(updated.body.data.setupSkipped).toBe(false);
    const skipped = await agent.put('/api/settings').send({ setupSkipped: true }).expect(200);
    expect(skipped.body.data.setupSkipped).toBe(true);
    expect((await agent.get('/api/settings').expect(200)).body.data.setupSkipped).toBe(true);
  });

  it('creates a simulator terminal, inspects hardware info, pulls punches, and exports CSV', async () => {
    const created = await agent
      .post('/api/devices')
      .send({
        name: 'Reception K20 Pro',
        ip: `sim://api-test-${Date.now()}`,
        port: 4370,
        is_simulated: true,
      })
      .expect(201);

    const deviceId = created.body.data.id;

    const infoRes = await agent.post(`/api/devices/${deviceId}/test`).expect(200);
    expect(infoRes.body.data.protocol).toBe('simulated');
    expect(infoRes.body.data.attendanceCount).toBeGreaterThanOrEqual(3);

    const syncRes = await agent
      .post(`/api/devices/${deviceId}/sync`)
      .send({ pullOnly: true })
      .expect(200);
    expect(syncRes.body.data.status).toBe('success');
    expect(syncRes.body.data.pulled_punches).toBeGreaterThanOrEqual(3);

    const listRes = await agent.get('/api/attendance').expect(200);
    expect(listRes.body.total).toBeGreaterThanOrEqual(3);

    const csvRes = await agent.get('/api/attendance/export.csv').expect(200);
    expect(csvRes.headers['content-type']).toContain('text/csv');
    expect(csvRes.text).toContain('Employee ID,Employee Name,Timestamp');
  });

  it('parses Filament pairing codes cleanly and rejects invalid inputs', () => {
    const code = buildPairingCode({
      url: 'https://hajiri.example.com/',
      key: 'secret-key-99',
      interval: 5,
      autoSync: true,
    });
    const parsed = parsePairingCode(code);
    expect(parsed).toMatchObject({
      hajiriBaseUrl: 'https://hajiri.example.com',
      hajiriApiKey: 'secret-key-99',
      autoSyncEnabled: true,
      autoSyncIntervalMinutes: 5,
    });

    expect(parsePairingCode(`npx @avoneztech/hajiri-desk --pair "${code}"`)).toEqual(parsed);

    const plain = parsePairingCode('https://hajiri.test');
    expect(plain.hajiriBaseUrl).toBe('https://hajiri.test');
    expect(plain.allowInsecureTls).toBe(true);

    expect(() => parsePairingCode('not-a-valid-code')).toThrow(/Unrecognized pairing code/i);
  });
});
