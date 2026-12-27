import { useState, type FormEvent } from 'react';
import { CheckCircle2, Link2, Loader2 } from 'lucide-react';
import { deskApi } from '../api/client';

type SetupResult = Awaited<ReturnType<typeof deskApi.pairWithHajiri>>['data'];

export function SetupPage({ onComplete }: { onComplete: () => Promise<void> }) {
  const [code, setCode] = useState('');
  const [showCode, setShowCode] = useState(false);
  const [scan, setScan] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<SetupResult | null>(null);

  const pair = async (event: FormEvent) => {
    event.preventDefault();
    if (!code.trim()) return;
    setBusy(true);
    setError('');
    try {
      const response = await deskApi.pairWithHajiri(code.trim(), scan);
      setResult(response.data);
      setCode('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const skip = async () => {
    setBusy(true);
    setError('');
    try {
      await deskApi.updateSettings({ setupSkipped: true });
      await onComplete();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <main className="flex h-full items-center justify-center overflow-auto bg-[#F3F5F7] p-5">
      <div className="panel w-full max-w-2xl space-y-5 p-7">
        <div className="flex items-center gap-3">
          <img src="./avonez.svg" alt="Avonez" className="h-9 w-auto" />
          <div>
            <h1 className="text-xl font-semibold text-[#14212E]">Connect Hajiri Desk</h1>
            <p className="text-sm text-[#556677]">Connect the office computer to your Hajiri organization.</p>
          </div>
        </div>

        {result ? (
          <div className="space-y-4">
            <div className="rounded-lg border border-green-200 bg-green-50 p-4">
              <h2 className="flex items-center gap-2 font-semibold text-green-800"><CheckCircle2 className="h-5 w-5" /> Connected to {result.health.organization?.name || 'Hajiri'}</h2>
              <p className="mt-2 text-sm text-green-900">{result.directory.users} employees imported · {result.importedDevices} terminals from Hajiri · {result.adoptedDevices.length} found on LAN · {result.syncResults.filter((run) => run.status === 'success').length} terminals synced</p>
            </div>
            {result.warnings.length > 0 && <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900"><p className="font-medium">Setup needs attention:</p>{result.warnings.map((warning, index) => <p key={index} className="mt-1">{warning}</p>)}</div>}
            {result.syncResults.filter((run) => run.status !== 'success').map((run) => <p key={run.id} className="text-sm text-amber-900">{run.device_name || 'Terminal'}: {run.message}</p>)}
            {result.importedDevices + result.adoptedDevices.length === 0 && <p className="text-sm text-[#556677]">No terminal was found yet. You can add one from the Terminals page.</p>}
            <button type="button" className="btn-primary w-full justify-center" onClick={() => void onComplete()}>Open Desk</button>
          </div>
        ) : (
          <form onSubmit={(event) => void pair(event)} className="space-y-4">
            <ol className="space-y-2 rounded-lg bg-[#F8FAFC] p-4 text-sm text-[#334155]">
              <li><strong>1.</strong> In Hajiri HRMS, open <strong>Dev → Devices → Connect Hajiri Desk</strong> for the correct organization.</li>
              <li><strong>2.</strong> Copy the pairing code or full command and paste it below.</li>
              <li><strong>3.</strong> Desk will verify the connection, import employees, and look for terminals.</li>
            </ol>
            <div>
              <label htmlFor="setup-code" className="mb-1 block text-sm font-medium">Pairing code</label>
              <div className="flex gap-2">
                <input id="setup-code" className="field-input min-w-0 flex-1" type={showCode ? 'text' : 'password'} value={code} onChange={(event) => setCode(event.target.value)} placeholder="Paste hajiridesk://setup?... or the copied command" autoComplete="off" required />
                <button type="button" className="btn-secondary" onClick={() => setShowCode((value) => !value)}>{showCode ? 'Hide' : 'Show'}</button>
              </div>
              <p className="mt-1 text-xs text-[#556677]">The code contains your organization key. Keep it private.</p>
            </div>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={scan} onChange={(event) => setScan(event.target.checked)} /> Search this office network for ZKTeco terminals</label>
            {busy && <p className="flex items-center gap-2 text-sm text-[#0E7490]"><Loader2 className="h-4 w-4 animate-spin" /> Checking Hajiri, importing employees, and syncing terminals. This may take a minute.</p>}
            {error && <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</p>}
            <div className="flex flex-wrap items-center gap-3">
              <button className="btn-primary" disabled={busy || !code.trim()}><Link2 className="h-4 w-4" /> Connect and set up</button>
              <button type="button" className="btn-secondary" disabled={busy} onClick={() => void skip()}>Set up later</button>
            </div>
          </form>
        )}
      </div>
    </main>
  );
}
