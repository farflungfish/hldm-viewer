import * as THREE from 'three'
import type { Replay } from '../demo/replay.ts'
import type { BuiltMap } from '../bsp/scene.ts'
import { StudioInstance } from '../mdl/model.ts'
import { ModelLibrary } from './players.ts'
import { quakeToVector } from './coords.ts'

const Z_UP = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2)

export class WorldEntities {
  readonly root = new THREE.Group()
  private readonly models = new Map<string, StudioInstance>()
  private readonly pending = new Set<string>()
  private disposed = false

  constructor(private readonly library: ModelLibrary) {}

  update(replay: Replay, map: BuiltMap, time: number): void {
    for (const object of this.models.values()) object.root.visible = false
    for (const brush of map.brushes.values()) brush.position.set(0, 0, 0)

    for (const [entity, track] of replay.world) {
      const i = track.indexAt(time)
      if (i < 0) continue
      const at = i * track.stride
      const index = track.data[at]
      const path = replay.models.get(index)
      if (!path) continue
      const [x, y, z, yaw, sequence, effects, pitch, frame] = track.data.subarray(at + 1, at + 9)
      const next = at + track.stride
      const span = track.times[i + 1] - track.times[i]
      const mix = track.data[next] === index && span > 0 && span < 1
        ? (time - track.times[i]) / span : 0
      const interpolate = (value: number, offset: number) =>
        mix ? THREE.MathUtils.lerp(value, track.data[next + offset], mix) : value

      const brush = path[0] === '*' ? map.brushes.get(Number(path.slice(1))) : undefined
      if (brush) {
        quakeToVector(interpolate(x, 1), interpolate(y, 2), interpolate(z, 3), brush.position)
        continue
      }

      if (!/^models\/(?:w_[a-z0-9_]+|rpgrocket|grenade)\.mdl$/i.test(path) || (effects & 128)) continue
      const key = `${entity}:${path}`
      const model = this.models.get(key)
      if (!model) {
        this.load(key, path)
        continue
      }
      model.root.visible = true
      quakeToVector(interpolate(x, 1), interpolate(y, 2), interpolate(z, 3), model.root.position)
      model.root.rotation.set(0, THREE.MathUtils.degToRad(yaw), -THREE.MathUtils.degToRad(pitch), 'YXZ')
      model.root.quaternion.multiply(Z_UP)
      const clip = model.sequenceInfo[sequence]
      model.applyPose(sequence, frame / 255 * ((clip?.frameCount ?? 1) - 1), 0, 0)
    }
  }

  private load(key: string, path: string): void {
    if (this.pending.has(key)) return
    this.pending.add(key)
    void this.library.load(path).then(data => {
      if (!data || this.disposed) return
      const instance = new StudioInstance(data)
      instance.root.visible = false
      instance.root.name = path
      this.models.set(key, instance)
      this.root.add(instance.root)
    })
  }

  dispose(): void {
    this.disposed = true
    for (const model of this.models.values()) model.dispose()
    this.models.clear()
    this.root.clear()
  }
}
