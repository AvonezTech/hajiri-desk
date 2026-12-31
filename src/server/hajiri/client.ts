import http from 'node:http';
import https from 'node:https';
import type {
  AppSettings,
  DeviceInput,
  HajiriHealthResponse,
  ZkFingerprint,
  ZkUser,
} from '../../shared/types';

export interface RemoteDevicePayload {
  id?: number;
  name?: string | null;
  serial_number?: string | null;
  ip: string;
  port: number;
  timeout: number;
  password?: number;
  force_udp?: boolean;
  ommit_ping?: boolean;
  encoding?: string;
  is_active?: boolean;
  last_synced_at?: string | null;
}

export interface BulkAttendancePushResponse {
  success: boolean;
  message?: string;
  inserted?: number;
  skipped?: number;
  unknown_users?: string[];
}

export interface BulkFingerprintPushResponse {
  success: boolean;
  message?: string;
  saved?: number;
  skipped?: number;
}

export interface RemoteAttendanceItem {
  id: number;
  user_id: string;
  user_name?: string | null;
  device_id?: number | null;
  device_name?: string | null;
  device_serial?: string | null;
  timestamp: string;
  status: number;
  punch: number;
}

export class HajiriApiClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly allowInsecureTls: boolean;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;

  constructor(
    settings: Pick<AppSettings, 'hajiriBaseUrl' | 'hajiriApiKey' | 'allowInsecureTls'>,
    timeoutMs = 20000,
    maxRetries = 2
  ) {
    this.baseUrl = (settings.hajiriBaseUrl || 'https://hajiri.test').replace(/\/+$/, '');
    this.apiKey = (settings.hajiriApiKey || '').trim();
    this.allowInsecureTls = Boolean(settings.allowInsecureTls);
    this.timeoutMs = timeoutMs;
    this.maxRetries = Math.max(0, maxRetries);
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    endpoint: string,
    body?: unknown,
    retries = this.maxRetries
  ): Promise<T> {
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return await this.requestOnce<T>(method, endpoint, body);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        lastError = error;

        // Never retry deterministic 4xx client/auth/validation errors (except 429 Too Many Requests)
        const statusMatch = error.message.match(/Hajiri API (?:error|HTTP) \(?(\d{3})\)?/);
        const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
        const isRetryable =
          statusCode === 0 || statusCode === 429 || (statusCode >= 500 && statusCode <= 599);

        if (!isRetryable || attempt === retries) {
          throw error;
        }

        const delayMs = 450 * Math.pow(2, attempt);
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }

    throw lastError ?? new Error(`Hajiri API request failed (${method} ${endpoint})`);
  }

  private requestOnce<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    endpoint: string,
    body?: unknown
  ): Promise<T> {
    const url = new URL(`${this.baseUrl}${endpoint.startsWith('/') ? endpoint : `/${endpoint}`}`);
    const isHttps = url.protocol === 'https:';
    const serialized = body !== undefined ? JSON.stringify(body) : undefined;

    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': 'Hajiri-Desk/1.0',
    };
    if (serialized !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(serialized));
    }
    if (this.apiKey) {
      headers['X-API-Key'] = this.apiKey;
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }

    return new Promise<T>((resolve, reject) => {
      const transport = isHttps ? https : http;
      const req = transport.request(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port || (isHttps ? 443 : 80),
          path: `${url.pathname}${url.search}`,
          method,
          headers,
          timeout: this.timeoutMs,
          ...(isHttps ? { rejectUnauthorized: !this.allowInsecureTls } : {}),
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            const status = res.statusCode ?? 0;

            let parsed: unknown;
            try {
              parsed = raw ? JSON.parse(raw) : {};
            } catch {
              if (status >= 200 && status < 300) {
                return resolve({} as T);
              }
              return reject(new Error(`Hajiri API HTTP ${status}: ${raw.slice(0, 240)}`));
            }

            if (status < 200 || status >= 300) {
              const msg =
                typeof parsed === 'object' && parsed && 'message' in parsed
                  ? String((parsed as { message: unknown }).message)
                  : `HTTP ${status}`;
              return reject(new Error(`Hajiri API error (${status}): ${msg}`));
            }

            resolve(parsed as T);
          });
        }
      );

      req.on('timeout', () => {
        req.destroy(new Error(`Hajiri API request timed out after ${this.timeoutMs}ms (${method} ${endpoint})`));
      });

      req.on('error', (err) => {
        reject(new Error(`Cannot reach Hajiri server at ${this.baseUrl}: ${err.message}`));
      });

      if (serialized !== undefined) {
        req.write(serialized);
      }
      req.end();
    });
  }

  async checkHealth(): Promise<HajiriHealthResponse> {
    const start = Date.now();
    try {
      const res = await this.request<{
        success: boolean;
        service?: string;
        server_time?: string;
        auth_enabled?: boolean;
        organization?: HajiriHealthResponse['organization'];
        counts?: HajiriHealthResponse['counts'];
      }>('GET', '/api/health', undefined, 0);
      return {
        ok: Boolean(res.success),
        latencyMs: Date.now() - start,
        service: res.service,
        serverTime: res.server_time,
        authEnabled: res.auth_enabled,
        organization: res.organization,
        counts: res.counts,
      };
    } catch (err) {
      // Fallback check against /api/devices for legacy Hajiri servers without /api/health
      try {
        const legacy = await this.request<{ success: boolean; data?: unknown[] }>(
          'GET',
          '/api/devices',
          undefined,
          0
        );
        if (legacy.success) {
          return {
            ok: true,
            latencyMs: Date.now() - start,
            service: 'Hajiri (Legacy API)',
          };
        }
      } catch {
        // Return original error below
      }
      return {
        ok: false,
        latencyMs: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async getDevices(): Promise<RemoteDevicePayload[]> {
    const res = await this.request<{ success: boolean; data: RemoteDevicePayload[] }>('GET', '/api/devices');
    if (!res.success) throw new Error('Hajiri API returned success=false for GET /api/devices');
    return Array.isArray(res.data) ? res.data : [];
  }

  async createDevice(input: DeviceInput): Promise<RemoteDevicePayload> {
    const res = await this.request<{ success: boolean; data: RemoteDevicePayload }>('POST', '/api/devices', {
      name: input.name,
      serial_number: input.serial_number,
      ip: input.ip,
      port: input.port ?? 4370,
      timeout: input.timeout ?? 30,
      password: input.password ?? 0,
      force_udp: Boolean(input.force_udp),
      ommit_ping: Boolean(input.ommit_ping),
      encoding: input.encoding || 'UTF-8',
      is_active: input.is_active ?? true,
    });
    if (!res.success) throw new Error('Failed to create device on Hajiri server');
    return res.data;
  }

  async updateDevice(remoteId: number, patch: Partial<DeviceInput>): Promise<RemoteDevicePayload> {
    const res = await this.request<{ success: boolean; data: RemoteDevicePayload }>(
      'PATCH',
      `/api/devices/${remoteId}`,
      patch
    );
    if (!res.success) throw new Error('Failed to update device on Hajiri server');
    return res.data;
  }

  async deleteDevice(remoteId: number): Promise<void> {
    await this.request('DELETE', `/api/devices/${remoteId}`);
  }

  async getUsers(): Promise<ZkUser[]> {
    const res = await this.request<{ success: boolean; data: ZkUser[] }>('GET', '/api/users');
    if (!res.success) throw new Error('Hajiri API returned success=false for GET /api/users');
    return (res.data || []).map((u) => ({
      uid: Number(u.uid),
      user_id: String(u.user_id),
      name: String(u.name),
      privilege: Number(u.privilege ?? 0),
      password: String(u.password ?? ''),
      group_id: String(u.group_id ?? ''),
      card: Number(u.card ?? 0),
      email: u.email ?? null,
      is_active: u.is_active !== false,
      allow_fingerprint: u.allow_fingerprint !== false,
    }));
  }

  async pushUsers(users: Array<{ user_id: string; group_id: string; card: number }>): Promise<void> {
    if (users.length === 0) return;
    const res = await this.request<{ success: boolean }>('POST', '/api/users/bulk', { users });
    if (!res.success) throw new Error('Hajiri API rejected POST /api/users/bulk');
  }

  async getFingerprints(): Promise<ZkFingerprint[]> {
    const res = await this.request<{ success: boolean; data: Array<Record<string, unknown>> }>(
      'GET',
      '/api/fingerprints'
    );
    if (!res.success) throw new Error('Hajiri API returned success=false for GET /api/fingerprints');
    return (res.data || []).map((f) => ({
      uid: Number(f.uid),
      user_id: String(f.user_id ?? f.uid),
      fid: Number(f.fid),
      size: Number(f.size),
      valid: Number(f.valid ?? 1),
      template: String(f.template),
      mark: String(f.mark),
      synced: true,
    }));
  }

  async pushFingerprints(fingerprints: ZkFingerprint[]): Promise<BulkFingerprintPushResponse> {
    if (fingerprints.length === 0) {
      return { success: true, saved: 0, skipped: 0 };
    }
    const payload = fingerprints.map((f) => ({
      user_id: String(f.user_id),
      fid: f.fid,
      size: f.size,
      valid: f.valid,
      template: f.template,
      mark: f.mark,
    }));
    return this.request<BulkFingerprintPushResponse>('POST', '/api/fingerprints/bulk', {
      data: payload,
    });
  }

  async getAttendanceRecords(params: {
    page?: number;
    perPage?: number;
    user_id?: string;
    device_id?: number;
    from?: string;
    to?: string;
  } = {}): Promise<{ data: RemoteAttendanceItem[]; meta?: { current_page: number; last_page: number; total: number } }> {
    const search = new URLSearchParams();
    if (params.page) search.set('page', String(params.page));
    if (params.perPage) search.set('per_page', String(params.perPage));
    if (params.user_id) search.set('user_id', params.user_id);
    if (params.device_id) search.set('device_id', String(params.device_id));
    if (params.from) search.set('from', params.from);
    if (params.to) search.set('to', params.to);
    const qs = search.toString();
    return this.request('GET', `/api/attendance-records${qs ? `?${qs}` : ''}`);
  }

  async pushAttendanceRecords(
    records: Array<{
      user_id: string;
      timestamp: string;
      status: number;
      punch: number;
      device_id?: number | null;
      device_serial?: string | null;
    }>,
    batchMeta?: { device_id?: number | null; device_serial?: string | null }
  ): Promise<BulkAttendancePushResponse> {
    if (records.length === 0) {
      return { success: true, inserted: 0, skipped: 0, unknown_users: [] };
    }
    return this.request<BulkAttendancePushResponse>('POST', '/api/attendance-records/bulk', {
      ...(batchMeta?.device_id ? { device_id: batchMeta.device_id } : {}),
      ...(batchMeta?.device_serial ? { device_serial: batchMeta.device_serial } : {}),
      data: records.map((r) => ({
        user_id: String(r.user_id),
        timestamp: r.timestamp,
        status: r.status,
        punch: r.punch,
        ...(r.device_id ? { device_id: r.device_id } : {}),
        ...(r.device_serial ? { device_serial: r.device_serial } : {}),
      })),
    });
  }
}
