import React, { useEffect, useState } from 'react';
import { BookOpen, CheckCircle2, FolderOpen, Link2, Save, ShieldAlert, Wifi } from 'lucide-react';
import type { AppSettings, HajiriHealthResponse } from '@shared/types';
import { deskApi } from '../api/client';
import { Badge } from '../components/Badge';

export function SettingsPage({
  dbPath,
  onSaved,
  onNotify,
}: {
  dbPath: string | null;
  onSaved: () => Promise<void>;
  onNotify: (tone: 'success' | 'error' | 'info', text: string) => void;
}) {
  const [form, setForm] = useState<AppSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [pairingCode, setPairingCode] = useState('');
  const [pairing, setPairing] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [recoveryKey, setRecoveryKey] = useState('');
  const [recoveryInfo, setRecoveryInfo] = useState<{ hasRecoveryKey: boolean; recoveryCreatedAt: string | null } | null>(null);
  const [setupSummary, setSetupSummary] = useState<{
    devices: number;
    synced: number;
    users: number;
    fingerprints: number;
    organization: string;
    errors: string[];
  } | null>(null);
  const [testResult, setTestResult] = useState<HajiriHealthResponse | null>(null);

  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    deskApi.getRecoverySettings().then((res) => { if (active) setRecoveryInfo(res.data); }).catch(() => {});
    deskApi
      .getSettings()
      .then((res) => {
        if (active) {
          setForm(res.data);
          setLoadError(null);
        }
      })
      .catch((err) => {
        if (active) {
          const msg = err instanceof Error ? err.message : 'Unable to load settings';
          setLoadError(msg);
          onNotify('error', msg);
        }
      });
    return () => {
      active = false;
    };
  }, [onNotify]);

  if (!form) {
    return (
      <div className="panel p-8 text-sm text-[#556677]">
        {loadError ? `Failed to load settings: ${loadError}` : 'Loading settings...'}
      </div>
    );
  }

  const update = <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => {
    setForm((prev) => (prev ? { ...prev, [key]: value } : prev));
  };

  const handleTestConnection = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await deskApi.testHajiri({
        hajiriBaseUrl: form.hajiriBaseUrl,
        hajiriApiKey: form.hajiriApiKey,
        allowInsecureTls: form.allowInsecureTls,
      });
      setTestResult(res.data);
      if (res.data.ok) {
        onNotify('success', `Connected to ${res.data.service || 'Hajiri'} (${res.data.latencyMs}ms)`);
      } else {
        onNotify('error', res.data.error || 'Connection failed');
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await deskApi.updateSettings(form);
      await onSaved();
      onNotify('success', 'Settings saved and scheduler updated');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handlePair = async () => {
    if (!pairingCode.trim()) return;
    setPairing(true);
    setSetupSummary(null);
    try {
      const res = await deskApi.pairWithHajiri(pairingCode.trim(), true);
      setForm(res.data.settings);
      setTestResult(res.data.health);
      setPairingCode('');
      await onSaved();
      const failures = res.data.syncResults.filter((run) => run.status !== 'success');
      const errors = [...res.data.warnings, ...failures.map((run) => run.message)];
      const summary = {
        devices: res.data.syncResults.length,
        synced: res.data.syncResults.length - failures.length,
        users: res.data.directory.users,
        fingerprints: res.data.directory.fingerprints,
        organization: res.data.health.organization?.name || 'Hajiri',
        errors,
      };
      setSetupSummary(summary);
      onNotify(
        errors.length > 0 ? 'error' : summary.devices === 0 ? 'info' : 'success',
        errors.length > 0
          ? `Paired with Hajiri, but ${errors.length} setup issue(s) need attention below.`
          : summary.devices === 0
            ? 'Paired with Hajiri. No terminal is configured yet; check the LAN connection or add one.'
            : `Paired and synced ${summary.synced}/${summary.devices} terminal(s).`
      );
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setPairing(false);
    }
  };

  return (
    <form onSubmit={handleSave} className="max-w-3xl space-y-5">
      <section className="panel flex flex-wrap items-center justify-between gap-3 p-5">
        <div>
          <h2 className="text-sm font-semibold text-[#14212E]">API documentation</h2>
          <p className="mt-1 text-xs text-[#556677]">Browse local API endpoints, request fields, and examples.</p>
        </div>
        <a className="btn-secondary" href="/docs" target="_blank" rel="noopener noreferrer">
          <BookOpen className="h-4 w-4" /> Open API docs
        </a>
      </section>
      {/* Quick 1-Click Pairing from Hajiri Filament */}
      <section className="panel border-[#BAE6FD] bg-[#F8FDFF] p-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-1.5 text-sm font-semibold text-[#14212E]">
              <Link2 className="h-4 w-4 text-[#0E7490]" />
              Quick setup with Filament pairing code
            </h2>
            <p className="mt-0.5 text-xs text-[#556677]">
              Copy the pairing code or full command from Hajiri Filament (Dev → Devices → Connect Hajiri-Desk) and paste it here to configure the server, scan your LAN, and enable auto-sync.
            </p>
          </div>
          <Badge tone="teal">1-step</Badge>
        </div>

        <div className="mt-3 flex flex-col gap-2 sm:flex-row">
          <input
            type="text"
            className="field-input font-tabular flex-1 bg-white"
            placeholder="hajiridesk://setup?url=https%3A%2F%2Fhajiri.example.com&key=..."
            value={pairingCode}
            onChange={(e) => setPairingCode(e.target.value)}
          />
          <button
            type="button"
            onClick={() => void handlePair()}
            disabled={pairing || !pairingCode.trim()}
            className="btn-primary shrink-0"
          >
            <Link2 className="h-4 w-4" />
            {pairing ? 'Pairing & syncing...' : 'Pair & auto-setup'}
          </button>
        </div>
        {setupSummary && (
          <div className={`mt-3 rounded-lg border px-3.5 py-2.5 text-xs ${setupSummary.errors.length > 0
            ? 'border-[#FECACA] bg-[#FEF2F2] text-[#B91C1C]'
            : 'border-[#BBF7D0] bg-[#F0FDF4] text-[#15803D]'}`}>
            <p>{setupSummary.organization}: {setupSummary.synced}/{setupSummary.devices} terminals synced · {setupSummary.users} employees · {setupSummary.fingerprints} fingerprints imported</p>
            {setupSummary.errors.map((error, index) => <p key={index} className="mt-1">{error}</p>)}
          </div>
        )}
      </section>

      <section className="panel space-y-3 p-5">
        <h2 className="text-sm font-semibold text-[#14212E]">Recover data after a reset</h2>
        <p className="text-xs text-[#556677]">Download the company directory, terminals, fingerprints, and attendance stored in Hajiri HRMS. Existing local records, including unsent punches, are kept.</p>
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" className="btn-secondary" onClick={() => void deskApi.downloadBackup().catch((error) => onNotify('error', error instanceof Error ? error.message : String(error)))}>Download local backup</button>
          <label className="btn-secondary cursor-pointer">Import local backup
            <input className="hidden" type="file" accept=".sqlite,.db,application/vnd.sqlite3" onChange={(event) => void (async () => {
              const file = event.target.files?.[0];
              if (!file) return;
              try {
                const result = await deskApi.importBackup(file);
                onNotify('success', `Imported ${result.data.attendance} attendance records from backup.`);
                await onSaved();
              } catch (error) { onNotify('error', error instanceof Error ? error.message : String(error)); }
              event.target.value = '';
            })()} />
          </label>
        </div>
        <p className="text-xs text-[#556677]">Keep the downloaded file in a safe place. It contains attendance, fingerprints, and the Hajiri connection key.</p>
        <button type="button" className="btn-secondary" disabled={restoring} onClick={() => void (async () => {
          setRestoring(true);
          try {
            const result = await deskApi.restoreFromHajiri();
            onNotify('success', `Recovered ${result.data.attendance} attendance records, ${result.data.users} employees, and ${result.data.devices} terminals.`);
            await onSaved();
          } catch (error) {
            onNotify('error', error instanceof Error ? error.message : String(error));
          } finally { setRestoring(false); }
        })()}>{restoring ? 'Recovering...' : 'Recover from Hajiri cloud'}</button>
      </section>

      <section className="panel space-y-3 p-5">
        <h2 className="text-sm font-semibold text-[#14212E]">Desk password</h2>
        <input className="field-input w-full" type="password" autoComplete="current-password" placeholder="Current password" value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} />
        <input className="field-input w-full" type="password" autoComplete="new-password" placeholder="New password (at least 12 characters)" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} />
        <button type="button" className="btn-secondary" onClick={() => void deskApi.changePassword(currentPassword, newPassword).then(() => { setCurrentPassword(''); setNewPassword(''); onNotify('success', 'Desk password changed.'); }).catch((error) => onNotify('error', error instanceof Error ? error.message : String(error)))}>Change password</button>
      </section>

      <section className="panel space-y-3 p-5">
        <h2 className="text-sm font-semibold text-[#14212E]">Forgot password settings</h2>
        <p className="text-xs text-[#556677]">Save an offline recovery key in a safe place. Generating a new key invalidates the old one.</p>
        <p className="text-xs">Recovery key: {recoveryInfo?.hasRecoveryKey ? `Active since ${recoveryInfo.recoveryCreatedAt || 'unknown'}` : 'None'}</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn-secondary" onClick={() => void deskApi.generateRecoveryKey(currentPassword).then((res) => { setRecoveryKey(res.data.recoveryKey); setRecoveryInfo(res.data); setCurrentPassword(''); onNotify('success', 'Recovery key generated. Save it now.'); }).catch((error) => onNotify('error', error instanceof Error ? error.message : String(error)))}>Generate or rotate key</button>
          {recoveryInfo?.hasRecoveryKey && <button type="button" className="btn-secondary" onClick={() => void deskApi.revokeRecoveryKey(currentPassword).then((res) => { setRecoveryKey(''); setRecoveryInfo(res.data); setCurrentPassword(''); onNotify('success', 'Recovery key disabled.'); }).catch((error) => onNotify('error', error instanceof Error ? error.message : String(error)))}>Disable key</button>}
        </div>
        <p className="text-xs text-[#556677]">Enter your current password in the Desk password field above before changing the key.</p>
        {recoveryKey && <div className="space-y-2 rounded bg-slate-100 p-3"><p className="text-xs">Shown once. Save this key now:</p><code className="block select-all text-base">{recoveryKey}</code><button type="button" className="btn-secondary" onClick={() => { const blob = new Blob([recoveryKey + '\n'], { type: 'text/plain' }); const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'hajiri-desk-recovery-key.txt'; a.click(); URL.revokeObjectURL(a.href); }}>Download key</button></div>}
        <label className="block text-xs font-medium text-[#556677]">Password hint</label>
        <input className="field-input w-full" maxLength={120} value={form.passwordHint} onChange={(e) => update('passwordHint', e.target.value)} placeholder="Optional hint (visible on sign in)" />
        <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={form.allowPairingCodeRecovery} onChange={(e) => update('allowPairingCodeRecovery', e.target.checked)} />Allow password reset with this organization’s pairing code or API key</label>
        <p className="text-xs text-[#556677]">Save settings below to apply the hint and pairing option.</p>
      </section>

      {/* Hajiri Server Connection */}
      <section className="panel p-5">
        <div className="flex items-center justify-between border-b border-[#EEF2F6] pb-3">
          <div>
            <h2 className="text-sm font-semibold text-[#14212E]">Hajiri Laravel API connection</h2>
            <p className="text-xs text-[#556677]">
              Configure the Hajiri HRMS endpoint and optional API key (`HAJIRI_API_KEY` in Laravel `.env`)
            </p>
          </div>
          <button
            type="button"
            onClick={handleTestConnection}
            disabled={testing}
            className="btn-secondary !text-xs"
          >
            <Wifi className="h-3.5 w-3.5" />
            {testing ? 'Testing...' : 'Test connection'}
          </button>
        </div>

        <div className="mt-4 space-y-4">
          <div>
            <label className="mb-1 block text-xs font-medium text-[#556677]">Hajiri Base URL</label>
            <input
              type="url"
              className="field-input font-tabular"
              placeholder="https://hajiri.test"
              value={form.hajiriBaseUrl}
              onChange={(e) => update('hajiriBaseUrl', e.target.value)}
              required
            />
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-[#556677]">
              API Key / Sanctum Bearer Token (optional for local dev)
            </label>
            <input
              type="password"
              className="field-input font-tabular"
              placeholder="Paste HAJIRI_API_KEY or Sanctum token"
              value={form.hajiriApiKey}
              onChange={(e) => update('hajiriApiKey', e.target.value)}
            />
          </div>

          <label className="flex items-center gap-2.5 text-sm text-[#14212E]">
            <input
              type="checkbox"
              className="h-4 w-4 rounded accent-[#0E7490]"
              checked={form.allowInsecureTls}
              onChange={(e) => update('allowInsecureTls', e.target.checked)}
            />
            <span>Allow self-signed local HTTPS certificates (e.g. Lerd `*.test` domains)</span>
          </label>

          {testResult && (
            <div
              className={`rounded-lg border px-3.5 py-2.5 text-xs ${
                testResult.ok
                  ? 'border-[#BBF7D0] bg-[#F0FDF4] text-[#15803D]'
                  : 'border-[#FECACA] bg-[#FEF2F2] text-[#B91C1C]'
              }`}
            >
              {testResult.ok ? (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-medium">
                    <CheckCircle2 className="h-4 w-4" />
                    Connected to {testResult.organization?.name || testResult.service || 'Hajiri'} in {testResult.latencyMs}ms
                  </span>
                  {testResult.counts && (
                    <span className="font-tabular">
                      {testResult.counts.devices} devices · {testResult.counts.users} users ·{' '}
                      {testResult.counts.attendance_records} logs
                    </span>
                  )}
                </div>
              ) : (
                <span>{testResult.error}</span>
              )}
              {testResult.ok && testResult.organization === null && (
                <p className="mt-1 text-[#B91C1C]">This connection is not scoped to an organization. Pair using the code from your Filament organization before syncing.</p>
              )}
            </div>
          )}
        </div>
      </section>

      {/* Auto-sync & Safety Policy */}
      <section className="panel p-5">
        <div className="border-b border-[#EEF2F6] pb-3">
          <h2 className="text-sm font-semibold text-[#14212E]">Safe incremental sync policy</h2>
          <p className="text-xs text-[#556677]">
            Unlike legacy full-device wipes, Hajiri-Desk stages punches locally first and updates terminal records incrementally.
          </p>
        </div>

        <div className="mt-4 space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#DDE3EA] bg-[#F8FAFC] p-3">
            <label className="flex items-center gap-2.5 text-sm font-medium text-[#14212E]">
              <input
                type="checkbox"
                className="h-4 w-4 rounded accent-[#0E7490]"
                checked={form.autoSyncEnabled}
                onChange={(e) => update('autoSyncEnabled', e.target.checked)}
              />
              <span>Run background scheduled sync automatically</span>
            </label>
            <div className="flex items-center gap-2 text-xs text-[#556677]">
              <span>Every</span>
              <input
                type="number"
                className="field-input !w-20 !py-1 text-center font-tabular"
                min={1}
                max={1440}
                value={form.autoSyncIntervalMinutes}
                onChange={(e) => update('autoSyncIntervalMinutes', Math.max(1, Number(e.target.value)))}
              />
              <span>minutes</span>
            </div>
          </div>

          <label className="flex items-center gap-2.5 text-sm text-[#14212E]">
            <input
              type="checkbox"
              className="h-4 w-4 rounded accent-[#0E7490]"
              checked={form.syncDeviceClock}
              onChange={(e) => update('syncDeviceClock', e.target.checked)}
            />
            <span>
              Automatically correct terminal clock if drift exceeds{' '}
              <input
                type="number"
                className="field-input mx-1 inline-block !w-16 !py-0.5 text-center font-tabular"
                min={5}
                max={3600}
                value={form.clockDriftThresholdSeconds}
                onChange={(e) =>
                  update('clockDriftThresholdSeconds', Math.max(5, Number(e.target.value)))
                }
              />{' '}
              seconds
            </span>
          </label>

          <label className="flex items-center gap-2.5 text-sm text-[#14212E]">
            <input
              type="checkbox"
              className="h-4 w-4 rounded accent-[#0E7490]"
              checked={form.pullDevicesFromServer}
              onChange={(e) => update('pullDevicesFromServer', e.target.checked)}
            />
            <span>Refresh terminal list from Hajiri before batch sync</span>
          </label>

          <label className="flex items-center gap-2.5 text-sm text-[#14212E]">
            <input
              type="checkbox"
              className="h-4 w-4 rounded accent-[#0E7490]"
              checked={form.syncUsersToDevice}
              onChange={(e) => update('syncUsersToDevice', e.target.checked)}
            />
            <span>Push added or updated Hajiri employees incrementally to terminals</span>
          </label>

          <label className="flex items-center gap-2.5 text-sm text-[#14212E]">
            <input
              type="checkbox"
              className="h-4 w-4 rounded accent-[#0E7490]"
              checked={form.syncFingerprintsToDevice}
              onChange={(e) => update('syncFingerprintsToDevice', e.target.checked)}
            />
            <span>Distribute missing fingerprint templates from Hajiri to terminals</span>
          </label>

          <label className="flex items-center gap-2.5 text-sm text-[#14212E]">
            <input
              type="checkbox"
              className="h-4 w-4 rounded accent-[#0E7490]"
              checked={form.pushFingerprintsToServer}
              onChange={(e) => update('pushFingerprintsToServer', e.target.checked)}
            />
            <span>Upload newly enrolled terminal fingerprints to Hajiri</span>
          </label>

          <label className="flex items-start gap-2.5 text-sm text-[#14212E]">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4 rounded accent-[#0E7490]"
              checked={form.requireHajiriAccountForUpload}
              onChange={(e) => update('requireHajiriAccountForUpload', e.target.checked)}
            />
            <span>Only upload data for employees with a Hajiri account in this organization. Unregistered terminal badges stay in Hajiri Desk until an Admin, HR, or Staff account is created.</span>
          </label>

          <label className="flex items-center gap-2.5 text-sm text-[#14212E]">
            <input
              type="checkbox"
              className="h-4 w-4 rounded accent-[#0E7490]"
              checked={form.beepOnSync}
              onChange={(e) => update('beepOnSync', e.target.checked)}
            />
            <span>Play audible confirmation tone on terminal during sync</span>
          </label>

          <div className="rounded-lg border border-[#FDE68A] bg-[#FFFBEB] p-3">
            <label className="flex items-start gap-2.5 text-sm text-[#92400E]">
              <input
                type="checkbox"
                className="mt-0.5 h-4 w-4 rounded accent-[#B45309]"
                checked={form.clearAttendanceAfterSync}
                onChange={(e) => update('clearAttendanceAfterSync', e.target.checked)}
              />
              <span>
                <span className="inline-flex items-center gap-1 font-semibold">
                  <ShieldAlert className="h-4 w-4" />
                  Clear terminal attendance log after verified Hajiri upload
                </span>
                <span className="mt-0.5 block text-xs text-[#92400E]/90">
                  Only runs CMD_CLEAR_ATTLOG (never wipes users/fingerprints) and only executes if 100% of punches in the batch were confirmed by Hajiri.
                </span>
              </span>
            </label>
          </div>
        </div>
      </section>

      {/* Local Storage Info */}
      <section className="panel flex flex-wrap items-center justify-between gap-3 p-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h3 className="text-xs font-semibold text-[#14212E]">Local SQLite staging database</h3>
            <Badge tone="neutral">Offline-safe</Badge>
          </div>
          <p className="font-tabular mt-1 truncate text-xs text-[#556677]">
            {dbPath || 'In-memory / default data directory'}
          </p>
        </div>
        {window.hajiriDesk?.openDataDir && (
          <button
            type="button"
            onClick={() => void window.hajiriDesk?.openDataDir()}
            className="btn-secondary !text-xs"
          >
            <FolderOpen className="h-3.5 w-3.5" />
            Open data folder
          </button>
        )}
      </section>

      <div className="flex justify-end">
        <button type="submit" disabled={saving} className="btn-primary">
          <Save className="h-4 w-4" />
          {saving ? 'Saving settings...' : 'Save settings'}
        </button>
      </div>
    </form>
  );
}
