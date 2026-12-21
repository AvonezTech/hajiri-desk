# Changelog

All notable changes to `@avoneztech/hajiri-desk` will be documented in this file.

## 1.0.0 - 2026-12-21

- Initial release of `@avoneztech/hajiri-desk`.
- Native ZKTeco TCP/UDP binary protocol client verified on ZKTeco K40 (`Ver 6.60`), with sequential half-duplex command queueing, CommKey authentication, `CMD_REFRESHDATA`, clock sync, and live event capture.
- 1-click LAN ZKTeco auto-discovery (`hajiri-desk scan` and UI **Scan LAN**).
- 1-step Filament pairing code (`hajiridesk://setup?...`) via `--pair` CLI flag and web console Settings.
- Cross-platform `hajiri-desk autostart on|off|status` (Linux systemd user service, macOS LaunchAgent, Windows Startup launcher).
- Offline-safe local SQLite staging, per-device session locking, live stream auto-reconnect, and safe incremental user/fingerprint sync.
