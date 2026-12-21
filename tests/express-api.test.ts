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

  beforeEach(async () => {
    db = await LocalDatabase.open(null);
    engine = new SyncEngine(db);
    app = createExpressApp(db, engine);
  });

  afterEach(async () => {
    await engine.shutdown();
    db.close();
  });

  it('returns overview status and manages settings', async () => {
    const status = await request(app).get('/api/status').expect(200);
    expect(status.body.success).toBe(true);
    expect(status.body.data.totalDevices).toBe(0);

    const updated = await request(app)
      .put('/api/settings')
      .send({ hajiriBaseUrl: 'https://hajiri.test', autoSyncIntervalMinutes: 15 })
      .expect(200);
    expect(updated.body.data.autoSyncIntervalMinutes).toBe(15);
  });

  it('creates a simulator terminal, inspects hardware info, pulls punches, and exports CSV', async () => {
    const created = await request(app)
      .post('/api/devices')
      .send({
        name: 'Reception K20 Pro',
        ip: `sim://api-test-${Date.now()}`,
        port: 4370,
        is_simulated: true,
      })
      .expect(201);

    const deviceId = created.body.data.id;

    const infoRes = await request(app).post(`/api/devices/${deviceId}/test`).expect(200);
    expect(infoRes.body.data.protocol).toBe('simulated');
    expect(infoRes.body.data.attendanceCount).toBeGreaterThanOrEqual(3);

    const syncRes = await request(app)
      .post(`/api/devices/${deviceId}/sync`)
      .send({ pullOnly: true })
      .expect(200);
    expect(syncRes.body.data.status).toBe('success');
    expect(syncRes.body.data.pulled_punches).toBeGreaterThanOrEqual(3);

    const listRes = await request(app).get('/api/attendance').expect(200);
    expect(listRes.body.total).toBeGreaterThanOrEqual(3);

    const csvRes = await request(app).get('/api/attendance/export.csv').expect(200);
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

    const plain = parsePairingCode('https://hajiri.test');
    expect(plain.hajiriBaseUrl).toBe('https://hajiri.test');
    expect(plain.allowInsecureTls).toBe(true);

    expect(() => parsePairingCode('not-a-valid-code')).toThrow(/Unrecognized pairing code/i);
  });
});
