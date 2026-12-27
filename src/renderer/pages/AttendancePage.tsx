import React, { useCallback, useEffect, useState } from 'react';
import {
  ArrowUpFromLine,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Download,
  Search,
} from 'lucide-react';
import {
  PUNCH_LABELS,
  STATUS_LABELS,
  type AttendanceLogRecord,
  type DeviceRecord,
} from '@shared/types';
import { deskApi } from '../api/client';
import { Badge } from '../components/Badge';

export function AttendancePage({
  devices,
  refreshSignal,
  busyAction,
  onPushUnsynced,
  onNotify,
}: {
  devices: DeviceRecord[];
  refreshSignal: number;
  busyAction: string | null;
  onPushUnsynced: () => void;
  onNotify: (tone: 'success' | 'error' | 'info', text: string) => void;
}) {
  const [search, setSearch] = useState('');
  const [deviceId, setDeviceId] = useState<string>('');
  const [punch, setPunch] = useState<string>('');
  const [synced, setSynced] = useState<'all' | 'synced' | 'unsynced'>('all');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [page, setPage] = useState(1);

  const [items, setItems] = useState<AttendanceLogRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await deskApi.queryAttendance({
        search: search || undefined,
        device_id: deviceId ? Number(deviceId) : undefined,
        punch: punch !== '' ? Number(punch) : '',
        synced,
        from: fromDate ? `${fromDate} 00:00:00` : undefined,
        to: toDate ? `${toDate} 23:59:59` : undefined,
        page,
        perPage: 50,
      });
      setItems(res.items);
      setTotal(res.total);
      setTotalPages(res.totalPages);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to load attendance ledger');
    } finally {
      setLoading(false);
    }
  }, [search, deviceId, punch, synced, fromDate, toDate, page, onNotify]);

  useEffect(() => {
    void load();
  }, [load, refreshSignal]);

  const handleExportCsv = async () => {
    setExporting(true);
    try {
      await deskApi.downloadAttendanceCsv({
        search: search || undefined,
        device_id: deviceId ? Number(deviceId) : undefined,
        punch: punch !== '' ? Number(punch) : '',
        synced,
        from: fromDate ? `${fromDate} 00:00:00` : undefined,
        to: toDate ? `${toDate} 23:59:59` : undefined,
      });
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to export CSV');
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Filter Toolbar */}
      <section className="panel p-4">
        <div className="grid grid-cols-1 gap-3 md:grid-cols-6">
          <div className="relative md:col-span-2">
            <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-[#8FA0B2]" />
            <input
              type="text"
              className="field-input !pl-9"
              placeholder="Search name, badge ID, serial..."
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
            />
          </div>

          <select
            className="field-input"
            value={deviceId}
            onChange={(e) => {
              setDeviceId(e.target.value);
              setPage(1);
            }}
          >
            <option value="">All terminals</option>
            {devices.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>

          <select
            className="field-input"
            value={punch}
            onChange={(e) => {
              setPunch(e.target.value);
              setPage(1);
            }}
          >
            <option value="">All punch types</option>
            {Object.entries(PUNCH_LABELS).map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>

          <select
            className="field-input"
            value={synced}
            onChange={(e) => {
              setSynced(e.target.value as 'all' | 'synced' | 'unsynced');
              setPage(1);
            }}
          >
            <option value="all">All sync states</option>
            <option value="unsynced">Pending upload</option>
            <option value="synced">Synced to Hajiri</option>
          </select>

          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => void handleExportCsv()}
              disabled={exporting}
              className="btn-secondary !text-xs"
            >
              <Download className="h-3.5 w-3.5" />
              {exporting ? 'Exporting...' : 'Export CSV'}
            </button>
          </div>
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-[#EEF2F6] pt-3">
          <div className="flex flex-wrap items-center gap-2 text-xs text-[#556677]">
            <span>Date range:</span>
            <input
              type="date"
              className="field-input !w-auto !py-1 !text-xs font-tabular"
              value={fromDate}
              onChange={(e) => {
                setFromDate(e.target.value);
                setPage(1);
              }}
            />
            <span>to</span>
            <input
              type="date"
              className="field-input !w-auto !py-1 !text-xs font-tabular"
              value={toDate}
              onChange={(e) => {
                setToDate(e.target.value);
                setPage(1);
              }}
            />
            {(search || deviceId || punch || synced !== 'all' || fromDate || toDate) && (
              <button
                type="button"
                onClick={() => {
                  setSearch('');
                  setDeviceId('');
                  setPunch('');
                  setSynced('all');
                  setFromDate('');
                  setToDate('');
                  setPage(1);
                }}
                className="text-[#0E7490] hover:underline"
              >
                Reset filters
              </button>
            )}
          </div>

          <div className="flex items-center gap-3">
            <span className="font-tabular text-xs text-[#556677]">{total} records</span>
            <button
              type="button"
              onClick={onPushUnsynced}
              disabled={Boolean(busyAction)}
              className="btn-secondary !py-1 !text-xs"
            >
              <ArrowUpFromLine className="h-3.5 w-3.5" />
              Push pending to Hajiri
            </button>
          </div>
        </div>
      </section>

      {/* Records Table */}
      <section className="panel overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-[#DDE3EA] bg-[#F7F9FB] text-xs font-medium text-[#556677]">
              <tr>
                <th className="px-4 py-2.5">Timestamp</th>
                <th className="px-4 py-2.5">Badge ID</th>
                <th className="px-4 py-2.5">Employee</th>
                <th className="px-4 py-2.5">Punch type</th>
                <th className="px-4 py-2.5">Verification</th>
                <th className="px-4 py-2.5">Terminal</th>
                <th className="px-4 py-2.5 text-right">Hajiri status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#EEF2F6]">
              {loading && items.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-10 text-center text-xs text-[#556677]">
                    Loading attendance ledger...
                  </td>
                </tr>
              ) : items.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-10 text-center text-xs text-[#556677]">
                    No attendance records match the current filters.
                  </td>
                </tr>
              ) : (
                items.map((rec) => (
                  <tr key={rec.id} className="hover:bg-[#FAFBFD]">
                    <td className="font-tabular whitespace-nowrap px-4 py-2.5 text-xs text-[#14212E]">
                      {rec.timestamp}
                    </td>
                    <td className="font-tabular px-4 py-2.5 text-xs font-medium text-[#14212E]">
                      #{rec.user_id}
                    </td>
                    <td className="px-4 py-2.5 text-sm font-medium text-[#14212E]">
                      {rec.user_name || (
                        <span className="font-normal text-[#B45309]">Unmapped employee</span>
                      )}
                    </td>
                    <td className="px-4 py-2.5">
                      <Badge
                        tone={
                          rec.punch === 0
                            ? 'emerald'
                            : rec.punch === 1
                            ? 'teal'
                            : rec.punch === 10
                            ? 'amber'
                            : 'neutral'
                        }
                      >
                        {PUNCH_LABELS[rec.punch] ?? `Punch ${rec.punch}`}
                      </Badge>
                    </td>
                    <td className="px-4 py-2.5 text-xs text-[#556677]">
                      {STATUS_LABELS[rec.status] ?? `Mode ${rec.status}`}
                    </td>
                    <td className="px-4 py-2.5 text-xs text-[#556677]">
                      <div>{rec.device_name || '—'}</div>
                      {rec.device_serial && (
                        <div className="font-tabular text-[11px] text-[#8FA0B2]">
                          {rec.device_serial}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      {rec.synced ? (
                        <span
                          className="inline-flex items-center gap-1 text-xs font-medium text-[#15803D]"
                          title={rec.synced_at ? `Synced at ${rec.synced_at}` : undefined}
                        >
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          Synced
                        </span>
                      ) : (
                        <Badge tone="amber" dot>
                          Pending
                        </Badge>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        <div className="flex items-center justify-between border-t border-[#DDE3EA] px-4 py-3 text-xs text-[#556677]">
          <span className="font-tabular">
            Page {page} of {totalPages}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={page <= 1}
              className="btn-secondary !px-2.5 !py-1 !text-xs"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
              Previous
            </button>
            <button
              type="button"
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              disabled={page >= totalPages}
              className="btn-secondary !px-2.5 !py-1 !text-xs"
            >
              Next
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
