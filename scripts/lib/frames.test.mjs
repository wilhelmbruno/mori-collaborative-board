import test from 'node:test';
import assert from 'node:assert/strict';

import { Msg, encodeFrame, decodeFrame } from './frames.mjs';

test('encodes and decodes a frame', () => {
  const frame = encodeFrame(Msg.EDIT, { op: 'upsert_element', n: 1 });
  assert.equal(frame.readUInt16BE(0), 1);
  assert.equal(frame.readUInt8(2), Msg.EDIT);
  assert.equal(frame.readUInt8(7), 0);
  assert.deepEqual(decodeFrame(frame), {
    msgType: Msg.EDIT,
    payload: { op: 'upsert_element', n: 1 },
  });
});

test('decodes from an ArrayBuffer like a WebSocket message', () => {
  const frame = encodeFrame(Msg.HELLO, { clientVersion: 1 });
  const arrayBuffer = frame.buffer.slice(
    frame.byteOffset,
    frame.byteOffset + frame.byteLength,
  );
  assert.deepEqual(decodeFrame(arrayBuffer), {
    msgType: Msg.HELLO,
    payload: { clientVersion: 1 },
  });
});
