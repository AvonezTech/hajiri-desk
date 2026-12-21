import type { DeviceRecord } from '../../shared/types';
import { ZKTecoClient, type IZkClient } from './client';
import { SimulatedZKTecoClient } from './simulator';

export { ZKTecoClient, type IZkClient } from './client';
export { SimulatedZKTecoClient, injectSimulatedPunch } from './simulator';
export { discoverLanZKTecoDevices, getLocalLanSubnets, type LanSubnetInfo } from './discovery';
export * from './constants';
export * from './protocol';

export function isSimulatedDevice(device: Pick<DeviceRecord, 'ip' | 'is_simulated'>): boolean {
  return Boolean(device.is_simulated) || device.ip.startsWith('sim://');
}

export function createZkClient(device: DeviceRecord): IZkClient {
  if (isSimulatedDevice(device)) {
    return new SimulatedZKTecoClient(`${device.id}:${device.ip}`, device.name);
  }
  return new ZKTecoClient({
    ip: device.ip,
    port: device.port,
    timeout: device.timeout,
    password: device.password,
    forceUdp: device.force_udp,
    encoding: (device.encoding?.toLowerCase() === 'ascii' ? 'ascii' : 'utf8') as BufferEncoding,
  });
}
