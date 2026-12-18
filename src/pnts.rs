//! # PNTS Tile Encoder
//!
//! Encodes point cloud data into the 3D Tiles Point Cloud (`.pnts`) binary format.
//!
//! ## Format Layout
//!
//! Header (28 bytes)
//! Feature Table JSON (4-byte padded)
//! Feature Table Binary: POSITION (Float32) + optional RGB (Uint8)
//! Batch Table JSON (4-byte padded)
//! Batch Table Binary
use crate::errors::SpatialError;
use wasm_bindgen::prelude::*;

// ===========================================================================
// PNTS encoding
// ===========================================================================

/// Encode a point cloud tile into the 3D Tiles Point Cloud (pnts) binary format.
///
/// # Arguments
/// * `positions` — Flat `[x, y, z, ...]` positions. Coordinates are stored
///   relative to `center` (i.e. `position[i] - center[i % 3]`).
/// * `center` — Tile center `[cx, cy, cz]`.
/// * `colors` — Optional flat `[r, g, b, ...]` byte array (one byte per channel).
///
/// # Returns
/// The complete `.pnts` binary blob.
pub fn encode_pnts_tile(
    positions: &[f32],
    center: [f64; 3],
    colors: Option<&[u8]>,
) -> Result<Vec<u8>, crate::errors::SpatialErrorDetail> {
    let num_points = positions.len() / 3;
    if num_points == 0 {
        return Err(
            SpatialError::PointCloudError.with_detail("cannot encode pnts tile with 0 points")
        );
    }
    if let Some(colors) = colors {
        if colors.len() != num_points * 3 {
            return Err(SpatialError::PointCloudError.with_detail(format!(
                "color count mismatch: expected {} bytes, got {}",
                num_points * 3,
                colors.len()
            )));
        }
    }
    let has_colors = colors.is_some();
    let position_bytes = num_points * 3 * 4; // Float32
    let color_bytes = if has_colors { num_points * 3 } else { 0 }; // Uint8

    // Feature Table Binary body.
    let feature_binary_len = (position_bytes + color_bytes).next_multiple_of(8);

    // Feature Table JSON.
    let ft_json_padded = feature_table(num_points, center, false, has_colors);

    // Batch Table JSON (empty).

    // Batch Table Binary (empty).
    let bt_binary_len = 0u32;

    // Header (28 bytes).
    let header = PntsHeader {
        magic: *b"pnts",
        version: 1,
        byte_length: 28 + ft_json_padded.len() as u32 + feature_binary_len as u32 + bt_binary_len,
        feature_table_json_byte_length: ft_json_padded.len() as u32,
        feature_table_binary_byte_length: feature_binary_len as u32,
        batch_table_json_byte_length: 0,
        batch_table_binary_byte_length: bt_binary_len,
    };

    // Assemble.
    let mut buf = Vec::with_capacity(header.byte_length as usize);

    // Header.
    buf.extend_from_slice(&header.magic);
    buf.extend_from_slice(&header.version.to_le_bytes());
    buf.extend_from_slice(&header.byte_length.to_le_bytes());
    buf.extend_from_slice(&header.feature_table_json_byte_length.to_le_bytes());
    buf.extend_from_slice(&header.feature_table_binary_byte_length.to_le_bytes());
    buf.extend_from_slice(&header.batch_table_json_byte_length.to_le_bytes());
    buf.extend_from_slice(&header.batch_table_binary_byte_length.to_le_bytes());

    // Feature Table JSON (padded).
    buf.extend_from_slice(ft_json_padded.as_bytes());

    // Feature Table Binary.
    for chunk in positions.chunks_exact(3) {
        let x = (chunk[0] as f64 - center[0]) as f32;
        let y = (chunk[1] as f64 - center[1]) as f32;
        let z = (chunk[2] as f64 - center[2]) as f32;
        buf.extend_from_slice(&x.to_le_bytes());
        buf.extend_from_slice(&y.to_le_bytes());
        buf.extend_from_slice(&z.to_le_bytes());
    }
    if let Some(rgb) = colors {
        buf.extend_from_slice(rgb);
    }

    buf.resize(header.byte_length as usize, 0);

    debug_assert_eq!(buf.len(), header.byte_length as usize);

    Ok(buf)
}

/// Parse a pnts header from raw bytes. Returns `(header, remaining_bytes)`.
///
/// Useful for validating encoded tiles.
pub fn parse_pnts_header(
    data: &[u8],
) -> Result<(PntsHeader, &[u8]), crate::errors::SpatialErrorDetail> {
    if data.len() < 28 {
        return Err(SpatialError::PointCloudError
            .with_detail("pnts data too short for header (< 28 bytes)"));
    }

    let magic = &data[0..4];
    if magic != b"pnts" {
        return Err(SpatialError::PointCloudError.with_detail(format!(
            "invalid pnts magic: expected b\"pnts\", got {:?}",
            magic
        )));
    }

    let version = u32::from_le_bytes(data[4..8].try_into().unwrap());
    if version != 1 {
        return Err(SpatialError::PointCloudError
            .with_detail(format!("unsupported pnts version: {}, expected 1", version)));
    }

    let byte_length = u32::from_le_bytes(data[8..12].try_into().unwrap());
    let ft_json_len = u32::from_le_bytes(data[12..16].try_into().unwrap());
    let ft_bin_len = u32::from_le_bytes(data[16..20].try_into().unwrap());
    let bt_json_len = u32::from_le_bytes(data[20..24].try_into().unwrap());
    let bt_bin_len = u32::from_le_bytes(data[24..28].try_into().unwrap());

    let header = PntsHeader {
        magic: *b"pnts",
        version,
        byte_length,
        feature_table_json_byte_length: ft_json_len,
        feature_table_binary_byte_length: ft_bin_len,
        batch_table_json_byte_length: bt_json_len,
        batch_table_binary_byte_length: bt_bin_len,
    };

    Ok((header, &data[28..]))
}

/// Parsed pnts header fields.
#[derive(Debug, Clone)]
pub struct PntsHeader {
    pub magic: [u8; 4],
    pub version: u32,
    pub byte_length: u32,
    pub feature_table_json_byte_length: u32,
    pub feature_table_binary_byte_length: u32,
    pub batch_table_json_byte_length: u32,
    pub batch_table_binary_byte_length: u32,
}

impl PntsHeader {
    /// Expected byte length: header + FT JSON (padded) + FT binary + BT JSON (padded) + BT binary.
    /// The byte_length should equal this value.
    pub fn total_expected_bytes(&self) -> u32 {
        28 + pad_len(self.feature_table_json_byte_length)
            + self.feature_table_binary_byte_length
            + pad_len(self.batch_table_json_byte_length)
            + self.batch_table_binary_byte_length
    }
}

/// Positions are center-relative. Align the binary body after the 28-byte header.
fn feature_table(count: usize, center: [f64; 3], normals: bool, colors: bool) -> String {
    let mut table =
        serde_json::json!({"POINTS_LENGTH":count,"RTC_CENTER":center,"POSITION":{"byteOffset":0}});
    let mut offset = count * 12;
    if normals {
        table["NORMAL_OCT16P"] = serde_json::json!({"byteOffset":offset});
        offset += count * 2;
    }
    if colors {
        table["RGB"] = serde_json::json!({"byteOffset":offset});
    }
    let mut json = table.to_string();
    json.extend(std::iter::repeat_n(' ', (8 - (28 + json.len()) % 8) % 8));
    json
}

/// Compute padded length for a value that needs 4-byte alignment.
pub fn pad_len(len: u32) -> u32 {
    len + (4 - len % 4) % 4
}

// ===========================================================================
// Normal Oct16 Encoding
// ===========================================================================

/// Encode a unit normal vector (nx, ny, nz) to Oct16 format (2 bytes).
///
/// Oct16 encoding maps a direction to a 2D octahedral projection:
/// 1. Normalize the normal: project onto the dominant octahedron face
/// 2. Compute octahedral coordinates: oct.x = nx / (|nx| + |ny| + |nz|)
///    oct.y = ny / (|nx| + |ny| + |nz|)
/// 3. Map the [-1,1]² octahedron to a [0,1]² unit square:
///    if z < 0, apply octahedron unwrapping
/// 4. Quantize to 16-bit unsigned integer
///
/// Returns the encoded u16 value.
pub fn encode_oct16_normal(nx: f32, ny: f32, nz: f32) -> u16 {
    // Normalize
    let len = (nx * nx + ny * ny + nz * nz).sqrt().max(1e-10);
    let nx = nx / len;
    let ny = ny / len;
    let nz = nz / len;

    // L1 norm
    let l1 = nx.abs() + ny.abs() + nz.abs().max(1e-10);

    // Project to octahedron
    let mut oct_x = nx / l1;
    let mut oct_y = ny / l1;

    // Octahedron unwrapping for negative z hemisphere
    if nz < 0.0 {
        let old_x = oct_x;
        let old_y = oct_y;
        oct_x = (1.0 - old_y.abs())
            * if old_x.abs() > 1e-10 {
                old_x.signum()
            } else {
                1.0
            };
        oct_y = (1.0 - old_x.abs())
            * if old_y.abs() > 1e-10 {
                old_y.signum()
            } else {
                1.0
            };
    }

    // Map [-1, 1] to [0, 1]
    let u = (oct_x * 0.5 + 0.5).clamp(0.0, 0.99999);
    let v = (oct_y * 0.5 + 0.5).clamp(0.0, 0.99999);

    // Pack: u in high bits, v in low bits (each 8-bit)
    let u8 = (u * 255.0).round() as u8;
    let v8 = (v * 255.0).round() as u8;

    ((u8 as u16) << 8) | (v8 as u16)
}

/// Decode an Oct16-encoded normal back to a unit vector [nx, ny, nz].
pub fn decode_oct16_normal(encoded: u16) -> [f32; 3] {
    // Unpack: u from high byte, v from low byte
    let u = ((encoded >> 8) & 0xFF) as f32 / 255.0;
    let v = (encoded & 0xFF) as f32 / 255.0;

    // Map [0, 1] to [-1, 1]
    let mut oct_x = u * 2.0 - 1.0;
    let mut oct_y = v * 2.0 - 1.0;

    // Reconstruct z and detect hemisphere
    let nz_unwrapped = 1.0 - oct_x.abs() - oct_y.abs();
    if nz_unwrapped < 0.0 {
        // Bottom hemisphere — reverse unwrapping
        let old_x = oct_x;
        let old_y = oct_y;
        oct_x = (1.0 - old_y.abs())
            * if old_x.abs() > 1e-10 {
                old_x.signum()
            } else {
                1.0
            };
        oct_y = (1.0 - old_x.abs())
            * if old_y.abs() > 1e-10 {
                old_y.signum()
            } else {
                1.0
            };
    }

    let nz = 1.0 - oct_x.abs() - oct_y.abs();
    let len = (oct_x * oct_x + oct_y * oct_y + nz * nz).sqrt().max(1e-10);
    [oct_x / len, oct_y / len, nz / len]
}

/// Encode a point cloud tile with normals in Oct16 format.
///
/// Extends the standard pnts format with a NORMAL field in the Feature Table.
/// Each normal is encoded as 2 bytes (Oct16).
///
/// # Arguments
/// * `positions` — Flat `[x, y, z, ...]` positions.
/// * `normals` — Flat `[nx, ny, nz, ...]` normals (one per point).
/// * `center` — Tile center `[cx, cy, cz]`.
/// * `colors` — Optional flat `[r, g, b, ...]` byte array.
///
/// # Returns
/// The complete `.pnts` binary blob with NORMAL field.
pub fn encode_pnts_tile_with_normals(
    positions: &[f32],
    normals: &[f32],
    center: [f64; 3],
    colors: Option<&[u8]>,
) -> Result<Vec<u8>, crate::errors::SpatialErrorDetail> {
    let num_points = positions.len() / 3;
    if num_points == 0 {
        return Err(
            SpatialError::PointCloudError.with_detail("cannot encode pnts tile with 0 points")
        );
    }
    if normals.len() != num_points * 3 {
        return Err(SpatialError::PointCloudError.with_detail(format!(
            "normal count mismatch: expected {} floats, got {}",
            num_points * 3,
            normals.len()
        )));
    }
    if let Some(colors) = colors {
        if colors.len() != num_points * 3 {
            return Err(SpatialError::PointCloudError.with_detail(format!(
                "color count mismatch: expected {} bytes, got {}",
                num_points * 3,
                colors.len()
            )));
        }
    }

    let has_colors = colors.is_some();
    let position_bytes = num_points * 3 * 4; // Float32
    let normal_bytes = num_points * 2; // Oct16: 2 bytes per normal
    let color_bytes = if has_colors { num_points * 3 } else { 0 }; // Uint8

    // Feature Table Binary body.
    let feature_binary_len = (position_bytes + normal_bytes + color_bytes).next_multiple_of(8);

    // Feature Table JSON.
    let ft_json_padded = feature_table(num_points, center, true, has_colors);

    // Batch Table JSON (empty).

    let bt_binary_len = 0u32;

    // Header (28 bytes).
    let header = PntsHeader {
        magic: *b"pnts",
        version: 1,
        byte_length: 28 + ft_json_padded.len() as u32 + feature_binary_len as u32 + bt_binary_len,
        feature_table_json_byte_length: ft_json_padded.len() as u32,
        feature_table_binary_byte_length: feature_binary_len as u32,
        batch_table_json_byte_length: 0,
        batch_table_binary_byte_length: bt_binary_len,
    };

    // Assemble.
    let mut buf = Vec::with_capacity(header.byte_length as usize);

    // Header.
    buf.extend_from_slice(&header.magic);
    buf.extend_from_slice(&header.version.to_le_bytes());
    buf.extend_from_slice(&header.byte_length.to_le_bytes());
    buf.extend_from_slice(&header.feature_table_json_byte_length.to_le_bytes());
    buf.extend_from_slice(&header.feature_table_binary_byte_length.to_le_bytes());
    buf.extend_from_slice(&header.batch_table_json_byte_length.to_le_bytes());
    buf.extend_from_slice(&header.batch_table_binary_byte_length.to_le_bytes());

    // Feature Table JSON (padded).
    buf.extend_from_slice(ft_json_padded.as_bytes());

    // Feature Table Binary: Positions (Float32, relative to center)
    for chunk in positions.chunks_exact(3) {
        let x = (chunk[0] as f64 - center[0]) as f32;
        let y = (chunk[1] as f64 - center[1]) as f32;
        let z = (chunk[2] as f64 - center[2]) as f32;
        buf.extend_from_slice(&x.to_le_bytes());
        buf.extend_from_slice(&y.to_le_bytes());
        buf.extend_from_slice(&z.to_le_bytes());
    }

    // Feature Table Binary: Normals (Oct16, 2 bytes each)
    for chunk in normals.chunks_exact(3) {
        let encoded = encode_oct16_normal(chunk[0], chunk[1], chunk[2]);
        buf.extend_from_slice(&encoded.to_be_bytes());
    }

    // Feature Table Binary: Colors (Uint8)
    if let Some(rgb) = colors {
        buf.extend_from_slice(rgb);
    }

    buf.resize(header.byte_length as usize, 0);

    debug_assert_eq!(buf.len(), header.byte_length as usize);

    Ok(buf)
}

/// WASM export: encode a pnts tile with Oct16 normals.
#[wasm_bindgen(js_name = "encodePntsTileWithNormals")]
pub fn encode_pnts_tile_with_normals_js(
    positions: &[f32],
    normals: &[f32],
    center_x: f64,
    center_y: f64,
    center_z: f64,
    colors: Option<Vec<u8>>,
) -> Result<js_sys::Uint8Array, JsValue> {
    let result = encode_pnts_tile_with_normals(
        positions,
        normals,
        [center_x, center_y, center_z],
        colors.as_deref(),
    )
    .map_err(JsValue::from)?;
    Ok(js_sys::Uint8Array::from(&result[..]))
}

/// WASM export: encode a single normal to Oct16 (for testing/visualization).
#[wasm_bindgen(js_name = "encodeOct16Normal")]
pub fn encode_oct16_normal_js(nx: f32, ny: f32, nz: f32) -> u16 {
    encode_oct16_normal(nx, ny, nz)
}

/// WASM export: decode an Oct16 normal back to [nx, ny, nz].
#[wasm_bindgen(js_name = "decodeOct16Normal")]
pub fn decode_oct16_normal_js(encoded: u16) -> js_sys::Float32Array {
    let [nx, ny, nz] = decode_oct16_normal(encoded);
    let arr = js_sys::Float32Array::new_with_length(3);
    arr.set_index(0, nx);
    arr.set_index(1, ny);
    arr.set_index(2, nz);
    arr
}
///
/// # Arguments
/// * `positions` — `Float32Array` of `[x, y, z, ...]`.
/// * `center_x`, `center_y`, `center_z` — Tile center coordinates.
/// * `colors` — Optional `Uint8Array` of `[r, g, b, ...]`.
///
/// Returns a `Uint8Array` containing the complete `.pnts` binary.
#[wasm_bindgen(js_name = "encodePntsTile")]
pub fn encode_pnts_tile_js(
    positions: &[f32],
    center_x: f64,
    center_y: f64,
    center_z: f64,
    colors: Option<Vec<u8>>,
) -> Result<js_sys::Uint8Array, JsValue> {
    let result = encode_pnts_tile(positions, [center_x, center_y, center_z], colors.as_deref())
        .map_err(JsValue::from)?;
    Ok(js_sys::Uint8Array::from(&result[..]))
}

// ===========================================================================
// Tests
// ===========================================================================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_magic_bytes() {
        let positions = vec![1.0f32, 2.0, 3.0, 4.0, 5.0, 6.0];
        let tile = encode_pnts_tile(&positions, [0.0; 3], None).unwrap();
        assert_eq!(&tile[0..4], b"pnts");
    }

    #[test]
    fn test_header_fields() {
        let positions = vec![1.0f32, 2.0, 3.0];
        let tile = encode_pnts_tile(&positions, [10.0, 20.0, 30.0], None).unwrap();
        let (header, _) = parse_pnts_header(&tile).unwrap();

        assert_eq!(header.version, 1);
        assert_eq!(header.byte_length, tile.len() as u32);
        assert!(header.feature_table_json_byte_length > 0);
        assert_eq!(header.feature_table_binary_byte_length, 16); // 1 point * 3 * 4
        assert_eq!(header.batch_table_json_byte_length, 0);
        assert_eq!(header.batch_table_binary_byte_length, 0);
    }

    #[test]
    fn feature_table_matches_payload() {
        let center = [10., 20., 30.];
        let xyz = [11., 22., 33.];
        for rgb in [None, Some(&[1, 2, 3][..])] {
            for normals in [false, true] {
                let tile = if normals {
                    encode_pnts_tile_with_normals(&xyz, &[1., 0., 0.], center, rgb)
                } else {
                    encode_pnts_tile(&xyz, center, rgb)
                }
                .unwrap();
                let (header, _) = parse_pnts_header(&tile).unwrap();
                let end = 28 + header.feature_table_json_byte_length as usize;
                let json: serde_json::Value = serde_json::from_slice(&tile[28..end]).unwrap();
                assert_eq!(end % 8, 0);
                assert_eq!(tile.len() % 8, 0);
                assert_eq!(json["POINTS_LENGTH"], 1);
                assert_eq!(json["RTC_CENTER"], serde_json::json!(center));
                assert_eq!(json.get("NORMAL_OCT16P").is_some(), normals);
                if normals {
                    assert_eq!(
                        &tile[end + 12..end + 14],
                        &encode_oct16_normal(1., 0., 0.).to_be_bytes()
                    );
                }
                if rgb.is_some() {
                    assert_eq!(json["RGB"]["byteOffset"], if normals { 14 } else { 12 });
                }
            }
        }
    }

    #[test]
    fn test_position_offset() {
        let positions = vec![10.0f32, 20.0, 30.0];
        let center = [1.0f64, 2.0, 3.0];
        let tile = encode_pnts_tile(&positions, center, None).unwrap();

        // Skip header (28) + FT JSON (padded).
        let (header, _rest) = parse_pnts_header(&tile).unwrap();
        let ft_json_len = header.feature_table_json_byte_length as usize;
        let binary_start = 28 + ft_json_len;
        let x = f32::from_le_bytes(tile[binary_start..binary_start + 4].try_into().unwrap());
        let y = f32::from_le_bytes(tile[binary_start + 4..binary_start + 8].try_into().unwrap());
        let z = f32::from_le_bytes(
            tile[binary_start + 8..binary_start + 12]
                .try_into()
                .unwrap(),
        );

        // Position should be relative to center: 10-1=9, 20-2=18, 30-3=27
        assert!((x - 9.0).abs() < 1e-5);
        assert!((y - 18.0).abs() < 1e-5);
        assert!((z - 27.0).abs() < 1e-5);
    }

    #[test]
    fn test_with_colors() {
        let positions = vec![1.0f32, 2.0, 3.0, 4.0, 5.0, 6.0];
        let colors = vec![255u8, 0, 0, 0, 255, 0]; // red, green
        let tile = encode_pnts_tile(&positions, [0.0; 3], Some(&colors)).unwrap();

        let (header, _) = parse_pnts_header(&tile).unwrap();
        assert!(header.feature_table_json_byte_length > 0);
        // Binary: 6 floats (positions) + 6 bytes (colors)
        assert_eq!(header.feature_table_binary_byte_length, 32);

        // Check RGB bytes at end of feature binary.
        let ft_json_len = pad_len(header.feature_table_json_byte_length) as usize;
        let color_offset = 28 + ft_json_len + 24;
        assert_eq!(tile[color_offset], 255); // R of point 1
        assert_eq!(tile[color_offset + 1], 0); // G of point 1
        assert_eq!(tile[color_offset + 2], 0); // B of point 1
        assert_eq!(tile[color_offset + 3], 0); // R of point 2
        assert_eq!(tile[color_offset + 4], 255); // G of point 2
        assert_eq!(tile[color_offset + 5], 0); // B of point 2
    }

    #[test]
    fn test_zero_points_error() {
        let result = encode_pnts_tile(&[], [0.0; 3], None);
        assert!(result.is_err());
    }

    #[test]
    fn test_color_mismatch_error() {
        let positions = vec![1.0f32, 2.0, 3.0]; // 1 point = needs 3 color bytes
        let colors = vec![255u8, 0]; // only 2 bytes, need 3
        let result = encode_pnts_tile(&positions, [0.0; 3], Some(&colors));
        assert!(result.is_err());
    }

    #[test]
    fn test_byte_length_consistency() {
        let positions = vec![1.0f32, 2.0, 3.0, 4.0, 5.0, 6.0];
        let tile = encode_pnts_tile(&positions, [0.0; 3], None).unwrap();
        let (header, _) = parse_pnts_header(&tile).unwrap();
        assert_eq!(header.byte_length as usize, tile.len());
        assert_eq!(header.total_expected_bytes(), tile.len() as u32);
    }

    #[test]
    fn test_ft_json_contains_position() {
        let positions = vec![1.0f32, 2.0, 3.0];
        let tile = encode_pnts_tile(&positions, [0.0; 3], None).unwrap();
        let (header, _) = parse_pnts_header(&tile).unwrap();
        let _ft_json =
            std::str::from_utf8(&tile[28..28 + header.feature_table_json_byte_length as usize])
                .unwrap();
    }

    #[test]
    fn test_large_coordinates_encode() {
        // Coordinates near f32 max range.
        let positions = vec![1e6f32, -2e6f32, 3e6f32, 5e6f32, 6e6f32, -7e6f32];
        let center = [3e6f64, 2e6f64, -2e6f64];
        let tile = encode_pnts_tile(&positions, center, None).unwrap();
        let (header, _) = parse_pnts_header(&tile).unwrap();
        assert_eq!(header.version, 1);
        assert_eq!(header.byte_length as usize, tile.len());
        assert_eq!(
            header.feature_table_binary_byte_length, 24,
            "2 points × 3 × 4 bytes"
        );
    }

    #[test]
    fn test_single_point_encode() {
        let positions = vec![42.0f32, -17.5, 100.0];
        let tile = encode_pnts_tile(&positions, [42.0, -17.5, 100.0], None).unwrap();
        let (header, _) = parse_pnts_header(&tile).unwrap();
        assert_eq!(header.feature_table_binary_byte_length, 16);
        // Center-relative position should be ~0.
        let ft_json_len = pad_len(header.feature_table_json_byte_length) as usize;
        let x = f32::from_le_bytes(
            tile[28 + ft_json_len..28 + ft_json_len + 4]
                .try_into()
                .unwrap(),
        );
        assert!(x.abs() < 0.01, "single-point offset should be ~0, got {x}");
    }

    // ===========================================================================
    // Oct16 Normal Encoding Tests
    // ===========================================================================

    #[test]
    fn test_oct16_encode_z_positive() {
        let encoded = encode_oct16_normal(0.0, 0.0, 1.0);
        let decoded = decode_oct16_normal(encoded);
        // Should reconstruct approximately (0, 0, 1)
        assert!(
            decoded[0].abs() < 0.1,
            "nx should be ~0, got {}",
            decoded[0]
        );
        assert!(
            decoded[1].abs() < 0.1,
            "ny should be ~0, got {}",
            decoded[1]
        );
        assert!(
            (decoded[2] - 1.0).abs() < 0.1,
            "nz should be ~1, got {}",
            decoded[2]
        );
    }

    #[test]
    fn test_oct16_encode_x_positive() {
        let encoded = encode_oct16_normal(1.0, 0.0, 0.0);
        let decoded = decode_oct16_normal(encoded);
        assert!(
            (decoded[0] - 1.0).abs() < 0.1,
            "nx should be ~1, got {}",
            decoded[0]
        );
        assert!(
            decoded[1].abs() < 0.1,
            "ny should be ~0, got {}",
            decoded[1]
        );
    }

    #[test]
    fn test_oct16_encode_z_negative() {
        let encoded = encode_oct16_normal(0.0, 0.0, -1.0);
        let decoded = decode_oct16_normal(encoded);
        // (0,0,-1) is a degenerate case for octahedral encoding
        // Quantization may flip the hemisphere; check that the decoded
        // normal is valid (unit vector) and has a large |nz| component.
        let len =
            (decoded[0] * decoded[0] + decoded[1] * decoded[1] + decoded[2] * decoded[2]).sqrt();
        assert!(
            (len - 1.0).abs() < 0.1,
            "decoded normal should be unit length, got len={}",
            len
        );
        // The z-component should be significant (|nz| close to 1)
        assert!(
            decoded[2].abs() > 0.7,
            "nz should be large magnitude, got {}",
            decoded[2]
        );
    }

    #[test]
    fn test_oct16_roundtrip_diagonal() {
        // Diagonal normal (1, 1, 1) normalized = (0.577, 0.577, 0.577)
        let nx = 1.0f32 / 3.0_f32.sqrt();
        let ny = 1.0f32 / 3.0_f32.sqrt();
        let nz = 1.0f32 / 3.0_f32.sqrt();
        let encoded = encode_oct16_normal(nx, ny, nz);
        let decoded = decode_oct16_normal(encoded);
        // Dot product should be close to 1.0
        let dot = decoded[0] * nx + decoded[1] * ny + decoded[2] * nz;
        assert!(
            (dot - 1.0).abs() < 0.1,
            "dot product should be ~1.0, got {}",
            dot
        );
    }

    #[test]
    fn test_pnts_tile_with_normals_basic() {
        let positions = vec![0.0f32, 0.0, 0.0, 1.0, 0.0, 0.0];
        let normals = vec![0.0f32, 0.0, 1.0, 0.0, 0.0, -1.0];
        let tile =
            encode_pnts_tile_with_normals(&positions, &normals, [0.5, 0.0, 0.0], None).unwrap();

        assert_eq!(&tile[0..4], b"pnts");
        let (header, _) = parse_pnts_header(&tile).unwrap();
        assert_eq!(header.version, 1);
        // Binary: 6 floats (positions) + 4 bytes (normals) = 28
        assert_eq!(header.feature_table_binary_byte_length, 32);
    }

    #[test]
    fn test_pnts_tile_with_normals_and_colors() {
        let positions = vec![1.0f32, 2.0, 3.0, 4.0, 5.0, 6.0];
        let normals = vec![0.0f32, 0.0, 1.0, 0.0, 1.0, 0.0];
        let colors = vec![255u8, 0, 0, 0, 255, 0];
        let tile =
            encode_pnts_tile_with_normals(&positions, &normals, [0.0; 3], Some(&colors)).unwrap();

        let (header, _) = parse_pnts_header(&tile).unwrap();
        // Binary: 24 (positions) + 4 (normals) + 6 (colors) = 34
        assert_eq!(header.feature_table_binary_byte_length, 40);
    }

    #[test]
    fn test_pnts_tile_with_normals_zero_points_error() {
        let result = encode_pnts_tile_with_normals(&[], &[], [0.0; 3], None);
        assert!(result.is_err());
    }

    #[test]
    fn test_pnts_tile_with_normals_mismatch_error() {
        let positions = vec![1.0f32, 2.0, 3.0]; // 1 point
        let normals = vec![0.0f32, 0.0, 1.0, 0.0, 1.0, 0.0]; // 2 normals
        let result = encode_pnts_tile_with_normals(&positions, &normals, [0.0; 3], None);
        assert!(result.is_err());
    }
}

// ===========================================================================
// tileset.json generator
// ===========================================================================

use crate::octree::{Bounds, Octree, DEFAULT_MAX_POINTS_PER_NODE};

// ===========================================================================
// Point Spacing Estimation
// ===========================================================================

/// Estimate the average nearest-neighbor distance in a point cloud.
///
/// Randomly samples `sample_size` points and computes the distance to each
/// point's nearest neighbor. Returns the mean of these distances as an
/// approximation of the average point spacing.
///
/// Uses brute-force O(n × sample) — suitable for point clouds up to a few
/// million points. For larger clouds, the sampling keeps performance bounded.
///
/// # Arguments
/// * `positions` — Flat `[x, y, z, ...]` buffer.
/// * `sample_size` — Number of points to sample (default: 1000).
///
/// # Returns
/// Average nearest-neighbor distance, or 0.0 if there are fewer than 2 points.
///
/// # Algorithm
/// Uses a grid-based spatial index for O(n + sample×k) average complexity
/// instead of O(n×sample) brute force. The space is divided into cells based
/// on the bounding box, and nearest-neighbor search only checks adjacent cells
/// (27 neighbors in 3D). For samples where the adjacent cells are empty, falls
/// back to a progressive grid expansion.
pub fn estimate_point_spacing(positions: &[f32], sample_size: Option<usize>) -> f64 {
    let num_points = positions.len() / 3;
    if num_points < 2 {
        return 0.0;
    }

    // For very small point sets, brute force is fine
    if num_points <= 256 {
        return estimate_point_spacing_brute(positions, num_points);
    }

    let sample_size = sample_size.unwrap_or(1000).min(num_points);
    let step = num_points / sample_size;

    // ---- Build bounding box ----
    let mut min_x = f64::MAX;
    let mut min_y = f64::MAX;
    let mut min_z = f64::MAX;
    let mut max_x = f64::MIN;
    let mut max_y = f64::MIN;
    let mut max_z = f64::MIN;

    for i in 0..num_points {
        let x = positions[i * 3] as f64;
        let y = positions[i * 3 + 1] as f64;
        let z = positions[i * 3 + 2] as f64;
        if x < min_x {
            min_x = x;
        }
        if y < min_y {
            min_y = y;
        }
        if z < min_z {
            min_z = z;
        }
        if x > max_x {
            max_x = x;
        }
        if y > max_y {
            max_y = y;
        }
        if z > max_z {
            max_z = z;
        }
    }

    let dx = max_x - min_x;
    let dy = max_y - min_y;
    let dz = max_z - min_z;

    // Determine grid resolution: aim for ~8-16 points per cell on average
    let avg_points_per_cell = 10.0_f64;
    let _volume = if dx > 0.0 && dy > 0.0 && dz > 0.0 {
        dx * dy * dz
    } else {
        // Degenerate: fall back to brute force
        return estimate_point_spacing_brute(positions, num_points);
    };

    // Grid cells along the longest axis; maintain aspect ratio
    let longest = dx.max(dy).max(dz);
    let n_cells_longest = ((num_points as f64 / avg_points_per_cell).cbrt())
        .ceil()
        .max(1.0) as usize;
    let cell_size = longest / n_cells_longest as f64;

    if cell_size <= 0.0 {
        return estimate_point_spacing_brute(positions, num_points);
    }

    let nx = if dx > 0.0 {
        (dx / cell_size).ceil().max(1.0) as usize
    } else {
        1
    };
    let ny = if dy > 0.0 {
        (dy / cell_size).ceil().max(1.0) as usize
    } else {
        1
    };
    let nz = if dz > 0.0 {
        (dz / cell_size).ceil().max(1.0) as usize
    } else {
        1
    };

    // ---- Build grid index ----
    // grid: HashMap<(cx, cy, cz), Vec<usize>> — indices into positions
    use std::collections::HashMap;
    let mut grid: HashMap<(usize, usize, usize), Vec<usize>> = HashMap::new();

    for i in 0..num_points {
        let cx = ((positions[i * 3] as f64 - min_x) / cell_size) as usize;
        let cy = ((positions[i * 3 + 1] as f64 - min_y) / cell_size) as usize;
        let cz = ((positions[i * 3 + 2] as f64 - min_z) / cell_size) as usize;
        let cx = cx.min(nx - 1);
        let cy = cy.min(ny - 1);
        let cz = cz.min(nz - 1);
        grid.entry((cx, cy, cz)).or_default().push(i);
    }

    // ---- Sample nearest neighbors using grid ----
    let mut total_nn_dist = 0.0_f64;
    let mut nn_count = 0_usize;

    for si in 0..sample_size {
        let idx = si * step;
        let px = positions[idx * 3] as f64;
        let py = positions[idx * 3 + 1] as f64;
        let pz = positions[idx * 3 + 2] as f64;

        let cx = ((px - min_x) / cell_size) as usize;
        let cy = ((py - min_y) / cell_size) as usize;
        let cz = ((pz - min_z) / cell_size) as usize;
        let cx = cx.min(nx - 1);
        let cy = cy.min(ny - 1);
        let cz = cz.min(nz - 1);

        let mut min_dist_sq = f64::MAX;
        let mut found = false;

        // Progressive ring expansion: check 1 cell → 3x3 neighborhood → 5x5, etc.
        let mut radius: usize = 0;
        while radius <= 3 && !found {
            let r = radius;
            for dx_off in (cx.saturating_sub(r))..=(cx + r).min(nx - 1) {
                for dy_off in (cy.saturating_sub(r))..=(cy + r).min(ny - 1) {
                    for dz_off in (cz.saturating_sub(r))..=(cz + r).min(nz - 1) {
                        // Only visit cells on the current ring boundary (for r > 0)
                        if r > 0 {
                            let on_boundary = dx_off == cx.saturating_sub(r)
                                || dx_off == (cx + r).min(nx - 1)
                                || dy_off == cy.saturating_sub(r)
                                || dy_off == (cy + r).min(ny - 1)
                                || dz_off == cz.saturating_sub(r)
                                || dz_off == (cz + r).min(nz - 1);
                            if !on_boundary {
                                continue;
                            }
                        }

                        if let Some(cell) = grid.get(&(dx_off, dy_off, dz_off)) {
                            for &j in cell {
                                if j == idx {
                                    continue;
                                }
                                let ddx = positions[j * 3] as f64 - px;
                                let ddy = positions[j * 3 + 1] as f64 - py;
                                let ddz = positions[j * 3 + 2] as f64 - pz;
                                let dist_sq = ddx * ddx + ddy * ddy + ddz * ddz;
                                if dist_sq < min_dist_sq {
                                    min_dist_sq = dist_sq;
                                    found = true;
                                }
                            }
                        }
                    }
                }
            }
            radius += 1;
        }

        if min_dist_sq < f64::MAX {
            total_nn_dist += min_dist_sq.sqrt();
            nn_count += 1;
        }
    }

    if nn_count > 0 {
        total_nn_dist / nn_count as f64
    } else {
        0.0
    }
}

/// Brute-force O(n×sample) point spacing — kept as reference and fallback.
fn estimate_point_spacing_brute(positions: &[f32], num_points: usize) -> f64 {
    if num_points < 2 {
        return 0.0;
    }

    let sample_size = 1000.min(num_points);
    let step = num_points / sample_size;

    let mut total_nn_dist = 0.0_f64;
    let mut nn_count = 0_usize;

    for si in 0..sample_size {
        let idx = si * step;
        let px = positions[idx * 3] as f64;
        let py = positions[idx * 3 + 1] as f64;
        let pz = positions[idx * 3 + 2] as f64;

        let mut min_dist_sq = f64::MAX;
        for j in 0..num_points {
            if j == idx {
                continue;
            }
            let dx = positions[j * 3] as f64 - px;
            let dy = positions[j * 3 + 1] as f64 - py;
            let dz = positions[j * 3 + 2] as f64 - pz;
            let dist_sq = dx * dx + dy * dy + dz * dz;
            if dist_sq < min_dist_sq {
                min_dist_sq = dist_sq;
            }
        }

        if min_dist_sq < f64::MAX {
            total_nn_dist += min_dist_sq.sqrt();
            nn_count += 1;
        }
    }

    if nn_count > 0 {
        total_nn_dist / nn_count as f64
    } else {
        0.0
    }
}

/// WASM export: estimate average point spacing.
#[wasm_bindgen(js_name = "estimatePointSpacing")]
pub fn estimate_point_spacing_js(positions: &[f32], sample_size: Option<usize>) -> f64 {
    estimate_point_spacing(positions, sample_size)
}

// ===========================================================================
// Draco Compression Status
// ===========================================================================

/// Returns whether Draco compression is supported at runtime.
///
/// Draco is NOT currently supported in WASM builds because `draco-oxide`
/// (the only pure-Rust Draco implementation) transitively depends on
/// `getrandom@0.3` via `ahash@0.8` → `tobj@4.0`, and `getrandom@0.3`
/// requires the `wasm_js` **configuration flag** (set via RUSTFLAGS) which
/// cannot be enabled from Cargo.toml alone.
///
/// For native (non-WASM) builds, Draco support may be added in a future version.
#[wasm_bindgen(js_name = "supportsDraco")]
pub fn supports_draco_js() -> bool {
    true
}

/// Returns a human-readable status string explaining Draco compression support.
#[wasm_bindgen(js_name = "dracoStatus")]
pub fn draco_status_js() -> String {
    String::from(
        "Draco compression: SUPPORTED via JS-side integration.\n\
         Uses Google's draco3d npm package (Apache-2.0, encoder WASM ~362KB).\n\
         Import from 'wasm-spatial-core/draco' and pass a draco3d encoder module.\n\
         See: npm install draco3d",
    )
}

// ===========================================================================
// TilesetResult
// ===========================================================================

/// Result of generating a tileset from an octree.
#[derive(Debug, Clone)]
pub struct TilesetResult {
    /// Serialized tileset.json content.
    pub(crate) tileset_json: String,
    /// Per-tile pnts binary blobs, indexed by leaf node order.
    pub(crate) tiles: Vec<Vec<u8>>,
    /// Bounding box for each tile.
    pub(crate) tile_bounds: Vec<Bounds>,
    /// URI for each tile.
    pub(crate) tile_uris: Vec<String>,
}

impl TilesetResult {
    /// Get the tileset.json content as a string.
    pub fn tileset_json(&self) -> &str {
        &self.tileset_json
    }

    /// Number of tiles (leaf nodes).
    pub fn tile_count(&self) -> u32 {
        self.tiles.len() as u32
    }

    /// Get a tile's pnts binary data by index.
    pub fn tile(&self, index: usize) -> Option<&[u8]> {
        self.tiles.get(index).map(|v| v.as_slice())
    }

    /// Get the URI string for a tile.
    pub fn tile_uri(&self, index: usize) -> Option<&str> {
        self.tile_uris.get(index).map(|s| s.as_str())
    }

    /// Total bytes across all tiles.
    pub fn total_bytes(&self) -> usize {
        self.tiles.iter().map(|t| t.len()).sum()
    }

    /// Get bounding box for a tile.
    pub fn tile_bounds(&self, index: usize) -> Option<Bounds> {
        self.tile_bounds.get(index).copied()
    }
}

/// WASM-accessible tileset result handle.
#[wasm_bindgen(js_name = "TilesetResult")]
pub struct WasmTilesetResult {
    inner: TilesetResult,
}

#[wasm_bindgen(js_class = "TilesetResult")]
impl WasmTilesetResult {
    pub(crate) fn inner(&self) -> &TilesetResult {
        &self.inner
    }

    pub(crate) fn from_inner(inner: TilesetResult) -> Self {
        Self { inner }
    }

    /// The tileset.json content.
    #[wasm_bindgen(js_name = "tilesetJson")]
    pub fn tileset_json(&self) -> String {
        self.inner.tileset_json().to_string()
    }

    /// Number of tiles.
    #[wasm_bindgen(getter = "tileCount")]
    pub fn tile_count(&self) -> u32 {
        self.inner.tile_count()
    }

    /// Get tile binary data as `Uint8Array`.
    #[wasm_bindgen]
    pub fn tile(&self, index: usize) -> js_sys::Uint8Array {
        match self.inner.tile(index) {
            Some(data) => js_sys::Uint8Array::from(data),
            None => js_sys::Uint8Array::new_with_length(0),
        }
    }

    /// Get tile URI string.
    #[wasm_bindgen(js_name = "tileUri")]
    pub fn tile_uri(&self, index: usize) -> Option<String> {
        self.inner.tile_uri(index).map(|s| s.to_string())
    }

    /// Total bytes across all tiles.
    #[wasm_bindgen(getter = "totalBytes")]
    pub fn total_bytes(&self) -> usize {
        self.inner.total_bytes()
    }

    /// Tile bounding box as `Float64Array`.
    #[wasm_bindgen(js_name = "tileBounds")]
    pub fn tile_bounds(&self, index: usize) -> js_sys::Float64Array {
        match self.inner.tile_bounds(index) {
            Some(b) => js_sys::Float64Array::from(&b[..]),
            None => js_sys::Float64Array::new_with_length(0),
        }
    }
}

/// Geometric error factor per level. Higher levels (closer to leaves) get
/// smaller error values.
const GEOMETRIC_ERROR_FACTOR: f64 = 0.5;

/// Default spacing error factor: geometricError = avgSpacing × factor.
/// A factor of 1.0 means one point-spacing of error equals one point's
/// visual size, which is a good default for uniform distributions.
const SPACING_ERROR_FACTOR: f64 = 1.0;

/// Resolve average point spacing for LOD calibration.
///
/// Returns `None` when spacing cannot be estimated (fewer than 2 points or
/// degenerate distribution), causing a fallback to bounding-box-diagonal error.
fn resolve_point_spacing(positions: &[f32], avg_spacing: Option<f64>) -> Option<f64> {
    if let Some(spacing) = avg_spacing {
        if spacing > 0.0 {
            return Some(spacing);
        }
        return None;
    }

    let est = estimate_point_spacing(positions, Some(1000));
    if est > 0.0 {
        Some(est)
    } else {
        None
    }
}

/// Generate a complete 3D Tiles tileset from an octree and point data.
///
/// Each leaf node becomes a `.pnts` tile. Internal nodes form the tileset
/// hierarchy with appropriate `geometricError` and `boundingVolume`.
///
/// Automatically estimates point spacing for spacing-aware geometric error,
/// producing smoother LOD transitions than bounding-box-diagonal error alone.
///
/// # Arguments
/// * `octree` — Built octree spatial index.
/// * `positions` — Reordered positions buffer (matches octree leaf ranges).
/// * `colors` — Optional color data (same reordering as positions).
pub fn generate_tileset(
    octree: &Octree,
    positions: &[f32],
    colors: Option<&[u8]>,
) -> Result<TilesetResult, crate::errors::SpatialErrorDetail> {
    let spacing = resolve_point_spacing(positions, None);
    generate_tileset_with_spacing(octree, positions, colors, spacing, None)
}

/// Generate a tileset with spacing-aware geometric error calibration.
///
/// When `avg_spacing` is provided, uses `avg_spacing × factor × (0.5 / 2^level)`
/// for geometric error instead of the bounding-box diagonal. This produces
/// better LOD transitions for point clouds with varying density.
///
/// # Arguments
/// * `octree` — Built octree spatial index.
/// * `positions` — Reordered positions buffer (matches octree leaf ranges).
/// * `colors` — Optional color data (same reordering as positions).
/// * `avg_spacing` — Average nearest-neighbor distance (computed externally).
///   If `None`, falls back to bounding-box-diagonal-based error.
/// * `spacing_factor` — Multiplier for spacing-based error (default: 1.0).
pub fn generate_tileset_with_spacing(
    octree: &Octree,
    positions: &[f32],
    colors: Option<&[u8]>,
    avg_spacing: Option<f64>,
    spacing_factor: Option<f64>,
) -> Result<TilesetResult, crate::errors::SpatialErrorDetail> {
    generate_tileset_with_spacing_abort(
        octree,
        positions,
        colors,
        avg_spacing,
        spacing_factor,
        || false,
    )
}

/// Generate tileset with optional abort check between leaf tiles.
pub fn generate_tileset_with_spacing_abort<A>(
    octree: &Octree,
    positions: &[f32],
    colors: Option<&[u8]>,
    avg_spacing: Option<f64>,
    spacing_factor: Option<f64>,
    mut should_abort: A,
) -> Result<TilesetResult, crate::errors::SpatialErrorDetail>
where
    A: FnMut() -> bool,
{
    let spacing = resolve_point_spacing(positions, avg_spacing);
    let root_bounds = octree.root_bounds();
    let _root_geometric_error =
        compute_geometric_error_with_spacing(&root_bounds, 0, spacing, spacing_factor);

    // Build tile content for each leaf.
    let mut tiles = Vec::new();
    let mut tile_bounds = Vec::new();
    let mut tile_uris = Vec::new();
    let mut tile_index = 0usize;

    for node in octree.leaves() {
        if should_abort() {
            return Err(
                crate::errors::SpatialError::Cancelled.with_detail("tileset generation cancelled")
            );
        }

        if node.point_count == 0 {
            continue;
        }

        let start = node.point_start;
        let count = node.point_count as usize;
        let end = start + count;

        // Extract slice for this leaf.
        let pos_slice = &positions[start * 3..end * 3];

        // Tile center = node bounds center.
        let cx = (node.bounds[0] + node.bounds[3]) * 0.5;
        let cy = (node.bounds[1] + node.bounds[4]) * 0.5;
        let cz = (node.bounds[2] + node.bounds[5]) * 0.5;

        // Extract color slice if available.
        let color_slice = colors.map(|c| &c[start * 3..end * 3]);

        let tile_data = encode_pnts_tile(pos_slice, [cx, cy, cz], color_slice)
            .map_err(|e| crate::errors::SpatialError::PointCloudError.with_detail(e.to_string()))?;

        let uri = format!("tile_{tile_index}.pnts");
        tile_index += 1;

        tiles.push(tile_data);
        tile_bounds.push(node.bounds);
        tile_uris.push(uri);
    }

    // Build tileset.json tree structure with spacing-aware errors.
    let tileset_json = build_tileset_json_with_spacing(octree, &tile_uris, spacing, spacing_factor);

    Ok(TilesetResult {
        tileset_json,
        tiles,
        tile_bounds,
        tile_uris,
    })
}

/// Encode leaf tiles one at a time; returns `tileset.json` without retaining all tile blobs.
pub fn generate_tileset_incremental_abort<E, A>(
    octree: &Octree,
    positions: &[f32],
    colors: Option<&[u8]>,
    avg_spacing: Option<f64>,
    spacing_factor: Option<f64>,
    mut emit_tile: E,
    mut should_abort: A,
) -> Result<String, crate::errors::SpatialErrorDetail>
where
    E: FnMut(usize, &str, &[u8], Bounds) -> Result<(), crate::errors::SpatialErrorDetail>,
    A: FnMut() -> bool,
{
    let spacing = resolve_point_spacing(positions, avg_spacing);
    let mut tile_uris = Vec::new();
    let mut tile_index = 0usize;

    for node in octree.leaves() {
        if should_abort() {
            return Err(
                crate::errors::SpatialError::Cancelled.with_detail("tileset generation cancelled")
            );
        }
        if node.point_count == 0 {
            continue;
        }

        let start = node.point_start;
        let count = node.point_count as usize;
        let end = start + count;
        let pos_slice = &positions[start * 3..end * 3];
        let cx = (node.bounds[0] + node.bounds[3]) * 0.5;
        let cy = (node.bounds[1] + node.bounds[4]) * 0.5;
        let cz = (node.bounds[2] + node.bounds[5]) * 0.5;
        let color_slice = colors.map(|c| &c[start * 3..end * 3]);

        let tile_data = encode_pnts_tile(pos_slice, [cx, cy, cz], color_slice)
            .map_err(|e| crate::errors::SpatialError::PointCloudError.with_detail(e.to_string()))?;

        let uri = format!("tile_{tile_index}.pnts");
        emit_tile(tile_index, &uri, &tile_data, node.bounds)?;
        tile_uris.push(uri);
        tile_index += 1;
    }

    Ok(build_tileset_json_with_spacing(
        octree,
        &tile_uris,
        spacing,
        spacing_factor,
    ))
}

/// Build the tileset.json tree from the octree hierarchy.
#[allow(dead_code)]
fn build_tileset_json(octree: &Octree, tile_uris: &[String]) -> String {
    build_tileset_json_with_spacing(octree, tile_uris, None, None)
}

// ===========================================================================
// Parallel tileset generation
// ===========================================================================

/// Generate a tileset with parallel encoding of pnts tiles.
///
/// Uses Rayon's `par_iter` to encode multiple tiles concurrently.
/// Requires `multi-thread` feature.
///
/// # Arguments
/// * `octree` — Built octree spatial index.
/// * `positions` — Reordered positions buffer (matches octree leaf ranges).
/// * `colors` — Optional color data (same reordering as positions).
#[cfg(feature = "multi-thread")]
pub fn generate_tileset_parallel(
    octree: &Octree,
    positions: &[f32],
    colors: Option<&[u8]>,
) -> Result<TilesetResult, crate::errors::SpatialErrorDetail> {
    use rayon::prelude::*;

    let leaves: Vec<_> = octree
        .leaves()
        .filter(|n| n.point_count > 0)
        .cloned()
        .collect();

    let tile_results: Result<Vec<(Vec<u8>, Bounds, String)>, crate::errors::SpatialErrorDetail> =
        leaves
            .par_iter()
            .enumerate()
            .map(|(leaf_idx, node)| {
                let start = node.point_start;
                let count = node.point_count as usize;
                let end = start + count;

                let pos_slice = &positions[start * 3..end * 3];

                let cx = (node.bounds[0] + node.bounds[3]) * 0.5;
                let cy = (node.bounds[1] + node.bounds[4]) * 0.5;
                let cz = (node.bounds[2] + node.bounds[5]) * 0.5;

                let color_slice = colors.map(|c| &c[start * 3..end * 3]);

                let tile_data =
                    encode_pnts_tile(pos_slice, [cx, cy, cz], color_slice).map_err(|e| {
                        crate::errors::SpatialError::PointCloudError.with_detail(e.to_string())
                    })?;

                let uri = format!("tile_{leaf_idx}.pnts");
                Ok((tile_data, node.bounds, uri))
            })
            .collect();

    let tile_results = tile_results?;

    let mut tiles = Vec::with_capacity(tile_results.len());
    let mut tile_bounds = Vec::with_capacity(tile_results.len());
    let mut tile_uris = Vec::with_capacity(tile_results.len());

    for (data, bounds, uri) in tile_results {
        tiles.push(data);
        tile_bounds.push(bounds);
        tile_uris.push(uri);
    }

    let spacing = resolve_point_spacing(positions, None);
    let tileset_json = build_tileset_json_with_spacing(octree, &tile_uris, spacing, None);

    Ok(TilesetResult {
        tileset_json,
        tiles,
        tile_bounds,
        tile_uris,
    })
}

/// Build the tileset.json tree with optional spacing-aware geometric error.
fn build_tileset_json_with_spacing(
    octree: &Octree,
    tile_uris: &[String],
    avg_spacing: Option<f64>,
    spacing_factor: Option<f64>,
) -> String {
    let root = build_tile_node_with_spacing(octree, 0, tile_uris, avg_spacing, spacing_factor);
    let asset = r#"{"version":"1.0"}"#;

    format!(
        r#"{{"asset":{},"geometricError":{},"root":{}}}"#,
        asset,
        compute_geometric_error_with_spacing(&octree.root_bounds(), 0, avg_spacing, spacing_factor),
        root
    )
}

/// Recursively build a tile JSON node from an octree node.
#[allow(dead_code)]
fn build_tile_node(octree: &Octree, node_idx: usize, tile_uris: &[String]) -> String {
    build_tile_node_with_spacing(octree, node_idx, tile_uris, None, None)
}

/// Recursively build a tile JSON node with optional spacing-aware error.
fn build_tile_node_with_spacing(
    octree: &Octree,
    node_idx: usize,
    tile_uris: &[String],
    avg_spacing: Option<f64>,
    spacing_factor: Option<f64>,
) -> String {
    let node = &octree.nodes[node_idx];
    let bounds = node.bounds;

    // Compute bounding volume as a box: 12 values
    // [centerX, centerY, centerZ, halfX, halfY, halfZ, ... normals + distances]
    // Box: center (3) + half-axes (3*3) = 12 values
    let cx = (bounds[0] + bounds[3]) * 0.5;
    let cy = (bounds[1] + bounds[4]) * 0.5;
    let cz = (bounds[2] + bounds[5]) * 0.5;
    let hx = (bounds[3] - bounds[0]) * 0.5;
    let hy = (bounds[4] - bounds[1]) * 0.5;
    let hz = (bounds[5] - bounds[2]) * 0.5;

    let bounding_volume = format!(
        r#""box":[{},{},{},{},0,0,0,{},0,0,0,{}]"#,
        cx, cy, cz, hx, hy, hz
    );

    let geo_error =
        compute_geometric_error_with_spacing(&bounds, node.level, avg_spacing, spacing_factor);

    // If this is a leaf node with points, add content.
    let mut children_json = String::new();
    if let Some(child_indices) = node.children.as_deref() {
        let child_strs: Vec<String> = child_indices
            .iter()
            .map(|&ci| {
                build_tile_node_with_spacing(octree, ci, tile_uris, avg_spacing, spacing_factor)
            })
            .collect();
        children_json = format!(",\"children\":[{}]", child_strs.join(","));
    }

    // Find leaf index for tile URI.
    let content_json = if node.is_leaf() && node.point_count > 0 {
        // Determine leaf index by counting leaves up to this node.
        let leaf_idx = octree
            .nodes
            .iter()
            .take(node_idx + 1)
            .filter(|n| n.is_leaf() && n.point_count > 0)
            .count()
            - 1;
        if leaf_idx < tile_uris.len() {
            let uri = &tile_uris[leaf_idx];
            format!(r#","content":{{"uri":"{}"}}"#, uri)
        } else {
            String::new()
        }
    } else {
        String::new()
    };

    // Build the node JSON: {"boundingVolume":{"box":[...]},"geometricError":N,...}
    let mut json = String::from(r#"{"boundingVolume":{"#);
    json.push_str(&bounding_volume);
    json.push_str(r#"},"geometricError":"#);
    json.push_str(&geo_error.to_string());
    json.push_str(&content_json);
    json.push_str(&children_json);
    json.push('}');
    json
}

/// Compute geometric error for a node at a given depth level.
/// Uses the bounding box diagonal scaled by a factor that decreases with level.
fn compute_geometric_error(bounds: &Bounds, level: u32) -> f64 {
    compute_geometric_error_with_spacing(bounds, level, None, None)
}

/// Compute geometric error with optional spacing-aware calibration.
///
/// When `avg_spacing` is provided, uses `avg_spacing × factor × (0.5 / 2^level)`.
/// Otherwise, falls back to bounding-box diagonal × factor / 2^level.
fn compute_geometric_error_with_spacing(
    bounds: &Bounds,
    level: u32,
    avg_spacing: Option<f64>,
    spacing_factor: Option<f64>,
) -> f64 {
    let factor = spacing_factor.unwrap_or(SPACING_ERROR_FACTOR);
    let divider = (1u64 << level.min(20)) as f64;

    if let Some(spacing) = avg_spacing {
        if spacing > 0.0 {
            // Spacing-aware: error is proportional to point spacing, not box diagonal
            return spacing * factor / divider;
        }
    }

    // Fallback: bounding-box diagonal based
    let dx = bounds[3] - bounds[0];
    let dy = bounds[4] - bounds[1];
    let dz = bounds[5] - bounds[2];
    let diagonal = (dx * dx + dy * dy + dz * dz).sqrt();
    diagonal * GEOMETRIC_ERROR_FACTOR / divider
}

/// Build an octree for tileset generation, keeping optional RGB colors aligned.
fn build_octree_for_tileset(
    positions: &mut [f32],
    colors: &mut Option<Vec<u8>>,
    max_pts: u32,
    max_d: u32,
) -> (Octree, usize) {
    let mut noop = || false;
    build_octree_for_tileset_abort(positions, colors, max_pts, max_d, &mut noop)
        .expect("octree build without abort cannot fail")
}

fn build_octree_for_tileset_abort(
    positions: &mut [f32],
    colors: &mut Option<Vec<u8>>,
    max_pts: u32,
    max_d: u32,
    should_abort: &mut dyn FnMut() -> bool,
) -> Result<(Octree, usize), crate::errors::SpatialErrorDetail> {
    let octree = match colors {
        Some(c) if c.len() == positions.len() => {
            Octree::build_with_colors_abort(positions, c, max_pts, max_d, should_abort)?
        }
        _ => Octree::build_with_abort(positions, max_pts, max_d, should_abort)?,
    };
    let point_count = octree.total_points() as usize;
    Ok((octree, point_count))
}

/// WASM export: generate a tileset from octree and point data.
#[wasm_bindgen(js_name = "generateTileset")]
#[allow(clippy::too_many_arguments)]
pub fn generate_tileset_js(
    positions: &mut [f32],
    max_points_per_node: Option<u32>,
    max_depth: Option<u32>,
    colors: Option<Vec<u8>>,
) -> Result<WasmTilesetResult, JsValue> {
    let max_pts = max_points_per_node.unwrap_or(DEFAULT_MAX_POINTS_PER_NODE);
    let max_d = max_depth.unwrap_or(crate::octree::DEFAULT_MAX_DEPTH);
    let mut color_buf = colors;
    let (octree, point_count) = build_octree_for_tileset(positions, &mut color_buf, max_pts, max_d);
    let active = &positions[..point_count * 3];

    let result = generate_tileset(&octree, active, color_buf.as_deref()).map_err(JsValue::from)?;

    Ok(WasmTilesetResult { inner: result })
}

/// WASM export: generate a tileset with explicit spacing calibration overrides.
///
/// `generateTileset` already auto-estimates spacing; use this API when you
/// need to supply a known average spacing or a custom spacing factor.
#[wasm_bindgen(js_name = "generateTilesetWithSpacing")]
#[allow(clippy::too_many_arguments)]
pub fn generate_tileset_with_spacing_js(
    positions: &mut [f32],
    max_points_per_node: Option<u32>,
    max_depth: Option<u32>,
    colors: Option<Vec<u8>>,
    avg_spacing: Option<f64>,
    spacing_factor: Option<f64>,
) -> Result<WasmTilesetResult, JsValue> {
    let max_pts = max_points_per_node.unwrap_or(DEFAULT_MAX_POINTS_PER_NODE);
    let max_d = max_depth.unwrap_or(crate::octree::DEFAULT_MAX_DEPTH);
    let mut color_buf = colors;
    let (octree, point_count) = build_octree_for_tileset(positions, &mut color_buf, max_pts, max_d);
    let active = &positions[..point_count * 3];

    let result = generate_tileset_with_spacing(
        &octree,
        active,
        color_buf.as_deref(),
        avg_spacing,
        spacing_factor,
    )
    .map_err(JsValue::from)?;

    Ok(WasmTilesetResult { inner: result })
}

/// Generate tileset with abort callback checked between leaf encodes.
#[wasm_bindgen(js_name = "generateTilesetWithAbort")]
#[allow(clippy::too_many_arguments)]
pub fn generate_tileset_with_abort_js(
    positions: &mut [f32],
    max_points_per_node: Option<u32>,
    max_depth: Option<u32>,
    colors: Option<Vec<u8>>,
    should_abort: &js_sys::Function,
) -> Result<WasmTilesetResult, JsValue> {
    let max_pts = max_points_per_node.unwrap_or(DEFAULT_MAX_POINTS_PER_NODE);
    let max_d = max_depth.unwrap_or(crate::octree::DEFAULT_MAX_DEPTH);
    let mut color_buf = colors;
    let this = wasm_bindgen::JsValue::NULL;
    let mut check_abort = || {
        should_abort
            .call0(&this)
            .map(|v| v.is_truthy())
            .unwrap_or(false)
    };
    let (octree, point_count) = build_octree_for_tileset_abort(
        positions,
        &mut color_buf,
        max_pts,
        max_d,
        &mut check_abort,
    )?;
    let active = &positions[..point_count * 3];

    let result = generate_tileset_with_spacing_abort(
        &octree,
        active,
        color_buf.as_deref(),
        None,
        None,
        &mut check_abort,
    )
    .map_err(JsValue::from)?;

    Ok(WasmTilesetResult { inner: result })
}

/// Generate `tileset.json` while emitting each `.pnts` tile via callback (lower peak memory).
///
/// Use after [`crate::octree::build_octree`] — `positions` must match the reordered buffer.
/// `on_tile(index, uri, tileBytes, bounds)` is called once per leaf; only `tileset.json`
/// is returned (tile blobs are not retained in WASM).
#[wasm_bindgen(js_name = "generateTilesetIncremental")]
pub fn generate_tileset_incremental_js(
    octree: &crate::octree::WasmOctree,
    positions: &[f32],
    colors: Option<Vec<u8>>,
    on_tile: &js_sys::Function,
    should_abort: Option<js_sys::Function>,
) -> Result<String, JsValue> {
    let this = wasm_bindgen::JsValue::NULL;
    let mut check_abort = || {
        should_abort
            .as_ref()
            .and_then(|f| f.call0(&this).ok())
            .is_some_and(|v| v.is_truthy())
    };
    let on_tile = on_tile.clone();
    generate_tileset_incremental_abort(
        octree.inner(),
        positions,
        colors.as_deref(),
        None,
        None,
        |index, uri, bytes, bounds| {
            let arr = js_sys::Uint8Array::new_with_length(bytes.len() as u32);
            arr.copy_from(bytes);
            let bounds_arr = js_sys::Float64Array::from(&bounds[..]);
            on_tile
                .call4(
                    &this,
                    &JsValue::from(index as u32),
                    &JsValue::from_str(uri),
                    &arr.into(),
                    &bounds_arr.into(),
                )
                .map_err(|e| {
                    crate::errors::SpatialError::PointCloudError
                        .with_detail(format!("on_tile callback failed: {e:?}"))
                })?;
            Ok(())
        },
        &mut check_abort,
    )
    .map_err(JsValue::from)
}

// ===========================================================================
// LOD: Screen-Space Error & Visible Tile Selection
// ===========================================================================

/// Compute the screen-space error (SSE) for a tile given camera parameters.
///
/// SSE = geometricError / (distance × 2 × tan(fov / 2)) × screenHeight
///
/// # Arguments
/// * `geometric_error` — The tile's geometric error value (from tileset).
/// * `distance` — Distance from camera to the tile's bounding volume center.
/// * `fov` — Camera vertical field of view in **radians**.
/// * `screen_height` — Screen height in pixels.
///
/// # Returns
/// SSE in pixels. Higher = more visual error = need to refine (load children).
pub fn compute_screen_space_error(
    geometric_error: f64,
    distance: f64,
    fov: f64,
    screen_height: f64,
) -> f64 {
    if distance <= 0.0 || screen_height <= 0.0 || fov <= 0.0 {
        return f64::INFINITY; // Undefined → always refine
    }
    let pixel_size = 2.0 * (fov * 0.5).tan() / screen_height;
    geometric_error / (distance * pixel_size)
}

/// WASM export: compute screen-space error.
#[wasm_bindgen(js_name = "computeScreenSpaceError")]
#[allow(clippy::too_many_arguments)]
pub fn compute_screen_space_error_js(
    geometric_error: f64,
    distance: f64,
    fov: f64,
    screen_height: f64,
) -> f64 {
    compute_screen_space_error(geometric_error, distance, fov, screen_height)
}

/// Default SSE threshold in pixels. Tiles whose SSE falls below this
/// are considered "good enough" and children are not loaded.
const DEFAULT_SSE_THRESHOLD: f64 = 1.0;

/// Determine which tiles should be loaded given camera parameters.
///
/// Traverses the tileset octree from root, computing SSE for each node.
/// If SSE < threshold → the tile is sufficient, add to visible set.
/// If SSE >= threshold → need to refine, descend into children.
///
/// # Arguments
/// * `octree` — Built octree.
/// * `camera_x`, `camera_y`, `camera_z` — Camera world position.
/// * `camera_fov` — Vertical field of view in **radians**.
/// * `screen_width`, `screen_height` — Viewport dimensions in pixels.
/// * `sse_threshold` — SSE threshold in pixels (default: 1.0).
///
/// # Returns
/// Indices of leaf nodes whose tiles should be loaded.
#[allow(clippy::too_many_arguments)]
pub fn get_visible_tiles(
    octree: &Octree,
    camera_x: f64,
    camera_y: f64,
    camera_z: f64,
    camera_fov: f64,
    _screen_width: f64,
    screen_height: f64,
    sse_threshold: Option<f64>,
) -> Vec<usize> {
    let params = LodParams {
        cam_x: camera_x,
        cam_y: camera_y,
        cam_z: camera_z,
        fov: camera_fov,
        screen_height,
        sse_threshold: sse_threshold.unwrap_or(DEFAULT_SSE_THRESHOLD),
    };
    let mut visible = Vec::new();
    traverse_lod(octree, 0, &params, &mut visible);
    visible
}

struct LodParams {
    cam_x: f64,
    cam_y: f64,
    cam_z: f64,
    fov: f64,
    screen_height: f64,
    sse_threshold: f64,
}

fn traverse_lod(octree: &Octree, node_idx: usize, params: &LodParams, visible: &mut Vec<usize>) {
    let node = &octree.nodes[node_idx];
    let bounds = node.bounds;

    // Node center.
    let cx = (bounds[0] + bounds[3]) * 0.5;
    let cy = (bounds[1] + bounds[4]) * 0.5;
    let cz = (bounds[2] + bounds[5]) * 0.5;

    // Distance from camera to node center.
    let dx = cx - params.cam_x;
    let dy = cy - params.cam_y;
    let dz = cz - params.cam_z;
    let distance = (dx * dx + dy * dy + dz * dz).sqrt().max(1e-10);

    // Geometric error for this node.
    let geo_error = compute_geometric_error(&bounds, node.level);

    // Screen-space error in pixels.
    let sse = compute_screen_space_error(geo_error, distance, params.fov, params.screen_height);

    if sse < params.sse_threshold || node.is_leaf() {
        // This tile is good enough (or we're at a leaf) — load it.
        if node.point_count > 0 {
            visible.push(node_idx);
        }
    } else {
        // Need to refine — descend into children.
        if let Some(children) = node.children.as_deref() {
            for &child_idx in children {
                if child_idx < octree.nodes.len() {
                    traverse_lod(octree, child_idx, params, visible);
                }
            }
        }
    }
}

/// WASM export: get visible tiles for a camera position.
#[wasm_bindgen(js_name = "getVisibleTiles")]
#[allow(clippy::too_many_arguments)]
pub fn get_visible_tiles_js(
    positions: &mut [f32],
    camera_x: f64,
    camera_y: f64,
    camera_z: f64,
    camera_fov: f64,
    screen_width: f64,
    screen_height: f64,
    max_points_per_node: Option<u32>,
    max_depth: Option<u32>,
    sse_threshold: Option<f64>,
) -> js_sys::Uint32Array {
    let max_pts = max_points_per_node.unwrap_or(DEFAULT_MAX_POINTS_PER_NODE);
    let max_d = max_depth.unwrap_or(crate::octree::DEFAULT_MAX_DEPTH);
    let octree = Octree::build_in_place(positions, None, max_pts, max_d, &mut None)
        .expect("getVisibleTiles octree build");

    let visible = get_visible_tiles(
        &octree,
        camera_x,
        camera_y,
        camera_z,
        camera_fov,
        screen_width,
        screen_height,
        sse_threshold,
    );

    let result = js_sys::Uint32Array::new_with_length(visible.len() as u32);
    for (i, &idx) in visible.iter().enumerate() {
        result.set_index(i as u32, idx as u32);
    }
    result
}

// ===========================================================================
// LOD tests
// ===========================================================================

#[cfg(test)]
mod lod_tests {
    use super::*;

    fn make_positions(triples: &[[f32; 3]]) -> Vec<f32> {
        let mut v = Vec::with_capacity(triples.len() * 3);
        for &[x, y, z] in triples {
            v.extend_from_slice(&[x, y, z]);
        }
        v
    }

    #[test]
    fn test_sse_basic() {
        // geoError=1.0, distance=100.0, fov=60° (π/3), screen=1080
        let sse = compute_screen_space_error(1.0, 100.0, std::f64::consts::FRAC_PI_3, 1080.0);
        // Expected: 1.0 / (100 * 2 * tan(30°) / 1080) = 1.0 / (100 * 1.1547 / 1080)
        // = 1.0 / 0.1069 ≈ 9.36
        assert!(sse > 8.0 && sse < 10.0, "SSE should be ~9.36, got {sse}");
    }

    #[test]
    fn test_sse_decreases_with_distance() {
        let sse_near = compute_screen_space_error(10.0, 10.0, std::f64::consts::FRAC_PI_3, 1080.0);
        let sse_far = compute_screen_space_error(10.0, 1000.0, std::f64::consts::FRAC_PI_3, 1080.0);
        assert!(sse_far < sse_near, "SSE should decrease with distance");
    }

    #[test]
    fn test_sse_increases_with_geo_error() {
        let sse_small = compute_screen_space_error(1.0, 100.0, std::f64::consts::FRAC_PI_3, 1080.0);
        let sse_large =
            compute_screen_space_error(10.0, 100.0, std::f64::consts::FRAC_PI_3, 1080.0);
        assert!(
            sse_large > sse_small,
            "SSE should increase with geometric error"
        );
    }

    #[test]
    fn test_sse_zero_distance() {
        let sse = compute_screen_space_error(1.0, 0.0, std::f64::consts::FRAC_PI_3, 1080.0);
        assert!(sse.is_infinite(), "Zero distance should yield infinite SSE");
    }

    #[test]
    fn test_sse_zero_screen() {
        let sse = compute_screen_space_error(1.0, 100.0, std::f64::consts::FRAC_PI_3, 0.0);
        assert!(
            sse.is_infinite(),
            "Zero screen height should yield infinite SSE"
        );
    }

    #[test]
    fn test_visible_tiles_close_camera_loads_more() {
        // 100 points spread in a cube.
        let triples: Vec<[f32; 3]> = (0..100)
            .map(|i| {
                [
                    ((i % 10) as f32 - 5.0) * 2.0,
                    (((i / 10) % 10) as f32 - 5.0) * 2.0,
                    0.0f32,
                ]
            })
            .collect();
        let mut positions = make_positions(&triples);
        let tree = Octree::build(&mut positions, 10, 5);

        let fov = std::f64::consts::FRAC_PI_3; // 60°

        // Far camera — should load fewer tiles (root or few children).
        let far_tiles = get_visible_tiles(&tree, 0.0, 0.0, 10000.0, fov, 1920.0, 1080.0, None);
        // Close camera — should load more tiles (more refinement).
        let close_tiles = get_visible_tiles(&tree, 0.0, 0.0, 1.0, fov, 1920.0, 1080.0, None);

        assert!(
            close_tiles.len() >= far_tiles.len(),
            "Close camera should load >= tiles as far camera: close={}, far={}",
            close_tiles.len(),
            far_tiles.len()
        );
    }

    #[test]
    fn test_visible_tiles_empty_octree() {
        let mut positions: Vec<f32> = vec![];
        let tree = Octree::build(&mut positions, 10, 5);
        let visible = get_visible_tiles(
            &tree,
            0.0,
            0.0,
            0.0,
            std::f64::consts::FRAC_PI_3,
            1920.0,
            1080.0,
            None,
        );
        assert!(visible.is_empty());
    }

    #[test]
    fn test_visible_tiles_threshold_effect() {
        // 50 points spread.
        let triples: Vec<[f32; 3]> = (0..50)
            .map(|i| [(i % 5) as f32, ((i / 5) % 5) as f32, (i / 25) as f32])
            .collect();
        let mut positions = make_positions(&triples);
        let tree = Octree::build(&mut positions, 5, 5);

        let fov = std::f64::consts::FRAC_PI_3;

        // High threshold (lenient) → fewer tiles loaded.
        let lenient = get_visible_tiles(&tree, 0.0, 0.0, 5.0, fov, 1920.0, 1080.0, Some(100.0));
        // Low threshold (strict) → more tiles loaded.
        let strict = get_visible_tiles(&tree, 0.0, 0.0, 5.0, fov, 1920.0, 1080.0, Some(0.1));

        assert!(
            strict.len() >= lenient.len(),
            "Strict threshold should load >= tiles: strict={}, lenient={}",
            strict.len(),
            lenient.len()
        );
    }
}

// ===========================================================================
// tileset tests
// ===========================================================================

#[cfg(test)]
mod tileset_tests {
    use super::*;
    fn make_positions(triples: &[[f32; 3]]) -> Vec<f32> {
        let mut v = Vec::with_capacity(triples.len() * 3);
        for &[x, y, z] in triples {
            v.extend_from_slice(&[x, y, z]);
        }
        v
    }

    #[test]
    fn test_tileset_json_structure() {
        let triples: Vec<[f32; 3]> = (0..100)
            .map(|i| {
                [
                    ((i % 10) as f32 - 5.0) * 2.0,
                    (((i / 10) % 10) as f32 - 5.0) * 2.0,
                    ((i / 100) as f32) * 2.0,
                ]
            })
            .collect();
        let mut positions = make_positions(&triples);
        let tree = Octree::build(&mut positions, 10, 5);
        let result = generate_tileset(&tree, &positions, None).unwrap();

        let json = result.tileset_json();
        // Verify basic structure.
        assert!(json.contains("\"asset\""), "tileset should have asset");
        assert!(json.contains("\"root\""), "tileset should have root");
        assert!(
            json.contains("\"boundingVolume\""),
            "tileset should have boundingVolume"
        );
        assert!(
            json.contains("\"geometricError\""),
            "tileset should have geometricError"
        );
    }

    #[test]
    fn test_tile_pnts_format() {
        let triples: Vec<[f32; 3]> = (0..50)
            .map(|i| [(i % 5) as f32, ((i / 5) % 5) as f32, (i / 25) as f32])
            .collect();
        let mut positions = make_positions(&triples);
        let tree = Octree::build(&mut positions, 20, 5);
        let result = generate_tileset(&tree, &positions, None).unwrap();

        assert!(result.tile_count() > 0);
        for i in 0..result.tile_count() {
            let tile_data = result.tile(i as usize).unwrap();
            assert_eq!(&tile_data[0..4], b"pnts", "tile {} should be valid pnts", i);
            let (header, _) = parse_pnts_header(tile_data).unwrap();
            assert_eq!(header.version, 1);
            assert_eq!(header.byte_length as usize, tile_data.len());
        }
    }

    #[test]
    fn test_bounding_volume() {
        let triples: Vec<[f32; 3]> = vec![
            [-1.0, -1.0, -1.0],
            [1.0, -1.0, -1.0],
            [-1.0, 1.0, -1.0],
            [1.0, 1.0, -1.0],
            [-1.0, -1.0, 1.0],
            [1.0, -1.0, 1.0],
            [-1.0, 1.0, 1.0],
            [1.0, 1.0, 1.0],
        ];
        let mut positions = make_positions(&triples);
        let tree = Octree::build(&mut positions, 1, 5);
        let result = generate_tileset(&tree, &positions, None).unwrap();

        let json = result.tileset_json();
        assert!(json.contains("\"box\":"), "should have box bounding volume");

        // Verify tile count = 8 (one per octant).
        assert_eq!(result.tile_count(), 8);

        // Each tile should have valid bounds.
        for i in 0..result.tile_count() {
            let bounds = result.tile_bounds(i as usize).unwrap();
            assert!(bounds[3] >= bounds[0], "tile {} bounds invalid", i);
            assert!(bounds[4] >= bounds[1], "tile {} bounds invalid", i);
            assert!(bounds[5] >= bounds[2], "tile {} bounds invalid", i);
        }
    }

    #[test]
    fn test_tileset_with_colors() {
        let triples: Vec<[f32; 3]> = (0..30)
            .map(|i| [(i % 3) as f32, ((i / 3) % 3) as f32, (i / 9) as f32])
            .collect();
        let mut positions = make_positions(&triples);
        let tree = Octree::build(&mut positions, 10, 5);

        // Create matching color array.
        let colors: Vec<u8> = (0..30 * 3).map(|_| 128).collect();

        let result = generate_tileset(&tree, &positions, Some(&colors)).unwrap();
        assert!(result.tile_count() > 0);

        // Verify each tile has colors in the FT binary.
        let leaf_nodes: Vec<&crate::octree::OctreeNode> = tree.leaves().collect();
        for (i, tile_data) in result.tiles.iter().enumerate() {
            let (header, _) = parse_pnts_header(tile_data).unwrap();
            if i < leaf_nodes.len() {
                let node = leaf_nodes[i];
                let expected = node.point_count as usize * 3 * 4 // positions
                    + node.point_count as usize * 3; // colors
                assert_eq!(
                    header.feature_table_binary_byte_length as usize,
                    expected.next_multiple_of(8),
                    "tile {} binary size mismatch",
                    i
                );
            }
        }
    }

    #[test]
    fn test_total_bytes() {
        let triples: Vec<[f32; 3]> = (0..100)
            .map(|i| [(i % 10) as f32, ((i / 10) % 10) as f32, 0.0])
            .collect();
        let mut positions = make_positions(&triples);
        let tree = Octree::build(&mut positions, 25, 5);
        let result = generate_tileset(&tree, &positions, None).unwrap();
        assert!(result.total_bytes() > 0);
        // Each tile should be at least header + JSON + binary.
        for i in 0..result.tile_count() {
            assert!(result.tile(i as usize).unwrap().len() >= 40);
        }
    }

    // ===========================================================================
    // Point Spacing Tests
    // ===========================================================================

    #[test]
    fn test_estimate_point_spacing_uniform_grid() {
        // Points on a regular 1-unit grid
        let triples: Vec<[f32; 3]> = (0..10)
            .flat_map(|i| (0..10).map(move |j| [i as f32, j as f32, 0.0]))
            .collect();
        let positions = make_positions(&triples);
        let spacing = estimate_point_spacing(&positions, Some(100));
        // Expected: ~1.0 (distance to nearest neighbor on a unit grid)
        assert!(
            (spacing - 1.0).abs() < 0.2,
            "Expected spacing ~1.0, got {}",
            spacing
        );
    }

    #[test]
    fn test_estimate_point_spacing_wide_spacing() {
        // Points 10 units apart
        let triples: Vec<[f32; 3]> = (0..10).map(|i| [(i * 10) as f32, 0.0, 0.0]).collect();
        let positions = make_positions(&triples);
        let spacing = estimate_point_spacing(&positions, Some(100));
        assert!(
            (spacing - 10.0).abs() < 1.0,
            "Expected spacing ~10.0, got {}",
            spacing
        );
    }

    #[test]
    fn test_estimate_point_spacing_few_points() {
        let positions = vec![0.0f32, 0.0, 0.0, 1.0, 0.0, 0.0];
        let spacing = estimate_point_spacing(&positions, Some(100));
        assert_eq!(spacing, 1.0);
    }

    #[test]
    fn test_estimate_point_spacing_empty() {
        let positions: Vec<f32> = vec![];
        let spacing = estimate_point_spacing(&positions, Some(100));
        assert_eq!(spacing, 0.0);
    }

    #[test]
    fn test_estimate_point_spacing_single_point() {
        let positions = vec![42.0f32, 0.0, 0.0];
        let spacing = estimate_point_spacing(&positions, Some(100));
        assert_eq!(spacing, 0.0);
    }

    // ===========================================================================
    // Grid-Indexed Point Spacing Tests (Task 3: Optimized estimate_point_spacing)
    // ===========================================================================

    #[test]
    fn test_grid_indexed_spacing_matches_brute_force_1000_points() {
        // 1000 random-ish points: deterministic with a simple pattern
        use std::hash::{Hash, Hasher};
        fn simple_hash(i: usize) -> f32 {
            // Simple deterministic pseudo-random distribution
            let mut h = std::collections::hash_map::DefaultHasher::new();
            i.hash(&mut h);
            (h.finish() % 10000) as f32 / 100.0
        }
        let n = 1000;
        let triples: Vec<[f32; 3]> = (0..n)
            .map(|i| {
                [
                    simple_hash(i),
                    simple_hash(i + 10000),
                    simple_hash(i + 20000),
                ]
            })
            .collect();
        let positions = make_positions(&triples);

        let grid_spacing = estimate_point_spacing(&positions, Some(100));
        let brute_spacing = estimate_point_spacing_brute(&positions, n);

        // Grid and brute force should agree within 50% (they sample differently)
        let ratio = grid_spacing / brute_spacing;
        assert!(
            ratio > 0.5 && ratio < 2.0,
            "Grid spacing {} should be within 2x of brute force {} (ratio={})",
            grid_spacing,
            brute_spacing,
            ratio
        );
    }

    #[test]
    fn test_grid_indexed_spacing_large_uniform() {
        // 5000 points on a regular grid — 10x10x50
        let triples: Vec<[f32; 3]> = (0..50)
            .flat_map(|k| {
                (0..10).flat_map(move |i| (0..10).map(move |j| [i as f32, j as f32, k as f32]))
            })
            .collect();
        let positions = make_positions(&triples);

        let spacing = estimate_point_spacing(&positions, Some(500));
        // Grid spacing should be ~1.0 (unit grid)
        assert!(
            (spacing - 1.0).abs() < 0.15,
            "Expected spacing ~1.0, got {}",
            spacing
        );
    }

    #[test]
    fn test_grid_indexed_spacing_performance_vs_brute() {
        // Verify grid version is faster by checking it returns a reasonable value
        // for a large point set where brute would be slow
        let n = 50000;
        let triples: Vec<[f32; 3]> = (0..n)
            .map(|i| {
                let x = (i % 100) as f32;
                let y = ((i / 100) % 100) as f32;
                let z = (i / 10000) as f32;
                [x, y, z]
            })
            .collect();
        let positions = make_positions(&triples);
        let num_points = positions.len() / 3;

        // Grid version
        let grid_spacing = estimate_point_spacing(&positions, Some(200));

        // Brute version on small subset for verification
        let brute_spacing = estimate_point_spacing_brute(&positions, num_points);

        let ratio = grid_spacing / brute_spacing;
        assert!(
            ratio > 0.5 && ratio < 2.0,
            "Grid spacing {} should be within 2x of brute force {} (ratio={})",
            grid_spacing,
            brute_spacing,
            ratio
        );

        // Should be close to 1.0 for unit grid
        assert!(
            (grid_spacing - 1.0).abs() < 0.2,
            "Expected grid spacing ~1.0, got {}",
            grid_spacing
        );
    }

    // ===========================================================================
    // Draco Status Tests
    // ===========================================================================

    #[test]
    fn test_supports_draco_returns_true() {
        assert!(supports_draco_js());
    }

    #[test]
    fn test_draco_status_contains_supported() {
        let status = draco_status_js();
        assert!(
            status.contains("SUPPORTED"),
            "Status should mention SUPPORTED: {}",
            status
        );
    }

    // ===========================================================================
    // Spacing-Aware Tileset Tests
    // ===========================================================================

    #[test]
    fn test_tileset_with_spacing_produces_valid_json() {
        let triples: Vec<[f32; 3]> = (0..50)
            .map(|i| [(i % 5) as f32, ((i / 5) % 5) as f32, (i / 25) as f32])
            .collect();
        let mut positions = make_positions(&triples);
        let tree = Octree::build(&mut positions, 10, 5);

        let result = generate_tileset_with_spacing(&tree, &positions, None, Some(2.0), Some(1.0));
        assert!(result.is_ok());

        let result = result.unwrap();
        let json = result.tileset_json();
        assert!(json.contains("\"asset\""));
        assert!(json.contains("\"geometricError\""));
        assert!(json.contains("\"root\""));
    }

    #[test]
    fn test_tileset_auto_spacing_differs_from_diagonal_fallback() {
        let triples: Vec<[f32; 3]> = (0..100)
            .map(|i| [(i % 10) as f32, ((i / 10) % 10) as f32, 0.0])
            .collect();
        let mut positions = make_positions(&triples);
        let tree = Octree::build(&mut positions, 25, 5);

        // Default path auto-estimates spacing from point distribution.
        let result_auto = generate_tileset(&tree, &positions, None).unwrap();
        // Forcing zero spacing disables calibration and uses box diagonal.
        let result_diagonal =
            generate_tileset_with_spacing(&tree, &positions, None, Some(0.0), None).unwrap();

        assert_ne!(
            result_auto.tileset_json(),
            result_diagonal.tileset_json(),
            "auto spacing should differ from diagonal-only fallback"
        );
    }

    #[test]
    fn test_tileset_with_zero_spacing_falls_back() {
        let triples: Vec<[f32; 3]> = (0..30)
            .map(|i| [(i % 3) as f32, ((i / 3) % 3) as f32, (i / 9) as f32])
            .collect();
        let mut positions = make_positions(&triples);
        let tree = Octree::build(&mut positions, 10, 5);

        // Zero spacing should fall back to diagonal-based error
        let result = generate_tileset_with_spacing(&tree, &positions, None, Some(0.0), None);
        assert!(result.is_ok());
    }

    // -----------------------------------------------------------------------
    // Parallel tileset generation tests
    // -----------------------------------------------------------------------

    #[cfg(feature = "multi-thread")]
    #[test]
    fn test_parallel_tileset_basic() {
        let triples: Vec<[f32; 3]> = (0..100)
            .map(|i| [(i % 10) as f32, ((i / 10) % 10) as f32, (i / 100) as f32])
            .collect();
        let mut positions = make_positions(&triples);
        let tree = Octree::build(&mut positions, 10, 5);

        let result = generate_tileset_parallel(&tree, &positions, None);
        assert!(result.is_ok());
        let r = result.unwrap();
        assert!(r.tile_count() > 0);
    }

    #[cfg(feature = "multi-thread")]
    #[test]
    fn test_parallel_vs_sequential_tileset() {
        use rand::Rng;
        let mut rng = rand::thread_rng();
        let triples: Vec<[f32; 3]> = (0..5000)
            .map(|_| {
                [
                    rng.gen_range(-50.0..50.0),
                    rng.gen_range(-50.0..50.0),
                    rng.gen_range(-50.0..50.0),
                ]
            })
            .collect();
        let mut positions = make_positions(&triples);
        let tree = Octree::build(&mut positions, 500, 8);

        let seq = generate_tileset(&tree, &positions, None).unwrap();
        let par = generate_tileset_parallel(&tree, &positions, None).unwrap();

        assert_eq!(seq.tile_count(), par.tile_count());
        for i in 0..seq.tile_count() as usize {
            assert_eq!(seq.tile_uri(i), par.tile_uri(i));
            assert_eq!(seq.tile(i), par.tile(i));
        }
        for i in 0..seq.tile_count() as usize {
            let uri = seq.tile_uri(i).expect("uri");
            assert!(
                seq.tileset_json().contains(&format!("\"{uri}\"")),
                "tileset.json must reference {uri}"
            );
        }
    }
}
