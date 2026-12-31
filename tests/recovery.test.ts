import { describe, expect, it } from 'vitest';
import { LocalDatabase } from '../src/server/db/database';
import { SyncEngine } from '../src/server/sync/engine';
import type { HajiriApiClient } from '../src/server/hajiri/client';

describe('local recovery', () => {
  it('holds terminal punches until the badge has a Hajiri account', async () => {
    const db = await LocalDatabase.open(null);
    const received: string[] = [];
    const remote = {
      checkHealth: async () => ({ ok: true, latencyMs: 1, organization: { id: 5, name: 'Office', slug: 'office' } }),
      getUsers: async () => [{ uid: 1022, user_id: '1022', name: 'Sujan', privilege: 0, password: '', group_id: '', card: 0, is_active: true }],
      pushAttendanceRecords: async (records: Array<{ user_id: string }>) => {
        received.push(...records.map((record) => record.user_id));
        return { success: true, inserted: records.length, skipped: 0, unknown_users: [] };
      },
    } as unknown as HajiriApiClient;
    const engine = new SyncEngine(db, undefined, () => remote);
    try {
      db.updateSettings({ hajiriApiKey: 'office-key', pushFingerprintsToServer: false });
      for (const userId of ['12', '1022']) {
        db.insertAttendanceBatch([{ device_id: null, device_remote_id: null, device_serial: null, uid: Number(userId), user_id: userId, timestamp: '2026-12-31 09:00:00', status: 1, punch: 0 }]);
      }
      expect(await engine.pushUnsyncedToHajiri()).toMatchObject({ pushedPunches: 1 });
      expect(received).toEqual(['1022']);
      expect(db.getUnsyncedAttendance().map((record) => record.user_id)).toEqual(['12']);
    } finally {
      await engine.shutdown();
      db.close();
    }
  });

  it('retries a fingerprint skipped before its attendance permission was granted', async () => {
    const db = await LocalDatabase.open(null);
    let allowed = false;
    const stored: Array<{ user_id: string; fid: number; template: string }> = [];
    const remote = {
      checkHealth: async () => ({ ok: true, latencyMs: 1, organization: { id: 5, name: 'Office', slug: 'office' } }),
      getUsers: async () => [{ uid: 1022, user_id: '1022', name: 'Sujan', privilege: 0, password: '', group_id: '', card: 0, is_active: true, allow_fingerprint: true }],
      getFingerprints: async () => stored.map((f) => ({ ...f, uid: 1022, size: 2, valid: 1, mark: 'mark' })),
      pushFingerprints: async (items: Array<{ user_id: string; fid: number; template: string }>) => {
        if (!allowed) return { success: true, saved: 0, skipped: items.length };
        stored.push(...items);
        return { success: true, saved: items.length, skipped: 0 };
      },
    } as unknown as HajiriApiClient;
    const engine = new SyncEngine(db, undefined, () => remote);
    try {
      db.updateSettings({ hajiriApiKey: 'office-key', pushFingerprintsToServer: true });
      const template = { uid: 1022, user_id: '1022', fid: 0, size: 2, valid: 1, template: 'abcd', mark: 'mark' };
      db.upsertFingerprints([template], true); // Older bridge incorrectly acknowledged a skipped upload.
      db.upsertFingerprints([{ ...template, uid: 12, user_id: '12', template: 'efgh' }], false);
      expect(await engine.pushUnsyncedToHajiri()).toMatchObject({ pushedFingerprints: 0 });
      expect(db.getUnsyncedFingerprints()).toHaveLength(2);
      allowed = true;
      expect(await engine.pushUnsyncedToHajiri()).toMatchObject({ pushedFingerprints: 1 });
      expect(db.getUnsyncedFingerprints().map((f) => f.user_id)).toEqual(['12']);
      expect(stored).toHaveLength(1);
    } finally {
      await engine.shutdown();
      db.close();
    }
  });

  it('keeps queued punches while importing a local backup and rejects another company key', async () => {
    const source = await LocalDatabase.open(null);
    const target = await LocalDatabase.open(null);
    try {
      source.setLocalPassword('a-long-office-password');
      expect(source.verifyLocalPassword('a-long-office-password')).toBe(true);
      expect(source.verifyLocalPassword('wrong-password')).toBe(false);
      source.updateSettings({ hajiriApiKey: 'company-one' });
      source.upsertUsers([{ uid: 1, user_id: '1', name: 'Employee', privilege: 0, password: '', group_id: '', card: 0, is_active: true }]);
      source.insertAttendanceBatch([{ device_id: null, device_remote_id: null, device_serial: null, uid: 1, user_id: '1', timestamp: '2026-01-01 09:00:00', status: 1, punch: 0, synced: false }]);
      target.setLocalPassword('another-long-password');
      const result = await target.importBackup(source.exportBackup());
      expect(result.attendance).toBe(1);
      expect(target.getCounts().unsyncedAttendance).toBe(1);
      expect(target.verifyLocalPassword('another-long-password')).toBe(true);
      expect((await target.importBackup(source.exportBackup())).attendance).toBe(0);
      target.updateSettings({ hajiriApiKey: 'company-two' });
      await expect(target.importBackup(source.exportBackup())).rejects.toThrow(/different Hajiri connection/);
    } finally {
      source.close();
      target.close();
    }
  });

  it('merges paged cloud attendance without changing locally queued punches', async () => {
    const db = await LocalDatabase.open(null);
    const remote = {
      checkHealth: async () => ({ ok: true, latencyMs: 1, organization: { id: 1, name: 'Office', slug: 'office' } }),
      getUsers: async () => [{ uid: 1, user_id: '1', name: 'Employee', privilege: 0, password: '', group_id: '', card: 0, is_active: true }],
      getFingerprints: async () => [],
      getDevices: async () => [],
      getAttendanceRecords: async ({ page }: { page: number }) => ({
        data: page === 1 ? [{ id: 5, user_id: '1', timestamp: '2026-01-02 09:00:00', status: 1, punch: 0 }] : [],
        meta: { current_page: page, last_page: 2, total: 1 },
      }),
    } as unknown as HajiriApiClient;
    const engine = new SyncEngine(db, undefined, () => remote);
    try {
      db.insertAttendanceBatch([{ device_id: null, device_remote_id: null, device_serial: null, uid: 1, user_id: '1', timestamp: '2026-01-01 09:00:00', status: 1, punch: 0, synced: false }]);
      expect((await engine.restoreFromHajiri()).attendance).toBe(1);
      expect((await engine.restoreFromHajiri()).attendance).toBe(0);
      expect(db.getCounts().totalAttendance).toBe(2);
      expect(db.getCounts().unsyncedAttendance).toBe(1);
    } finally {
      await engine.shutdown();
      db.close();
    }
  });
});
