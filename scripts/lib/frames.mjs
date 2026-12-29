// Minimal wire-protocol frame helpers shared by smoke scripts.
// Layout (see docs/architecture/protocol.md and scripts/e2e.mjs):
//   uint16 BE version (1) | uint8 type | uint32 BE JSON length | uint8 flags (0) | UTF-8 JSON

export const Msg = Object.freeze({
  HELLO: 1,
  WELCOME: 2,
  EDIT: 4,
  APPLY: 5,
});

export function encodeFrame(msgType, payload = {}) {
  const json = Buffer.from(JSON.stringify(payload));
  const buf = Buffer.alloc(8 + json.length);
  buf.writeUInt16BE(1, 0);
  buf.writeUInt8(msgType, 2);
  buf.writeUInt32BE(json.length, 3);
  buf.writeUInt8(0, 7);
  json.copy(buf, 8);
  return buf;
}

export function decodeFrame(data) {
  const b = Buffer.from(data);
  const msgType = b.readUInt8(2);
  const len = b.readUInt32BE(3);
  const payload = JSON.parse(b.subarray(8, 8 + len).toString('utf8'));
  return { msgType, payload };
}
