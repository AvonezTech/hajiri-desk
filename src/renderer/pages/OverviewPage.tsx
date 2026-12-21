import React from 'react';
import {
  Activity,
  ArrowUpFromLine,
  CheckCircle2,
  Clock,
  Cpu,
  Download,
  Radio,
  RefreshCw,
  Server,
  AlertTriangle,
} from 'lucide-react';
import {
  PUNCH_LABELS,
  STATUS_LABELS,
  type AttendanceLogRecord,
  type DeviceRecord,
  type HajiriHealthResponse,
  type OverviewStats,
  type SyncEvent,
} from '@shared/types';
import { Badge } from '../components/Badge';

function formatRelative(iso: string | null): string {
  if (!iso) return 'Never';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const diffSec = Math.round((Date.now() - d.getTime()) / 1000);
  if (diffSec < 60) return `${Math.max(0, diffSec)}s ago`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return d.toLocaleDateString();
}

export function OverviewPage({
  stats,
  health,
  devices,
  recentAttendance,
  liveEvents,
  liveDeviceIds,
  busyAction,
  onSyncAll,
  onPushUnsynced,
  onPullDirectory,
  onOpenTerminals,
  onOpenAttendance,
  onSyncDevice,
}: {
  stats: OverviewStats | null;
  health: HajiriHealthResponse | null;
  devices: DeviceRecord[];
  recentAttendance: AttendanceLogRecord[];
  liveEvents: SyncEvent[];
  liveDeviceIds: number[];
  busyAction: string | null;
  onSyncAll: () => void;
  onPushUnsynced: () => void;
  onPullDirectory: () => void;
  onOpenTerminals: () => void;
  onOpenAttendance: () => void;
  onSyncDevice: (id: number) => void;
}) {
  const unsynced = stats?.unsyncedAttendance ?? 0;

  return (
    <div className="space-y-5">
      {/* Compact operational ledger strip */}
      <section className="panel overflow-hidden">
        <div className="grid grid-cols-2 divide-y divide-[#DDE3EA] lg:grid-cols-4 lg:divide-x lg:divide-y-0">
          <div className="p-4">
            <div className="flex items-center justify-between text-xs font-medium text-[#556677]">
              <span>Today&apos;s punches</span>
              <Activity className="h-3.5 w-3.5 text-[#0E7490]" />
            </div>
            <div className="mt-2 flex items-baseline gap-2">
              <span className="font-tabular text-2xl font-semibold text-[#14212E]">
                {stats?.todayAttendance ?? 0}
              </span>
              <span className="font-tabular text-xs text-[#556677]">
                / {stats?.totalAttendance ?? 0} staged
              </span>
            </div>
          </div>

          <div className="p-4">
            <div className="flex items-center justify-between text-xs font-medium text-[#556677]">
              <span>Pending Hajiri upload</span>
              <ArrowUpFromLine className="h-3.5 w-3.5 text-[#B45309]" />
            </div>
            <div className="mt-2 flex items-center justify-between gap-2">
              <span
                className={`font-tabular text-2xl font-semibold ${
                  unsynced > 0 ? 'text-[#B45309]' : 'text-[#15803D]'
                }`}
              >
                {unsynced}
              </span>
              {unsynced > 0 && (
                <button
                  type="button"
                  onClick={onPushUnsynced}
                  disabled={Boolean(busyAction)}
                  className="btn-secondary !px-2.5 !py-1 !text-xs"
                >
                  Upload now
                </button>
              )}
            </div>
          </div>

          <div className="p-4">
            <div className="flex items-center justify-between text-xs font-medium text-[#556677]">
              <span>Registered terminals</span>
              <Cpu className="h-3.5 w-3.5 text-[#556677]" />
            </div>
            <div className="mt-2 flex items-baseline gap-2">
              <span className="font-tabular text-2xl font-semibold text-[#14212E]">
                {stats?.activeDevices ?? 0}
              </span>
              <span className="text-xs text-[#556677]">
                active of {stats?.totalDevices ?? 0}
              </span>
              {liveDeviceIds.length > 0 && (
                <Badge tone="teal" dot>
                  {liveDeviceIds.length} live
                </Badge>
              )}
            </div>
          </div>

          <div className="p-4">
            <div className="flex items-center justify-between text-xs font-medium text-[#556677]">
              <span>Employee directory</span>
              <Server className="h-3.5 w-3.5 text-[#556677]" />
            </div>
            <div className="mt-2 flex items-center justify-between gap-2">
              <div className="flex items-baseline gap-2">
                <span className="font-tabular text-2xl font-semibold text-[#14212E]">
                  {stats?.totalUsers ?? 0}
                </span>
                <span className="font-tabular text-xs text-[#556677]">
                  {stats?.totalFingerprints ?? 0} templates
                </span>
              </div>
              <button
                type="button"
                onClick={onPullDirectory}
                disabled={Boolean(busyAction)}
                className="btn-secondary !px-2.5 !py-1 !text-xs"
                title="Fetch latest employees and templates from Hajiri"
              >
                <Download className="h-3.5 w-3.5" />
                Pull
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* Main split: Terminals operational list + Hajiri bridge & live feed */}
      <div className="grid grid-cols-1 gap-5 xl:grid-cols-12">
        {/* Left: Active Terminals */}
        <section className="panel xl:col-span-7">
          <div className="flex items-center justify-between border-b border-[#DDE3EA] px-4 py-3">
            <div>
              <h2 className="text-sm font-semibold text-[#14212E]">ZKTeco terminals</h2>
              <p className="text-xs text-[#556677]">
                Hardware endpoints polled over LAN TCP/UDP or monitored live
              </p>
            </div>
            <button type="button" onClick={onOpenTerminals} className="btn-secondary !py-1.5 !text-xs">
              Manage terminals
            </button>
          </div>

          {devices.length === 0 ? (
            <div className="p-8 text-center">
              <p className="text-sm font-medium text-[#14212E]">No terminals configured yet</p>
              <p className="mt-1 text-xs text-[#556677]">
                Add a ZKTeco K20 Pro by IP address, import terminals from Hajiri, or create a virtual simulator to test the pipeline.
              </p>
              <div className="mt-4 flex items-center justify-center gap-2">
                <button type="button" onClick={onOpenTerminals} className="btn-primary !text-xs">
                  Add terminal
                </button>
              </div>
            </div>
          ) : (
            <div className="divide-y divide-[#E7ECF2]">
              {devices.map((dev) => {
                const isLive = liveDeviceIds.includes(dev.id);
                const hasError = Boolean(dev.last_error);
                return (
                  <div
                    key={dev.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 hover:bg-[#FAFBFD]"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-semibold text-[#14212E]">
                          {dev.name}
                        </span>
                        {dev.is_simulated && <Badge tone="teal">Simulator</Badge>}
                        {isLive && (
                          <Badge tone="emerald" dot>
                            Live stream
                          </Badge>
                        )}
                        {!dev.is_active && <Badge tone="neutral">Paused</Badge>}
                        {hasError && (
                          <Badge tone="crimson" dot>
                            Error
                          </Badge>
                        )}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[#556677]">
                        <span className="font-tabular">
                          {dev.ip}:{dev.port}
                        </span>
                        {dev.serial_number && (
                          <span className="font-tabular">SN {dev.serial_number}</span>
                        )}
                        <span className="inline-flex items-center gap-1">
                          <Clock className="h-3 w-3" />
                          Synced {formatRelative(dev.last_synced_at)}
                        </span>
                      </div>
                      {hasError && (
                        <p className="mt-1 truncate text-xs text-[#B91C1C]" title={dev.last_error ?? ''}>
                          {dev.last_error}
                        </p>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={() => onSyncDevice(dev.id)}
                      disabled={Boolean(busyAction)}
                      className="btn-secondary !px-3 !py-1.5 !text-xs"
                    >
                      <RefreshCw
                        className={`h-3.5 w-3.5 ${
                          busyAction === `sync-${dev.id}` ? 'animate-spin' : ''
                        }`}
                      />
                      Sync
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Right: Hajiri API Link + Live Event Stream */}
        <section className="panel flex flex-col xl:col-span-5">
          <div className="border-b border-[#DDE3EA] px-4 py-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-[#14212E]">Hajiri server bridge</h2>
              {health?.ok ? (
                <Badge tone="emerald" dot>
                  Connected ({health.latencyMs}ms)
                </Badge>
              ) : (
                <Badge tone="crimson" dot>
                  Offline
                </Badge>
              )}
            </div>
            {health?.ok && health.counts ? (
              <div className="mt-2.5 grid grid-cols-3 gap-2 rounded-lg bg-[#F7F9FB] p-2.5 text-xs">
                <div>
                  <div className="text-[#556677]">Server users</div>
                  <div className="font-tabular mt-0.5 font-semibold text-[#14212E]">
                    {health.counts.users}
                  </div>
                </div>
                <div>
                  <div className="text-[#556677]">Templates</div>
                  <div className="font-tabular mt-0.5 font-semibold text-[#14212E]">
                    {health.counts.fingerprints}
                  </div>
                </div>
                <div>
                  <div className="text-[#556677]">Server logs</div>
                  <div className="font-tabular mt-0.5 font-semibold text-[#14212E]">
                    {health.counts.attendance_records}
                  </div>
                </div>
              </div>
            ) : (
              health?.error && (
                <div className="mt-2 flex items-start gap-2 rounded-lg border border-[#FECACA] bg-[#FEF2F2] p-2.5 text-xs text-[#B91C1C]">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{health.error}</span>
                </div>
              )
            )}
          </div>

          <div className="flex items-center justify-between border-b border-[#DDE3EA] px-4 py-2.5">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#14212E]">
              <Radio className="h-3.5 w-3.5 text-[#0E7490]" />
              Live activity stream
            </span>
            <span className="font-tabular text-xs text-[#556677]">
              {stats?.autoSyncEnabled
                ? `Auto every ${stats.autoSyncIntervalMinutes}m`
                : 'Manual sync'}
            </span>
          </div>

          <div className="max-h-64 flex-1 overflow-y-auto divide-y divide-[#EEF2F6]">
            {liveEvents.length === 0 ? (
              <div className="px-4 py-8 text-center text-xs text-[#556677]">
                Run a sync or enable Live Monitor on a terminal to watch real-time punches and upload events here.
              </div>
            ) : (
              liveEvents.slice(0, 14).map((ev, idx) => (
                <div key={`${ev.timestamp}-${idx}`} className="flex items-start gap-2.5 px-4 py-2.5 text-xs">
                  <span className="font-tabular shrink-0 text-[#556677]">
                    {new Date(ev.timestamp).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                      second: '2-digit',
                    })}
                  </span>
                  <span
                    className={
                      ev.type === 'sync:error'
                        ? 'text-[#B91C1C]'
                        : ev.type === 'punch:live'
                        ? 'font-medium text-[#0E7490]'
                        : 'text-[#14212E]'
                    }
                  >
                    {ev.message}
                  </span>
                </div>
              ))
            )}
          </div>
        </section>
      </div>

      {/* Recent Attendance Ledger */}
      <section className="panel overflow-hidden">
        <div className="flex items-center justify-between border-b border-[#DDE3EA] px-4 py-3">
          <div>
            <h2 className="text-sm font-semibold text-[#14212E]">Recent attendance records</h2>
            <p className="text-xs text-[#556677]">
              Latest punches staged in local SQLite and synchronized with Hajiri
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={onSyncAll} disabled={Boolean(busyAction)} className="btn-secondary !py-1.5 !text-xs">
              Refresh from devices
            </button>
            <button type="button" onClick={onOpenAttendance} className="btn-secondary !py-1.5 !text-xs">
              View full log
            </button>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-[#DDE3EA] bg-[#F7F9FB] text-xs font-medium text-[#556677]">
              <tr>
                <th className="px-4 py-2.5">Timestamp</th>
                <th className="px-4 py-2.5">Employee</th>
                <th className="px-4 py-2.5">Punch</th>
                <th className="px-4 py-2.5">Method</th>
                <th className="px-4 py-2.5">Terminal</th>
                <th className="px-4 py-2.5 text-right">Sync status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#EEF2F6]">
              {recentAttendance.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-8 text-center text-xs text-[#556677]">
                    No punches recorded locally yet. Connect a terminal and click Sync all terminals.
                  </td>
                </tr>
              ) : (
                recentAttendance.map((rec) => (
                  <tr key={rec.id} className="hover:bg-[#FAFBFD]">
                    <td className="font-tabular whitespace-nowrap px-4 py-2.5 text-xs text-[#14212E]">
                      {rec.timestamp}
                    </td>
                    <td className="px-4 py-2.5">
                      <span className="font-medium text-[#14212E]">
                        {rec.user_name || `Badge #${rec.user_id}`}
                      </span>
                      <span className="font-tabular ml-2 text-xs text-[#556677]">
                        #{rec.user_id}
                      </span>
                    </td>
                    <td className="px-4 py-2.5">
                      <Badge tone={rec.punch === 0 ? 'emerald' : rec.punch === 1 ? 'teal' : 'neutral'}>
                        {PUNCH_LABELS[rec.punch] ?? `Code ${rec.punch}`}
                      </Badge>
                    </td>
                    <td className="px-4 py-2.5 text-xs text-[#556677]">
                      {STATUS_LABELS[rec.status] ?? `Mode ${rec.status}`}
                    </td>
                    <td className="px-4 py-2.5 text-xs text-[#556677]">
                      {rec.device_name || rec.device_serial || 'Local'}
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      {rec.synced ? (
                        <span className="inline-flex items-center gap-1 text-xs font-medium text-[#15803D]">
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
      </section>
    </div>
  );
}
