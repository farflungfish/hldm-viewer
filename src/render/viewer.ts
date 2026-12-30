import * as THREE from 'three'
import { buildMapScene, type BuiltMap } from '../bsp/scene.ts'
import { loadMapTextures } from '../bsp/mapTextures.ts'
import { parseBsp } from '../bsp/parser.ts'
import { buildHull, traceLine, type Hull } from '../bsp/trace.ts'
import { quakeToVector, threeToQuake } from './coords.ts'
import { buildSkybox, loadSkyFaces, type Skybox } from './skybox.ts'
import type { Replay, ReplayPlayer } from '../demo/replay.ts'
import { CameraRig, type CameraMode } from './cameraRig.ts'
import { createPose, ModelLibrary, PlayerActor, samplePlayer, type PlayerPose } from './players.ts'
import { StudioInstance } from '../mdl/model.ts'
import { activeCharge, lastWeaponShot, type WeaponShot } from '../demo/weapons.ts'
import { ReplaySprites } from './sprites.ts'
import { ReplayEffects } from './effects.ts'
import { WorldEntities } from './world.ts'
import { ReplayAudio } from './audio.ts'

export interface ViewerOptions {
  canvas: HTMLCanvasElement
  assetBaseUrl: string
  volume: number
}

/**
 * How long the followed player may be missing before the camera moves on.
 * Long enough to ride out the gap between rounds and the odd dropped snapshot,
 * short enough that a death does not leave you staring at an empty street.
 */
const FOLLOW_GRACE = 1.5

/**
 * Renders a parsed replay: the map, the players, and a camera that can chase
 * any of them in third person.
 */
export class Viewer {
  readonly scene = new THREE.Scene()
  readonly rig: CameraRig
  private readonly renderer: THREE.WebGLRenderer
  private readonly library: ModelLibrary
  private readonly world: WorldEntities
  private readonly effects: ReplayEffects
  private readonly viewScene = new THREE.Scene()
  private readonly viewCamera = new THREE.PerspectiveCamera(66, 1, 0.5, 140)
  private viewWeapon: StudioInstance | undefined
  private viewWeaponPath = ''
  private lastViewWeaponTime = NaN
  private weaponShots: Replay["sounds"] = []
  private readonly shotsByPlayer = new Map<number, WeaponShot[]>()
  private readonly viewSprites: ReplaySprites
  private disposed = false
  private readonly actors = new Map<number, PlayerActor>()
  private readonly pose: PlayerPose = createPose()
  private map: BuiltMap | null = null
  private sky: Skybox | null = null
  private hull: Hull | null = null
  private replay: Replay | null = null
  readonly audio: ReplayAudio

  /** Slot of the player the camera follows, or null for a free look. */
  followSlot: number | null = null
  showNameTags = true
  /** Called when the viewer picks a different player on its own. */
  onFollowChange: ((slot: number) => void) | null = null

  /** Replay time at which the followed player went missing, if they have. */
  private followAbsentSince: number | null = null
  private lastFollowPosition: THREE.Vector3 | null = null
  /** Round-robin position for per-player relighting. */
  private relightCursor = 0
  private readonly lightScratch = new THREE.Color()
  private readonly lightPositions = new WeakMap<PlayerActor, THREE.Vector3>()
  private readonly sourcePose = createPose()

  private running = false
  private readonly options: ViewerOptions

  constructor(options: ViewerOptions) {
    this.options = options
    this.renderer = new THREE.WebGLRenderer({
      canvas: options.canvas,
      antialias: true,
      powerPreference: 'high-performance'
    })
    this.renderer.outputColorSpace = THREE.SRGBColorSpace

    this.scene.background = new THREE.Color(0x0b0e13)
    this.scene.fog = new THREE.Fog(0x0b0e13, 3000, 9000)

    // Players are tinted by the map's own lightmap where they stand, so these
    // only shape the model — they must average out near 1, or the baked light
    // is multiplied twice and every figure blows out to white.
    this.scene.add(new THREE.AmbientLight(0xffffff, 0.75))
    const key = new THREE.DirectionalLight(0xffffff, 0.5)
    key.position.set(0.4, 1, 0.25)
    this.scene.add(key)

    this.library = new ModelLibrary(options.assetBaseUrl)
    this.world = new WorldEntities(this.library)
    this.effects = new ReplayEffects(options.assetBaseUrl, this.library)
    this.scene.add(this.world.root, this.effects.root)
    this.viewSprites = new ReplaySprites(options.assetBaseUrl)
    this.viewScene.add(new THREE.AmbientLight(0xffffff, 1.4), this.viewSprites.root)
    this.audio = new ReplayAudio({ baseUrl: options.assetBaseUrl, volume: options.volume })
    this.rig = new CameraRig(this.aspect)
    this.resize()
  }

  private get aspect(): number {
    const { clientWidth, clientHeight } = this.options.canvas
    return clientHeight > 0 ? clientWidth / clientHeight : 1
  }

  resize(): void {
    const canvas = this.options.canvas
    const width = canvas.clientWidth
    const height = canvas.clientHeight
    if (width === 0 || height === 0) return
    // Full-screen and high-DPI displays can otherwise quadruple the fill cost.
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2, Math.sqrt(2_700_000 / (width * height))))
    this.renderer.setSize(width, height, false)
    this.rig.resize(width / height)
    this.viewCamera.aspect = width / height
    this.viewCamera.updateProjectionMatrix()
  }

  async loadMap(mapName: string, recordedSky = ''): Promise<void> {
    if (!/^[a-z0-9_-]{1,64}$/i.test(mapName)) throw new Error('Invalid map name in the demo')
    const response = await fetch(this.options.assetBaseUrl + '/maps/' + mapName.toLowerCase() + '.bsp')
    if (!response.ok) throw new Error('Map "' + mapName + '" was not found in the game files')

    const bytes = new Uint8Array(await response.arrayBuffer())
    const bsp = parseBsp(bytes)
    await loadMapTextures(bsp, this.options.assetBaseUrl, mapName.toLowerCase())

    this.map?.dispose()
    this.map = buildMapScene(bsp)
    this.scene.add(this.map.root)

    // The BSP's sky faces are skipped, so without a backdrop outdoor areas
    // would show flat background where the sky should be.
    this.sky?.dispose()
    this.sky = null
    const skyName = recordedSky || bsp.entities.find((entity) => entity.skyname)?.skyname ||
      (bsp.textures.some(texture => texture.name.toLowerCase().startsWith('sky')) ? 'desert' : '')
    if (skyName) {
      const faces = await loadSkyFaces(this.options.assetBaseUrl, skyName)
      if (faces) {
        this.sky = buildSkybox(faces)
        if (this.sky) this.scene.add(this.sky.mesh)
        else console.warn(`Skybox "${skyName}" could not be decoded`)
      } else {
        console.warn(`Skybox "${skyName}" is not in the extracted assets; run npm run assets`)
      }
    }

    this.hull = buildHull(bytes)
    this.rig.lineOfSight = this.hull
      ? (from, to) => {
          const start = threeToQuake(from.x, from.y, from.z)
          const end = threeToQuake(to.x, to.y, to.z)
          const result = traceLine(this.hull!, start, end)
          // Starting inside solid means the player is clipped into geometry;
          // pulling the camera all the way in would be worse than leaving it.
          return result.startSolid ? 1 : result.fraction
        }
      : null

    // Start the free camera somewhere sensible in case nobody is followed.
    const centre = this.map.bounds.getCenter(new THREE.Vector3())
    this.rig.freePosition.copy(centre).add(new THREE.Vector3(0, 400, 0))
  }

  setReplay(replay: Replay, liveUpdate = false): void {
    const players = new Map(replay.players.map(player => [player.slot, player]))
    for (const [slot, actor] of this.actors) {
      const player = players.get(slot)
      if (liveUpdate && player && actor.player.name === player.name && actor.player.model === player.model &&
        actor.player.steamId === player.steamId) {
        Object.assign(actor.player, player)
        players.set(slot, actor.player)
        continue
      }
      this.scene.remove(actor.root)
      actor.dispose()
      this.actors.delete(slot)
    }
    if (liveUpdate) replay.players = [...players.values()]

    this.replay = replay
    this.effects.prepare(replay, liveUpdate)
    this.shotsByPlayer.clear()
    for (const shot of replay.weaponShots) {
      let shots = this.shotsByPlayer.get(shot.entity)
      if (!shots) this.shotsByPlayer.set(shot.entity, shots = [])
      shots.push(shot)
      if (shot.flash) this.viewSprites.preload(`sprites/${shot.flash}.spr`)
    }
    this.weaponShots = replay.sounds.filter(cue => /^weapons\/(rocketfire1|pl_gun3|hks[12]|[sd]barrel1|357_shot[12]|xbow_fire1|gauss2)\.wav$/.test(cue.path))
    for (const path of replay.models.values()) {
      if (replay.gameDir === "valve" && /^models\/(?:w_[a-z0-9_]+|rpgrocket|grenade|hornet|crossbow_bolt|v_tripmine)\.mdl$/i.test(path)) {
        void this.library.load(path)
      }
    }
    for (const player of replay.players) {
      if (this.actors.has(player.slot)) continue
      const actor = new PlayerActor(player, this.library, replay)
      this.actors.set(player.slot, actor)
      this.scene.add(actor.root)
    }
    this.followSlot ??= replay.players[0]?.slot ?? null
    this.audio.setReplay(replay.sounds, 0, replay.charges.length > 0, replay.effects, liveUpdate)
  }

  /** Points the camera at a player, cutting rather than sweeping to them. */
  setFollow(slot: number | null): void {
    if (slot === this.followSlot) return
    this.followSlot = slot
    this.followAbsentSince = null
    this.rig.reframe()
  }

  setMode(mode: CameraMode): void {
    if (mode === 'free' && this.rig.mode !== 'free') this.rig.detach()
    this.rig.mode = mode
  }

  setBrightness(value: number): void {
    this.map?.setBrightness(value)
  }

  /**
   * Relights one player per frame, round-robin.
   *
   * Each sample is a raycast against the whole map, so doing all fourteen every
   * frame would cost more than drawing them. Spread out, a full team refreshes
   * several times a second — far quicker than anyone crosses a shadow.
   */
  private relightOnePlayer(present: number[]): void {
    if (!this.map || present.length === 0) return
    this.relightCursor = (this.relightCursor + 1) % present.length
    const actor = this.actors.get(present[this.relightCursor])
    if (!actor) return

    const oldPosition = this.lightPositions.get(actor)
    if (oldPosition && oldPosition.distanceToSquared(actor.root.position) < 12 ** 2) return
    const light = this.map.sampleLight(actor.root.position, this.lightScratch)
    // Nothing underneath — mid-jump, or over a gap. Keep the last value rather
    // than flashing the model to black.
    if (!light) return
    actor.setLight(light)
    this.lightPositions.set(actor, actor.root.position.clone())
  }

  /**
   * Chooses who to watch when the followed player is gone. Staying on their
   * team keeps the thread of the round; failing that, anyone still alive.
   */
  private pickSubstitute(present: number[], time: number): number | null {
    if (present.length === 0) return null

    const previous = this.followSlot !== null ? this.actors.get(this.followSlot) : undefined
    const wantedTeam = previous ? previous.teamAtTime(time, -1) : 0

    let fallback: number | null = null
    const scratch = createPose()
    for (const slot of present) {
      const actor = this.actors.get(slot)
      if (!actor) continue
      fallback ??= slot
      const pose = samplePlayer(actor.player, time, scratch)
      if (actor.teamAtTime(time, pose.modelIndex) === wantedTeam) return slot
    }
    return fallback
  }

  /** Players present in the world at `time`, for the scoreboard. */
  presentPlayers(time: number): { player: ReplayPlayer; team: number }[] {
    if (!this.replay) return []
    const out: { player: ReplayPlayer; team: number }[] = []
    for (const actor of this.actors.values()) {
      const pose = samplePlayer(actor.player, time, createPose())
      if (!pose.present) continue
      out.push({ player: actor.player, team: actor.teamAtTime(time, pose.modelIndex) })
    }
    return out
  }

  /** A seek starts a fresh pose and camera shot. */
  resetMotion(): void {
    for (const actor of this.actors.values()) actor.resetMotion()
    this.lastViewWeaponTime = NaN
    this.rig.reframe()
  }

  /** Draws one frame at replay time `time`. */
  render(time: number): void {
    let followTarget: { position: THREE.Vector3; pitch: number; yaw: number } | null = null
    const present: number[] = []

    for (const [slot, actor] of this.actors) {
      const pose = samplePlayer(actor.player, time, this.pose)
      actor.update(pose, time)
      if (pose.present) present.push(slot)

      if (slot === this.followSlot && pose.present) {
        followTarget = {
          position: pose.position.clone(),
          pitch: pose.pitch,
          yaw: pose.yaw
        }
      }
    }

    // Players spend a lot of a match out of the world — dead, spectating, or
    // between rounds — and a camera bolted to one of them would spend just as
    // long looking at nothing. Move to someone still playing.
    if (followTarget) {
      this.followAbsentSince = null
    } else if (this.followSlot !== null && present.length > 0) {
      this.followAbsentSince ??= time
      // Compared with `abs` so that scrubbing backwards counts as a jump too.
      const gone = Math.abs(time - this.followAbsentSince)
      if (gone > FOLLOW_GRACE || !this.rig.framed) {
        const next = this.pickSubstitute(present, time)
        const actor = next === null ? undefined : this.actors.get(next)
        if (actor && next !== null && next !== this.followSlot) {
          this.followSlot = next
          this.followAbsentSince = null
          const pose = samplePlayer(actor.player, time, this.pose)
          followTarget = { position: pose.position.clone(), pitch: pose.pitch, yaw: pose.yaw }
          // Cut rather than sweep across the map to the new subject.
          this.rig.reframe()
          this.onFollowChange?.(next)
        }
      }
    }

    if (this.replay && this.map) {
      this.world.update(this.replay, this.map, time, this.actors, this.rig.mode === 'eye' ? this.followSlot : null)
    }
    this.relightOnePlayer(present)

    // In eye mode the followed player's own model would fill the screen.
    const followed = this.followSlot !== null ? this.actors.get(this.followSlot) : undefined
    if (followed) followed.root.visible = followed.root.visible && this.rig.mode !== 'eye'

    if (followTarget && (this.lastFollowPosition?.distanceToSquared(followTarget.position) ?? 0) > 128 ** 2) this.rig.reframe()
    this.lastFollowPosition = followTarget?.position ?? null
    this.rig.update(followTarget)
    for (const actor of this.actors.values()) {
      actor.updateLabel(this.rig.camera, this.showNameTags && actor.root.visible)
    }
    // Keep the backdrop centred on the camera so it never moves relative to it.
    if (this.sky) this.sky.mesh.position.copy(this.rig.camera.position)
    if (this.replay) this.effects.update(this.replay, this.hull, this.map, time, this.shotsByPlayer,
      this.rig.mode === 'eye' ? this.followSlot : null)
    this.renderer.render(this.scene, this.rig.camera)
    this.renderViewWeapon(time, this.rig.mode === 'eye' ? followed : undefined)

    // After the render, so the camera's world matrix is the one just drawn
    // from. Cues attached to a player carry no coordinates, so they are
    // placed at wherever that player is standing this frame.
    this.audio.update(time, this.rig.camera, (entity, sourceTime) => {
      const actor = this.actors.get(entity)
      if (actor) {
        const pose = samplePlayer(actor.player, sourceTime, this.sourcePose)
        if (pose.present) return pose.position.clone()
      }
      const track = this.replay?.world.get(entity)
      const sample = track?.indexAt(sourceTime) ?? -1
      if (!track || sample < 0 || !track.valueAt(sample, 0)) return null
      return quakeToVector(track.valueAt(sample, 1), track.valueAt(sample, 2), track.valueAt(sample, 3))
    }, this.replay?.charges)
  }

  private renderViewWeapon(time: number, actor: PlayerActor | undefined): void {
    const replay = this.replay
    const pose = actor && samplePlayer(actor.player, time, this.pose)
    const held = pose?.present && replay?.models.get(pose.weaponModelIndex)
    const path = held && /^models\/p_[a-z0-9_]+\.mdl$/i.test(held) ? held.replace('/p_', '/v_') : ''
    if (this.viewWeaponPath !== path) {
      this.viewWeaponPath = path
      this.lastViewWeaponTime = NaN
      if (this.viewWeapon) {
        this.viewScene.remove(this.viewWeapon.root)
        this.viewWeapon.dispose()
        this.viewWeapon = undefined
      }
      if (path) void this.library.load(path).then(data => {
        if (!data || this.disposed || this.viewWeaponPath !== path || this.viewWeapon) return
        const model = new StudioInstance(data)
        model.root.rotation.set(-Math.PI / 2, Math.PI / 2, 0, 'YXZ')
        model.root.position.y = -1.5
        this.viewWeapon = model
        this.viewScene.add(model.root)
      })
    }

    if (!this.viewWeapon) return
    const sequences = this.viewWeapon.sequenceInfo
    const slot = actor!.player.slot
    const shot = lastWeaponShot(this.shotsByPlayer.get(slot) ?? [], time)
    const weapon = path.slice('models/v_'.length, -4).toLowerCase().replace(/^glock$/, '9mmhandgun')
    const charge = weapon === 'gauss' && replay ? activeCharge(replay.charges, slot, time) : undefined
    const idle = sequences[0]
    let sequenceIndex = 0
    let frame = idle ? time * idle.fps % Math.max(idle.frameCount - 1, 1) : 0
    this.viewSprites.begin()
    if (charge) {
      const age = time - charge.start
      const spinUp = sequences.findIndex(sequence => sequence.label === 'spinup')
      const spin = sequences.findIndex(sequence => sequence.label === 'spin')
      const startup = sequences[spinUp]
      const startDuration = startup ? Math.max(startup.frameCount - 1, 1) / Math.max(startup.fps, 1) : 0
      if (startup && age < startDuration) {
        sequenceIndex = spinUp
        frame = age * startup.fps
      } else if (spin >= 0) {
        sequenceIndex = spin
        frame = (age - startDuration) * sequences[spin].fps % Math.max(sequences[spin].frameCount - 1, 1)
      }
    } else {
      const recordedShot = shot?.weapon === weapon ? shot : undefined
      const labels = recordedShot?.sequences ?? ['fire', 'shoot']
      const fireIndex = labels.map(label => sequences.findIndex(sequence => sequence.label === label))
        .find(index => index >= 0) ?? -1
      const fire = sequences[fireIndex]
      const firedAt = recordedShot?.time ?? (replay?.gameDir === 'valve' ? Infinity
        : this.weaponShots.filter(cue => cue.entity === slot && cue.time <= time).at(-1)?.time ?? Infinity)
      const age = time - firedAt
      if (fire && age >= 0 && age * fire.fps < fire.frameCount - 1) {
        sequenceIndex = fireIndex
        frame = age * fire.fps
      }
      if (recordedShot?.flash && age >= 0 && age < 0.09) {
        this.viewSprites.draw(`sprites/${recordedShot.flash}.spr`, new THREE.Vector3(5, -2, -27), 0, 0.23, 1 - age / 0.09)
      }
    }
    const elapsed = time - this.lastViewWeaponTime
    this.lastViewWeaponTime = time
    // Keep recoil responsive while easing the hand pose at clip changes.
    this.viewWeapon.applyPose(sequenceIndex, frame, 0, 0, 0.5, undefined,
      elapsed >= 0 && elapsed <= 0.16 ? elapsed : NaN, 0.055)
    this.renderer.autoClear = false
    this.renderer.clearDepth()
    this.renderer.render(this.viewScene, this.viewCamera)
    this.renderer.autoClear = true
  }

  start(getTime: () => number): void {
    if (this.running) return
    this.running = true
    const loop = () => {
      if (!this.running) return
      this.render(getTime())
      requestAnimationFrame(loop)
    }
    requestAnimationFrame(loop)
  }

  stop(): void {
    this.running = false
  }

  dispose(): void {
    this.disposed = true
    this.stop()
    this.world.dispose()
    this.effects.dispose()
    this.viewWeapon?.dispose()
    this.viewSprites.dispose()
    this.map?.dispose()
    this.sky?.dispose()
    for (const actor of this.actors.values()) actor.dispose()
    this.audio.dispose()
    this.renderer.dispose()
  }
}
