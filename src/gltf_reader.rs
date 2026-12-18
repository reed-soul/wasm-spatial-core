//! glTF / GLB reader — parse binary GLB into Spatial IR [`MeshChunk`].
//!
//! Mirrors the subset produced by [`crate::gltf_writer`]: TRIANGLES / POINTS
//! primitives with float POSITION, NORMAL and TEXCOORD_0. Static single-primitive
//! materials and embedded images follow the WASM parse → QEM → export path.

use serde::Deserialize;
use std::collections::HashMap;
use wasm_bindgen::prelude::*;

use crate::errors::{SpatialError, SpatialErrorDetail};
use crate::spatial_ir::{Aabb, ChunkMeta, MeshChunk, WasmMeshChunk};
use crate::validate_input_size;
use crate::{MAX_MESH_INDICES, MAX_MESH_VERTICES};

const GLB_MAGIC: &[u8; 4] = b"glTF";
const CHUNK_JSON: &[u8; 4] = b"JSON";
const CHUNK_BIN: &[u8; 4] = b"BIN\0";

const COMPONENT_FLOAT: u32 = 5126;
const COMPONENT_UNSIGNED_INT: u32 = 5125;
const COMPONENT_UNSIGNED_SHORT: u32 = 5123;

// ===========================================================================
// glTF JSON model (deserialize subset)
// ===========================================================================

#[derive(Debug, Deserialize)]
struct GltfRoot {
    #[serde(default)]
    meshes: Vec<GltfMesh>,
    #[serde(default)]
    accessors: Vec<GltfAccessor>,
    #[serde(rename = "bufferViews", default)]
    buffer_views: Vec<GltfBufferView>,
    #[serde(default)]
    extensions_used: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct GltfMesh {
    primitives: Vec<GltfPrimitive>,
}

#[derive(Debug, Deserialize)]
struct GltfPrimitive {
    attributes: HashMap<String, u32>,
    indices: Option<u32>,
    mode: Option<u32>,
}

#[derive(Debug, Deserialize)]
struct GltfAccessor {
    #[serde(rename = "bufferView")]
    buffer_view: Option<u32>,
    #[serde(rename = "byteOffset", default)]
    byte_offset: u32,
    #[serde(rename = "componentType")]
    component_type: u32,
    count: u32,
    #[serde(rename = "type")]
    accessor_type: String,
}

#[derive(Debug, Deserialize)]
struct GltfBufferView {
    #[serde(rename = "byteStride")]
    stride: Option<usize>,
    #[serde(rename = "byteOffset", default)]
    byte_offset: u32,
    #[serde(rename = "byteLength")]
    byte_length: u32,
}

struct GlbChunks<'a> {
    json: &'a [u8],
    bin: &'a [u8],
}

// ===========================================================================
// Core parser
// ===========================================================================

/// Parse a GLB file into a merged [`MeshChunk`].
///
/// Multiple mesh primitives are concatenated with remapped indices.
pub fn parse_glb_core(bytes: &[u8]) -> Result<MeshChunk, SpatialErrorDetail> {
    let chunks = split_glb(bytes)?;
    let root: GltfRoot = serde_json::from_slice(chunks.json)
        .map_err(|e| SpatialError::ParseError.with_detail(format!("invalid glTF JSON: {e}")))?;

    if !root.extensions_used.is_empty() {
        return Err(SpatialError::InvalidInput.with_detail(format!(
            "unsupported glTF extensions: {}",
            root.extensions_used.join(", ")
        )));
    }

    if root.meshes.is_empty() {
        return Err(SpatialError::InvalidInput.with_detail("GLB contains no meshes"));
    }

    let mut merged_positions = Vec::new();
    let mut merged_uv = Vec::new();
    let mut merged_indices = Vec::new();
    let mut merged_normals: Option<Vec<f32>> = None;
    let mut mode = MeshChunk::MODE_TRIANGLES;

    for mesh in &root.meshes {
        for primitive in &mesh.primitives {
            let prim_mode = primitive.mode.unwrap_or(MeshChunk::MODE_TRIANGLES);
            if merged_positions.is_empty() {
                mode = prim_mode;
            } else if mode != prim_mode {
                return Err(SpatialError::InvalidInput
                    .with_detail("mixed primitive modes in one GLB are not supported"));
            }

            let vertex_offset = (merged_positions.len() / 3) as u32;
            let positions = read_vec3_f32(
                &root,
                chunks.bin,
                primitive.attributes.get("POSITION").copied(),
            )?;
            let new_vertex_count = positions.len() / 3;
            let total_vertices = merged_positions.len() / 3 + new_vertex_count;
            if total_vertices > MAX_MESH_VERTICES {
                return Err(SpatialError::InputTooLarge.with_detail(format!(
                    "GLB vertex count {total_vertices} exceeds limit of {MAX_MESH_VERTICES}"
                )));
            }
            let normals = match primitive.attributes.get("NORMAL") {
                Some(idx) => Some(read_vec3_f32(&root, chunks.bin, Some(*idx))?),
                None => None,
            };

            if let Some(ref n) = normals {
                if n.len() != positions.len() {
                    return Err(SpatialError::ParseError
                        .with_detail("NORMAL count does not match POSITION count"));
                }
            }

            if let Some(&idx) = primitive.attributes.get("TEXCOORD_0") {
                let uv = read_vector(&root, chunks.bin, Some(idx), 2)?;
                if uv.len() != new_vertex_count * 2 {
                    return Err(SpatialError::ParseError.with_detail("UV count mismatch"));
                }
                merged_uv.extend(uv);
            }
            merged_positions.extend_from_slice(&positions);

            match &mut merged_normals {
                None if normals.is_some() => merged_normals = normals,
                Some(acc) => {
                    if let Some(n) = normals {
                        acc.extend_from_slice(&n);
                    } else {
                        acc.extend(std::iter::repeat_n(0.0, positions.len()));
                    }
                }
                None => {}
            }

            if let Some(indices_accessor) = primitive.indices {
                let indices = read_indices(&root, chunks.bin, indices_accessor)?;
                let total_indices = merged_indices.len() + indices.len();
                if total_indices > MAX_MESH_INDICES {
                    return Err(SpatialError::InputTooLarge.with_detail(format!(
                        "GLB index count {total_indices} exceeds limit of {MAX_MESH_INDICES}"
                    )));
                }
                if indices
                    .iter()
                    .any(|&index| index as usize >= new_vertex_count)
                {
                    return Err(SpatialError::ParseError.with_detail("vertex index out of range"));
                }
                merged_indices.extend(indices.into_iter().map(|i| i + vertex_offset));
            } else if prim_mode == MeshChunk::MODE_TRIANGLES {
                let vertex_count = positions.len() / 3;
                merged_indices.extend((0..vertex_count as u32).map(|i| i + vertex_offset));
            }
        }
    }

    if merged_positions.is_empty() {
        return Err(SpatialError::InvalidInput.with_detail("GLB mesh has no vertices"));
    }

    if mode == MeshChunk::MODE_TRIANGLES && merged_indices.is_empty() {
        return Err(SpatialError::ParseError.with_detail("triangle mesh has no indices"));
    }

    if !merged_uv.is_empty() && merged_uv.len() / 2 != merged_positions.len() / 3 {
        return Err(SpatialError::InvalidInput.with_detail("mixed UV coverage"));
    }
    let aabb = Aabb::from_positions(&merged_positions);
    let byte_budget = merged_positions.len() * 4
        + merged_uv.len() * 4
        + merged_indices.len() * 4
        + merged_normals.as_ref().map_or(0, |n| n.len() * 4);

    let mut metadata = ChunkMeta::new("glb").with_aabb(aabb);
    metadata.byte_budget = Some(byte_budget);

    Ok(MeshChunk {
        metadata,
        positions: merged_positions,
        indices: merged_indices,
        normals: merged_normals,
        texcoords: (!merged_uv.is_empty()).then_some(merged_uv),
        mode,
    })
}

fn split_glb(bytes: &[u8]) -> Result<GlbChunks<'_>, SpatialErrorDetail> {
    if bytes.len() < 12 {
        return Err(SpatialError::InvalidInput.with_detail("GLB too small"));
    }
    if &bytes[0..4] != GLB_MAGIC {
        return Err(SpatialError::InvalidInput.with_detail("invalid GLB magic"));
    }

    let version = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
    if version != 2 {
        return Err(
            SpatialError::InvalidInput.with_detail(format!("unsupported GLB version: {version}"))
        );
    }

    let total_length = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]) as usize;
    if total_length != bytes.len() {
        return Err(SpatialError::InvalidInput.with_detail(format!(
            "GLB length mismatch: header={total_length}, actual={}",
            bytes.len()
        )));
    }

    let mut offset = 12;
    let mut json: Option<&[u8]> = None;
    let mut bin: &[u8] = &[];

    while offset + 8 <= bytes.len() {
        let chunk_len = u32::from_le_bytes([
            bytes[offset],
            bytes[offset + 1],
            bytes[offset + 2],
            bytes[offset + 3],
        ]) as usize;
        let chunk_type = &bytes[offset + 4..offset + 8];
        offset += 8;

        if offset + chunk_len > bytes.len() {
            return Err(SpatialError::ParseError.with_detail("truncated GLB chunk"));
        }

        let chunk_data = &bytes[offset..offset + chunk_len];
        offset += chunk_len;

        if chunk_type == CHUNK_JSON {
            json = Some(chunk_data);
        } else if chunk_type == CHUNK_BIN {
            bin = chunk_data;
        }
    }

    let json =
        json.ok_or_else(|| SpatialError::ParseError.with_detail("GLB missing JSON chunk"))?;
    Ok(GlbChunks { json, bin })
}

fn accessor_bytes<'a>(
    root: &GltfRoot,
    bin: &'a [u8],
    accessor_index: u32,
) -> Result<&'a [u8], SpatialErrorDetail> {
    let accessor = root
        .accessors
        .get(accessor_index as usize)
        .ok_or_else(|| SpatialError::ParseError.with_detail("accessor index out of range"))?;

    let buffer_view_index = accessor.buffer_view.ok_or_else(|| {
        SpatialError::ParseError.with_detail("accessor has no bufferView (sparse not supported)")
    })?;

    let buffer_view = root
        .buffer_views
        .get(buffer_view_index as usize)
        .ok_or_else(|| SpatialError::ParseError.with_detail("bufferView index out of range"))?;

    let offset = buffer_view.byte_offset as usize;
    let view = bin
        .get(offset..)
        .and_then(|b| b.get(..buffer_view.byte_length as usize))
        .ok_or_else(|| SpatialError::ParseError.with_detail("bufferView out of range"))?;
    view.get(accessor.byte_offset as usize..)
        .ok_or_else(|| SpatialError::ParseError.with_detail("accessor out of range"))
}

fn read_vec3_f32(
    root: &GltfRoot,
    bin: &[u8],
    accessor_index: Option<u32>,
) -> Result<Vec<f32>, SpatialErrorDetail> {
    read_vector(root, bin, accessor_index, 3)
}

fn read_vector(
    root: &GltfRoot,
    bin: &[u8],
    accessor_index: Option<u32>,
    size: usize,
) -> Result<Vec<f32>, SpatialErrorDetail> {
    let accessor_index =
        accessor_index.ok_or_else(|| SpatialError::ParseError.with_detail("missing accessor"))?;
    let accessor = root
        .accessors
        .get(accessor_index as usize)
        .ok_or_else(|| SpatialError::ParseError.with_detail("accessor index out of range"))?;

    if accessor.accessor_type != format!("VEC{size}") || accessor.component_type != COMPONENT_FLOAT
    {
        return Err(SpatialError::ParseError.with_detail(format!("expected FLOAT VEC{size}")));
    }
    let count = accessor.count as usize;
    if count > MAX_MESH_VERTICES {
        return Err(SpatialError::InputTooLarge.with_detail(format!(
            "GLB accessor vertex count {count} exceeds limit of {MAX_MESH_VERTICES}"
        )));
    }

    let raw = accessor_bytes(root, bin, accessor_index)?;
    let width = size * 4;
    let stride = root.buffer_views[accessor.buffer_view.unwrap() as usize]
        .stride
        .unwrap_or(width);
    if stride < width
        || stride > 252
        || !stride.is_multiple_of(4)
        || count > 0 && (raw.len() < width || count - 1 > (raw.len() - width) / stride)
    {
        return Err(SpatialError::ParseError.with_detail("invalid vector accessor layout"));
    }
    let mut out = Vec::with_capacity(count * size);
    for row in raw.chunks(stride).take(count) {
        out.extend(
            row[..width]
                .chunks_exact(4)
                .map(|x| f32::from_le_bytes(x.try_into().unwrap())),
        );
    }
    Ok(out)
}

fn read_indices(
    root: &GltfRoot,
    bin: &[u8],
    accessor_index: u32,
) -> Result<Vec<u32>, SpatialErrorDetail> {
    let accessor = root
        .accessors
        .get(accessor_index as usize)
        .ok_or_else(|| SpatialError::ParseError.with_detail("indices accessor out of range"))?;

    if accessor.accessor_type != "SCALAR" {
        return Err(SpatialError::ParseError.with_detail("indices accessor must be SCALAR"));
    }

    let raw = accessor_bytes(root, bin, accessor_index)?;
    let count = accessor.count as usize;
    if count > MAX_MESH_INDICES {
        return Err(SpatialError::InputTooLarge.with_detail(format!(
            "GLB index accessor count {count} exceeds limit of {MAX_MESH_INDICES}"
        )));
    }

    match accessor.component_type {
        COMPONENT_UNSIGNED_INT => {
            if raw.len() < count * 4 {
                return Err(SpatialError::ParseError.with_detail("index data too short"));
            }
            let mut out = Vec::with_capacity(count);
            for i in 0..count {
                let base = i * 4;
                out.push(u32::from_le_bytes([
                    raw[base],
                    raw[base + 1],
                    raw[base + 2],
                    raw[base + 3],
                ]));
            }
            Ok(out)
        }
        COMPONENT_UNSIGNED_SHORT => {
            if raw.len() < count * 2 {
                return Err(SpatialError::ParseError.with_detail("index data too short"));
            }
            let mut out = Vec::with_capacity(count);
            for i in 0..count {
                let base = i * 2;
                out.push(u16::from_le_bytes([raw[base], raw[base + 1]]) as u32);
            }
            Ok(out)
        }
        other => Err(SpatialError::ParseError
            .with_detail(format!("unsupported index component type: {other}"))),
    }
}

// ===========================================================================
// WASM API
// ===========================================================================

/// Static single-primitive appearance shared by successive WASM edits.
/// Keep only embedded image bytes, never the original vertex/index buffers.
pub(crate) struct Appearance {
    metadata: serde_json::Value,
    material: usize,
    images: Vec<Vec<u8>>,
}

fn read_appearance(bytes: &[u8]) -> Result<Option<Appearance>, SpatialErrorDetail> {
    let chunks = split_glb(bytes)?;
    let root: serde_json::Value = serde_json::from_slice(chunks.json)
        .map_err(|e| SpatialError::ParseError.with_detail(e.to_string()))?;
    let Some(materials) = root["materials"].as_array() else {
        return Ok(None);
    };
    let invalid = |msg: &str| SpatialError::InvalidInput.with_detail(msg);
    let meshes = root["meshes"]
        .as_array()
        .filter(|v| !v.is_empty())
        .ok_or_else(|| invalid("missing mesh"))?;
    let prim = &meshes[0]["primitives"][0];
    if meshes.len() != 1
        || meshes[0]["primitives"]
            .as_array()
            .is_none_or(|p| p.len() != 1)
        || !root["skins"].is_null()
        || !root["animations"].is_null()
        || !prim["targets"].is_null()
    {
        return Err(invalid(
            "material preservation requires a static, single-primitive GLB",
        ));
    }
    let Some(index) = prim["material"].as_u64() else {
        return Ok(None);
    };
    if index >= materials.len() as u64 {
        return Err(invalid("invalid material index"));
    }
    if prim["attributes"].as_object().is_some_and(|a| {
        a.keys()
            .any(|k| k.starts_with("TEXCOORD_") && k != "TEXCOORD_0")
    }) {
        return Err(invalid("only TEXCOORD_0 is supported for material export"));
    }
    let mut metadata = serde_json::json!({});
    for key in [
        "materials",
        "textures",
        "samplers",
        "images",
        "nodes",
        "scenes",
        "scene",
    ] {
        if !root[key].is_null() {
            metadata[key] = root[key].clone();
        }
    }
    let mut images = vec![];
    let mut remaining = chunks.bin.len();
    if let Some(list) = metadata["images"].as_array() {
        for image in list {
            let Some(view) = image["bufferView"].as_u64() else {
                if image["uri"]
                    .as_str()
                    .is_some_and(|u| u.starts_with("data:"))
                {
                    continue;
                }
                return Err(invalid("GLB requires embedded textures"));
            };
            let entry = &root["bufferViews"]
                [usize::try_from(view).map_err(|_| invalid("image view overflow"))?];
            let start = usize::try_from(entry["byteOffset"].as_u64().unwrap_or(0))
                .map_err(|_| invalid("image offset overflow"))?;
            let len = usize::try_from(
                entry["byteLength"]
                    .as_u64()
                    .ok_or_else(|| invalid("missing image length"))?,
            )
            .map_err(|_| invalid("image length overflow"))?;
            remaining = remaining
                .checked_sub(len)
                .ok_or_else(|| invalid("image budget exceeded"))?;
            let data = chunks
                .bin
                .get(start..)
                .and_then(|v| v.get(..len))
                .ok_or_else(|| invalid("image outside BIN"))?;
            images.push(data.to_vec());
        }
    }
    Ok(Some(Appearance {
        metadata,
        material: index as usize,
        images,
    }))
}

pub(crate) fn export_mesh(mesh: &MeshChunk, appearance: Option<&Appearance>) -> Vec<u8> {
    use serde_json::json;
    let base = mesh.to_glb_bytes();
    if mesh.texcoords.is_none() && appearance.is_none() {
        return base;
    }
    let chunks = split_glb(&base).expect("internal GLB");
    let mut doc: serde_json::Value = serde_json::from_slice(chunks.json).expect("internal JSON");
    let mut bin = chunks.bin.to_vec();
    drop(base);
    if let Some(uv) = &mesh.texcoords {
        let views = doc["bufferViews"].as_array_mut().unwrap();
        let view = views.len();
        views.push(
            json!({"buffer":0,"byteOffset":bin.len(),"byteLength":uv.len()*4,"target":34962}),
        );
        bin.extend(uv.iter().flat_map(|x| x.to_le_bytes()));
        let accessors = doc["accessors"].as_array_mut().unwrap();
        let index = accessors.len();
        accessors
            .push(json!({"bufferView":view,"componentType":5126,"count":uv.len()/2,"type":"VEC2"}));
        doc["meshes"][0]["primitives"][0]["attributes"]["TEXCOORD_0"] = json!(index);
    }
    if let Some(a) = appearance {
        let mut meta = a.metadata.clone();
        doc["meshes"][0]["primitives"][0]["material"] = json!(a.material);
        if let Some(images) = meta["images"].as_array_mut() {
            let views = doc["bufferViews"].as_array_mut().unwrap();
            for (image, data) in images
                .iter_mut()
                .filter(|im| im.get("bufferView").is_some())
                .zip(&a.images)
            {
                image["bufferView"] = json!(views.len());
                views.push(json!({"buffer":0,"byteOffset":bin.len(),"byteLength":data.len()}));
                bin.extend(data);
                bin.resize(bin.len().next_multiple_of(4), 0);
            }
        }
        doc.as_object_mut()
            .unwrap()
            .append(meta.as_object_mut().unwrap());
    }
    doc["buffers"][0]["byteLength"] = json!(bin.len());
    let mut json = serde_json::to_vec(&doc).unwrap();
    json.resize(json.len().next_multiple_of(4), b' ');
    crate::gltf_writer::pack_glb(json, bin)
}

/// Parse a GLB file into a [`WasmMeshChunk`].
#[wasm_bindgen(js_name = "parseGlb")]
pub fn parse_glb(bytes: &[u8]) -> Result<WasmMeshChunk, JsValue> {
    validate_input_size(bytes.len(), "GLB")?;
    let mut result = WasmMeshChunk::from_chunk(parse_glb_core(bytes)?);
    result.appearance = read_appearance(bytes)?.map(std::rc::Rc::new);
    Ok(result)
}

/// Whether mesh ingest (Spatial IR + GLB read) is available.
#[wasm_bindgen(js_name = "supportsMeshIngest")]
pub fn supports_mesh_ingest() -> bool {
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gltf_writer::{build_glb, MeshData};

    fn triangle_mesh() -> MeshData {
        MeshData {
            positions: vec![0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.5, 1.0, 0.0],
            indices: vec![0, 1, 2],
            normals: Some(vec![0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0]),
            colors: None,
            material_index: None,
            mode: 4,
        }
    }

    #[cfg(feature = "mesh-edit")]
    #[test]
    fn textured_qem_roundtrip() {
        use serde_json::json;
        let mut mesh = crate::mesh_qem::grid_mesh(5);
        mesh.texcoords = Some(
            mesh.positions
                .chunks_exact(3)
                .flat_map(|p| [p[0] / 4., p[1] / 4.])
                .collect(),
        );
        mesh.normals = Some([0., 0., 1.].repeat(25));
        let sample = Appearance {
            material: 0,
            metadata: json!({
                "materials":[{"pbrMetallicRoughness":{"baseColorTexture":{"index":0}}}],
                "textures":[{"source":0}],"images":[{"bufferView":0,"mimeType":"image/png"}]
            }),
            images: vec![vec![137, 80, 78, 71, 13, 10, 26, 10]],
        };
        let input = export_mesh(&mesh, Some(&sample));
        let source = parse_glb_core(&input).unwrap();
        let appearance = read_appearance(&input).unwrap().unwrap();
        let result = crate::mesh_qem::simplify_mesh_qem(&source, 16).unwrap();
        assert!(result.triangles_after < result.triangles_before);
        let output = export_mesh(&result.mesh, Some(&appearance));
        let parsed = parse_glb_core(&output).unwrap();
        let material = read_appearance(&output).unwrap().unwrap();
        assert_eq!(material.images, sample.images);
        assert_eq!(material.metadata["materials"], sample.metadata["materials"]);
        assert_eq!(parsed.texcoords, result.mesh.texcoords);
        assert_eq!(
            parsed.texcoords.unwrap().len(),
            parsed.positions.len() / 3 * 2
        );
        assert_eq!(parsed.normals.unwrap().len(), parsed.positions.len());
    }

    #[test]
    fn test_roundtrip_mesh_to_glb_parse_glb() {
        let glb = build_glb(&[triangle_mesh()], &[]);
        let chunk = parse_glb_core(&glb).unwrap();
        assert_eq!(chunk.vertex_count(), 3);
        assert_eq!(chunk.indices.len(), 3);
        assert!(chunk.normals.is_some());
        assert_eq!(chunk.metadata.source_format, Some("glb".to_string()));
    }

    #[test]
    fn test_roundtrip_preserves_positions() {
        let source = triangle_mesh();
        let glb = build_glb(&[source], &[]);
        let chunk = parse_glb_core(&glb).unwrap();
        assert_eq!(
            chunk.positions,
            vec![0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.5, 1.0, 0.0]
        );
        assert_eq!(chunk.indices, vec![0, 1, 2]);
    }

    #[test]
    fn test_invalid_magic() {
        let err = parse_glb_core(b"not-a-glb").unwrap_err();
        assert_eq!(err.code(), SpatialError::InvalidInput.code());
    }

    #[test]
    fn test_point_cloud_mode_no_indices() {
        let mesh = MeshData {
            positions: vec![0.0, 1.0, 2.0, 3.0, 4.0, 5.0],
            indices: Vec::new(),
            normals: None,
            colors: None,
            material_index: None,
            mode: 0,
        };
        let glb = build_glb(&[mesh], &[]);
        let chunk = parse_glb_core(&glb).unwrap();
        assert_eq!(chunk.vertex_count(), 2);
        assert!(chunk.indices.is_empty());
        assert_eq!(chunk.mode, 0);
    }

    #[test]
    fn test_select_after_parse() {
        let glb = build_glb(&[triangle_mesh()], &[]);
        let chunk = parse_glb_core(&glb).unwrap();
        let region = Aabb {
            min: [-0.1, -0.1, -0.1],
            max: [0.6, 1.1, 0.1],
        };
        let selected = chunk.select_by_aabb(&region).unwrap();
        assert_eq!(selected.vertex_count(), 3);
    }
}
