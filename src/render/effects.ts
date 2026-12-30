import * as THREE from 'three'
import type { Replay } from '../demo/replay.ts'
import { lastWeaponShot, type WeaponShot } from '../demo/weapons.ts'
import type { ReplayEffect } from '../demo/effects.ts'
import type { BuiltMap } from '../bsp/scene.ts'
import { StudioInstance } from '../mdl/model.ts'
import type { Hull } from '../bsp/trace.ts'
import { traceLine } from '../bsp/trace.ts'
import { anglesToForward, PLAYER_VIEW_HEIGHT, quakeToVector, threeToQuake } from './coords.ts'
import { createPose, ModelLibrary, samplePlayer } from './players.ts'
import { ReplaySprites } from './sprites.ts'
import { ReplayDecals } from './decals.ts'

const WORLD_UP = new THREE.Vector3(0, 1, 0)
const EFFECT_WINDOW = 12
const GAUSS_DURATION = 0.16
const UP = new THREE.Vector3(0, 0, 1)
const DOWN = new THREE.Vector3(0, -1, 0)
const BLOOD_MARK_LIMIT = 64
// The stock blood sprites are grayscale; the event supplies their color.
const bloodTint = (index: number): number => index === 0 ? 0x151515
  : index >= 195 && index <= 198 ? 0xb3a128 : 0xb51d16

export class ReplayEffects {
  readonly root = new THREE.Group()
  private readonly sprites: ReplaySprites
  private readonly decals: ReplayDecals
  private readonly cylinder = new THREE.CylinderGeometry(1, 1, 1, 32, 1, true)
  private readonly cylinders: THREE.Mesh<THREE.CylinderGeometry, THREE.MeshBasicMaterial>[] = []
  private cylindersUsed = 0
  private readonly beam = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 1, 6),
    new THREE.MeshBasicMaterial({ color: 0xffdb87, transparent: true, depthWrite: false,
      blending: THREE.AdditiveBlending }))
  private readonly point = new THREE.Vector3()
  private readonly trailStart = new THREE.Vector3()
  private readonly trailDirection = new THREE.Vector3()
  private readonly pose = createPose()
  private readonly ray = new THREE.Raycaster()
  private readonly stainGeometry = new THREE.PlaneGeometry(1, 1)
  private readonly stains: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>[] = []
  private readonly gibBursts = new Map<ReplayEffect, StudioInstance[]>()
  private readonly loadingGibs = new Set<ReplayEffect>()
  private readonly unavailableGibs = new Set<string>()
  private gibsInReplay: Extract<ReplayEffect, { kind: 'gibs' }>[] = []
  private activeGibs = new Set<ReplayEffect>()
  private stainsInReplay: Extract<ReplayEffect, { kind: 'blood' }>[] = []
  private disposed = false

  constructor(assetBaseUrl: string, private readonly library: ModelLibrary) {
    this.sprites = new ReplaySprites(assetBaseUrl)
    this.decals = new ReplayDecals(assetBaseUrl)
    this.beam.name = 'gauss-beam'
    this.beam.visible = false
    this.root.add(this.sprites.root, this.beam, this.decals.root)
  }

  prepare(replay: Replay, liveUpdate = false): void {
    this.sprites.preload('sprites/laserdot.spr')
    this.sprites.preload('sprites/spark1.spr')
    this.sprites.preload('sprites/flare6.spr')
    this.sprites.preload('sprites/xbeam1.spr')
    this.sprites.preload('sprites/xspark1.spr')
    this.decals.prepare(replay)
    const spritePaths = new Set<string>()
    if (!liveUpdate) for (const track of replay.world.values()) {
      for (let i = 0; i < track.count; i++) {
        const path = replay.models.get(track.data[i * track.stride])
        if (path && /\.spr$/i.test(path)) spritePaths.add(path)
      }
    }
    for (const path of spritePaths) this.sprites.preload(path)
    this.gibsInReplay = replay.effects.filter((effect): effect is Extract<ReplayEffect, { kind: 'gibs' }> => effect.kind === 'gibs')
    const hasBloodDecals = replay.effects.some(effect => effect.kind === 'decal' &&
      /blood/i.test(replay.decals.get(effect.decal) ?? ''))
    this.stainsInReplay = hasBloodDecals ? [] : replay.effects.filter((effect): effect is Extract<ReplayEffect, { kind: 'blood' }> => effect.kind === 'blood')
    for (const shot of replay.weaponShots) if (shot.flash) this.sprites.preload(`sprites/${shot.flash}.spr`)
    for (const effect of replay.effects) {
      if ('sprite' in effect) this.sprites.preload(replay.models.get(effect.sprite) ?? '')
      if (effect.kind === 'blood') this.sprites.preload(replay.models.get(effect.spray) ?? '')
    }
  }

  update(replay: Replay, hull: Hull | null, map: BuiltMap | null, time: number, shots: ReadonlyMap<number, WeaponShot[]>, firstPerson: number | null): void {
    this.beam.visible = false
    this.sprites.begin()
    for (const cylinder of this.cylinders) cylinder.visible = false
    this.cylindersUsed = 0
    this.decals.update(map, time)
    this.updateStains(replay, map, time)
    this.updateGibs(replay, hull, time)
    for (const player of replay.players) {
      if (player.slot === firstPerson) continue
      const shot = lastWeaponShot(shots.get(player.slot) ?? [], time)
      if (!shot?.flash || time - shot.time >= 0.09) continue
      const pose = samplePlayer(player, shot.time, this.pose)
      if (!pose.present) continue
      this.point.copy(pose.position).addScaledVector(anglesToForward(pose.pitch, pose.yaw), 27)
      this.point.y += 17
      this.sprites.draw(`sprites/${shot.flash}.spr`, this.point, 0, 0.45, 1 - (time - shot.time) / 0.09)
    }
    for (const track of replay.world.values()) {
      const index = track.indexAt(time)
      const at = index * track.stride
      const path = replay.models.get(track.data[at])
      if (index < 0 || !path || !/^sprites\/[a-z0-9_/-]+\.spr$/i.test(path)) continue
      if (track.data[at + 6] & 128) continue
      const next = at + track.stride
      const span = track.times[index + 1] - track.times[index]
      const blend = track.data[next] === track.data[at] && span > 0 && span < 0.2
        ? (time - track.times[index]) / span : 0
      const coordinate = (i: number) => blend ? THREE.MathUtils.lerp(track.data[at + i], track.data[next + i], blend)
        : track.data[at + i]
      quakeToVector(coordinate(1), coordinate(2), coordinate(3), this.point)
      const scale = track.data[at + 10] || 1
      const frame = Math.floor(track.data[at + 8])
      this.sprites.draw(path, this.point, frame, scale, track.data[at + 9] / 255)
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
      if (effect.kind === 'sparks') {
        if (age < 0.20) {
          quakeToVector(...effect.origin, this.point)
          this.sprites.draw('sprites/spark1.spr', this.point, Math.floor(age * 12), 0.5, 1 - age / 0.2)
        }
        continue
      }
      if (effect.kind === 'egon') {
        if (time < effect.end) this.drawEgon(replay, hull, effect, time)
        continue
      }
      if (effect.kind === 'teleport' || effect.kind === 'flash' || effect.kind === 'streak') {
        this.drawParticles(effect, age)
        continue
      }
      if (effect.kind === 'gibs' || effect.kind === 'decal') continue
      const path = replay.models.get(effect.sprite)
      if (!path) continue
      if (effect.kind === 'trail') {
        this.drawTrail(replay, effect, path, time)
        continue
      }

      if (effect.kind === 'sprite') {
        const frame = Math.floor(age * 10)
        if (frame < this.sprites.frameCount(path)) {
          this.sprites.draw(path, quakeToVector(...effect.origin, this.point), frame, effect.scale, effect.alpha)
        }
        continue
      }
      if (effect.kind === 'wave') {
        this.drawWave(effect, path, age)
        continue
      }
      if (effect.kind === 'blood') {
        if (age >= 0.75) continue
        const spray = replay.models.get(effect.spray)
        quakeToVector(...effect.origin, this.point)
        this.point.y += age * 18
        const opacity = 1 - age / 0.75
        const tint = bloodTint(effect.colorIndex)
        if (spray) this.sprites.draw(spray, this.point, Math.floor(age * 16), effect.scale / 18, opacity, tint)
        this.point.y -= age * 20
        this.sprites.draw(path, this.point, Math.floor(age * 12), effect.scale / 12, opacity, tint)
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

  private drawParticles(effect: Extract<ReplayEffect, { kind: 'teleport' | 'flash' | 'streak' }>, age: number) {
    const duration = effect.kind === 'flash' ? effect.life : 0.45
    if (age >= duration) return
    quakeToVector(...effect.origin, this.point)
    const fade = 1 - age / duration
    if (effect.kind === 'flash') {
      this.sprites.draw('sprites/flare6.spr', this.point, 0, effect.radius / 140, fade * 0.6, effect.color)
      return
    }
    const origin = this.point.clone()
    const count = effect.kind === 'streak' ? effect.count : 12
    const direction = effect.kind === 'streak' ? quakeToVector(...effect.direction).normalize() : WORLD_UP
    for (let i = 0; i < count; i++) {
      const angle = i * 2.39996
      const spread = effect.kind === 'streak' ? Math.min(effect.spread, 400) : 100
      const speed = effect.kind === 'streak' ? Math.min(effect.speed, 600) : (i % 4) * 40
      this.point.set(Math.cos(angle) * spread, 25 + i % 3 * 30, Math.sin(angle) * spread)
        .multiplyScalar(age).add(origin).addScaledVector(direction, speed * age)
      this.sprites.draw('sprites/spark1.spr', this.point, 0, 0.24, fade)
    }
  }

  private cylinderMesh(texture: THREE.Texture | null, color: number, opacity: number) {
    let mesh = this.cylinders[this.cylindersUsed++]
    if (!mesh) {
      mesh = new THREE.Mesh(this.cylinder, new THREE.MeshBasicMaterial({
        transparent: true, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending
      }))
      this.cylinders.push(mesh)
      this.root.add(mesh)
    }
    if (mesh.material.map !== texture) {
      mesh.material.map = texture
      mesh.material.needsUpdate = true
    }
    mesh.material.color.setHex(color)
    mesh.material.opacity = opacity
    mesh.visible = true
    return mesh
  }

  private drawWave(effect: Extract<ReplayEffect, { kind: 'wave' }>, path: string, age: number) {
    if (age >= effect.life) return
    const origin = quakeToVector(...effect.origin)
    const radius = Math.min(4096, origin.distanceTo(quakeToVector(...effect.end))) * age / effect.life
    const texture = this.sprites.frame(path, effect.frame + Math.floor(age * effect.rate))?.texture ?? null
    const mesh = this.cylinderMesh(texture, effect.color, effect.alpha * (1 - age / effect.life))
    mesh.name = 'blast-wave'
    mesh.position.copy(origin)
    mesh.quaternion.identity()
    mesh.scale.set(radius, Math.max(4, effect.width), radius)
  }

  private drawEgon(replay: Replay, hull: Hull | null, effect: Extract<ReplayEffect, { kind: 'egon' }>, time: number) {
    const player = replay.players.find(player => player.slot === effect.entity)
    if (!player) return
    const pose = samplePlayer(player, time, this.pose)
    if (!pose.present) return
    const start = pose.position.clone()
    start.y += PLAYER_VIEW_HEIGHT - 3
    const direction = anglesToForward(pose.pitch, pose.yaw)
    const end = start.clone().addScaledVector(direction, 2048)
    const fraction = hull ? traceLine(hull, threeToQuake(start.x, start.y, start.z),
      threeToQuake(end.x, end.y, end.z)).fraction : 1
    if (fraction <= 0) return
    const frame = Math.floor(time * 15)
    const texture = this.sprites.frame('sprites/xbeam1.spr', frame % Math.max(1, this.sprites.frameCount('sprites/xbeam1.spr')))?.texture ?? null
    const length = fraction * 2048
    const mesh = this.cylinderMesh(texture, 0x78baff, 0.85)
    const width = effect.wide ? 5 : 2.6
    mesh.name = 'egon-beam'
    mesh.position.copy(start).addScaledVector(direction, length / 2)
    mesh.quaternion.setFromUnitVectors(WORLD_UP, direction)
    mesh.scale.set(width, length, width)
    this.point.copy(start).addScaledVector(direction, length - 2)
    this.sprites.draw('sprites/xspark1.spr', this.point, frame % 11, 0.8, 1)
  }

  private updateStains(replay: Replay, map: BuiltMap | null, time: number): void {
    for (const stain of this.stains) stain.visible = false
    if (!map) return
    const effects = this.stainsInReplay
    let last = effects.length - 1
    while (last >= 0 && effects[last].time > time) last--
    let drawn = 0
    for (let i = Math.max(0, last - BLOOD_MARK_LIMIT + 1); i <= last; i++) {
      const effect = effects[i]
      const texture = this.sprites.frame(replay.models.get(effect.sprite) ?? '', 3)
      if (!texture) continue
      let stain = this.stains[drawn]
      if (!stain) {
        stain = new THREE.Mesh(this.stainGeometry, new THREE.MeshBasicMaterial({
          transparent: true, depthWrite: false, polygonOffset: true,
          polygonOffsetFactor: -2, polygonOffsetUnits: -2, color: 0xb0332b, opacity: 0.74
        }))
        stain.name = 'blood-stain'
        this.stains.push(stain)
        this.root.add(stain)
      }
      drawn++
      if (stain.userData.effect !== effect) {
        stain.material.color.setHex(bloodTint(effect.colorIndex))
        quakeToVector(...effect.origin, this.point)
        this.point.y += 4
        this.ray.set(this.point, DOWN)
        this.ray.far = 180
        const floor = this.ray.intersectObject(map.root, true)[0]
        stain.userData.effect = effect
        stain.userData.onSurface = Boolean(floor?.face)
        if (floor?.face) {
          const normal = floor.face.normal.clone().transformDirection(floor.object.matrixWorld)
          if (normal.y < 0) normal.negate()
          stain.position.copy(floor.point).addScaledVector(normal, 0.5)
          stain.quaternion.setFromUnitVectors(UP, normal)
          stain.scale.set(effect.scale * 1.8, effect.scale * 1.55, 1)
        }
      }
      if (stain.material.map !== texture.texture) {
        stain.material.map = texture.texture
        stain.material.needsUpdate = true
      }
      stain.visible = stain.userData.onSurface
    }
  }

  private updateGibs(replay: Replay, hull: Hull | null, time: number): void {
    const effects = this.gibsInReplay
    let last = effects.length - 1
    while (last >= 0 && effects[last].time > time) last--
    this.activeGibs = new Set(effects.slice(Math.max(0, last - 7), last + 1))
    for (const [effect, items] of this.gibBursts) {
      if (this.activeGibs.has(effect)) continue
      for (const item of items) {
        this.root.remove(item.root)
        item.dispose()
      }
      this.gibBursts.delete(effect)
    }
    for (let i = Math.max(0, last - 7); i <= last; i++) {
      const effect = effects[i]
      const items = this.gibBursts.get(effect)
      if (items) this.moveGibs(effect, items, hull, time)
      else this.loadGibs(effect, replay)
    }
  }

  private loadGibs(effect: Extract<ReplayEffect, { kind: 'gibs' }>, replay: Replay): void {
    const path = replay.models.get(effect.model)
    if (!path || !/^models\/(?:[a-z]*gibs|gib_[a-z_]+)\.mdl$/i.test(path) || this.loadingGibs.has(effect) || this.unavailableGibs.has(path)) return
    this.loadingGibs.add(effect)
    void this.library.load(path).then(data => {
      this.loadingGibs.delete(effect)
      if (!data) this.unavailableGibs.add(path)
      if (!data || this.disposed || !this.activeGibs.has(effect)) return
      const items = Array.from({ length: effect.count }, () => new StudioInstance(data))
      for (const item of items) {
        item.root.name = 'gib'
        item.root.visible = false
        this.root.add(item.root)
      }
      this.gibBursts.set(effect, items)
    })
  }

  private moveGibs(effect: Extract<ReplayEffect, { kind: 'gibs' }>, items: StudioInstance[], hull: Hull | null, time: number): void {
    const gravity = 800
    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      const angle = i * 2.39996
      const speed = Math.max(70, effect.speed) * (0.65 + (i % 4) / 8)
      const duration = Math.min(time - effect.time, 1.5)
      const start = quakeToVector(...effect.origin)
      const end = start.clone().add(new THREE.Vector3(
        Math.cos(angle) * speed * duration,
        speed * duration - gravity * duration * duration / 2,
        Math.sin(angle) * speed * duration
      ))
      const hit = hull ? traceLine(hull, threeToQuake(start.x, start.y, start.z),
        threeToQuake(end.x, end.y, end.z)).fraction : 1
      item.root.visible = true
      item.root.position.copy(start).lerp(end, hit)
      item.root.rotation.set(-Math.PI / 2, i * 1.3 + duration * 4, 0)
    }
  }

  private drawTrail(replay: Replay, effect: Extract<ReplayEffect, { kind: 'trail' }>, path: string, time: number) {
    const track = replay.world.get(effect.entity)
    if (!track || effect.life <= 0) return
    let index = track.indexAt(time)
    const until = Math.max(effect.time, time - effect.life)
    // A follow effect stays attached for the lifetime of the projectile.
    // Stop at a removal marker or another model if the slot was later reused.
    let origin = Math.max(0, track.indexAt(effect.time))
    if (!track.valueAt(origin, 0)) origin++
    const model = track.valueAt(origin, 0)
    const texture = this.sprites.frame(path, 0)?.texture
    if (!model || !texture || effect.width <= 0) return
    while (index > origin && track.valueAt(index, 0) === 0 && track.times[index] >= until) index--
    for (let drawn = 0; index > origin && track.times[index] >= until && drawn < 32; index--) {
      const at = index * track.stride
      const before = at - track.stride
      if (track.data[at] !== model || track.data[before] !== model) break
      const span = track.times[index] - track.times[index - 1]
      if (span <= 0 || span > 0.2) break
      quakeToVector(track.data[at + 1], track.data[at + 2], track.data[at + 3], this.point)
      quakeToVector(track.data[before + 1], track.data[before + 2], track.data[before + 3], this.trailStart)
      if (track.times[index - 1] < until) {
        this.trailStart.lerp(this.point, (until - track.times[index - 1]) / span)
      }
      const length = this.trailDirection.subVectors(this.point, this.trailStart).length()
      if (length < 0.1) continue
      if (length > Math.max(96, span * 3000)) break
      const age = time - track.times[index]
      const mesh = this.cylinderMesh(texture, effect.color, effect.alpha * (1 - age / effect.life) * 0.65)
      mesh.name = 'projectile-trail'
      mesh.position.copy(this.trailStart).lerp(this.point, 0.5)
      mesh.quaternion.setFromUnitVectors(WORLD_UP, this.trailDirection.multiplyScalar(1 / length))
      const radius = Math.max(0.25, effect.width / 2)
      mesh.scale.set(radius, length, radius)
      drawn++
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
    this.disposed = true
    this.sprites.dispose()
    this.decals.dispose()
    this.cylinder.dispose()
    for (const cylinder of this.cylinders) cylinder.material.dispose()
    this.stainGeometry.dispose()
    for (const stain of this.stains) stain.material.dispose()
    for (const items of this.gibBursts.values()) for (const item of items) item.dispose()
    this.beam.geometry.dispose()
    this.beam.material.dispose()
  }
}
