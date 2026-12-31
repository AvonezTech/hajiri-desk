<div align="center">
    <h1>Hajiri-Desk</h1>
</div>

<p align="center">
    <a href="https://www.npmjs.com/package/@avoneztech/hajiri-desk"><img src="https://img.shields.io/npm/v/@avoneztech/hajiri-desk.svg?style=flat-square" alt="npm"></a>
    <a href="https://nodejs.org"><img src="https://img.shields.io/node/v/@avoneztech/hajiri-desk.svg?style=flat-square" alt="Node.js"></a>
    <a href="https://github.com/AvonezTech/hajiri-desk/actions"><img src="https://img.shields.io/github/actions/workflow/status/AvonezTech/hajiri-desk/ci.yml?branch=main&label=Tests&style=flat-square" alt="CI"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg?style=flat-square" alt="License"></a>
</p>

A zero-compilation ZKTeco biometric attendance &amp; LAN sync bridge for **Hajiri HRMS (Laravel + Filament)**:
pair with a single command from Filament, auto-discover ZKTeco terminals on your router LAN,
capture live finger punches, and keep attendance synced reliably even when the internet drops.

## How it fits together

ZKTeco terminals (K40, K20 Pro, etc.) speak a binary protocol **only on your local office LAN (port 4370)**.
A hosted Hajiri Laravel + Filament server cannot reach inside your office router, so **Hajiri-Desk** runs on
any laptop, office PC, or Raspberry Pi on the same router:

```
┌─────────────────────┐   TCP/UDP :4370   ┌──────────────────────┐   HTTPS /api/*   ┌───────────────────────────┐
│  ZKTeco Terminal    │◀─────────────────▶│     Hajiri-Desk      │─────────────────▶│  Hajiri Laravel+Filament  │
│  192.168.1.201:4370 │    (LAN only)     │  local SQLite queue  │   (auto-retry)   │  https://hajiri.example   │
└─────────────────────┘                   └──────────────────────┘                  └───────────────────────────┘
```

- **Zero data loss offline.** Every punch is staged locally in SQLite first and uploaded with automatic retries once connectivity returns.
- **No manual IP hunting.** Built-in LAN discovery scans your router subnet on port `4370`, verifies each ZKTeco device, and tracks DHCP IP changes by serial number.
- **Safe incremental sync.** Never wipes terminal users or fingerprints (`CMD_CLEAR_DATA`). Automatically fixes drifted terminal clocks and pushes new Hajiri employees down to the hardware.

## Installation & Quick Start

On first launch, create a separate Hajiri-Desk password (at least 12 characters). This password protects the local console and its API; it is not your Hajiri HRMS login. Keep it safe. Pairing still uses the organization-specific code from Hajiri HRMS.

The desktop app walks you through setup: create the Desk password, save the one-time recovery key, then paste the pairing code from **Hajiri HRMS → Dev → Devices → Connect Hajiri-Desk**. You can paste the full `npx ... --pair` command too. Desk checks the organization, imports employees, scans the office LAN, and shows the results before opening the dashboard. If the HRMS server is not ready, choose **Set up later**; the same pairing action remains in Settings.

### Backup and recovery

If you forget the Desk password, choose **Forgot password?** on sign in and use the offline recovery key saved during first setup or later rotated in **Settings → Forgot password settings**. A paired organization code or API key can also reset the password if you explicitly enable that option in Settings. You can add a password hint there. On the computer holding the database, `hajiri-desk reset-password` resets the local password without deleting attendance or configuration. Save the new recovery key after first setup; it is shown only once.

In **Settings → Recover data after a reset**, download a local `.sqlite` backup regularly and keep it somewhere safe. It contains the company connection key, biometric templates, and attendance data. After reinstalling Desk, create a new local password and import the backup. Import merges records and keeps any punches already queued on the laptop. If the backup is unavailable, pair Desk again and use **Recover from Hajiri cloud** to download the employees, devices, fingerprints, and attendance already present in HRMS. Then sync terminals to repopulate their directory.

The cloud can only return records it received before a reset. Locally queued punches are recoverable only from the laptop database, a local backup, or a terminal that still holds them. If the HRMS server itself loses its employee accounts, restore the HRMS database backup first; the Desk API cannot recreate those accounts.

Requires **Node.js 20+**. No native C++ toolchain or Python installation needed.

### Option 1 — One-line pairing from Hajiri Filament (recommended)

In Hajiri Filament, open **Dev → Devices → Connect Hajiri-Desk** and copy the pairing command:

```bash
npx @avoneztech/hajiri-desk --pair "hajiridesk://setup?url=https%3A%2F%2Fhajiri.example.com&key=YOUR_KEY&interval=5&autoSync=1"
```

That single command:
1. Connects to your Hajiri server and verifies `/api/health`.
2. Imports the existing terminal list and employee directory, then scans the office LAN on port `4370`.
3. Registers discovered terminals by serial number and runs an initial sync immediately.
4. Reports any terminal that could not sync, starts background auto-sync, and opens the web console at `http://127.0.0.1:4377`.

In the desktop app, paste the same setup code into **Settings → Quick setup with Filament pairing code**. The setup result shows how many terminals synced and any connection errors. Pairing the same terminal again updates its local record instead of creating another one.

Copy the code while viewing the **correct organization** in Filament. Its company API key scopes devices, employees, fingerprints, and punches to that organization. A URL alone is not a safe pairing code for a multi-organization Hajiri server, and Desk will reject an unscoped setup response.

An initial sync copies the Filament employee directory to the terminal. If you previously cleared the terminal and want it to stay empty, leave it unpaired and do not run sync.

### Option 2 — Run directly without a pairing code

```bash
npx @avoneztech/hajiri-desk
```

Or install globally so staff can simply type `hajiri-desk`:

```bash
npm install -g @avoneztech/hajiri-desk
hajiri-desk
```

Your devices, settings, and offline attendance queue are stored persistently in your OS user-data folder
(`~/.local/share/hajiri-desk/` on Linux, `~/Library/Application Support/hajiri-desk/` on macOS,
`%APPDATA%\hajiri-desk\` on Windows) — never lost across `npx` runs.

## Start automatically on boot

Keep Hajiri-Desk syncing quietly in the background every time the office PC turns on:

```bash
npm install -g @avoneztech/hajiri-desk
hajiri-desk autostart on      # Installs systemd user service / LaunchAgent / Windows Startup launcher
hajiri-desk autostart status  # Check autostart state
hajiri-desk autostart off     # Remove autostart entry
```

## CLI Commands

| Command | What it does |
| --- | --- |
| `hajiri-desk` | Start the local server & open the web console in your browser. |
| `hajiri-desk --pair "<code>"` | Apply a Filament pairing code, auto-discover LAN terminals, and launch. |
| `hajiri-desk scan` | Scan your router LAN on port `4370` and print every ZKTeco terminal found. |
| `hajiri-desk sync` | Run one full incremental sync across active terminals and exit (great for cron). |
| `hajiri-desk --headless` | Start without opening a browser (for Raspberry Pi, Mini PC, PM2, systemd). |
| `hajiri-desk autostart on\|off\|status` | Manage automatic background startup on Linux, macOS, or Windows. |

## Configuration

Every option can be set via the web UI, CLI flags, or environment variables:

| Environment Variable | CLI Flag | Default | What it does |
| --- | --- | --- | --- |
| `HAJIRI_URL` | `--url` | `https://hajiri.test` | Hajiri Laravel server base URL. |
| `HAJIRI_API_KEY` | `--api-key` | — | Matches `HAJIRI_API_KEY` in Laravel `.env`. |
| `HAJIRI_DESK_PORT` | `-p, --port` | `4377` | Local HTTP port for the web console. |
| `HAJIRI_DESK_HOST` | `-H, --host` | `127.0.0.1` | Bind address (`0.0.0.0` for LAN browser access). |
| `HAJIRI_DESK_DB_PATH` | `--db` | OS user data dir | Path to local SQLite staging database. |

## Running 24/7 on a Raspberry Pi or Linux Server

```bash
npm install -g @avoneztech/hajiri-desk pm2
pm2 start hajiri-desk -- --headless --port 4377
pm2 save && pm2 startup
```

## Programmatic Node.js API

`@avoneztech/hajiri-desk` also exports the native ZKTeco driver, LAN scanner, and sync engine for custom scripts:

```ts
import { ZKTecoClient, discoverLanZKTecoDevices } from '@avoneztech/hajiri-desk';

const { devices } = await discoverLanZKTecoDevices();

const zk = new ZKTecoClient({ ip: '192.168.1.201', port: 4370 });
await zk.connect();
const info = await zk.getInfo();
const punches = await zk.getAttendances();
await zk.disconnect();
```

## Native Desktop Installers (Electron)

If you prefer a double-click `.exe`, `.dmg`, `.AppImage`, or `.deb` installer with a system tray icon:

```bash
git clone https://github.com/AvonezTech/hajiri-desk.git
cd hajiri-desk
npm install
npm run package
```

The installer uses the Avonez icon on Linux, Windows, and macOS. `npm run package` creates an AppImage and `.deb` on Linux, an NSIS installer on Windows, or a DMG on macOS in `release/`. Use `npm run pack` to check an unpacked desktop build without creating an installer. On first launch, Desk guides you through creating a local password, saving a recovery key, and connecting to Hajiri with a pairing code.

## Development & Testing

```bash
npm run dev:web     # Express API + Vite hot reload in browser
npm run dev         # Full Electron + Express + Vite
npm run typecheck
npm test
npm run build:pkg
```

## Changelog

Please see [CHANGELOG.md](CHANGELOG.md) for recent changes.

## Credits

- [AvonezTech](https://github.com/AvonezTech)

## License

Hajiri-Desk is open-sourced software licensed under the [MIT license](LICENSE).
