import assert from 'node:assert/strict'
import test from 'node:test'
import { buildMapScene } from '../src/bsp/scene.ts'

test('ladder trigger brushes are invisible without hiding ladder or world surfaces', () => {
  const face = (texInfo) => ({
    firstEdge: 0, edgeCount: 3, texInfo, lightmapOffset: -1, styles: [255, 255, 255, 255]
  })
  const model = (firstFace) => ({ origin: [0, 0, 0], firstFace, faceCount: 1 })
  const texInfo = (textureIndex) => ({
    s: [1, 0, 0], sShift: 0, t: [0, 1, 0], tShift: 0, textureIndex, flags: 0
  })
  const texture = (name) => ({ name, width: 1, height: 1, pixels: new Uint8Array([128, 128, 128, 255]) })
  const map = buildMapScene({
    vertices: new Float32Array([0, 0, 0, 16, 0, 0, 0, 16, 0]),
    edges: new Uint16Array([0, 1, 1, 2, 2, 0]),
    surfEdges: new Int32Array([0, 1, 2]),
    faces: [face(0), face(0), face(1), face(0)],
    texInfo: [texInfo(0), texInfo(1)],
    textures: [texture('concrete'), texture('{ladder')],
    models: [model(0), model(1), model(2), model(3)],
    lighting: new Uint8Array(),
    entities: [
      { classname: 'func_ladder', model: '*1' },
      { classname: 'func_wall', model: '*2' },
      { classname: 'func_wall', model: '*3' }
    ]
  })

  try {
    assert.equal(map.root.children[0].children[0].name, 'concrete')
    assert.equal(map.brushes.get(1).children.length, 0)
    assert.equal(map.brushes.get(2).children[0].name, '{ladder')
    assert.equal(map.brushes.get(3).children[0].name, 'concrete')
  } finally {
    map.dispose()
  }
})
