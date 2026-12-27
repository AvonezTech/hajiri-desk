import React, { useEffect, useState } from 'react';
import type { DeviceInput, DeviceRecord } from '@shared/types';
import { Modal } from './Modal';

export function DeviceFormModal({
  open,
  initial,
  prefill,
  onClose,
  onSubmit,
}: {
  open: boolean;
  initial: DeviceRecord | null;
  prefill?: Partial<DeviceInput> | null;
  onClose: () => void;
  onSubmit: (data: DeviceInput & { registerOnServer?: boolean; syncToServer?: boolean }) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [ip, setIp] = useState('192.168.1.201');
  const [port, setPort] = useState(4370);
  const [timeout, setTimeoutVal] = useState(15);
  const [password, setPassword] = useState(0);
  const [forceUdp, setForceUdp] = useState(false);
  const [isActive, setIsActive] = useState(true);
  const [isSimulated, setIsSimulated] = useState(false);
  const [registerOnServer, setRegisterOnServer] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    if (initial) {
      setName(initial.name);
      setIp(initial.ip);
      setPort(initial.port);
      setTimeoutVal(initial.timeout);
      setPassword(initial.password);
      setForceUdp(initial.force_udp);
      setIsActive(initial.is_active);
      setIsSimulated(initial.is_simulated);
      setRegisterOnServer(Boolean(initial.remote_id));
    } else if (prefill) {
      setName(prefill.name ?? '');
      setIp(prefill.ip ?? '192.168.1.201');
      setPort(prefill.port ?? 4370);
      setTimeoutVal(prefill.timeout ?? 15);
      setPassword(prefill.password ?? 0);
      setForceUdp(Boolean(prefill.force_udp));
      setIsActive(prefill.is_active ?? true);
      setIsSimulated(Boolean(prefill.is_simulated));
      setRegisterOnServer(true);
    } else {
      setName('');
      setIp('192.168.1.201');
      setPort(4370);
      setTimeoutVal(15);
      setPassword(0);
      setForceUdp(false);
      setIsActive(true);
      setIsSimulated(false);
      setRegisterOnServer(true);
    }
  }, [open, initial, prefill]);

  const handleSimulatorToggle = (checked: boolean) => {
    setIsSimulated(checked);
    if (checked && !ip.startsWith('sim://')) {
      setIp(`sim://k20-${Math.floor(100 + Math.random() * 900)}`);
      if (!name) setName('K20 Pro Simulator');
    } else if (!checked && ip.startsWith('sim://')) {
      setIp('192.168.1.201');
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!ip.trim()) {
      setError('Enter the terminal IP address or simulator URI.');
      return;
    }
    setSaving(true);
    try {
      await onSubmit({
        name: name.trim() || `Terminal ${ip.trim()}`,
        ip: ip.trim(),
        port: Number(port) || 4370,
        timeout: Number(timeout) || 15,
        password: Number(password) || 0,
        force_udp: forceUdp,
        is_active: isActive,
        is_simulated: isSimulated,
        registerOnServer: !initial && registerOnServer,
        syncToServer: Boolean(initial) && registerOnServer,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal open={open} title={initial ? 'Edit terminal' : 'Add ZKTeco terminal'} onClose={onClose}>
      <form onSubmit={handleSubmit} className="space-y-4">
        {error && (
          <div className="rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-3 py-2 text-sm text-[#B91C1C]">
            {error}
          </div>
        )}

        <div>
          <label className="mb-1 block text-xs font-medium text-[#556677]">Terminal label</label>
          <input
            type="text"
            className="field-input"
            placeholder="Main Entrance K20 Pro"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>

        <div className="grid grid-cols-3 gap-3">
          <div className="col-span-2">
            <label className="mb-1 block text-xs font-medium text-[#556677]">IP address</label>
            <input
              type="text"
              className="field-input font-tabular"
              placeholder="192.168.1.201"
              value={ip}
              onChange={(e) => setIp(e.target.value)}
              required
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-[#556677]">Port</label>
            <input
              type="number"
              className="field-input font-tabular"
              value={port}
              min={1}
              max={65535}
              onChange={(e) => setPort(Number(e.target.value))}
              required
            />
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="mb-1 block text-xs font-medium text-[#556677]">CommKey password</label>
            <input
              type="number"
              className="field-input font-tabular"
              value={password}
              min={0}
              onChange={(e) => setPassword(Number(e.target.value))}
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-[#556677]">Timeout (seconds)</label>
            <input
              type="number"
              className="field-input font-tabular"
              value={timeout}
              min={3}
              max={120}
              onChange={(e) => setTimeoutVal(Number(e.target.value))}
            />
          </div>
        </div>

        <div className="space-y-2 rounded-lg border border-[#DDE3EA] bg-[#F8FAFC] p-3">
          <label className="flex items-center gap-2.5 text-sm text-[#14212E]">
            <input
              type="checkbox"
              className="h-4 w-4 rounded accent-[#0E7490]"
              checked={forceUdp}
              onChange={(e) => setForceUdp(e.target.checked)}
            />
            <span>Force UDP transport (for older ZKTeco firmware)</span>
          </label>
          <label className="flex items-center gap-2.5 text-sm text-[#14212E]">
            <input
              type="checkbox"
              className="h-4 w-4 rounded accent-[#0E7490]"
              checked={isActive}
              onChange={(e) => setIsActive(e.target.checked)}
            />
            <span>Include terminal in scheduled and batch sync</span>
          </label>
          <label className="flex items-center gap-2.5 text-sm text-[#14212E]">
            <input
              type="checkbox"
              className="h-4 w-4 rounded accent-[#0E7490]"
              checked={isSimulated}
              onChange={(e) => handleSimulatorToggle(e.target.checked)}
            />
            <span>Virtual ZKTeco simulator (test without physical hardware)</span>
          </label>
          {!isSimulated && (
            <label className="flex items-center gap-2.5 text-sm text-[#14212E]">
              <input
                type="checkbox"
                className="h-4 w-4 rounded accent-[#0E7490]"
                checked={registerOnServer}
                onChange={(e) => setRegisterOnServer(e.target.checked)}
              />
              <span>Register device configuration on Hajiri server</span>
            </label>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 pt-2">
          <button type="button" className="btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn-primary" disabled={saving}>
            {saving ? 'Saving...' : initial ? 'Save terminal' : 'Add terminal'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
