import fs from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { LocalDatabase } from './db/database';
import { SyncEngine } from './sync/engine';
import { createExpressApp } from './app';

export { LocalDatabase } from './db/database';
export { SyncEngine } from './sync/engine';
export { HajiriApiClient } from './hajiri/client';
export { parsePairingCode, buildPairingCode } from './hajiri/pairing';
export { enableAutostart, disableAutostart, getAutostartStatus } from './autostart';
export { createExpressApp } from './app';
export * from './zkteco';

export interface StartedServer {
  port: number;
  host: string;
  url: string;
  server: http.Server;
  db: LocalDatabase;
  syncEngine: SyncEngine;
  close: () => Promise<void>;
}

/**
 * Resolves a persistent OS-standard user data directory so running via `npx @avoneztech/hajiri-desk`
 * or global `hajiri-desk` always retains devices, settings, and offline attendance records.
 */
export function getDefaultDataDir(): string {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'hajiri-desk');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'hajiri-desk');
  }
  const xdg = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(xdg, 'hajiri-desk');
}

export function getDefaultDbPath(): string {
  if (process.env.HAJIRI_DESK_DB_PATH) {
    return process.env.HAJIRI_DESK_DB_PATH;
  }
  // Keep local ./data/hajiri-desk.sqlite when running inside the source repo in dev
  const localDevDb = path.join(process.cwd(), 'data', 'hajiri-desk.sqlite');
  if (fs.existsSync(localDevDb)) {
    return localDevDb;
  }
  return path.join(getDefaultDataDir(), 'hajiri-desk.sqlite');
}

export function resolveStaticRendererDir(): string | undefined {
  const candidates = [
    path.join(__dirname, '..', 'dist-renderer'),
    path.join(__dirname, '..', '..', 'dist-renderer'),
    path.join(process.cwd(), 'dist-renderer'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'index.html'))) {
      return dir;
    }
  }
  return undefined;
}

export async function startHajiriDeskServer(options: {
  port?: number;
  host?: string;
  dbPath?: string;
  staticDir?: string;
  hajiriBaseUrl?: string;
  hajiriApiKey?: string;
} = {}): Promise<StartedServer> {
  const host = options.host ?? process.env.HAJIRI_DESK_HOST ?? '127.0.0.1';
  const port = options.port ?? Number(process.env.HAJIRI_DESK_PORT || 4377);
  const dbPath = options.dbPath ?? getDefaultDbPath();
  const staticDir = options.staticDir ?? resolveStaticRendererDir();

  const db = await LocalDatabase.open(dbPath);
  const envUrl = options.hajiriBaseUrl ?? process.env.HAJIRI_URL;
  const envKey = options.hajiriApiKey ?? process.env.HAJIRI_API_KEY;
  if (envUrl || envKey !== undefined) {
    db.updateSettings({
      ...(envUrl ? { hajiriBaseUrl: envUrl } : {}),
      ...(envKey !== undefined ? { hajiriApiKey: envKey } : {}),
    });
  }

  const syncEngine = new SyncEngine(db);
  syncEngine.configureScheduler();

  const app = createExpressApp(db, syncEngine, { staticDir });

  const server = await new Promise<http.Server>((resolve, reject) => {
    const srv = app.listen(port, host, () => resolve(srv));
    srv.on('error', reject);
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;
  const url = `http://${displayHost}:${actualPort}`;

  const close = async () => {
    await syncEngine.shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  };

  return { port: actualPort, host, url, server, db, syncEngine, close };
}
