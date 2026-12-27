import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface AutostartStatus {
  platform: NodeJS.Platform;
  enabled: boolean;
  mechanism: string;
  filePath: string;
}

function getStartupTarget(): { mechanism: string; filePath: string } {
  const home = os.homedir();
  if (process.platform === 'linux') {
    const configHome = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
    return {
      mechanism: 'systemd user service',
      filePath: path.join(configHome, 'systemd', 'user', 'hajiri-desk.service'),
    };
  }
  if (process.platform === 'darwin') {
    return {
      mechanism: 'macOS LaunchAgent',
      filePath: path.join(home, 'Library', 'LaunchAgents', 'com.avoneztech.hajiri-desk.plist'),
    };
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return {
      mechanism: 'Windows Startup launcher',
      filePath: path.join(
        appData,
        'Microsoft',
        'Windows',
        'Start Menu',
        'Programs',
        'Startup',
        'HajiriDesk.vbs'
      ),
    };
  }
  return {
    mechanism: 'unsupported',
    filePath: '',
  };
}

export function getAutostartStatus(): AutostartStatus {
  const { mechanism, filePath } = getStartupTarget();
  return {
    platform: process.platform,
    enabled: Boolean(filePath && fs.existsSync(filePath)),
    mechanism,
    filePath,
  };
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function enableAutostart(options: { port?: number; host?: string; dbPath?: string } = {}): AutostartStatus {
  const { mechanism, filePath } = getStartupTarget();
  if (!filePath) {
    throw new Error(`Autostart is not supported on platform "${process.platform}".`);
  }

  const nodeBin = process.execPath;
  const cliScript = path.resolve(process.argv[1] || path.join(__dirname, 'cli.js'));
  const args = [cliScript, '--headless'];
  if (options.port) args.push('--port', String(options.port));
  if (options.host) args.push('--host', options.host);
  if (options.dbPath) args.push('--db', options.dbPath);

  fs.mkdirSync(path.dirname(filePath), { recursive: true });

  if (process.platform === 'linux') {
    const execLine = [nodeBin, ...args].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
    const unit = `[Unit]
Description=Hajiri Desk — ZKTeco Biometric Attendance Sync Bridge
After=network-online.target

[Service]
Type=simple
ExecStart=${execLine}
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`;
    fs.writeFileSync(filePath, unit, 'utf8');
    try {
      execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
      execFileSync('systemctl', ['--user', 'enable', '--now', 'hajiri-desk.service'], { stdio: 'ignore' });
    } catch {
      // Systemd user session may not be active in SSH/container; unit file is still installed
    }
  } else if (process.platform === 'darwin') {
    const argXml = [nodeBin, ...args].map((a) => `      <string>${escapeXml(a)}</string>`).join('\n');
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>com.avoneztech.hajiri-desk</string>
    <key>ProgramArguments</key>
    <array>
${argXml}
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
  </dict>
</plist>
`;
    fs.writeFileSync(filePath, plist, 'utf8');
    try {
      execFileSync('launchctl', ['load', '-w', filePath], { stdio: 'ignore' });
    } catch {
      // Ignore if already loaded
    }
  } else if (process.platform === 'win32') {
    const cmd = [nodeBin, ...args].map((a) => `""${a}""`).join(' ');
    const vbs = `Set WshShell = CreateObject("WScript.Shell")\r\nWshShell.Run "${cmd}", 0, False\r\n`;
    fs.writeFileSync(filePath, vbs, 'utf8');
  }

  return {
    platform: process.platform,
    enabled: true,
    mechanism,
    filePath,
  };
}

export function disableAutostart(): AutostartStatus {
  const { mechanism, filePath } = getStartupTarget();
  if (filePath && fs.existsSync(filePath)) {
    if (process.platform === 'linux') {
      try {
        execFileSync('systemctl', ['--user', 'disable', '--now', 'hajiri-desk.service'], { stdio: 'ignore' });
      } catch {
        // Ignore if systemd user session isn't running
      }
    } else if (process.platform === 'darwin') {
      try {
        execFileSync('launchctl', ['unload', '-w', filePath], { stdio: 'ignore' });
      } catch {
        // Ignore
      }
    }
    fs.unlinkSync(filePath);
  }

  return {
    platform: process.platform,
    enabled: false,
    mechanism,
    filePath,
  };
}
