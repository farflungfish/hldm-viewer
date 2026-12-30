import * as THREE from 'three'
import type { Replay } from '../demo/replay.ts'
import type { ReplayEffect } from '../demo/effects.ts'
import type { BuiltMap } from '../bsp/scene.ts'
import { Wad } from '../bsp/miptex.ts'
import { createImageTexture } from './texture.ts'
import { quakeToVector } from './coords.ts'

type MarkCue = Extract<ReplayEffect, { kind: 'decal' }>
type Placement = { position: THREE.Vector3; rotation: THREE.Quaternion };
type MarkMesh = THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>

const MAX_MARKS = 80
const PROJECTIONS_PER_FRAME = 2
const NORMAL = new THREE.Vector3(0, 0, 1)
const DIRECTIONS = [
  new THREE.Vector3(0, -1, 0), new THREE.Vector3(0, 1, 0),
  new THREE.Vector3(-1, 0, 0), new THREE.Vector3(1, 0, 0),
  new THREE.Vector3(0, 0, -1), new THREE.Vector3(0, 0, 1)
]
const PROJECTION_DEPTH = 18

export class ReplayDecals {
  readonly root = new THREE.Group()
  private readonly geometry = new THREE.PlaneGeometry(1, 1)
  private readonly meshes: MarkMesh[] = []
  private readonly placements = new WeakMap<MarkCue, Placement | null>()
  private readonly textures = new Map<string, THREE.DataTexture>()
  private readonly ray = new THREE.Raycaster()
  private cues: MarkCue[] = []
  private names = new Map<number, string>()
  private wad?: Wad
  private requested = false
  private disposed = false

  constructor(private readonly assetBaseUrl: string) {}

  prepare(replay: Replay): void {
    this.cues = replay.effects.filter((effect): effect is MarkCue => effect.kind === 'decal')
    this.names = replay.decals
    if (this.requested || !this.cues.length) return
    this.requested = true
    void fetch(this.assetBaseUrl + '/decals.wad').then(async response => {
      if (!response.ok) return
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (!this.disposed) this.wad = new Wad(bytes)
    }).catch(() => { /* Older installs might not have the game decals. */ })
  }

  update(map: BuiltMap | null, time: number): void {
    for (const mesh of this.meshes) mesh.visible = false
    if (!map || !this.wad) return
    let low = 0
    let high = this.cues.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (this.cues[mid].time <= time) low = mid + 1
      else high = mid
    }

    let shown = 0
    let projected = 0
    // A seek can reveal dozens of previously unseen marks. Project the
    // newest first and spread the raycasts over multiple animation frames.
    for (let i = low - 1; i >= Math.max(0, low - MAX_MARKS); i--) {
      const cue = this.cues[i]
      const name = this.names.get(cue.decal)
      const texture = name && this.texture(name)
      if (!texture) continue

      let placement = this.placements.get(cue)
      if (placement === undefined) {
        if (projected >= PROJECTIONS_PER_FRAME) continue
        projected++
        placement = this.project(map, cue)
        this.placements.set(cue, placement)
      }
      if (!placement) continue

      let mesh = this.meshes[shown++]
      if (!mesh) {
        mesh = new THREE.Mesh(this.geometry, new THREE.MeshBasicMaterial({
          transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2
        }))
        mesh.name = 'recorded-decal'
        this.meshes.push(mesh)
        this.root.add(mesh)
      }
      if (mesh.userData.cue !== cue) {
        mesh.userData.cue = cue
        mesh.position.copy(placement.position)
        mesh.quaternion.copy(placement.rotation)
        mesh.scale.set(texture.image.width, texture.image.height, 1)
      }
      if (mesh.material.map !== texture) {
        mesh.material.map = texture
        mesh.material.needsUpdate = true
      }
      mesh.visible = true
    }
  }

  private texture(name: string): THREE.DataTexture | undefined {
    const cached = this.textures.get(name)
    if (cached) return cached
    const image = this.wad?.get(name, true)
    if (!image?.pixels) return
    const texture = createImageTexture(image.pixels, image.width, image.height)
    this.textures.set(name, texture)
    return texture
  }

  private project(map: BuiltMap, cue: MarkCue): Placement | null {
    const position = quakeToVector(...cue.origin)
    const start = new THREE.Vector3()
    let nearest: THREE.Intersection | undefined
    let distance = Infinity
    this.ray.far = PROJECTION_DEPTH * 2
    for (const direction of DIRECTIONS) {
      this.ray.set(start.copy(position).addScaledVector(direction, -PROJECTION_DEPTH), direction)
      const hit = this.ray.intersectObject(map.root, true)[0]
      if (!hit?.face) continue
      const gap = hit.point.distanceToSquared(position)
      if (gap < distance) {
        nearest = hit
        distance = gap
      }
    }
    if (!nearest?.face || distance > PROJECTION_DEPTH ** 2) return null
    const normal = nearest.face.normal.clone().transformDirection(nearest.object.matrixWorld)
    return {
      position: nearest.point.addScaledVector(normal, 0.3),
      rotation: new THREE.Quaternion().setFromUnitVectors(NORMAL, normal)
    }
  }

  dispose(): void {
    this.disposed = true
    this.geometry.dispose()
    for (const mesh of this.meshes) mesh.material.dispose()
    for (const texture of this.textures.values()) texture.dispose()
  }
}
