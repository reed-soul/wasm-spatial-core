import { parseGlb, simplifyMeshQem } from './pkg/wasm_spatial_core.js'

export interface OptimizeGlbOptions {
  /** Fraction of triangles to retain per primitive. Default 1. */
  ratio?: number
  /** Longest edge of each embedded texture. Omit to copy original bytes. */
  maxTextureSize?: number
  /** JPEG only. PNG alpha and format are preserved. */
  jpegQuality?: number
  signal?: AbortSignal
}

type View = {
  buffer: number
  byteOffset?: number
  byteLength: number
  byteStride?: number
  target?: number
}
type Accessor = { bufferView: number; count: number; sparse?: unknown }
type Primitive = {
  attributes: Record<string, number>
  indices?: number
  mode?: number
  targets?: unknown
}
type Document = {
  asset: { version: string }
  buffers: { byteLength: number; uri?: string }[]
  bufferViews: View[]
  accessors: Accessor[]
  meshes: { primitives: Primitive[] }[]
  images?: { bufferView: number; mimeType: string }[]
  animations?: {
    samplers: { input: number; output: number }[]
    channels: { target: { path: string } }[]
  }[]
  skins?: unknown
  extensionsUsed?: string[]
}
const align = (n: number) => Math.ceil(n / 4) * 4
function unpack(bytes: Uint8Array) {
  const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const u = (i: number) => d.getUint32(i, true)
  if (
    bytes.length < 28 ||
    u(0) !== 0x46546c67 ||
    u(4) !== 2 ||
    u(8) !== bytes.length ||
    u(16) !== 0x4e4f534a
  )
    throw Error('Expected a GLB 2.0 file')
  const end = 20 + u(12)
  if (
    end + 8 > bytes.length ||
    u(end + 4) !== 0x004e4942 ||
    end + 8 + u(end) !== bytes.length
  )
    throw Error('Invalid GLB binary chunk')
  const doc = JSON.parse(
    new TextDecoder().decode(bytes.subarray(20, end)),
  ) as Document
  const bin = bytes.subarray(end + 8)
  if (
    doc.buffers.length !== 1 ||
    doc.buffers[0].uri ||
    doc.buffers[0].byteLength > bin.length
  )
    throw Error('Expected a single embedded buffer')
  function view(i: number) {
    const v = doc.bufferViews[i],
      off = v?.byteOffset ?? 0
    if (
      !v ||
      v.buffer !== 0 ||
      !Number.isSafeInteger(off) ||
      off < 0 ||
      !Number.isSafeInteger(v.byteLength) ||
      v.byteLength <= 0 ||
      off + v.byteLength > doc.buffers[0].byteLength
    )
      throw Error('Invalid GLB buffer view')
    return bin.subarray(off, off + v.byteLength)
  }
  return { doc, view }
}

// Copy only referenced views. Original textures never cross the WASM boundary.
class Output {
  views: View[] = []
  accessors: Accessor[] = []
  parts: Uint8Array[] = []
  size = 0
  private copied = new Map<Accessor, number>()
  private shared = new Map<View, number>()
  add(bytes: Uint8Array, source?: View) {
    const i = this.views.length
    this.views.push({
      ...source,
      buffer: 0,
      byteOffset: this.size,
      byteLength: bytes.length,
    })
    this.parts.push(bytes)
    this.size += align(bytes.length)
    return i
  }
  copy(input: ReturnType<typeof unpack>, index: number) {
    const a = input.doc.accessors[index]
    if (!a || a.sparse) throw Error('Missing or sparse accessor')
    const old = this.copied.get(a)
    if (old !== undefined) return old
    const v = input.doc.bufferViews[a.bufferView]
    const bufferView =
      this.shared.get(v) ?? this.add(input.view(a.bufferView), v)
    this.shared.set(v, bufferView)
    this.copied.set(a, this.accessors.length)
    return this.accessors.push({ ...a, bufferView }) - 1
  }
  primitive(input: ReturnType<typeof unpack>, p: Primitive) {
    const attributes = Object.fromEntries(
      Object.entries(p.attributes).map(([k, i]) => [k, this.copy(input, i)]),
    )
    return {
      ...p,
      attributes,
      indices:
        p.indices === undefined ? undefined : this.copy(input, p.indices),
    }
  }
  pack(root: Partial<Document>) {
    const json = new TextEncoder().encode(
      JSON.stringify({
        ...root,
        accessors: this.accessors,
        bufferViews: this.views,
        buffers: [{ byteLength: this.size }],
      }),
    )
    const offset = 20 + align(json.length)
    const bytes = new Uint8Array(offset + 8 + this.size)
    const d = new DataView(bytes.buffer)
    ;[0x46546c67, 2, bytes.length, offset - 20, 0x4e4f534a].forEach((v, i) =>
      d.setUint32(i * 4, v, true),
    )
    bytes.set(json, 20)
    bytes.fill(32, 20 + json.length, offset)
    d.setUint32(offset, this.size, true)
    d.setUint32(offset + 4, 0x004e4942, true)
    this.parts.forEach((p, i) =>
      bytes.set(p, offset + 8 + this.views[i].byteOffset!),
    )
    return bytes
  }
}

function reducePrimitive(
  input: ReturnType<typeof unpack>,
  p: Primitive,
  target: number,
) {
  if (
    Object.keys(p.attributes).some(
      (k) => !['POSITION', 'NORMAL', 'TEXCOORD_0', 'TANGENT'].includes(k),
    )
  )
    throw Error('Unsupported vertex attribute for simplification')
  const tmp = new Output()
  const primitive = tmp.primitive(input, {
    attributes: p.attributes,
    indices: p.indices,
  })
  const src = parseGlb(
    tmp.pack({
      asset: { version: '2.0' },
      meshes: [{ primitives: [primitive] }],
    }),
  )
  try {
    const result = simplifyMeshQem(src, target, true)
    try {
      const mesh = result.mesh
      try {
        if (
          !mesh.indexCount ||
          (!mesh.hasNormals() && p.attributes.NORMAL !== undefined)
        )
          throw Error('Simplification lost geometry')
        return unpack(mesh.toGlb())
      } finally {
        mesh.free()
      }
    } finally {
      result.free()
    }
  } finally {
    src.free()
  }
}

async function resize(
  bytes: Uint8Array,
  type: string,
  max: number,
  quality: number,
) {
  if (!['image/png', 'image/jpeg'].includes(type))
    throw Error('Only JPEG and PNG can be resized')
  const bitmap = await createImageBitmap(
    new Blob([new Uint8Array(bytes)], { type }),
    { colorSpaceConversion: 'none', imageOrientation: 'none' },
  )
  try {
    const scale = max / Math.max(bitmap.width, bitmap.height)
    if (scale >= 1) return bytes
    const canvas = new OffscreenCanvas(
      Math.max(1, Math.round(bitmap.width * scale)),
      Math.max(1, Math.round(bitmap.height * scale)),
    )
    const ctx = canvas.getContext('2d')
    if (!ctx) throw Error('OffscreenCanvas unavailable')
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    const blob = await canvas.convertToBlob({ type, quality })
    if (blob.type !== type) throw Error('Texture encoder unavailable')
    return new Uint8Array(await blob.arrayBuffer())
  } finally {
    bitmap.close()
  }
}

/** Initialize WASM first. Run in a dedicated worker for large inputs. */
export async function optimizeGlb(
  bytes: Uint8Array,
  options: OptimizeGlbOptions = {},
) {
  const { ratio = 1, maxTextureSize: max, jpegQuality = 0.9, signal } = options
  if (
    !(ratio > 0 && ratio <= 1) ||
    !(jpegQuality > 0 && jpegQuality <= 1) ||
    (max !== undefined && (!Number.isInteger(max) || max < 1 || max > 16384))
  )
    throw RangeError('Invalid GLB optimization options')
  signal?.throwIfAborted()
  const input = unpack(bytes),
    { doc } = input
  if (
    doc.extensionsUsed?.length ||
    doc.skins ||
    doc.animations?.some((a) =>
      a.channels.some((c) => c.target.path === 'weights'),
    )
  )
    throw Error('Extensions, skins and morph animations are unsupported')
  const out = new Output()
  let before = 0,
    after = 0,
    resized = 0,
    removedTangents = 0
  for (const mesh of doc.meshes)
    for (const [i, p] of mesh.primitives.entries()) {
      signal?.throwIfAborted()
      if ((p.mode ?? 4) !== 4 || p.targets)
        throw Error('Expected triangle primitives without morph targets')
      const count = doc.accessors[p.indices ?? p.attributes.POSITION].count / 3
      if (!Number.isInteger(count) || count <= 0)
        throw Error('Invalid triangle count')
      before += count
      const target = Math.max(1, Math.round(count * ratio))
      if (target < count) {
        const reduced = reducePrimitive(input, p, target)
        const geometry = out.primitive(
          reduced,
          reduced.doc.meshes[0].primitives[0],
        )
        mesh.primitives[i] = {
          ...p,
          attributes: geometry.attributes,
          indices: geometry.indices,
        }
        after += out.accessors[geometry.indices!].count / 3
        if (p.attributes.TANGENT !== undefined) removedTangents++
      } else {
        mesh.primitives[i] = out.primitive(input, p)
        after += count
      }
    }
  for (const animation of doc.animations ?? [])
    for (const sampler of animation.samplers) {
      sampler.input = out.copy(input, sampler.input)
      sampler.output = out.copy(input, sampler.output)
    }
  for (const image of doc.images ?? []) {
    signal?.throwIfAborted()
    const original = input.view(image.bufferView)
    const encoded =
      max === undefined
        ? original
        : await resize(original, image.mimeType, max, jpegQuality)
    if (encoded !== original) resized++
    image.bufferView = out.add(encoded)
  }
  signal?.throwIfAborted()
  return {
    bytes: out.pack(doc),
    trianglesBefore: before,
    trianglesAfter: after,
    resized,
    removedTangents,
  }
}
