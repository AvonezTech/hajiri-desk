import { describe, expect, it } from 'vitest';
import {
  buildFingerprintMark,
  calculateChecksum,
  createZkPayload,
  decodeZkTime,
  encodeUser72,
  encodeZkTime,
  hasTcpHeader,
  makeCommKey,
  parseAttendanceBuffer,
  parseTemplatesBuffer,
  parseUsersBuffer,
  parseZkHeader,
  wrapTcpPacket,
  ZK_COMMANDS,
} from '../src/server/zkteco';

describe('ZKTeco binary protocol codec', () => {
  it('encodes and decodes ZKTeco packed 32-bit timestamps accurately', () => {
    const dt = new Date(2026, 11, 16, 9, 45, 30); // 2026-12-16 09:45:30
    const encoded = encodeZkTime(dt);
    const decoded = decodeZkTime(encoded);

    expect(decoded.getFullYear()).toBe(2026);
    expect(decoded.getMonth()).toBe(11);
    expect(decoded.getDate()).toBe(16);
    expect(decoded.getHours()).toBe(9);
    expect(decoded.getMinutes()).toBe(45);
    expect(decoded.getSeconds()).toBe(30);
  });

  it('builds valid ZK packets with TCP framing and checksums', () => {
    const zkPayload = createZkPayload(ZK_COMMANDS.CMD_CONNECT, 0, 65534);
    const header = parseZkHeader(zkPayload);
    expect(header.command).toBe(ZK_COMMANDS.CMD_CONNECT);
    expect(header.sessionId).toBe(0);
    expect(header.replyId).toBe(65534);

    // Zeroing checksum field and recalculating must match
    const copy = Buffer.from(zkPayload);
    copy.writeUInt16LE(0, 2);
    expect(calculateChecksum(copy)).toBe(header.checksum);
    // Validating a complete packet including its checksum yields 0 in one's complement arithmetic
    expect(calculateChecksum(zkPayload)).toBe(0);

    // Exact match against real ZKTeco K40 hardware wire packets
    const connectPkt = createZkPayload(ZK_COMMANDS.CMD_CONNECT, 0, 0);
    expect(connectPkt.readUInt16LE(2)).toBe(0xfc17);

    const k40Reply = Buffer.from('d00704b32b450000', 'hex');
    expect(calculateChecksum(k40Reply)).toBe(0);

    const tcp = wrapTcpPacket(zkPayload);
    expect(hasTcpHeader(tcp)).toBe(true);
    expect(tcp.readUInt32LE(4)).toBe(zkPayload.length);
  });

  it('generates 4-byte scrambled CommKey payload', () => {
    const auth = makeCommKey(123456, 42, 50);
    expect(auth.length).toBe(4);
    expect(auth[2]).toBe(50);
  });

  it('round-trips 72-byte ZKTeco user records', () => {
    const rec = encodeUser72({
      uid: 7,
      user_id: '1042',
      name: 'Sita Gurung',
      privilege: 14,
      password: '123',
      group_id: '2',
      card: 987654,
    });
    expect(rec.length).toBe(72);

    const prefixed = Buffer.alloc(4 + 72);
    prefixed.writeUInt32LE(72, 0);
    rec.copy(prefixed, 4);

    const users = parseUsersBuffer(prefixed);
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({
      uid: 7,
      user_id: '1042',
      name: 'Sita Gurung',
      privilege: 14,
      password: '123',
      group_id: '2',
      card: 987654,
    });
  });

  it('parses 40-byte attendance buffers cleanly', () => {
    const dt = new Date(2026, 11, 16, 8, 55, 10);
    const rec = Buffer.alloc(40, 0);
    rec.writeUInt16LE(3, 0);
    rec.write('1042', 2, 'ascii');
    rec.writeUInt8(1, 26); // Fingerprint
    rec.writeUInt32LE(encodeZkTime(dt), 27);
    rec.writeUInt8(0, 31); // Check In

    const prefixed = Buffer.alloc(4 + 40);
    prefixed.writeUInt32LE(40, 0);
    rec.copy(prefixed, 4);

    const logs = parseAttendanceBuffer(prefixed);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toEqual({
      uid: 3,
      user_id: '1042',
      timestamp: '2026-12-16 08:55:10',
      status: 1,
      punch: 0,
    });

    // Also handles unprefixed raw 40-byte attendance buffers (including edge case uid=40)
    const rawRec = Buffer.alloc(40, 0);
    rawRec.writeUInt16LE(40, 0);
    rawRec.write('40', 2, 'ascii');
    rawRec.writeUInt8(1, 26);
    rawRec.writeUInt32LE(encodeZkTime(dt), 27);
    rawRec.writeUInt8(1, 31);
    const rawLogs = parseAttendanceBuffer(rawRec);
    expect(rawLogs).toHaveLength(1);
    expect(rawLogs[0].uid).toBe(40);
    expect(rawLogs[0].punch).toBe(1);
  });

  it('parses fingerprint template buffers with pyzk-compatible hex and mark', () => {
    const tplBytes = Buffer.from('0102030405060708aabbccddeeff00112233445566778899', 'hex');
    const recSize = 6 + tplBytes.length;
    const buf = Buffer.alloc(4 + recSize);
    buf.writeUInt32LE(recSize, 0);
    buf.writeUInt16LE(recSize, 4);
    buf.writeUInt16LE(5, 6); // uid
    buf.writeUInt8(6, 8); // fid (Right Index)
    buf.writeUInt8(1, 9); // valid
    tplBytes.copy(buf, 10);

    const parsed = parseTemplatesBuffer(buf, new Map([[5, '500']]));
    expect(parsed).toHaveLength(1);
    expect(parsed[0].uid).toBe(5);
    expect(parsed[0].user_id).toBe('500');
    expect(parsed[0].fid).toBe(6);
    expect(parsed[0].size).toBe(tplBytes.length);
    expect(parsed[0].mark).toBe(buildFingerprintMark(tplBytes.toString('hex')));
  });
});
