// Run with the 26-second Bounce capture, supplied locally.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseReplay, P_FRAME, PLAYER_STRIDE } from '../src/demo/replay.ts'

const replay = parseReplay(readFileSync(process.argv[2]))
assert.equal(replay.gameDir, 'valve')
assert.equal(replay.mapName, 'bounce')
assert.deepEqual(replay.players.map(p => [p.slot, p.name]), [[2, 'Doug']])
const track = replay.players[0].track
assert.equal(track.count, 353)
const frames = track.data.filter((_, index) => index % PLAYER_STRIDE === P_FRAME)
assert.ok(new Set(frames).size > 1)
assert.deepEqual(replay.kills.map(k => [k.attacker, k.victim, k.weapon, k.headshot]),
  [['Doug', 'Doug', 'satchel', false]])
assert.ok(replay.sounds.some(cue => cue.path === 'player/pl_step1.wav'))
console.log('Bounce player, animation, kill and sound checks passed')
