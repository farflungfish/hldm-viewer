import * as THREE from 'three'
import type { Replay } from '../demo/replay.ts'
import type { ReplayEffect } from '../demo/effects.ts'
import type { Hull } from '../bsp/trace.ts'
import { traceLine } from '../bsp/trace.ts'
import { anglesToForward, PLAYER_VIEW_HEIGHT, quakeToVector, threeToQuake } from './coords.ts'
import { createPose, samplePlayer } from './players.ts'
import { ReplaySprites } from './sprites.ts'

const WORLD_UP = new THREE.Vector3(0, 1, 0)
const EFFECT_WINDOW = 12
const GAUSS_DURATION = 0.16

export class ReplayEffects {
  readonly root = new THREE.Group()
  private readonly sprites: ReplaySprites
  private readonly beam = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 1, 6),
    new THREE.MeshBasicMaterial({ color: 0xffdb87, transparent: true, depthWrite: false,
      blending: THREE.AdditiveBlending }))
  private readonly point = new THREE.Vector3()
  private readonly pose = createPose()

  constructor(assetBaseUrl: string) {
    this.sprites = new ReplaySprites(assetBaseUrl)
    this.beam.name = 'gauss-beam'
    this.beam.visible = false
    this.root.add(this.sprites.root, this.beam)
  }

  prepare(replay: Replay): void {
    this.sprites.preload('sprites/laserdot.spr')
    for (const effect of replay.effects) {
      if ('sprite' in effect) this.sprites.preload(replay.models.get(effect.sprite) ?? '')
      if (effect.kind === 'blood') this.sprites.preload(replay.models.get(effect.spray) ?? '')
    }
  }

  update(replay: Replay, hull: Hull | null, time: number): void {
    this.beam.visible = false
    this.sprites.begin()
    for (const track of replay.world.values()) {
      const index = track.indexAt(time)
      const at = index * track.stride
      if (index < 0 || replay.models.get(track.data[at])?.toLowerCase() !== 'sprites/laserdot.spr') continue
      if (track.data[at + 6] & 128) continue
      const next = at + track.stride
      const span = track.times[index + 1] - track.times[index]
      const blend = track.data[next] === track.data[at] && span > 0 && span < 0.2
        ? (time - track.times[index]) / span : 0
      const coordinate = (i: number) => blend ? THREE.MathUtils.lerp(track.data[at + i], track.data[next + i], blend)
        : track.data[at + i]
      quakeToVector(coordinate(1), coordinate(2), coordinate(3), this.point)
      this.sprites.draw('sprites/laserdot.spr', this.point, 0, 0.8, track.data[at + 9] / 255)
    }

    const effects = replay.effects
    let lo = 0
    let hi = effects.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (effects[mid].time < time - EFFECT_WINDOW) lo = mid + 1
      else hi = mid
    }
    for (let i = lo; i < effects.length && effects[i].time <= time; i++) {
      const effect = effects[i]
      const age = time - effect.time
      if (effect.kind === 'gauss') {
        if (age < GAUSS_DURATION) this.drawGauss(replay, hull, effect, age)
        continue
      }
      const path = replay.models.get(effect.sprite)
      if (!path) continue
      if (effect.kind === 'trail') {
        this.drawTrail(replay, effect, path, time)
        continue
      }

      if (effect.kind === 'blood') {
        if (age >= 0.75) continue
        const spray = replay.models.get(effect.spray)
        quakeToVector(...effect.origin, this.point)
        this.point.y += age * 18
        const opacity = 1 - age / 0.75
        if (spray) this.sprites.draw(spray, this.point, Math.floor(age * 16), effect.scale / 18, opacity)
        this.point.y -= age * 20
        this.sprites.draw(path, this.point, Math.floor(age * 12), effect.scale / 12, opacity)
        continue
      }

      const duration = effect.kind === 'burst' ? 1 : 1.5
      if (age >= duration) continue
      quakeToVector(...effect.origin, this.point)
      if (effect.kind === 'smoke') this.point.y += age * 30
      this.sprites.draw(path, this.point, Math.floor(age * (effect.rate || 12)),
        effect.scale, Math.min(1, (1 - age / duration) * 2))
    }
  }

  private drawTrail(replay: Replay, effect: Extract<ReplayEffect, { kind: 'trail' }>, path: string, time: number) {
    const track = replay.world.get(effect.entity)
    if (!track || effect.life <= 0) return
    let index = track.indexAt(time)
    const until = Math.max(effect.time, time - effect.life)
    // A follow effect stays attached for the lifetime of the projectile.
    // Stop at a removal marker or another model if the slot was later reused.
    const origin = track.indexAt(effect.time)
    const model = origin >= 0 ? track.data[origin * track.stride] : 0
    if (!model) return
    while (index >= 0 && track.data[index * track.stride] === 0 && track.times[index] >= until) index--
    for (let drawn = 0; index >= 0 && track.times[index] >= until && drawn < 32; index--, drawn++) {
      const at = index * track.stride
      if (track.data[at] !== model) break
      const age = time - track.times[index]
      quakeToVector(track.data[at + 1], track.data[at + 2], track.data[at + 3], this.point)
      this.sprites.draw(path, this.point, Math.floor(age * 5), (effect.width / 32) * (1 + age * 0.5),
        effect.alpha * (1 - age / effect.life) * 0.65, effect.color)
    }
  }

  private drawGauss(replay: Replay, hull: Hull | null, effect: Extract<ReplayEffect, { kind: 'gauss' }>, age: number) {
    const player = replay.players.find(player => player.slot === effect.entity)
    const pose = player && samplePlayer(player, effect.time, this.pose)
    if (!effect.origin && !pose?.present) return
    const start = effect.origin ? quakeToVector(...effect.origin) : pose!.position.clone()
    start.y += PLAYER_VIEW_HEIGHT
    const pitch = effect.angles?.[0] ?? pose?.pitch ?? 0
    const yaw = effect.angles?.[1] ?? pose?.yaw ?? 0
    const direction = anglesToForward(pitch, yaw)
    const end = start.clone().addScaledVector(direction, 8192)
    const fraction = hull ? traceLine(hull, threeToQuake(start.x, start.y, start.z),
      threeToQuake(end.x, end.y, end.z)).fraction : 1
    if (fraction <= 0) return
    const length = fraction * 8192
    const width = effect.primary ? 1 : 2.5
    this.beam.visible = true
    this.beam.position.copy(start).addScaledVector(direction, length / 2)
    this.beam.quaternion.setFromUnitVectors(WORLD_UP, direction)
    this.beam.scale.set(width, length, width)
    this.beam.material.opacity = 1 - age / GAUSS_DURATION
  }

  dispose(): void {
    this.sprites.dispose()
    this.beam.geometry.dispose()
    this.beam.material.dispose()
  }
}
