import assert from 'node:assert/strict'
import test from 'node:test'
import { DEMO_HEADER_SIZE, NETMSG_INFO_SIZE } from '../src/demo/container.ts'
import { LiveReplayDecoder } from '../src/demo/live.ts'
import { FrameType } from '../src/demo/types.ts'

function header() {
  const buffer = Buffer.alloc(DEMO_HEADER_SIZE)
  buffer.write('HLDEMO')
  buffer.writeInt32LE(5, 8)
  buffer.writeInt32LE(48, 12)
  buffer.write('bounce', 16)
  buffer.write('valve', 276)
  return buffer
}

function frame(type, time, payload) {
  const body = payload ? NETMSG_INFO_SIZE + 4 + payload.length : 0
  const buffer = Buffer.alloc(9 + body)
  buffer.writeUInt8(type)
  buffer.writeFloatLE(time, 1)
  if (payload) {
    buffer.writeInt32LE(payload.length, 9 + NETMSG_INFO_SIZE)
    payload.copy(buffer, 9 + NETMSG_INFO_SIZE + 4)
  }
  return buffer
}

test('waits for complete live frames and stops before the archive directory', () => {
  const decoder = new LiveReplayDecoder()
  const start = Buffer.concat([header(), frame(FrameType.NextSection, 0), frame(FrameType.DemoStart, 0)])
  const message = frame(FrameType.NetMsg, 3, Buffer.from([1]))
  for (const byte of start) decoder.push(Uint8Array.of(byte))
  decoder.push(message.subarray(0, -1))
  assert.equal(decoder.snapshot(), undefined)
  decoder.push(message.subarray(-1))
  assert.equal(decoder.snapshot()?.duration, 3)
  assert.equal(decoder.snapshot()?.mapName, 'bounce')
  decoder.push(Buffer.concat([frame(FrameType.NextSection, 4), Buffer.from([255, 254, 253])]))
  assert.equal(decoder.snapshot()?.duration, 3)
})

test('rejects an invalid packet size before reading the payload', () => {
  const decoder = new LiveReplayDecoder()
  const malformed = frame(FrameType.NetMsg, 1, Buffer.from([1]))
  malformed.writeInt32LE(-1, 9 + NETMSG_INFO_SIZE)
  decoder.push(header())
  assert.throws(() => decoder.push(malformed), /Invalid demo network frame length/)
})
