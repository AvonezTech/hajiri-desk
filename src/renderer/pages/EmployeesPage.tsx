import React, { useCallback, useEffect, useState } from 'react';
import { CreditCard, Download, Fingerprint, Search, Users } from 'lucide-react';
import { FINGER_LABELS, PRIVILEGE_LABELS, type ZkFingerprint } from '@shared/types';
import { deskApi, type UserWithBiometrics } from '../api/client';
import { Badge } from '../components/Badge';

export function EmployeesPage({
  refreshSignal,
  busyAction,
  onPullDirectory,
  onNotify,
}: {
  refreshSignal: number;
  busyAction: string | null;
  onPullDirectory: () => void;
  onNotify: (tone: 'success' | 'error' | 'info', text: string) => void;
}) {
  const [search, setSearch] = useState('');
  const [users, setUsers] = useState<UserWithBiometrics[]>([]);
  const [selectedUserId, setSelectedUserId] = useState<string | null>(null);
  const [templates, setTemplates] = useState<ZkFingerprint[]>([]);
  const [loading, setLoading] = useState(false);

  const loadUsers = useCallback(async () => {
    setLoading(true);
    try {
      const res = await deskApi.listUsers(search || undefined);
      setUsers(res.data);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to load employees');
    } finally {
      setLoading(false);
    }
  }, [search, onNotify]);

  useEffect(() => {
    void loadUsers();
  }, [loadUsers, refreshSignal]);

  useEffect(() => {
    if (!selectedUserId) {
      setTemplates([]);
      return;
    }
    void deskApi
      .listFingerprints(selectedUserId)
      .then((res) => setTemplates(res.data))
      .catch((err) => {
        onNotify('error', err instanceof Error ? err.message : 'Failed to load fingerprint templates');
      });
  }, [selectedUserId, refreshSignal, onNotify]);

  const selectedUser = users.find((u) => u.user_id === selectedUserId) ?? null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="relative w-full max-w-sm">
          <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-[#8FA0B2]" />
          <input
            type="text"
            className="field-input !pl-9"
            placeholder="Filter by name, badge ID, or RFID card..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <button
          type="button"
          onClick={onPullDirectory}
          disabled={Boolean(busyAction)}
          className="btn-secondary"
        >
          <Download className="h-4 w-4" />
          Pull directory from Hajiri
        </button>
      </div>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-12">
        <section className="panel overflow-hidden xl:col-span-8">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-[#DDE3EA] bg-[#F7F9FB] text-xs font-medium text-[#556677]">
                <tr>
                  <th className="px-4 py-2.5">Badge ID</th>
                  <th className="px-4 py-2.5">Name</th>
                  <th className="px-4 py-2.5">Privilege</th>
                  <th className="px-4 py-2.5">RFID card</th>
                  <th className="px-4 py-2.5 text-right">Templates</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#EEF2F6]">
                {loading && users.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-4 py-10 text-center text-xs text-[#556677]">
                      Loading directory...
                    </td>
                  </tr>
                ) : users.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-4 py-10 text-center text-xs text-[#556677]">
                      <Users className="mx-auto mb-2 h-7 w-7 text-[#8FA0B2]" />
                      No employees staged yet. Pull the directory from Hajiri or sync a ZKTeco terminal.
                    </td>
                  </tr>
                ) : (
                  users.map((u) => {
                    const active = selectedUserId === u.user_id;
                    return (
                      <tr
                        key={u.user_id}
                        onClick={() => setSelectedUserId(u.user_id)}
                        className={`cursor-pointer transition-colors ${
                          active ? 'bg-[#ECFEFF]/70' : 'hover:bg-[#FAFBFD]'
                        }`}
                      >
                        <td className="font-tabular px-4 py-2.5 text-xs font-semibold text-[#14212E]">
                          #{u.user_id}
                        </td>
                        <td className="px-4 py-2.5">
                          <div className="font-medium text-[#14212E]">{u.name}</div>
                          {u.email && <div className="text-xs text-[#556677]">{u.email}</div>}
                        </td>
                        <td className="px-4 py-2.5">
                          <Badge tone={u.privilege >= 14 ? 'teal' : 'neutral'}>
                            {PRIVILEGE_LABELS[u.privilege] ?? `Role ${u.privilege}`}
                          </Badge>
                        </td>
                        <td className="font-tabular px-4 py-2.5 text-xs text-[#556677]">
                          {u.card > 0 ? (
                            <span className="inline-flex items-center gap-1">
                              <CreditCard className="h-3.5 w-3.5 text-[#8FA0B2]" />
                              {u.card}
                            </span>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          <Badge tone={u.fingerprint_count > 0 ? 'emerald' : 'neutral'}>
                            {u.fingerprint_count}
                          </Badge>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="panel xl:col-span-4">
          <div className="border-b border-[#DDE3EA] px-4 py-3">
            <h3 className="text-sm font-semibold text-[#14212E]">Biometric templates</h3>
            <p className="text-xs text-[#556677]">
              {selectedUser
                ? `${selectedUser.name} (Badge #${selectedUser.user_id}, UID ${selectedUser.uid})`
                : 'Select an employee to inspect enrolled fingerprints'}
            </p>
          </div>

          {!selectedUser ? (
            <div className="px-4 py-12 text-center text-xs text-[#556677]">
              <Fingerprint className="mx-auto mb-2 h-8 w-8 text-[#B0BECB]" />
              Click any employee row to view their biometric fingerprint templates and sync state.
            </div>
          ) : templates.length === 0 ? (
            <div className="px-4 py-12 text-center text-xs text-[#556677]">
              No fingerprint templates enrolled for {selectedUser.name}. Enroll on a ZKTeco terminal and sync to capture.
            </div>
          ) : (
            <div className="divide-y divide-[#EEF2F6]">
              {templates.map((tpl) => (
                <div key={`${tpl.user_id}-${tpl.fid}`} className="px-4 py-3">
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-medium text-[#14212E]">
                      {FINGER_LABELS[tpl.fid] ?? `Finger #${tpl.fid}`}
                    </span>
                    <Badge tone={tpl.synced ? 'emerald' : 'amber'}>
                      {tpl.synced ? 'Synced' : 'Local only'}
                    </Badge>
                  </div>
                  <div className="font-tabular mt-1 text-xs text-[#556677]">
                    {tpl.size} bytes · valid={tpl.valid}
                  </div>
                  <div className="font-tabular mt-1.5 truncate rounded bg-[#F7F9FB] px-2 py-1 text-[11px] text-[#556677]">
                    {tpl.mark}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
