// Run with the local Bounce capture containing Gauss, RPG and grenade fire.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseReplay } from '../src/demo/replay.ts'

const replay = parseReplay(readFileSync(process.argv[2]))
const effects = Object.groupBy(replay.effects, cue => cue.kind)
assert.ok(effects.gauss?.some(cue => cue.angles && cue.entity > 0))
assert.ok(effects.trail?.some(cue => replay.world.has(cue.entity)))
assert.ok(effects.burst?.some(cue => replay.models.get(cue.sprite) === 'sprites/zerogxplode.spr'))
assert.ok(effects.smoke?.length)
assert.ok(effects.blood?.length)
assert.ok(replay.charges.some(charge => charge.end > charge.start && charge.pitches.length > 1))
assert.ok(replay.weaponShots.some(shot => shot.weapon === "shotgun" && shot.sequences.includes("shoot_big")))
assert.ok(replay.sounds.some(cue => cue.path === "player/pl_pain7.wav"))
const models = new Set()
for (const track of replay.world.values()) {
  for (let i = 0; i < track.count; i++) models.add(replay.models.get(track.data[i * track.stride]))
}
assert.ok(models.has('sprites/laserdot.spr'))
assert.ok(models.has('models/w_grenade.mdl'))
assert.ok(models.has("models/player.mdl"))
for (const prefix of ['weapons/gauss2', 'weapons/rocketfire1', 'weapons/explode', 'weapons/grenade_hit']) {
  assert.ok(replay.sounds.some(cue => cue.path.startsWith(prefix)), prefix)
}
console.log('Bounce projectile, weapon effect, and sound checks passed')
