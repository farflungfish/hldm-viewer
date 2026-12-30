import * as THREE from 'three'
import { P_MODEL, P_X, P_Y, P_Z, type Replay } from '../demo/replay.ts'
import type { BuiltMap } from '../bsp/scene.ts'
import { StudioInstance } from '../mdl/model.ts'
import { ModelLibrary, type PlayerActor } from './players.ts'
import { quakeToVector } from './coords.ts'

const Z_UP = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2)

export class WorldEntities {
  readonly root = new THREE.Group()
  private readonly models = new Map<string, StudioInstance>()
  private readonly pending = new Set<string>()
  private readonly lastPose = new WeakMap<StudioInstance, { sequence: number; frame: number }>()
  private disposed = false

  constructor(private readonly library: ModelLibrary) {}

  update(replay: Replay, map: BuiltMap, time: number, actors: ReadonlyMap<number, PlayerActor>, firstPerson: number | null): void {
    for (const object of this.models.values()) object.root.visible = false
    for (const brush of map.brushes.values()) brush.position.set(0, 0, 0)

    for (const [entity, track] of replay.world) {
      let i = track.indexAt(time)
      if (i < 0) continue
      if (!track.data[i * track.stride]) {
        let before = i - 1
        while (before >= 0 && !track.data[before * track.stride]) before--
        const previous = replay.models.get(track.data[before * track.stride]) ?? ''
        if (/^models\/(?:player|[a-z]*gibs|gib_[a-z_]+)\.mdl$/i.test(previous)) i = before
      }
      const at = i * track.stride
      const index = track.data[at]
      const path = replay.models.get(index)
      if (!path) continue
      const [x, y, z, yaw, sequence, effects, pitch, frame] = track.data.subarray(at + 1, at + 9)
      const next = at + track.stride
      const span = track.times[i + 1] - track.times[i]
      const distance = Math.hypot(track.data[next + 1] - x, track.data[next + 2] - y, track.data[next + 3] - z)
      const mix = track.data[next] === index && span > 0 && span < 1 && distance < Math.max(96, span * 1200)
        ? (time - track.times[i]) / span : 0
      const interpolate = (value: number, offset: number) =>
        mix ? THREE.MathUtils.lerp(value, track.data[next + offset], mix) : value

      const brush = path[0] === '*' ? map.brushes.get(Number(path.slice(1))) : undefined
      if (brush) {
        quakeToVector(interpolate(x, 1), interpolate(y, 2), interpolate(z, 3), brush.position)
        continue
      }

      const body = track.data[at + 11] || 0
      const skin = track.data[at + 12] || 0
      const attachment = track.data[at + 13] || 0
      const actor = attachment ? actors.get(attachment) : undefined
      if (attachment && (!actor || attachment === firstPerson)) continue
      const corpse = path.toLowerCase() === 'models/player.mdl'
      if (!actor && !corpse && !/^models\/(?:w_[a-z0-9_]+|rpgrocket|grenade|hornet|crossbow_bolt|v_tripmine|[a-z]*gibs|gib_[a-z_]+)\.mdl$/i.test(path)) continue
      if (effects & 128) continue
      const asset = corpse ? this.corpseSkin(replay, track.times[i], x, y, z) : path
      const key = [entity, asset, body, skin].join(':')
      const model = this.models.get(key)
      if (!model) {
        this.load(key, asset, corpse, body, skin)
        continue
      }
      if (actor) {
        model.root.position.set(0, 0, 0)
        model.root.quaternion.identity()
        model.root.visible = actor.attachModel(model)
        continue
      }
      if (model.root.parent !== this.root) this.root.add(model.root)
      model.root.visible = true
      quakeToVector(interpolate(x, 1), interpolate(y, 2), interpolate(z, 3), model.root.position)
      model.root.rotation.set(0, THREE.MathUtils.degToRad(yaw), -THREE.MathUtils.degToRad(pitch), 'YXZ')
      model.root.quaternion.multiply(Z_UP)
      const previous = this.lastPose.get(model)
      if (previous?.sequence === sequence && previous.frame === frame) continue
      this.lastPose.set(model, { sequence, frame })
      const clip = model.sequenceInfo[sequence]
      model.applyPose(sequence, frame / 255 * ((clip?.frameCount ?? 1) - 1), 0, 0)
    }
  }

  private corpseSkin(replay: Replay, time: number, x: number, y: number, z: number): string {
    let nearest = 112
    let path = 'models/player/gordon/gordon.mdl'
    for (const player of replay.players) {
      const index = player.track.indexAt(time - 0.0001)
      if (index < 0 || time - player.track.times[index] > 2) continue
      const at = index * player.track.stride
      const data = player.track.data
      const distance = Math.hypot(data[at + P_X] - x, data[at + P_Y] - y, data[at + P_Z] - z)
      if (distance < nearest && /^[a-z0-9_-]+$/i.test(player.model)) {
        nearest = distance
        const model = replay.models.get(data[at + P_MODEL])
        path = model && model.toLowerCase() !== 'models/player.mdl'
          ? model : 'models/player/' + player.model + '/' + player.model + '.mdl'
      }
    }
    return path
  }

  private load(key: string, path: string, corpse: boolean, body: number, skin: number): void {
    if (this.pending.has(key)) return
    this.pending.add(key)
    void this.library.load(path, body, skin).then(async data => {
      if (!data && corpse && path !== 'models/player/gordon/gordon.mdl') {
        data = await this.library.load('models/player/gordon/gordon.mdl')
      }
      if (!data || this.disposed) return
      const instance = new StudioInstance(data)
      instance.root.visible = false
      instance.root.name = corpse ? 'corpse' : path
      this.models.set(key, instance)
      this.root.add(instance.root)
    })
  }

  dispose(): void {
    this.disposed = true
    for (const model of this.models.values()) {
      model.root.removeFromParent()
      model.dispose()
    }
    this.models.clear()
    this.root.clear()
  }
}
