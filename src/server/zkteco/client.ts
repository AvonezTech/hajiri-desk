import net from 'node:net';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import {
  EF,
  FCT,
  MAX_CHUNK,
  USHRT_MAX,
  ZK_COMMANDS,
} from './constants';
import {
  calculateChecksum,
  createZkPayload,
  decodeZkTime,
  encodeTemplateWritePayload,
  encodeUser72,
  encodeZkTime,
  formatLocalDateTime,
  hasTcpHeader,
  makeCommKey,
  parseAttendanceBuffer,
  parseRealtimeAttendance,
  parseTemplatesBuffer,
  parseUsersBuffer,
  parseZkHeader,
  wrapTcpPacket,
  type ZkAttendanceRaw,
  type ZkHeader,
} from './protocol';
import type { DeviceInfo, ZkFingerprint, ZkUser } from '../../shared/types';

export interface ZkClientOptions {
  ip: string;
  port: number;
  timeout?: number; // seconds
  password?: number;
  forceUdp?: boolean;
  encoding?: BufferEncoding;
}

export interface IZkClient {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  disableDevice(): Promise<void>;
  enableDevice(): Promise<void>;
  refreshData(): Promise<void>;
  getInfo(): Promise<DeviceInfo>;
  getTime(): Promise<Date>;
  setTime(date: Date): Promise<void>;
  getUsers(): Promise<ZkUser[]>;
  setUser(user: ZkUser): Promise<void>;
  deleteUser(uid: number): Promise<void>;
  getTemplates(users?: ZkUser[]): Promise<ZkFingerprint[]>;
  saveUserTemplate(finger: ZkFingerprint): Promise<void>;
  getAttendances(): Promise<ZkAttendanceRaw[]>;
  clearAttendanceLog(): Promise<void>;
  testVoice(index?: number): Promise<void>;
  startRealTimeLog(
    onPunch: (record: ZkAttendanceRaw) => void,
    onDisconnect?: (err?: Error) => void
  ): Promise<() => Promise<void>>;
}

interface CommandResponse {
  header: ZkHeader;
  data: Buffer;
}

export class ZKTecoClient extends EventEmitter implements IZkClient {
  private readonly ip: string;
  private readonly port: number;
  private readonly timeoutMs: number;
  private readonly password: number;
  private readonly forceUdp: boolean;
  private readonly encoding: BufferEncoding;

  private tcpSocket: net.Socket | null = null;
  private udpSocket: dgram.Socket | null = null;
  private protocol: 'tcp' | 'udp' = 'tcp';
  private sessionId = 0;
  private replyId = USHRT_MAX - 1;
  private connected = false;
  private tcpBuffer = Buffer.alloc(0);
  private commandQueue: Promise<unknown> = Promise.resolve();

  constructor(options: ZkClientOptions) {
    super();
    this.ip = options.ip;
    this.port = options.port || 4370;
    this.timeoutMs = Math.max(2, options.timeout ?? 15) * 1000;
    this.password = options.password ?? 0;
    this.forceUdp = Boolean(options.forceUdp);
    this.encoding = options.encoding ?? 'utf8';
  }

  /**
   * Serializes all ZKTeco operations on this socket because the binary protocol is strictly half-duplex.
   */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.commandQueue.then(task, task);
    this.commandQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  async connect(): Promise<void> {
    if (this.connected) return;

    if (this.forceUdp) {
      await this.connectUdp();
    } else {
      try {
        await this.connectTcp();
      } catch (tcpErr) {
        // Automatic UDP fallback for older firmware terminals
        await this.closeSockets();
        try {
          await this.connectUdp();
        } catch {
          throw tcpErr;
        }
      }
    }

    this.sessionId = 0;
    this.replyId = USHRT_MAX - 1;

    const res = await this.sendCommand(ZK_COMMANDS.CMD_CONNECT);
    this.sessionId = res.header.sessionId;

    if (res.header.command === ZK_COMMANDS.CMD_ACK_UNAUTH) {
      const authPayload = makeCommKey(this.password, this.sessionId);
      const authRes = await this.sendCommand(ZK_COMMANDS.CMD_AUTH, authPayload);
      if (authRes.header.command !== ZK_COMMANDS.CMD_ACK_OK) {
        await this.closeSockets();
        throw new Error('ZKTeco authentication failed — check device CommKey password.');
      }
    } else if (res.header.command !== ZK_COMMANDS.CMD_ACK_OK) {
      await this.closeSockets();
      throw new Error(`ZKTeco CMD_CONNECT failed with reply code ${res.header.command}`);
    }

    this.connected = true;
  }

  async disconnect(): Promise<void> {
    if (this.connected) {
      try {
        await this.sendCommand(ZK_COMMANDS.CMD_EXIT);
      } catch {
        // Ignore errors during graceful disconnect
      }
    }
    this.connected = false;
    await this.closeSockets();
  }

  private async closeSockets(): Promise<void> {
    if (this.tcpSocket) {
      this.tcpSocket.removeAllListeners();
      this.tcpSocket.destroy();
      this.tcpSocket = null;
    }
    if (this.udpSocket) {
      this.udpSocket.removeAllListeners();
      try {
        this.udpSocket.close();
      } catch {
        // already closed
      }
      this.udpSocket = null;
    }
    this.tcpBuffer = Buffer.alloc(0);
  }

  private connectTcp(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = new net.Socket();
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          socket.destroy();
          reject(new Error(`TCP connection to ${this.ip}:${this.port} timed out after ${this.timeoutMs}ms`));
        }
      }, this.timeoutMs);

      socket.once('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`TCP connection to ${this.ip}:${this.port} failed: ${err.message}`));
        }
      });

      socket.connect(this.port, this.ip, () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          socket.setNoDelay(true);
          socket.setKeepAlive(true, 15000);
          this.tcpSocket = socket;
          this.protocol = 'tcp';
          resolve();
        }
      });
    });
  }

  private connectUdp(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = dgram.createSocket('udp4');
      socket.once('error', (err) => {
        reject(new Error(`UDP socket error: ${err.message}`));
      });
      socket.bind(0, () => {
        this.udpSocket = socket;
        this.protocol = 'udp';
        resolve();
      });
    });
  }

  private nextReplyId(): number {
    this.replyId = (this.replyId + 1) % USHRT_MAX;
    return this.replyId;
  }

  private async sendCommand(command: number, data: Buffer = Buffer.alloc(0)): Promise<CommandResponse> {
    const replyId = this.nextReplyId();
    const payload = createZkPayload(command, this.sessionId, replyId, data);

    if (this.protocol === 'tcp') {
      return this.sendTcpRaw(wrapTcpPacket(payload));
    }
    return this.sendUdpRaw(payload);
  }

  private sendTcpRaw(packet: Buffer): Promise<CommandResponse> {
    return new Promise((resolve, reject) => {
      const socket = this.tcpSocket;
      if (!socket || socket.destroyed) {
        return reject(new Error('TCP socket is not connected'));
      }

      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`ZKTeco TCP command timed out (${this.ip}:${this.port})`));
      }, this.timeoutMs);

      const onData = (chunk: Buffer) => {
        try {
          this.tcpBuffer = Buffer.concat([this.tcpBuffer, chunk]);
          const frame = this.tryExtractTcpFrame();
          if (frame) {
            cleanup();
            const header = parseZkHeader(frame);
            this.replyId = header.replyId;
            resolve({ header, data: frame.subarray(8) });
          }
        } catch (err) {
          cleanup();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      };

      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };

      const onClose = () => {
        cleanup();
        reject(new Error('ZKTeco TCP socket closed unexpectedly'));
      };

      const cleanup = () => {
        clearTimeout(timer);
        socket.off('data', onData);
        socket.off('error', onError);
        socket.off('close', onClose);
      };

      socket.on('data', onData);
      socket.once('error', onError);
      socket.once('close', onClose);
      socket.write(packet);
    });
  }

  private tryExtractTcpFrame(): Buffer | null {
    if (this.tcpBuffer.length < 8) return null;
    if (!hasTcpHeader(this.tcpBuffer)) {
      // Fallback: raw ZK frame without TCP wrapper
      const frame = this.tcpBuffer;
      this.tcpBuffer = Buffer.alloc(0);
      return frame;
    }

    const expectedLen = this.tcpBuffer.readUInt32LE(4);
    if (expectedLen < 8 || expectedLen > 16 * 1024 * 1024) {
      this.tcpBuffer = Buffer.alloc(0);
      throw new Error(`Invalid ZKTeco TCP frame length: ${expectedLen}`);
    }
    if (this.tcpBuffer.length < 8 + expectedLen) {
      return null;
    }

    const frame = this.tcpBuffer.subarray(8, 8 + expectedLen);
    this.tcpBuffer = this.tcpBuffer.subarray(8 + expectedLen);
    return frame;
  }

  private waitNextTcpFrame(timeoutMs = this.timeoutMs): Promise<CommandResponse> {
    return new Promise((resolve, reject) => {
      try {
        const immediate = this.tryExtractTcpFrame();
        if (immediate) {
          const header = parseZkHeader(immediate);
          this.replyId = header.replyId;
          return resolve({ header, data: immediate.subarray(8) });
        }
      } catch (err) {
        return reject(err instanceof Error ? err : new Error(String(err)));
      }

      const socket = this.tcpSocket;
      if (!socket || socket.destroyed) {
        return reject(new Error('TCP socket is not connected'));
      }

      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('Timed out waiting for ZKTeco data packet'));
      }, timeoutMs);

      const onData = (chunk: Buffer) => {
        try {
          this.tcpBuffer = Buffer.concat([this.tcpBuffer, chunk]);
          const frame = this.tryExtractTcpFrame();
          if (frame) {
            cleanup();
            const header = parseZkHeader(frame);
            this.replyId = header.replyId;
            resolve({ header, data: frame.subarray(8) });
          }
        } catch (err) {
          cleanup();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      };

      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };

      const onClose = () => {
        cleanup();
        reject(new Error('ZKTeco TCP socket closed while reading data'));
      };

      const cleanup = () => {
        clearTimeout(timer);
        socket.off('data', onData);
        socket.off('error', onError);
        socket.off('close', onClose);
      };

      socket.on('data', onData);
      socket.once('error', onError);
      socket.once('close', onClose);
    });
  }

  private sendUdpRaw(packet: Buffer): Promise<CommandResponse> {
    return new Promise((resolve, reject) => {
      const socket = this.udpSocket;
      if (!socket) {
        return reject(new Error('UDP socket is not initialized'));
      }

      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`ZKTeco UDP command timed out (${this.ip}:${this.port})`));
      }, this.timeoutMs);

      const onMessage = (msg: Buffer) => {
        if (msg.length < 8) return;
        try {
          const header = parseZkHeader(msg);
          cleanup();
          this.replyId = header.replyId;
          resolve({ header, data: msg.subarray(8) });
        } catch (err) {
          cleanup();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      };

      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };

      const cleanup = () => {
        clearTimeout(timer);
        socket.off('message', onMessage);
        socket.off('error', onError);
      };

      socket.on('message', onMessage);
      socket.once('error', onError);
      socket.send(packet, this.port, this.ip, (err) => {
        if (err) {
          cleanup();
          reject(err);
        }
      });
    });
  }

  private waitNextUdpFrame(timeoutMs = this.timeoutMs): Promise<CommandResponse> {
    return new Promise((resolve, reject) => {
      const socket = this.udpSocket;
      if (!socket) {
        return reject(new Error('UDP socket is not initialized'));
      }

      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('Timed out waiting for UDP data chunk'));
      }, timeoutMs);

      const onMessage = (msg: Buffer) => {
        if (msg.length < 8) return;
        try {
          const header = parseZkHeader(msg);
          cleanup();
          this.replyId = header.replyId;
          resolve({ header, data: msg.subarray(8) });
        } catch (err) {
          cleanup();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      };

      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };

      const cleanup = () => {
        clearTimeout(timer);
        socket.off('message', onMessage);
        socket.off('error', onError);
      };

      socket.on('message', onMessage);
      socket.once('error', onError);
    });
  }

  /**
   * Reads a multi-packet buffer using CMD_PREPARE_BUFFER / CMD_READ_BUFFER or streaming CMD_PREPARE_DATA -> CMD_DATA.
   */
  private async readWithBuffer(command: number, fct = 0): Promise<Buffer> {
    const reqBuf = Buffer.alloc(11);
    reqBuf.writeUInt8(1, 0);
    reqBuf.writeUInt16LE(command, 1);
    reqBuf.writeUInt32LE(fct, 3);
    reqBuf.writeUInt32LE(0, 7);

    const res = await this.sendCommand(ZK_COMMANDS.CMD_PREPARE_BUFFER, reqBuf);

    if (res.header.command === ZK_COMMANDS.CMD_DATA) {
      return res.data;
    }

    if (res.header.command === ZK_COMMANDS.CMD_ACK_OK && res.data.length >= 5) {
      const totalSize = res.data.readUInt32LE(1);
      if (totalSize === 0) {
        await this.freeData();
        return Buffer.alloc(0);
      }

      const chunks: Buffer[] = [];
      let start = 0;
      const chunkSize = this.protocol === 'tcp' ? MAX_CHUNK : 1024;

      while (start < totalSize) {
        const remaining = totalSize - start;
        const sizeToRead = Math.min(chunkSize, remaining);
        const readReq = Buffer.alloc(8);
        readReq.writeUInt32LE(start, 0);
        readReq.writeUInt32LE(sizeToRead, 4);

        const chunkRes = await this.sendCommand(ZK_COMMANDS.CMD_READ_BUFFER, readReq);
        const chunkData = await this.collectDataResponse(chunkRes, sizeToRead);
        chunks.push(chunkData);
        start += chunkData.length;
        if (chunkData.length === 0) break;
      }

      await this.freeData();
      return Buffer.concat(chunks);
    }

    // Fallback: direct legacy command streaming (CMD_ATTLOG_RRQ / CMD_USERTEMP_RRQ)
    const directPayload = fct > 0 ? Buffer.from([fct]) : Buffer.alloc(0);
    const directRes = await this.sendCommand(command, directPayload);
    if (directRes.header.command === ZK_COMMANDS.CMD_DATA) {
      return directRes.data;
    }
    if (directRes.header.command === ZK_COMMANDS.CMD_PREPARE_DATA) {
      const totalSize = directRes.data.length >= 4 ? directRes.data.readUInt32LE(0) : 0;
      const data = await this.receiveStreamingData(totalSize);
      await this.freeData();
      return data;
    }
    return Buffer.alloc(0);
  }

  private async collectDataResponse(initialRes: CommandResponse, expectedSize: number): Promise<Buffer> {
    if (initialRes.header.command === ZK_COMMANDS.CMD_DATA) {
      return initialRes.data;
    }
    if (initialRes.header.command === ZK_COMMANDS.CMD_PREPARE_DATA) {
      const total = initialRes.data.length >= 4 ? initialRes.data.readUInt32LE(0) : expectedSize;
      return this.receiveStreamingData(total);
    }
    return Buffer.alloc(0);
  }

  private async receiveStreamingData(expectedSize: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let received = 0;
    let sawAck = false;

    while (received < expectedSize || expectedSize === 0) {
      const frame =
        this.protocol === 'tcp' ? await this.waitNextTcpFrame() : await this.waitNextUdpFrame();

      if (frame.header.command === ZK_COMMANDS.CMD_DATA) {
        chunks.push(frame.data);
        received += frame.data.length;
        if (expectedSize === 0) break;
      } else if (frame.header.command === ZK_COMMANDS.CMD_ACK_OK) {
        sawAck = true;
        break;
      } else {
        break;
      }
    }

    // ZKTeco sends a trailing CMD_ACK_OK after the last CMD_DATA packet; drain it so the next command stays in sync.
    if (!sawAck && expectedSize > 0) {
      try {
        const trailing =
          this.protocol === 'tcp'
            ? await this.waitNextTcpFrame(Math.min(1500, this.timeoutMs))
            : await this.waitNextUdpFrame(Math.min(1500, this.timeoutMs));
        if (trailing.header.command !== ZK_COMMANDS.CMD_ACK_OK && this.protocol === 'tcp') {
          const rebuilt = createZkPayload(
            trailing.header.command,
            trailing.header.sessionId,
            trailing.header.replyId,
            trailing.data
          );
          this.tcpBuffer = Buffer.concat([wrapTcpPacket(rebuilt), this.tcpBuffer]);
        }
      } catch {
        // Older firmwares may omit trailing ACK_OK; safe to continue
      }
    }

    return Buffer.concat(chunks);
  }

  private async freeData(): Promise<void> {
    try {
      await this.sendCommand(ZK_COMMANDS.CMD_FREE_DATA);
    } catch {
      // Ignore cleanup errors
    }
  }

  async disableDevice(): Promise<void> {
    await this.enqueue(async () => {
      const payload = Buffer.alloc(4, 0);
      await this.sendCommand(ZK_COMMANDS.CMD_DISABLEDEVICE, payload);
    });
  }

  async enableDevice(): Promise<void> {
    await this.enqueue(async () => {
      await this.sendCommand(ZK_COMMANDS.CMD_ENABLEDEVICE);
    });
  }

  async refreshData(): Promise<void> {
    await this.enqueue(async () => {
      await this.sendCommand(ZK_COMMANDS.CMD_REFRESHDATA).catch(() => {});
    });
  }

  private async getOptionRaw(key: string): Promise<string> {
    try {
      const res = await this.sendCommand(
        ZK_COMMANDS.CMD_OPTIONS_RRQ,
        Buffer.from(`${key}\0`, 'ascii')
      );
      if (res.header.command === ZK_COMMANDS.CMD_ACK_OK && res.data.length > 0) {
        const text = res.data.toString('ascii').replace(/\0/g, '').trim();
        const eqIdx = text.indexOf('=');
        return eqIdx >= 0 ? text.slice(eqIdx + 1).trim() : text;
      }
    } catch {
      // Option not supported by this terminal firmware
    }
    return '';
  }

  private async getTimeRaw(): Promise<Date> {
    const res = await this.sendCommand(ZK_COMMANDS.CMD_GET_TIME);
    if (res.header.command !== ZK_COMMANDS.CMD_ACK_OK || res.data.length < 4) {
      throw new Error('Failed to read ZKTeco device clock');
    }
    return decodeZkTime(res.data.readUInt32LE(0));
  }

  async getTime(): Promise<Date> {
    return this.enqueue(() => this.getTimeRaw());
  }

  async setTime(date: Date): Promise<void> {
    await this.enqueue(async () => {
      const buf = Buffer.alloc(4);
      buf.writeUInt32LE(encodeZkTime(date), 0);
      const res = await this.sendCommand(ZK_COMMANDS.CMD_SET_TIME, buf);
      if (res.header.command !== ZK_COMMANDS.CMD_ACK_OK) {
        throw new Error(`Failed to set ZKTeco device time (code ${res.header.command})`);
      }
    });
  }

  async getInfo(): Promise<DeviceInfo> {
    return this.enqueue(async () => {
      // Strictly sequential: ZKTeco binary protocol is half-duplex over a single socket
      const serialNumber = await this.getOptionRaw('~SerialNumber');
      const deviceName = await this.getOptionRaw('~DeviceName');
      const platform = await this.getOptionRaw('~Platform');
      const macAddress = await this.getOptionRaw('MAC');
      const versionRes = await this.sendCommand(ZK_COMMANDS.CMD_GET_VERSION).catch(() => null);
      const sizesRes = await this.sendCommand(ZK_COMMANDS.CMD_GET_FREE_SIZES).catch(() => null);
      const deviceDate = await this.getTimeRaw().catch(() => new Date());

      const firmwareVersion =
        versionRes && versionRes.header.command === ZK_COMMANDS.CMD_ACK_OK
          ? versionRes.data.toString('ascii').replace(/\0/g, '').trim()
          : '';

      let userCount = 0;
      let fpCount = 0;
      let attendanceCount = 0;
      let userCapacity = 0;
      let fpCapacity = 0;
      let attendanceCapacity = 0;

      if (sizesRes && sizesRes.header.command === ZK_COMMANDS.CMD_ACK_OK && sizesRes.data.length >= 64) {
        const ints: number[] = [];
        for (let i = 0; i + 4 <= sizesRes.data.length; i += 4) {
          ints.push(sizesRes.data.readInt32LE(i));
        }
        userCount = ints[4] ?? 0;
        fpCount = ints[6] ?? 0;
        attendanceCount = ints[8] ?? 0;
        fpCapacity = ints[14] ?? 0;
        userCapacity = ints[15] ?? 0;
        attendanceCapacity = ints[16] ?? 0;
      }

      const driftSeconds = Math.round((deviceDate.getTime() - Date.now()) / 1000);

      return {
        serialNumber: serialNumber || `ZK-${this.ip}`,
        deviceName: deviceName || 'ZKTeco Terminal',
        firmwareVersion: firmwareVersion || 'Unknown',
        platform: platform || 'Unknown',
        macAddress: macAddress || '',
        userCount,
        fpCount,
        attendanceCount,
        userCapacity,
        fpCapacity,
        attendanceCapacity,
        deviceTime: formatLocalDateTime(deviceDate),
        clockDriftSeconds: driftSeconds,
        protocol: this.protocol,
      };
    });
  }

  async getUsers(): Promise<ZkUser[]> {
    return this.enqueue(async () => {
      const buf = await this.readWithBuffer(ZK_COMMANDS.CMD_USERTEMP_RRQ, FCT.USER);
      return parseUsersBuffer(buf, this.encoding);
    });
  }

  async setUser(user: ZkUser): Promise<void> {
    await this.enqueue(async () => {
      const payload = encodeUser72(user);
      const res = await this.sendCommand(ZK_COMMANDS.CMD_USER_WRQ, payload);
      if (res.header.command !== ZK_COMMANDS.CMD_ACK_OK) {
        throw new Error(`Failed to write user ${user.user_id} (code ${res.header.command})`);
      }
    });
  }

  async deleteUser(uid: number): Promise<void> {
    await this.enqueue(async () => {
      const payload = Buffer.alloc(2);
      payload.writeUInt16LE(uid & 0xffff, 0);
      const res = await this.sendCommand(ZK_COMMANDS.CMD_DELETE_USER, payload);
      if (res.header.command !== ZK_COMMANDS.CMD_ACK_OK) {
        throw new Error(`Failed to delete user uid=${uid} (code ${res.header.command})`);
      }
    });
  }

  async getTemplates(users?: ZkUser[]): Promise<ZkFingerprint[]> {
    return this.enqueue(async () => {
      const uidMap = new Map<number, string>();
      if (users) {
        for (const u of users) {
          uidMap.set(u.uid, u.user_id);
        }
      }
      const buf = await this.readWithBuffer(ZK_COMMANDS.CMD_DB_RRQ, FCT.FINGERTMP);
      return parseTemplatesBuffer(buf, uidMap);
    });
  }

  async saveUserTemplate(finger: ZkFingerprint): Promise<void> {
    await this.enqueue(async () => {
      const { header, templateBytes } = encodeTemplateWritePayload(finger);
      if (templateBytes.length === 0) return;

      const sizeBuf = Buffer.alloc(4);
      sizeBuf.writeUInt32LE(templateBytes.length, 0);
      const prepRes = await this.sendCommand(ZK_COMMANDS.CMD_PREPARE_DATA, sizeBuf);
      if (prepRes.header.command !== ZK_COMMANDS.CMD_ACK_OK) {
        throw new Error(`CMD_PREPARE_DATA rejected for uid=${finger.uid} fid=${finger.fid}`);
      }

      const chunkSize = 1024;
      for (let offset = 0; offset < templateBytes.length; offset += chunkSize) {
        const chunk = templateBytes.subarray(offset, offset + chunkSize);
        const dataRes = await this.sendCommand(ZK_COMMANDS.CMD_DATA, chunk);
        if (dataRes.header.command !== ZK_COMMANDS.CMD_ACK_OK) {
          await this.freeData();
          throw new Error(`CMD_DATA rejected while uploading template for uid=${finger.uid}`);
        }
      }

      const writeRes = await this.sendCommand(ZK_COMMANDS.CMD_TMP_WRITE, header);
      await this.freeData();
      if (writeRes.header.command !== ZK_COMMANDS.CMD_ACK_OK) {
        throw new Error(
          `CMD_TMP_WRITE rejected for uid=${finger.uid} fid=${finger.fid} (code ${writeRes.header.command})`
        );
      }
    });
  }

  async getAttendances(): Promise<ZkAttendanceRaw[]> {
    return this.enqueue(async () => {
      // Standard pyzk convention: CMD_ATTLOG_RRQ with fct=0 returns length-prefixed attendance buffer
      const buf = await this.readWithBuffer(ZK_COMMANDS.CMD_ATTLOG_RRQ, 0);
      if (buf.length > 0) {
        return parseAttendanceBuffer(buf);
      }
      const fallbackBuf = await this.readWithBuffer(ZK_COMMANDS.CMD_DB_RRQ, FCT.ATTLOG);
      return parseAttendanceBuffer(fallbackBuf);
    });
  }

  async clearAttendanceLog(): Promise<void> {
    await this.enqueue(async () => {
      const res = await this.sendCommand(ZK_COMMANDS.CMD_CLEAR_ATTLOG);
      if (res.header.command !== ZK_COMMANDS.CMD_ACK_OK) {
        throw new Error(`CMD_CLEAR_ATTLOG failed (code ${res.header.command})`);
      }
    });
  }

  async testVoice(index = 24): Promise<void> {
    await this.enqueue(async () => {
      const buf = Buffer.alloc(4);
      buf.writeUInt32LE(index >>> 0, 0);
      await this.sendCommand(ZK_COMMANDS.CMD_TESTVOICE, buf);
    });
  }

  async startRealTimeLog(
    onPunch: (record: ZkAttendanceRaw) => void,
    onDisconnect?: (err?: Error) => void
  ): Promise<() => Promise<void>> {
    const flags = Buffer.alloc(4);
    flags.writeUInt32LE(EF.ATTLOG, 0);
    const res = await this.enqueue(() => this.sendCommand(ZK_COMMANDS.CMD_REG_EVENT, flags));
    if (res.header.command !== ZK_COMMANDS.CMD_ACK_OK) {
      throw new Error(`Failed to register real-time events (code ${res.header.command})`);
    }

    let stopped = false;

    const handleFrame = (frame: Buffer) => {
      if (frame.length < 8) return;
      const hdr = parseZkHeader(frame);
      if (hdr.command === ZK_COMMANDS.CMD_REG_EVENT) {
        const punch = parseRealtimeAttendance(frame.subarray(8));
        if (punch) {
          onPunch(punch);
        }
        // Acknowledge event back to terminal
        const ack = createZkPayload(ZK_COMMANDS.CMD_ACK_OK, this.sessionId, hdr.replyId);
        if (this.protocol === 'tcp' && this.tcpSocket && !this.tcpSocket.destroyed) {
          this.tcpSocket.write(wrapTcpPacket(ack));
        } else if (this.protocol === 'udp' && this.udpSocket) {
          this.udpSocket.send(ack, this.port, this.ip);
        }
      }
    };

    const onTcpData = (chunk: Buffer) => {
      try {
        this.tcpBuffer = Buffer.concat([this.tcpBuffer, chunk]);
        let frame = this.tryExtractTcpFrame();
        while (frame) {
          handleFrame(frame);
          frame = this.tryExtractTcpFrame();
        }
      } catch (err) {
        notifyDisconnect(err instanceof Error ? err : new Error(String(err)));
      }
    };

    const notifyDisconnect = (err?: Error) => {
      if (stopped) return;
      stopped = true;
      this.connected = false;
      onDisconnect?.(err);
    };

    const onTcpClose = () => notifyDisconnect(new Error('Terminal closed live event connection'));
    const onTcpError = (err: Error) => notifyDisconnect(err);
    const onUdpMsg = (msg: Buffer) => handleFrame(msg);
    const onUdpError = (err: Error) => notifyDisconnect(err);

    if (this.protocol === 'tcp' && this.tcpSocket) {
      this.tcpSocket.on('data', onTcpData);
      this.tcpSocket.once('close', onTcpClose);
      this.tcpSocket.once('error', onTcpError);
    } else if (this.protocol === 'udp' && this.udpSocket) {
      this.udpSocket.on('message', onUdpMsg);
      this.udpSocket.once('error', onUdpError);
    }

    return async () => {
      stopped = true;
      if (this.tcpSocket) {
        this.tcpSocket.off('data', onTcpData);
        this.tcpSocket.off('close', onTcpClose);
        this.tcpSocket.off('error', onTcpError);
      }
      if (this.udpSocket) {
        this.udpSocket.off('message', onUdpMsg);
        this.udpSocket.off('error', onUdpError);
      }
      if (this.connected) {
        try {
          const zeroFlags = Buffer.alloc(4, 0);
          await this.enqueue(() => this.sendCommand(ZK_COMMANDS.CMD_REG_EVENT, zeroFlags));
        } catch {
          // Ignore cleanup errors
        }
      }
    };
  }
}

export { calculateChecksum };
