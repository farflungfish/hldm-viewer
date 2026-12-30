import type { Bsp } from './parser.ts'
import { Wad } from './miptex.ts'

export async function loadMapTextures(bsp: Bsp, assetBaseUrl: string, map: string): Promise<void> {
  const world = bsp.entities.find(entity => entity.classname === 'worldspawn')
  const wads = new Set(
    (world?.wad ?? '').split(';')
      .map(path => path.trim().split(/[/\\]/).pop()?.toLowerCase() ?? '')
      .filter(file => /^[a-z0-9_.-]+\.wad$/.test(file)),
  )
  // Standalone viewer exports may already carry a merged, per-map WAD.
  wads.add(`maps/${map}.wad`)

  for (const file of wads) {
    if (!bsp.textures.some(texture => texture.name && !texture.pixels)) break
    const response = await fetch(`${assetBaseUrl}/${file}`)
    if (!response.ok) continue
    const wad = new Wad(new Uint8Array(await response.arrayBuffer()))
    bsp.textures = bsp.textures.map(texture => {
      return texture.name && !texture.pixels ? wad.get(texture.name) ?? texture : texture
    })
  }
}
