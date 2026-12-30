export interface WeaponShot {
  time: number
  entity: number
  weapon: string
  sequences: readonly string[]
  flash?: string
}

export interface GaussCharge {
  entity: number
  start: number
  end: number
  pitches: { time: number; pitch: number }[]
}

const WEAPONS: Record<string, Omit<WeaponShot, 'time' | 'entity'>> = {
  'events/glock1.sc': { weapon: '9mmhandgun', sequences: ['shoot'], flash: 'muzzleflash1' },
  'events/glock2.sc': { weapon: '9mmhandgun', sequences: ['shoot'], flash: 'muzzleflash1' },
  'events/shotgun1.sc': { weapon: 'shotgun', sequences: ['shoot'], flash: 'muzzleflash2' },
  'events/shotgun2.sc': { weapon: 'shotgun', sequences: ['shoot_big', 'shoot'], flash: 'muzzleflash2' },
  'events/mp5.sc': { weapon: '9mmar', sequences: ['fire1', 'shoot', 'fire'], flash: 'muzzleflash1' },
  'events/python.sc': { weapon: '357', sequences: ['shoot', 'fire'], flash: 'muzzleflash2' },
  'events/gauss.sc': { weapon: 'gauss', sequences: ['fire2', 'fire'] },
  'events/egon_fire.sc': { weapon: 'egon', sequences: ['fire1', 'fire2'] },
  'events/firehornet.sc': { weapon: 'hgun', sequences: ['shoot', 'fire'] },
  'events/snarkfire.sc': { weapon: 'squeak', sequences: ['throw'] },
  'events/rpg.sc': { weapon: 'rpg', sequences: ['fire'] },
  'events/crossbow1.sc': { weapon: 'crossbow', sequences: ['fire1', 'fire'] },
  'events/crossbow2.sc': { weapon: 'crossbow', sequences: ['fire1', 'fire'] }
}

export function weaponShot(script: string, entity: number, time: number): WeaponShot | undefined {
  const weapon = WEAPONS[script]
  return weapon && entity > 0 ? { ...weapon, entity, time } : undefined
}

export function lastWeaponShot(shots: readonly WeaponShot[], time: number): WeaponShot | undefined {
  let lo = 0
  let hi = shots.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (shots[mid].time <= time) lo = mid + 1
    else hi = mid
  }
  return shots[lo - 1]
}

export function activeCharge(charges: readonly GaussCharge[], entity: number, time: number): GaussCharge | undefined {
  return charges.find(charge => charge.entity === entity && charge.start <= time && charge.end > time)
}
