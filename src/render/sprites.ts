import * as THREE from 'three'
import { ByteReader } from '../core/ByteReader.ts'

interface SpriteFrame {
  texture: THREE.DataTexture
  width: number
  height: number
}

interface SpriteSheet {
  frames: SpriteFrame[]
  additive: boolean
}

function decodeSprite(bytes: Uint8Array): SpriteSheet {
  const r = new ByteReader(bytes)
  if (r.strFixed(4) !== 'IDSP' || r.i32() !== 2) throw new Error('Expected a GoldSrc sprite')
  r.skip(4)
  const format = r.i32()
  r.skip(12)
  const count = r.i32()
  r.skip(8)
  const entries = r.u16()
  if (entries < 1 || entries > 256 || count < 1 || count > 256) throw new Error('Invalid sprite header')
  const palette = r.slice(entries * 3)
  const frames: SpriteFrame[] = []
  const readFrame = () => {
    r.skip(8)
    const width = r.i32()
    const height = r.i32()
    if (width < 1 || height < 1 || width * height > 262144 || frames.length >= 256) {
      throw new Error('Invalid sprite frame')
    }
    const pixels = r.slice(width * height)
    if (pixels.length !== width * height) throw new Error('Incomplete sprite frame')
    const rgba = new Uint8Array(width * height * 4)
    for (let i = 0; i < pixels.length; i++) {
      const index = pixels[i]
      const color = (format === 2 ? entries - 1 : index) * 3
      const offset = i * 4
      rgba[offset] = palette[color]
      rgba[offset + 1] = palette[color + 1]
      rgba[offset + 2] = palette[color + 2]
      rgba[offset + 3] = format === 2 ? index : format === 3 && index === 255 ? 0 : 255
    }
    const texture = new THREE.DataTexture(rgba, width, height)
    texture.colorSpace = THREE.SRGBColorSpace
    texture.magFilter = THREE.LinearFilter
    texture.minFilter = THREE.LinearFilter
    texture.flipY = true
    texture.needsUpdate = true
    frames.push({ texture, width, height })
  }
  try {
    for (let i = 0; i < count; i++) {
      const kind = r.i32()
      if (kind === 0) readFrame()
      else if (kind === 1) {
        const length = r.i32()
        if (length < 1 || length > 256) throw new Error('Invalid sprite frame group')
        r.skip(length * 4)
        for (let j = 0; j < length; j++) readFrame()
      } else throw new Error('Unknown sprite frame type')
    }
  } catch (error) {
    for (const frame of frames) frame.texture.dispose()
    throw error
  }
  return { frames, additive: format === 1 }
}

/** Cached sprite textures and a reusable billboard pool for replay frames. */
export class ReplaySprites {
  readonly root = new THREE.Group()
  private readonly sheets = new Map<string, SpriteSheet>()
  private readonly loading = new Set<string>()
  private readonly pool: THREE.Sprite[] = []
  private used = 0
  private disposed = false

  constructor(private readonly baseUrl: string) {}

  preload(path: string): void {
    if (!/^sprites\/[a-z0-9_/-]+\.spr$/i.test(path) || this.loading.has(path)) return
    path = path.toLowerCase()
    if (this.loading.has(path)) return
    this.loading.add(path)
    void fetch(`${this.baseUrl}/${path}`).then(async response => {
      if (response.ok && !this.disposed) {
        const bytes = await response.arrayBuffer()
        if (!this.disposed) this.sheets.set(path, decodeSprite(new Uint8Array(bytes)))
      }
    }).catch(error => console.warn(`Could not load sprite ${path}:`, error.message))
  }

  frameCount(path: string): number {
    return this.sheets.get(path.toLowerCase())?.frames.length ?? 0
  }

  frame(path: string, index: number): SpriteFrame | undefined {
    const frames = this.sheets.get(path)?.frames
    return frames?.[Math.min(index, frames.length - 1)]
  }

  begin(): void {
    for (let i = 0; i < this.used; i++) this.pool[i].visible = false
    this.used = 0
  }

  draw(path: string, position: THREE.Vector3, frame: number, scale: number, opacity: number, color = 0xffffff): void {
    const sheet = this.sheets.get(path.toLowerCase())
    if (!sheet) {
      this.preload(path)
      return
    }
    if (opacity <= 0 || scale <= 0) return
    const texture = sheet.frames[Math.min(frame, sheet.frames.length - 1)]
    let sprite = this.pool[this.used]
    if (!sprite) {
      sprite = new THREE.Sprite(new THREE.SpriteMaterial({ transparent: true, depthWrite: false }))
      this.pool.push(sprite)
      this.root.add(sprite)
    }
    this.used++
    sprite.name = path
    sprite.visible = true
    sprite.position.copy(position)
    sprite.scale.set(texture.width * scale, texture.height * scale, 1)
    const blending = sheet.additive ? THREE.AdditiveBlending : THREE.NormalBlending
    if (!sprite.material.map || sprite.material.blending !== blending) sprite.material.needsUpdate = true
    sprite.material.map = texture.texture
    sprite.material.blending = blending
    sprite.material.opacity = opacity
    sprite.material.color.setHex(color)
  }

  dispose(): void {
    this.disposed = true
    for (const sheet of this.sheets.values()) for (const frame of sheet.frames) frame.texture.dispose()
    for (const sprite of this.pool) sprite.material.dispose()
  }
}
