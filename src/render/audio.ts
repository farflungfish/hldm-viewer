import * as THREE from 'three'
import type { GaussCharge } from '../demo/weapons.ts'
import type { SoundEvent } from '../demo/replay.ts'
import type { ReplayEffect } from '../demo/effects.ts'
import { quakeToVector } from './coords.ts'

/**
 * Plays a replay's sounds through WebAudio, positioned in the world.
 *
 * The demo gives an ordered list of cues; playback walks that list in step with
 * the transport, so the audio follows scrubbing and speed changes rather than
 * running on a clock of its own.
 */

/**
 * Distance at which a sound is still at full volume. GoldSrc units are roughly
 * an inch, and its default attenuation reaches about this far before it starts
 * dropping off noticeably.
 */
const REFERENCE_DISTANCE = 180
/** Beyond this a sound contributes nothing and is not worth a node. */
const MAX_DISTANCE = 4000

/**
 * A single entity re-firing the same sample inside this window is ignored.
 * Keyed per entity, not per sample: two players landing a footstep in the same
 * tick are two footsteps and should both be heard from their own directions.
 */
const DEDUPE_WINDOW = 0.05

// A starting gunshot should not cut off an earlier shot or be silenced by a
// burst from players far from the camera.
const MAX_TRANSIENT_VOICES = 48
const SAMPLE_GRACE_PERIOD = 0.35

/** Time jump beyond which we assume a seek and drop everything in between. */
const SEEK_THRESHOLD = 1.0
const GAUSS_SAMPLE = 'ambience/pulsemachine.wav'
const EGON_SAMPLE = 'weapons/egon_run3.wav'

export interface AudioOptions {
  baseUrl: string
  volume: number
}

type SoundPosition = (entity: number, time: number) => THREE.Vector3 | null

interface TransientVoice {
  source: AudioBufferSourceNode
  panner?: PannerNode
  movingEntity: number
}

export class ReplayAudio {
  private readonly context: AudioContext
  private readonly master: GainNode
  private readonly limiter: DynamicsCompressorNode
  private readonly baseUrl: string
  /** Decoded samples, and `null` for ones the server named but we cannot serve. */
  private readonly buffers = new Map<string, AudioBuffer | null>()
  private readonly pending = new Set<string>()
  private readonly loopVoices = new Map<string, { source: AudioBufferSourceNode; panner: PannerNode }>()

  private cues: SoundEvent[] = []
  private queued: SoundEvent[] = []
  private readonly transientVoices = new Set<TransientVoice>()
  private egon: Extract<ReplayEffect, { kind: 'egon' }>[] = []
  /** Index of the next cue to consider; playback is a walk over `cues`. */
  private cursor = 0
  private preloadCursor = 0
  private lastTime = 0
  /** Last emission of each `sample|entity` pair, to collapse retriggers. */
  private readonly lastPlayed = new Map<string, number>()

  private readonly scratch = new THREE.Vector3()

  constructor(options: AudioOptions) {
    this.baseUrl = options.baseUrl
    this.context = new AudioContext()
    this.master = this.context.createGain()
    this.master.gain.value = options.volume
    this.limiter = this.context.createDynamicsCompressor()
    this.limiter.threshold.value = -8
    this.limiter.ratio.value = 5
    this.master.connect(this.limiter).connect(this.context.destination)
  }

  get volume(): number {
    return this.master.gain.value
  }

  setVolume(value: number): void {
    this.master.gain.value = Math.max(0, Math.min(value, 1))
  }

  /**
   * Browsers start an `AudioContext` suspended until a gesture, so this has to
   * be called from a real click — the widget's play button.
   */
  resume(): void {
    if (this.context.state === 'suspended') void this.context.resume()
  }

  suspend(): void {
    if (this.context.state === 'running') void this.context.suspend()
  }

  setReplay(sounds: SoundEvent[], time: number, hasCharges: boolean, effects: ReplayEffect[], liveUpdate = false): void {
    this.egon = effects.filter((effect): effect is Extract<ReplayEffect, { kind: 'egon' }> => effect.kind === 'egon')
    if (this.egon.length && !this.buffers.has(EGON_SAMPLE)) void this.load(EGON_SAMPLE)
    if (hasCharges && !this.buffers.has(GAUSS_SAMPLE)) void this.load(GAUSS_SAMPLE)
    const processedThrough = this.cues[this.cursor - 1]?.time ?? -Infinity
    this.cues = sounds
    if (!liveUpdate) {
      this.seek(time)
      return
    }
    this.cursor = this.firstCueAfter(processedThrough, true)
    this.preloadCursor = this.cursor
    this.preload(this.lastTime)
  }

  /** Re-points the cursor after a jump, without playing the skipped cues. */
  seek(time: number): void {
    this.stopLoops()
    for (const voice of this.transientVoices) voice.source.stop()
    this.transientVoices.clear()
    this.queued = []
    this.lastTime = time
    this.lastPlayed.clear()
    this.cursor = this.firstCueAfter(time)
    this.preloadCursor = this.cursor
    this.preload(time)
  }

  private firstCueAfter(time: number, strict = false): number {
    let low = 0
    let high = this.cues.length
    while (low < high) {
      const mid = (low + high) >> 1
      if (this.cues[mid].time < time || (strict && this.cues[mid].time === time)) low = mid + 1
      else high = mid
    }
    return low
  }

  /**
   * Plays everything between the previous frame and `time`.
   *
   * The position callback samples the recorded emitter even when it is off camera.
   */
  update(time: number, camera: THREE.Camera, positionOf: SoundPosition,
    charges: readonly GaussCharge[] = []): void {
    if (this.context.state !== 'running') {
      this.lastTime = time
      return
    }

    // Scrubbing, or playing backwards: resync rather than firing a burst of
    // everything that was skipped over.
    if (time < this.lastTime || time - this.lastTime > SEEK_THRESHOLD) {
      this.seek(time)
      return
    }

    this.preload(time)
    this.updateListener(camera)
    this.updateLoops(charges, time, positionOf)

    for (const voice of this.transientVoices) {
      if (!voice.panner || !voice.movingEntity) continue
      const where = positionOf(voice.movingEntity, time)
      if (where) this.setPannerPosition(voice.panner, where)
    }
    while (this.cursor < this.cues.length && this.cues[this.cursor].time <= time) {
      this.queued.push(this.cues[this.cursor++])
    }

    const waiting: SoundEvent[] = []
    const ready: { cue: SoundEvent; buffer: AudioBuffer; where: THREE.Vector3 | null; priority: number }[] = []
    for (const cue of this.queued) {
      if (time - cue.time > SAMPLE_GRACE_PERIOD) continue
      const buffer = this.buffers.get(cue.path)
      if (buffer === undefined) {
        waiting.push(cue)
        void this.load(cue.path)
        continue
      }
      if (!buffer || cue.volume <= 0) continue
      const where = cue.attenuation === 0 ? null : cue.origin
        ? quakeToVector(...cue.origin) : positionOf(cue.entity, cue.time)
      if (!where && cue.entity > 0 && cue.attenuation !== 0) continue
      const distance = where?.distanceTo(this.scratch) ?? 0
      if (distance > MAX_DISTANCE) continue
      const priority = cue.volume / (1 + distance / REFERENCE_DISTANCE)
      ready.push({ cue, buffer, where, priority })
    }
    this.queued = waiting

    const free = Math.max(0, MAX_TRANSIENT_VOICES - this.transientVoices.size)
    if (ready.length > free) ready.sort((a, b) => b.priority - a.priority)
    for (let i = 0, started = 0; i < ready.length && started < free; i++) {
      const { cue, buffer, where } = ready[i]
      const key = cue.path + '|' + cue.entity
      const previous = this.lastPlayed.get(key)
      if (previous !== undefined && Math.abs(cue.time - previous) < DEDUPE_WINDOW) continue
      this.lastPlayed.set(key, cue.time)
      this.play(cue, buffer, where)
      started++
    }

    // The dedupe keys are per entity and sample, so the map would otherwise
    // grow for the length of the match.
    if (this.lastPlayed.size > 512) {
      for (const [key, at] of this.lastPlayed) {
        if (time - at > DEDUPE_WINDOW) this.lastPlayed.delete(key)
      }
    }

    this.lastTime = time
  }

  private updateLoops(charges: readonly GaussCharge[], time: number, positionOf: SoundPosition): void {
    const active = new Set<string>()
    for (const charge of charges) {
      if (time < charge.start || time >= charge.end) continue
      let pitch = 1
      for (const sample of charge.pitches) {
        if (sample.time > time) break
        pitch = sample.pitch
      }
      this.playLoop(GAUSS_SAMPLE, charge.entity, pitch, active, positionOf(charge.entity, time))
    }
    for (const beam of this.egon) {
      if (time < beam.loopFrom || time >= beam.end) continue
      this.playLoop(EGON_SAMPLE, beam.entity, beam.wide ? 1.25 : 1, active, positionOf(beam.entity, time))
    }
    for (const [key, { source }] of this.loopVoices) {
      if (active.has(key)) continue
      source.stop()
      this.loopVoices.delete(key)
    }
  }

  private playLoop(path: string, slot: number, pitch: number, active: Set<string>,
    where: THREE.Vector3 | null): void {
    const buffer = this.buffers.get(path)
    if (!buffer || !where) return
    const key = path + ':' + slot
    active.add(key)
    let voice = this.loopVoices.get(key)
    if (!voice) {
      const source = this.context.createBufferSource()
      source.buffer = buffer
      source.loop = true
      const panner = this.context.createPanner()
      panner.panningModel = 'equalpower'
      panner.refDistance = REFERENCE_DISTANCE
      panner.maxDistance = MAX_DISTANCE
      source.connect(panner).connect(this.master)
      source.onended = () => panner.disconnect()
      source.start()
      this.loopVoices.set(key, voice = { source, panner })
    }
    this.setPannerPosition(voice.panner, where)
    voice.source.playbackRate.value = pitch
  }

  private stopLoops(): void {
    for (const { source } of this.loopVoices.values()) source.stop()
    this.loopVoices.clear()
  }

  private preload(time: number): void {
    while (this.preloadCursor < this.cues.length && this.cues[this.preloadCursor].time <= time + 4) {
      const { path } = this.cues[this.preloadCursor++]
      if (!this.buffers.has(path)) void this.load(path)
    }
  }

  private updateListener(camera: THREE.Camera): void {
    const listener = this.context.listener
    camera.getWorldPosition(this.scratch)
    const { x, y, z } = this.scratch
    const forward = camera.getWorldDirection(new THREE.Vector3())
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion)

    // The modern properties are AudioParams; Safari still only has the setters.
    if (listener.positionX) {
      listener.positionX.value = x
      listener.positionY.value = y
      listener.positionZ.value = z
      listener.forwardX.value = forward.x
      listener.forwardY.value = forward.y
      listener.forwardZ.value = forward.z
      listener.upX.value = up.x
      listener.upY.value = up.y
      listener.upZ.value = up.z
    } else {
      listener.setPosition(x, y, z)
      listener.setOrientation(forward.x, forward.y, forward.z, up.x, up.y, up.z)
    }
  }

  private play(cue: SoundEvent, buffer: AudioBuffer, where: THREE.Vector3 | null): void {
    const source = this.context.createBufferSource()
    source.buffer = buffer
    source.playbackRate.value = cue.pitch
    const gain = this.context.createGain()
    gain.gain.value = cue.volume
    source.connect(gain)
    const voice: TransientVoice = { source, movingEntity: cue.origin ? 0 : cue.entity }

    if (where) {
      const panner = this.context.createPanner()
      panner.panningModel = 'equalpower'
      panner.distanceModel = 'inverse'
      panner.rolloffFactor = (cue.attenuation ?? 0.8) / 0.8
      panner.refDistance = REFERENCE_DISTANCE
      panner.maxDistance = MAX_DISTANCE
      this.setPannerPosition(panner, where)
      gain.connect(panner).connect(this.master)
      voice.panner = panner
    } else gain.connect(this.master)

    this.transientVoices.add(voice)
    source.onended = () => {
      this.transientVoices.delete(voice)
      source.disconnect()
      gain.disconnect()
      voice.panner?.disconnect()
    }
    source.start()
  }

  private setPannerPosition(panner: PannerNode, where: THREE.Vector3): void {
    if (panner.positionX) {
      panner.positionX.value = where.x
      panner.positionY.value = where.y
      panner.positionZ.value = where.z
    } else {
      panner.setPosition(where.x, where.y, where.z)
    }
  }

  private async load(path: string): Promise<void> {
    if (this.pending.has(path) || !/^[a-z0-9_/-]+\.wav$/i.test(path)) return
    this.pending.add(path)
    try {
      const response = await fetch(`${this.baseUrl}/sound/${path}`)
      if (!response.ok) throw new Error(String(response.status))
      this.buffers.set(path, await this.context.decodeAudioData(await response.arrayBuffer()))
    } catch {
      // Remember the failure: without this a missing sample is re-fetched on
      // every footstep for the rest of the match.
      this.buffers.set(path, null)
    } finally {
      this.pending.delete(path)
    }
  }

  dispose(): void {
    this.stopLoops()
    for (const voice of this.transientVoices) voice.source.stop()
    this.transientVoices.clear()
    void this.context.close()
  }
}
