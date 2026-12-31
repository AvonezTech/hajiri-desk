import React, { useCallback, useEffect, useState } from 'react';
import {
  ClipboardList,
  Cpu,
  History,
  LayoutDashboard,
  RefreshCw,
  Settings,
  Users,
  CheckCircle2,
  AlertCircle,
  Info,
  X,
} from 'lucide-react';
import type {
  AttendanceLogRecord,
  AuthStatusInfo,
  DeviceRecord,
  HajiriHealthResponse,
  OverviewStats,
  SyncEvent,
} from '@shared/types';
import { deskApi } from './api/client';
import { Badge } from './components/Badge';
import { OverviewPage } from './pages/OverviewPage';
import { TerminalsPage } from './pages/TerminalsPage';
import { AttendancePage } from './pages/AttendancePage';
import { EmployeesPage } from './pages/EmployeesPage';
import { SyncHistoryPage } from './pages/SyncHistoryPage';
import { SettingsPage } from './pages/SettingsPage';
import { SetupPage } from './pages/SetupPage';

type NavTab = 'overview' | 'terminals' | 'attendance' | 'employees' | 'history' | 'settings';

interface Toast {
  id: number;
  tone: 'success' | 'error' | 'info';
  text: string;
}

const NAV_ITEMS: Array<{ id: NavTab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard },
  { id: 'terminals', label: 'Terminals', icon: Cpu },
  { id: 'attendance', label: 'Attendance log', icon: ClipboardList },
  { id: 'employees', label: 'Employees', icon: Users },
  { id: 'history', label: 'Sync history', icon: History },
  { id: 'settings', label: 'Settings', icon: Settings },
];

const PAGE_TITLES: Record<NavTab, string> = {
  overview: 'Operations overview',
  terminals: 'ZKTeco terminals',
  attendance: 'Attendance record ledger',
  employees: 'Employees and biometrics',
  history: 'Synchronization history',
  settings: 'Connection and sync settings',
};

let toastSequence = 0;

export function App() {
  const [auth, setAuth] = useState<AuthStatusInfo | null>(null);
  const [authMode, setAuthMode] = useState<'login' | 'recover'>('login');
  const [recoveryMethod, setRecoveryMethod] = useState<'recovery-key' | 'pairing-code'>('recovery-key');
  const [recoverySecret, setRecoverySecret] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [setupRecoveryKey, setSetupRecoveryKey] = useState('');
  const [needsConnectionSetup, setNeedsConnectionSetup] = useState<boolean | null>(null);
  const [password, setPassword] = useState('');
  const [authError, setAuthError] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [activeTab, setActiveTab] = useState<NavTab>('overview');
  const [stats, setStats] = useState<OverviewStats | null>(null);
  const [dbPath, setDbPath] = useState<string | null>(null);
  const [devices, setDevices] = useState<DeviceRecord[]>([]);
  const [liveDeviceIds, setLiveDeviceIds] = useState<number[]>([]);
  const [reconnectingDeviceIds, setReconnectingDeviceIds] = useState<number[]>([]);
  const [recentAttendance, setRecentAttendance] = useState<AttendanceLogRecord[]>([]);
  const [health, setHealth] = useState<HajiriHealthResponse | null>(null);
  const [liveEvents, setLiveEvents] = useState<SyncEvent[]>([]);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [toast, setToast] = useState<Toast | null>(null);

  const notify = useCallback((tone: Toast['tone'], text: string) => {
    const id = ++toastSequence;
    setToast({ id, tone, text });
    window.setTimeout(() => {
      setToast((curr) => (curr?.id === id ? null : curr));
    }, 5200);
  }, []);

  useEffect(() => {
    void deskApi.authStatus().then((res) => setAuth(res.data)).catch((err) => setAuthError(err instanceof Error ? err.message : String(err)));
  }, []);

  const submitAuth = async (event: React.FormEvent) => {
    event.preventDefault();
    setAuthBusy(true);
    setAuthError('');
    try {
      if (authMode === 'recover') {
        if (password !== confirmPassword) throw new Error('Passwords do not match.');
        await deskApi.authRecover(recoveryMethod, recoverySecret, password);
      } else if (auth?.setupRequired) {
        if (password !== confirmPassword) throw new Error('Passwords do not match.');
        const result = await deskApi.authSetup(password);
        setSetupRecoveryKey(result.data?.recoveryKey || '');
      } else {
        await deskApi.authLogin(password);
      }
      setPassword('');
      setConfirmPassword('');
      setRecoverySecret('');
      const status = await deskApi.authStatus();
      setAuth(status.data);
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : String(error));
    } finally {
      setAuthBusy(false);
    }
  };

  useEffect(() => deskApi.subscribeUnauthorized(() => {
    setAuth((previous) => previous ? { ...previous, authenticated: false } : previous);
    setAuthError('Your session expired. Sign in again.');
  }), []);

  useEffect(() => {
    if (!auth?.authenticated || !window.hajiriDesk?.onTraySync) return;
    return window.hajiriDesk.onTraySync(() => { void handleSyncAll(); });
  }, [auth?.authenticated]);

  const refreshCore = useCallback(async () => {
    try {
      const [statusRes, devRes, attRes] = await Promise.all([
        deskApi.getStatus(),
        deskApi.listDevices(),
        deskApi.queryAttendance({ page: 1, perPage: 12 }),
      ]);
      setStats(statusRes.data);
      setDbPath(statusRes.dbPath);
      setLiveDeviceIds(devRes.liveDeviceIds);
      setReconnectingDeviceIds(devRes.reconnectingDeviceIds ?? []);
      setDevices(devRes.data);
      setRecentAttendance(attRes.items);
      setRefreshSignal((s) => s + 1);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Unable to reach local Express backend');
    }
  }, [notify]);

  const refreshHealth = useCallback(async () => {
    try {
      const res = await deskApi.testHajiri();
      setHealth(res.data);
    } catch {
      setHealth({ ok: false, latencyMs: 0, error: 'Local server unavailable' });
    }
  }, []);

  useEffect(() => {
    if (!auth?.authenticated) return;
    void refreshCore();
    void refreshHealth();
    const interval = window.setInterval(() => {
      void refreshCore();
    }, 20000);
    return () => window.clearInterval(interval);
  }, [auth?.authenticated, refreshCore, refreshHealth]);

  useEffect(() => {
    if (!auth?.authenticated) {
      setNeedsConnectionSetup(null);
      return;
    }
    let active = true;
    void deskApi.getSettings()
      .then((response) => {
        if (active) setNeedsConnectionSetup(!response.data.hajiriApiKey && !response.data.setupSkipped);
      })
      .catch((error) => {
        if (active) {
          setNeedsConnectionSetup(false);
          notify('error', error instanceof Error ? error.message : String(error));
        }
      });
    return () => { active = false; };
  }, [auth?.authenticated, notify]);

  useEffect(() => {
    if (!auth?.authenticated) return;
    const unsubscribe = deskApi.subscribeEvents((ev) => {
      setLiveEvents((prev) => [ev, ...prev].slice(0, 60));
      if (
        ev.type === 'sync:complete' ||
        ev.type === 'sync:error' ||
        ev.type === 'punch:live' ||
        ev.type === 'live:status'
      ) {
        void refreshCore();
      }
    });
    return unsubscribe;
  }, [auth?.authenticated, refreshCore]);

  const handleSyncAll = async () => {
    setBusyAction('sync-all');
    try {
      const res = await deskApi.syncAll();
      const succeeded = res.data.filter((r) => r.status === 'success').length;
      const failed = res.data.filter((r) => r.status === 'failed').length;
      if (res.data.length === 0) {
        notify('info', 'No active terminals found to sync.');
      } else if (failed > 0) {
        notify('error', `Synced ${succeeded}/${res.data.length} terminals (${failed} failed). Check Sync history.`);
      } else {
        notify('success', `Completed incremental sync across ${succeeded} terminal(s).`);
      }
      await Promise.all([refreshCore(), refreshHealth()]);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSyncDevice = async (id: number, pullOnly = false) => {
    setBusyAction(`sync-${id}`);
    try {
      const res = await deskApi.syncDevice(id, pullOnly);
      if (res.data.status === 'failed') {
        notify('error', res.data.message);
      } else if (res.data.status === 'partial') {
        notify('info', res.data.message);
      } else {
        notify('success', res.data.message);
      }
      await Promise.all([refreshCore(), refreshHealth()]);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handlePushUnsynced = async () => {
    setBusyAction('push-unsynced');
    try {
      const res = await deskApi.pushUnsynced();
      const { pushedPunches, skippedPunches, remainingPunches, unknownUsers } = res.data;
      notify(
        remainingPunches > 0 ? 'error' : 'success',
        remainingPunches > 0
          ? `${remainingPunches} punch(es) still pending. Hajiri rejected badge ID(s): ${unknownUsers.length ? unknownUsers.join(', ') : 'check Sync history for the server response'}. Check the employee’s HRMS membership and allowed attendance method. ${pushedPunches} uploaded, ${skippedPunches} skipped by server.`
          : `Uploaded ${pushedPunches} attendance record(s) to Hajiri (${skippedPunches} skipped by server).`
      );
      await Promise.all([refreshCore(), refreshHealth()]);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handlePullDirectory = async () => {
    setBusyAction('pull-dir');
    try {
      const res = await deskApi.pullDirectoryFromHajiri();
      notify(
        'success',
        `Pulled ${res.data.users} employee(s) and ${res.data.fingerprints} fingerprint template(s) from Hajiri.`
      );
      await refreshCore();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  if (!auth?.authenticated || setupRecoveryKey) {
    return <div className="flex h-full items-center justify-center bg-[#F3F5F7] p-6">
      {setupRecoveryKey ? <div className="panel w-full max-w-md space-y-4 p-7">
        <img src="./avonez.svg" alt="Avonez" className="h-10 w-auto" />
        <h1 className="text-xl font-semibold">Save your recovery key</h1>
        <p className="text-sm">This key is shown once. Store it somewhere safe to reset a forgotten Desk password.</p>
        <code className="block rounded bg-slate-100 p-3 text-center text-lg select-all">{setupRecoveryKey}</code>
        <button type="button" className="btn-secondary" onClick={() => { const blob = new Blob([setupRecoveryKey + '\n'], { type: 'text/plain' }); const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'hajiri-desk-recovery-key.txt'; a.click(); URL.revokeObjectURL(a.href); }}>Download key</button>
        <button type="button" className="btn-primary w-full justify-center" onClick={() => setSetupRecoveryKey('')}>I saved my key</button>
      </div> : <form onSubmit={(event) => void submitAuth(event)} className="panel w-full max-w-sm space-y-4 p-7">
        <img src="./avonez.svg" alt="Avonez" className="h-10 w-auto" />
        <h1 className="text-xl font-semibold text-[#14212E]">{auth?.setupRequired ? 'Set up Hajiri-Desk' : 'Hajiri-Desk'}</h1>
        <p className="text-sm text-[#556677]">{auth?.setupRequired ? 'Create a password for this office computer (at least 12 characters).' : authMode === 'recover' ? 'Reset your Desk password.' : 'Enter the password for this office computer.'}</p>
        {authMode === 'recover' && !auth?.setupRequired && <><select className="field-input w-full" value={recoveryMethod} onChange={(e) => setRecoveryMethod(e.target.value as 'recovery-key' | 'pairing-code')}><option value="recovery-key" disabled={!auth?.recoveryMethods.recoveryKey}>Recovery key</option><option value="pairing-code" disabled={!auth?.recoveryMethods.pairingCode}>Pairing code / API key</option></select><input className="field-input w-full" value={recoverySecret} onChange={(e) => setRecoverySecret(e.target.value)} placeholder="Recovery key or pairing code" required /></>}
        <input className="field-input w-full" type="password" autoComplete={auth?.setupRequired || authMode === 'recover' ? 'new-password' : 'current-password'} value={password} onChange={(event) => setPassword(event.target.value)} placeholder={auth?.setupRequired || authMode === 'recover' ? 'New Desk password' : 'Desk password'} required />
        {(auth?.setupRequired || authMode === 'recover') && <input className="field-input w-full" type="password" autoComplete="new-password" value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} placeholder="Confirm new password" required />}
        {authMode === 'login' && auth?.passwordHint && <p className="text-xs text-[#556677]">Hint: {auth.passwordHint}</p>}
        {authError && <p className="text-sm text-red-700">{authError}</p>}
        <button className="btn-primary w-full justify-center" disabled={authBusy || !auth}>{authBusy ? 'Please wait...' : auth?.setupRequired ? 'Set password' : authMode === 'recover' ? 'Reset password' : 'Sign in'}</button>
        {!auth?.setupRequired && <button type="button" className="text-sm text-blue-700" onClick={() => { setAuthMode(authMode === 'login' ? 'recover' : 'login'); setAuthError(''); }}>{authMode === 'login' ? 'Forgot password?' : 'Back to sign in'}</button>}
        {authMode === 'recover' && <p className="text-xs text-[#556677]">If recovery is unavailable, run <code>hajiri-desk reset-password</code> on this computer.</p>}
      </form>}
    </div>;
  }

  if (needsConnectionSetup === null) {
    return <div className="flex h-full items-center justify-center bg-[#F3F5F7] text-sm text-[#556677]">Loading Desk setup...</div>;
  }

  if (needsConnectionSetup) {
    return <SetupPage onComplete={async () => {
      setNeedsConnectionSetup(false);
      await Promise.all([refreshCore(), refreshHealth()]);
    }} />;
  }

  return (
    <div className="flex h-full overflow-hidden bg-[#F3F5F7]">
      {/* Left Navigation Rail */}
      <aside className="flex w-[232px] shrink-0 flex-col border-r border-[#DDE3EA] bg-[#FFFFFF]">
        <div className="flex items-center gap-2.5 border-b border-[#DDE3EA] px-4 py-4">
          <img
            src="./avonez.svg"
            alt="Avonez"
            className="h-8 w-auto shrink-0 object-contain"
          />
          <div>
            <div className="text-sm font-bold tracking-tight text-[#14212E]">Hajiri-Desk</div>
            <div className="text-[11px] text-[#556677]">Biometric attendance console</div>
          </div>
        </div>

        <nav className="flex-1 space-y-1 p-3">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            const badgeCount =
              item.id === 'attendance' && (stats?.unsyncedAttendance ?? 0) > 0
                ? stats!.unsyncedAttendance
                : item.id === 'terminals' && liveDeviceIds.length > 0
                ? liveDeviceIds.length
                : null;

            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`flex w-full items-center justify-between rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                  active
                    ? 'bg-[#ECFEFF] text-[#0E7490]'
                    : 'text-[#3B4B5C] hover:bg-[#F3F5F7] hover:text-[#14212E]'
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Icon className={`h-4 w-4 ${active ? 'text-[#0E7490]' : 'text-[#64748B]'}`} />
                  {item.label}
                </span>
                {badgeCount !== null && (
                  <span
                    className={`font-tabular rounded-full px-1.5 py-0.5 text-[11px] font-semibold ${
                      item.id === 'attendance'
                        ? 'bg-[#FEF3C7] text-[#B45309]'
                        : 'bg-[#CFFAFE] text-[#0E7490]'
                    }`}
                  >
                    {badgeCount}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="border-t border-[#DDE3EA] p-3.5 text-xs">
          <div className="flex items-center justify-between">
            <span className="text-[#556677]">Hajiri server</span>
            {health?.ok ? (
              <Badge tone="emerald" dot>
                Online
              </Badge>
            ) : (
              <Badge tone="crimson" dot>
                Offline
              </Badge>
            )}
          </div>
          <div className="mt-2 flex items-center justify-between text-[#556677]">
            <span>Scheduler</span>
            <span className="font-tabular font-medium text-[#14212E]">
              {stats?.autoSyncEnabled ? `Every ${stats.autoSyncIntervalMinutes}m` : 'Manual'}
            </span>
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Persistent Top Command Bar */}
        <header className="flex h-14 shrink-0 items-center justify-between border-b border-[#DDE3EA] bg-[#FFFFFF] px-6">
          <div className="flex items-center gap-3">
            <h1 className="text-base font-semibold text-[#14212E]">{PAGE_TITLES[activeTab]}</h1>
            {stats?.isSyncing && (
              <Badge tone="teal" dot>
                Sync in progress
              </Badge>
            )}
          </div>

          <div className="flex items-center gap-2.5">
            <button type="button" className="btn-secondary" onClick={() => void deskApi.authLogout().then(() => setAuth((prev) => prev ? { ...prev, authenticated: false } : prev))}>Sign out</button>
            <button
              type="button"
              onClick={handleSyncAll}
              disabled={Boolean(busyAction) || Boolean(stats?.isSyncing)}
              className="btn-primary"
            >
              <RefreshCw
                className={`h-4 w-4 ${
                  busyAction === 'sync-all' || stats?.isSyncing ? 'animate-spin' : ''
                }`}
              />
              Sync all terminals
            </button>
          </div>
        </header>

        {/* Scrollable Workspace */}
        <main className="flex-1 overflow-y-auto px-6 py-5">
          {activeTab === 'overview' && (
            <OverviewPage
              stats={stats}
              health={health}
              devices={devices}
              recentAttendance={recentAttendance}
              liveEvents={liveEvents}
              liveDeviceIds={liveDeviceIds}
              busyAction={busyAction}
              onSyncAll={() => void handleSyncAll()}
              onPushUnsynced={() => void handlePushUnsynced()}
              onPullDirectory={() => void handlePullDirectory()}
              onOpenTerminals={() => setActiveTab('terminals')}
              onOpenAttendance={() => setActiveTab('attendance')}
              onSyncDevice={(id) => void handleSyncDevice(id)}
            />
          )}

          {activeTab === 'terminals' && (
            <TerminalsPage
              devices={devices}
              liveDeviceIds={liveDeviceIds}
              reconnectingDeviceIds={reconnectingDeviceIds}
              busyAction={busyAction}
              onRefresh={refreshCore}
              onNotify={notify}
              onSyncDevice={handleSyncDevice}
            />
          )}

          {activeTab === 'attendance' && (
            <AttendancePage
              devices={devices}
              refreshSignal={refreshSignal}
              busyAction={busyAction}
              onPushUnsynced={() => void handlePushUnsynced()}
              onNotify={notify}
            />
          )}

          {activeTab === 'employees' && (
            <EmployeesPage
              refreshSignal={refreshSignal}
              busyAction={busyAction}
              onPullDirectory={() => void handlePullDirectory()}
              onNotify={notify}
            />
          )}

          {activeTab === 'history' && (
            <SyncHistoryPage refreshSignal={refreshSignal} onNotify={notify} />
          )}

          {activeTab === 'settings' && (
            <SettingsPage
              dbPath={dbPath}
              onSaved={async () => {
                await Promise.all([refreshCore(), refreshHealth()]);
              }}
              onNotify={notify}
            />
          )}
        </main>
      </div>

      {/* Transient Notification Toast */}
      {toast && (
        <div className="fixed bottom-5 right-5 z-50 max-w-md">
          <div
            className={`flex items-start gap-2.5 rounded-lg border px-4 py-3 text-sm shadow-lg ${
              toast.tone === 'success'
                ? 'border-[#BBF7D0] bg-[#F0FDF4] text-[#15803D]'
                : toast.tone === 'error'
                ? 'border-[#FECACA] bg-[#FEF2F2] text-[#B91C1C]'
                : 'border-[#BAE6FD] bg-[#ECFEFF] text-[#0E7490]'
            }`}
          >
            {toast.tone === 'success' ? (
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
            ) : toast.tone === 'error' ? (
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            ) : (
              <Info className="mt-0.5 h-4 w-4 shrink-0" />
            )}
            <span className="flex-1 leading-snug">{toast.text}</span>
            <button
              type="button"
              onClick={() => setToast(null)}
              className="opacity-70 hover:opacity-100"
              aria-label="Dismiss notification"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
