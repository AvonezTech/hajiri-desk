import { describe, expect, it } from 'vitest';
import { LocalDatabase } from '../src/server/db/database';
import { SyncEngine } from '../src/server/sync/engine';
import type { HajiriApiClient } from '../src/server/hajiri/client';

describe('local recovery', () => {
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
