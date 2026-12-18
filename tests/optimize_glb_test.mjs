// Run after building the web pkg and npm entries.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { initWasm, optimizeGlb } from '../npm/index.js'
await initWasm({
  module_or_path: readFileSync(
    new URL('../npm/pkg/wasm_spatial_core_bg.wasm', import.meta.url),
  ),
})

// Two independent primitives reuse geometry. The two material indices and the
// animation sampler must still refer to the right objects after repacking.
const attrs = { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }
const arrays = [
  new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]),
  new Float32Array(Array(4).fill([0, 0, 1]).flat()),
  new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
  new Uint16Array([0, 1, 2, 0, 2, 3]),
  new Float32Array([0, 1]),
  new Float32Array([0, 0, 0, 1, 0, 0]),
]
const bin = Buffer.concat(arrays.map((a) => Buffer.from(a.buffer)))
let offset = 0
const doc = {
  asset: { version: '2.0' },
  buffers: [{ byteLength: bin.length }],
  bufferViews: arrays.map((a) => {
    const view = { buffer: 0, byteOffset: offset, byteLength: a.byteLength }
    offset += a.byteLength
    return view
  }),
  accessors: arrays.map((a, i) => ({
    bufferView: i,
    type: ['VEC3', 'VEC3', 'VEC2', 'SCALAR', 'SCALAR', 'VEC3'][i],
    componentType: i === 3 ? 5123 : 5126,
    count: [4, 4, 4, 6, 2, 2][i],
  })),
  meshes: [
    {
      primitives: [0, 1].map((material) => ({
        material,
        attributes: attrs,
        indices: 3,
      })),
    },
  ],
  materials: [{ name: 'A' }, { name: 'B' }],
  nodes: [{ mesh: 0 }],
  scenes: [{ nodes: [0] }],
  scene: 0,
  animations: [
    {
      channels: [{ target: { node: 0, path: 'translation' }, sampler: 0 }],
      samplers: [{ input: 4, output: 5 }],
    },
  ],
}
Object.assign(doc.accessors[0], { min: [0, 0, 0], max: [1, 1, 0] })
Object.assign(doc.accessors[4], { min: [0], max: [1] })
const raw = Buffer.from(JSON.stringify(doc))
const json = Buffer.concat([raw, Buffer.alloc((4 - (raw.length % 4)) % 4, 32)])
const words = (...v) => Buffer.from(new Uint32Array(v).buffer)
const data = Buffer.concat([
  words(0x46546c67, 2, 28 + bin.length + json.length, json.length, 0x4e4f534a),
  json,
  words(bin.length, 0x004e4942),
  bin,
])
for (const ratio of [1, 0.5]) {
  const { bytes, trianglesAfter } = await optimizeGlb(data, { ratio })
  const b = Buffer.from(bytes),
    end = 20 + b.readUInt32LE(12)
  const output = JSON.parse(b.subarray(20, end))
  assert.equal(trianglesAfter, 4) // open edges must stay locked
  assert.deepEqual(
    output.meshes[0].primitives.map((p) => p.material),
    [0, 1],
  )
  assert.deepEqual(output.materials, doc.materials)
  const sampler = output.animations[0].samplers[0]
  for (const [i, key] of ['input', 'output'].entries()) {
    const v = output.bufferViews[output.accessors[sampler[key]].bufferView]
    assert.deepEqual(
      b.subarray(end + 8 + v.byteOffset, end + 8 + v.byteOffset + v.byteLength),
      Buffer.from(arrays[i + 4].buffer),
    )
  }
}
await assert.rejects(optimizeGlb(data, { ratio: 0 }), RangeError)
await assert.rejects(optimizeGlb(data.subarray(0, 23)), /GLB/)
await assert.rejects(optimizeGlb(data, { signal: AbortSignal.abort() }), {
  name: 'AbortError',
})
