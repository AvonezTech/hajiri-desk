import React, { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Clock, History, RefreshCw } from 'lucide-react';
import type { SyncRunLog } from '@shared/types';
import { deskApi } from '../api/client';
import { Badge } from '../components/Badge';

export function SyncHistoryPage({
  refreshSignal,
  onNotify,
}: {
  refreshSignal: number;
  onNotify: (tone: 'success' | 'error' | 'info', text: string) => void;
}) {
  const [logs, setLogs] = useState<SyncRunLog[]>([]);
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const res = await deskApi.listSyncLogs(80);
      setLogs(res.data);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to load sync history');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [refreshSignal]);

  const toneForStatus = (status: SyncRunLog['status']) => {
    if (status === 'success') return 'emerald' as const;
    if (status === 'partial') return 'amber' as const;
    if (status === 'failed') return 'crimson' as const;
    return 'teal' as const;
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <p className="text-sm text-[#556677]">
          Audit trail of manual, scheduled, and per-terminal synchronization cycles.
        </p>
        <button type="button" onClick={() => void load()} className="btn-secondary !text-xs">
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh log
        </button>
      </div>

      <section className="panel overflow-hidden">
        {logs.length === 0 ? (
          <div className="p-10 text-center text-xs text-[#556677]">
            <History className="mx-auto mb-2 h-8 w-8 text-[#B0BECB]" />
            No sync runs recorded yet. Trigger a sync from Overview or Terminals.
          </div>
        ) : (
          <div className="divide-y divide-[#E7ECF2]">
            {logs.map((log) => {
              const expanded = expandedId === log.id;
              return (
                <div key={log.id} className="hover:bg-[#FAFBFD]">
                  <button
                    type="button"
                    onClick={() => setExpandedId(expanded ? null : log.id)}
                    className="flex w-full items-center justify-between gap-4 px-4 py-3 text-left"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      {expanded ? (
                        <ChevronDown className="h-4 w-4 shrink-0 text-[#556677]" />
                      ) : (
                        <ChevronRight className="h-4 w-4 shrink-0 text-[#556677]" />
                      )}
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-semibold text-[#14212E]">
                            {log.device_name || 'Batch sync'}
                          </span>
                          <Badge tone={toneForStatus(log.status)} dot>
                            {log.status}
                          </Badge>
                          <Badge tone="neutral">{log.trigger}</Badge>
                          {log.clock_synced && <Badge tone="teal">Clock adjusted</Badge>}
                          {log.cleared_device_logs && (
                            <Badge tone="amber">Terminal logs cleared</Badge>
                          )}
                        </div>
                        <p className="mt-0.5 truncate text-xs text-[#556677]">{log.message}</p>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-4 text-right text-xs">
                      <div className="hidden sm:block">
                        <span className="font-tabular font-semibold text-[#14212E]">
                          +{log.pulled_punches}
                        </span>{' '}
                        <span className="text-[#556677]">pulled</span>
                        <span className="mx-1.5 text-[#CBD5E1]">|</span>
                        <span className="font-tabular font-semibold text-[#15803D]">
                          {log.pushed_punches}
                        </span>{' '}
                        <span className="text-[#556677]">uploaded</span>
                      </div>
                      <div className="font-tabular flex items-center gap-1 text-[#556677]">
                        <Clock className="h-3.5 w-3.5" />
                        {new Date(log.started_at).toLocaleString()}
                      </div>
                    </div>
                  </button>

                  {expanded && (
                    <div className="border-t border-[#EEF2F6] bg-[#F8FAFC] px-11 py-3 text-xs">
                      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
                        <div>
                          <div className="text-[#556677]">Pulled punches</div>
                          <div className="font-tabular font-semibold text-[#14212E]">
                            {log.pulled_punches}
                          </div>
                        </div>
                        <div>
                          <div className="text-[#556677]">Uploaded to Hajiri</div>
                          <div className="font-tabular font-semibold text-[#14212E]">
                            {log.pushed_punches}
                          </div>
                        </div>
                        <div>
                          <div className="text-[#556677]">Deduplicated</div>
                          <div className="font-tabular font-semibold text-[#14212E]">
                            {log.skipped_punches}
                          </div>
                        </div>
                        <div>
                          <div className="text-[#556677]">Templates pulled / pushed</div>
                          <div className="font-tabular font-semibold text-[#14212E]">
                            {log.pulled_fingerprints} / {log.pushed_fingerprints}
                          </div>
                        </div>
                        <div>
                          <div className="text-[#556677]">Users pushed to device</div>
                          <div className="font-tabular font-semibold text-[#14212E]">
                            {log.synced_users}
                          </div>
                        </div>
                      </div>

                      {log.details && (
                        <pre className="font-tabular mt-3 whitespace-pre-wrap rounded-lg border border-[#DDE3EA] bg-white p-3 text-[11px] leading-relaxed text-[#334155]">
                          {log.details}
                        </pre>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
