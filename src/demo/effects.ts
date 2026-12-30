import { ByteReader } from '../core/ByteReader.ts'

export type Position = [number, number, number]

export type EffectCue =
  | { kind: 'burst' | 'smoke'; origin: Position; sprite: number; scale: number; rate: number; flags: number }
  | { kind: 'trail'; entity: number; sprite: number; life: number; width: number; color: number; alpha: number }
  | { kind: 'blood'; origin: Position; sprite: number; spray: number; scale: number }
  | { kind: 'gibs'; origin: Position; model: number; speed: number; count: number; life: number }
  | { kind: 'sparks'; origin: Position }
  | { kind: 'gauss'; entity: number; origin: Position | null; angles: Position | null; primary: boolean }

export type ReplayEffect = EffectCue & { time: number }

function position(r: ByteReader): Position {
  return [r.i16() / 8, r.i16() / 8, r.i16() / 8]
}

/** GoldSrc svc_tempentity payload layouts from the Half-Life SDK. */
export function decodeTempEffect(type: number, payload: Uint8Array): EffectCue | undefined {
  const r = new ByteReader(payload)
  switch (type) {
    case 3:
    case 5:
      return { kind: type === 3 ? 'burst' : 'smoke', origin: position(r), sprite: r.u16(),
        scale: r.u8() / 10, rate: r.u8(), flags: type === 3 ? r.u8() : 0 }
    case 22: {
      const entity = r.u16() & 0x0fff
      const sprite = r.u16()
      const life = r.u8() / 10
      const width = r.u8()
      const color = (r.u8() << 16) | (r.u8() << 8) | r.u8()
      return { kind: 'trail', entity, sprite, life, width, color, alpha: r.u8() / 255 }
    }
    case 9:
      return { kind: 'sparks', origin: position(r) }
    case 107:
      return { kind: 'gibs', origin: position(r), speed: r.i16() / 8, model: r.u16(),
        count: Math.min(r.u16(), 12), life: r.u8() / 10 }
    case 115: {
      const origin = position(r)
      const spray = r.u16()
      const sprite = r.u16()
      r.u8() // palette tint; the sprite carries its own colors
      return { kind: 'blood', origin, spray, sprite,
        scale: r.u8() }
    }
  }
}
