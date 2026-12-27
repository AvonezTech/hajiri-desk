import React, { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Cpu,
  Download,
  Edit3,
  Plus,
  Radar,
  Radio,
  RefreshCw,
  Square,
  Trash2,
  Volume2,
  Wifi,
  Zap,
} from 'lucide-react';
import type { DeviceInfo, DeviceInput, DeviceRecord, DiscoveredDevice } from '@shared/types';
import { deskApi } from '../api/client';
import { Badge } from '../components/Badge';
import { DeviceFormModal } from '../components/DeviceFormModal';

export function TerminalsPage({
  devices,
  liveDeviceIds,
  reconnectingDeviceIds = [],
  busyAction,
  onRefresh,
  onNotify,
  onSyncDevice,
}: {
  devices: DeviceRecord[];
  liveDeviceIds: number[];
  reconnectingDeviceIds?: number[];
  busyAction: string | null;
  onRefresh: () => Promise<void>;
  onNotify: (tone: 'success' | 'error' | 'info', text: string) => void;
  onSyncDevice: (id: number, pullOnly?: boolean) => Promise<void>;
}) {
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<DeviceRecord | null>(null);
  const [prefill, setPrefill] = useState<Partial<DeviceInput> | null>(null);
  const [infoMap, setInfoMap] = useState<Record<number, DeviceInfo>>({});
  const [workingId, setWorkingId] = useState<string | null>(null);
  const [scanResults, setScanResults] = useState<{
    scannedSubnets: string[];
    devices: DiscoveredDevice[];
  } | null>(null);

  const runAction = async (key: string, fn: () => Promise<void>) => {
    setWorkingId(key);
    try {
      await fn();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setWorkingId(null);
    }
  };

  const handleSaveDevice = async (
    payload: DeviceInput & { registerOnServer?: boolean; syncToServer?: boolean }
  ) => {
    if (editing) {
      await deskApi.updateDevice(editing.id, payload);
      onNotify('success', `Updated ${payload.name || payload.ip}`);
    } else {
      await deskApi.createDevice(payload);
      onNotify('success', `Added terminal ${payload.name || payload.ip}`);
    }
    await onRefresh();
  };

  const handlePullFromHajiri = () =>
    runAction('pull-devices', async () => {
      const res = await deskApi.pullDevicesFromHajiri();
      onNotify('success', `Imported ${res.count} terminal(s) from Hajiri server`);
      await onRefresh();
    });

  const handleScanLan = () =>
    runAction('scan-lan', async () => {
      const res = await deskApi.discoverDevices();
      setScanResults({ scannedSubnets: res.scannedSubnets, devices: res.data });
      if (res.data.length === 0) {
        onNotify(
          'info',
          `Scanned ${res.scannedSubnets.join(', ') || 'local network'} — no ZKTeco devices responded on port 4370.`
        );
      } else {
        onNotify(
          'success',
          `Found ${res.data.length} ZKTeco terminal(s) on ${res.scannedSubnets.join(', ')}`
        );
      }
    });

  const handleAdoptDiscovered = (found: DiscoveredDevice) => {
    const label =
      found.info?.deviceName && found.info.deviceName !== 'ZKTeco Terminal'
        ? `${found.info.deviceName} (${found.ip})`
        : `Terminal ${found.ip}`;

    if (!found.verified && found.authRequired) {
      setEditing(null);
      setPrefill({
        name: label,
        ip: found.ip,
        port: found.port,
        timeout: 15,
        password: 0,
        is_active: true,
      });
      setModalOpen(true);
      onNotify('info', `Enter the CommKey password configured on ${found.ip} to register it.`);
      return;
    }

    return runAction(`adopt-${found.ip}`, async () => {
      if (found.matchedDeviceId && found.matchedBy === 'serial') {
        await deskApi.updateDevice(found.matchedDeviceId, {
          ip: found.ip,
          port: found.port,
          serial_number: found.info?.serialNumber ?? null,
          syncToServer: true,
        });
        onNotify('success', `Updated terminal IP to ${found.ip}:${found.port}`);
      } else {
        await deskApi.createDevice({
          name: label,
          serial_number: found.info?.serialNumber ?? null,
          ip: found.ip,
          port: found.port,
          timeout: 15,
          password: 0,
          is_active: true,
          registerOnServer: true,
        });
        onNotify('success', `Added and registered ${label}`);
      }
      await onRefresh();
      // Refresh scan badges
      setScanResults((prev) =>
        prev
          ? {
              ...prev,
              devices: prev.devices.map((d) =>
                d.ip === found.ip ? { ...d, matchedBy: 'ip', matchedDeviceId: d.matchedDeviceId ?? -1 } : d
              ),
            }
          : null
      );
    });
  };

  const handleTest = (device: DeviceRecord) =>
    runAction(`test-${device.id}`, async () => {
      const res = await deskApi.testDevice(device.id);
      setInfoMap((prev) => ({ ...prev, [device.id]: res.data }));
      onNotify(
        'success',
        `Connected to ${res.data.deviceName} (${res.data.protocol.toUpperCase()}, ${res.data.attendanceCount} logs on device)`
      );
      await onRefresh();
    });

  const handleBeep = (device: DeviceRecord) =>
    runAction(`beep-${device.id}`, async () => {
      await deskApi.beepDevice(device.id);
      onNotify('info', `Sent audible test tone to ${device.name}`);
    });

  const handleSyncClock = (device: DeviceRecord) =>
    runAction(`clock-${device.id}`, async () => {
      const res = await deskApi.syncDeviceClock(device.id);
      onNotify(
        'success',
        `Clock synchronized on ${device.name} (was ${res.data.driftSeconds}s off, now ${res.data.newTime})`
      );
      const info = await deskApi.testDevice(device.id);
      setInfoMap((prev) => ({ ...prev, [device.id]: info.data }));
    });

  const handleToggleLive = (device: DeviceRecord) => {
    const isLive = liveDeviceIds.includes(device.id);
    return runAction(`live-${device.id}`, async () => {
      if (isLive) {
        await deskApi.stopLiveMonitor(device.id);
        onNotify('info', `Stopped live punch monitor on ${device.name}`);
      } else {
        await deskApi.startLiveMonitor(device.id);
        onNotify('success', `Listening for real-time punches from ${device.name}`);
      }
      await onRefresh();
    });
  };

  const handleSimulatePunch = (device: DeviceRecord) =>
    runAction(`sim-${device.id}`, async () => {
      const userId = String(1 + Math.floor(Math.random() * 3));
      const punch = Math.random() > 0.5 ? 0 : 1;
      await deskApi.simulatePunch(device.id, { user_id: userId, punch, status: 1 });
      onNotify('info', `Injected test punch for badge #${userId} on ${device.name} — click Sync to pull`);
      const info = await deskApi.testDevice(device.id);
      setInfoMap((prev) => ({ ...prev, [device.id]: info.data }));
    });

  const handleDelete = (device: DeviceRecord) =>
    runAction(`del-${device.id}`, async () => {
      if (!window.confirm(`Remove terminal "${device.name}" (${device.ip}) from Hajiri Desk?`)) {
        return;
      }
      await deskApi.deleteDevice(device.id);
      onNotify('info', `Removed terminal ${device.name}`);
      await onRefresh();
    });

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-sm text-[#556677]">
            Configure ZKTeco attendance terminals on your local network, inspect hardware telemetry, and control incremental sync.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleScanLan}
            disabled={workingId === 'scan-lan'}
            className="btn-secondary"
          >
            <Radar className={`h-4 w-4 ${workingId === 'scan-lan' ? 'animate-spin' : ''}`} />
            {workingId === 'scan-lan' ? 'Scanning LAN...' : 'Scan LAN'}
          </button>
          <button
            type="button"
            onClick={handlePullFromHajiri}
            disabled={workingId === 'pull-devices'}
            className="btn-secondary"
          >
            <Download className="h-4 w-4" />
            Import from Hajiri
          </button>
          <button
            type="button"
            onClick={() => {
              setEditing(null);
              setPrefill(null);
              setModalOpen(true);
            }}
            className="btn-primary"
          >
            <Plus className="h-4 w-4" />
            Add terminal
          </button>
        </div>
      </div>

      {/* LAN Auto-Discovery Results */}
      {scanResults && (
        <div className="panel overflow-hidden border-[#BAE6FD] bg-[#F8FDFF]">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#DCEEF7] px-5 py-3">
            <div className="flex items-center gap-2">
              <Radar className="h-4 w-4 text-[#0E7490]" />
              <span className="text-sm font-semibold text-[#14212E]">
                LAN Discovery ({scanResults.scannedSubnets.join(', ') || 'No private subnet found'})
              </span>
              <Badge tone="teal">{scanResults.devices.length} found</Badge>
            </div>
            <button
              type="button"
              onClick={() => setScanResults(null)}
              className="text-xs font-medium text-[#556677] hover:text-[#14212E]"
            >
              Dismiss
            </button>
          </div>

          {scanResults.devices.length === 0 ? (
            <div className="px-5 py-4 text-xs text-[#556677]">
              No terminals answered on TCP port 4370. Ensure the ZKTeco device is plugged into the same router via LAN cable, powered on, and assigned an IP on{' '}
              <span className="font-tabular font-medium text-[#14212E]">
                {scanResults.scannedSubnets.join(', ') || 'your subnet'}
              </span>
              .
            </div>
          ) : (
            <div className="divide-y divide-[#E4F0F6]">
              {scanResults.devices.map((found) => {
                const alreadyExact =
                  Boolean(found.matchedDeviceId) && found.matchedBy === 'ip';
                const ipChanged =
                  Boolean(found.matchedDeviceId) && found.matchedBy === 'serial';
                const clockBad =
                  found.info && Math.abs(found.info.clockDriftSeconds) > 300;

                return (
                  <div
                    key={`${found.ip}:${found.port}`}
                    className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5"
                  >
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-[#14212E]">
                          {found.info?.deviceName || 'ZKTeco Terminal'}
                        </span>
                        <span className="font-tabular text-xs font-medium text-[#0E7490]">
                          {found.ip}:{found.port}
                        </span>
                        {found.verified ? (
                          <Badge tone="emerald" dot>
                            Verified
                          </Badge>
                        ) : found.authRequired ? (
                          <Badge tone="amber">CommKey required</Badge>
                        ) : (
                          <Badge tone="crimson">Port open, handshake failed</Badge>
                        )}
                        {clockBad && (
                          <Badge tone="amber">Clock off ({found.info?.deviceTime})</Badge>
                        )}
                      </div>
                      {found.info ? (
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-0.5 text-xs text-[#556677]">
                          <span className="font-tabular">SN: {found.info.serialNumber}</span>
                          <span className="font-tabular">FW: {found.info.firmwareVersion}</span>
                          {found.info.macAddress && (
                            <span className="font-tabular">MAC: {found.info.macAddress}</span>
                          )}
                          <span className="font-tabular">
                            {found.info.userCount} users · {found.info.fpCount} templates ·{' '}
                            {found.info.attendanceCount} logs
                          </span>
                        </div>
                      ) : (
                        found.error && (
                          <div className="text-xs text-[#B91C1C]">{found.error}</div>
                        )
                      )}
                    </div>

                    <div className="flex items-center gap-2">
                      {alreadyExact ? (
                        <span className="inline-flex items-center gap-1 text-xs font-medium text-[#15803D]">
                          <CheckCircle2 className="h-4 w-4" />
                          Registered
                        </span>
                      ) : ipChanged ? (
                        <button
                          type="button"
                          onClick={() => handleAdoptDiscovered(found)}
                          disabled={workingId === `adopt-${found.ip}`}
                          className="btn-primary !px-3 !py-1.5 !text-xs"
                        >
                          Update terminal IP
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => void handleAdoptDiscovered(found)}
                          disabled={workingId === `adopt-${found.ip}`}
                          className="btn-primary !px-3 !py-1.5 !text-xs"
                        >
                          <Plus className="h-3.5 w-3.5" />
                          {found.authRequired ? 'Configure CommKey' : 'Add & register'}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {devices.length === 0 ? (
        <div className="panel p-10 text-center">
          <Cpu className="mx-auto h-9 w-9 text-[#8FA0B2]" />
          <h3 className="mt-3 text-base font-semibold text-[#14212E]">No ZKTeco terminals added</h3>
          <p className="mx-auto mt-1 max-w-md text-sm text-[#556677]">
            Add a physical ZKTeco device (port 4370), pull configured devices from your Hajiri backend, or add a virtual K20 Pro simulator to test end-to-end sync.
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
            <button
              type="button"
              onClick={handleScanLan}
              disabled={workingId === 'scan-lan'}
              className="btn-primary"
            >
              <Radar className={`h-4 w-4 ${workingId === 'scan-lan' ? 'animate-spin' : ''}`} />
              {workingId === 'scan-lan' ? 'Scanning LAN...' : 'Scan LAN for ZKTeco'}
            </button>
            <button type="button" onClick={handlePullFromHajiri} className="btn-secondary">
              Import from Hajiri
            </button>
            <button
              type="button"
              onClick={() => {
                setEditing(null);
                setPrefill(null);
                setModalOpen(true);
              }}
              className="btn-secondary"
            >
              Add manually
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {devices.map((device) => {
            const info = infoMap[device.id];
            const isLive = liveDeviceIds.includes(device.id);
            const isReconnecting = reconnectingDeviceIds.includes(device.id);
            const busy = Boolean(workingId || busyAction);

            return (
              <div key={device.id} className="panel overflow-hidden">
                <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#E7ECF2] px-5 py-4">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-base font-semibold text-[#14212E]">{device.name}</h3>
                      {device.is_simulated && <Badge tone="teal">Virtual simulator</Badge>}
                      {device.is_active ? (
                        <Badge tone="emerald" dot>
                          Active
                        </Badge>
                      ) : (
                        <Badge tone="neutral">Paused</Badge>
                      )}
                      {isLive && (
                        <Badge tone="teal" dot>
                          Live capture active
                        </Badge>
                      )}
                      {!isLive && isReconnecting && (
                        <Badge tone="amber" dot>
                          Reconnecting live...
                        </Badge>
                      )}
                      {device.force_udp && <Badge tone="neutral">UDP</Badge>}
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[#556677]">
                      <span className="font-tabular font-medium text-[#14212E]">
                        {device.ip}:{device.port}
                      </span>
                      {device.serial_number && (
                        <span className="font-tabular">Serial: {device.serial_number}</span>
                      )}
                      {device.firmware_version && (
                        <span className="font-tabular">FW: {device.firmware_version}</span>
                      )}
                      <span>
                        Last synced:{' '}
                        {device.last_synced_at
                          ? new Date(device.last_synced_at).toLocaleString()
                          : 'Never'}
                      </span>
                    </div>
                    {device.last_error && (
                      <div className="mt-2 rounded-md border border-[#FECACA] bg-[#FEF2F2] px-3 py-1.5 text-xs text-[#B91C1C]">
                        {device.last_error}
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setEditing(device);
                        setPrefill(null);
                        setModalOpen(true);
                      }}
                      className="btn-secondary !px-2.5 !py-1.5 !text-xs"
                      title="Edit terminal"
                    >
                      <Edit3 className="h-3.5 w-3.5" />
                      Edit
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDelete(device)}
                      disabled={busy}
                      className="btn-danger !px-2.5 !py-1.5 !text-xs"
                      title="Delete terminal"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                {/* Hardware Telemetry Strip (shown after Test Connection) */}
                {info && (
                  <>
                    {Math.abs(info.clockDriftSeconds) > 300 && (
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#FDE68A] bg-[#FFFBEB] px-5 py-2.5 text-xs text-[#92400E]">
                        <span className="inline-flex items-center gap-1.5 font-medium">
                          <AlertTriangle className="h-4 w-4 shrink-0" />
                          Terminal clock is severely out of sync ({info.deviceTime}). Sync clock now so future punches carry accurate timestamps.
                        </span>
                        <button
                          type="button"
                          onClick={() => handleSyncClock(device)}
                          disabled={busy}
                          className="btn-secondary !border-[#FCD34D] !bg-white !px-2.5 !py-1 !text-xs !text-[#92400E]"
                        >
                          <Clock className="h-3.5 w-3.5" />
                          Fix clock now
                        </button>
                      </div>
                    )}
                    <div className="grid grid-cols-2 gap-3 border-b border-[#E7ECF2] bg-[#F8FAFC] px-5 py-3 text-xs sm:grid-cols-5">
                    <div>
                      <div className="text-[#556677]">Terminal clock</div>
                      <div className="font-tabular mt-0.5 font-semibold text-[#14212E]">
                        {info.deviceTime}
                      </div>
                      <div
                        className={`font-tabular ${
                          Math.abs(info.clockDriftSeconds) > 30
                            ? 'text-[#B45309]'
                            : 'text-[#15803D]'
                        }`}
                      >
                        Drift: {info.clockDriftSeconds >= 0 ? '+' : ''}
                        {info.clockDriftSeconds}s
                      </div>
                    </div>
                    <div>
                      <div className="text-[#556677]">Users on terminal</div>
                      <div className="font-tabular mt-0.5 font-semibold text-[#14212E]">
                        {info.userCount}
                        {info.userCapacity > 0 && (
                          <span className="font-normal text-[#556677]"> / {info.userCapacity}</span>
                        )}
                      </div>
                    </div>
                    <div>
                      <div className="text-[#556677]">Fingerprints</div>
                      <div className="font-tabular mt-0.5 font-semibold text-[#14212E]">
                        {info.fpCount}
                        {info.fpCapacity > 0 && (
                          <span className="font-normal text-[#556677]"> / {info.fpCapacity}</span>
                        )}
                      </div>
                    </div>
                    <div>
                      <div className="text-[#556677]">Attendance buffer</div>
                      <div className="font-tabular mt-0.5 font-semibold text-[#14212E]">
                        {info.attendanceCount}
                        {info.attendanceCapacity > 0 && (
                          <span className="font-normal text-[#556677]">
                            {' '}
                            / {info.attendanceCapacity}
                          </span>
                        )}
                      </div>
                    </div>
                    <div>
                      <div className="text-[#556677]">Transport &amp; platform</div>
                      <div className="font-tabular mt-0.5 font-semibold text-[#14212E]">
                        {info.protocol.toUpperCase()} / {info.platform}
                      </div>
                      {info.macAddress && (
                        <div className="font-tabular text-[#556677]">{info.macAddress}</div>
                      )}
                    </div>
                  </div>
                  </>
                )}

                {/* Operational Action Bar */}
                <div className="flex flex-wrap items-center gap-2 px-5 py-3">
                  <button
                    type="button"
                    onClick={() => onSyncDevice(device.id, false)}
                    disabled={busy}
                    className="btn-primary !px-3 !py-1.5 !text-xs"
                  >
                    <RefreshCw
                      className={`h-3.5 w-3.5 ${
                        busyAction === `sync-${device.id}` ? 'animate-spin' : ''
                      }`}
                    />
                    Full incremental sync
                  </button>
                  <button
                    type="button"
                    onClick={() => onSyncDevice(device.id, true)}
                    disabled={busy}
                    className="btn-secondary !px-3 !py-1.5 !text-xs"
                  >
                    <Download className="h-3.5 w-3.5" />
                    Pull logs only
                  </button>
                  <button
                    type="button"
                    onClick={() => handleTest(device)}
                    disabled={busy}
                    className="btn-secondary !px-3 !py-1.5 !text-xs"
                  >
                    <Wifi className="h-3.5 w-3.5" />
                    {workingId === `test-${device.id}` ? 'Testing...' : 'Test & inspect'}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSyncClock(device)}
                    disabled={busy}
                    className="btn-secondary !px-3 !py-1.5 !text-xs"
                  >
                    <Clock className="h-3.5 w-3.5" />
                    Sync clock
                  </button>
                  <button
                    type="button"
                    onClick={() => handleBeep(device)}
                    disabled={busy}
                    className="btn-secondary !px-3 !py-1.5 !text-xs"
                  >
                    <Volume2 className="h-3.5 w-3.5" />
                    Beep
                  </button>
                  <button
                    type="button"
                    onClick={() => handleToggleLive(device)}
                    disabled={busy}
                    className={
                      isLive
                        ? 'btn-danger !px-3 !py-1.5 !text-xs'
                        : 'btn-secondary !px-3 !py-1.5 !text-xs'
                    }
                  >
                    {isLive ? (
                      <>
                        <Square className="h-3.5 w-3.5" />
                        Stop live capture
                      </>
                    ) : (
                      <>
                        <Radio className="h-3.5 w-3.5" />
                        Live capture
                      </>
                    )}
                  </button>

                  {device.is_simulated && (
                    <button
                      type="button"
                      onClick={() => handleSimulatePunch(device)}
                      disabled={busy}
                      className="btn-secondary !ml-auto !border-[#BAE6FD] !bg-[#ECFEFF] !px-3 !py-1.5 !text-xs !text-[#0E7490]"
                    >
                      <Zap className="h-3.5 w-3.5" />
                      Generate test punch
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <DeviceFormModal
        open={modalOpen}
        initial={editing}
        prefill={prefill}
        onClose={() => {
          setModalOpen(false);
          setPrefill(null);
        }}
        onSubmit={handleSaveDevice}
      />
    </div>
  );
}
