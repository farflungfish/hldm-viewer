import { ByteReader } from '../core/ByteReader.ts'
import { DEMO_HEADER_SIZE, netMsgPayload, nextFrameOffset, readFrameHeader, readHeader } from './container.ts'
import { createReplayParser, type Replay } from './replay.ts'
import { FrameType } from './types.ts'

export const LIVE_HISTORY_SECONDS = 45
const MAX_FRAME_BYTES = 1024 * 1024

/**
 * The HLTV recorder writes a sign-on section and then the playback frames to
 * the same file. The directory offset is only filled in when recording stops.
 * Consume complete frames as they arrive, retaining an unfinished tail.
 */
export class LiveReplayDecoder {
  private tail = new Uint8Array(0)
  private parser?: ReturnType<typeof createReplayParser>
  private playback = false
  private finished = false

  push(chunk: Uint8Array): void {
    if (this.finished) return
    let bytes = chunk
    if (this.tail.length) {
      bytes = new Uint8Array(this.tail.length + chunk.length)
      bytes.set(this.tail)
      bytes.set(chunk, this.tail.length)
    }

    let offset = 0
    if (!this.parser) {
      if (bytes.length < DEMO_HEADER_SIZE) {
        this.tail = bytes.slice()
        return
      }
      this.parser = createReplayParser(readHeader(bytes))
      offset = DEMO_HEADER_SIZE
    }

    const reader = new ByteReader(bytes)
    while (offset + 9 <= bytes.length) {
      const frame = readFrameHeader(reader, offset)
      if (frame.type === FrameType.NextSection) {
        if (this.playback) {
          this.finished = true
          this.tail = new Uint8Array(0)
          return
        }
        this.playback = true
        offset = frame.bodyOffset
        continue
      }

      let next: number
      try {
        next = nextFrameOffset(reader, frame)
      } catch (error) {
        if (error instanceof RangeError) break
        throw error
      }
      if (next < frame.bodyOffset || next - offset > MAX_FRAME_BYTES) throw new Error('Invalid live HLTV frame length')
      if (next > bytes.length) break
      const payload = frame.type === FrameType.NetMsg || frame.type === FrameType.NetMsgStart
        ? netMsgPayload(reader, frame) : undefined
      this.parser.consume(this.playback ? frame.time : undefined, payload)
      offset = next
    }
    this.tail = bytes.slice(offset)
    this.parser.discardBefore(this.parser.duration - LIVE_HISTORY_SECONDS)
  }

  snapshot(): Replay | undefined {
    if (!this.playback || !this.parser || this.parser.duration <= 0) return undefined
    return this.parser.snapshot()
  }
}
