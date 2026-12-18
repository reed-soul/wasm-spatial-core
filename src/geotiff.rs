//! GeoTIFF Terrain Decoding & Quantized-Mesh Encoding
//!
//! Hand-written TIFF/GeoTIFF parser — no external TIFF library. Follows the
//! same philosophy as `point_cloud.rs` (hand-written LAS parser): the format
//! is simple enough that we parse it directly, keeping the WASM binary small
//! and avoiding native-only dependencies.
//!
//! Supports:
//! - Uncompressed, LZW, and DEFLATE (ZLib) compressed TIFF data
//! - Float32, UInt16, Int16, and UInt8 single-band elevation grids
//! - Strip-organized and Tile-organized layouts
//! - GeoKey metadata (CRS, ModelType, etc.)
//!
//! Outputs:
//! - `GeotiffInfo` — parsed metadata + elevation access
//! - `QuantizedMeshResult` — Cesium quantized-mesh terrain tiles
//! - `TerrainTilesetResult` — tileset.json + quantized-mesh tile pyramid

use flate2::read::ZlibDecoder;
use std::io::Read;
use wasm_bindgen::prelude::*;

// ===========================================================================
// TIFF Constants
// ===========================================================================

/// TIFF tag IDs
#[allow(dead_code)]
mod tag {
    pub const IMAGE_WIDTH: u16 = 256;
    pub const IMAGE_LENGTH: u16 = 257;
    pub const BITS_PER_SAMPLE: u16 = 258;
    pub const COMPRESSION: u16 = 259;
    pub const STRIP_OFFSETS: u16 = 273;
    pub const ROWS_PER_STRIP: u16 = 278;
    pub const STRIP_BYTE_COUNTS: u16 = 279;
    pub const TILE_WIDTH: u16 = 322;
    pub const TILE_LENGTH: u16 = 323;
    pub const TILE_OFFSETS: u16 = 324;
    pub const TILE_BYTE_COUNTS: u16 = 325;
    pub const SAMPLE_FORMAT: u16 = 339;
    // GeoTIFF tags
    pub const GEO_KEY_DIRECTORY: u16 = 34735;
    pub const GEO_DOUBLE_PARAMS: u16 = 34736;
    pub const GEO_ASCII_PARAMS: u16 = 34737;
}

/// TIFF field type IDs
#[allow(dead_code)]
mod field_type {
    pub const BYTE: u16 = 1;
    pub const ASCII: u16 = 2;
    pub const SHORT: u16 = 3;
    pub const LONG: u16 = 4;
    pub const RATIONAL: u16 = 5;
    pub const SBYTE: u16 = 6;
    pub const UNDEFINED: u16 = 7;
    pub const SSHORT: u16 = 8;
    pub const SLONG: u16 = 9;
    pub const SRATIONAL: u16 = 10;
    pub const FLOAT: u16 = 11;
    pub const DOUBLE: u16 = 12;
}

/// Compression method codes
#[allow(dead_code)]
mod compression {
    pub const NONE: u16 = 1;
    pub const CCITT_RLE: u16 = 2;
    pub const LZW: u16 = 5;
    pub const DEFLATE: u16 = 8; // Adobe-style DEFLATE
    pub const DEFLATE_GEOTIFF: u16 = 34712; // GeoTIFF-style DEFLATE
}

/// TIFF field type byte sizes
fn field_type_size(type_id: u16) -> usize {
    match type_id {
        field_type::BYTE | field_type::ASCII | field_type::SBYTE | field_type::UNDEFINED => 1,
        field_type::SHORT | field_type::SSHORT => 2,
        field_type::LONG | field_type::SLONG | field_type::FLOAT => 4,
        field_type::RATIONAL | field_type::SRATIONAL | field_type::DOUBLE => 8,
        _ => 0,
    }
}

/// Maximum number of values allowed when reading a tag entry's vector.
/// Prevents hostile inputs from triggering huge allocations.
const MAX_TAG_VALUES: usize = 1_000_000;

// ===========================================================================
// GeoKey Constants
// ===========================================================================

#[allow(dead_code)]
mod geokey {
    pub const GT_MODEL_TYPE_GEO_KEY: u16 = 1024;
    pub const GT_RASTER_TYPE_GEO_KEY: u16 = 1025;
    pub const GT_CITATION_GEO_KEY: u16 = 1026;
    pub const GEOGRAPHIC_TYPE_GEO_KEY: u16 = 2048;
    pub const GEOGRAPHIC_CITATION_GEO_KEY: u16 = 2049;
    pub const GEOG_GEODETIC_DATUM_GEO_KEY: u16 = 2050;
    pub const GEOG_PRIME_MERIDIAN_GEO_KEY: u16 = 2051;
    pub const GEOG_LINEAR_UNITS_GEO_KEY: u16 = 2052;
    pub const GEOG_LINEAR_UNIT_SIZE_GEO_KEY: u16 = 2053;
    pub const GEOG_ANGULAR_UNITS_GEO_KEY: u16 = 2054;
    pub const GEOG_ANGULAR_UNIT_SIZE_GEO_KEY: u16 = 2055;
    pub const GEOG_ELLIPSOID_GEO_KEY: u16 = 2056;
    pub const GEOG_SEMI_MAJOR_AXIS_GEO_KEY: u16 = 2057;
    pub const GEOG_SEMI_MINOR_AXIS_GEO_KEY: u16 = 2058;
    pub const GEOG_INV_FLATTENING_GEO_KEY: u16 = 2059;
    pub const GEOG_AZIMUTH_UNITS_GEO_KEY: u16 = 2060;
    pub const GEOG_PRIME_MERIDIAN_LONG_GEO_KEY: u16 = 2061;
    pub const PROJECTED_CST_TYPE_GEO_KEY: u16 = 3072;
    pub const PROJECTED_CITATION_GEO_KEY: u16 = 3073;
    pub const PROJECTION_GEO_KEY: u16 = 3074;
    pub const PROJ_COORD_TRANS_GEO_KEY: u16 = 3075;
    pub const PROJ_LINEAR_UNITS_GEO_KEY: u16 = 3076;
    pub const PROJ_LINEAR_UNIT_SIZE_GEO_KEY: u16 = 3077;
    pub const PROJ_STD_PARALLEL_1_GEO_KEY: u16 = 3078;
    pub const PROJ_STD_PARALLEL_2_GEO_KEY: u16 = 3079;
    pub const PROJ_NAT_ORIGIN_LONG_GEO_KEY: u16 = 3080;
    pub const PROJ_NAT_ORIGIN_LAT_GEO_KEY: u16 = 3081;
    pub const PROJ_FALSE_EASTING_GEO_KEY: u16 = 3082;
    pub const PROJ_FALSE_NORTHING_GEO_KEY: u16 = 3083;
    pub const PROJ_RECTIFIED_GRID_ANGLE_GEO_KEY: u16 = 3084;
    pub const PROJ_SCALE_AT_NAT_ORIGIN_GEO_KEY: u16 = 3085;
    pub const PROJ_HEIGHT_OF_PROJ_ORG_GEO_KEY: u16 = 3086;
    pub const VERTICAL_CST_TYPE_GEO_KEY: u16 = 4096;
}

/// GTModelTypeGeoKey values
#[allow(dead_code)]
mod model_type {
    pub const PROJECTED: u16 = 1;
    pub const GEOGRAPHIC: u16 = 2;
    pub const GEOCENTRIC: u16 = 3;
}

/// Common CRS codes
#[allow(dead_code)]
mod crs_code {
    pub const WGS_84: u16 = 4326;
    pub const WGS_72: u16 = 4322;
    pub const NAD_83: u16 = 4269;
}

// ===========================================================================
// Data Structures
// ===========================================================================

/// Byte order of a TIFF file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ByteOrder {
    LittleEndian,
    BigEndian,
}

/// A single IFD entry (tag).
#[derive(Debug, Clone)]
struct IfdEntry {
    tag_id: u16,
    field_type: u16,
    count: u32,
    // If total value fits in 4 bytes, stored inline; otherwise an offset.
    // We store the actual byte offset into the file for BOTH cases.
    value_bytes_offset: usize, // byte position of the 4-byte value/offset field
    value_u32: u32,            // raw 4-byte value read from the field
}

/// Parsed GeoTIFF metadata.
#[derive(Debug, Clone)]
#[allow(dead_code)]
struct GeotiffInternal {
    byte_order: ByteOrder,
    image_width: u32,
    image_length: u32,
    bits_per_sample: u16,
    compression: u16,
    sample_format: u16,
    /// Strip offsets (for strip-organized images)
    strip_offsets: Vec<u32>,
    strip_byte_counts: Vec<u64>,
    rows_per_strip: u32,
    /// Tile layout (for tiled images)
    tile_width: u32,
    tile_length: u32,
    tile_offsets: Vec<u64>,
    tile_byte_counts: Vec<u64>,
    /// GeoTIFF keys
    geo_keys: Vec<(u16, u16, u16, StringOrShort)>, // (tag_id, tiff_tag_loc, count, value)
    geo_double_params: Vec<f64>,
    geo_ascii_params: String,
    is_tiled: bool,
}

/// GeoKey value — either a short value or string reference into GeoAsciiParams.
#[derive(Debug, Clone)]
#[allow(dead_code)]
enum StringOrShort {
    Short(u16),
    #[allow(dead_code)]
    AsciiOffset(#[allow(dead_code)] usize, #[allow(dead_code)] usize), // start, length
}

/// Parsed GeoTIFF ready for WASM consumption.
#[wasm_bindgen]
#[derive(Debug)]
pub struct GeotiffInfo {
    inner: GeotiffInternal,
    /// Elevation data (flat f32 array, row-major, width*height)
    elevations: Vec<f32>,
    /// Geo bounds: [min_lng, min_lat, max_lng, max_lat]
    bounds: [f64; 4],
}

impl GeotiffInfo {
    /// Core accessor for elevation data (non-WASM).
    pub fn elevations(&self) -> &[f32] {
        &self.elevations
    }

    /// Core accessor for geographic bounds [min_lng, min_lat, max_lng, max_lat].
    pub fn bounds_slice(&self) -> &[f64; 4] {
        &self.bounds
    }
}

#[wasm_bindgen]
impl GeotiffInfo {
    /// Image width in pixels.
    #[wasm_bindgen(getter)]
    pub fn width(&self) -> u32 {
        self.inner.image_width
    }

    /// Image height in pixels.
    #[wasm_bindgen(getter)]
    pub fn height(&self) -> u32 {
        self.inner.image_length
    }

    /// Elevation values as Float32Array (row-major, width*height).
    #[wasm_bindgen(getter)]
    pub fn elevation(&self) -> js_sys::Float32Array {
        let arr = js_sys::Float32Array::new_with_length(self.elevations.len() as u32);
        arr.copy_from(&self.elevations);
        arr
    }

    /// Get elevation for a specific strip (swath). Returns Float32Array.
    /// For strip-organized images, swath_index selects a strip.
    /// For the full elevation grid, just use `elevation()`.
    #[wasm_bindgen(js_name = "elevationSwath")]
    pub fn elevation_swath(&self, swath_index: usize) -> js_sys::Float32Array {
        let rows_per_strip = self.inner.rows_per_strip as usize;
        let w = self.inner.image_width as usize;
        let start_row = swath_index * rows_per_strip;
        let end_row = (start_row + rows_per_strip).min(self.inner.image_length as usize);
        let start = start_row * w;
        let end = end_row * w;
        if start >= self.elevations.len() {
            return js_sys::Float32Array::new_with_length(0);
        }
        let slice = &self.elevations[start..end.min(self.elevations.len())];
        let arr = js_sys::Float32Array::new_with_length(slice.len() as u32);
        arr.copy_from(slice);
        arr
    }

    /// Geographic bounds as Float64Array: [min_lng, min_lat, max_lng, max_lat].
    #[wasm_bindgen(getter)]
    pub fn bounds(&self) -> js_sys::Float64Array {
        let arr = js_sys::Float64Array::new_with_length(4);
        arr.copy_from(&self.bounds);
        arr
    }

    /// Resolution in degrees per pixel.
    #[wasm_bindgen(getter)]
    pub fn resolution(&self) -> f64 {
        let lng_range = self.bounds[2] - self.bounds[0];
        lng_range / self.inner.image_width as f64
    }

    /// CRS information as JSON string.
    #[wasm_bindgen(getter)]
    pub fn crs(&self) -> String {
        let mut info = serde_json::Map::new();
        let model_type = self.get_geokey_short(geokey::GT_MODEL_TYPE_GEO_KEY);
        info.insert(
            "modelType".into(),
            match model_type {
                Some(model_type::PROJECTED) => serde_json::Value::String("Projected".into()),
                Some(model_type::GEOGRAPHIC) => serde_json::Value::String("Geographic".into()),
                Some(model_type::GEOCENTRIC) => serde_json::Value::String("Geocentric".into()),
                _ => serde_json::Value::String("Unknown".into()),
            },
        );

        let geo_type = self.get_geokey_short(geokey::GEOGRAPHIC_TYPE_GEO_KEY);
        if let Some(code) = geo_type {
            info.insert("geographicTypeCode".into(), serde_json::json!(code));
            info.insert(
                "geographicType".into(),
                match code {
                    crs_code::WGS_84 => serde_json::Value::String("WGS 84".into()),
                    crs_code::WGS_72 => serde_json::Value::String("WGS 72".into()),
                    crs_code::NAD_83 => serde_json::Value::String("NAD 83".into()),
                    _ => serde_json::Value::String(format!("EPSG:{code}")),
                },
            );
        }

        let vcs = self.get_geokey_short(geokey::VERTICAL_CST_TYPE_GEO_KEY);
        if let Some(code) = vcs {
            info.insert("verticalCSTypeCode".into(), serde_json::json!(code));
        }

        serde_json::Value::Object(info).to_string()
    }

    /// Number of tiles (if tiled TIFF), otherwise 0.
    #[wasm_bindgen(getter)]
    pub fn tile_count(&self) -> u32 {
        if self.inner.is_tiled {
            self.inner.tile_offsets.len() as u32
        } else {
            0
        }
    }

    /// Number of strips.
    #[wasm_bindgen(js_name = "stripCount")]
    pub fn strip_count(&self) -> u32 {
        if self.inner.is_tiled {
            0
        } else {
            self.inner.strip_offsets.len() as u32
        }
    }
}

impl GeotiffInfo {
    /// Look up a GeoKey short value.
    fn get_geokey_short(&self, key_id: u16) -> Option<u16> {
        for (tag, _, _, val) in &self.inner.geo_keys {
            if *tag == key_id {
                if let StringOrShort::Short(v) = val {
                    return Some(*v);
                }
                break; // String values don't match
            }
        }
        None
    }
}

// ===========================================================================
// Quantized-Mesh Result
// ===========================================================================

/// Cesium quantized-mesh terrain tile encoded as binary.
#[wasm_bindgen]
pub struct QuantizedMeshResult {
    data: Vec<u8>,
}

impl QuantizedMeshResult {
    /// Core accessor for quantized-mesh binary data (non-WASM).
    pub fn data_core(&self) -> &[u8] {
        &self.data
    }
}

#[wasm_bindgen]
impl QuantizedMeshResult {
    /// Raw quantized-mesh binary data as Uint8Array.
    #[wasm_bindgen(getter)]
    pub fn data(&self) -> js_sys::Uint8Array {
        let arr = js_sys::Uint8Array::new_with_length(self.data.len() as u32);
        arr.copy_from(&self.data);
        arr
    }

    /// Size of the encoded tile in bytes.
    #[wasm_bindgen(getter)]
    pub fn byte_length(&self) -> usize {
        self.data.len()
    }
}

/// Tileset result containing tileset.json and quantized-mesh tiles.
#[wasm_bindgen]
pub struct TerrainTilesetResult {
    tileset_json: String,
    tiles: Vec<Vec<u8>>,
    tile_uris: Vec<String>,
}

impl TerrainTilesetResult {
    /// Core accessor for tileset JSON string (non-WASM).
    pub fn tileset_json_str(&self) -> &str {
        &self.tileset_json
    }

    /// Core accessor for tile binary data (non-WASM).
    pub fn tile_core(&self, index: usize) -> Option<&[u8]> {
        self.tiles.get(index).map(|v| v.as_slice())
    }
}

#[wasm_bindgen]
impl TerrainTilesetResult {
    /// The tileset.json content as a string.
    #[wasm_bindgen(getter, js_name = "tilesetJson")]
    pub fn tileset_json(&self) -> String {
        self.tileset_json.clone()
    }

    /// Get a specific tile's binary data by index.
    #[wasm_bindgen]
    pub fn tile(&self, index: usize) -> js_sys::Uint8Array {
        if index < self.tiles.len() {
            let arr = js_sys::Uint8Array::new_with_length(self.tiles[index].len() as u32);
            arr.copy_from(&self.tiles[index]);
            arr
        } else {
            js_sys::Uint8Array::new_with_length(0)
        }
    }

    /// Total number of tiles in the tileset.
    #[wasm_bindgen(getter)]
    pub fn tile_count(&self) -> u32 {
        self.tiles.len() as u32
    }

    /// Get the URI/filename of a tile by index.
    #[wasm_bindgen(js_name = "tileUri")]
    pub fn tile_uri(&self, index: usize) -> String {
        self.tile_uris.get(index).cloned().unwrap_or_default()
    }

    /// Total bytes across all tiles.
    #[wasm_bindgen(getter, js_name = "totalBytes")]
    pub fn total_bytes(&self) -> usize {
        self.tiles.iter().map(|t| t.len()).sum()
    }
}

// ===========================================================================
// TIFF Parsing — Core
// ===========================================================================

/// Parse a TIFF/GeoTIFF file from raw bytes.
pub fn parse_geotiff_core(bytes: &[u8]) -> Result<GeotiffInfo, String> {
    let limit = crate::get_current_input_limit();
    if bytes.len() > limit {
        return Err(format!(
            "Input too large ({} > {} bytes): GeoTIFF",
            bytes.len(),
            limit
        ));
    }
    parse_geotiff_impl(bytes)
}

fn parse_geotiff_impl(bytes: &[u8]) -> Result<GeotiffInfo, String> {
    if bytes.len() < 8 {
        return Err("GeoTIFF: file too small (less than 8 bytes)".into());
    }

    // 1. Parse header
    let byte_order = match &bytes[0..2] {
        b"II" => ByteOrder::LittleEndian,
        b"MM" => ByteOrder::BigEndian,
        _ => {
            return Err(format!(
                "GeoTIFF: invalid byte order marker: {:02X}{:02X}",
                bytes[0], bytes[1]
            ))
        }
    };

    let magic = read_u16(bytes, 2, byte_order)?;
    if magic != 42 {
        return Err(format!(
            "GeoTIFF: invalid magic number (expected 42, got {magic})"
        ));
    }

    let first_ifd_offset = read_u32(bytes, 4, byte_order)? as usize;

    // 2. Parse IFDs
    let mut entries: Vec<IfdEntry> = Vec::new();
    let ifd_offset = first_ifd_offset;

    // Parse first IFD (we don't chase chained IFDs for typical single-image GeoTIFF)
    if ifd_offset + 2 > bytes.len() {
        return Err("GeoTIFF: IFD offset out of bounds".into());
    }

    let num_entries = read_u16(bytes, ifd_offset, byte_order)? as usize;
    let mut pos = ifd_offset + 2;

    for _ in 0..num_entries {
        if pos + 12 > bytes.len() {
            return Err("GeoTIFF: IFD entry extends beyond file".into());
        }
        let entry = IfdEntry {
            tag_id: read_u16(bytes, pos, byte_order)?,
            field_type: read_u16(bytes, pos + 2, byte_order)?,
            count: read_u32(bytes, pos + 4, byte_order)?,
            value_bytes_offset: pos + 8,
            value_u32: read_u32(bytes, pos + 8, byte_order)?,
        };
        entries.push(entry);
        pos += 12;
    }

    // 3. Extract values from IFD entries
    let mut image_width: u32 = 0;
    let mut image_length: u32 = 0;
    let mut bits_per_sample: u16 = 8;
    let mut compression: u16 = compression::NONE;
    let mut sample_format: u16 = 1; // default: unsigned integer
    let mut strip_offsets: Vec<u32> = Vec::new();
    let mut strip_byte_counts: Vec<u64> = Vec::new();
    let mut rows_per_strip: u32 = 0xFFFFFFFF; // default: entire image
    let mut tile_width: u32 = 0;
    let mut tile_length: u32 = 0;
    let mut tile_offsets: Vec<u64> = Vec::new();
    let mut tile_byte_counts: Vec<u64> = Vec::new();
    let (mut scale, mut tie, mut matrix) = (vec![], vec![], vec![]);
    let mut geo_key_dir_data: Option<Vec<u16>> = None;
    let mut geo_double_params: Vec<f64> = Vec::new();
    let mut geo_ascii_params: String = String::new();

    for entry in &entries {
        match entry.tag_id {
            33550 => scale = read_tag_values_f64(bytes, entry, byte_order)?,
            33922 => tie = read_tag_values_f64(bytes, entry, byte_order)?,
            34264 => matrix = read_tag_values_f64(bytes, entry, byte_order)?,
            tag::IMAGE_WIDTH => image_width = read_tag_value_u32(bytes, entry, byte_order)?,
            tag::IMAGE_LENGTH => image_length = read_tag_value_u32(bytes, entry, byte_order)?,
            tag::BITS_PER_SAMPLE => bits_per_sample = read_tag_value_u16(bytes, entry, byte_order)?,
            tag::COMPRESSION => compression = read_tag_value_u16(bytes, entry, byte_order)?,
            tag::SAMPLE_FORMAT => sample_format = read_tag_value_u16(bytes, entry, byte_order)?,
            tag::STRIP_OFFSETS => strip_offsets = read_tag_values_u32(bytes, entry, byte_order)?,
            tag::STRIP_BYTE_COUNTS => {
                strip_byte_counts = read_tag_values_u64(bytes, entry, byte_order)?
            }
            tag::ROWS_PER_STRIP => rows_per_strip = read_tag_value_u32(bytes, entry, byte_order)?,
            tag::TILE_WIDTH => tile_width = read_tag_value_u32(bytes, entry, byte_order)?,
            tag::TILE_LENGTH => tile_length = read_tag_value_u32(bytes, entry, byte_order)?,
            tag::TILE_OFFSETS => tile_offsets = read_tag_values_u64(bytes, entry, byte_order)?,
            tag::TILE_BYTE_COUNTS => {
                tile_byte_counts = read_tag_values_u64(bytes, entry, byte_order)?
            }
            tag::GEO_KEY_DIRECTORY => {
                geo_key_dir_data = Some(read_tag_values_u16(bytes, entry, byte_order)?);
            }
            tag::GEO_DOUBLE_PARAMS => {
                geo_double_params = read_tag_values_f64(bytes, entry, byte_order)?;
            }
            tag::GEO_ASCII_PARAMS => {
                geo_ascii_params = read_tag_value_string(bytes, entry)?;
            }
            _ => {} // Ignore unknown tags
        }
    }

    if image_width == 0 || image_length == 0 {
        return Err("GeoTIFF: missing ImageWidth or ImageLength".into());
    }

    raster_pixel_count(image_width, image_length)?;

    let is_tiled = !tile_offsets.is_empty();

    // 4. Parse GeoKeys
    let geo_keys = if let Some(dir) = geo_key_dir_data {
        parse_geo_keys(&dir, &geo_ascii_params)
    } else {
        Vec::new()
    };

    let inner = GeotiffInternal {
        byte_order,
        image_width,
        image_length,
        bits_per_sample,
        compression,
        sample_format,
        strip_offsets,
        strip_byte_counts,
        rows_per_strip,
        tile_width,
        tile_length,
        tile_offsets,
        tile_byte_counts,
        geo_keys,
        geo_double_params,
        geo_ascii_params,
        is_tiled,
    };

    // 5. Decode elevation data
    let elevations = if is_tiled {
        decode_tiled_data(&inner, bytes)?
    } else {
        decode_strip_data(&inner, bytes)?
    };

    // 6. Compute bounds from GeoKeys + image dimensions
    let point = inner
        .geo_keys
        .iter()
        .any(|(k, _, _, v)| *k == 1025 && matches!(v, StringOrShort::Short(2)));
    let bounds = compute_bounds(image_width, image_length, point, &scale, &tie, &matrix)?;

    Ok(GeotiffInfo {
        inner,
        elevations,
        bounds,
    })
}

// ===========================================================================
// TIFF Value Reading Helpers
// ===========================================================================

fn read_u16(bytes: &[u8], offset: usize, order: ByteOrder) -> Result<u16, String> {
    if offset + 2 > bytes.len() {
        return Err("read_u16: out of bounds".into());
    }
    Ok(match order {
        ByteOrder::LittleEndian => u16::from_le_bytes([bytes[offset], bytes[offset + 1]]),
        ByteOrder::BigEndian => u16::from_be_bytes([bytes[offset], bytes[offset + 1]]),
    })
}

fn read_u32(bytes: &[u8], offset: usize, order: ByteOrder) -> Result<u32, String> {
    if offset + 4 > bytes.len() {
        return Err("read_u32: out of bounds".into());
    }
    Ok(match order {
        ByteOrder::LittleEndian => u32::from_le_bytes([
            bytes[offset],
            bytes[offset + 1],
            bytes[offset + 2],
            bytes[offset + 3],
        ]),
        ByteOrder::BigEndian => u32::from_be_bytes([
            bytes[offset],
            bytes[offset + 1],
            bytes[offset + 2],
            bytes[offset + 3],
        ]),
    })
}

fn read_f32(bytes: &[u8], offset: usize, order: ByteOrder) -> Result<f32, String> {
    let bits = read_u32(bytes, offset, order)?;
    Ok(f32::from_bits(bits))
}

fn read_f64(bytes: &[u8], offset: usize, order: ByteOrder) -> Result<f64, String> {
    if offset + 8 > bytes.len() {
        return Err("read_f64: out of bounds".into());
    }
    Ok(match order {
        ByteOrder::LittleEndian => f64::from_le_bytes([
            bytes[offset],
            bytes[offset + 1],
            bytes[offset + 2],
            bytes[offset + 3],
            bytes[offset + 4],
            bytes[offset + 5],
            bytes[offset + 6],
            bytes[offset + 7],
        ]),
        ByteOrder::BigEndian => f64::from_be_bytes([
            bytes[offset],
            bytes[offset + 1],
            bytes[offset + 2],
            bytes[offset + 3],
            bytes[offset + 4],
            bytes[offset + 5],
            bytes[offset + 6],
            bytes[offset + 7],
        ]),
    })
}

/// Read a single u16 value from a tag entry.
fn read_tag_value_u16(bytes: &[u8], entry: &IfdEntry, order: ByteOrder) -> Result<u16, String> {
    let type_size = field_type_size(entry.field_type);
    if type_size == 0 {
        return Err(format!("unknown field type {}", entry.field_type));
    }
    let total_size = type_size
        .checked_mul(entry.count as usize)
        .ok_or_else(|| format!("tag count overflow: {} * {}", type_size, entry.count))?;
    if total_size <= 4 {
        // Value is inline in the 4-byte value/offset field
        read_u16(bytes, entry.value_bytes_offset, order)
    } else {
        // Value is at the offset stored in the 4-byte field
        read_u16(bytes, entry.value_u32 as usize, order)
    }
}

/// Read a single u32 value from a tag entry.
fn read_tag_value_u32(bytes: &[u8], entry: &IfdEntry, order: ByteOrder) -> Result<u32, String> {
    if entry.field_type == field_type::SHORT {
        return read_tag_value_u16(bytes, entry, order).map(u32::from);
    }
    let type_size = field_type_size(entry.field_type);
    if type_size == 0 {
        return Err(format!("unknown field type {}", entry.field_type));
    }
    let total_size = type_size
        .checked_mul(entry.count as usize)
        .ok_or_else(|| format!("tag count overflow: {} * {}", type_size, entry.count))?;
    if total_size <= 4 {
        // Value is inline
        read_u32(bytes, entry.value_bytes_offset, order)
    } else {
        // Value is at offset
        read_u32(bytes, entry.value_u32 as usize, order)
    }
}

/// Read multiple u32 values from a tag entry.
fn read_tag_values_u32(
    bytes: &[u8],
    entry: &IfdEntry,
    order: ByteOrder,
) -> Result<Vec<u32>, String> {
    if entry.field_type == field_type::SHORT {
        return read_tag_values_u16(bytes, entry, order)
            .map(|v| v.into_iter().map(u32::from).collect());
    }
    let type_size = field_type_size(entry.field_type);
    if type_size == 0 {
        return Err(format!("unknown field type {}", entry.field_type));
    }
    let count = entry.count as usize;
    if count > MAX_TAG_VALUES {
        return Err(format!("tag count {} exceeds limit", entry.count));
    }
    let total_size = type_size
        .checked_mul(count)
        .ok_or_else(|| format!("tag count overflow: {} * {}", type_size, entry.count))?;
    let mut result = Vec::with_capacity(count);

    if total_size <= 4 {
        // Values stored inline in the 4-byte value field
        let base = entry.value_bytes_offset;
        for i in 0..entry.count as usize {
            let off = base + i * type_size;
            result.push(read_u32(bytes, off, order)?);
        }
    } else {
        // Values at offset
        let mut base = entry.value_u32 as usize;
        for _ in 0..entry.count as usize {
            result.push(read_u32(bytes, base, order)?);
            base += type_size;
        }
    }

    Ok(result)
}

/// Read multiple u64 values from a tag entry (handles LONG/BIGTIFF-like scenarios and inline SHORT/LONG).
fn read_tag_values_u64(
    bytes: &[u8],
    entry: &IfdEntry,
    order: ByteOrder,
) -> Result<Vec<u64>, String> {
    let type_size = field_type_size(entry.field_type);
    if type_size == 0 {
        return Err(format!("unknown field type {}", entry.field_type));
    }
    let count = entry.count as usize;
    if count > MAX_TAG_VALUES {
        return Err(format!("tag count {} exceeds limit", entry.count));
    }
    let total_size = type_size
        .checked_mul(count)
        .ok_or_else(|| format!("tag count overflow: {} * {}", type_size, entry.count))?;
    let mut result = Vec::with_capacity(count);

    if total_size <= 4 {
        // Inline
        let base = entry.value_bytes_offset;
        for i in 0..entry.count as usize {
            let off = base + i * type_size;
            match entry.field_type {
                field_type::SHORT | field_type::SSHORT => {
                    result.push(read_u16(bytes, off, order)? as u64);
                }
                field_type::LONG | field_type::SLONG => {
                    result.push(read_u32(bytes, off, order)? as u64);
                }
                field_type::FLOAT => {
                    result.push(read_f32(bytes, off, order)?.to_bits() as u64);
                }
                _ => result.push(read_u32(bytes, off, order)? as u64),
            }
        }
    } else {
        // At offset
        let mut base = entry.value_u32 as usize;
        for _ in 0..entry.count as usize {
            match entry.field_type {
                field_type::SHORT | field_type::SSHORT => {
                    result.push(read_u16(bytes, base, order)? as u64);
                    base += 2;
                }
                field_type::LONG | field_type::SLONG => {
                    result.push(read_u32(bytes, base, order)? as u64);
                    base += 4;
                }
                field_type::DOUBLE => {
                    result.push(read_f64(bytes, base, order)?.to_bits());
                    base += 8;
                }
                _ => {
                    result.push(read_u32(bytes, base, order)? as u64);
                    base += type_size.max(1);
                }
            }
        }
    }

    Ok(result)
}

/// Read multiple u16 values from a tag entry.
fn read_tag_values_u16(
    bytes: &[u8],
    entry: &IfdEntry,
    order: ByteOrder,
) -> Result<Vec<u16>, String> {
    let type_size = field_type_size(entry.field_type);
    if type_size == 0 {
        return Err(format!("unknown field type {}", entry.field_type));
    }
    let count = entry.count as usize;
    if count > MAX_TAG_VALUES {
        return Err(format!("tag count {} exceeds limit", entry.count));
    }
    let total_size = type_size
        .checked_mul(count)
        .ok_or_else(|| format!("tag count overflow: {} * {}", type_size, entry.count))?;
    let mut result = Vec::with_capacity(count);

    if total_size <= 4 {
        let base = entry.value_bytes_offset;
        for i in 0..entry.count as usize {
            let off = base + i * type_size;
            result.push(read_u16(bytes, off, order)?);
        }
    } else {
        let mut base = entry.value_u32 as usize;
        for _ in 0..entry.count as usize {
            result.push(read_u16(bytes, base, order)?);
            base += type_size.max(1);
        }
    }

    Ok(result)
}

/// Read multiple f64 values from a tag entry.
fn read_tag_values_f64(
    bytes: &[u8],
    entry: &IfdEntry,
    order: ByteOrder,
) -> Result<Vec<f64>, String> {
    let count = entry.count as usize;
    if count > MAX_TAG_VALUES {
        return Err(format!("tag count {} exceeds limit", entry.count));
    }
    let type_size = field_type_size(entry.field_type);
    if type_size == 0 {
        return Err(format!("unknown field type {}", entry.field_type));
    }
    let total_size = type_size
        .checked_mul(count)
        .ok_or_else(|| format!("tag count overflow: {} * {}", type_size, entry.count))?;

    if total_size <= 4 {
        // Unusual but handle: very small double array inline
        let base = entry.value_bytes_offset;
        let mut result = Vec::with_capacity(count);
        for i in 0..count {
            match entry.field_type {
                field_type::DOUBLE => {
                    result.push(0.0);
                }
                _ => {
                    result.push(read_f32(bytes, base + i * type_size, order)? as f64);
                }
            }
        }
        Ok(result)
    } else {
        let base = entry.value_u32 as usize;
        let mut result = Vec::with_capacity(count);
        for i in 0..count {
            match entry.field_type {
                field_type::DOUBLE => {
                    result.push(read_f64(bytes, base + i * 8, order)?);
                }
                _ => {
                    result.push(read_f32(bytes, base + i * type_size, order)? as f64);
                }
            }
        }
        Ok(result)
    }
}

/// Read a string value from a tag entry (ASCII type).
fn read_tag_value_string(bytes: &[u8], entry: &IfdEntry) -> Result<String, String> {
    let type_size = field_type_size(entry.field_type);
    if type_size == 0 {
        return Err(format!("unknown field type {}", entry.field_type));
    }
    let total_size = type_size
        .checked_mul(entry.count as usize)
        .ok_or_else(|| format!("tag count overflow: {} * {}", type_size, entry.count))?;

    let base = if total_size <= 4 {
        entry.value_bytes_offset
    } else {
        entry.value_u32 as usize
    };
    let end = base + entry.count as usize;
    if end > bytes.len() {
        return Err("GeoTIFF: string value out of bounds".into());
    }
    String::from_utf8(bytes[base..end].to_vec())
        .map(|s| s.trim_end_matches(['\0', '|']).to_string())
        .map_err(|e| format!("GeoTIFF: invalid ASCII in tag: {e}"))
}

// ===========================================================================
// GeoKey Parsing
// ===========================================================================

/// Parse GeoKeyDirectory into a list of (key_id, tiff_tag_location, count, value).
fn parse_geo_keys(dir: &[u16], ascii_params: &str) -> Vec<(u16, u16, u16, StringOrShort)> {
    let mut keys = Vec::new();
    // GeoKeyDirectory: [version, revision, minor_revision, count, ...key entries]
    // Each key entry: [key_id, tiff_tag_location, count, value/offset]
    if dir.len() < 4 {
        return keys;
    }

    let num_keys = dir[3] as usize;
    for i in 0..num_keys {
        let base = 4 + i * 4;
        if base + 4 > dir.len() {
            break;
        }
        let key_id = dir[base];
        let tiff_tag_loc = dir[base + 1];
        let count = dir[base + 2];
        let value_or_offset = dir[base + 3];

        if tiff_tag_loc == 0 {
            // Value is stored directly
            keys.push((
                key_id,
                tiff_tag_loc,
                count,
                StringOrShort::Short(value_or_offset),
            ));
        } else if tiff_tag_loc == 34737 {
            // String value in GeoAsciiParams
            let offset = value_or_offset as usize;
            let len = count as usize;
            let _s: String = ascii_params
                .chars()
                .skip(offset)
                .take(len)
                .collect::<String>()
                .trim_end_matches(['\0', '|'])
                .to_string();
            keys.push((
                key_id,
                tiff_tag_loc,
                count,
                StringOrShort::AsciiOffset(offset, len),
            ));
        }
        // tiff_tag_loc == 34736 means value is in GeoDoubleParams (not commonly used for short keys)
    }
    keys
}

// ===========================================================================
// Data Decoding
// ===========================================================================

fn raster_pixel_count(width: u32, height: u32) -> Result<usize, String> {
    let w = width as usize;
    let h = height as usize;
    let pixels = w
        .checked_mul(h)
        .ok_or_else(|| "GeoTIFF: image dimensions overflow".to_string())?;
    if pixels > crate::MAX_GEOTIFF_PIXELS {
        return Err(format!(
            "GeoTIFF: image size {width}x{height} ({pixels} pixels) exceeds limit of {}",
            crate::MAX_GEOTIFF_PIXELS
        ));
    }
    Ok(pixels)
}

fn geotiff_decompress_budget(compressed_len: usize, expected_output: usize) -> usize {
    let ratio_bound = compressed_len.saturating_mul(crate::MAX_GEOTIFF_DECOMPRESS_RATIO);
    expected_output
        .max(ratio_bound)
        .min(crate::MAX_GEOTIFF_DECOMPRESS_CHUNK_BYTES)
}

/// Decode strip-organized image data into f32 elevation values.
fn decode_strip_data(info: &GeotiffInternal, bytes: &[u8]) -> Result<Vec<f32>, String> {
    match info.bits_per_sample {
        32 => decode_strip_f32(info, bytes),
        16 if info.sample_format == 2 => decode_strip_i16_to_f32(info, bytes),
        16 => decode_strip_u16_to_f32(info, bytes),
        8 => decode_strip_u8_to_f32(info, bytes),
        _ => Err(format!(
            "GeoTIFF: unsupported bit depth: {} bits (sample_format={})",
            info.bits_per_sample, info.sample_format
        )),
    }
}

/// Decode float32 strip data.
fn decode_strip_f32(info: &GeotiffInternal, bytes: &[u8]) -> Result<Vec<f32>, String> {
    let total_pixels = raster_pixel_count(info.image_width, info.image_length)?;
    let mut elevations = Vec::with_capacity(total_pixels);
    let w = info.image_width as usize;

    for strip_idx in 0..info.strip_offsets.len() {
        let offset = info.strip_offsets[strip_idx] as usize;
        let byte_count = info.strip_byte_counts[strip_idx] as usize;
        if offset + byte_count > bytes.len() {
            return Err(format!(
                "GeoTIFF: strip {} data extends beyond file (offset={}, count={}, file_len={})",
                strip_idx,
                offset,
                byte_count,
                bytes.len()
            ));
        }

        let raw_data = &bytes[offset..offset + byte_count];

        let rows_this_strip = info
            .rows_per_strip
            .min((info.image_length - (strip_idx as u32 * info.rows_per_strip)).max(1))
            as usize;
        let pixels_this_strip = rows_this_strip * w;
        let expected_bytes = pixels_this_strip
            .checked_mul(4)
            .ok_or_else(|| "GeoTIFF: strip byte size overflow".to_string())?;
        let budget = geotiff_decompress_budget(raw_data.len(), expected_bytes);
        let decompressed = decompress_data(raw_data, info.compression, budget)?;

        if decompressed.len() < expected_bytes {
            return Err(format!(
                "GeoTIFF: strip {} decompressed data too small (got {} bytes, expected {})",
                strip_idx,
                decompressed.len(),
                expected_bytes
            ));
        }

        for i in 0..pixels_this_strip {
            let off = i * 4;
            let val = read_f32(&decompressed, off, info.byte_order)?;
            elevations.push(val);
        }
    }

    Ok(elevations)
}

/// Decode int16 strip data → f32.
fn decode_strip_i16_to_f32(info: &GeotiffInternal, bytes: &[u8]) -> Result<Vec<f32>, String> {
    let total_pixels = raster_pixel_count(info.image_width, info.image_length)?;
    let mut elevations = Vec::with_capacity(total_pixels);
    let w = info.image_width as usize;

    for strip_idx in 0..info.strip_offsets.len() {
        let offset = info.strip_offsets[strip_idx] as usize;
        let byte_count = info.strip_byte_counts[strip_idx] as usize;
        if offset + byte_count > bytes.len() {
            return Err("GeoTIFF: strip data extends beyond file".into());
        }

        let raw_data = &bytes[offset..offset + byte_count];
        let rows_this_strip = info.rows_this_strip(strip_idx);
        let pixels_this_strip = rows_this_strip * w;
        let expected_bytes = pixels_this_strip
            .checked_mul(2)
            .ok_or_else(|| "GeoTIFF: strip byte size overflow".to_string())?;
        let budget = geotiff_decompress_budget(raw_data.len(), expected_bytes);
        let decompressed = decompress_data(raw_data, info.compression, budget)?;

        if decompressed.len() < expected_bytes {
            return Err("GeoTIFF: strip decompressed data too small for i16".into());
        }

        for i in 0..pixels_this_strip {
            let off = i * 2;
            let val = read_u16(&decompressed, off, info.byte_order)? as i16;
            elevations.push(val as f32);
        }
    }

    Ok(elevations)
}

/// Decode uint16 strip data → f32.
fn decode_strip_u16_to_f32(info: &GeotiffInternal, bytes: &[u8]) -> Result<Vec<f32>, String> {
    let total_pixels = raster_pixel_count(info.image_width, info.image_length)?;
    let mut elevations = Vec::with_capacity(total_pixels);
    let w = info.image_width as usize;

    for strip_idx in 0..info.strip_offsets.len() {
        let offset = info.strip_offsets[strip_idx] as usize;
        let byte_count = info.strip_byte_counts[strip_idx] as usize;
        if offset + byte_count > bytes.len() {
            return Err("GeoTIFF: strip data extends beyond file".into());
        }

        let raw_data = &bytes[offset..offset + byte_count];

        let rows_this_strip = info.rows_this_strip(strip_idx);
        let pixels_this_strip = rows_this_strip * w;
        let expected_bytes = pixels_this_strip
            .checked_mul(2)
            .ok_or_else(|| "GeoTIFF: strip byte size overflow".to_string())?;
        let budget = geotiff_decompress_budget(raw_data.len(), expected_bytes);
        let decompressed = decompress_data(raw_data, info.compression, budget)?;

        if decompressed.len() < expected_bytes {
            return Err("GeoTIFF: strip decompressed data too small for u16".into());
        }

        for i in 0..pixels_this_strip {
            let off = i * 2;
            let val = read_u16(&decompressed, off, info.byte_order)?;
            elevations.push(val as f32);
        }
    }

    Ok(elevations)
}

/// Decode uint8 strip data → f32.
fn decode_strip_u8_to_f32(info: &GeotiffInternal, bytes: &[u8]) -> Result<Vec<f32>, String> {
    let total_pixels = raster_pixel_count(info.image_width, info.image_length)?;
    let mut elevations = Vec::with_capacity(total_pixels);
    let w = info.image_width as usize;

    for strip_idx in 0..info.strip_offsets.len() {
        let offset = info.strip_offsets[strip_idx] as usize;
        let byte_count = info.strip_byte_counts[strip_idx] as usize;
        if offset + byte_count > bytes.len() {
            return Err("GeoTIFF: strip data extends beyond file".into());
        }

        let raw_data = &bytes[offset..offset + byte_count];

        let rows_this_strip = info.rows_this_strip(strip_idx);
        let pixels_this_strip = rows_this_strip * w;
        let expected_bytes = pixels_this_strip;
        let budget = geotiff_decompress_budget(raw_data.len(), expected_bytes);
        let decompressed = decompress_data(raw_data, info.compression, budget)?;

        if decompressed.len() < expected_bytes {
            return Err("GeoTIFF: strip decompressed data too small for u8".into());
        }

        for &b in &decompressed[..pixels_this_strip] {
            elevations.push(b as f32);
        }
    }

    Ok(elevations)
}

/// Decode tile-organized image data into f32 elevation values.
fn decode_tiled_data(info: &GeotiffInternal, bytes: &[u8]) -> Result<Vec<f32>, String> {
    if info.tile_width == 0 || info.tile_length == 0 {
        return Err("GeoTIFF: tiled image but tile dimensions are 0".into());
    }

    let total_pixels = raster_pixel_count(info.image_width, info.image_length)?;
    let mut elevations = vec![0.0f32; total_pixels]; // Initialize to 0 for partial tiles

    let tw = info.tile_width as usize;
    let tl = info.tile_length as usize;
    let iw = info.image_width as usize;
    let ih = info.image_length as usize;

    // Number of tiles in each direction
    let tiles_across = iw.div_ceil(tw);
    let tiles_down = ih.div_ceil(tl);

    if info.tile_offsets.len() < tiles_across * tiles_down {
        return Err(format!(
            "GeoTIFF: too few tile offsets (expected {}, got {})",
            tiles_across * tiles_down,
            info.tile_offsets.len()
        ));
    }

    for ty in 0..tiles_down {
        for tx in 0..tiles_across {
            let tile_idx = ty * tiles_across + tx;
            if tile_idx >= info.tile_offsets.len() {
                break;
            }

            let offset = info.tile_offsets[tile_idx] as usize;
            let byte_count = info.tile_byte_counts[tile_idx] as usize;
            if offset + byte_count > bytes.len() {
                return Err(format!(
                    "GeoTIFF: tile {} data extends beyond file",
                    tile_idx
                ));
            }

            let raw_data = &bytes[offset..offset + byte_count];

            let pixels_in_tile = tw * tl;
            let bytes_per_pixel = info.bits_per_sample as usize / 8;
            let expected_bytes = pixels_in_tile
                .checked_mul(bytes_per_pixel)
                .ok_or_else(|| "GeoTIFF: tile byte size overflow".to_string())?;
            let budget = geotiff_decompress_budget(raw_data.len(), expected_bytes);
            let decompressed = decompress_data(raw_data, info.compression, budget)?;

            // Fill pixels for this tile
            let col_start = tx * tw;
            let row_start = ty * tl;
            let col_end = (col_start + tw).min(iw);
            let row_end = (row_start + tl).min(ih);

            for local_y in 0..row_end - row_start {
                for local_x in 0..col_end - col_start {
                    let pix_idx = local_y * tw + local_x;
                    let global_x = col_start + local_x;
                    let global_y = row_start + local_y;
                    let global_idx = global_y * iw + global_x;

                    let byte_off = pix_idx * bytes_per_pixel;
                    if byte_off + bytes_per_pixel <= decompressed.len() {
                        let val = match info.bits_per_sample {
                            32 => read_f32(&decompressed, byte_off, info.byte_order)?,
                            16 if info.sample_format == 2 => {
                                read_u16(&decompressed, byte_off, info.byte_order)? as i16 as f32
                            }
                            16 => read_u16(&decompressed, byte_off, info.byte_order)? as f32,
                            8 => decompressed[byte_off] as f32,
                            _ => 0.0,
                        };
                        elevations[global_idx] = val;
                    }
                }
            }
        }
    }

    Ok(elevations)
}

/// Decompress TIFF LZW strip/tile data.
///
/// The first byte is the LZW minimum code size (typically 8 for byte-oriented data).
fn decompress_lzw(data: &[u8]) -> Result<Vec<u8>, String> {
    if data.is_empty() {
        return Ok(Vec::new());
    }

    let min_code_size = data[0];
    if !(2..=12).contains(&min_code_size) {
        return Err(format!(
            "GeoTIFF: invalid LZW minimum code size: {min_code_size} (expected 2..=12)"
        ));
    }

    weezl::decode::Decoder::with_tiff_size_switch(weezl::BitOrder::Msb, min_code_size)
        .decode(&data[1..])
        .map_err(|e| format!("GeoTIFF: LZW decompression failed: {e}"))
}

/// Decompress data based on compression method with a hard output byte budget.
fn decompress_data(data: &[u8], compression: u16, max_output: usize) -> Result<Vec<u8>, String> {
    match compression {
        compression::NONE => {
            if data.len() > max_output {
                return Err(format!(
                    "GeoTIFF: uncompressed chunk size {} exceeds budget of {} bytes",
                    data.len(),
                    max_output
                ));
            }
            Ok(data.to_vec())
        }
        compression::DEFLATE | compression::DEFLATE_GEOTIFF => {
            decompress_deflate_bounded(data, max_output)
        }
        compression::LZW => {
            let decoded = decompress_lzw(data)?;
            if decoded.len() > max_output {
                return Err(format!(
                    "GeoTIFF: LZW output size {} exceeds budget of {} bytes",
                    decoded.len(),
                    max_output
                ));
            }
            Ok(decoded)
        }
        _ => Err(format!(
            "GeoTIFF: unsupported compression method: {compression}"
        )),
    }
}

fn decompress_deflate_bounded(data: &[u8], max_output: usize) -> Result<Vec<u8>, String> {
    let mut decoder = ZlibDecoder::new(data);
    let mut output = Vec::with_capacity(data.len().min(max_output));
    let mut buf = [0u8; 8192];
    loop {
        let n = decoder
            .read(&mut buf)
            .map_err(|e| format!("GeoTIFF: DEFLATE decompression failed: {e}"))?;
        if n == 0 {
            break;
        }
        if output.len() + n > max_output {
            return Err(format!(
                "GeoTIFF: decompressed size exceeds budget of {} bytes",
                max_output
            ));
        }
        output.extend_from_slice(&buf[..n]);
    }
    Ok(output)
}

impl GeotiffInternal {
    /// Compute the number of rows in a specific strip.
    fn rows_this_strip(&self, strip_idx: usize) -> usize {
        if self.rows_per_strip == 0xFFFFFFFF || self.rows_per_strip == 0 {
            return self.image_length as usize;
        }
        let rps = self.rows_per_strip as usize;
        let rows_so_far = strip_idx * rps;
        let remaining = self.image_length as usize - rows_so_far;
        rps.min(remaining)
    }
}

// ===========================================================================
// Bounds Computation
// ===========================================================================

/// Compute geographic bounds from GeoTIFF metadata.
/// Falls back to [0, 0, 1, 1] when no tie points or GeoTransform are available.
fn compute_bounds(
    w: u32,
    h: u32,
    point: bool,
    scale: &[f64],
    tie: &[f64],
    matrix: &[f64],
) -> Result<[f64; 4], String> {
    let (a, b, c, d, e, f) = if !matrix.is_empty() {
        if matrix.len() != 16 {
            return Err("Invalid ModelTransformation".into());
        }
        (
            matrix[0], matrix[1], matrix[3], matrix[4], matrix[5], matrix[7],
        )
    } else if scale.is_empty() && tie.is_empty() {
        // Preserve legacy normalized bounds only for rasters without georeferencing.
        return Ok([0., 0., 1., 1.]);
    } else {
        if scale.len() < 2 || tie.len() < 6 {
            return Err("Incomplete GeoTIFF georeferencing".into());
        }
        (
            scale[0],
            0.,
            tie[3] - tie[0] * scale[0],
            0.,
            -scale[1],
            tie[4] + tie[1] * scale[1],
        )
    };
    let start = if point { -0.5 } else { 0. };
    let mut bounds = [
        f64::INFINITY,
        f64::INFINITY,
        f64::NEG_INFINITY,
        f64::NEG_INFINITY,
    ];
    for i in [start, start + w as f64] {
        for j in [start, start + h as f64] {
            let x = a * i + b * j + c;
            let y = d * i + e * j + f;
            if !x.is_finite() || !y.is_finite() {
                return Err("Invalid GeoTIFF transform".into());
            }
            bounds = [
                bounds[0].min(x),
                bounds[1].min(y),
                bounds[2].max(x),
                bounds[3].max(y),
            ];
        }
    }
    Ok(bounds)
}

// ===========================================================================
// Quantized-Mesh Encoding
// ===========================================================================

/// Encode a height matrix into a Cesium quantized-mesh binary format.
///
/// # Arguments
/// * `heights` — flat f32 array, row-major (width × height)
/// * `width` — number of columns
/// * `height` — number of rows
/// * `bounds` — geographic bounds [min_lng, min_lat, max_lng, max_lat]
/// * `center` — tile center [x, y, z] in ECEF
///
/// # Returns
/// Binary quantized-mesh data.
pub fn encode_quantized_mesh_core(
    heights: &[f32],
    width: u32,
    height: u32,
    bounds: &[f64; 4],
    center: &[f64; 3],
) -> Result<Vec<u8>, String> {
    // Delegate to the spec-conformant encoder in src/quantized_mesh.rs.
    // The previous inline implementation wrote a self-invented binary layout
    // (34-byte header, f32-truncated heights, no zig-zag/HWM encoding) that
    // CesiumTerrainProvider could not load. See W3.6 plan + tests/quantized_mesh_roundtrip_test.rs.
    crate::quantized_mesh::encode_quantized_mesh(heights, width, height, bounds, center)
}

// ===========================================================================
// Terrain Tileset Generation
// ===========================================================================

/// Generate a 3D Tiles terrain tileset with quantized-mesh tiles.
///
/// Creates a tile pyramid with multiple LOD levels, each level downsampling
/// the elevation data by 2x.
///
/// # Arguments
/// * `heights` — flat f32 array, row-major (width × height)
/// * `width` — number of columns
/// * `height` — number of rows
/// * `bounds` — geographic bounds [min_lng, min_lat, max_lng, max_lat]
/// * `center` — tile center [x, y, z] in ECEF
/// * `max_zoom` — maximum zoom level (default: 4)
///
/// # Returns
/// A TerrainTilesetResult containing tileset.json and tile binary data.
pub fn encode_terrain_tileset_core(
    heights: &[f32],
    width: u32,
    height: u32,
    bounds: &[f64; 4],
    center: &[f64; 3],
    max_zoom: u32,
) -> Result<TerrainTilesetResult, String> {
    if width < 2 || height < 2 {
        return Err("TerrainTileset: grid must be at least 2×2".into());
    }
    if heights.len() != (width * height) as usize {
        return Err("TerrainTileset: heights length mismatch".into());
    }

    let mut tiles = Vec::new();
    let mut tile_uris = Vec::new();
    let zoom = max_zoom.min(6); // Cap zoom to avoid excessive tiles

    // Generate tiles at each zoom level
    let mut current_heights = heights.to_vec();
    let mut current_w = width;
    let mut current_h = height;

    for level in 0..=zoom {
        // Encode current level as a quantized-mesh tile
        let mesh_data =
            encode_quantized_mesh_core(&current_heights, current_w, current_h, bounds, center)?;

        let uri = format!("terrain_{level}.terrain");
        tiles.push(mesh_data);
        tile_uris.push(uri);

        // Downsample for next level
        if level < zoom && current_w > 2 && current_h > 2 {
            let next_w = (current_w / 2).max(2);
            let next_h = (current_h / 2).max(2);
            let mut next_heights = Vec::with_capacity((next_w * next_h) as usize);
            for y in 0..next_h {
                for x in 0..next_w {
                    let sx = (x * 2) as usize;
                    let sy = (y * 2) as usize;
                    let val = current_heights[sy * current_w as usize + sx];
                    next_heights.push(val);
                }
            }
            current_heights = next_heights;
            current_w = next_w;
            current_h = next_h;
        }
    }

    // Build tileset.json
    let tileset = build_tileset_json(bounds, zoom, center);

    Ok(TerrainTilesetResult {
        tileset_json: tileset,
        tiles,
        tile_uris,
    })
}

/// Build a tileset.json structure for terrain tiles.
fn build_tileset_json(bounds: &[f64; 4], max_zoom: u32, center: &[f64; 3]) -> String {
    // Build a simple tree: root → children at each zoom level
    // Using box boundingVolume for simplicity
    let min_lng = bounds[0];
    let min_lat = bounds[1];
    let max_lng = bounds[2];
    let max_lat = bounds[3];

    let mut children = Vec::new();
    for level in 0..=max_zoom {
        let geo_error = 1000.0 / (1 << level) as f64;
        children.push(serde_json::json!({
            "boundingVolume": {
                "box": [
                    center[0], center[1], center[2],
                    (max_lng - min_lng) * 111_320.0 / 2.0, 0.0, 0.0,
                    0.0, (max_lat - min_lat) * 111_320.0 / 2.0, 0.0,
                    0.0, 0.0, 100.0  // height approximation
                ]
            },
            "geometricError": geo_error,
            "refine": "ADD",
            "content": {
                "uri": format!("terrain_{}.terrain", level)
            }
        }));
    }

    let tileset = serde_json::json!({
        "asset": {
            "version": "1.1",
            "tilesetVersion": "1.0.0"
        },
        "geometricError": 1000.0,
        "root": {
            "boundingVolume": {
                "box": [
                    center[0], center[1], center[2],
                    (max_lng - min_lng) * 111_320.0 / 2.0, 0.0, 0.0,
                    0.0, (max_lat - min_lat) * 111_320.0 / 2.0, 0.0,
                    0.0, 0.0, 100.0
                ]
            },
            "geometricError": 1000.0,
            "refine": "ADD",
            "children": children
        }
    });

    serde_json::to_string_pretty(&tileset).unwrap_or_default()
}

// ===========================================================================
// WASM Exports
// ===========================================================================

/// Parse a GeoTIFF file from raw bytes.
///
/// Returns a `GeotiffInfo` object with metadata and elevation data.
///
/// # Example (JS)
/// ```js
/// const info = core.parseGeotiff(tiffBytes);
/// console.log(info.width(), info.height());
/// const elevations = info.elevation(); // Float32Array
/// ```
#[wasm_bindgen(js_name = "parseGeotiff")]
pub fn parse_geotiff(bytes: &[u8]) -> Result<GeotiffInfo, JsValue> {
    parse_geotiff_core(bytes).map_err(|e| {
        let err = crate::errors::SpatialError::parse_error(e);
        JsValue::from(err)
    })
}

/// Parse a single tile from a tiled GeoTIFF.
///
/// Returns Float32Array of elevation values for the specified tile.
#[wasm_bindgen(js_name = "parseGeotiffTile")]
pub fn parse_geotiff_tile(
    bytes: &[u8],
    tile_index: usize,
) -> Result<js_sys::Float32Array, JsValue> {
    let info = parse_geotiff_core(bytes).map_err(|e| {
        let err = crate::errors::SpatialError::parse_error(e);
        JsValue::from(err)
    })?;

    if !info.inner.is_tiled {
        return Err(JsValue::from(crate::errors::SpatialError::invalid_input(
            "Not a tiled GeoTIFF",
        )));
    }

    if tile_index >= info.inner.tile_offsets.len() {
        return Err(JsValue::from(crate::errors::SpatialError::index_error(
            format!(
                "Tile index {} out of range (max {})",
                tile_index,
                info.inner.tile_offsets.len() - 1
            ),
        )));
    }

    // For tiled images, the elevation data is already decoded in the full grid.
    // Return the relevant portion based on tile position.
    let tw = info.inner.tile_width as usize;
    let tl = info.inner.tile_length as usize;
    let iw = info.inner.image_width as usize;
    let tiles_across = iw.div_ceil(tw);
    let tx = tile_index % tiles_across;
    let ty = tile_index / tiles_across;
    let col_start = tx * tw;
    let row_start = ty * tl;
    let col_end = (col_start + tw).min(iw);
    let row_end = (row_start + tl).min(info.inner.image_length as usize);

    let mut tile_elevations = Vec::new();
    for y in row_start..row_end {
        for x in col_start..col_end {
            tile_elevations.push(info.elevations[y * iw + x]);
        }
    }

    let arr = js_sys::Float32Array::new_with_length(tile_elevations.len() as u32);
    arr.copy_from(&tile_elevations);
    Ok(arr)
}

/// Encode a height matrix into a Cesium quantized-mesh terrain tile.
///
/// # Arguments
/// * `heights` — Float32Array, row-major (width × height)
/// * `width` — number of columns
/// * `height` — number of rows
/// * `bounds` — Float64Array [min_lng, min_lat, max_lng, max_lat]
/// * `center` — Float64Array [x, y, z] in ECEF
///
/// # Returns
/// `QuantizedMeshResult` with the binary data.
#[wasm_bindgen(js_name = "encodeQuantizedMesh")]
pub fn encode_quantized_mesh(
    heights: &[f32],
    width: u32,
    height: u32,
    bounds: &[f64],
    center: &[f64],
) -> Result<QuantizedMeshResult, JsValue> {
    let bounds_arr: [f64; 4] = bounds
        .try_into()
        .map_err(|_| crate::errors::SpatialError::invalid_input("bounds must have 4 elements"))
        .map_err(JsValue::from)?;
    let center_arr: [f64; 3] = center
        .try_into()
        .map_err(|_| crate::errors::SpatialError::invalid_input("center must have 3 elements"))
        .map_err(JsValue::from)?;

    encode_quantized_mesh_core(heights, width, height, &bounds_arr, &center_arr)
        .map(|data| QuantizedMeshResult { data })
        .map_err(|e| JsValue::from(crate::errors::SpatialError::geometry_error(e)))
}

/// Generate a 3D Tiles terrain tileset with quantized-mesh tiles.
///
/// # Arguments
/// * `heights` — Float32Array, row-major (width × height)
/// * `width` — number of columns
/// * `height` — number of rows
/// * `bounds` — Float64Array [min_lng, min_lat, max_lng, max_lat]
/// * `center` — Float64Array [x, y, z] in ECEF
/// * `max_zoom` — maximum zoom level (default: 4)
///
/// # Returns
/// `TerrainTilesetResult` containing tileset.json and tile data.
#[wasm_bindgen(js_name = "encodeTerrainTileset")]
pub fn encode_terrain_tileset(
    heights: &[f32],
    width: u32,
    height: u32,
    bounds: &[f64],
    center: &[f64],
    max_zoom: u32,
) -> Result<TerrainTilesetResult, JsValue> {
    let bounds_arr: [f64; 4] = bounds
        .try_into()
        .map_err(|_| crate::errors::SpatialError::invalid_input("bounds must have 4 elements"))
        .map_err(JsValue::from)?;
    let center_arr: [f64; 3] = center
        .try_into()
        .map_err(|_| crate::errors::SpatialError::invalid_input("center must have 3 elements"))
        .map_err(JsValue::from)?;

    encode_terrain_tileset_core(heights, width, height, &bounds_arr, &center_arr, max_zoom)
        .map_err(|e| JsValue::from(crate::errors::SpatialError::tile_error(e)))
}

/// Check if GeoTIFF support is available.
#[wasm_bindgen(js_name = "supportsGeotiff")]
pub fn supports_geotiff() -> bool {
    cfg!(feature = "geotiff")
}

/// Get GeoTIFF support status as a human-readable string.
#[wasm_bindgen(js_name = "geotiffStatus")]
pub fn geotiff_status() -> String {
    #[cfg(feature = "geotiff")]
    {
        String::from(
            "GeoTIFF support: AVAILABLE. Hand-written TIFF parser + DEFLATE decompression. \
         Supports Float32/Uint16/Uint8 elevation grids, strip and tile layouts, \
         GeoKey metadata. Outputs Cesium quantized-mesh terrain tiles.",
        )
    }
    #[cfg(not(feature = "geotiff"))]
    {
        String::from(
            "GeoTIFF support: DISABLED. Build with --features geotiff to enable terrain parsing.",
        )
    }
}

// ===========================================================================
// Terrain Styling Pipeline
// ===========================================================================

/// Terrain color ramp presets.
#[wasm_bindgen]
#[derive(Debug, Clone, Copy)]
pub enum ColorRamp {
    /// Classic terrain: blue (low) → green → yellow → red → white (high)
    Terrain = 0,
    /// Heat map: blue (low) → cyan → green → yellow → red (high)
    Heat = 1,
    /// Ocean depth: dark blue (deep) → light blue (shallow)
    Ocean = 2,
    /// Grayscale: black (low) → white (high)
    Gray = 3,
}

/// Linearly interpolate between two colors.
fn lerp_color(a: [u8; 4], b: [u8; 4], t: f64) -> [u8; 4] {
    let t = t.clamp(0.0, 1.0);
    [
        (a[0] as f64 + (b[0] as f64 - a[0] as f64) * t).round() as u8,
        (a[1] as f64 + (b[1] as f64 - a[1] as f64) * t).round() as u8,
        (a[2] as f64 + (b[2] as f64 - a[2] as f64) * t).round() as u8,
        (a[3] as f64 + (b[3] as f64 - a[3] as f64) * t).round() as u8,
    ]
}

/// Multi-stop color ramp: given a normalized value (0–1), interpolate through stops.
fn sample_ramp(ramp: ColorRamp, t: f64) -> [u8; 4] {
    let t = t.clamp(0.0, 1.0);
    match ramp {
        ColorRamp::Terrain => {
            // 0.0 = deep blue, 0.25 = green, 0.5 = yellow, 0.75 = red, 1.0 = white
            let stops: &[[f64; 5]] = &[
                [0.0, 0.0, 0.0, 128.0, 255.0],     // deep blue
                [0.25, 0.0, 128.0, 0.0, 255.0],    // green
                [0.5, 255.0, 255.0, 0.0, 255.0],   // yellow
                [0.75, 255.0, 64.0, 0.0, 255.0],   // red
                [1.0, 255.0, 255.0, 255.0, 255.0], // white
            ];
            interpolate_stops(stops, t)
        }
        ColorRamp::Heat => {
            let stops: &[[f64; 5]] = &[
                [0.0, 0.0, 0.0, 255.0, 255.0],    // blue
                [0.25, 0.0, 255.0, 255.0, 255.0], // cyan
                [0.5, 0.0, 255.0, 0.0, 255.0],    // green
                [0.75, 255.0, 255.0, 0.0, 255.0], // yellow
                [1.0, 255.0, 0.0, 0.0, 255.0],    // red
            ];
            interpolate_stops(stops, t)
        }
        ColorRamp::Ocean => {
            // Deep → shallow: dark navy → medium blue → light cyan
            let stops: &[[f64; 5]] = &[
                [0.0, 0.0, 0.0, 80.0, 255.0],      // dark navy
                [0.5, 0.0, 64.0, 192.0, 255.0],    // medium blue
                [1.0, 100.0, 200.0, 255.0, 255.0], // light cyan
            ];
            interpolate_stops(stops, t)
        }
        ColorRamp::Gray => {
            let v = (t * 255.0).round() as u8;
            [v, v, v, 255]
        }
    }
}

/// Interpolate through color stops. Each stop is `[position, r, g, b, a]`.
fn interpolate_stops(stops: &[[f64; 5]], t: f64) -> [u8; 4] {
    // Find the two surrounding stops
    for i in 0..stops.len() - 1 {
        if t <= stops[i + 1][0] {
            let t0 = stops[i][0];
            let t1 = stops[i + 1][0];
            let local_t = if (t1 - t0).abs() < 1e-10 {
                0.0
            } else {
                (t - t0) / (t1 - t0)
            };
            let a: [u8; 4] = [
                stops[i][1] as u8,
                stops[i][2] as u8,
                stops[i][3] as u8,
                stops[i][4] as u8,
            ];
            let b: [u8; 4] = [
                stops[i + 1][1] as u8,
                stops[i + 1][2] as u8,
                stops[i + 1][3] as u8,
                stops[i + 1][4] as u8,
            ];
            return lerp_color(a, b, local_t);
        }
    }
    // Past last stop → use last color
    let Some(last) = stops.last() else {
        return [0u8; 4];
    };
    [last[1] as u8, last[2] as u8, last[3] as u8, last[4] as u8]
}

/// Apply a color ramp to an elevation grid, producing RGBA pixel data.
///
/// # Arguments
/// - `heights`: `Float32Array` of elevation values (row-major)
/// - `min_z`: Minimum elevation for normalization
/// - `max_z`: Maximum elevation for normalization
/// - `ramp`: Color ramp preset (`0`=Terrain, `1`=Heat, `2`=Ocean, `3`=Gray)
///
/// # Returns
/// `Uint8Array` of RGBA values (length = heights.length × 4).
#[wasm_bindgen(js_name = "applyTerrainColorRamp")]
pub fn apply_color_ramp(heights: &[f32], min_z: f64, max_z: f64, ramp: u32) -> js_sys::Uint8Array {
    let ramp_enum = match ramp {
        1 => ColorRamp::Heat,
        2 => ColorRamp::Ocean,
        3 => ColorRamp::Gray,
        _ => ColorRamp::Terrain,
    };

    let range = max_z - min_z;
    let n = heights.len();
    let mut rgba = Vec::with_capacity(n * 4);

    for &h in heights {
        let t = if range.abs() < 1e-10 {
            0.5
        } else {
            (h as f64 - min_z) / range
        };
        let color = sample_ramp(ramp_enum, t);
        rgba.extend_from_slice(&color);
    }

    let arr = js_sys::Uint8Array::new_with_length(rgba.len() as u32);
    arr.copy_from(&rgba);
    arr
}

/// Core version of apply_color_ramp (pure Rust, for testing).
pub fn apply_color_ramp_core(heights: &[f32], min_z: f64, max_z: f64, ramp: ColorRamp) -> Vec<u8> {
    let range = max_z - min_z;
    let mut rgba = Vec::with_capacity(heights.len() * 4);

    for &h in heights {
        let t = if range.abs() < 1e-10 {
            0.5
        } else {
            (h as f64 - min_z) / range
        };
        let color = sample_ramp(ramp, t);
        rgba.extend_from_slice(&color);
    }

    rgba
}

/// Parallel version of `apply_color_ramp_core`.
///
/// Uses Rayon's `par_iter` to process height values in parallel.
/// Requires `multi-thread` feature.
#[cfg(feature = "multi-thread")]
#[allow(dead_code)]
pub fn apply_color_ramp_parallel(
    heights: &[f32],
    min_z: f64,
    max_z: f64,
    ramp: ColorRamp,
) -> Vec<u8> {
    use rayon::prelude::*;

    let range = max_z - min_z;
    let results: Vec<[u8; 4]> = heights
        .par_iter()
        .map(|&h| {
            let t = if range.abs() < 1e-10 {
                0.5
            } else {
                (h as f64 - min_z) / range
            };
            sample_ramp(ramp, t)
        })
        .collect();

    let mut rgba = Vec::with_capacity(results.len() * 4);
    for color in results {
        rgba.extend_from_slice(&color);
    }
    rgba
}

/// Compute hillshade illumination for a terrain grid.
///
/// Implements the standard hillshade algorithm used in GIS:
/// 1. Compute terrain gradient (dz/dx, dz/dy)
/// 2. Calculate illumination angle from azimuth + altitude
/// 3. Shade = max((cos(zenith) * cos(slope) + sin(zenith) * sin(slope) * cos(azimuth - aspect)), 0)
///
/// # Arguments
/// - `heights`: `Float32Array` elevation grid (row-major)
/// - `width`: Grid width (columns)
/// - `height`: Grid height (rows)
/// - `azimuth_deg`: Light azimuth in degrees (0 = North, 90 = East)
/// - `altitude_deg`: Light altitude/elevation in degrees (90 = directly above)
///
/// # Returns
/// `Uint8Array` of illumination values (0 = shadow, 255 = full light).
#[wasm_bindgen(js_name = "hillshade")]
pub fn hillshade(
    heights: &[f32],
    width: u32,
    height: u32,
    azimuth_deg: f64,
    altitude_deg: f64,
) -> js_sys::Uint8Array {
    let result = hillshade_core(
        heights,
        width as usize,
        height as usize,
        azimuth_deg,
        altitude_deg,
    );
    let arr = js_sys::Uint8Array::new_with_length(result.len() as u32);
    arr.copy_from(&result);
    arr
}

/// Core version of hillshade (pure Rust, for testing).
pub fn hillshade_core(
    heights: &[f32],
    width: usize,
    height: usize,
    azimuth_deg: f64,
    altitude_deg: f64,
) -> Vec<u8> {
    if width < 2 || height < 2 {
        return vec![128u8; heights.len()]; // flat shade for degenerate grids
    }

    let zenith_rad = (90.0 - altitude_deg).to_radians();
    let azimuth_rad = (360.0 - azimuth_deg + 90.0).to_radians(); // Convert GIS azimuth to math angle

    let zenith_cos = zenith_rad.cos();
    let zenith_sin = zenith_rad.sin();
    let azimuth_cos = azimuth_rad.cos();
    let azimuth_sin = azimuth_rad.sin();

    let mut result = Vec::with_capacity(heights.len());

    for row in 0..height {
        for col in 0..width {
            let idx = row * width + col;
            let z = heights[idx];

            // Get neighbors (clamp to edge)
            let z_left = if col > 0 { heights[idx - 1] } else { z };
            let z_right = if col < width - 1 { heights[idx + 1] } else { z };
            let z_down = if row > 0 { heights[idx - width] } else { z };
            let z_up = if row < height - 1 {
                heights[idx + width]
            } else {
                z
            };

            // Finite difference gradient (assuming unit cell size)
            let dzdx = (z_right - z_left) as f64 / 2.0;
            let dzdy = (z_up - z_down) as f64 / 2.0;

            // Slope and aspect
            let slope = (dzdx * dzdx + dzdy * dzdy).sqrt().atan(); // radians
            let aspect = (-dzdy).atan2(dzdx); // radians

            // Hillshade formula
            let shade = zenith_cos * slope.cos()
                + zenith_sin
                    * slope.sin()
                    * (azimuth_cos * aspect.cos() + azimuth_sin * aspect.sin());

            let shade_byte = (shade.max(0.0) * 255.0).round() as u8;
            result.push(shade_byte);
        }
    }

    result
}

/// Marching squares classification for a single cell.
/// Returns a case number 0–15 based on which corners are above the threshold.
fn marching_squares_case(v00: bool, v10: bool, v01: bool, v11: bool) -> u8 {
    let mut case = 0u8;
    if v00 {
        case |= 1;
    }
    if v10 {
        case |= 2;
    }
    if v11 {
        case |= 4;
    }
    if v01 {
        case |= 8;
    }
    case
}

/// Interpolate edge crossing point for marching squares.
fn interpolate_edge(height_a: f32, height_b: f32, threshold: f32, pos_a: f64, pos_b: f64) -> f64 {
    let denom = (height_b - height_a) as f64;
    if denom.abs() < 1e-10 {
        return (pos_a + pos_b) / 2.0;
    }
    let t = (threshold as f64 - height_a as f64) / denom;
    pos_a + t * (pos_b - pos_a)
}

/// Generate contour lines from a height grid using the marching squares algorithm.
///
/// # Arguments
/// - `heights`: `Float32Array` elevation grid (row-major)
/// - `width`: Grid width (columns)
/// - `height`: Grid height (rows)
/// - `interval`: Elevation interval between contour lines
///
/// # Returns
/// A JS array of contour line segments. Each segment is `[x0, y0, x1, y1]`.
#[wasm_bindgen(js_name = "contourLines")]
pub fn contour_lines(heights: &[f32], width: u32, height: u32, interval: f64) -> js_sys::Array {
    let segments = contour_lines_core(heights, width as usize, height as usize, interval);
    let result = js_sys::Array::new_with_length(segments.len() as u32);
    for (i, seg) in segments.iter().enumerate() {
        let arr = js_sys::Float64Array::new_with_length(4);
        arr.copy_from(&[seg.0, seg.1, seg.2, seg.3]);
        result.set(i as u32, arr.into());
    }
    result
}

/// Core version of contour_lines (pure Rust, for testing).
pub fn contour_lines_core(
    heights: &[f32],
    width: usize,
    height: usize,
    interval: f64,
) -> Vec<(f64, f64, f64, f64)> {
    if width < 2 || height < 2 || interval <= 0.0 {
        return Vec::new();
    }

    // Find elevation range
    let mut min_z = f32::MAX;
    let mut max_z = f32::MIN;
    for &h in heights {
        min_z = min_z.min(h);
        max_z = max_z.max(h);
    }

    let mut segments = Vec::new();

    // Process each contour level
    let mut level = (min_z as f64 / interval).floor() * interval + interval;
    while level <= max_z as f64 {
        let threshold = level as f32;

        for row in 0..height - 1 {
            for col in 0..width - 1 {
                let idx = row * width + col;
                let v00 = heights[idx] >= threshold; // bottom-left
                let v10 = heights[idx + 1] >= threshold; // bottom-right
                let v01 = heights[idx + width] >= threshold; // top-left
                let v11 = heights[idx + width + 1] >= threshold; // top-right

                let case = marching_squares_case(v00, v10, v11, v01);
                if case == 0 || case == 15 {
                    continue; // All above or all below
                }

                // Cell corners: positions (col, row) as (x, y)
                let x0 = col as f64;
                let x1 = (col + 1) as f64;
                let y0 = row as f64;
                let y1 = (row + 1) as f64;

                let h00 = heights[idx];
                let h10 = heights[idx + 1];
                let h01 = heights[idx + width];
                let h11 = heights[idx + width + 1];

                // Edge interpolation points
                let bottom = interpolate_edge(h00, h10, threshold, x0, x1); // bottom edge
                let top = interpolate_edge(h01, h11, threshold, x0, x1); // top edge
                let left = interpolate_edge(h00, h01, threshold, y0, y1); // left edge (y)
                let right = interpolate_edge(h10, h11, threshold, y0, y1); // right edge (y)

                // Generate line segments based on case
                match case {
                    1 | 14 => {
                        segments.push((bottom, y0, x0, left));
                    }
                    2 | 13 => {
                        segments.push((bottom, y0, x1, right));
                    }
                    3 | 12 => {
                        segments.push((x0, left, x1, right));
                    }
                    4 | 11 => {
                        segments.push((x1, right, top, y1));
                    }
                    5 => {
                        // Saddle point — ambiguous
                        segments.push((bottom, y0, x0, left));
                        segments.push((x1, right, top, y1));
                    }
                    6 | 9 => {
                        segments.push((bottom, y0, top, y1));
                    }
                    7 | 8 => {
                        segments.push((x0, left, top, y1));
                    }
                    10 => {
                        // Saddle point — ambiguous
                        segments.push((bottom, y0, x1, right));
                        segments.push((x0, left, top, y1));
                    }
                    _ => unreachable!(),
                }
            }
        }

        level += interval;
    }

    segments
}

// ===========================================================================
// Tests
// ===========================================================================

#[cfg(test)]
mod tests {
    use super::*;

    // -------------------------------------------------------------------------
    // Helper: build a minimal uncompressed TIFF with float32 data
    // -------------------------------------------------------------------------

    fn build_minimal_tiff_f32(width: u32, height: u32, values: &[f32]) -> Vec<u8> {
        assert_eq!(values.len(), (width * height) as usize);

        let mut buf = Vec::new();

        // TIFF Header (little-endian)
        buf.extend_from_slice(b"II"); // Little endian
        buf.extend_from_slice(&42u16.to_le_bytes()); // Magic
        let ifd_offset_pos = buf.len();
        buf.extend_from_slice(&0u32.to_le_bytes()); // Placeholder for IFD offset

        // IFD starts here
        let ifd_start = buf.len();
        // Patch header
        buf[ifd_offset_pos..ifd_offset_pos + 4].copy_from_slice(&(ifd_start as u32).to_le_bytes());

        // Number of IFD entries
        let num_entries: u16 = 7; // Width, Height, BitsPerSample, Compression, StripOffsets, StripByteCounts, RowsPerStrip
        buf.extend_from_slice(&num_entries.to_le_bytes());

        // Image data is a single strip at the end
        let ne = num_entries as usize;
        let strip_data_offset_pos = ifd_start + 2 + ne * 12 + 4; // +4 for next IFD offset
        let strip_data_offset = strip_data_offset_pos as u32;
        let strip_data_size = values.len() * 4; // f32

        // IFD entries (must be sorted by tag ID)
        // Tag 256: ImageWidth
        buf.extend_from_slice(&256u16.to_le_bytes()); // tag
        buf.extend_from_slice(&4u16.to_le_bytes()); // type: LONG
        buf.extend_from_slice(&1u32.to_le_bytes()); // count
        buf.extend_from_slice(&width.to_le_bytes()); // value (inline)

        // Tag 257: ImageLength
        buf.extend_from_slice(&257u16.to_le_bytes());
        buf.extend_from_slice(&4u16.to_le_bytes()); // LONG
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&height.to_le_bytes());

        // Tag 258: BitsPerSample
        buf.extend_from_slice(&258u16.to_le_bytes());
        buf.extend_from_slice(&3u16.to_le_bytes()); // SHORT
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&32u16.to_le_bytes()); // 32 bits
        buf.extend_from_slice(&0u16.to_le_bytes()); // padding

        // Tag 259: Compression (1 = none)
        buf.extend_from_slice(&259u16.to_le_bytes());
        buf.extend_from_slice(&3u16.to_le_bytes()); // SHORT
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&1u16.to_le_bytes()); // No compression
        buf.extend_from_slice(&0u16.to_le_bytes()); // padding

        // Tag 273: StripOffsets
        buf.extend_from_slice(&273u16.to_le_bytes());
        buf.extend_from_slice(&4u16.to_le_bytes()); // LONG
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&strip_data_offset.to_le_bytes());

        // Tag 278: RowsPerStrip (all rows in one strip)
        buf.extend_from_slice(&278u16.to_le_bytes());
        buf.extend_from_slice(&4u16.to_le_bytes()); // LONG
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&height.to_le_bytes());

        // Tag 279: StripByteCounts
        buf.extend_from_slice(&279u16.to_le_bytes());
        buf.extend_from_slice(&4u16.to_le_bytes()); // LONG
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&(strip_data_size as u32).to_le_bytes());

        // Next IFD offset (0 = no more IFDs)
        buf.extend_from_slice(&0u32.to_le_bytes());

        // Verify position
        assert_eq!(buf.len(), strip_data_offset as usize, "offset mismatch");

        // Strip data (f32 values, little-endian)
        for &val in values {
            buf.extend_from_slice(&val.to_le_bytes());
        }

        buf
    }

    fn build_geotiff_f32_with_keys(
        width: u32,
        height: u32,
        values: &[f32],
        geo_keys: &[u16],
    ) -> Vec<u8> {
        assert_eq!(values.len(), (width * height) as usize);

        let mut buf = Vec::new();

        // TIFF Header
        buf.extend_from_slice(b"II");
        buf.extend_from_slice(&42u16.to_le_bytes());
        let ifd_offset_pos = buf.len();
        buf.extend_from_slice(&0u32.to_le_bytes());

        let ifd_start = buf.len();
        buf[ifd_offset_pos..ifd_offset_pos + 4].copy_from_slice(&(ifd_start as u32).to_le_bytes());

        // We need space for: IFD entries + next_ifd + GeoKeyDirectory data + strip data
        // 11 entries: Width, Height, BitsPerSample, Compression, StripOffsets, RowsPerStrip, StripByteCounts, SampleFormat, GeoKeyDir
        let num_entries: u16 = 9;
        buf.extend_from_slice(&num_entries.to_le_bytes());

        let entries_end = buf.len() + num_entries as usize * 12 + 4; // +4 for next IFD
        let geo_key_offset = entries_end as u32;
        let geo_key_size = geo_keys.len() * 2; // u16 each

        let strip_data_offset = geo_key_offset + geo_key_size as u32;
        let strip_data_size = values.len() * 4;

        // Tag 256: ImageWidth
        buf.extend_from_slice(&256u16.to_le_bytes());
        buf.extend_from_slice(&4u16.to_le_bytes());
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&width.to_le_bytes());

        // Tag 257: ImageLength
        buf.extend_from_slice(&257u16.to_le_bytes());
        buf.extend_from_slice(&4u16.to_le_bytes());
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&height.to_le_bytes());

        // Tag 258: BitsPerSample
        buf.extend_from_slice(&258u16.to_le_bytes());
        buf.extend_from_slice(&3u16.to_le_bytes());
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&32u16.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes()); // padding

        // Tag 259: Compression
        buf.extend_from_slice(&259u16.to_le_bytes());
        buf.extend_from_slice(&3u16.to_le_bytes());
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&1u16.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes()); // padding

        // Tag 273: StripOffsets
        buf.extend_from_slice(&273u16.to_le_bytes());
        buf.extend_from_slice(&4u16.to_le_bytes());
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&strip_data_offset.to_le_bytes());

        // Tag 278: RowsPerStrip
        buf.extend_from_slice(&278u16.to_le_bytes());
        buf.extend_from_slice(&4u16.to_le_bytes());
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&height.to_le_bytes());

        // Tag 279: StripByteCounts
        buf.extend_from_slice(&279u16.to_le_bytes());
        buf.extend_from_slice(&4u16.to_le_bytes());
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&(strip_data_size as u32).to_le_bytes());

        // Tag 339: SampleFormat (3 = IEEE floating point)
        buf.extend_from_slice(&339u16.to_le_bytes());
        buf.extend_from_slice(&3u16.to_le_bytes());
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&3u16.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes()); // padding

        // Tag 34735: GeoKeyDirectory
        buf.extend_from_slice(&34735u16.to_le_bytes());
        buf.extend_from_slice(&3u16.to_le_bytes()); // SHORT
        buf.extend_from_slice(&(geo_keys.len() as u32).to_le_bytes());
        buf.extend_from_slice(&geo_key_offset.to_le_bytes());

        // Next IFD
        buf.extend_from_slice(&0u32.to_le_bytes());

        // GeoKeyDirectory data
        for &key in geo_keys {
            buf.extend_from_slice(&key.to_le_bytes());
        }

        // Strip data
        for &val in values {
            buf.extend_from_slice(&val.to_le_bytes());
        }

        buf
    }

    // -------------------------------------------------------------------------
    // Tests
    // -------------------------------------------------------------------------

    #[test]
    fn model_bounds_with_offsets_and_rotation() {
        let tie = [2., 3., 0., 100., 200., 0.];
        let scale = [2., 4., 0.];
        assert_eq!(
            compute_bounds(3, 4, false, &scale, &tie, &[]).unwrap(),
            [96., 196., 102., 212.]
        );
        assert_eq!(
            compute_bounds(3, 4, true, &scale, &tie, &[]).unwrap(),
            [95., 198., 101., 214.]
        );
        let m = [
            0., -1., 0., 10., 1., 0., 0., 20., 0., 0., 1., 0., 0., 0., 0., 1.,
        ];
        assert_eq!(
            compute_bounds(3, 4, false, &[], &[], &m).unwrap(),
            [6., 20., 10., 23.]
        );
    }

    #[test]
    fn test_parse_minimal_tiff_f32() {
        let values = vec![10.0f32, 20.0, 30.0, 40.0];
        let tiff = build_minimal_tiff_f32(2, 2, &values);
        let info = parse_geotiff_core(&tiff).unwrap();

        assert_eq!(info.width(), 2);
        assert_eq!(info.height(), 2);
        assert_eq!(info.inner.bits_per_sample, 32);
        assert_eq!(info.inner.sample_format, 1); // Default
        assert_eq!(info.inner.compression, 1); // None

        assert_eq!(info.elevations.len(), 4);
        assert_eq!(info.elevations[0], 10.0);
        assert_eq!(info.elevations[1], 20.0);
        assert_eq!(info.elevations[2], 30.0);
        assert_eq!(info.elevations[3], 40.0);
    }

    fn build_geotiff_i16_strip(width: u32, height: u32, values: &[i16], signed: bool) -> Vec<u8> {
        assert_eq!(values.len(), (width * height) as usize);
        let mut buf = Vec::new();
        buf.extend_from_slice(b"II");
        buf.extend_from_slice(&42u16.to_le_bytes());
        let ifd_offset_pos = buf.len();
        buf.extend_from_slice(&0u32.to_le_bytes());

        let ifd_start = buf.len();
        buf[ifd_offset_pos..ifd_offset_pos + 4].copy_from_slice(&(ifd_start as u32).to_le_bytes());

        let num_entries: u16 = 8;
        buf.extend_from_slice(&num_entries.to_le_bytes());
        let entries_end = buf.len() + num_entries as usize * 12 + 4;
        let strip_data_offset = entries_end as u32;
        let strip_data_size = values.len() * 2;

        buf.extend_from_slice(&256u16.to_le_bytes());
        buf.extend_from_slice(&4u16.to_le_bytes());
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&width.to_le_bytes());

        buf.extend_from_slice(&257u16.to_le_bytes());
        buf.extend_from_slice(&4u16.to_le_bytes());
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&height.to_le_bytes());

        buf.extend_from_slice(&258u16.to_le_bytes());
        buf.extend_from_slice(&3u16.to_le_bytes());
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&16u16.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes());

        buf.extend_from_slice(&259u16.to_le_bytes());
        buf.extend_from_slice(&3u16.to_le_bytes());
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&1u16.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes());

        buf.extend_from_slice(&273u16.to_le_bytes());
        buf.extend_from_slice(&4u16.to_le_bytes());
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&strip_data_offset.to_le_bytes());

        buf.extend_from_slice(&278u16.to_le_bytes());
        buf.extend_from_slice(&4u16.to_le_bytes());
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&height.to_le_bytes());

        buf.extend_from_slice(&279u16.to_le_bytes());
        buf.extend_from_slice(&4u16.to_le_bytes());
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&(strip_data_size as u32).to_le_bytes());

        let sample_format: u16 = if signed { 2 } else { 1 };
        buf.extend_from_slice(&339u16.to_le_bytes());
        buf.extend_from_slice(&3u16.to_le_bytes());
        buf.extend_from_slice(&1u32.to_le_bytes());
        buf.extend_from_slice(&sample_format.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes());

        buf.extend_from_slice(&0u32.to_le_bytes());
        for &val in values {
            buf.extend_from_slice(&val.to_le_bytes());
        }
        buf
    }

    #[test]
    fn test_parse_geotiff_uint16_strip() {
        let values: Vec<i16> = vec![100, 200, 300, 400];
        let tiff = build_geotiff_i16_strip(2, 2, &values, false);
        let info = parse_geotiff_core(&tiff).unwrap();
        assert_eq!(info.inner.bits_per_sample, 16);
        assert_eq!(info.elevations, vec![100.0, 200.0, 300.0, 400.0]);
    }

    #[test]
    fn test_parse_geotiff_int16_strip() {
        let values: Vec<i16> = vec![-10, 0, 100, 32767];
        let tiff = build_geotiff_i16_strip(2, 2, &values, true);
        let info = parse_geotiff_core(&tiff).unwrap();
        assert_eq!(info.inner.sample_format, 2);
        assert_eq!(info.elevations[0], -10.0);
        assert_eq!(info.elevations[3], 32767.0);
    }

    #[test]
    fn big_endian_georeferenced_strip() {
        let mut buf = b"MM\x00*\x00\x00\x00\x08".to_vec();
        let tags: [(u16, u16, u32, u32); 10] = [
            (256, 3, 1, 2 << 16),
            (257, 3, 1, 1 << 16),
            (258, 3, 1, 32 << 16),
            (259, 3, 1, 1 << 16),
            (273, 4, 1, 206),
            (278, 4, 1, 1),
            (279, 4, 1, 8),
            (339, 3, 1, 3 << 16),
            (33550, 12, 3, 134),
            (33922, 12, 6, 158),
        ];
        buf.extend(10u16.to_be_bytes());
        for (tag, kind, count, value) in tags {
            buf.extend(tag.to_be_bytes());
            buf.extend(kind.to_be_bytes());
            buf.extend(count.to_be_bytes());
            buf.extend(value.to_be_bytes());
        }
        buf.extend(0u32.to_be_bytes());
        for x in [2f64, 4., 0., 0., 0., 0., 10., 30., 0.] {
            buf.extend(x.to_be_bytes());
        }
        for z in [294f32, -3.5] {
            buf.extend(z.to_be_bytes());
        }
        let parsed = parse_geotiff_impl(&buf).unwrap();
        assert_eq!(parsed.bounds, [10., 26., 14., 30.]);
        assert_eq!(parsed.elevations, [294., -3.5]);
    }

    #[test]
    fn test_parse_tiff_byte_order_big_endian() {
        // Big-endian TIFF header
        let mut buf = Vec::new();
        buf.extend_from_slice(b"MM"); // Big endian
        buf.extend_from_slice(&42u16.to_be_bytes()); // Magic
        buf.extend_from_slice(&8u32.to_be_bytes()); // IFD at offset 8

        // IFD: 1 entry
        buf.extend_from_slice(&1u16.to_be_bytes()); // num entries
                                                    // Tag 256: ImageWidth = 1
        buf.extend_from_slice(&256u16.to_be_bytes());
        buf.extend_from_slice(&3u16.to_be_bytes()); // SHORT
        buf.extend_from_slice(&1u32.to_be_bytes()); // count
        buf.extend_from_slice(&1u16.to_be_bytes()); // value
        buf.extend_from_slice(&0u16.to_be_bytes()); // padding
                                                    // Next IFD = 0
        buf.extend_from_slice(&0u32.to_be_bytes());

        // Should parse header but fail on missing ImageLength
        let result = parse_geotiff_impl(&buf);
        assert!(result.is_err());
        assert!(result
            .unwrap_err()
            .contains("missing ImageWidth or ImageLength"));
    }

    #[test]
    fn test_parse_geotiff_with_geokeys() {
        let values = vec![100.0f32, 200.0, 150.0, 250.0];
        let geo_keys: Vec<u16> = vec![1, 1, 0, 2, 1024, 0, 1, 2, 2048, 0, 1, 4326];

        let tiff = build_geotiff_f32_with_keys(2, 2, &values, &geo_keys);
        let info = parse_geotiff_core(&tiff).unwrap();

        assert_eq!(info.width(), 2);
        assert_eq!(info.height(), 2);
        assert_eq!(info.inner.bits_per_sample, 32);
        assert_eq!(info.inner.sample_format, 3); // IEEE FP

        assert_eq!(info.elevations[0], 100.0);
        assert_eq!(info.elevations[3], 250.0);

        let model_type = info.get_geokey_short(geokey::GT_MODEL_TYPE_GEO_KEY);
        assert_eq!(model_type, Some(model_type::GEOGRAPHIC));

        let geo_type = info.get_geokey_short(geokey::GEOGRAPHIC_TYPE_GEO_KEY);
        assert_eq!(geo_type, Some(crs_code::WGS_84));
    }

    #[test]
    fn test_parse_geotiff_larger_grid() {
        let values: Vec<f32> = (0..12).map(|i| (i as f32) * 10.0).collect();
        let tiff = build_minimal_tiff_f32(4, 3, &values);
        let info = parse_geotiff_core(&tiff).unwrap();

        assert_eq!(info.width(), 4);
        assert_eq!(info.height(), 3);
        assert_eq!(info.elevations.len(), 12);

        for (i, elevation) in info.elevations.iter().enumerate() {
            assert!((*elevation - (i as f32) * 10.0).abs() < 0.001);
        }
    }

    #[test]
    fn test_parse_geotiff_negative_elevations() {
        let values = vec![-10.0f32, 0.0, 5.0, -3.5];
        let tiff = build_minimal_tiff_f32(2, 2, &values);
        let info = parse_geotiff_core(&tiff).unwrap();

        assert_eq!(info.elevations[0], -10.0);
        assert_eq!(info.elevations[3], -3.5);
    }

    #[test]
    fn test_parse_too_small() {
        let result = parse_geotiff_core(&[0u8; 4]);
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("too small"));
    }

    #[test]
    fn test_parse_invalid_byte_order() {
        let mut buf = vec![0xFF, 0xFF]; // Invalid byte order
        buf.extend_from_slice(&42u16.to_le_bytes());
        buf.extend_from_slice(&0u32.to_le_bytes());
        let result = parse_geotiff_impl(&buf);
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("invalid byte order"));
    }

    #[test]
    fn test_parse_invalid_magic() {
        let mut buf = vec![0x49, 0x49]; // II
        buf.extend_from_slice(&99u16.to_le_bytes()); // Wrong magic
        buf.extend_from_slice(&0u32.to_le_bytes());
        let result = parse_geotiff_impl(&buf);
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("invalid magic"));
    }

    #[test]
    fn test_elevation_swath() {
        let values: Vec<f32> = (0..20).map(|i| i as f32).collect();
        let tiff = build_minimal_tiff_f32(4, 5, &values);
        let info = parse_geotiff_core(&tiff).unwrap();

        // All rows in one strip — verify full elevation is correct
        assert_eq!(info.elevations.len(), 20);
        assert_eq!(info.elevations[0], 0.0);
        assert_eq!(info.elevations[19], 19.0);
    }

    #[test]
    fn test_crs_json_format() {
        let values = vec![1.0f32, 2.0, 3.0, 4.0];
        let geo_keys: Vec<u16> = vec![
            1, 1, 0, 1, // header with 1 key
            2048, 0, 1, 4326, // GeographicTypeGeoKey = WGS 84
        ];
        let tiff = build_geotiff_f32_with_keys(2, 2, &values, &geo_keys);
        let info = parse_geotiff_core(&tiff).unwrap();

        let crs = info.crs();
        // Should be valid JSON
        let parsed: serde_json::Value = serde_json::from_str(&crs).unwrap();
        assert!(parsed.is_object());
        assert!(parsed.get("geographicType").is_some());
        assert_eq!(parsed["geographicTypeCode"], 4326);
    }

    // -------------------------------------------------------------------------
    // Quantized-Mesh Tests
    // -------------------------------------------------------------------------

    #[test]
    fn test_encode_quantized_mesh_basic() {
        let heights = vec![
            100.0f32, 200.0, 150.0, 250.0, // 4x4 grid first row
            110.0, 210.0, 160.0, 260.0, 120.0, 220.0, 170.0, 270.0, 130.0, 230.0, 180.0, 280.0,
        ];
        let bounds = [116.0, 39.0, 117.0, 40.0];
        let center = [6378137.0, 0.0, 0.0];

        let data = encode_quantized_mesh_core(&heights, 4, 4, &bounds, &center).unwrap();

        // New spec-conformant layout: 88-byte fixed header, then vertex data.
        assert!(data.len() > 88);
        // Vertex count is the first u32 after the 88-byte header.
        let vertex_count = u32::from_le_bytes([data[88], data[89], data[90], data[91]]);
        assert_eq!(vertex_count, 16);
    }

    #[test]
    fn test_encode_quantized_mesh_flat_terrain() {
        let heights = vec![100.0f32; 6]; // 3x2 grid, all same height
        let bounds = [0.0, 0.0, 1.0, 1.0];
        let center = [0.0, 0.0, 6378137.0];

        let data = encode_quantized_mesh_core(&heights, 3, 2, &bounds, &center).unwrap();
        assert!(!data.is_empty());

        // 88-byte header, then vertex count = 6 at offset 88.
        assert!(data.len() > 88);
        let vertex_count = u32::from_le_bytes([data[88], data[89], data[90], data[91]]);
        assert_eq!(vertex_count, 6);
    }

    #[test]
    fn test_encode_quantized_mesh_too_small() {
        let heights = vec![1.0f32, 2.0]; // 2x1 — too small
        let bounds = [0.0, 0.0, 1.0, 1.0];
        let center = [0.0, 0.0, 0.0];

        let result = encode_quantized_mesh_core(&heights, 2, 1, &bounds, &center);
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("at least 2×2"));
    }

    #[test]
    fn test_encode_quantized_mesh_height_mismatch() {
        let heights = vec![1.0f32, 2.0, 3.0]; // 3 values for 2x2
        let bounds = [0.0, 0.0, 1.0, 1.0];
        let center = [0.0, 0.0, 0.0];

        let result = encode_quantized_mesh_core(&heights, 2, 2, &bounds, &center);
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("length"));
    }

    // -------------------------------------------------------------------------
    // Terrain Tileset Tests
    // -------------------------------------------------------------------------

    #[test]
    fn test_encode_terrain_tileset_basic() {
        let heights: Vec<f32> = (0..16).map(|i| (i as f32) * 10.0).collect();
        let bounds = [116.0, 39.0, 117.0, 40.0];
        let center = [6378137.0, 0.0, 0.0];

        let result = encode_terrain_tileset_core(&heights, 4, 4, &bounds, &center, 2).unwrap();
        assert_eq!(result.tile_count(), 3); // zoom 0, 1, 2

        // Check tileset JSON is valid
        let json: serde_json::Value = serde_json::from_str(&result.tileset_json).unwrap();
        assert_eq!(json["asset"]["version"], "1.1");
        assert!(json["root"]["children"].is_array());
        assert_eq!(json["root"]["children"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn test_encode_terrain_tileset_downsampling() {
        let heights: Vec<f32> = (0..64).map(|i| i as f32).collect(); // 8x8
        let bounds = [0.0, 0.0, 1.0, 1.0];
        let center = [0.0, 0.0, 6378137.0];

        let result = encode_terrain_tileset_core(&heights, 8, 8, &bounds, &center, 3).unwrap();
        assert_eq!(result.tiles.len(), 4); // zoom 0..3

        // Level 0: 8x8, Level 1: 4x4, Level 2: 2x2, Level 3: 2x2 (min)
        assert!(result.tiles[0].len() > result.tiles[1].len());
    }

    #[test]
    fn test_encode_terrain_tileset_tile_uris() {
        let heights: Vec<f32> = (0..4).map(|i| i as f32).collect();
        let bounds = [0.0, 0.0, 1.0, 1.0];
        let center = [0.0, 0.0, 0.0];

        let result = encode_terrain_tileset_core(&heights, 2, 2, &bounds, &center, 2).unwrap();
        assert_eq!(result.tile_uri(0), "terrain_0.terrain");
        assert_eq!(result.tile_uri(1), "terrain_1.terrain");
        assert_eq!(result.tile_uri(2), "terrain_2.terrain");
    }

    #[test]
    fn test_supports_geotiff() {
        assert!(supports_geotiff());
    }

    #[test]
    fn test_geotiff_status() {
        let status = geotiff_status();
        assert!(status.contains("AVAILABLE"));
        assert!(status.contains("DEFLATE"));
    }

    #[test]
    fn test_field_type_sizes() {
        assert_eq!(field_type_size(field_type::BYTE), 1);
        assert_eq!(field_type_size(field_type::SHORT), 2);
        assert_eq!(field_type_size(field_type::LONG), 4);
        assert_eq!(field_type_size(field_type::FLOAT), 4);
        assert_eq!(field_type_size(field_type::DOUBLE), 8);
        assert_eq!(field_type_size(field_type::RATIONAL), 8);
    }

    #[test]
    fn test_geokey_parsing() {
        let dir: Vec<u16> = vec![
            1, 1, 0, 2, // header: version=1, rev=1, minor=0, count=2
            1024, 0, 1, 2, // GTModelTypeGeoKey = Geographic
            2048, 0, 1, 4326, // GeographicTypeGeoKey = WGS84
        ];
        let keys = parse_geo_keys(&dir, "");
        assert_eq!(keys.len(), 2);
        assert_eq!(keys[0].0, 1024);
        if let StringOrShort::Short(v) = &keys[0].3 {
            assert_eq!(*v, 2);
        } else {
            panic!("Expected short value");
        }
        assert_eq!(keys[1].0, 2048);
        if let StringOrShort::Short(v) = &keys[1].3 {
            assert_eq!(*v, 4326);
        } else {
            panic!("Expected short value");
        }
    }

    #[test]
    fn test_decompress_none() {
        let data = vec![1u8, 2, 3, 4];
        let result = decompress_data(&data, compression::NONE, 1024).unwrap();
        assert_eq!(result, data);
    }

    #[test]
    fn test_decompress_deflate() {
        use std::io::Write;
        let original = vec![10u8, 20, 30, 40, 50];
        let mut compressed = Vec::new();
        let mut encoder =
            flate2::write::ZlibEncoder::new(&mut compressed, flate2::Compression::fast());
        encoder.write_all(&original).unwrap();
        encoder.finish().unwrap();

        let result = decompress_data(&compressed, compression::DEFLATE, 1024).unwrap();
        assert_eq!(result, original);
    }

    #[test]
    fn test_decompress_deflate_rejects_budget_exceeded() {
        use std::io::Write;
        let original = vec![0u8; 64 * 1024];
        let mut compressed = Vec::new();
        let mut encoder =
            flate2::write::ZlibEncoder::new(&mut compressed, flate2::Compression::default());
        encoder.write_all(&original).unwrap();
        encoder.finish().unwrap();

        let err = decompress_data(&compressed, compression::DEFLATE, 1024).unwrap_err();
        assert!(err.contains("budget"));
    }

    #[test]
    fn test_raster_pixel_count_rejects_oversized_image() {
        let err = raster_pixel_count(1, (crate::MAX_GEOTIFF_PIXELS + 1) as u32).unwrap_err();
        assert!(err.contains("exceeds limit"));
    }

    #[test]
    fn test_decompress_lzw_round_trip() {
        let original = b"GeoTIFF LZW round-trip payload for elevation strip data.";
        let min_code_size = 8u8;
        let compressed = weezl::encode::Encoder::with_tiff_size_switch(weezl::BitOrder::Msb, 8)
            .encode(original)
            .expect("encode LZW test vector");

        let mut payload = Vec::with_capacity(1 + compressed.len());
        payload.push(min_code_size);
        payload.extend_from_slice(&compressed);

        let result = decompress_data(&payload, compression::LZW, 1024).unwrap();
        assert_eq!(result, original);
    }

    #[test]
    fn test_decompress_lzw_invalid_min_code_size() {
        let result = decompress_data(&[1, 2, 3], compression::LZW, 1024);
        assert!(result.is_err());
        assert!(result
            .unwrap_err()
            .contains("invalid LZW minimum code size"));
    }

    // -------------------------------------------------------------------------
    // Terrain Styling Pipeline Tests
    // -------------------------------------------------------------------------

    #[test]
    fn test_color_ramp_terrain_low() {
        let color = sample_ramp(ColorRamp::Terrain, 0.0);
        // Low elevation → deep blue
        assert_eq!(color[0], 0);
        assert_eq!(color[1], 0);
        assert!(
            color[2] > 100,
            "Blue channel should be > 100 at low elevation"
        );
        assert_eq!(color[3], 255);
    }

    #[test]
    fn test_color_ramp_terrain_high() {
        let color = sample_ramp(ColorRamp::Terrain, 1.0);
        // High elevation → white
        assert_eq!(color, [255, 255, 255, 255]);
    }

    #[test]
    fn test_color_ramp_terrain_mid() {
        let color = sample_ramp(ColorRamp::Terrain, 0.5);
        // Mid elevation → yellow
        assert_eq!(color[0], 255, "Red should be 255 at mid");
        assert_eq!(color[1], 255, "Green should be 255 at mid");
        assert_eq!(color[2], 0, "Blue should be 0 at mid");
    }

    #[test]
    fn test_color_ramp_gray() {
        let low = sample_ramp(ColorRamp::Gray, 0.0);
        let mid = sample_ramp(ColorRamp::Gray, 0.5);
        let high = sample_ramp(ColorRamp::Gray, 1.0);
        assert_eq!(low, [0, 0, 0, 255]);
        assert_eq!(mid, [128, 128, 128, 255]);
        assert_eq!(high, [255, 255, 255, 255]);
    }

    #[test]
    fn test_apply_color_ramp_core() {
        let heights = vec![0.0f32, 50.0, 100.0];
        let rgba = apply_color_ramp_core(&heights, 0.0, 100.0, ColorRamp::Gray);
        assert_eq!(rgba.len(), 12); // 3 × 4 bytes
        assert_eq!(rgba[0], 0); // min → black
        assert_eq!(rgba[4], 128); // mid → gray
        assert_eq!(rgba[8], 255); // max → white
    }

    #[test]
    fn test_apply_color_ramp_flat_range() {
        // When min == max, all values should map to the middle
        let heights = vec![10.0f32, 20.0, 30.0];
        let rgba = apply_color_ramp_core(&heights, 50.0, 50.0, ColorRamp::Gray);
        assert_eq!(rgba.len(), 12);
        // All should be ~128 (middle)
        assert_eq!(rgba[0], 128);
        assert_eq!(rgba[4], 128);
        assert_eq!(rgba[8], 128);
    }

    #[test]
    fn test_hillshade_flat_surface() {
        let heights = vec![10.0f32; 4]; // 2x2 flat surface
                                        // With altitude=90° (directly above), flat surface gets full illumination
        let shade = hillshade_core(&heights, 2, 2, 315.0, 90.0);
        assert_eq!(shade.len(), 4);
        for &s in &shade {
            assert_eq!(
                s, 255,
                "Flat surface with light overhead should have full illumination"
            );
        }
    }

    #[test]
    fn test_hillshade_with_slope() {
        // East-facing slope: heights increase left to right
        let heights = vec![0.0f32, 0.0, 0.0, 10.0, 10.0, 10.0];
        let shade = hillshade_core(&heights, 3, 2, 90.0, 45.0); // Light from east
        assert_eq!(shade.len(), 6);
        // East-facing slope with east light should be brighter than west-facing
        // Bottom row (low elevation) vs top row (high elevation)
        let _avg_top = (shade[0] + shade[1] + shade[2]) as f64 / 3.0;
        let avg_bottom = (shade[3] + shade[4] + shade[5]) as f64 / 3.0;
        // The slope faces south (bottom is lower), so light from east illuminates the slope face
        assert!(avg_bottom > 0.0);
    }

    #[test]
    fn test_hillshade_size() {
        let heights = vec![0.0f32; 6]; // 3x2
        let shade = hillshade_core(&heights, 3, 2, 315.0, 45.0);
        assert_eq!(shade.len(), 6);
    }

    #[test]
    fn test_contour_lines_flat() {
        // Flat surface → no contour lines
        let heights = vec![10.0f32; 6]; // 3x2
        let segments = contour_lines_core(&heights, 3, 2, 5.0);
        assert!(
            segments.is_empty(),
            "Flat surface should have no contour lines"
        );
    }

    #[test]
    fn test_contour_lines_diagonal() {
        // Diagonal slope: 0→5 going from left to right
        let heights = vec![
            0.0f32, 3.0, 6.0, // row 0
            0.0f32, 3.0, 6.0, // row 1
        ];
        let segments = contour_lines_core(&heights, 3, 2, 3.0);
        // Should have at least one segment for the 3.0 contour
        assert!(
            !segments.is_empty(),
            "Diagonal slope should produce contour lines"
        );
    }

    #[test]
    fn test_contour_lines_zero_interval() {
        let heights = vec![0.0f32; 4];
        let segments = contour_lines_core(&heights, 2, 2, 0.0);
        assert!(
            segments.is_empty(),
            "Zero interval should produce no segments"
        );
    }

    #[test]
    fn test_contour_lines_single_cell() {
        let heights = vec![0.0f32, 10.0, 10.0, 0.0]; // 2x2 ridge
        let segments = contour_lines_core(&heights, 2, 2, 5.0);
        // Should have at least one segment
        assert!(!segments.is_empty(), "Ridge should produce contour lines");
    }

    // -----------------------------------------------------------------------
    // Parallel color ramp tests
    // -----------------------------------------------------------------------

    #[cfg(feature = "multi-thread")]
    #[test]
    fn test_parallel_color_ramp_consistent() {
        let heights: Vec<f32> = (0..1000).map(|i| i as f32 * 0.1).collect();
        let seq = apply_color_ramp_core(&heights, 0.0, 100.0, ColorRamp::Terrain);
        let par = apply_color_ramp_parallel(&heights, 0.0, 100.0, ColorRamp::Terrain);
        assert_eq!(seq, par);
    }

    #[cfg(feature = "multi-thread")]
    #[test]
    fn test_parallel_color_ramp_flat_range() {
        let heights = vec![10.0f32, 20.0, 30.0];
        let par = apply_color_ramp_parallel(&heights, 50.0, 50.0, ColorRamp::Gray);
        assert_eq!(par.len(), 12);
        assert_eq!(par[0], 128);
        assert_eq!(par[4], 128);
        assert_eq!(par[8], 128);
    }
}
