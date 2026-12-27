import {
  MACHINE_PREPARE_DATA_1,
  MACHINE_PREPARE_DATA_2,
  USHRT_MAX,
} from './constants';
import type { ZkFingerprint, ZkUser } from '../../shared/types';

export interface ZkHeader {
  command: number;
  checksum: number;
  sessionId: number;
  replyId: number;
}

export interface ZkAttendanceRaw {
  uid: number;
  user_id: string;
  timestamp: string;
  status: number;
  punch: number;
}

/**
 * Computes ZKTeco 16-bit one's complement checksum over an array of 16-bit LE words.
 */
export function calculateChecksum(buf: Buffer): number {
  let chksum = 0;
  let i = 0;

  while (i + 1 < buf.length) {
    chksum += buf.readUInt16LE(i);
    if (chksum > USHRT_MAX) {
      chksum -= USHRT_MAX;
    }
    i += 2;
  }

  if (i < buf.length) {
    chksum += buf[i];
    if (chksum > USHRT_MAX) {
      chksum -= USHRT_MAX;
    }
  }

  // Standard 16-bit one's complement (verified against live ZKTeco hardware)
  return (~chksum) & 0xffff;
}

/**
 * Builds a raw 8-byte ZK header + payload packet.
 */
export function createZkPayload(
  command: number,
  sessionId: number,
  replyId: number,
  data: Buffer = Buffer.alloc(0)
): Buffer {
  const buf = Buffer.alloc(8 + data.length);
  buf.writeUInt16LE(command & 0xffff, 0);
  buf.writeUInt16LE(0, 2);
  buf.writeUInt16LE(sessionId & 0xffff, 4);
  buf.writeUInt16LE(replyId & 0xffff, 6);
  if (data.length > 0) {
    data.copy(buf, 8);
  }
  const chksum = calculateChecksum(buf);
  buf.writeUInt16LE(chksum, 2);
  return buf;
}

/**
 * Wraps a raw ZK payload in the 8-byte TCP framing header (0x5050, 0x7D82, uint32 length).
 */
export function wrapTcpPacket(zkPayload: Buffer): Buffer {
  const tcp = Buffer.alloc(8 + zkPayload.length);
  tcp.writeUInt16LE(MACHINE_PREPARE_DATA_1, 0);
  tcp.writeUInt16LE(MACHINE_PREPARE_DATA_2, 2);
  tcp.writeUInt32LE(zkPayload.length, 4);
  zkPayload.copy(tcp, 8);
  return tcp;
}

/**
 * Checks if buffer starts with ZKTeco TCP magic bytes [0x50, 0x50, 0x82, 0x7D].
 */
export function hasTcpHeader(buf: Buffer): boolean {
  return (
    buf.length >= 8 &&
    buf.readUInt16LE(0) === MACHINE_PREPARE_DATA_1 &&
    buf.readUInt16LE(2) === MACHINE_PREPARE_DATA_2
  );
}

/**
 * Parses the 8-byte ZK header from a stripped payload buffer.
 */
export function parseZkHeader(buf: Buffer): ZkHeader {
  if (buf.length < 8) {
    throw new Error(`Invalid ZKTeco packet length: ${buf.length}`);
  }
  return {
    command: buf.readUInt16LE(0),
    checksum: buf.readUInt16LE(2),
    sessionId: buf.readUInt16LE(4),
    replyId: buf.readUInt16LE(6),
  };
}

/**
 * Implements ZKTeco CommKey scrambling algorithm (exact match with pyzk make_commkey).
 */
export function makeCommKey(key: number, sessionId: number, ticks = 50): Buffer {
  let k = 0;
  for (let i = 0; i < 32; i++) {
    if ((key & (1 << i)) !== 0) {
      k = ((k << 1) | 1) >>> 0;
    } else {
      k = (k << 1) >>> 0;
    }
  }
  k = (k + sessionId) >>> 0;

  const packed = Buffer.alloc(4);
  packed.writeUInt32LE(k, 0);

  // XOR with 'ZKSO'
  const b0 = packed[0] ^ 'Z'.charCodeAt(0);
  const b1 = packed[1] ^ 'K'.charCodeAt(0);
  const b2 = packed[2] ^ 'S'.charCodeAt(0);
  const b3 = packed[3] ^ 'O'.charCodeAt(0);

  const swapped = Buffer.from([b2, b3, b0, b1]);
  const B = ticks & 0xff;
  const out = Buffer.from([
    swapped[0] ^ B,
    swapped[1] ^ B,
    B,
    swapped[3] ^ B,
  ]);
  return out;
}

/**
 * Formats a Date in local wall-clock time as 'YYYY-MM-DD HH:MM:SS' (matching Hajiri Laravel DB format).
 */
export function formatLocalDateTime(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * Decodes ZKTeco packed 32-bit unsigned integer timestamp to local Date.
 */
export function decodeZkTime(raw: number): Date {
  let t = raw >>> 0;
  const second = t % 60;
  t = Math.floor(t / 60);
  const minute = t % 60;
  t = Math.floor(t / 60);
  const hour = t % 24;
  t = Math.floor(t / 24);
  const day = (t % 31) + 1;
  t = Math.floor(t / 31);
  const month = (t % 12) + 1;
  t = Math.floor(t / 12);
  const year = t + 2000;
  return new Date(year, month - 1, day, hour, minute, second);
}

/**
 * Encodes a local Date into ZKTeco packed 32-bit unsigned integer timestamp.
 */
export function encodeZkTime(date: Date): number {
  const year = Math.max(2000, date.getFullYear()) - 2000;
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hour = date.getHours();
  const minute = date.getMinutes();
  const second = date.getSeconds();

  return (
    ((((year * 12 + month - 1) * 31 + day - 1) * 24 + hour) * 60 + minute) * 60 +
    second
  ) >>> 0;
}

function readNullTerminated(buf: Buffer, start: number, length: number, encoding: BufferEncoding = 'utf8'): string {
  const slice = buf.subarray(start, Math.min(start + length, buf.length));
  const nullIdx = slice.indexOf(0);
  const trimmed = nullIdx >= 0 ? slice.subarray(0, nullIdx) : slice;
  return trimmed.toString(encoding).trim();
}

/**
 * Parses ZKTeco user buffer (supports both 72-byte modern K20 Pro format and 28-byte legacy format).
 */
export function parseUsersBuffer(buffer: Buffer, encoding: BufferEncoding = 'utf8'): ZkUser[] {
  if (buffer.length < 4) return [];

  // First 4 bytes are total payload length prefix on standard CMD_USERTEMP_RRQ / FCT_USER responses
  let data = buffer;
  const declaredLen = buffer.readUInt32LE(0);
  if (
    declaredLen > 0 &&
    declaredLen === buffer.length - 4 &&
    (declaredLen % 72 === 0 || declaredLen % 28 === 0)
  ) {
    data = buffer.subarray(4);
  } else if (
    buffer.length % 72 !== 0 &&
    buffer.length % 28 !== 0 &&
    ((buffer.length - 4) % 72 === 0 || (buffer.length - 4) % 28 === 0)
  ) {
    data = buffer.subarray(4);
  }

  const users: ZkUser[] = [];

  if (data.length % 72 === 0) {
    for (let offset = 0; offset + 72 <= data.length; offset += 72) {
      const rec = data.subarray(offset, offset + 72);
      const uid = rec.readUInt16LE(0);
      const privilege = rec.readUInt8(2);
      const password = readNullTerminated(rec, 3, 8, encoding);
      const name = readNullTerminated(rec, 11, 24, encoding);
      const card = rec.readUInt32LE(35);
      const group_id = readNullTerminated(rec, 40, 7, encoding);
      const user_id = readNullTerminated(rec, 48, 24, encoding) || String(uid);

      users.push({
        uid,
        user_id,
        name: name || `User ${user_id}`,
        privilege,
        password,
        group_id,
        card,
      });
    }
    return users;
  }

  if (data.length % 28 === 0) {
    for (let offset = 0; offset + 28 <= data.length; offset += 28) {
      const rec = data.subarray(offset, offset + 28);
      const uid = rec.readUInt16LE(0);
      const privilege = rec.readUInt8(2);
      const password = readNullTerminated(rec, 3, 5, encoding);
      const name = readNullTerminated(rec, 8, 8, encoding);
      const card = rec.readUInt32LE(16);
      const group_id = String(rec.readUInt8(21));
      const userIdNum = rec.readUInt32LE(24);
      const user_id = userIdNum > 0 ? String(userIdNum) : String(uid);

      users.push({
        uid,
        user_id,
        name: name || `User ${user_id}`,
        privilege,
        password,
        group_id: group_id === '0' ? '' : group_id,
        card,
      });
    }
    return users;
  }

  return users;
}

/**
 * Encodes a ZkUser into the 72-byte CMD_USER_WRQ buffer (standard on K20 Pro & modern ZKTeco terminals).
 */
export function encodeUser72(user: ZkUser): Buffer {
  const buf = Buffer.alloc(72, 0);
  buf.writeUInt16LE(user.uid & 0xffff, 0);
  buf.writeUInt8(user.privilege & 0xff, 2);
  // Leave at least 1 trailing null byte in every fixed-width C string slot (safe for multi-byte UTF-8)
  buf.write(user.password || '', 3, 7, 'utf8');
  buf.write(user.name || '', 11, 23, 'utf8');
  buf.writeUInt32LE((user.card || 0) >>> 0, 35);
  buf.writeUInt8(0, 39);
  buf.write(user.group_id || '', 40, 6, 'utf8');
  buf.writeUInt8(0, 47);
  buf.write(user.user_id || String(user.uid), 48, 23, 'utf8');
  return buf;
}

/**
 * Parses ZKTeco attendance buffer (supports 40-byte modern, 16-byte, and 8-byte formats).
 */
export function parseAttendanceBuffer(buffer: Buffer): ZkAttendanceRaw[] {
  if (buffer.length < 4) return [];

  let data = buffer;
  const declaredLen = buffer.readUInt32LE(0);
  if (
    declaredLen > 0 &&
    declaredLen === buffer.length - 4 &&
    (declaredLen % 40 === 0 || declaredLen % 16 === 0 || declaredLen % 8 === 0)
  ) {
    data = buffer.subarray(4);
  } else if (
    buffer.length % 40 !== 0 &&
    buffer.length % 16 !== 0 &&
    buffer.length % 8 !== 0 &&
    ((buffer.length - 4) % 40 === 0 ||
      (buffer.length - 4) % 16 === 0 ||
      (buffer.length - 4) % 8 === 0)
  ) {
    data = buffer.subarray(4);
  }

  const records: ZkAttendanceRaw[] = [];

  if (data.length % 40 === 0) {
    for (let offset = 0; offset + 40 <= data.length; offset += 40) {
      const rec = data.subarray(offset, offset + 40);
      const uid = rec.readUInt16LE(0);
      const user_id = readNullTerminated(rec, 2, 24, 'ascii') || String(uid);
      const status = rec.readUInt8(26);
      const rawTime = rec.readUInt32LE(27);
      const punch = rec.readUInt8(31);
      const dt = decodeZkTime(rawTime);

      records.push({
        uid,
        user_id,
        timestamp: formatLocalDateTime(dt),
        status,
        punch,
      });
    }
    return records;
  }

  if (data.length % 16 === 0) {
    for (let offset = 0; offset + 16 <= data.length; offset += 16) {
      const rec = data.subarray(offset, offset + 16);
      const uid = rec.readUInt32LE(0);
      const status = rec.readUInt8(4);
      const rawTime = rec.readUInt32LE(5);
      const punch = rec.readUInt8(9);
      const dt = decodeZkTime(rawTime);

      records.push({
        uid,
        user_id: String(uid),
        timestamp: formatLocalDateTime(dt),
        status,
        punch,
      });
    }
    return records;
  }

  if (data.length % 8 === 0) {
    for (let offset = 0; offset + 8 <= data.length; offset += 8) {
      const rec = data.subarray(offset, offset + 8);
      const uid = rec.readUInt16LE(0);
      const status = rec.readUInt8(2);
      const rawTime = rec.readUInt32LE(3);
      const punch = rec.readUInt8(7);
      const dt = decodeZkTime(rawTime);

      records.push({
        uid,
        user_id: String(uid),
        timestamp: formatLocalDateTime(dt),
        status,
        punch,
      });
    }
    return records;
  }

  return records;
}

/**
 * Generates pyzk-compatible fingerprint preview mark (first 8 bytes hex ... last 8 bytes hex).
 */
export function buildFingerprintMark(templateHex: string): string {
  if (templateHex.length <= 32) {
    return templateHex;
  }
  return `${templateHex.slice(0, 16)}...${templateHex.slice(-16)}`;
}

/**
 * Parses ZKTeco fingerprint templates buffer (FCT_FINGERTMP).
 * Each template record: [size: uint16LE][uid: uint16LE][fid: uint8][valid: uint8][template: size - 6 bytes]
 */
export function parseTemplatesBuffer(
  buffer: Buffer,
  uidToUserId?: Map<number, string>
): ZkFingerprint[] {
  if (buffer.length < 4) return [];

  let offset = 0;
  const declaredLen = buffer.readUInt32LE(0);
  if (declaredLen > 0 && declaredLen === buffer.length - 4) {
    offset = 4;
  } else if (
    buffer.length > 10 &&
    buffer.readUInt16LE(4) >= 6 &&
    buffer.readUInt16LE(4) <= buffer.length - 4 &&
    (buffer.readUInt16LE(0) < 6 || buffer.readUInt16LE(0) > buffer.length)
  ) {
    offset = 4;
  }

  const templates: ZkFingerprint[] = [];
  while (offset + 6 <= buffer.length) {
    const recordSize = buffer.readUInt16LE(offset);
    if (recordSize < 6 || offset + recordSize > buffer.length) {
      break;
    }

    const uid = buffer.readUInt16LE(offset + 2);
    const fid = buffer.readUInt8(offset + 4);
    const valid = buffer.readUInt8(offset + 5);
    const rawTemplate = buffer.subarray(offset + 6, offset + recordSize);
    const templateHex = rawTemplate.toString('hex');

    if (rawTemplate.length > 0) {
      templates.push({
        uid,
        user_id: uidToUserId?.get(uid) ?? String(uid),
        fid,
        size: rawTemplate.length,
        valid,
        template: templateHex,
        mark: buildFingerprintMark(templateHex),
      });
    }

    offset += recordSize;
  }

  return templates;
}

/**
 * Encodes a single fingerprint template for writing back to a ZKTeco device.
 */
export function encodeTemplateWritePayload(finger: ZkFingerprint): {
  header: Buffer;
  templateBytes: Buffer;
} {
  const templateBytes = Buffer.from(finger.template, 'hex');
  const header = Buffer.alloc(6);
  header.writeUInt16LE(finger.uid & 0xffff, 0);
  header.writeUInt8(finger.fid & 0xff, 2);
  header.writeUInt8((finger.valid ?? 1) & 0xff, 3);
  header.writeUInt16LE(templateBytes.length & 0xffff, 4);
  return { header, templateBytes };
}

/**
 * Parses a live real-time attendance event packet (CMD_REG_EVENT / EF_ATTLOG).
 */
export function parseRealtimeAttendance(payload: Buffer): ZkAttendanceRaw | null {
  if (payload.length >= 32) {
    const user_id = readNullTerminated(payload, 0, 24, 'ascii');
    const status = payload.readUInt8(24);
    const punch = payload.readUInt8(25);
    const year = 2000 + payload.readUInt8(26);
    const month = payload.readUInt8(27);
    const day = payload.readUInt8(28);
    const hour = payload.readUInt8(29);
    const minute = payload.readUInt8(30);
    const second = payload.readUInt8(31);
    const dt = new Date(year, month - 1, day, hour, minute, second);
    return {
      uid: Number.parseInt(user_id, 10) || 0,
      user_id,
      timestamp: formatLocalDateTime(dt),
      status,
      punch,
    };
  }
  if (payload.length >= 12) {
    const uid = payload.readUInt16LE(0);
    const status = payload.readUInt8(2);
    const punch = payload.readUInt8(3);
    const year = 2000 + payload.readUInt8(4);
    const month = payload.readUInt8(5);
    const day = payload.readUInt8(6);
    const hour = payload.readUInt8(7);
    const minute = payload.readUInt8(8);
    const second = payload.readUInt8(9);
    const dt = new Date(year, month - 1, day, hour, minute, second);
    return {
      uid,
      user_id: String(uid),
      timestamp: formatLocalDateTime(dt),
      status,
      punch,
    };
  }
  return null;
}
