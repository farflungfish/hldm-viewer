import { ByteReader } from '../core/ByteReader.ts'
import { netMsgPayload, nextFrameOffset, readDirectory, readFrameHeader, readHeader } from './container.ts'
import { createDeltaTable } from './delta.ts'
import {
  parseNetMessages,
  RESOURCE_EVENT,
  RESOURCE_MODEL,
  RESOURCE_SOUND,
  RESOURCE_DECAL,
  type EntityUpdate,
  type EventCue,
  type ParserState,
  type SoundCue,
  type UserMessageDef
} from './messages.ts'
import { decodeTempEffect, type ReplayEffect } from './effects.ts'
import { weaponShot, type GaussCharge, type WeaponShot } from './weapons.ts'
import { soundForEvent } from './events.ts'
import { SampleTrack } from './track.ts'
import { FrameType, type ChatLine, type KillEvent, type RoundMarker } from './types.ts'

/** Floats per player sample. */
export const PLAYER_STRIDE = 11
export const P_X = 0
export const P_Y = 1
export const P_Z = 2
export const P_PITCH = 3
export const P_YAW = 4
export const P_SEQUENCE = 5
export const P_GAIT = 6
export const P_FRAME = 7
export const P_BLEND = 8
export const P_WEAPON_MODEL = 9
/** Precache index of the player model in this frame; teams swap at halftime. */
export const P_MODEL = 10

/** Longest gap between samples before an entity counts as gone from the world. */
const ENTITY_TIMEOUT = 0.75

export const TEAM_UNASSIGNED = 0
export const TEAM_T = 1
export const TEAM_CT = 2

export interface TeamChange {
  time: number
  team: number
}

export interface ReplayPlayer {
  slot: number
  name: string
  steamId: string
  /** Player model short name from the connect-time userinfo, e.g. `leet`. */
  model: string
  /** Team at the end of the recording; use `teamAt` for a point in time. */
  team: number
  /** Team assignments over time — sides swap at halftime. */
  teamChanges: TeamChange[]
  isHltvProxy: boolean
  track: SampleTrack
}

/** Team a player belonged to at `time`. */
export function teamAt(player: ReplayPlayer, time: number): number {
  const changes = player.teamChanges
  let team = TEAM_UNASSIGNED
  for (let i = 0; i < changes.length && changes[i].time <= time; i++) team = changes[i].team
  return team
}

export interface Replay {
  gameDir: string
  mapName: string
  skyName: string
  decals: Map<number, string>
  hostName: string
  /** Playback length in seconds. */
  duration: number
  players: ReplayPlayer[]
  /** Precache index -> model path. */
  models: Map<number, string>
  world: Map<number, SampleTrack>
  effects: ReplayEffect[]
  weaponShots: WeaponShot[]
  charges: GaussCharge[]
  kills: KillEvent[]
  chat: ChatLine[]
  rounds: RoundMarker[]
  /** Everything audible, in playback order. */
  sounds: SoundEvent[]
}

/** One sample to play back: a resolved path plus where and how loud. */
export interface SoundEvent {
  time: number
  /** Path under the game's `sound/` directory, e.g. `weapons/ak47-1.wav`. */
  path: string
  /** Entity that emitted it; player slots are 1..maxPlayers, 0 is the world. */
  entity: number
  /** Emission point in Quake coordinates, when the server sent one. */
  origin: [number, number, number] | null
  /** 0..1. */
  volume: number
  attenuation?: number
  /** Playback rate multiplier; the wire carries 100 for "unshifted". */
  pitch: number
}

export interface ParseProgress {
  /** 0..1 */
  fraction: number
  stage: string
}

/** Mutable per-entity accumulator used while walking the delta stream. */
interface LiveEntity {
  values: Record<string, number>
  lastSeen: number
  /** Set once the delta stream has given this entity a real position. */
  hasOrigin: boolean
}

const num = (v: number | string | undefined, fallback = 0): number =>
  typeof v === 'number' ? v : fallback

/**
 * Recovers a player's real view pitch from the entity's `angles[0]`.
 *
 * Half-Life does not transmit the view pitch directly for players. The server
 * stores `pev->angles[0] = -v_angle[0] / 3`, a leftover of how the studio
 * renderer bends the spine, so the wire value is a third of the truth and
 * inverted. Measured across this project's sample demo, `angles[0]` spans
 * -29.7°..29.7° — exactly ±89/3 — which is what confirms the factor.
 */
function viewPitch(angle: number): number {
  const signed = angle > 180 ? angle - 360 : angle
  return -3 * signed
}

/** Splits a GoldSrc infostring (`\key\value\key\value`). */
function parseInfoString(info: string): Record<string, string> {
  const out: Record<string, string> = {}
  const parts = info.split('\\')
  // A leading backslash produces an empty first element.
  for (let i = parts[0] === '' ? 1 : 0; i + 1 < parts.length; i += 2) {
    out[parts[i]] = parts[i + 1]
  }
  return out
}

const TEAM_BY_NAME: Record<string, number> = {
  TERRORIST: TEAM_T,
  CT: TEAM_CT
}

/** Round-outcome tokens CS broadcasts through `TextMsg`. */
const ROUND_MESSAGES: Record<string, string> = {
  '#Game_Commencing': 'Game commencing',
  '#Game_will_restart_in': 'Restarting',
  '#Round_Draw': 'Round draw',
  '#Terrorists_Win': 'Terrorists win',
  '#CTs_Win': 'Counter-Terrorists win',
  '#Target_Bombed': 'Target bombed',
  '#Bomb_Defused': 'Bomb defused',
  '#All_Hostages_Rescued': 'Hostages rescued',
  '#Hostages_Not_Rescued': 'Hostages not rescued',
  '#Target_Saved': 'Target saved',
  '#Terrorists_Escaped': 'Terrorists escaped',
  '#CTs_PreventEscape': 'Escape prevented',
  '#VIP_Assassinated': 'VIP assassinated',
  '#VIP_Escaped': 'VIP escaped'
}

export function parseReplay(bytes: Uint8Array, onProgress?: (p: ParseProgress) => void): Replay {
  const header = readHeader(bytes)
  const directory = readDirectory(bytes, header)
  const parser = createReplayParser(header)
  const reader = new ByteReader(bytes)
  const playback = directory.find((entry) => entry.type === 1) ?? directory[directory.length - 1]

  for (const entry of directory) {
    let offset = entry.offset
    const end = entry.offset + entry.length
    const isPlayback = entry === playback
    let sinceProgress = 0

    while (offset < end) {
      const frame = readFrameHeader(reader, offset)
      const payload = frame.type === FrameType.NetMsg || frame.type === FrameType.NetMsgStart
        ? netMsgPayload(reader, frame) : undefined
      parser.consume(isPlayback ? frame.time : undefined, payload)

      if (isPlayback && onProgress && ++sinceProgress >= 4096) {
        sinceProgress = 0
        onProgress({ fraction: (offset - entry.offset) / entry.length, stage: 'Decoding demo' })
      }

      const next = nextFrameOffset(reader, frame)
      if (next < 0) break
      offset = next
    }
  }

  onProgress?.({ fraction: 1, stage: 'Ready' })
  return parser.snapshot(true)
}

type ReplayHeader = ReturnType<typeof readHeader>

/** The same packet state serves archived demos and the growing HLTV feed. */
export function createReplayParser(header: ReplayHeader) {

  const state: ParserState = {
    hltv: false,
    deltas: createDeltaTable(),
    userMessages: new Map(),
    maxPlayers: 32
  }

  const models = new Map<number, string>()
  const decals = new Map<number, string>()
  const soundNames = new Map<number, string>()
  const eventNames = new Map<number, string>()
  const sounds: SoundEvent[] = []
  const effects: ReplayEffect[] = []
  const weaponShots: WeaponShot[] = []
  const charges: GaussCharge[] = []
  const currentCharges = new Map<number, GaussCharge>()
  const egonBeams = new Map<number, Extract<ReplayEffect, {kind: 'egon'}>>()
  const live = new Map<number, LiveEntity>()
  /** Entity numbers of the current packet, ascending — see `applyUpdates`. */
  const packetOrder: number[] = []
  const baselines = new Map<number, EntityUpdate["values"]>()
  const world = new Map<number, SampleTrack>()
  const playerTracks = new Map<number, SampleTrack>()
  const identities = new Map<number, { name: string; steamId: string; model: string; hltv: boolean }>()
  const teams = new Map<number, number>()
  const teamHistory = new Map<number, TeamChange[]>()

  const setTeam = (slot: number, team: number): void => {
    if (teams.get(slot) === team) return
    teams.set(slot, team)
    let history = teamHistory.get(slot)
    if (!history) teamHistory.set(slot, (history = []))
    history.push({ time: frameTime, team })
  }
  const kills: KillEvent[] = []
  const chat: ChatLine[] = []
  const rounds: RoundMarker[] = []

  let hostName = ''
  let skyName = ''
  let frameTime = 0
  let duration = 0
  const scratch = new Float32Array(PLAYER_STRIDE)

  const playerName = (slot: number): string => identities.get(slot)?.name ?? `Player ${slot}`

  const applyUpdates = (updates: EntityUpdate[], delta: boolean): void => {
    if (!delta) {
      const incoming = new Set(updates.map(update => update.entityIndex))
      for (const index of live.keys()) if (!incoming.has(index)) world.get(index)?.push(frameTime, [0])
      // A full snapshot re-states the world; anything it omits is gone.
      live.clear()
    }
    for (const update of updates) {
      if (update.removed) {
        live.delete(update.entityIndex)
        world.get(update.entityIndex)?.push(frameTime, [0])
        continue
      }
      let entity = live.get(update.entityIndex)
      if (!entity) {
        const values: Record<string, number> = {}
        for (const [key, value] of Object.entries(baselines.get(update.entityIndex) ?? {})) {
          if (typeof value === 'number') values[key] = value
        }
        entity = { values, lastSeen: frameTime, hasOrigin: false }
        live.set(update.entityIndex, entity)
      }
      // Deltas are partial: absent fields keep their previous value.
      for (const [key, value] of Object.entries(update.values)) {
        if (typeof value !== 'number') continue
        entity.values[key] = value
        if (key === 'origin[0]' || key === 'origin[1]') entity.hasOrigin = true
      }
      entity.lastSeen = frameTime
      // Baselines arrive before any position does; sampling them would pin
      // every entity to the world origin for the first frames.
      if (entity.hasOrigin && update.entityIndex <= state.maxPlayers) recordSample(update.entityIndex, entity)
      else if (update.entityIndex > state.maxPlayers && header.gameDir === 'valve') {
        const v = entity.values
        const model = num(v.modelindex)
        // Custom beams use sprite textures, but their scale encodes beam width.
        if (update.custom || !models.get(model)?.match(/^(?:\*\d+|models\/[a-z0-9_/-]+\.mdl|sprites\/[a-z0-9_/-]+\.spr)$/i)) {
          world.get(update.entityIndex)?.push(frameTime, [0])
          continue
        }
        let track = world.get(update.entityIndex)
        if (!track) world.set(update.entityIndex, track = new SampleTrack(14))
        track.push(frameTime, [model, num(v['origin[0]']), num(v['origin[1]']), num(v['origin[2]']),
          num(v['angles[1]']), num(v.sequence), num(v.effects), num(v['angles[0]']),
          num(v.frame), num(v.renderamt, 255), num(v.scale) || 1, num(v.body), num(v.skin),
          num(v.movetype) === 12 ? num(v.aiment) : 0])
      }
    }

    // Rebuild the array an event's `packetIndex` refers to. The engine writes
    // packet entities in ascending entity-number order and reconstructs them in
    // the same order, so the live set sorted by number *is* that array.
    packetOrder.length = 0
    for (const index of live.keys()) packetOrder.push(index)
    packetOrder.sort((a, b) => a - b)
  }

  const recordSample = (index: number, entity: LiveEntity): void => {
    const v = entity.values
    if (index > 0 && index <= state.maxPlayers) {
      let track = playerTracks.get(index)
      if (!track) {
        track = new SampleTrack(PLAYER_STRIDE, 4096)
        playerTracks.set(index, track)
      }
      scratch[P_X] = num(v['origin[0]'])
      scratch[P_Y] = num(v['origin[1]'])
      scratch[P_Z] = num(v['origin[2]'])
      scratch[P_PITCH] = viewPitch(num(v['angles[0]']))
      scratch[P_YAW] = num(v['angles[1]'])
      scratch[P_SEQUENCE] = num(v.sequence)
      scratch[P_GAIT] = num(v.gaitsequence)
      scratch[P_FRAME] = num(v.frame)
      scratch[P_BLEND] = num(v['blending[0]'])
      scratch[P_WEAPON_MODEL] = num(v.weaponmodel)
      scratch[P_MODEL] = num(v.modelindex)
      track.push(frameTime, scratch.subarray(0, PLAYER_STRIDE))
    }
  }

  const handleUserMessage = (def: UserMessageDef, payload: Uint8Array): void => {
    const r = new ByteReader(payload)
    try {
      switch (def.name) {
        case 'TeamInfo': {
          const slot = r.u8()
          setTeam(slot, TEAM_BY_NAME[r.str()] ?? TEAM_UNASSIGNED)
          return
        }
        case 'DeathMsg': {
          const attacker = r.u8()
          const victim = r.u8()
          const headshot = header.gameDir.toLowerCase() === 'cstrike' && r.u8() !== 0
          const weapon = r.str()
          kills.push({
            time: frameTime,
            attacker: attacker === 0 ? 'World' : playerName(attacker),
            victim: playerName(victim),
            weapon,
            headshot,
            attackerTeam: teams.get(attacker) ?? TEAM_UNASSIGNED,
            victimTeam: teams.get(victim) ?? TEAM_UNASSIGNED
          })
          return
        }
        case 'SayText': {
          r.u8() // sender slot
          // The payload is a localisation token followed by its substitutions
          // (usually the speaker's name and the message); join what is there.
          const parts: string[] = []
          while (r.remaining > 0) {
            const part = r.str().replace(/[\x00-\x1f]/g, '').trim()
            if (part) parts.push(part)
          }
          const named = parts.filter((part) => !part.startsWith('#'))
          const text = (named.length ? named : parts).join(': ')
          if (text) chat.push({ time: frameTime, text })
          return
        }
        case 'TextMsg': {
          r.u8() // destination
          const token = r.str()
          const label = ROUND_MESSAGES[token]
          // CS repeats the restart countdown once per second; keep one marker.
          const previous = rounds[rounds.length - 1]
          if (label && !(previous?.label === label && frameTime - previous.time < 5)) {
            rounds.push({ time: frameTime, label })
          }
          return
        }
        case 'ScoreInfo': {
          const slot = r.u8()
          r.i16() // frags
          r.i16() // deaths
          r.i16() // class
          const team = r.i16()
          if (team === TEAM_T || team === TEAM_CT) setTeam(slot, team)
          return
        }
        default:
          return
      }
    } catch {
      // User-message layouts vary between mods; a malformed one must never
      // abort the parse, since the outer stream stays byte-accurate anyway.
    }
  }

  const sink = {
    onSkyName: (name: string) => {
      if (!skyName && /^[a-z0-9_-]+$/i.test(name)) skyName = name.toLowerCase()
    },
    onServerInfo: (info: { maxPlayers: number; mapFileName: string; hostName: string }) => {
      hostName = info.hostName
    },
    onResource: (type: number, index: number, name: string) => {
      if (type === RESOURCE_MODEL) models.set(index, name)
      else if (type === RESOURCE_DECAL) decals.set(index, name)
      else if (type === RESOURCE_SOUND) soundNames.set(index, name)
      else if (type === RESOURCE_EVENT) eventNames.set(index, name)
    },
    onSound: (cue: SoundCue) => {
      // Sentences (`!DOOR_OPEN`) index a phoneme script rather than a file;
      // nothing plays them here.
      if (cue.sentence) return
      const path = soundNames.get(cue.index)
      if (!path) return
      sounds.push({
        time: frameTime,
        path,
        entity: cue.entity,
        origin: cue.origin,
        volume: cue.volume,
        attenuation: cue.attenuation,
        pitch: cue.pitch / 100
      })
    },
    onTempEffect: (type: number, payload: Uint8Array) => {
      const effect = decodeTempEffect(type, payload)
      if (!effect) return
      effects.push({ ...effect, time: frameTime })
      if (effect.kind === 'burst' && (effect.flags & 4) === 0) {
        // TE_EXPLOSION generates this sample in the client, even without svc_sound.
        const sample = 3 + Math.abs(Math.floor(frameTime * 1000)) % 3
        sounds.push({ time: frameTime, path: `weapons/explode${sample}.wav`, entity: 0,
          origin: effect.origin, volume: 1, pitch: 1 })
      }
    },
    onEvent: (cue: EventCue) => {
      const script = eventNames.get(cue.index)
      const shooter = cue.entity || packetOrder[cue.packetIndex] || 0
      const time = frameTime + cue.delay
      if (header.gameDir === 'valve' && shooter > 0 && script === 'events/egon_fire.sc') {
        let beam = egonBeams.get(shooter)
        if (!beam || cue.primary || beam.end < time) {
          if (beam) beam.end = Math.min(beam.end, time)
          beam = { kind: 'egon', entity: shooter, time, end: time + 2.5, wide: !!cue.intParam2, loopFrom: Infinity }
          egonBeams.set(shooter, beam)
          effects.push(beam)
        }
        if (!cue.primary) {
          beam.loopFrom = time
          beam.end = beam.time + 12
          beam.wide = !!cue.intParam2
        } else {
          sounds.push({ time, path: 'weapons/egon_windup2.wav', entity: shooter,
            origin: cue.origin, volume: 0.9, pitch: beam.wide ? 1.25 : 1 })
        }
      }
      if (header.gameDir === 'valve' && shooter > 0 && script === 'events/egon_stop.sc') {
        const beam = egonBeams.get(shooter)
        if (beam) {
          beam.end = Math.min(beam.end, time)
          egonBeams.delete(shooter)
        }
        if (cue.intParam) sounds.push({ time, path: 'weapons/egon_off1.wav', entity: shooter,
          origin: cue.origin, volume: 0.98, pitch: 1 })
      }
      if (header.gameDir === 'valve' && script === 'events/gaussspin.sc' && shooter > 0) {
        let charge = currentCharges.get(shooter)
        if (!charge || time > charge.end || !cue.primary) {
          if (charge) charge.end = Math.min(charge.end, time)
          charge = { entity: shooter, start: time, end: time + 0.85, pitches: [] }
          currentCharges.set(shooter, charge)
          charges.push(charge)
        }
        charge.end = time + 0.85
        const point = { time, pitch: Math.max(0.5, Math.min(cue.intParam / 100, 2.55)) }
        if (charge.pitches.at(-1)?.time === time) charge.pitches[charge.pitches.length - 1] = point
        else charge.pitches.push(point)
        return
      }
      if (header.gameDir === 'valve' && script === 'events/gauss.sc') {
        const charge = currentCharges.get(shooter)
        if (charge) {
          charge.end = Math.min(charge.end, time)
          currentCharges.delete(shooter)
        }
        if (cue.stop) return
        effects.push({ kind: 'gauss', entity: shooter, origin: cue.origin, angles: cue.angles,
          primary: cue.primary, time: frameTime + cue.delay })
      }
      if (header.gameDir === 'valve' && script) {
        const shot = weaponShot(script, shooter, time)
        const previous = weaponShots.at(-1)
        if (shot && !(previous?.time === time && previous.entity === shooter && previous.weapon === shot.weapon)) {
          weaponShots.push(shot)
        }
      }
      // Seeded from the cue so the same demo always sounds the same.
      const path = script ? soundForEvent(script, frameTime * 1000 + cue.packetIndex, header.gameDir.toLowerCase()) : null
      if (!path) return
      sounds.push({
        time: frameTime + cue.delay,
        path,
        // Weapon events carry no `entindex`; the shooter is the entity at
        // `packetIndex` in the packet just sent. Cross-checked against the
        // weapon each player was holding: 84% of gunfire in the sample demo
        // lands on someone carrying exactly that gun, against 21% for the
        // tempting `packetIndex + 1`. The rest is `weaponmodel` lagging a
        // switch, and shots from entities that are not players.
        entity: shooter,
        origin: cue.origin,
        volume: 1,
        pitch: 1
      })
    },
    onUserInfo: (slot: number, raw: string) => {
      // Keep the recorded identity when a disconnect clears the live slot.
      if (!raw) return
      const info = parseInfoString(raw)
      identities.set(slot, {
        name: info.name ?? `Player ${slot}`,
        steamId: info['*sid'] ?? '',
        model: info.model ?? (header.gameDir === 'valve' ? '' : 'terror'),
        hltv: info['*hltv'] === '1'
      })
    },
    onBaseline: (updates: EntityUpdate[]) => {
      for (const update of updates) baselines.set(update.entityIndex, update.values)
    },
    onPacketEntities: (updates: EntityUpdate[], delta: boolean) => applyUpdates(updates, delta),
    onUserMessage: handleUserMessage
  }

  function consume(time: number | undefined, payload?: Uint8Array): void {
    if (time !== undefined) {
      frameTime = time
      if (time > duration) duration = time
    }
    if (payload) parseNetMessages(payload, state, sink)
  }

  function snapshot(final = false): Replay {
  const players: ReplayPlayer[] = []
  for (const [slot, track] of playerTracks) {
    const identity = identities.get(slot)
    // The HLTV proxy occupies a player slot but never has a body to draw.
    if (!identity || identity.hltv || track.count === 0) continue
    if (final) track.compact()
    players.push({
      slot,
      name: identity.name,
      steamId: identity.steamId,
      model: identity.model,
      team: teams.get(slot) ?? TEAM_UNASSIGNED,
      teamChanges: teamHistory.get(slot) ?? [],
      isHltvProxy: false,
      track
    })
  }
  players.sort((a, b) => a.slot - b.slot)

  // Some servers omit stationary pickups from every snapshot. Sign-on still
  // records their spawn models and positions. Dynamic tracks always take precedence.
  if (header.gameDir.toLowerCase() === 'valve') for (const [entity, v] of baselines) {
    const model = num(v.modelindex)
    if (entity <= state.maxPlayers || world.has(entity) || v.solid !== 1 || v.movetype !== 6 ||
        num(v.effects) & 128 || !/^models\/w_[a-z0-9_]+\.mdl$/i.test(models.get(model) ?? '')) continue
    const track = new SampleTrack(14, 1)
    track.push(0, [model, num(v['origin[0]']), num(v['origin[1]']), num(v['origin[2]']),
      num(v['angles[1]']), num(v.sequence), num(v.effects), num(v['angles[0]']), num(v.frame), 255, 1, num(v.body), num(v.skin), 0])
    world.set(entity, track)
  }

  return {
    gameDir: header.gameDir.toLowerCase(),
    mapName: header.mapName,
    skyName,
    decals,
    hostName,
    duration,
    players,
    models,
    world,
    effects: effects.sort((a, b) => a.time - b.time),
    weaponShots: weaponShots.sort((a, b) => a.time - b.time),
    charges,
    kills,
    chat,
    rounds,
    sounds: sounds.sort((a, b) => a.time - b.time)
  }
  }

  function discardBefore(time: number): void {
    for (const track of playerTracks.values()) track.discardBefore(time)
    for (const track of world.values()) track.discardBefore(time)
    trimEvents(effects, effect => (effect.kind === 'egon' ? effect.end : effect.time) >= time - 12)
    trimEvents(sounds, event => event.time >= time)
    trimEvents(weaponShots, event => event.time >= time)
    trimEvents(charges, charge => charge.end >= time)
    trimEvents(kills, event => event.time >= time)
    trimEvents(chat, event => event.time >= time)
    trimEvents(rounds, event => event.time >= time)
  }

  return { consume, snapshot, discardBefore, get duration() { return duration } }
}

function trimEvents<T>(events: T[], keep: (event: T) => boolean): void {
  let written = 0
  for (const event of events) if (keep(event)) events[written++] = event
  events.length = written
}

export { ENTITY_TIMEOUT }
