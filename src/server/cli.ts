#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { disableAutostart, enableAutostart, getAutostartStatus } from './autostart';
import { LocalDatabase } from './db/database';
import { HajiriApiClient } from './hajiri/client';
import { parsePairingCode } from './hajiri/pairing';
import { SyncEngine } from './sync/engine';
import { discoverLanZKTecoDevices, getLocalLanSubnets } from './zkteco';
import { getDefaultDbPath, startHajiriDeskServer } from './index';

function readPackageVersion(): string {
  const candidates = [
    path.join(__dirname, '..', 'package.json'),
    path.join(__dirname, '..', '..', 'package.json'),
  ];
  for (const file of candidates) {
    try {
      const pkg = JSON.parse(fs.readFileSync(file, 'utf8')) as { version?: string };
      if (pkg.version) return pkg.version;
    } catch {
      // try next
    }
  }
  return '1.0.0';
}

function openBrowser(url: string): void {
  try {
    if (process.platform === 'darwin') {
      spawn('open', [url], { stdio: 'ignore', detached: true }).unref();
    } else if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { stdio: 'ignore', detached: true }).unref();
    } else {
      spawn('xdg-open', [url], { stdio: 'ignore', detached: true }).unref();
    }
  } catch {
    // Non-fatal in headless environments
  }
}

function printHelp(): void {
  const version = readPackageVersion();
  console.log(`
Hajiri-Desk v${version} — ZKTeco Biometric Attendance Sync Bridge for Hajiri HRMS

Usage:
  hajiri-desk [command] [options]
  npx @avoneztech/hajiri-desk [command] [options]

Commands:
  (default)             Start Hajiri-Desk and open the web console in your browser
  scan                  Scan the local LAN for ZKTeco terminals (port 4370) and exit
  sync                  Run one incremental sync across all active terminals and exit
  reset-password        Set or reset the local Desk password on this computer (keeps all data)
  autostart <on|off|status>
                        Enable/disable starting Hajiri-Desk automatically on login

Options:
      --pair <code>     1-step setup using the pairing code from Hajiri Filament (Dev → Devices)
      --password <pwd>  New password for 'reset-password' (12–256 chars; prompts if omitted)
  -p, --port <port>     Port to listen on (default: 4377 or HAJIRI_DESK_PORT)
  -H, --host <host>     Host interface to bind (default: 127.0.0.1; use 0.0.0.0 for LAN access)
      --db <path>       Path to SQLite database file (default: OS user data directory)
      --url <url>       Set Hajiri Laravel server URL (or HAJIRI_URL)
      --api-key <key>   Set Hajiri API key (or HAJIRI_API_KEY)
      --subnet <cidr>   Subnet for 'scan' command (e.g. 192.168.1 or 192.168.1.0/24)
      --no-open         Do not automatically open the browser on startup
      --headless        Alias for --no-open (for servers / Raspberry Pi / PM2 / systemd)
  -v, --version         Show version number
  -h, --help            Show this help message

Examples:
  npx @avoneztech/hajiri-desk
  npx @avoneztech/hajiri-desk --pair "hajiridesk://setup?url=https%3A%2F%2Fhajiri.test&interval=5"
  npx @avoneztech/hajiri-desk scan
  hajiri-desk autostart on
`);
}

interface ParsedArgs {
  command: 'serve' | 'scan' | 'sync' | 'autostart' | 'reset-password';
  autostartAction?: 'on' | 'off' | 'status';
  pairCode?: string;
  password?: string;
  port?: number;
  host?: string;
  dbPath?: string;
  url?: string;
  apiKey?: string;
  subnet?: string;
  open: boolean;
  help: boolean;
  version: boolean;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    command: 'serve',
    open: true,
    help: false,
    version: false,
  };

  // Normalize --flag=value into ['--flag', 'value']
  const tokens: string[] = [];
  for (const raw of argv) {
    const eqIdx = raw.startsWith('--') ? raw.indexOf('=') : -1;
    if (eqIdx > 2) {
      tokens.push(raw.slice(0, eqIdx), raw.slice(eqIdx + 1));
    } else {
      tokens.push(raw);
    }
  }

  for (let i = 0; i < tokens.length; i++) {
    const arg = tokens[i];
    const hasNext = i + 1 < tokens.length;
    if (arg === 'scan' || arg === 'sync' || arg === 'serve' || arg === 'reset-password') {
      parsed.command = arg;
    } else if (arg === 'autostart') {
      parsed.command = 'autostart';
      const next = tokens[i + 1];
      if (next === 'on' || next === 'off' || next === 'status') {
        parsed.autostartAction = next;
        i++;
      } else {
        parsed.autostartAction = 'status';
      }
    } else if (arg === '-h' || arg === '--help') {
      parsed.help = true;
    } else if (arg === '-v' || arg === '--version') {
      parsed.version = true;
    } else if (arg === '--no-open' || arg === '--headless') {
      parsed.open = false;
    } else if (arg === '--pair' && hasNext) {
      parsed.pairCode = tokens[++i];
    } else if (arg === '--password' && hasNext) {
      parsed.password = tokens[++i];
    } else if ((arg === '-p' || arg === '--port') && hasNext) {
      const port = Number(tokens[++i]);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error(`Invalid port: ${tokens[i]}`);
      }
      parsed.port = port;
    } else if ((arg === '-H' || arg === '--host') && hasNext) {
      parsed.host = tokens[++i];
    } else if (arg === '--db' && hasNext) {
      parsed.dbPath = tokens[++i];
    } else if (arg === '--url' && hasNext) {
      parsed.url = tokens[++i];
    } else if (arg === '--api-key' && hasNext) {
      parsed.apiKey = tokens[++i];
    } else if (arg === '--subnet' && hasNext) {
      parsed.subnet = tokens[++i];
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(1);
    }
  }

  return parsed;
}

async function applyPairingFromCli(db: LocalDatabase, code: string): Promise<void> {
  const parsed = parsePairingCode(code);
  const current = db.getSettings();
  const settingsPatch = {
    hajiriBaseUrl: parsed.hajiriBaseUrl,
    hajiriApiKey: parsed.hajiriApiKey,
    autoSyncEnabled: parsed.autoSyncEnabled,
    autoSyncIntervalMinutes: parsed.autoSyncIntervalMinutes,
    allowInsecureTls: parsed.allowInsecureTls ?? current.allowInsecureTls,
  };

  console.log(`  Pairing with Hajiri at ${parsed.hajiriBaseUrl}...`);
  const hajiri = new HajiriApiClient(settingsPatch);
  const health = await hajiri.checkHealth();
  if (!health.ok) {
    throw new Error(`Could not connect to Hajiri server (${health.error || 'unreachable'})`);
  }
  if (health.organization === null) {
    throw new Error('Pairing code is not tied to a Filament organization. Copy the code from that organization’s Devices → Connect Hajiri-Desk screen.');
  }

  db.updateSettings(settingsPatch);
  console.log(`  ✓ Connected to ${health.organization?.name || health.service || 'Hajiri'} (${health.latencyMs}ms)`);

  const engine = new SyncEngine(db);
  try {
    try {
      const imported = await engine.pullDevicesFromHajiri();
      if (imported.length > 0) {
        console.log(`  ✓ Imported ${imported.length} configured terminal(s) from Hajiri`);
      }
    } catch (err) {
      console.warn(`  ! Could not import terminals from Hajiri: ${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      const dir = await engine.pullDirectoryFromHajiri();
      console.log(`  ✓ Pulled ${dir.users} employee(s) and ${dir.fingerprints} fingerprint template(s)`);
    } catch (err) {
      console.warn(`  ! Could not import employees from Hajiri: ${err instanceof Error ? err.message : String(err)}`);
    }
  } finally {
    await engine.shutdown();
  }

  console.log('  Scanning office LAN for ZKTeco terminals on port 4370...');
  const scan = await discoverLanZKTecoDevices();
  let adopted = 0;
  for (const found of scan.devices) {
    if (!found.verified || !found.info) continue;
    const label =
      found.info.deviceName && found.info.deviceName !== 'ZKTeco Terminal'
        ? `${found.info.deviceName} (${found.ip})`
        : `Terminal ${found.ip}`;

    let remoteId: number | null = null;
    try {
      const reg = await hajiri.createDevice({
        name: label,
        serial_number: found.info.serialNumber,
        ip: found.ip,
        port: found.port,
        timeout: 15,
        password: 0,
        is_active: true,
      });
      remoteId = reg.id ?? null;
    } catch {
      // Save locally even if server registration fails
    }

    db.upsertDevice({
      remote_id: remoteId,
      name: label,
      serial_number: found.info.serialNumber,
      ip: found.ip,
      port: found.port,
      timeout: 15,
      password: 0,
      is_active: true,
    });
    adopted++;
    console.log(`  ✓ Registered ${label} (Serial: ${found.info.serialNumber})`);
  }

  if (adopted === 0) {
    console.log('  ℹ No ZKTeco devices answered on LAN yet. You can run Scan LAN from the dashboard anytime.');
  }
}

async function runScan(args: ParsedArgs): Promise<void> {
  const subnets = args.subnet ? [args.subnet] : getLocalLanSubnets().map((s) => s.cidr);
  console.log(`Scanning LAN ${subnets.length ? subnets.join(', ') : '(auto)'} on port ${args.port ?? 4370}...`);
  const result = await discoverLanZKTecoDevices({
    subnet: args.subnet,
    port: args.port ?? 4370,
  });

  if (result.devices.length === 0) {
    console.log('No ZKTeco terminals responded on port 4370.');
    return;
  }

  console.log(`\nFound ${result.devices.length} ZKTeco terminal(s):\n`);
  for (const dev of result.devices) {
    if (dev.verified && dev.info) {
      console.log(`  - ${dev.info.deviceName} @ ${dev.ip}:${dev.port}`);
      console.log(`    Serial: ${dev.info.serialNumber} | FW: ${dev.info.firmwareVersion} | MAC: ${dev.info.macAddress || 'n/a'}`);
      console.log(
        `    Users: ${dev.info.userCount} | Fingerprints: ${dev.info.fpCount} | Logs: ${dev.info.attendanceCount} | Clock: ${dev.info.deviceTime} (drift ${dev.info.clockDriftSeconds}s)`
      );
    } else {
      console.log(`  - ${dev.ip}:${dev.port} (${dev.error || 'unverified'})`);
    }
  }
}

async function runOneShotSync(args: ParsedArgs): Promise<void> {
  const dbPath = args.dbPath ?? getDefaultDbPath();
  const db = await LocalDatabase.open(dbPath);
  if (args.pairCode) {
    await applyPairingFromCli(db, args.pairCode);
  } else if (args.url || args.apiKey !== undefined) {
    db.updateSettings({
      ...(args.url ? { hajiriBaseUrl: args.url } : {}),
      ...(args.apiKey !== undefined ? { hajiriApiKey: args.apiKey } : {}),
    });
  }

  const engine = new SyncEngine(db);
  try {
    console.log(`Running incremental sync using database: ${dbPath}`);
    const logs = await engine.syncAll('manual');
    if (logs.length === 0) {
      console.log('No active terminals configured. Run `hajiri-desk` to open the UI and add a terminal.');
      return;
    }
    let failed = 0;
    for (const log of logs) {
      console.log(`[${log.status.toUpperCase()}] ${log.device_name || 'Terminal'}: ${log.message}`);
      if (log.status === 'failed') failed++;
    }
    if (failed > 0) {
      process.exitCode = 1;
    }
  } finally {
    await engine.shutdown();
    db.close();
  }
}

async function runResetPassword(args: ParsedArgs): Promise<void> {
  let nextPassword = args.password;
  if (!nextPassword) {
    if (!process.stdin.isTTY) {
      throw new Error('Pass --password "<at least 12 characters>" when running reset-password non-interactively.');
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const first = await rl.question('New Hajiri-Desk password (at least 12 characters): ');
      const second = await rl.question('Confirm new password: ');
      if (first !== second) {
        throw new Error('Passwords did not match.');
      }
      nextPassword = first;
    } finally {
      rl.close();
    }
  }

  const dbPath = args.dbPath ?? getDefaultDbPath();
  const db = await LocalDatabase.open(dbPath);
  try {
    const hadPassword = db.hasLocalPassword();
    db.setLocalPassword(nextPassword);
    console.log(`✓ ${hadPassword ? 'Reset' : 'Configured'} Hajiri-Desk password (${dbPath}).`);
    console.log('  All local queued attendance punches, terminals, and settings were preserved.');
    if (!db.hasRecoveryKey()) {
      const recoveryKey = db.generateRecoveryKey();
      console.log(`  Emergency recovery key (save this in a safe place): ${recoveryKey}`);
    }
    console.log('  If Hajiri-Desk is currently running, restart it so active browser sessions refresh.');
  } finally {
    db.close();
  }
}

function runAutostart(args: ParsedArgs): void {
  const action = args.autostartAction ?? 'status';
  if (action === 'on') {
    const res = enableAutostart({ port: args.port, host: args.host, dbPath: args.dbPath });
    console.log(`✓ Autostart enabled (${res.mechanism})`);
    console.log(`  File: ${res.filePath}`);
  } else if (action === 'off') {
    const res = disableAutostart();
    console.log(`✓ Autostart disabled (${res.mechanism})`);
  } else {
    const res = getAutostartStatus();
    console.log(`Autostart: ${res.enabled ? 'ENABLED' : 'DISABLED'} (${res.mechanism})`);
    if (res.filePath) console.log(`File: ${res.filePath}`);
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (args.version) {
    console.log(readPackageVersion());
    return;
  }

  if (args.help) {
    printHelp();
    return;
  }

  if (args.command === 'autostart') {
    runAutostart(args);
    return;
  }

  if (args.command === 'scan') {
    await runScan(args);
    return;
  }

  if (args.command === 'sync') {
    await runOneShotSync(args);
    return;
  }

  if (args.command === 'reset-password') {
    await runResetPassword(args);
    return;
  }

  // If --pair was passed, apply pairing + LAN discovery before launching server
  if (args.pairCode) {
    const dbPath = args.dbPath ?? getDefaultDbPath();
    const db = await LocalDatabase.open(dbPath);
    try {
      await applyPairingFromCli(db, args.pairCode);
    } finally {
      db.close();
    }
  }

  const started = await startHajiriDeskServer({
    port: args.port,
    host: args.host,
    dbPath: args.dbPath,
    hajiriBaseUrl: args.url,
    hajiriApiKey: args.apiKey,
  });

  if (args.pairCode) {
    try {
      const results = await started.syncEngine.syncAll('manual');
      const failed = results.filter((run) => run.status !== 'success');
      console.log(`  Initial sync: ${results.length - failed.length}/${results.length} terminal(s) succeeded.`);
      if (results.length === 0) {
        console.log('  No terminal is configured yet. Check its LAN connection or add it in the web console.');
      }
      for (const run of failed) console.error(`  ${run.device_name || 'Terminal'}: ${run.message}`);
    } catch (error) {
      console.error(`  Initial sync failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const subnets = getLocalLanSubnets();
  const version = readPackageVersion();
  const settings = started.db.getSettings();
  console.log('');
  console.log(`  Hajiri-Desk v${version} is running!`);
  console.log(`  ─────────────────────────────────────────────`);
  console.log(`  Web Console : ${started.url}`);
  console.log(`  SQLite DB   : ${started.db.getFilePath()}`);
  console.log(`  Hajiri API  : ${settings.hajiriBaseUrl}`);
  console.log(
    `  Auto-Sync   : ${settings.autoSyncEnabled ? `Every ${settings.autoSyncIntervalMinutes}m` : 'Manual'}`
  );
  if (subnets.length > 0) {
    console.log(`  Local LAN   : ${subnets.map((s) => `${s.cidr} (${s.interfaceName})`).join(', ')}`);
  }
  console.log(`  ─────────────────────────────────────────────`);
  console.log('  Press Ctrl+C to stop.');
  console.log('');

  if (args.open) {
    openBrowser(started.url);
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\nReceived ${signal}. Saving database and closing ZKTeco connections...`);
    await started.close().catch(() => {});
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[Hajiri-Desk] Error:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
