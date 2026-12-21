import net from 'node:net';
import os from 'node:os';
import type { DiscoveredDevice } from '../../shared/types';
import { ZKTecoClient } from './client';

export interface LanSubnetInfo {
  interfaceName: string;
  localIp: string;
  prefix: string; // e.g. "192.168.1"
  cidr: string; // e.g. "192.168.1.0/24"
}

const IGNORED_IFACE_PATTERN = /^(lo|docker|podman|br-|veth|virbr|lerd|tailscale|wg|tun|tap|utun)/i;

function isPrivateLanIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => Number.isNaN(p) || p < 0 || p > 255)) return false;
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  return false;
}

/**
 * Lists active local IPv4 LAN subnets attached to this machine (excluding loopback & virtual container bridges).
 */
export function getLocalLanSubnets(): LanSubnetInfo[] {
  const ifaces = os.networkInterfaces();
  const seen = new Set<string>();
  const subnets: LanSubnetInfo[] = [];

  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!addrs || IGNORED_IFACE_PATTERN.test(name)) continue;
    for (const addr of addrs) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      if (!isPrivateLanIpv4(addr.address)) continue;

      const octets = addr.address.split('.');
      const prefix = `${octets[0]}.${octets[1]}.${octets[2]}`;
      if (seen.has(prefix)) continue;
      seen.add(prefix);

      subnets.push({
        interfaceName: name,
        localIp: addr.address,
        prefix,
        cidr: `${prefix}.0/24`,
      });
    }
  }

  return subnets;
}

function normalizeSubnetPrefix(subnetInput: string): string | null {
  const trimmed = subnetInput.trim().replace(/\/\d+$/, '');
  const parts = trimmed.split('.').map((p) => Number(p));
  if (parts.length === 3 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    return parts.join('.');
  }
  if (parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    return `${parts[0]}.${parts[1]}.${parts[2]}`;
  }
  return null;
}

function probeTcpPort(ip: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let done = false;
    const finish = (open: boolean) => {
      if (done) return;
      done = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(open);
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, ip);
  });
}

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;

  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]);
    }
  });

  await Promise.all(runners);
  return results;
}

export interface DiscoverOptions {
  subnet?: string; // optional "192.168.1" or "192.168.1.0/24"
  port?: number;
  password?: number;
  probeTimeoutMs?: number;
  handshakeTimeoutSec?: number;
}

/**
 * Scans local LAN /24 subnet(s) for open ZKTeco ports (default 4370) and verifies each terminal
 * via a read-only CMD_CONNECT + getInfo() handshake.
 */
export async function discoverLanZKTecoDevices(options: DiscoverOptions = {}): Promise<{
  scannedSubnets: string[];
  devices: DiscoveredDevice[];
}> {
  const port = options.port ?? 4370;
  const password = options.password ?? 0;
  const probeTimeoutMs = Math.max(250, Math.min(3000, options.probeTimeoutMs ?? 650));
  const handshakeTimeoutSec = Math.max(2, Math.min(10, options.handshakeTimeoutSec ?? 4));

  const prefixes: string[] = [];
  const localIps = new Set<string>();

  if (options.subnet && options.subnet.trim()) {
    const normalized = normalizeSubnetPrefix(options.subnet);
    if (!normalized) {
      throw new Error(`Invalid subnet "${options.subnet}". Expected format like 192.168.1 or 192.168.1.0/24.`);
    }
    prefixes.push(normalized);
  } else {
    const detected = getLocalLanSubnets();
    for (const s of detected) {
      prefixes.push(s.prefix);
      localIps.add(s.localIp);
    }
  }

  if (prefixes.length === 0) {
    return { scannedSubnets: [], devices: [] };
  }

  const candidateIps: string[] = [];
  for (const prefix of prefixes) {
    for (let host = 1; host <= 254; host++) {
      const ip = `${prefix}.${host}`;
      if (!localIps.has(ip)) {
        candidateIps.push(ip);
      }
    }
  }

  const openFlags = await runWithConcurrency(candidateIps, 64, (ip) =>
    probeTcpPort(ip, port, probeTimeoutMs)
  );
  const openIps = candidateIps.filter((_, i) => openFlags[i]);

  const devices = await runWithConcurrency(openIps, 8, async (ip): Promise<DiscoveredDevice> => {
    const client = new ZKTecoClient({
      ip,
      port,
      password,
      timeout: handshakeTimeoutSec,
    });
    try {
      await client.connect();
      const info = await client.getInfo();
      return {
        ip,
        port,
        reachable: true,
        verified: true,
        info,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const authRequired = /authentication failed|commkey/i.test(msg);
      return {
        ip,
        port,
        reachable: true,
        verified: false,
        authRequired,
        error: msg,
      };
    } finally {
      await client.disconnect().catch(() => {});
    }
  });

  return {
    scannedSubnets: prefixes.map((p) => `${p}.0/24`),
    devices,
  };
}
