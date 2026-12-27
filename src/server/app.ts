import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import express, { type Express, type Request, type Response } from 'express';
import type { LocalDatabase } from './db/database';
import { HajiriApiClient } from './hajiri/client';
import { parsePairingCode } from './hajiri/pairing';
import { SyncEngine } from './sync/engine';
import { renderApiDocs } from './docs';
import {
  discoverLanZKTecoDevices,
  getLocalLanSubnets,
  injectSimulatedPunch,
  isSimulatedDevice,
} from './zkteco';
import {
  PUNCH_LABELS,
  STATUS_LABELS,
  type AppSettings,
  type DeviceInput,
  type OverviewStats,
  type SyncEvent,
  type SyncRunLog,
} from '../shared/types';

export interface ServerContext {
  app: Express;
  db: LocalDatabase;
  syncEngine: SyncEngine;
}

export function createExpressApp(
  db: LocalDatabase,
  syncEngine: SyncEngine,
  options: { staticDir?: string } = {}
): Express {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.get('/docs', (_req, res) => res.type('html').send(renderApiDocs()));

  const sessions = new Map<string, number>();
  const loginAttempts = new Map<string, { count: number; until: number }>();
  const cookieName = 'hajiri_desk_session';

  const pruneAuthMaps = () => {
    const now = Date.now();
    for (const [token, expiresAt] of sessions.entries()) {
      if (expiresAt < now) sessions.delete(token);
    }
    for (const [addr, attempt] of loginAttempts.entries()) {
      if (attempt.until < now) loginAttempts.delete(addr);
    }
  };

  const getSession = (req: Request): string | null => {
    const cookie = req.headers.cookie?.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${cookieName}=`));
    const token = cookie?.slice(cookieName.length + 1);
    if (!token) return null;
    const expiresAt = sessions.get(token);
    if (!expiresAt || expiresAt < Date.now()) {
      sessions.delete(token);
      return null;
    }
    return token;
  };

  const issueSession = (res: Response) => {
    pruneAuthMaps();
    const token = randomBytes(32).toString('hex');
    sessions.set(token, Date.now() + 8 * 60 * 60 * 1000);
    res.setHeader('Set-Cookie', `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/api; Max-Age=28800`);
  };

  const checkRateLimit = (address: string, res: Response): boolean => {
    pruneAuthMaps();
    const attempt = loginAttempts.get(address);
    if (attempt && attempt.count >= 5 && attempt.until > Date.now()) {
      res.status(429).json({ success: false, message: 'Too many attempts. Try again in 15 minutes.' });
      return false;
    }
    return true;
  };

  const recordFailedAttempt = (address: string) => {
    const attempt = loginAttempts.get(address);
    loginAttempts.set(address, {
      count: (attempt?.until ?? 0) > Date.now() ? attempt!.count + 1 : 1,
      until: Date.now() + 15 * 60 * 1000,
    });
  };

  const parseRouteId = (raw: string | string[]): number => {
    const id = Number(raw);
    if (!Number.isInteger(id) || id <= 0) {
      throw new Error(`Invalid resource ID "${raw}".`);
    }
    return id;
  };

  const parseOptionalInt = (raw: unknown): number | undefined => {
    if (raw === undefined || raw === null || raw === '') return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.trunc(n) : undefined;
  };

  app.use('/api', (req, res, next) => {
    const origin = req.headers.origin;
    const devOrigin = origin === 'http://127.0.0.1:5174' || origin === 'http://localhost:5174';
    if (origin && origin !== `${req.protocol}://${req.get('host')}` && !devOrigin) {
      res.status(403).json({ success: false, message: 'Cross-origin requests are not allowed.' });
      return;
    }
    if (devOrigin) {
      res.setHeader('Access-Control-Allow-Origin', origin!);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
      if (req.method === 'OPTIONS') { res.sendStatus(204); return; }
    }
    next();
  });

  app.get('/api/auth/status', (req, res) => {
    res.json({
      success: true,
      data: db.getAuthStatus(Boolean(getSession(req))),
    });
  });

  app.post('/api/auth/setup', (req, res) => {
    if (db.hasLocalPassword()) {
      res.status(409).json({ success: false, message: 'Desk password is already configured.' });
      return;
    }
    const address = req.socket.remoteAddress ?? '';
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address)) {
      res.status(403).json({ success: false, message: 'Initial setup must be done on this computer.' });
      return;
    }
    try {
      db.setLocalPassword(String(req.body?.password ?? ''));
      const recoveryKey = db.generateRecoveryKey();
      issueSession(res);
      res.json({ success: true, data: { recoveryKey } });
    } catch (error) {
      res.status(422).json({ success: false, message: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post('/api/auth/login', (req, res) => {
    const address = req.socket.remoteAddress ?? 'unknown';
    if (!checkRateLimit(address, res)) return;
    if (!db.verifyLocalPassword(String(req.body?.password ?? ''))) {
      recordFailedAttempt(address);
      res.status(401).json({ success: false, message: 'Incorrect Desk password.' });
      return;
    }
    loginAttempts.delete(address);
    issueSession(res);
    res.json({ success: true });
  });

  app.post('/api/auth/recover', (req, res) => {
    if (!db.hasLocalPassword()) {
      res.status(409).json({ success: false, message: 'No Desk password is set yet. Complete initial setup first.' });
      return;
    }
    const address = req.socket.remoteAddress ?? 'unknown';
    if (!checkRateLimit(address, res)) return;

    const method = String(req.body?.method ?? '');
    const secret = String(req.body?.secret ?? '');
    const newPassword = String(req.body?.newPassword ?? '');

    if (method !== 'recovery-key' && method !== 'pairing-code') {
      res.status(422).json({ success: false, message: 'Choose a valid password recovery method.' });
      return;
    }

    const verified =
      method === 'recovery-key'
        ? db.verifyRecoveryKey(secret)
        : db.verifyPairingRecoverySecret(secret);

    if (!verified) {
      recordFailedAttempt(address);
      res.status(401).json({
        success: false,
        message:
          method === 'recovery-key'
            ? 'Invalid recovery key. Check the 16-character HDK recovery key saved from Settings.'
            : 'Pairing code or API key does not match the organization connected to this Desk.',
      });
      return;
    }

    try {
      db.setLocalPassword(newPassword);
      sessions.clear();
      loginAttempts.delete(address);
      issueSession(res);
      res.json({ success: true });
    } catch (error) {
      res.status(422).json({ success: false, message: error instanceof Error ? error.message : String(error) });
    }
  });

  app.use('/api', (req, res, next) => {
    if (!getSession(req)) {
      res.status(401).json({ success: false, message: 'Sign in to Hajiri-Desk first.' });
      return;
    }
    next();
  });

  app.post('/api/auth/logout', (req, res) => {
    const token = getSession(req);
    if (token) sessions.delete(token);
    res.setHeader('Set-Cookie', `${cookieName}=; HttpOnly; SameSite=Strict; Path=/api; Max-Age=0`);
    res.json({ success: true });
  });

  app.post('/api/auth/change-password', (req, res) => {
    if (!db.verifyLocalPassword(String(req.body?.currentPassword ?? ''))) {
      res.status(401).json({ success: false, message: 'Current password is incorrect.' });
      return;
    }
    try {
      db.setLocalPassword(String(req.body?.newPassword ?? ''));
      sessions.clear();
      issueSession(res);
      res.json({ success: true });
    } catch (error) {
      res.status(422).json({ success: false, message: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get('/api/auth/recovery', (_req, res) => {
    res.json({ success: true, data: db.getRecoverySettings() });
  });

  app.post('/api/auth/recovery-key', (req, res) => {
    if (!db.verifyLocalPassword(String(req.body?.currentPassword ?? ''))) {
      res.status(401).json({ success: false, message: 'Enter your current Desk password to generate a recovery key.' });
      return;
    }
    try {
      const recoveryKey = db.generateRecoveryKey();
      res.json({
        success: true,
        data: {
          recoveryKey,
          ...db.getRecoverySettings(),
        },
      });
    } catch (error) {
      res.status(422).json({ success: false, message: error instanceof Error ? error.message : String(error) });
    }
  });

  app.delete('/api/auth/recovery-key', (req, res) => {
    if (!db.verifyLocalPassword(String(req.body?.currentPassword ?? ''))) {
      res.status(401).json({ success: false, message: 'Enter your current Desk password to disable the recovery key.' });
      return;
    }
    db.revokeRecoveryKey();
    res.json({ success: true, data: db.getRecoverySettings() });
  });

  app.get('/api/backup', (_req, res) => {
    res.setHeader('Content-Type', 'application/vnd.sqlite3');
    res.setHeader('Content-Disposition', `attachment; filename="hajiri-desk-${new Date().toISOString().slice(0, 10)}.sqlite"`);
    res.send(db.exportBackup());
  });

  app.post('/api/backup/import', express.raw({ type: '*/*', limit: '100mb' }), async (req, res) => {
    try {
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        throw new Error('Choose a Hajiri-Desk .sqlite backup file.');
      }
      const result = await db.importBackup(req.body);
      syncEngine.configureScheduler();
      res.json({ success: true, data: result });
    } catch (error) {
      res.status(422).json({ success: false, message: error instanceof Error ? error.message : String(error) });
    }
  });

  const wrap =
    (handler: (req: Request, res: Response) => Promise<void> | void) =>
    async (req: Request, res: Response) => {
      try {
        await handler(req, res);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        res.status(400).json({ success: false, message });
      }
    };

  // ==================== Server-Sent Events (Live Updates) ====================

  app.get('/api/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const send = (event: SyncEvent) => {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    const listener = (event: SyncEvent) => send(event);
    syncEngine.on('event', listener);

    const keepAlive = setInterval(() => {
      res.write(': ping\n\n');
    }, 20000);

    req.on('close', () => {
      clearInterval(keepAlive);
      syncEngine.off('event', listener);
    });
  });

  // ==================== Status & Overview ====================

  app.get(
    '/api/status',
    wrap((_req, res) => {
      const counts = db.getCounts();
      const engineStatus = syncEngine.getStatus();
      const overview: OverviewStats = {
        ...counts,
        isSyncing: engineStatus.isSyncing,
        autoSyncEnabled: engineStatus.autoSyncEnabled,
        autoSyncIntervalMinutes: engineStatus.autoSyncIntervalMinutes,
        nextAutoSyncAt: engineStatus.nextAutoSyncAt,
      };
      res.json({
        success: true,
        data: overview,
        liveDeviceIds: engineStatus.liveDeviceIds,
        reconnectingDeviceIds: engineStatus.reconnectingDeviceIds,
        dbPath: db.getFilePath(),
      });
    })
  );

  // ==================== Settings & Hajiri Server ====================

  app.get(
    '/api/settings',
    wrap((_req, res) => {
      res.json({ success: true, data: db.getSettings() });
    })
  );

  app.put(
    '/api/settings',
    wrap((req, res) => {
      const patch = req.body as Partial<AppSettings>;
      const updated = db.updateSettings(patch);
      syncEngine.configureScheduler();
      res.json({ success: true, data: updated });
    })
  );

  app.post(
    '/api/hajiri/test',
    wrap(async (req, res) => {
      const current = db.getSettings();
      const body = (req.body || {}) as Partial<AppSettings>;
      const client = new HajiriApiClient({
        hajiriBaseUrl: body.hajiriBaseUrl ?? current.hajiriBaseUrl,
        hajiriApiKey: body.hajiriApiKey ?? current.hajiriApiKey,
        allowInsecureTls: body.allowInsecureTls ?? current.allowInsecureTls,
      });
      const health = await client.checkHealth();
      res.json({ success: true, data: health });
    })
  );

  app.post(
    '/api/hajiri/pair',
    wrap(async (req, res) => {
      const body = (req.body || {}) as {
        code?: string;
        autoScan?: boolean;
        autoSyncNow?: boolean;
      };
      if (!body.code || !body.code.trim()) {
        res.status(422).json({ success: false, message: 'Paste a pairing code from Hajiri Filament first.' });
        return;
      }

      const parsed = parsePairingCode(body.code);
      const current = db.getSettings();
      const candidateSettings = {
        hajiriBaseUrl: parsed.hajiriBaseUrl,
        hajiriApiKey: parsed.hajiriApiKey,
        allowInsecureTls: parsed.allowInsecureTls ?? current.allowInsecureTls,
      };

      const hajiri = new HajiriApiClient(candidateSettings);
      const health = await hajiri.checkHealth();
      if (!health.ok) {
        res.status(400).json({
          success: false,
          message: health.error || `Could not reach Hajiri server at ${parsed.hajiriBaseUrl}`,
          health,
        });
        return;
      }
      if (health.organization === null) {
        res.status(422).json({
          success: false,
          message: 'This pairing code is not tied to a Filament organization. Copy the code from that organization’s Devices → Connect Hajiri-Desk screen.',
        });
        return;
      }

      const updatedSettings = db.updateSettings({
        ...candidateSettings,
        autoSyncEnabled: parsed.autoSyncEnabled,
        autoSyncIntervalMinutes: parsed.autoSyncIntervalMinutes,
      });
      syncEngine.configureScheduler();

      // Pull existing configured devices from Hajiri
      let importedDevices = 0;
      const warnings: string[] = [];
      try {
        importedDevices = (await syncEngine.pullDevicesFromHajiri()).length;
      } catch (error) {
        warnings.push(`Could not import terminals from Hajiri: ${error instanceof Error ? error.message : String(error)}`);
      }

      let scannedSubnets: string[] = [];
      let discoveredCount = 0;
      const adoptedDevices = [];

      if (body.autoScan !== false) {
        try {
          const scan = await discoverLanZKTecoDevices();
          scannedSubnets = scan.scannedSubnets;
          discoveredCount = scan.devices.length;

          for (const found of scan.devices) {
            if (!found.verified || !found.info) continue;
            const label =
              found.info.deviceName && found.info.deviceName !== 'ZKTeco Terminal'
                ? `${found.info.deviceName} (${found.ip})`
                : `Terminal ${found.ip}`;

            let remoteId: number | null = null;
            try {
              const registered = await hajiri.createDevice({
                name: label,
                serial_number: found.info.serialNumber,
                ip: found.ip,
                port: found.port,
                timeout: 15,
                password: 0,
                is_active: true,
              });
              remoteId = registered.id ?? null;
            } catch {
              // Still adopt locally
            }

            const saved = db.upsertDevice({
              remote_id: remoteId,
              name: label,
              serial_number: found.info.serialNumber,
              ip: found.ip,
              port: found.port,
              timeout: 15,
              password: 0,
              is_active: true,
            });
            adoptedDevices.push(saved);
          }
        } catch (error) {
          warnings.push(`LAN scan failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      let directory = { users: 0, fingerprints: 0 };
      try {
        directory = await syncEngine.pullDirectoryFromHajiri();
      } catch (error) {
        warnings.push(`Could not import employees from Hajiri: ${error instanceof Error ? error.message : String(error)}`);
      }

      let syncResults: SyncRunLog[] = [];
      if (body.autoSyncNow !== false) {
        try {
          syncResults = await syncEngine.syncAll('manual');
        } catch (error) {
          warnings.push(`Initial sync failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      res.json({
        success: true,
        data: {
          health,
          settings: updatedSettings,
          scannedSubnets,
          discoveredCount,
          adoptedDevices,
          importedDevices,
          directory,
          syncResults,
          warnings,
        },
      });
    })
  );

  app.post(
    '/api/hajiri/pull-devices',
    wrap(async (_req, res) => {
      const devices = await syncEngine.pullDevicesFromHajiri();
      res.json({ success: true, data: devices, count: devices.length });
    })
  );

  app.post(
    '/api/hajiri/pull-directory',
    wrap(async (_req, res) => {
      const counts = await syncEngine.pullDirectoryFromHajiri();
      res.json({ success: true, data: counts });
    })
  );

  app.post(
    '/api/hajiri/restore',
    wrap(async (_req, res) => {
      const result = await syncEngine.restoreFromHajiri();
      res.json({ success: true, data: result });
    })
  );

  // ==================== LAN Network Discovery ====================

  app.get(
    '/api/network/subnets',
    wrap((_req, res) => {
      res.json({
        success: true,
        data: getLocalLanSubnets(),
      });
    })
  );

  app.post(
    '/api/devices/discover',
    wrap(async (req, res) => {
      const body = (req.body || {}) as {
        subnet?: string;
        port?: number;
        password?: number;
      };
      const scan = await discoverLanZKTecoDevices({
        subnet: body.subnet,
        port: body.port ? Number(body.port) : 4370,
        password: body.password ? Number(body.password) : 0,
      });

      const existingDevices = db.listDevices();
      const enriched = scan.devices.map((found) => {
        const serial = found.info?.serialNumber;
        const bySerial = serial
          ? existingDevices.find((d) => d.serial_number && d.serial_number === serial)
          : undefined;
        const byIp = existingDevices.find((d) => d.ip === found.ip && d.port === found.port);
        const matched = bySerial ?? byIp;
        return {
          ...found,
          matchedDeviceId: matched?.id ?? null,
          matchedBy: bySerial ? ('serial' as const) : byIp ? ('ip' as const) : null,
        };
      });

      res.json({
        success: true,
        scannedSubnets: scan.scannedSubnets,
        data: enriched,
      });
    })
  );

  // ==================== Devices ====================

  app.get(
    '/api/devices',
    wrap((_req, res) => {
      const status = syncEngine.getStatus();
      res.json({
        success: true,
        data: db.listDevices(),
        liveDeviceIds: status.liveDeviceIds,
        reconnectingDeviceIds: status.reconnectingDeviceIds,
      });
    })
  );

  app.post(
    '/api/devices',
    wrap(async (req, res) => {
      const body = req.body as DeviceInput & { registerOnServer?: boolean };
      if (!body.ip || !body.ip.trim()) {
        res.status(422).json({ success: false, message: 'Device IP address is required' });
        return;
      }

      let remoteId = body.remote_id ?? null;
      if (body.registerOnServer && !body.ip.startsWith('sim://')) {
        try {
          const hajiri = new HajiriApiClient(db.getSettings());
          const createdRemote = await hajiri.createDevice(body);
          remoteId = createdRemote.id ?? null;
        } catch {
          // Still save locally so user doesn't lose configuration
        }
      }

      const device = db.upsertDevice({ ...body, remote_id: remoteId });
      res.status(201).json({ success: true, data: device });
    })
  );

  app.patch(
    '/api/devices/:id',
    wrap(async (req, res) => {
      const id = parseRouteId(req.params.id);
      const existing = db.getDeviceById(id);
      if (!existing) {
        res.status(404).json({ success: false, message: 'Device not found' });
        return;
      }
      const updated = db.updateDevice(id, req.body as Partial<DeviceInput>);
      if (updated?.remote_id && req.body.syncToServer) {
        try {
          const hajiri = new HajiriApiClient(db.getSettings());
          await hajiri.updateDevice(updated.remote_id, req.body);
        } catch {
          // Keep local update
        }
      }
      res.json({ success: true, data: updated });
    })
  );

  app.delete(
    '/api/devices/:id',
    wrap(async (req, res) => {
      const id = parseRouteId(req.params.id);
      await syncEngine.stopLiveMonitor(id);
      const deleted = db.deleteDevice(id);
      if (!deleted) {
        res.status(404).json({ success: false, message: 'Device not found' });
        return;
      }
      res.json({ success: true });
    })
  );

  app.post(
    '/api/devices/:id/test',
    wrap(async (req, res) => {
      const id = parseRouteId(req.params.id);
      const info = await syncEngine.testDeviceConnection(id);
      res.json({ success: true, data: info });
    })
  );

  app.post(
    '/api/devices/:id/beep',
    wrap(async (req, res) => {
      const id = parseRouteId(req.params.id);
      const voiceIndex = parseOptionalInt(req.body?.voiceIndex) ?? 24;
      await syncEngine.beepDevice(id, voiceIndex);
      res.json({ success: true });
    })
  );

  app.post(
    '/api/devices/:id/sync-clock',
    wrap(async (req, res) => {
      const id = parseRouteId(req.params.id);
      const result = await syncEngine.syncDeviceClock(id);
      res.json({ success: true, data: result });
    })
  );

  app.post(
    '/api/devices/:id/sync',
    wrap(async (req, res) => {
      const id = parseRouteId(req.params.id);
      const pullOnly = Boolean(req.body?.pullOnly);
      const log = await syncEngine.syncDevice(id, pullOnly ? 'device-pull' : 'manual', { pullOnly });
      res.json({ success: true, data: log });
    })
  );

  app.post(
    '/api/devices/:id/live/start',
    wrap(async (req, res) => {
      const id = parseRouteId(req.params.id);
      await syncEngine.startLiveMonitor(id);
      res.json({ success: true, liveDeviceIds: syncEngine.getStatus().liveDeviceIds });
    })
  );

  app.post(
    '/api/devices/:id/live/stop',
    wrap(async (req, res) => {
      const id = parseRouteId(req.params.id);
      await syncEngine.stopLiveMonitor(id);
      res.json({ success: true, liveDeviceIds: syncEngine.getStatus().liveDeviceIds });
    })
  );

  app.post(
    '/api/devices/:id/simulate-punch',
    wrap((req, res) => {
      const id = parseRouteId(req.params.id);
      const device = db.getDeviceById(id);
      if (!device || !isSimulatedDevice(device)) {
        res.status(400).json({ success: false, message: 'Device is not a simulator terminal' });
        return;
      }
      const userId = String(req.body?.user_id || '1');
      const punch = parseOptionalInt(req.body?.punch) ?? 0;
      const status = parseOptionalInt(req.body?.status) ?? 1;
      const record = injectSimulatedPunch(`${device.id}:${device.ip}`, {
        user_id: userId,
        punch,
        status,
      });
      res.json({ success: true, data: record });
    })
  );

  // ==================== Sync Actions & History ====================

  app.post(
    '/api/sync/all',
    wrap(async (_req, res) => {
      const logs = await syncEngine.syncAll('manual');
      res.json({ success: true, data: logs });
    })
  );

  app.post(
    '/api/sync/push-unsynced',
    wrap(async (req, res) => {
      const deviceId = parseOptionalInt(req.body?.device_id);
      const run = db.createSyncLog({
        device_id: deviceId ?? null,
        device_name: deviceId ? db.getDeviceById(deviceId)?.name ?? null : 'All staged records',
        trigger: 'push-only',
        message: 'Pushing staged unsynced records to Hajiri',
      });

      try {
        const result = await syncEngine.pushUnsyncedToHajiri(deviceId);
        const remainingPunches = db.getUnsyncedAttendance(deviceId).length;
        const updated = db.updateSyncLog(run.id, {
          status: remainingPunches > 0 ? 'partial' : 'success',
          finished_at: new Date().toISOString(),
          pushed_punches: result.pushedPunches,
          skipped_punches: result.skippedPunches,
          pushed_fingerprints: result.pushedFingerprints,
          message: `Uploaded ${result.pushedPunches} punches (${result.skippedPunches} skipped by server); ${remainingPunches} still pending`,
          details:
            result.unknownUsers.length > 0
              ? `Rejected badge IDs retained locally (missing HRMS employee or disallowed attendance method): ${result.unknownUsers.join(', ')}`
              : null,
        });
        res.json({ success: true, data: { ...result, remainingPunches }, log: updated });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        db.updateSyncLog(run.id, {
          status: 'failed',
          finished_at: new Date().toISOString(),
          message: `Push failed: ${msg}`,
        });
        throw err;
      }
    })
  );

  app.get(
    '/api/sync/logs',
    wrap((req, res) => {
      const rawLimit = parseOptionalInt(req.query.limit) ?? 60;
      const limit = Math.min(Math.max(rawLimit, 1), 300);
      res.json({ success: true, data: db.listSyncLogs(limit) });
    })
  );

  // ==================== Attendance Records & Export ====================

  app.get(
    '/api/attendance',
    wrap((req, res) => {
      const result = db.queryAttendance({
        search: req.query.search ? String(req.query.search) : undefined,
        user_id: req.query.user_id ? String(req.query.user_id) : undefined,
        device_id: parseOptionalInt(req.query.device_id),
        punch: parseOptionalInt(req.query.punch),
        synced: (req.query.synced as 'all' | 'synced' | 'unsynced') || 'all',
        from: req.query.from ? String(req.query.from) : undefined,
        to: req.query.to ? String(req.query.to) : undefined,
        page: parseOptionalInt(req.query.page) ?? 1,
        perPage: parseOptionalInt(req.query.perPage) ?? 50,
      });
      res.json({ success: true, ...result });
    })
  );

  app.get(
    '/api/attendance/export.csv',
    wrap((req, res) => {
      const result = db.queryAttendance({
        search: req.query.search ? String(req.query.search) : undefined,
        user_id: req.query.user_id ? String(req.query.user_id) : undefined,
        device_id: parseOptionalInt(req.query.device_id),
        punch: parseOptionalInt(req.query.punch),
        synced: (req.query.synced as 'all' | 'synced' | 'unsynced') || 'all',
        from: req.query.from ? String(req.query.from) : undefined,
        to: req.query.to ? String(req.query.to) : undefined,
        page: 1,
        perPage: 0,
      });

      const escape = (v: unknown) => {
        const s = String(v ?? '');
        return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };

      const header = [
        'ID',
        'Employee ID',
        'Employee Name',
        'Timestamp',
        'Punch Type',
        'Verification',
        'Terminal',
        'Serial Number',
        'Synced to Hajiri',
        'Synced At',
      ];
      const rows = result.items.map((r) => [
        r.id,
        r.user_id,
        r.user_name ?? '',
        r.timestamp,
        PUNCH_LABELS[r.punch] ?? r.punch,
        STATUS_LABELS[r.status] ?? r.status,
        r.device_name ?? '',
        r.device_serial ?? '',
        r.synced ? 'Yes' : 'Pending',
        r.synced_at ?? '',
      ]);

      const csv = [header, ...rows].map((row) => row.map(escape).join(',')).join('\n');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="hajiri-attendance-${Date.now()}.csv"`);
      res.send(csv);
    })
  );

  // ==================== Users & Fingerprints ====================

  app.get(
    '/api/users',
    wrap((req, res) => {
      const search = req.query.search ? String(req.query.search) : undefined;
      const users = db.listUsers(search);
      const fingerprints = db.listFingerprints();
      const fpCountByUser = new Map<string, number>();
      for (const fp of fingerprints) {
        fpCountByUser.set(fp.user_id, (fpCountByUser.get(fp.user_id) ?? 0) + 1);
      }
      res.json({
        success: true,
        data: users.map((u) => ({
          ...u,
          fingerprint_count: fpCountByUser.get(u.user_id) ?? 0,
        })),
      });
    })
  );

  app.get(
    '/api/fingerprints',
    wrap((req, res) => {
      const userId = req.query.user_id ? String(req.query.user_id) : undefined;
      res.json({ success: true, data: db.listFingerprints(userId) });
    })
  );

  // ==================== Static Renderer (Production / Headless) ====================

  if (options.staticDir && fs.existsSync(options.staticDir)) {
    app.use(express.static(options.staticDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(options.staticDir!, 'index.html'));
    });
  }

  return app;
}
