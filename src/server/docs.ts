type Endpoint = [method: string, path: string, description: string, details?: string];

const groups: [string, Endpoint[]][] = [
  ['Authentication', [
    ['GET', '/api/auth/status', 'Check whether setup is required and the current session is signed in.'],
    ['POST', '/api/auth/setup', 'Set the first Desk password and receive a one-time recovery key.', 'JSON: { "password": "at least 12 characters" }. Only available from this computer before a password exists.'],
    ['POST', '/api/auth/login', 'Sign in and receive an eight-hour HttpOnly session cookie.', 'JSON: { "password": "..." }. Five failed attempts from one address trigger a 15-minute limit.'],
    ['POST', '/api/auth/recover', 'Reset the password with a recovery key or an enabled pairing secret.', 'JSON: { "method": "recovery-key", "secret": "...", "newPassword": "..." }. Method may also be "pairing-code" when enabled in Settings.'],
    ['POST', '/api/auth/logout', 'End the current session.'],
    ['POST', '/api/auth/change-password', 'Change the Desk password and replace existing sessions.', 'JSON: { "currentPassword": "...", "newPassword": "..." }.'],
    ['GET', '/api/auth/recovery', 'Read the configured recovery methods; the key itself is never returned.'],
    ['POST', '/api/auth/recovery-key', 'Rotate the recovery key and return its new value once.', 'JSON: { "currentPassword": "..." }.'],
    ['DELETE', '/api/auth/recovery-key', 'Revoke the recovery key.', 'JSON: { "currentPassword": "..." }.'],
  ]],
  ['Status and settings', [
    ['GET', '/api/status', 'Get device and attendance counts, sync state, and local database path.'],
    ['GET', '/api/settings', 'Read local settings. The response includes the Hajiri API key; keep it private.'],
    ['PUT', '/api/settings', 'Update settings and reconfigure the sync scheduler.', 'JSON: any subset of AppSettings, such as { "autoSyncEnabled": true, "autoSyncIntervalMinutes": 10 }.'],
    ['GET', '/api/events', 'Stream live sync events as Server-Sent Events.', 'Content-Type: text/event-stream. Each message is a JSON object in a data: line; keepalive comments arrive every 20 seconds.'],
  ]],
  ['Hajiri connection', [
    ['POST', '/api/hajiri/test', 'Test the Hajiri server connection.', 'Optional JSON: { "hajiriBaseUrl": "https://...", "hajiriApiKey": "...", "allowInsecureTls": false }.'],
    ['POST', '/api/hajiri/pair', 'Pair with an organization and optionally discover devices and sync now.', 'JSON: { "code": "hajiridesk://setup?...", "autoScan": true, "autoSyncNow": true }.'],
    ['POST', '/api/hajiri/pull-devices', 'Import configured terminals from Hajiri.'],
    ['POST', '/api/hajiri/pull-directory', 'Import employees and fingerprints from Hajiri.'],
    ['POST', '/api/hajiri/restore', 'Restore cloud-held devices, employees, fingerprints, and attendance.'],
  ]],
  ['Network and terminals', [
    ['GET', '/api/network/subnets', 'List local LAN subnets available for device discovery.'],
    ['POST', '/api/devices/discover', 'Scan a subnet for ZKTeco terminals.', 'Optional JSON: { "subnet": "192.168.1.0/24", "port": 4370, "password": 0 }.'],
    ['GET', '/api/devices', 'List saved terminals and live monitoring IDs.'],
    ['POST', '/api/devices', 'Save a terminal locally; optionally register it with Hajiri.', 'JSON: { "ip": "192.168.1.201", "name": "Front door", "port": 4370, "registerOnServer": false }. Returns 201.'],
    ['PATCH', '/api/devices/:id', 'Update a terminal.', 'JSON: device fields to change; "syncToServer": true also attempts a remote update.'],
    ['DELETE', '/api/devices/:id', 'Remove a local terminal and stop its live monitor.'],
    ['POST', '/api/devices/:id/test', 'Test a terminal connection and read device information.'],
    ['POST', '/api/devices/:id/beep', 'Play a terminal voice prompt.', 'Optional JSON: { "voiceIndex": 24 }.'],
    ['POST', '/api/devices/:id/sync-clock', 'Set the terminal clock to the Desk clock.'],
    ['POST', '/api/devices/:id/sync', 'Sync one terminal.', 'Optional JSON: { "pullOnly": true } to collect records without pushing.'],
    ['POST', '/api/devices/:id/live/start', 'Start live punch monitoring.'],
    ['POST', '/api/devices/:id/live/stop', 'Stop live punch monitoring.'],
    ['POST', '/api/devices/:id/simulate-punch', 'Inject a punch into a simulator terminal.', 'JSON: { "user_id": "1", "punch": 0, "status": 1 }. Works only with sim:// devices.'],
  ]],
  ['Sync and attendance', [
    ['POST', '/api/sync/all', 'Run a full sync of active terminals.'],
    ['POST', '/api/sync/push-unsynced', 'Upload locally staged punches.', 'Optional JSON: { "device_id": 1 } to restrict the push.'],
    ['GET', '/api/sync/logs', 'List recent sync runs.', 'Query: limit (default 60, maximum 300).'],
    ['GET', '/api/attendance', 'Search and paginate local attendance.', 'Query: search, user_id, device_id, punch, synced=all|synced|unsynced, from, to, page (default 1), perPage (default 50).'],
    ['GET', '/api/attendance/export.csv', 'Download filtered attendance as CSV.', 'Accepts the attendance filters above; exports every matching row.'],
    ['GET', '/api/users', 'List local employees with fingerprint counts.', 'Optional query: search.'],
    ['GET', '/api/fingerprints', 'List locally stored fingerprint templates.', 'Optional query: user_id. Treat templates as sensitive biometric data.'],
  ]],
  ['Backup', [
    ['GET', '/api/backup', 'Download a SQLite backup containing local settings and queued records.'],
    ['POST', '/api/backup/import', 'Merge a saved SQLite backup into the local database.', 'Send raw .sqlite bytes with Content-Type: application/octet-stream. Maximum request size: 100 MB.'],
  ]],
];

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}

export function renderApiDocs(): string {
  const navigation = groups.map(([title], index) => `<a href="#group-${index}">${escapeHtml(title)}</a>`).join('');
  const sections = groups.map(([title, endpoints], index) => `
    <section id="group-${index}"><h2>${escapeHtml(title)}</h2>
    ${endpoints.map(([method, route, description, details]) => `<article class="endpoint">
      <div class="route"><span class="method ${method.toLowerCase()}">${method}</span><code>${escapeHtml(route)}</code></div>
      <p>${escapeHtml(description)}</p>${details ? `<div class="details">${escapeHtml(details)}</div>` : ''}
    </article>`).join('')}</section>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Hajiri-Desk API Docs</title>
  <style>
  :root{font:15px/1.55 system-ui,sans-serif;color:#17233b;background:#f7f9fc}*{box-sizing:border-box}body{margin:0}a{color:#155eaf;text-decoration:none}a:hover{text-decoration:underline}
  .layout{display:grid;grid-template-columns:240px minmax(0,900px);gap:40px;max-width:1230px;margin:auto;padding:36px 24px}aside{position:sticky;top:24px;align-self:start}aside strong{display:block;font-size:19px;margin-bottom:22px}nav a{display:block;padding:7px 0;color:#50627d}main{min-width:0}.eyebrow{color:#3565ae;font-size:12px;font-weight:750;letter-spacing:.12em;text-transform:uppercase}h1{font-size:42px;letter-spacing:-.04em;margin:8px 0 12px}h2{font-size:24px;letter-spacing:-.02em;margin:0 0 18px}.intro{font-size:17px;color:#50627d;max-width:670px}.callout{background:#eaf2ff;border-left:4px solid #3676ce;padding:16px 20px;border-radius:7px;margin:25px 0}section{margin-top:48px;scroll-margin-top:24px}.endpoint{background:white;border:1px solid #e0e6ef;border-radius:10px;padding:17px 20px;margin:10px 0;box-shadow:0 2px 7px #162d4a08}.route{display:flex;align-items:center;gap:12px;flex-wrap:wrap}.route code{font-size:14px;overflow-wrap:anywhere}.method{font-size:11px;font-weight:800;border-radius:5px;padding:4px 7px;min-width:52px;text-align:center;background:#e5f4e9;color:#17663a}.post{background:#e9f0ff;color:#2659ab}.put,.patch{background:#fff1d9;color:#8a5700}.delete{background:#ffe7e6;color:#a42d2c}.endpoint p{margin:10px 0 0}.details{margin-top:10px;color:#53647d;font-size:13px;overflow-wrap:anywhere}pre{background:#17233b;color:#eef4ff;padding:18px;border-radius:9px;overflow:auto}code,pre{font-family:ui-monospace,SFMono-Regular,Consolas,monospace}@media(max-width:760px){.layout{display:block;padding:24px 16px}aside{position:static}nav{display:flex;gap:15px;overflow:auto;white-space:nowrap}h1{font-size:34px}}
  </style></head><body><div class="layout"><aside><strong>Hajiri-Desk</strong><nav>${navigation}</nav></aside><main>
  <div class="eyebrow">Local HTTP API</div><h1>API documentation</h1><p class="intro">Control your local Hajiri-Desk instance, discover terminals, and inspect attendance and sync results.</p>
  <div class="callout"><strong>Base URL</strong> <code>http://127.0.0.1:4377</code> by default (or your configured host and port). All <code>/api</code> routes use a Desk session cookie. The four public routes are auth status, setup, login, and recover. Cross-origin browser requests are limited to the local Vite development origin.</div>
  <h2>Quick start</h2><p>Sign in, save the cookie, then request a protected endpoint:</p>
  <pre>curl -c cookies.txt -H 'Content-Type: application/json' \\
  -d '{"password":"YOUR_DESK_PASSWORD"}' \\
  http://127.0.0.1:4377/api/auth/login
curl -b cookies.txt http://127.0.0.1:4377/api/status</pre>
  <p>JSON requests use <code>Content-Type: application/json</code>. Most successful responses contain <code>{ "success": true, "data": ... }</code>; failures contain <code>{ "success": false, "message": "..." }</code>. Authentication failures return 401, validation errors usually return 400 or 422, and missing device IDs return 404.</p>
  ${sections}</main></div></body></html>`;
}
