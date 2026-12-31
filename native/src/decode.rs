use crate::model::{Frame, PixelBuffer, RawPixelLayout, SourceSeries};
use anyhow::{Context, Result, bail};
use dicom_pixeldata::{DecodedPixelData, PixelDecoder};
use std::{
    cell::RefCell,
    collections::HashMap,
    io::{Read, Seek, SeekFrom},
    mem::MaybeUninit,
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
};

/// In WebAssembly everything shares 4 GB, so a decoded volume may take a quarter of it there.
pub const MAX_DECODED_VOLUME_BYTES: usize = if cfg!(target_arch = "wasm32") {
    1024 * 1024 * 1024
} else {
    2 * 1024 * 1024 * 1024
};
const MAX_VOLUME_BYTES: usize = MAX_DECODED_VOLUME_BYTES;
const VOLUME_LIMIT: &str = if cfg!(target_arch = "wasm32") {
    "1 GiB"
} else {
    "2 GiB"
};
const MAX_FRAME_SAMPLES: usize = 64 * 1024 * 1024;
/// Maximum scratch buffer retained per worker thread between frames.
const MAX_RETAINED_SCRATCH_BYTES: usize = 16 * 1024 * 1024;

thread_local! {
    static RAW_SCRATCH: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

#[derive(Debug)]
struct TypeDoesNotFit;
impl std::fmt::Display for TypeDoesNotFit {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Physical pixel values need floating point storage")
    }
}
impl std::error::Error for TypeDoesNotFit {}

#[derive(Debug)]
struct Float64Required;
impl std::fmt::Display for Float64Required {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Physical pixels require float64 precision")
    }
}
impl std::error::Error for Float64Required {}

struct FrameValues {
    values: Vec<f64>,
    preserve_precision: bool,
    allow_ieee: bool,
}
impl From<Vec<f64>> for FrameValues {
    fn from(values: Vec<f64>) -> Self {
        Self {
            values,
            preserve_precision: false,
            allow_ieee: false,
        }
    }
}

trait Sample: Default + Clone + Send + Sync {
    const IS_FLOAT32: bool = false;
    const IS_I16: bool = false;
    const IS_U16: bool = false;
    const IS_U8: bool = false;
    fn from_value(value: f64) -> Result<Self>;
    fn from_ieee(_value: f64) -> Result<Self> {
        Err(TypeDoesNotFit.into())
    }
    /// `from_value` for a whole number an f64 holds exactly (one smaller than 2^53): the same sample, or the same error.
    fn from_whole(value: i64) -> Result<Self>;
    /// Whether every whole number in `[min, max]` fits without overflow or precision loss.
    fn fits_whole_range(min: i64, max: i64) -> bool;
    /// Converts a whole number already proven to satisfy `fits_whole_range`.
    fn from_whole_in_range(value: i64) -> Self;
    /// Converts a 32-bit whole number already proven to satisfy `fits_whole_range`.
    fn from_i32_in_range(value: i32) -> Self;
    /// Direct byte copy when the source bytes already have the exact little-endian memory layout of `Self`.
    fn copy_le_bytes(raw: &[u8], target: &mut [MaybeUninit<Self>]) -> bool {
        let _ = (raw, target);
        false
    }
}
/// The size a rescale slope or intercept stays below for `write_scalar_frame`: with stored values of at most 16 bits,
/// every value it makes is then a whole number smaller than 2^48, which an f64 holds exactly.
const WHOLE_LIMIT: f64 = 2_147_483_648.;
macro_rules! integer_sample {
    ($kind:ty, $flag:ident) => {
        impl Sample for $kind {
            const $flag: bool = true;
            fn from_value(value: f64) -> Result<Self> {
                if !value.is_finite() {
                    bail!("Pixel rescale produced a non-finite value");
                }
                if value.fract() != 0. || value < <$kind>::MIN as f64 || value > <$kind>::MAX as f64
                {
                    return Err(TypeDoesNotFit.into());
                }
                Ok(value as $kind)
            }
            fn from_whole(value: i64) -> Result<Self> {
                <$kind>::try_from(value).map_err(|_| TypeDoesNotFit.into())
            }
            fn fits_whole_range(min: i64, max: i64) -> bool {
                min >= <$kind>::MIN as i64 && max <= <$kind>::MAX as i64
            }
            #[inline]
            fn from_whole_in_range(value: i64) -> Self {
                value as $kind
            }
            #[inline]
            fn from_i32_in_range(value: i32) -> Self {
                value as $kind
            }
            fn copy_le_bytes(raw: &[u8], target: &mut [MaybeUninit<Self>]) -> bool {
                #[cfg(target_endian = "little")]
                {
                    if raw.len() == target.len() * std::mem::size_of::<Self>() {
                        // SAFETY: `Self` is a primitive integer with no padding bits and identical little-endian
                        // representation to `raw`; `raw` and `target` are disjoint and have equal byte length.
                        unsafe {
                            std::ptr::copy_nonoverlapping(
                                raw.as_ptr(),
                                target.as_mut_ptr().cast::<u8>(),
                                raw.len(),
                            );
                        }
                        return true;
                    }
                }
                let _ = (raw, target);
                false
            }
        }
    };
}
integer_sample!(i16, IS_I16);
integer_sample!(u16, IS_U16);
integer_sample!(u8, IS_U8);
impl Sample for f32 {
    const IS_FLOAT32: bool = true;
    fn from_value(value: f64) -> Result<Self> {
        let result = value as f32;
        if !result.is_finite() {
            bail!("Pixel rescale exceeds the finite float32 range");
        }
        Ok(result)
    }
    fn from_ieee(value: f64) -> Result<Self> {
        Ok(value as f32)
    }
    // Rounded once, as the exact f64 is: the same sample. A whole number this small is finite in a float32.
    fn from_whole(value: i64) -> Result<Self> {
        Ok(value as f32)
    }
    fn fits_whole_range(_min: i64, _max: i64) -> bool {
        true
    }
    #[inline]
    fn from_whole_in_range(value: i64) -> Self {
        value as f32
    }
    #[inline]
    fn from_i32_in_range(value: i32) -> Self {
        value as f32
    }
}
impl Sample for f64 {
    fn from_value(value: f64) -> Result<Self> {
        if !value.is_finite() {
            bail!("Pixel rescale produced a non-finite value");
        }
        Ok(value)
    }
    fn from_ieee(value: f64) -> Result<Self> {
        Ok(value)
    }
    fn from_whole(value: i64) -> Result<Self> {
        Ok(value as f64)
    }
    fn fits_whole_range(_min: i64, _max: i64) -> bool {
        true
    }
    #[inline]
    fn from_whole_in_range(value: i64) -> Self {
        value as f64
    }
    #[inline]
    fn from_i32_in_range(value: i32) -> Self {
        value as f64
    }
}

fn frame_samples(source: &SourceSeries) -> Result<usize> {
    let n = source.info.dimensions[0]
        .checked_mul(source.info.dimensions[1])
        .and_then(|n| n.checked_mul(source.info.components as usize))
        .context("Image dimensions overflow")?;
    if n == 0 || n > MAX_FRAME_SAMPLES {
        bail!("Frame exceeds the supported 64 million sample limit");
    }
    Ok(n)
}

fn validate_decoded(source: &SourceSeries, decoded: &DecodedPixelData<'_>) -> Result<()> {
    if decoded.columns() as usize != source.info.dimensions[0]
        || decoded.rows() as usize != source.info.dimensions[1]
        || decoded.samples_per_pixel() as u8 != source.info.components
    {
        bail!("Decoded frame dimensions or components differ from the imported series");
    }
    // A palette label map's indices are its segment numbers; the palette only suggests colours.
    let label_map = source.info.segmentation.is_some()
        && source.info.photometric_interpretation == "PALETTE COLOR";
    if source.info.components == 1
        && !label_map
        && !matches!(
            source.info.photometric_interpretation.as_str(),
            "MONOCHROME1" | "MONOCHROME2"
        )
    {
        bail!(
            "Unsupported scalar photometric interpretation: {}",
            source.info.photometric_interpretation
        );
    }
    Ok(())
}

fn check_object(object: &dicom_object::DefaultDicomObject, full_volume: bool) -> Result<()> {
    use dicom_core::Tag;
    if full_volume {
        let attr = |tag: Tag, default: u64| {
            object
                .element(tag)
                .ok()
                .and_then(|e| e.to_int::<u64>().ok())
                .unwrap_or(default)
        };
        let mut bytes = attr(Tag(0x0028, 0x0100), 16).div_ceil(8);
        for factor in [
            attr(Tag(0x0028, 0x0010), 0),
            attr(Tag(0x0028, 0x0011), 0),
            attr(Tag(0x0028, 0x0002), 1),
            attr(Tag(0x0028, 0x0008), 1),
        ] {
            bytes = bytes
                .checked_mul(factor)
                .context("Decoded DICOM dimensions overflow")?;
        }
        if bytes > MAX_VOLUME_BYTES as u64 {
            bail!("Multiframe DICOM exceeds the {VOLUME_LIMIT} decoded source limit");
        }
    }
    Ok(())
}

fn decode_rle32(fragment: &[u8], pixels: usize) -> Result<Vec<u32>> {
    if pixels == 0 || pixels > MAX_FRAME_SAMPLES {
        bail!("Invalid RLE32 frame dimensions");
    }
    if fragment.len() < 64 || !fragment.len().is_multiple_of(2) {
        bail!("Invalid RLE32 frame header or padding");
    }
    let word = |index: usize| {
        u32::from_le_bytes(fragment[index * 4..index * 4 + 4].try_into().unwrap()) as usize
    };
    if word(0) != 4 || fragment[20..64].iter().any(|&b| b != 0) {
        bail!("RLE32 requires exactly four byte segments and zero unused offsets");
    }
    let offsets = [word(1), word(2), word(3), word(4), fragment.len()];
    if offsets[0] != 64
        || offsets
            .windows(2)
            .any(|v| v[0] >= v[1] || v[1] > fragment.len() || v[0] % 2 != 0)
    {
        bail!("Invalid RLE32 segment offsets");
    }
    let mut output = vec![0u32; pixels];
    for segment in 0..4 {
        let encoded = &fragment[offsets[segment]..offsets[segment + 1]];
        let mut cursor = 0;
        let mut written = 0;
        let shift = (3 - segment) * 8;
        while cursor < encoded.len() {
            // An odd-length compressed segment has one trailing zero pad byte.
            if written == pixels && encoded.len() - cursor == 1 && encoded[cursor] == 0 {
                break;
            }
            let control = encoded[cursor] as i8;
            cursor += 1;
            if control == -128 {
                continue;
            }
            let count = if control >= 0 {
                control as usize + 1
            } else {
                (1i16 - i16::from(control)) as usize
            };
            if count > pixels - written {
                bail!("RLE32 segment expands beyond the frame dimensions");
            }
            if control >= 0 {
                let end = cursor
                    .checked_add(count)
                    .context("RLE32 literal length overflow")?;
                let bytes = encoded
                    .get(cursor..end)
                    .context("Truncated RLE32 literal run")?;
                for (target, &byte) in output[written..written + count].iter_mut().zip(bytes) {
                    *target |= u32::from(byte) << shift;
                }
                cursor = end;
            } else {
                let byte = *encoded.get(cursor).context("Truncated RLE32 repeat run")?;
                cursor += 1;
                for target in &mut output[written..written + count] {
                    *target |= u32::from(byte) << shift;
                }
            }
            written += count;
        }
        if written != pixels {
            bail!("RLE32 segment contains fewer pixels than the frame dimensions");
        }
    }
    Ok(output)
}

fn rle32_frame(
    sequence: &dicom_core::value::PixelFragmentSequence<Vec<u8>>,
    frames: usize,
    frame: usize,
    pixels: usize,
) -> Result<Vec<u32>> {
    let fragments = sequence.fragments();
    if fragments.len() != frames {
        bail!("RLE32 requires exactly one fragment per frame");
    }
    let offsets = sequence.offset_table();
    if !offsets.is_empty() {
        if offsets.len() != frames {
            bail!("Invalid RLE32 basic offset table length");
        }
        let mut expected = 0u64;
        for (&offset, fragment) in offsets.iter().zip(fragments) {
            if u64::from(offset) != expected {
                bail!("RLE32 basic offset table does not match frame boundaries");
            }
            expected = expected
                .checked_add(fragment.len() as u64 + 8)
                .context("RLE32 frame offset overflow")?;
        }
    }
    decode_rle32(
        fragments
            .get(frame)
            .context("RLE32 frame index is out of bounds")?,
        pixels,
    )
}

/// Compressed 1-bit frames (binary segmentations, CP-2301) decode to one sample per byte: RLE pads
/// each 1-bit pixel code to a byte (PS3.5 G.2) and JPEG 2000 decodes whole samples. They are read
/// as 8-bit pixels with one stored bit, which the codecs already support.
fn widen_encapsulated_bits(object: &mut dicom_object::DefaultDicomObject) {
    use dicom_core::{DataElement, PrimitiveValue, Tag, VR, value::Value};
    let one_bit = object
        .element(Tag(0x0028, 0x0100))
        .ok()
        .and_then(|e| e.to_int::<u16>().ok())
        == Some(1);
    let encapsulated = object
        .element(Tag(0x7fe0, 0x0010))
        .is_ok_and(|e| matches!(e.value(), Value::PixelSequence(_)));
    if one_bit && encapsulated {
        object.put(DataElement::new(
            Tag(0x0028, 0x0100),
            VR::US,
            PrimitiveValue::from(8u16),
        ));
    }
}

/// One frame of 1-bit pixel data, as a binary segmentation stores its masks: 0 or 1
/// per pixel, least significant bit first, the frames following one another without
/// byte alignment (PS3.5 8.1.1).
fn bit_values(
    source: &SourceSeries,
    object: &dicom_object::DefaultDicomObject,
    frame: &Frame,
) -> Result<FrameValues> {
    use dicom_core::{PrimitiveValue, Tag, value::Value};
    let attribute = |tag: Tag| -> Result<usize> { Ok(object.element(tag)?.to_int::<usize>()?) };
    let (rows, columns) = (
        attribute(Tag(0x0028, 0x0010))?,
        attribute(Tag(0x0028, 0x0011))?,
    );
    if [columns, rows] != [source.info.dimensions[0], source.info.dimensions[1]]
        || attribute(Tag(0x0028, 0x0002))? != 1
        || source.info.components != 1
    {
        bail!("Decoded frame dimensions or components differ from the imported series");
    }
    if object.meta().transfer_syntax().trim_end_matches('\0') == "1.2.840.10008.1.2.2" {
        bail!("1-bit pixel data in big-endian transfer syntax is not supported");
    }
    let frames = object
        .element(Tag(0x0028, 0x0008))
        .ok()
        .map(|e| e.to_int::<usize>())
        .transpose()?
        .unwrap_or(1);
    if frame.index as usize >= frames {
        bail!("Frame index is outside the pixel data");
    }
    // Borrowed as stored: a multiframe mask is read once per frame.
    let bytes: std::borrow::Cow<[u8]> = match object.element(Tag(0x7fe0, 0x0010))?.value() {
        Value::Primitive(PrimitiveValue::U8(bytes)) => std::borrow::Cow::Borrowed(&bytes[..]),
        Value::Primitive(PrimitiveValue::U16(words)) => {
            std::borrow::Cow::Owned(words.iter().flat_map(|word| word.to_le_bytes()).collect())
        }
        Value::PixelSequence(_) => {
            bail!("Encapsulated 1-bit pixel data must be decoded by its codec")
        }
        _ => bail!("1-bit PixelData has an invalid value representation"),
    };
    let per_frame = frame_samples(source)?;
    let start = per_frame
        .checked_mul(frame.index as usize)
        .context("Frame offset overflow")?;
    let end = start
        .checked_add(per_frame)
        .context("Frame offset overflow")?;
    if end.div_ceil(8) > bytes.len() {
        bail!("1-bit PixelData is shorter than its frames");
    }
    let values: Vec<f64> = (start..end)
        .map(|bit| f64::from((bytes[bit / 8] >> (bit % 8)) & 1))
        .collect();
    Ok(FrameValues::from(values))
}

fn special_scalar_values(
    source: &SourceSeries,
    object: &dicom_object::DefaultDicomObject,
    frame: &Frame,
) -> Result<Option<FrameValues>> {
    use dicom_core::{PrimitiveValue, Tag, value::Value};
    let float = object.element(Tag(0x7fe0, 0x0008)).ok();
    let double = object.element(Tag(0x7fe0, 0x0009)).ok();
    let allocated = object.element(Tag(0x0028, 0x0100))?.to_int::<u16>()?;
    if allocated == 1 && float.is_none() && double.is_none() {
        return bit_values(source, object, frame).map(Some);
    }
    if float.is_none() && double.is_none() && allocated != 32 {
        return Ok(None);
    }
    if source.info.components != 1
        || !matches!(
            source.info.photometric_interpretation.as_str(),
            "MONOCHROME1" | "MONOCHROME2"
        )
    {
        bail!("32-bit and floating point pixel data require a monochrome scalar image");
    }
    let rows = object.element(Tag(0x0028, 0x0010))?.to_int::<usize>()?;
    let columns = object.element(Tag(0x0028, 0x0011))?.to_int::<usize>()?;
    let components = object.element(Tag(0x0028, 0x0002))?.to_int::<usize>()?;
    if [columns, rows] != [source.info.dimensions[0], source.info.dimensions[1]] || components != 1
    {
        bail!("Decoded frame dimensions or components differ from the imported series");
    }
    let frames = object
        .element(Tag(0x0028, 0x0008))
        .ok()
        .map(|e| e.to_int::<usize>())
        .transpose()?
        .unwrap_or(1);
    if frame.index as usize >= frames {
        bail!("Frame index is outside the pixel data");
    }
    let per_frame = frame_samples(source)?;
    let count = per_frame
        .checked_mul(frames)
        .context("Pixel count overflow")?;
    let start = per_frame
        .checked_mul(frame.index as usize)
        .context("Frame offset overflow")?;
    let end = start
        .checked_add(per_frame)
        .context("Frame offset overflow")?;
    if usize::from(float.is_some())
        + usize::from(double.is_some())
        + usize::from(object.element(Tag(0x7fe0, 0x0010)).is_ok())
        != 1
    {
        bail!("DICOM must contain exactly one scalar pixel data element");
    }
    let mut values: Vec<f64>;
    let exact_transport;
    if let Some(element) = float {
        if allocated != 32 {
            bail!("FloatPixelData requires BitsAllocated 32");
        }
        let Value::Primitive(PrimitiveValue::F32(data)) = element.value() else {
            bail!("FloatPixelData has an invalid value representation");
        };
        if data.len() != count {
            bail!("FloatPixelData length differs from image dimensions");
        }
        values = data[start..end].iter().map(|&v| f64::from(v)).collect();
        exact_transport = false;
    } else if let Some(element) = double {
        if allocated != 64 {
            bail!("DoubleFloatPixelData requires BitsAllocated 64");
        }
        let Value::Primitive(PrimitiveValue::F64(data)) = element.value() else {
            bail!("DoubleFloatPixelData has an invalid value representation");
        };
        if data.len() != count {
            bail!("DoubleFloatPixelData length differs from image dimensions");
        }
        values = data[start..end].to_vec();
        exact_transport = true;
    } else {
        let bits = object.element(Tag(0x0028, 0x0101))?.to_int::<u16>()?;
        let high = object.element(Tag(0x0028, 0x0102))?.to_int::<u16>()?;
        let representation = object.element(Tag(0x0028, 0x0103))?.to_int::<u16>()?;
        if bits == 0 || bits > 32 || high >= 32 || high + 1 < bits || representation > 1 {
            bail!("Unsupported or inconsistent 32-bit stored pixel layout");
        }
        let element = object.element(Tag(0x7fe0, 0x0010))?;
        let (data, rle) = match element.value() {
            Value::Primitive(data) => (Some(data), None),
            Value::PixelSequence(sequence)
                if object.meta().transfer_syntax() == "1.2.840.10008.1.2.5" =>
            {
                (
                    None,
                    Some(rle32_frame(
                        sequence,
                        frames,
                        frame.index as usize,
                        per_frame,
                    )?),
                )
            }
            _ => bail!("This encapsulated 32-bit integer transfer syntax is not supported"),
        };
        let big_endian_ow = element.vr() == dicom_core::VR::OW
            && object.meta().transfer_syntax() == "1.2.840.10008.1.2.2";
        let shift = high + 1 - bits;
        let mask = (1u64 << bits) - 1;
        let sign = 1u64 << (bits - 1);
        values = Vec::with_capacity(per_frame);
        for index in start..end {
            let raw = match (data, rle.as_ref()) {
                (_, Some(words)) => words[index - start],
                // OW words are values in either byte order, and a 32-bit cell continues from its
                // low bits in one word into the next word (PS3.5 8.2).
                (Some(PrimitiveValue::U16(words)), _) if words.len() == count * 2 => {
                    u32::from(words[index * 2]) | (u32::from(words[index * 2 + 1]) << 16)
                }
                // Raw OW bytes keep each word in the transfer syntax's byte order; OB bytes are
                // unaffected by it.
                (Some(PrimitiveValue::U8(bytes)), _) if bytes.len() == count * 4 => {
                    let b: [u8; 4] = bytes[index * 4..index * 4 + 4].try_into().unwrap();
                    if big_endian_ow {
                        u32::from_le_bytes([b[1], b[0], b[3], b[2]])
                    } else {
                        u32::from_le_bytes(b)
                    }
                }
                (Some(PrimitiveValue::U32(words)), _) if words.len() == count => words[index],
                (Some(PrimitiveValue::I32(words)), _) if words.len() == count => {
                    words[index] as u32
                }
                _ => {
                    bail!("32-bit PixelData length or representation differs from image dimensions")
                }
            };
            let packed = (u64::from(raw) >> shift) & mask;
            let stored = if representation == 1 && packed & sign != 0 {
                packed as i64 - (1i64 << bits)
            } else {
                packed as i64
            };
            values.push(stored as f64);
        }
        exact_transport = true;
    }
    let floating = float.is_some() || double.is_some();
    apply_modality(&mut values, object, frame, floating)?;
    let allow_ieee = floating || frame.metadata.padding_is_nan;
    Ok(Some(FrameValues {
        values,
        preserve_precision: exact_transport,
        allow_ieee,
    }))
}

fn apply_modality(
    values: &mut [f64],
    object: &dicom_object::DefaultDicomObject,
    frame: &Frame,
    floating: bool,
) -> Result<()> {
    use dicom_core::Tag;
    if let Some(mapping) = &frame.activity {
        let signed = object
            .get(Tag(0x0028, 0x0103))
            .and_then(|v| v.to_int::<u16>().ok())
            == Some(1);
        let bits = object
            .get(Tag(0x0028, 0x0100))
            .context("Missing BitsAllocated")?
            .to_int::<u32>()?;
        let padding =
            crate::ingest::padding_range(object, frame.index as usize, 1., 0., signed, bits);
        for value in values {
            *value = if padding.is_some_and(|range| (range[0]..=range[1]).contains(value)) {
                f64::NAN
            } else {
                mapping.value(*value)
            };
            if value.is_infinite() {
                bail!("Activity mapping exceeds the finite range");
            }
        }
    } else if let Some(lut) = crate::modality_lut::read(
        object,
        frame.index as usize,
        object.meta().transfer_syntax() != "1.2.840.10008.1.2.2",
    )? {
        if floating {
            bail!("Modality LUT requires integer stored pixel values");
        }
        let signed = object
            .get(Tag(0x0028, 0x0103))
            .and_then(|v| v.to_int::<u16>().ok())
            == Some(1);
        let bits = object
            .get(Tag(0x0028, 0x0100))
            .context("Missing BitsAllocated")?
            .to_int::<u32>()?;
        let padding =
            crate::ingest::padding_range(object, frame.index as usize, 1., 0., signed, bits);
        for value in values {
            if !value.is_finite() || value.fract() != 0. {
                bail!("Invalid stored value for Modality LUT");
            }
            *value = if padding.is_some_and(|range| *value >= range[0] && *value <= range[1]) {
                f64::NAN
            } else {
                lut.value(*value as i64)
            };
        }
    } else {
        for value in values {
            let was_finite = value.is_finite();
            *value = *value * frame.slope + frame.intercept;
            if !value.is_finite() && (was_finite || !floating) {
                bail!("Pixel rescale produced non-finite physical values");
            }
        }
    }
    Ok(())
}

fn scalar_values(
    object: &dicom_object::DefaultDicomObject,
    decoded: &DecodedPixelData<'_>,
    index: u32,
    frame: &Frame,
) -> Result<Vec<f64>> {
    let bits = decoded.bits_stored();
    let high = decoded.high_bit();
    if bits == 0 || bits > 16 || high >= decoded.bits_allocated() || high + 1 < bits {
        bail!("Unsupported or inconsistent stored pixel bit layout");
    }
    let data = decoded
        .frame_data(index)
        .context("Cannot convert scalar pixels without a presentation transform")?;
    let signed = decoded.pixel_representation() as u16 == 1;
    let shift = high + 1 - bits;
    let range = 1i32 << bits;
    let unpack = |word: u16| {
        let stored = i32::from(word >> shift) & (range - 1);
        let value = if signed && stored >= range / 2 {
            stored - range
        } else {
            stored
        };
        f64::from(value)
    };
    let mut values: Vec<f64> = match decoded.bits_allocated() {
        8 => data.iter().map(|&byte| unpack(u16::from(byte))).collect(),
        // The decoder has already converted the file's words to native byte order.
        16 => data
            .as_chunks::<2>()
            .0
            .iter()
            .map(|word| unpack(u16::from_ne_bytes([word[0], word[1]])))
            .collect(),
        _ => bail!("Unsupported scalar BitsAllocated"),
    };
    apply_modality(&mut values, object, frame, false)?;
    Ok(values)
}

fn decoded_values(
    source: &SourceSeries,
    object: &dicom_object::DefaultDicomObject,
    decoded: &DecodedPixelData<'_>,
    index: u32,
    frame: &Frame,
) -> Result<Vec<f64>> {
    validate_decoded(source, decoded)?;
    if source.info.components == 3 {
        Ok(
            crate::color::rgb_frame(object, decoded, index, frame.index)?
                .into_iter()
                .map(f64::from)
                .collect(),
        )
    } else if source.info.components == 1 {
        scalar_values(object, decoded, index, frame)
    } else {
        bail!("Only scalar and RGB images are supported")
    }
}

/// A source file that cannot be opened or parsed when its pixels are needed: often a CD or
/// USB drive that was removed after import.
fn cannot_read(path: &Path, error: anyhow::Error) -> anyhow::Error {
    if crate::source_file::is_changed(&error) {
        return crate::source_file::changed().into();
    }
    let reason = match error.downcast_ref::<std::io::Error>() {
        Some(io) if io.kind() == std::io::ErrorKind::NotFound => {
            note!("file.missing", "{detail}", detail = error.to_string()).into()
        }
        _ => crate::message::Param::error(&error),
    };
    coded!(
        "decode.cannotRead",
        "Cannot read {path}: {reason}",
        path = path.display().to_string(),
        reason = reason
    )
    .into()
}

/// A picture's RGB samples, decoded in the desktop app's sandboxed picture decoder (pictures.rs).
fn ordinary_rgb(
    source: &SourceSeries,
    frame: &Frame,
    check: fn() -> Result<()>,
) -> Result<Vec<u8>> {
    let expected = frame_samples(source)?;
    if source.info.components != 3 {
        bail!("Ordinary images are read as RGB");
    }
    let path = &frame.source.path;
    let request = crate::pictures::read(&frame.source, crate::pictures::Want::Pixels, check)
        .map_err(|error| {
            if crate::message::coded(&error).is_some() {
                error
            } else {
                cannot_read(path, error)
            }
        })?;
    let picture = request
        .decode()
        .context("Cannot decode this ordinary image")?;
    if picture.width as usize != source.info.dimensions[0]
        || picture.height as usize != source.info.dimensions[1]
    {
        bail!("Image dimensions changed after import");
    }
    anyhow::ensure!(
        picture.rgb.len() == expected,
        "Decoded pixel count differs from image dimensions"
    );
    Ok(picture.rgb)
}

fn one_frame_values(
    source: &SourceSeries,
    frame: &Frame,
    check: fn() -> Result<()>,
) -> Result<FrameValues> {
    frame_values_or(source, frame, check, &mut |_, _| Ok(false))?
        .context("A frame was written where its values were asked for")
}

/// One frame's values, read from its file (see `one_frame_values`); or none, where `direct` writes the frame itself
/// from its decoded pixels (as `write_scalar_frame` does) and says so.
fn frame_values_or(
    source: &SourceSeries,
    frame: &Frame,
    check: fn() -> Result<()>,
    direct: &mut dyn FnMut(
        &dicom_object::DefaultDicomObject,
        &DecodedPixelData<'_>,
    ) -> Result<bool>,
) -> Result<Option<FrameValues>> {
    if frame.ordinary_image {
        return Ok(Some(FrameValues::from(
            ordinary_rgb(source, frame, check)?
                .into_iter()
                .map(f64::from)
                .collect::<Vec<_>>(),
        )));
    }
    let file = frame
        .source
        .open()
        .map_err(|error| cannot_read(&frame.source.path, error))?;
    let mut object = dicom_object::OpenFileOptions::new()
        .from_reader(file)
        .map_err(|error| cannot_read(&frame.source.path, error.into()))?;
    check_object(&object, false)?;
    crate::codec_guard::check(&object, Some(frame.index))?;
    widen_encapsulated_bits(&mut object);
    crate::jpeg_color::name_components(&mut object, Some(frame.index))?;
    if source.info.photometric_interpretation == "PALETTE COLOR"
        && source.info.segmentation.is_none()
    {
        return Ok(Some(FrameValues::from(
            crate::palette::decode_palette_frame(&object, frame.index)?
                .into_iter()
                .map(f64::from)
                .collect::<Vec<_>>(),
        )));
    }
    if let Some(values) = special_scalar_values(source, &object, frame)? {
        return Ok(Some(values));
    }
    let decoded = object
        .decode_pixel_data_frame(frame.index)
        .map_err(|error| {
            coded!(
                "decode.unsupportedPixels",
                "Unsupported or damaged DICOM pixel data (transfer syntax {syntax}): {reason}",
                syntax = object.meta().transfer_syntax().to_string(),
                reason = error.to_string(),
            )
        })?;
    if direct(&object, &decoded)? {
        return Ok(None);
    }
    Ok(Some(FrameValues {
        values: decoded_values(source, &object, &decoded, 0, frame)?,
        preserve_precision: false,
        allow_ieee: frame.metadata.padding_is_nan,
    }))
}

/// Writes a scalar frame straight into its place in a volume where nothing but a whole rescale applies to its stored
/// values: the samples `scalar_values` and `copy_values` give, without a float64 copy of the frame between them. False,
/// having written nothing, where more applies (an activity mapping, a modality LUT, NaN padding), where the rescale is
/// not whole or not below WHOLE_LIMIT, or where the frame is not as `scalar_values` reads it: those go that way, which
/// also says what is wrong. `index` is the frame's place among the decoded frames.
fn write_scalar_frame<T: Sample>(
    source: &SourceSeries,
    object: &dicom_object::DefaultDicomObject,
    decoded: &DecodedPixelData<'_>,
    index: u32,
    frame: &Frame,
    target: &mut [MaybeUninit<T>],
) -> Result<bool> {
    let whole = |value: f64| value.fract() == 0. && value.abs() < WHOLE_LIMIT;
    if source.info.components != 1
        || frame.activity.is_some()
        || frame.metadata.padding_is_nan
        || !whole(frame.slope)
        || !whole(frame.intercept)
        || validate_decoded(source, decoded).is_err()
    {
        return Ok(false);
    }
    let big_endian = object.meta().transfer_syntax() == "1.2.840.10008.1.2.2";
    if !matches!(
        crate::modality_lut::read(object, frame.index as usize, !big_endian),
        Ok(None)
    ) {
        return Ok(false);
    }
    let (bits, high) = (decoded.bits_stored(), decoded.high_bit());
    if bits == 0 || bits > 16 || high >= decoded.bits_allocated() || high + 1 < bits {
        return Ok(false);
    }
    let Ok(data) = decoded.frame_data(index) else {
        return Ok(false);
    };
    let signed = decoded.pixel_representation() as u16 == 1;
    let shift = high + 1 - bits;
    let range = 1i32 << bits;
    let (slope, intercept) = (frame.slope as i64, frame.intercept as i64);
    // A stored value unpacked as scalar_values does, and rescaled as apply_modality does, in whole numbers.
    let sample = |word: u16| {
        let stored = i32::from(word >> shift) & (range - 1);
        let stored = if signed && stored >= range / 2 {
            stored - range
        } else {
            stored
        };
        T::from_whole(i64::from(stored) * slope + intercept)
    };
    match decoded.bits_allocated() {
        8 if data.len() == target.len() => {
            for (target, &byte) in target.iter_mut().zip(data) {
                target.write(sample(u16::from(byte))?);
            }
        }
        // The decoder has already converted the file's words to native byte order.
        16 if data.as_chunks::<2>().0.len() == target.len() => {
            for (target, word) in target.iter_mut().zip(data.as_chunks::<2>().0) {
                target.write(sample(u16::from_ne_bytes(*word))?);
            }
        }
        _ => return Ok(false),
    }
    Ok(true)
}

/// Writes one frame's values into its place in a volume: every value of `target`, or none counts (an error).
fn copy_values<T: Sample>(target: &mut [MaybeUninit<T>], frame: FrameValues) -> Result<()> {
    if target.len() != frame.values.len() {
        bail!("Decoded pixel count differs from image dimensions");
    }
    for (target, value) in target.iter_mut().zip(frame.values) {
        if frame.allow_ieee && !value.is_finite() {
            target.write(T::from_ieee(value)?);
            continue;
        }
        if T::IS_FLOAT32
            && (!(value as f32).is_finite()
                || (frame.preserve_precision && (value as f32) as f64 != value))
        {
            return Err(Float64Required.into());
        }
        target.write(T::from_value(value)?);
    }
    Ok(())
}

/// A frame worker and the threads its codec can start share one CPU budget.
pub(crate) fn frame_workers(threads: usize, codec_threads: impl Iterator<Item = u8>) -> usize {
    let per_frame = 1 + usize::from(codec_threads.max().unwrap_or(0));
    (threads / per_frame).max(1)
}

#[inline]
fn is_whole_rescale(value: f64) -> bool {
    value.is_finite() && value.fract() == 0. && value.abs() < WHOLE_LIMIT
}

fn with_raw_scratch<R>(byte_len: usize, work: impl FnOnce(&mut [u8]) -> Result<R>) -> Result<R> {
    RAW_SCRATCH.with(|cell| {
        let mut scratch = cell.borrow_mut();
        if scratch.len() < byte_len {
            let additional = byte_len - scratch.len();
            scratch.try_reserve_exact(additional).map_err(|_| {
                coded!(
                    "decode.noMemory",
                    "Not enough memory for the decoded volume"
                )
            })?;
            scratch.resize(byte_len, 0);
        }
        let result = work(&mut scratch[..byte_len]);
        if scratch.capacity() > MAX_RETAINED_SCRATCH_BYTES {
            *scratch = Vec::new();
        }
        result
    })
}

#[inline]
fn unpack_word(word: u16, shift: u8, mask: u16, bits_stored: u8, signed: bool) -> i32 {
    if signed {
        let shl = 16 - bits_stored;
        i32::from((((word >> shift) << shl) as i16) >> shl)
    } else {
        i32::from((word >> shift) & mask)
    }
}

fn raw_stored_min_max(raw: RawPixelLayout, bytes: &[u8]) -> (i32, i32) {
    let shift = raw.high_bit + 1 - raw.bits_stored;
    let mask = ((1u32 << raw.bits_stored) - 1) as u16;
    let mut min_v = i32::MAX;
    let mut max_v = i32::MIN;
    match raw.bits_allocated {
        8 => {
            if !raw.signed && shift == 0 && raw.bits_stored == 8 {
                let (mut lo, mut hi) = (u8::MAX, u8::MIN);
                for &b in bytes {
                    lo = lo.min(b);
                    hi = hi.max(b);
                }
                return (i32::from(lo), i32::from(hi));
            }
            for &b in bytes {
                let v = unpack_word(u16::from(b), shift, mask, raw.bits_stored, raw.signed);
                min_v = min_v.min(v);
                max_v = max_v.max(v);
            }
        }
        16 if !raw.big_endian => {
            let chunks = bytes.as_chunks::<2>().0;
            if !raw.signed && shift == 0 {
                let (mut lo, mut hi) = (u16::MAX, u16::MIN);
                if mask == u16::MAX {
                    for w in chunks {
                        let v = u16::from_le_bytes(*w);
                        lo = lo.min(v);
                        hi = hi.max(v);
                    }
                } else {
                    for w in chunks {
                        let v = u16::from_le_bytes(*w) & mask;
                        lo = lo.min(v);
                        hi = hi.max(v);
                    }
                }
                return (i32::from(lo), i32::from(hi));
            }
            if raw.signed && shift == 0 && raw.bits_stored == 16 {
                let (mut lo, mut hi) = (i16::MAX, i16::MIN);
                for w in chunks {
                    let v = i16::from_le_bytes(*w);
                    lo = lo.min(v);
                    hi = hi.max(v);
                }
                return (i32::from(lo), i32::from(hi));
            }
            for w in chunks {
                let v = unpack_word(
                    u16::from_le_bytes(*w),
                    shift,
                    mask,
                    raw.bits_stored,
                    raw.signed,
                );
                min_v = min_v.min(v);
                max_v = max_v.max(v);
            }
        }
        16 => {
            for w in bytes.as_chunks::<2>().0 {
                let v = unpack_word(
                    u16::from_be_bytes(*w),
                    shift,
                    mask,
                    raw.bits_stored,
                    raw.signed,
                );
                min_v = min_v.min(v);
                max_v = max_v.max(v);
            }
        }
        _ => {}
    }
    (min_v, max_v)
}

/// Converts pre-validated native uncompressed scalar bytes directly into `target` without parsing the DICOM DOM.
fn write_raw_scalar_bytes<T: Sample>(
    raw: RawPixelLayout,
    frame: &Frame,
    raw_bytes: &[u8],
    target: &mut [MaybeUninit<T>],
) -> Result<()> {
    let shift = raw.high_bit + 1 - raw.bits_stored;
    let mask = ((1u32 << raw.bits_stored) - 1) as u16;
    if is_whole_rescale(frame.slope) && is_whole_rescale(frame.intercept) {
        let (slope, intercept) = (frame.slope as i64, frame.intercept as i64);
        if slope == 1
            && intercept == 0
            && shift == 0
            && !raw.big_endian
            && ((raw.bits_allocated == 16 && raw.bits_stored == 16 && raw.signed && T::IS_I16)
                || (raw.bits_allocated == 16 && raw.bits_stored == 16 && !raw.signed && T::IS_U16)
                || (raw.bits_allocated == 8 && raw.bits_stored == 8 && !raw.signed && T::IS_U8))
            && T::copy_le_bytes(raw_bytes, target)
        {
            return Ok(());
        }
        let (min_stored, max_stored) = if raw.signed {
            (
                -(1i64 << (raw.bits_stored - 1)),
                (1i64 << (raw.bits_stored - 1)) - 1,
            )
        } else {
            (0i64, (1i64 << raw.bits_stored) - 1)
        };
        let a = min_stored * slope + intercept;
        let b = max_stored * slope + intercept;
        let (min_out, max_out) = (a.min(b), a.max(b));
        if T::fits_whole_range(min_out, max_out) {
            let fits_i32 = min_out >= i32::MIN as i64
                && max_out <= i32::MAX as i64
                && slope.abs() <= 32768
                && intercept.abs() <= 1_000_000_000;
            match raw.bits_allocated {
                16 if !raw.big_endian => {
                    let chunks = raw_bytes.as_chunks::<2>().0;
                    if fits_i32 {
                        let (slope32, bias32) = (slope as i32, intercept as i32);
                        if !raw.signed && shift == 0 && slope32 == 1 {
                            if mask == u16::MAX {
                                for (dst, w) in target.iter_mut().zip(chunks) {
                                    dst.write(T::from_i32_in_range(
                                        i32::from(u16::from_le_bytes(*w)) + bias32,
                                    ));
                                }
                            } else {
                                for (dst, w) in target.iter_mut().zip(chunks) {
                                    dst.write(T::from_i32_in_range(
                                        i32::from(u16::from_le_bytes(*w) & mask) + bias32,
                                    ));
                                }
                            }
                            return Ok(());
                        }
                        if raw.signed && shift == 0 && raw.bits_stored == 16 && slope32 == 1 {
                            for (dst, w) in target.iter_mut().zip(chunks) {
                                dst.write(T::from_i32_in_range(
                                    i32::from(i16::from_le_bytes(*w)) + bias32,
                                ));
                            }
                            return Ok(());
                        }
                        for (dst, w) in target.iter_mut().zip(chunks) {
                            let stored = unpack_word(
                                u16::from_le_bytes(*w),
                                shift,
                                mask,
                                raw.bits_stored,
                                raw.signed,
                            );
                            dst.write(T::from_i32_in_range(stored * slope32 + bias32));
                        }
                    } else {
                        for (dst, w) in target.iter_mut().zip(chunks) {
                            let stored = unpack_word(
                                u16::from_le_bytes(*w),
                                shift,
                                mask,
                                raw.bits_stored,
                                raw.signed,
                            );
                            dst.write(T::from_whole_in_range(
                                i64::from(stored) * slope + intercept,
                            ));
                        }
                    }
                    return Ok(());
                }
                16 => {
                    let chunks = raw_bytes.as_chunks::<2>().0;
                    for (dst, w) in target.iter_mut().zip(chunks) {
                        let stored = unpack_word(
                            u16::from_be_bytes(*w),
                            shift,
                            mask,
                            raw.bits_stored,
                            raw.signed,
                        );
                        dst.write(T::from_whole_in_range(
                            i64::from(stored) * slope + intercept,
                        ));
                    }
                    return Ok(());
                }
                8 => {
                    for (dst, &byte) in target.iter_mut().zip(raw_bytes) {
                        let stored =
                            unpack_word(u16::from(byte), shift, mask, raw.bits_stored, raw.signed);
                        dst.write(T::from_whole_in_range(
                            i64::from(stored) * slope + intercept,
                        ));
                    }
                    return Ok(());
                }
                _ => bail!("Unsupported scalar BitsAllocated"),
            }
        }
        // Output may overflow T on individual pixels; check each pixel cleanly.
        match raw.bits_allocated {
            16 if !raw.big_endian => {
                for (dst, w) in target.iter_mut().zip(raw_bytes.as_chunks::<2>().0) {
                    let stored = unpack_word(
                        u16::from_le_bytes(*w),
                        shift,
                        mask,
                        raw.bits_stored,
                        raw.signed,
                    );
                    dst.write(T::from_whole(i64::from(stored) * slope + intercept)?);
                }
            }
            16 => {
                for (dst, w) in target.iter_mut().zip(raw_bytes.as_chunks::<2>().0) {
                    let stored = unpack_word(
                        u16::from_be_bytes(*w),
                        shift,
                        mask,
                        raw.bits_stored,
                        raw.signed,
                    );
                    dst.write(T::from_whole(i64::from(stored) * slope + intercept)?);
                }
            }
            8 => {
                for (dst, &byte) in target.iter_mut().zip(raw_bytes) {
                    let stored =
                        unpack_word(u16::from(byte), shift, mask, raw.bits_stored, raw.signed);
                    dst.write(T::from_whole(i64::from(stored) * slope + intercept)?);
                }
            }
            _ => bail!("Unsupported scalar BitsAllocated"),
        }
        return Ok(());
    }
    // Fractional rescale (e.g. PET or MR with non-integer RescaleSlope/RescaleIntercept).
    #[inline]
    fn convert_rescaled<T: Sample>(value: f64) -> Result<T> {
        if !value.is_finite() {
            bail!("Pixel rescale produced a non-finite value");
        }
        if T::IS_FLOAT32 && !(value as f32).is_finite() {
            return Err(Float64Required.into());
        }
        T::from_value(value)
    }
    let (slope, intercept) = (frame.slope, frame.intercept);
    match raw.bits_allocated {
        16 if !raw.big_endian => {
            for (dst, w) in target.iter_mut().zip(raw_bytes.as_chunks::<2>().0) {
                let stored = unpack_word(
                    u16::from_le_bytes(*w),
                    shift,
                    mask,
                    raw.bits_stored,
                    raw.signed,
                );
                let value = f64::from(stored) * slope + intercept;
                dst.write(convert_rescaled(value)?);
            }
        }
        16 => {
            for (dst, w) in target.iter_mut().zip(raw_bytes.as_chunks::<2>().0) {
                let stored = unpack_word(
                    u16::from_be_bytes(*w),
                    shift,
                    mask,
                    raw.bits_stored,
                    raw.signed,
                );
                let value = f64::from(stored) * slope + intercept;
                dst.write(convert_rescaled(value)?);
            }
        }
        8 => {
            for (dst, &byte) in target.iter_mut().zip(raw_bytes) {
                let stored = unpack_word(u16::from(byte), shift, mask, raw.bits_stored, raw.signed);
                let value = f64::from(stored) * slope + intercept;
                dst.write(convert_rescaled(value)?);
            }
        }
        _ => bail!("Unsupported scalar BitsAllocated"),
    }
    Ok(())
}

fn decode_raw_from_reader<T: Sample>(
    file: &mut crate::source_file::SourceReader,
    frame: &Frame,
    raw: RawPixelLayout,
    target: &mut [MaybeUninit<T>],
) -> Result<()> {
    file.seek(SeekFrom::Start(raw.offset))
        .map_err(|error| cannot_read(&frame.source.path, error.into()))?;
    with_raw_scratch(raw.byte_len, |scratch| {
        file.read_exact(scratch)
            .map_err(|error| cannot_read(&frame.source.path, error.into()))?;
        write_raw_scalar_bytes(raw, frame, scratch, target)
    })
}

fn decode_raw_single_file<T: Sample>(
    frame: &Frame,
    raw: RawPixelLayout,
    target: &mut [MaybeUninit<T>],
) -> Result<()> {
    let mut file = frame
        .source
        .open()
        .map_err(|error| cannot_read(&frame.source.path, error))?;
    decode_raw_from_reader(&mut file, frame, raw, target)
}

fn decode_raw_frame_buffer(
    frame: &Frame,
    raw: RawPixelLayout,
    expected: usize,
) -> Result<PixelBuffer> {
    let mut file = frame
        .source
        .open()
        .map_err(|error| cannot_read(&frame.source.path, error))?;
    file.seek(SeekFrom::Start(raw.offset))
        .map_err(|error| cannot_read(&frame.source.path, error.into()))?;
    with_raw_scratch(raw.byte_len, |scratch| {
        file.read_exact(scratch)
            .map_err(|error| cannot_read(&frame.source.path, error.into()))?;
        if is_whole_rescale(frame.slope) && is_whole_rescale(frame.intercept) {
            let (slope, intercept) = (frame.slope as i64, frame.intercept as i64);
            let (t_min_s, t_max_s) = if raw.signed {
                (
                    -(1i64 << (raw.bits_stored - 1)),
                    (1i64 << (raw.bits_stored - 1)) - 1,
                )
            } else {
                (0i64, (1i64 << raw.bits_stored) - 1)
            };
            let ta = t_min_s * slope + intercept;
            let tb = t_max_s * slope + intercept;
            let (t_min, t_max) = (ta.min(tb), ta.max(tb));
            let (min_out, max_out) = if t_min >= 0 && t_max <= u16::MAX as i64 {
                (t_min, t_max)
            } else {
                let (lo, hi) = raw_stored_min_max(raw, scratch);
                let a = i64::from(lo) * slope + intercept;
                let b = i64::from(hi) * slope + intercept;
                (a.min(b), a.max(b))
            };
            if min_out >= 0 && max_out <= u16::MAX as i64 {
                let mut out: Vec<u16> = Vec::new();
                out.try_reserve_exact(expected).map_err(|_| {
                    coded!(
                        "decode.noMemory",
                        "Not enough memory for the decoded volume"
                    )
                })?;
                write_raw_scalar_bytes(
                    raw,
                    frame,
                    scratch,
                    &mut out.spare_capacity_mut()[..expected],
                )?;
                // SAFETY: `write_raw_scalar_bytes` initialized all `expected` elements on Ok(()).
                unsafe { out.set_len(expected) };
                return Ok(PixelBuffer::U16(out));
            }
            if min_out >= i16::MIN as i64 && max_out <= i16::MAX as i64 {
                let mut out: Vec<i16> = Vec::new();
                out.try_reserve_exact(expected).map_err(|_| {
                    coded!(
                        "decode.noMemory",
                        "Not enough memory for the decoded volume"
                    )
                })?;
                write_raw_scalar_bytes(
                    raw,
                    frame,
                    scratch,
                    &mut out.spare_capacity_mut()[..expected],
                )?;
                // SAFETY: `write_raw_scalar_bytes` initialized all `expected` elements on Ok(()).
                unsafe { out.set_len(expected) };
                return Ok(PixelBuffer::I16(out));
            }
            let mut out: Vec<f32> = Vec::new();
            out.try_reserve_exact(expected).map_err(|_| {
                coded!(
                    "decode.noMemory",
                    "Not enough memory for the decoded volume"
                )
            })?;
            write_raw_scalar_bytes(
                raw,
                frame,
                scratch,
                &mut out.spare_capacity_mut()[..expected],
            )?;
            // SAFETY: `write_raw_scalar_bytes` initialized all `expected` elements on Ok(()).
            unsafe { out.set_len(expected) };
            return Ok(PixelBuffer::F32(out));
        }
        // Fractional rescale: evaluate in f64 to match `decode_frame` widening priority (u16 -> i16 -> f32 -> f64).
        let shift = raw.high_bit + 1 - raw.bits_stored;
        let mask = ((1u32 << raw.bits_stored) - 1) as u16;
        let (slope, intercept) = (frame.slope, frame.intercept);
        let mut all_u16 = true;
        let mut all_i16 = true;
        let mut needs_f64 = false;
        let mut out_f32: Vec<f32> = Vec::new();
        out_f32.try_reserve_exact(expected).map_err(|_| {
            coded!(
                "decode.noMemory",
                "Not enough memory for the decoded volume"
            )
        })?;
        let mut handle_stored = |stored: i32| -> Result<()> {
            let value = f64::from(stored) * slope + intercept;
            if !value.is_finite() {
                bail!("Pixel rescale produced non-finite physical values");
            }
            let as_f32 = value as f32;
            if !as_f32.is_finite() {
                needs_f64 = true;
            }
            if all_u16 && (value.fract() != 0. || value < 0. || value > u16::MAX as f64) {
                all_u16 = false;
            }
            if all_i16
                && (value.fract() != 0. || value < i16::MIN as f64 || value > i16::MAX as f64)
            {
                all_i16 = false;
            }
            out_f32.push(as_f32);
            Ok(())
        };
        match raw.bits_allocated {
            16 if !raw.big_endian => {
                for w in scratch.as_chunks::<2>().0 {
                    handle_stored(unpack_word(
                        u16::from_le_bytes(*w),
                        shift,
                        mask,
                        raw.bits_stored,
                        raw.signed,
                    ))?;
                }
            }
            16 => {
                for w in scratch.as_chunks::<2>().0 {
                    handle_stored(unpack_word(
                        u16::from_be_bytes(*w),
                        shift,
                        mask,
                        raw.bits_stored,
                        raw.signed,
                    ))?;
                }
            }
            8 => {
                for &b in scratch.iter() {
                    handle_stored(unpack_word(
                        u16::from(b),
                        shift,
                        mask,
                        raw.bits_stored,
                        raw.signed,
                    ))?;
                }
            }
            _ => bail!("Unsupported scalar BitsAllocated"),
        }
        if all_u16 {
            return Ok(PixelBuffer::U16(
                out_f32.into_iter().map(|v| v as u16).collect(),
            ));
        }
        if all_i16 {
            return Ok(PixelBuffer::I16(
                out_f32.into_iter().map(|v| v as i16).collect(),
            ));
        }
        if needs_f64 {
            let mut out_f64: Vec<f64> = Vec::new();
            out_f64.try_reserve_exact(expected).map_err(|_| {
                coded!(
                    "decode.noMemory",
                    "Not enough memory for the decoded volume"
                )
            })?;
            write_raw_scalar_bytes(
                raw,
                frame,
                scratch,
                &mut out_f64.spare_capacity_mut()[..expected],
            )?;
            // SAFETY: `write_raw_scalar_bytes` initialized all `expected` elements on Ok(()).
            unsafe { out_f64.set_len(expected) };
            return Ok(PixelBuffer::F64(out_f64));
        }
        Ok(PixelBuffer::F32(out_f32))
    })
}

fn volume_as<T: Sample>(source: &SourceSeries) -> Result<Vec<T>> {
    crate::progress::check()?;
    let per_frame = frame_samples(source)?;
    let count = per_frame
        .checked_mul(source.frames.len())
        .context("Volume dimensions overflow")?;
    if count
        .checked_mul(std::mem::size_of::<T>())
        .is_none_or(|n| n > MAX_VOLUME_BYTES)
    {
        bail!("Volume exceeds the {VOLUME_LIMIT} decoded output limit");
    }
    let mut output: Vec<T> = Vec::new();
    output.try_reserve_exact(count).map_err(|_| {
        coded!(
            "decode.noMemory",
            "Not enough memory for the decoded volume"
        )
    })?;
    // The frames are written straight into the reserved space, which is not filled with zeros first: that would be a
    // pass over the whole volume on one thread. Each frame is marked once it is written, and the volume gets its length
    // only when every frame is.
    let space = &mut output.spare_capacity_mut()[..count];
    let written: Vec<AtomicBool> = source
        .frames
        .iter()
        .map(|_| AtomicBool::new(false))
        .collect();
    crate::progress::check()?;
    let mut groups: HashMap<&Path, Vec<usize>> = HashMap::new();
    for (index, frame) in source.frames.iter().enumerate() {
        groups.entry(&frame.source.path).or_default().push(index);
    }
    let mut frame_slots: Vec<Option<&mut [MaybeUninit<T>]>> =
        space.chunks_mut(per_frame).map(Some).collect();
    type FrameSlot<'a, S> = (usize, &'a mut [MaybeUninit<S>]);
    // Frames stored one to a file are decoded on up to `workers` threads; a file holding several is decoded below.
    let mut individual_tasks: Vec<FrameSlot<'_, T>> = Vec::new();
    let mut multi_groups: Vec<(&Path, Vec<FrameSlot<'_, T>>)> = Vec::new();
    for (path, indices) in groups {
        if indices.len() == 1 {
            let idx = indices[0];
            let slot = frame_slots[idx]
                .take()
                .context("Duplicate frame slot index")?;
            individual_tasks.push((idx, slot));
        } else {
            let mut group_slots = Vec::with_capacity(indices.len());
            for idx in indices {
                let slot = frame_slots[idx]
                    .take()
                    .context("Duplicate frame slot index")?;
                group_slots.push((idx, slot));
            }
            multi_groups.push((path, group_slots));
        }
    }
    if !individual_tasks.is_empty() {
        let workers = frame_workers(
            crate::parallel::available(2).min(8),
            individual_tasks
                .iter()
                .map(|(index, _)| source.frames[*index].jpeg_component_threads),
        )
        .min((1024 * 1024 * 1024 / (per_frame * 24)).max(1));
        crate::parallel::try_for_each(
            "frame-decode",
            workers,
            individual_tasks.into_iter(),
            |(index, target)| -> Result<()> {
                let frame = &source.frames[index];
                crate::progress::check()?;
                if source.info.components == 1
                    && let Some(raw) = frame.raw_pixels
                {
                    decode_raw_single_file(frame, raw, target)?;
                } else {
                    let mut direct =
                        |object: &dicom_object::DefaultDicomObject,
                         decoded: &DecodedPixelData<'_>| {
                            write_scalar_frame(source, object, decoded, 0, frame, target)
                        };
                    let values =
                        frame_values_or(source, frame, crate::progress::check, &mut direct)?;
                    if let Some(values) = values {
                        copy_values(target, values)?;
                    }
                }
                written[index].store(true, Ordering::Relaxed);
                crate::progress::step()?;
                Ok(())
            },
        )?;
    }

    for (path, mut group_slots) in multi_groups {
        crate::progress::check()?;
        let all_raw = source.info.components == 1
            && group_slots
                .iter()
                .all(|(idx, _)| source.frames[*idx].raw_pixels.is_some());
        if all_raw {
            // Uncompressed multi-frame: split frames across workers so each worker opens the verified source once
            // and streams its assigned frames in parallel without loading the entire file into a DICOM DOM.
            let workers = crate::parallel::available(2)
                .min(8)
                .min(group_slots.len())
                .min((1024 * 1024 * 1024 / (per_frame * 24)).max(1));
            let chunk_len = group_slots.len().div_ceil(workers);
            let mut work_chunks: Vec<Vec<FrameSlot<'_, T>>> = Vec::with_capacity(workers);
            while !group_slots.is_empty() {
                let split = chunk_len.min(group_slots.len());
                let tail = group_slots.split_off(split);
                work_chunks.push(group_slots);
                group_slots = tail;
            }
            crate::parallel::try_for_each(
                "frame-decode",
                work_chunks.len(),
                work_chunks.into_iter(),
                |chunk| -> Result<()> {
                    let first_idx = chunk[0].0;
                    let mut file = source.frames[first_idx]
                        .source
                        .open()
                        .map_err(|error| cannot_read(path, error))?;
                    for (index, target) in chunk {
                        crate::progress::check()?;
                        let frame = &source.frames[index];
                        let raw = frame
                            .raw_pixels
                            .context("Missing pre-validated raw pixel layout")?;
                        decode_raw_from_reader(&mut file, frame, raw, target)?;
                        written[index].store(true, Ordering::Relaxed);
                        crate::progress::step()?;
                    }
                    Ok(())
                },
            )?;
            continue;
        }
        let first_idx = group_slots[0].0;
        let file = source.frames[first_idx]
            .source
            .open()
            .map_err(|error| cannot_read(path, error))?;
        let mut object = dicom_object::OpenFileOptions::new()
            .from_reader(file)
            .map_err(|error| cannot_read(path, error.into()))?;
        check_object(&object, true)?;
        crate::codec_guard::check(&object, None)?;
        widen_encapsulated_bits(&mut object);
        crate::jpeg_color::name_components(&mut object, None)?;
        let first = &source.frames[first_idx];
        if let Some(values) = special_scalar_values(source, &object, first)? {
            let mut iter = group_slots.into_iter();
            let Some((first_index, first_target)) = iter.next() else {
                continue;
            };
            copy_values(first_target, values)?;
            written[first_index].store(true, Ordering::Relaxed);
            crate::progress::step()?;
            for (index, target) in iter {
                crate::progress::check()?;
                let values = special_scalar_values(source, &object, &source.frames[index])?
                    .context("Inconsistent scalar pixel encoding")?;
                copy_values(target, values)?;
                written[index].store(true, Ordering::Relaxed);
                crate::progress::step()?;
            }
            continue;
        }
        let decoded = object.decode_pixel_data().map_err(|error| {
            coded!(
                "decode.unsupportedPixels",
                "Unsupported or damaged DICOM pixel data (transfer syntax {syntax}): {reason}",
                syntax = object.meta().transfer_syntax().to_string(),
                reason = error.to_string(),
            )
        })?;
        for (index, target) in group_slots {
            crate::progress::check()?;
            let frame = &source.frames[index];
            let palette = source.info.photometric_interpretation == "PALETTE COLOR"
                && source.info.segmentation.is_none();
            let direct = !palette
                && write_scalar_frame(source, &object, &decoded, frame.index, frame, target)?;
            if !direct {
                let values = if palette {
                    crate::palette::apply_palette(&decoded, &object, frame.index)?
                        .into_iter()
                        .map(f64::from)
                        .collect()
                } else {
                    decoded_values(source, &object, &decoded, frame.index, frame)?
                };
                copy_values(
                    target,
                    FrameValues {
                        values,
                        preserve_precision: false,
                        allow_ieee: frame.metadata.padding_is_nan,
                    },
                )?;
            }
            written[index].store(true, Ordering::Relaxed);
            crate::progress::step()?;
        }
    }
    crate::progress::check()?;
    // The parallel run has ended, so every thread's marks are seen here.
    anyhow::ensure!(
        written.iter().all(|frame| frame.load(Ordering::Relaxed)),
        "A frame of the volume was not decoded"
    );
    // Safety: `count` values were reserved, and all were written: the volume is its frames' `per_frame` values one after
    // another, `copy_values` writes every value of a frame it returns Ok for, and every frame was marked after it.
    unsafe { output.set_len(count) };
    Ok(output)
}

/// A float32 series whose values may all be whole: every frame's rescale is whole, and no padding is NaN.
fn may_fit_integers(source: &SourceSeries) -> bool {
    source.info.pixel_type == "float32"
        && source.info.components == 1
        && source.frames.iter().all(|frame| {
            !frame.metadata.padding_is_nan
                && frame.slope.fract() == 0.
                && frame.intercept.fract() == 0.
        })
}

/// The fewest bytes `decode_volume` can return for the series, by the type it tries first; it may widen that type. A
/// cache can make room for this much before decoding the series. None for dimensions no volume is decoded for.
pub fn least_volume_bytes(source: &SourceSeries) -> Option<usize> {
    let sample = match source.info.pixel_type.as_str() {
        "uint8" => 1,
        "int16" | "uint16" => 2,
        _ if may_fit_integers(source) => 2,
        _ => 4,
    };
    frame_samples(source)
        .ok()?
        .checked_mul(source.frames.len())?
        .checked_mul(sample)
}

/// Outcome of decoding a bounded slice range into a candidate pixel type.
pub enum ChunkOutcome {
    Decoded(PixelBuffer),
    TypeDoesNotFit,
    Float64Required,
}

/// Samples per frame (columns * rows * components), validated against the frame limit.
pub fn frame_sample_count(source: &SourceSeries) -> Result<usize> {
    frame_samples(source)
}

/// Candidate pixel types in the exact widening order `decode_volume` tries.
pub fn volume_widening_order(source: &SourceSeries) -> &'static [&'static str] {
    if may_fit_integers(source) {
        return &["int16", "uint16", "float32", "float64"];
    }
    match source.info.pixel_type.as_str() {
        "int16" => &["int16", "float32", "float64"],
        "uint16" => &["uint16", "float32", "float64"],
        "uint8" => &["uint8", "float32", "float64"],
        _ => &["float32", "float64"],
    }
}

/// Whether each frame of `source` lives in its own distinct DICOM file (eligible for chunked assembly).
pub fn is_single_file_per_frame(source: &SourceSeries) -> bool {
    if source.frames.len() <= 1
        || source.frames.len() != source.info.dimensions[2]
        || source.frames.iter().any(|frame| frame.ordinary_image)
    {
        return false;
    }
    let mut seen = std::collections::HashSet::with_capacity(source.frames.len());
    source
        .frames
        .iter()
        .all(|frame| seen.insert(frame.source.path.as_path()))
}

fn chunk_as<T: Sample>(source: &SourceSeries, start: usize, count: usize) -> Result<Vec<T>> {
    crate::progress::check()?;
    anyhow::ensure!(
        count > 0
            && start
                .checked_add(count)
                .is_some_and(|end| end <= source.frames.len()),
        "Chunk range is outside this series"
    );
    let per_frame = frame_samples(source)?;
    let total = per_frame
        .checked_mul(count)
        .context("Chunk dimensions overflow")?;
    if total
        .checked_mul(std::mem::size_of::<T>())
        .is_none_or(|n| n > MAX_VOLUME_BYTES)
    {
        bail!("Volume exceeds the {VOLUME_LIMIT} decoded output limit");
    }
    let mut output: Vec<T> = Vec::new();
    output.try_reserve_exact(total).map_err(|_| {
        coded!(
            "decode.noMemory",
            "Not enough memory for the decoded volume"
        )
    })?;
    let slice_frames = &source.frames[start..start + count];
    let space = &mut output.spare_capacity_mut()[..total];
    let written: Vec<AtomicBool> = (0..count).map(|_| AtomicBool::new(false)).collect();
    let workers = frame_workers(
        crate::parallel::available(2).min(8),
        slice_frames
            .iter()
            .map(|frame| frame.jpeg_component_threads),
    )
    .min((1024 * 1024 * 1024 / (per_frame * 24)).max(1));
    crate::parallel::try_for_each(
        "frame-decode",
        workers,
        space.chunks_mut(per_frame).enumerate(),
        |(offset, target)| -> Result<()> {
            crate::progress::check()?;
            let frame = &slice_frames[offset];
            if source.info.components == 1
                && let Some(raw) = frame.raw_pixels
            {
                decode_raw_single_file(frame, raw, target)?;
            } else {
                let mut direct = |object: &dicom_object::DefaultDicomObject,
                                  decoded: &DecodedPixelData<'_>| {
                    write_scalar_frame(source, object, decoded, 0, frame, target)
                };
                let values = frame_values_or(source, frame, crate::progress::check, &mut direct)?;
                if let Some(values) = values {
                    copy_values(target, values)?;
                }
            }
            written[offset].store(true, Ordering::Relaxed);
            crate::progress::step()?;
            Ok(())
        },
    )?;
    crate::progress::check()?;
    anyhow::ensure!(
        written.iter().all(|frame| frame.load(Ordering::Relaxed)),
        "A frame of the chunk was not decoded"
    );
    // Safety: `total` values were reserved and every frame's `per_frame` slice was initialized before its flag was set.
    unsafe { output.set_len(total) };
    Ok(output)
}

/// Decodes frames `start..start + count` of a single-file-per-frame series into `pixel_type` without allocating a full volume.
pub fn decode_frame_chunk(
    source: &SourceSeries,
    start: usize,
    count: usize,
    pixel_type: &str,
) -> Result<ChunkOutcome> {
    let result = match pixel_type {
        "int16" => chunk_as::<i16>(source, start, count).map(PixelBuffer::I16),
        "uint16" => chunk_as::<u16>(source, start, count).map(PixelBuffer::U16),
        "uint8" => chunk_as::<u8>(source, start, count).map(PixelBuffer::U8),
        "float32" => chunk_as::<f32>(source, start, count).map(PixelBuffer::F32),
        "float64" => chunk_as::<f64>(source, start, count).map(PixelBuffer::F64),
        other => bail!("Unsupported chunk pixel type: {other}"),
    };
    match result {
        Ok(pixels) => Ok(ChunkOutcome::Decoded(pixels)),
        Err(error) if error.downcast_ref::<TypeDoesNotFit>().is_some() => {
            Ok(ChunkOutcome::TypeDoesNotFit)
        }
        Err(error) if error.downcast_ref::<Float64Required>().is_some() => {
            Ok(ChunkOutcome::Float64Required)
        }
        Err(error) => Err(error),
    }
}

fn raw_bytes_chunk_as<T: Sample>(
    source: &SourceSeries,
    start: usize,
    count: usize,
    raw_bytes: &[u8],
) -> Result<Vec<T>> {
    crate::progress::check()?;
    anyhow::ensure!(
        source.info.components == 1,
        "Raw byte chunk decode requires scalar pixel data"
    );
    anyhow::ensure!(
        count > 0
            && start
                .checked_add(count)
                .is_some_and(|end| end <= source.frames.len()),
        "Chunk range is outside this series"
    );
    let per_frame = frame_samples(source)?;
    let total = per_frame
        .checked_mul(count)
        .context("Chunk dimensions overflow")?;
    if total
        .checked_mul(std::mem::size_of::<T>())
        .is_none_or(|n| n > MAX_VOLUME_BYTES)
    {
        bail!("Volume exceeds the {VOLUME_LIMIT} decoded output limit");
    }
    let slice_frames = &source.frames[start..start + count];
    let mut slices: Vec<(RawPixelLayout, &[u8])> = Vec::with_capacity(count);
    let mut cursor = 0usize;
    for frame in slice_frames {
        let raw = frame
            .raw_pixels
            .context("Frame does not have a pre-validated raw pixel layout")?;
        let end = cursor
            .checked_add(raw.byte_len)
            .context("Raw chunk byte range overflow")?;
        let frame_bytes = raw_bytes
            .get(cursor..end)
            .context("Raw chunk byte buffer is shorter than expected")?;
        slices.push((raw, frame_bytes));
        cursor = end;
    }
    anyhow::ensure!(
        cursor == raw_bytes.len(),
        "Raw chunk byte buffer length differs from frame layouts"
    );
    let mut output: Vec<T> = Vec::new();
    output.try_reserve_exact(total).map_err(|_| {
        coded!(
            "decode.noMemory",
            "Not enough memory for the decoded volume"
        )
    })?;
    let space = &mut output.spare_capacity_mut()[..total];
    let written: Vec<AtomicBool> = (0..count).map(|_| AtomicBool::new(false)).collect();
    let workers = crate::parallel::available(2).min(8).min(count).max(1);
    crate::parallel::try_for_each(
        "raw-chunk-decode",
        workers,
        space.chunks_mut(per_frame).enumerate(),
        |(offset, target)| -> Result<()> {
            crate::progress::check()?;
            let frame = &slice_frames[offset];
            let (raw, frame_bytes) = slices[offset];
            write_raw_scalar_bytes(raw, frame, frame_bytes, target)?;
            written[offset].store(true, Ordering::Relaxed);
            crate::progress::step()?;
            Ok(())
        },
    )?;
    crate::progress::check()?;
    anyhow::ensure!(
        written.iter().all(|frame| frame.load(Ordering::Relaxed)),
        "A frame of the raw chunk was not decoded"
    );
    // SAFETY: `total` values were reserved and every frame's `per_frame` slice was initialized before its flag was set.
    unsafe { output.set_len(total) };
    Ok(output)
}

/// Decodes frames `start..start + count` from pre-read contiguous raw pixel bytes into `pixel_type`.
pub fn decode_raw_bytes_chunk(
    source: &SourceSeries,
    start: usize,
    count: usize,
    pixel_type: &str,
    raw_bytes: &[u8],
) -> Result<ChunkOutcome> {
    let result = match pixel_type {
        "int16" => raw_bytes_chunk_as::<i16>(source, start, count, raw_bytes).map(PixelBuffer::I16),
        "uint16" => {
            raw_bytes_chunk_as::<u16>(source, start, count, raw_bytes).map(PixelBuffer::U16)
        }
        "uint8" => raw_bytes_chunk_as::<u8>(source, start, count, raw_bytes).map(PixelBuffer::U8),
        "float32" => {
            raw_bytes_chunk_as::<f32>(source, start, count, raw_bytes).map(PixelBuffer::F32)
        }
        "float64" => {
            raw_bytes_chunk_as::<f64>(source, start, count, raw_bytes).map(PixelBuffer::F64)
        }
        other => bail!("Unsupported chunk pixel type: {other}"),
    };
    match result {
        Ok(pixels) => Ok(ChunkOutcome::Decoded(pixels)),
        Err(error) if error.downcast_ref::<TypeDoesNotFit>().is_some() => {
            Ok(ChunkOutcome::TypeDoesNotFit)
        }
        Err(error) if error.downcast_ref::<Float64Required>().is_some() => {
            Ok(ChunkOutcome::Float64Required)
        }
        Err(error) => Err(error),
    }
}

pub fn decode_volume(source: &SourceSeries) -> Result<PixelBuffer> {
    anyhow::ensure!(!source.frames.is_empty(), "This series has no image frames");
    match decode_volume_compact(source) {
        Err(error) if error.downcast_ref::<Float64Required>().is_some() => {
            volume_as::<f64>(source).map(PixelBuffer::F64)
        }
        result => result,
    }
}

fn decode_volume_compact(source: &SourceSeries) -> Result<PixelBuffer> {
    if source.frames.len() != source.info.dimensions[2] {
        bail!("Frame count differs from series dimensions");
    }
    if let [frame] = source.frames.as_slice()
        && frame.ordinary_image
    {
        let pixels = ordinary_rgb(source, frame, crate::progress::check)?;
        crate::progress::step()?;
        return Ok(PixelBuffer::U8(pixels));
    }
    if may_fit_integers(source) {
        // Header ranges can exceed i16 even when every stored physical value fits.
        // Check during the compact decode, without allocating a float volume first.
        match volume_as::<i16>(source) {
            Ok(values) => return Ok(PixelBuffer::I16(values)),
            Err(error) if error.downcast_ref::<TypeDoesNotFit>().is_some() => {}
            Err(error) => return Err(error),
        }
        match volume_as::<u16>(source) {
            Ok(values) => return Ok(PixelBuffer::U16(values)),
            Err(error) if error.downcast_ref::<TypeDoesNotFit>().is_some() => {}
            Err(error) => return Err(error),
        }
    }
    let result = match source.info.pixel_type.as_str() {
        "int16" => volume_as::<i16>(source).map(PixelBuffer::I16),
        "uint16" => volume_as::<u16>(source).map(PixelBuffer::U16),
        "uint8" => volume_as::<u8>(source).map(PixelBuffer::U8),
        _ => return volume_as::<f32>(source).map(PixelBuffer::F32),
    };
    match result {
        Err(error) if error.downcast_ref::<TypeDoesNotFit>().is_some() => {
            volume_as::<f32>(source).map(PixelBuffer::F32)
        }
        result => result,
    }
}

pub fn decode_frame(source: &SourceSeries, index: usize) -> Result<PixelBuffer> {
    let expected = frame_samples(source)?;
    let frame = source
        .frames
        .get(index)
        .context("Frame index is outside this series")?;
    if frame.ordinary_image {
        return ordinary_rgb(source, frame, || Ok(())).map(PixelBuffer::U8);
    }
    if source.info.components == 1
        && let Some(raw) = frame.raw_pixels
    {
        return decode_raw_frame_buffer(frame, raw, expected);
    }
    let FrameValues {
        values,
        preserve_precision,
        allow_ieee,
    } = one_frame_values(source, frame, || Ok(()))?;
    if values.len() != expected {
        bail!("Decoded pixel count differs from image dimensions");
    }
    if source.info.components == 3 {
        return Ok(PixelBuffer::U8(
            values
                .into_iter()
                .map(u8::from_value)
                .collect::<Result<_>>()?,
        ));
    }
    if values
        .iter()
        .all(|v| v.fract() == 0. && *v >= 0. && *v <= u16::MAX as f64)
    {
        return Ok(PixelBuffer::U16(
            values.into_iter().map(|v| v as u16).collect(),
        ));
    }
    if values
        .iter()
        .all(|v| v.fract() == 0. && *v >= i16::MIN as f64 && *v <= i16::MAX as f64)
    {
        return Ok(PixelBuffer::I16(
            values.into_iter().map(|v| v as i16).collect(),
        ));
    }
    if values.iter().any(|&value| {
        value.is_finite()
            && (!(value as f32).is_finite()
                || (preserve_precision && (value as f32) as f64 != value))
    }) {
        return Ok(PixelBuffer::F64(values));
    }
    Ok(PixelBuffer::F32(
        values
            .into_iter()
            .map(|value| {
                if allow_ieee && !value.is_finite() {
                    f32::from_ieee(value)
                } else {
                    f32::from_value(value)
                }
            })
            .collect::<Result<_>>()?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use dicom_core::{DataElement, PrimitiveValue, Tag, VR};
    use dicom_object::{FileMetaTableBuilder, InMemDicomObject};

    fn fixture(
        path: &Path,
        pixels: &[u16],
        signed: bool,
        bits: u16,
        slope: f64,
        intercept: f64,
        monochrome: &str,
    ) {
        let mut object = InMemDicomObject::new_empty();
        for (tag, vr, value) in [
            (Tag(0x0008, 0x0016), VR::UI, "1.2.840.10008.5.1.4.1.1.2"),
            (Tag(0x0008, 0x0018), VR::UI, "2.25.1"),
            (Tag(0x0020, 0x000d), VR::UI, "2.25.2"),
            (Tag(0x0020, 0x000e), VR::UI, "2.25.3"),
            (Tag(0x0008, 0x0060), VR::CS, "CT"),
            (Tag(0x0028, 0x0004), VR::CS, monochrome),
        ] {
            object.put_str(tag, vr, value);
        }
        for (tag, value) in [
            (Tag(0x0028, 0x0010), 1),
            (Tag(0x0028, 0x0011), pixels.len() as u16),
            (Tag(0x0028, 0x0002), 1),
            (Tag(0x0028, 0x0100), 16),
            (Tag(0x0028, 0x0101), bits),
            (Tag(0x0028, 0x0102), bits - 1),
            (Tag(0x0028, 0x0103), u16::from(signed)),
        ] {
            object.put(DataElement::new(tag, VR::US, PrimitiveValue::from(value)));
        }
        object.put_str(Tag(0x0028, 0x1053), VR::DS, slope.to_string());
        object.put_str(Tag(0x0028, 0x1052), VR::DS, intercept.to_string());
        object.put(DataElement::new(
            Tag(0x7fe0, 0x0010),
            VR::OW,
            PrimitiveValue::U16(pixels.to_vec().into()),
        ));
        object
            .with_meta(FileMetaTableBuilder::new().transfer_syntax("1.2.840.10008.1.2.1"))
            .unwrap()
            .write_to_file(path)
            .unwrap();
    }
    #[allow(
        clippy::too_many_arguments,
        reason = "each argument is one attribute of the test image or one expected value"
    )]
    fn check(
        pixels: &[u16],
        signed: bool,
        bits: u16,
        slope: f64,
        intercept: f64,
        monochrome: &str,
        expected: &[f64],
        expected_type: &str,
    ) {
        let dir = crate::test_dir::tempdir().unwrap();
        let path = dir.path().join("frame.dcm");
        fixture(&path, pixels, signed, bits, slope, intercept, monochrome);
        let imported = crate::ingest::import(&[path.to_string_lossy().into_owned()]).unwrap();
        let buffer = decode_frame(&imported.sources[0], 0).unwrap();
        assert_eq!(buffer.type_name(), expected_type);
        assert_eq!(
            (0..buffer.len())
                .map(|i| buffer.value(i))
                .collect::<Vec<_>>(),
            expected
        );
        let volume = decode_volume(&imported.sources[0]).unwrap();
        assert_eq!(
            (0..volume.len())
                .map(|i| volume.value(i))
                .collect::<Vec<_>>(),
            expected
        );
    }
    #[test]
    fn a_volume_written_straight_from_stored_values_holds_what_a_frame_read_alone_does() {
        // A volume of whole rescales is written straight from the stored values (write_scalar_frame); a frame read alone
        // goes through float64 values. Every layout, signedness and rescale must give both the same samples: values
        // above the stored bits, a negative slope, ones that leave int16 and uint16 for float32, a slope at the size
        // limit, and rescales that are not whole or not below the limit, which go the float64 way in both.
        let mut seed = 0x2545_f491_u32;
        let mut word = move || {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (seed >> 16) as u16
        };
        let pixels: Vec<u16> = (0..257).map(|_| word()).collect();
        for (signed, bits, slope, intercept) in [
            (false, 16, 1., 0.),
            (true, 16, 1., 0.),
            (false, 12, 1., -1024.),
            (true, 12, 2., -3.),
            (true, 10, -1., 5.),
            (false, 8, 1., 0.),
            (true, 16, 1., 32767.),
            (false, 16, 3., 70000.),
            (false, 16, 2_147_483_647., -2_147_483_647.),
            (false, 12, 0.5, 0.),
            (true, 16, 1., 0.25),
            (false, 16, 2_147_483_648., 0.),
        ] {
            let dir = crate::test_dir::tempdir().unwrap();
            let path = dir.path().join("frame.dcm");
            fixture(
                &path,
                &pixels,
                signed,
                bits,
                slope,
                intercept,
                "MONOCHROME2",
            );
            let imported = crate::ingest::import(&[path.to_string_lossy().into_owned()]).unwrap();
            let frame = decode_frame(&imported.sources[0], 0).unwrap();
            let volume = decode_volume(&imported.sources[0]).unwrap();
            let values = |buffer: &PixelBuffer| {
                (0..buffer.len())
                    .map(|i| buffer.value(i))
                    .collect::<Vec<_>>()
            };
            let case =
                format!("signed {signed}, {bits} bits, slope {slope}, intercept {intercept}");
            assert_eq!(values(&volume), values(&frame), "{case}");
        }
    }
    fn wide_fixture(
        path: &Path,
        pixels: PrimitiveValue,
        allocated: u16,
        signed: bool,
        columns: u16,
        frames: usize,
        transfer_syntax: &str,
    ) {
        fixture(
            path,
            &vec![0; columns as usize],
            signed,
            allocated,
            1.,
            0.,
            "MONOCHROME2",
        );
        let mut object = dicom_object::open_file(path).unwrap();
        object.put(DataElement::new(
            Tag(0x0028, 0x0100),
            VR::US,
            PrimitiveValue::from(allocated),
        ));
        object.put_str(Tag(0x0028, 0x0008), VR::IS, frames.to_string());
        object.remove_element(Tag(0x7fe0, 0x0010));
        let (tag, vr) = match pixels {
            PrimitiveValue::F32(_) => (Tag(0x7fe0, 0x0008), VR::OF),
            PrimitiveValue::F64(_) => (Tag(0x7fe0, 0x0009), VR::OD),
            _ => (Tag(0x7fe0, 0x0010), VR::OW),
        };
        if vr == VR::OF || vr == VR::OD {
            for tag in [
                Tag(0x0028, 0x0101),
                Tag(0x0028, 0x0102),
                Tag(0x0028, 0x0103),
            ] {
                object.remove_element(tag);
            }
        }
        object.put(DataElement::new(tag, vr, pixels));
        object.update_meta(|meta| meta.transfer_syntax = transfer_syntax.to_owned());
        object.write_to_file(path).unwrap();
    }

    fn imported(path: &Path) -> crate::ingest::Imported {
        crate::ingest::import(&[path.to_string_lossy().into_owned()]).unwrap()
    }

    fn rle32_encoded(segments: [Vec<u8>; 4]) -> Vec<u8> {
        let mut frame = vec![0u8; 64];
        frame[0..4].copy_from_slice(&4u32.to_le_bytes());
        for (index, mut segment) in segments.into_iter().enumerate() {
            if segment.len() % 2 != 0 {
                segment.push(0);
            }
            let offset = frame.len() as u32;
            frame[(index + 1) * 4..(index + 2) * 4].copy_from_slice(&offset.to_le_bytes());
            frame.extend(segment);
        }
        frame
    }

    fn rle32_literal(values: &[u32]) -> Vec<u8> {
        rle32_encoded(std::array::from_fn(|segment| {
            let plane: Vec<u8> = values
                .iter()
                .map(|&v| (v >> ((3 - segment) * 8)) as u8)
                .collect();
            let mut encoded = Vec::new();
            for bytes in plane.chunks(128) {
                encoded.push((bytes.len() - 1) as u8);
                encoded.extend_from_slice(bytes);
            }
            encoded
        }))
    }

    #[test]
    fn rle32_reads_literal_repeat_noop_and_padding_without_byte_order_loss() {
        let expected = [0, 0x12345678, u32::MAX, 0x80000000];
        assert_eq!(
            decode_rle32(&rle32_literal(&expected), 4).unwrap(),
            expected
        );
        let frame = rle32_encoded([
            vec![128, 254, 0x10],
            vec![254, 0x20],
            vec![254, 0x30],
            vec![2, 0x40, 0x41, 0x42],
        ]);
        assert_eq!(
            decode_rle32(&frame, 3).unwrap(),
            [0x10203040, 0x10203041, 0x10203042]
        );
    }

    #[test]
    fn rle32_matches_independently_encoded_pydicom_packets() {
        // Captured from pydicom's RLELossless encoder with validate=False for its 32-bit compatibility path.
        for (hex, expected) in [
            (
                "04000000400000004400000046000000480000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000ff000001fe00fe000000ff01",
                [0, 1, 16777217],
            ),
            (
                "040000004000000044000000480000004c000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000002017f070200ff5b0200ffcd0201ff15",
                [16777217, 2147483647, 123456789],
            ),
        ] {
            let bytes: Vec<u8> = hex
                .as_bytes()
                .as_chunks::<2>()
                .0
                .iter()
                .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
                .collect();
            assert_eq!(decode_rle32(&bytes, 3).unwrap(), expected);
        }
    }

    #[test]
    fn rle32_rejects_bad_headers_truncated_runs_and_expansion_overflow() {
        let valid = rle32_literal(&[1, 2, 3]);
        for bad in [
            vec![0; 63],
            {
                let mut v = valid.clone();
                v[0] = 5;
                v
            },
            {
                let mut v = valid.clone();
                v[4..8].copy_from_slice(&65u32.to_le_bytes());
                v
            },
            {
                let mut v = valid.clone();
                v[8..12].copy_from_slice(&u32::MAX.to_le_bytes());
                v
            },
            {
                let mut v = valid.clone();
                v[60] = 1;
                v
            },
        ] {
            assert!(decode_rle32(&bad, 3).is_err());
        }
        for malformed in [vec![3, 1, 2, 0], vec![129, 42], vec![255, 42]] {
            let frame = rle32_encoded([malformed, vec![254, 0], vec![254, 0], vec![254, 0]]);
            assert!(decode_rle32(&frame, 3).is_err());
        }
    }

    #[test]
    fn rle32_multiframe_pipeline_retains_signed_values_and_checks_frame_offsets() {
        use dicom_core::value::{PixelFragmentSequence, Value};
        let dir = crate::test_dir::tempdir().unwrap();
        let path = dir.path().join("rle32.dcm");
        let expected = [i32::MIN, -16777217, 0, 16777217, i32::MAX, -1];
        wide_fixture(
            &path,
            PrimitiveValue::U32(expected.iter().map(|&v| v as u32).collect()),
            32,
            true,
            3,
            2,
            "1.2.840.10008.1.2.1",
        );
        let fragments: Vec<_> = expected
            .chunks(3)
            .map(|values| rle32_literal(&values.iter().map(|&v| v as u32).collect::<Vec<_>>()))
            .collect();
        let offsets = vec![0, fragments[0].len() as u32 + 8];
        let sequence = PixelFragmentSequence::new(offsets, fragments.clone());
        let mut object = dicom_object::open_file(&path).unwrap();
        object.put(DataElement::new(
            Tag(0x7fe0, 0x0010),
            VR::OB,
            Value::PixelSequence(sequence),
        ));
        object.update_meta(|meta| meta.transfer_syntax = "1.2.840.10008.1.2.5".into());
        object.write_to_file(&path).unwrap();
        let data = imported(&path);
        let volume = decode_volume(&data.sources[0]).unwrap();
        assert_eq!(volume.type_name(), "float64");
        assert_eq!(
            (0..volume.len())
                .map(|i| volume.value(i))
                .collect::<Vec<_>>(),
            expected.map(f64::from)
        );
        let frame = decode_frame(&data.sources[0], 1).unwrap();
        assert_eq!(
            (0..frame.len()).map(|i| frame.value(i)).collect::<Vec<_>>(),
            expected[3..]
                .iter()
                .map(|&v| f64::from(v))
                .collect::<Vec<_>>()
        );
        let invalid = PixelFragmentSequence::new(vec![0, 1], fragments);
        assert!(rle32_frame(&invalid, 2, 0, 3).is_err());
        assert!(rle32_frame(&invalid, 1, 0, 3).is_err());
    }

    #[test]
    fn signed_32_bit_pixels_preserve_full_range_in_both_byte_orders() {
        for syntax in ["1.2.840.10008.1.2.1", "1.2.840.10008.1.2.2"] {
            let dir = crate::test_dir::tempdir().unwrap();
            let path = dir.path().join("i32.dcm");
            let expected = [i32::MIN, -16777217, 0, 16777217, i32::MAX];
            // Each cell as OW words, low bits first (PS3.5 8.2); a big-endian file then holds
            // 0x01020304 as the bytes 03 04 01 02.
            wide_fixture(
                &path,
                PrimitiveValue::U16(
                    expected
                        .iter()
                        .flat_map(|&v| [v as u32 as u16, ((v as u32) >> 16) as u16])
                        .collect(),
                ),
                32,
                true,
                5,
                1,
                syntax,
            );
            let data = imported(&path);
            for pixels in [
                decode_frame(&data.sources[0], 0).unwrap(),
                decode_volume(&data.sources[0]).unwrap(),
            ] {
                assert_eq!(pixels.type_name(), "float64");
                assert_eq!(
                    (0..pixels.len())
                        .map(|i| pixels.value(i))
                        .collect::<Vec<_>>(),
                    expected.map(f64::from)
                );
            }
        }
    }

    #[test]
    fn unsigned_32_bit_pixels_preserve_values_above_float32_integer_precision() {
        let dir = crate::test_dir::tempdir().unwrap();
        let path = dir.path().join("u32.dcm");
        wide_fixture(
            &path,
            PrimitiveValue::U32(vec![0, 16777217, u32::MAX].into()),
            32,
            false,
            3,
            1,
            "1.2.840.10008.1.2.1",
        );
        let data = imported(&path);
        let pixels = decode_volume(&data.sources[0]).unwrap();
        assert_eq!(pixels.type_name(), "float64");
        assert_eq!(
            (0..pixels.len())
                .map(|i| pixels.value(i))
                .collect::<Vec<_>>(),
            [0., 16777217., 4294967295.]
        );
    }

    #[test]
    fn exact_32_bit_values_stay_float32_after_rescale() {
        let dir = crate::test_dir::tempdir().unwrap();
        let path = dir.path().join("exact32.dcm");
        wide_fixture(
            &path,
            PrimitiveValue::U32(vec![0x00ffffff, 0x00800000, 0x007fffff].into()),
            32,
            true,
            3,
            1,
            "1.2.840.10008.1.2.1",
        );
        let mut object = dicom_object::open_file(&path).unwrap();
        object.put(DataElement::new(
            Tag(0x0028, 0x0101),
            VR::US,
            PrimitiveValue::from(24u16),
        ));
        object.put(DataElement::new(
            Tag(0x0028, 0x0102),
            VR::US,
            PrimitiveValue::from(23u16),
        ));
        object.put_str(Tag(0x0028, 0x1053), VR::DS, "0.5");
        object.put_str(Tag(0x0028, 0x1052), VR::DS, "10");
        object.write_to_file(&path).unwrap();
        let data = imported(&path);
        let pixels = decode_volume(&data.sources[0]).unwrap();
        assert_eq!(pixels.type_name(), "float32");
        assert_eq!(
            (0..pixels.len())
                .map(|i| pixels.value(i))
                .collect::<Vec<_>>(),
            [9.5, -4194294., 4194313.5]
        );
    }

    #[test]
    fn float_pixel_data_keeps_ieee_padding_and_applies_rescale_once() {
        let dir = crate::test_dir::tempdir().unwrap();
        let path = dir.path().join("float.dcm");
        wide_fixture(
            &path,
            PrimitiveValue::F32(vec![f32::NAN, f32::INFINITY, -1.5, 0.25].into()),
            32,
            false,
            4,
            1,
            "1.2.840.10008.1.2.1",
        );
        let mut object = dicom_object::open_file(&path).unwrap();
        object.put_str(Tag(0x0028, 0x1053), VR::DS, "2");
        object.put_str(Tag(0x0028, 0x1052), VR::DS, "1");
        object.write_to_file(&path).unwrap();
        let data = imported(&path);
        for pixels in [
            decode_frame(&data.sources[0], 0).unwrap(),
            decode_volume(&data.sources[0]).unwrap(),
        ] {
            assert_eq!(pixels.type_name(), "float32");
            assert!(pixels.value(0).is_nan());
            assert_eq!(pixels.value(1), f64::INFINITY);
            assert_eq!(pixels.value(2), -2.);
            assert_eq!(pixels.value(3), 1.5);
        }
    }

    #[test]
    fn double_pixel_data_preserves_precision_and_range_beyond_float32() {
        for syntax in ["1.2.840.10008.1.2.1", "1.2.840.10008.1.2.2"] {
            let dir = crate::test_dir::tempdir().unwrap();
            let path = dir.path().join("double.dcm");
            wide_fixture(
                &path,
                PrimitiveValue::F64(vec![0.1, 1e100, f64::NAN, f64::NEG_INFINITY].into()),
                64,
                false,
                4,
                1,
                syntax,
            );
            let data = imported(&path);
            for pixels in [
                decode_frame(&data.sources[0], 0).unwrap(),
                decode_volume(&data.sources[0]).unwrap(),
            ] {
                assert_eq!(pixels.type_name(), "float64");
                assert_eq!(pixels.value(0), 0.1);
                assert_eq!(pixels.value(1), 1e100);
                assert!(pixels.value(2).is_nan());
                assert_eq!(pixels.value(3), f64::NEG_INFINITY);
            }
        }
    }

    #[test]
    fn floating_multiframe_uses_frame_order_and_each_frame_rescale() {
        let dir = crate::test_dir::tempdir().unwrap();
        let path = dir.path().join("float-frames.dcm");
        wide_fixture(
            &path,
            PrimitiveValue::F32(vec![0.5, 1.5, 2.5, 3.5].into()),
            32,
            false,
            2,
            2,
            "1.2.840.10008.1.2.1",
        );
        let mut data = imported(&path);
        let source = std::sync::Arc::get_mut(&mut data.sources[0]).unwrap();
        source.frames[0].slope = 2.;
        source.frames[0].intercept = -10.;
        source.frames[1].slope = 0.5;
        source.frames[1].intercept = 20.;
        source.frames.swap(0, 1);
        let pixels = decode_volume(source).unwrap();
        assert_eq!(
            (0..pixels.len())
                .map(|i| pixels.value(i))
                .collect::<Vec<_>>(),
            [21.25, 21.75, -9., -7.]
        );
    }

    #[test]
    fn finite_float_rescale_overflow_is_rejected() {
        let dir = crate::test_dir::tempdir().unwrap();
        let path = dir.path().join("overflow.dcm");
        wide_fixture(
            &path,
            PrimitiveValue::F64(vec![f64::MAX].into()),
            64,
            false,
            1,
            1,
            "1.2.840.10008.1.2.1",
        );
        let mut data = imported(&path);
        let source = std::sync::Arc::get_mut(&mut data.sources[0]).unwrap();
        source.frames[0].slope = 2.;
        let error = decode_volume(source).err().unwrap().to_string();
        assert!(error.contains("non-finite"), "{error}");
    }
    #[test]
    fn ct_rescale_preserves_signed_hu() {
        check(
            &[0, 1024, 4095],
            false,
            12,
            1.,
            -1024.,
            "MONOCHROME2",
            &[-1024., 0., 3071.],
            "int16",
        );
    }
    #[test]
    fn fractional_and_negative_rescale_are_applied_once() {
        check(
            &[0, 1, 4095],
            false,
            12,
            -0.5,
            10.25,
            "MONOCHROME2",
            &[10.25, 9.75, -2037.25],
            "float32",
        );
    }
    #[test]
    fn monochrome_one_does_not_invert_physical_pixels() {
        check(
            &[0, 100, 4095],
            false,
            12,
            1.,
            0.,
            "MONOCHROME1",
            &[0., 100., 4095.],
            "uint16",
        );
    }
    #[test]
    fn signed_stored_bits_are_sign_extended() {
        check(
            &[0x0fff, 0x0800, 0x07ff],
            true,
            12,
            1.,
            0.,
            "MONOCHROME2",
            &[-1., -2048., 2047.],
            "int16",
        );
    }
    #[test]
    fn shifted_signed_pixels_ignore_the_unused_bits_in_both_byte_orders() {
        let dir = crate::test_dir::tempdir().unwrap();
        let path = dir.path().join("shifted.dcm");
        for syntax in ["1.2.840.10008.1.2.1", "1.2.840.10008.1.2.2"] {
            for (allocated, high, vr, pixels) in [
                (
                    8u16,
                    6u16,
                    VR::OB,
                    PrimitiveValue::U8(vec![0xc3, 0xff, 0x83, 0xbf].into()),
                ),
                (
                    16,
                    13,
                    VR::OW,
                    PrimitiveValue::U16(vec![0xe1ff, 0xffff, 0xc1ff, 0xdfff].into()),
                ),
            ] {
                fixture(&path, &[0; 4], true, 5, 1., 0., "MONOCHROME2");
                let mut object = dicom_object::open_file(&path).unwrap();
                for (tag, value) in [
                    (Tag(0x0028, 0x0100), allocated),
                    (Tag(0x0028, 0x0102), high),
                ] {
                    object.put(DataElement::new(tag, VR::US, PrimitiveValue::from(value)));
                }
                object.put(DataElement::new(Tag(0x7fe0, 0x0010), vr, pixels));
                object.update_meta(|meta| meta.transfer_syntax = syntax.to_owned());
                object.write_to_file(&path).unwrap();
                let data = imported(&path);
                let source = &data.sources[0];
                for buffer in [
                    decode_frame(source, 0).unwrap(),
                    decode_volume(source).unwrap(),
                ] {
                    let values: Vec<_> = (0..buffer.len()).map(|i| buffer.value(i)).collect();
                    assert_eq!(values, [-16., -1., 0., 15.], "{allocated} bits in {syntax}");
                }
            }
        }
    }
    #[test]
    fn conservative_header_range_can_still_use_compact_physical_pixels() {
        let dir = crate::test_dir::tempdir().unwrap();
        let path = dir.path().join("compact.dcm");
        fixture(&path, &[0, 1024, 4095], true, 16, 1., -1024., "MONOCHROME2");
        let imported = crate::ingest::import(&[path.to_string_lossy().into_owned()]).unwrap();
        assert_eq!(imported.sources[0].info.pixel_type, "float32");
        let volume = decode_volume(&imported.sources[0]).unwrap();
        assert_eq!(volume.type_name(), "int16");
        assert_eq!(
            (0..volume.len())
                .map(|i| volume.value(i))
                .collect::<Vec<_>>(),
            [-1024., 0., 3071.]
        );
    }
    #[test]
    fn ordinary_images_only_reach_the_png_jpeg_and_bmp_decoders() {
        use crate::pictures::testing::{self, JPEG, PNG};
        testing::serve();
        let dir = crate::test_dir::tempdir().unwrap();
        // A TIFF named .png is refused before any decoder sees it.
        let disguised = dir.path().join("disguised.png");
        std::fs::write(&disguised, b"II*\0\x08\0\0\0\0\0\0\0\0\0").unwrap();
        let error = crate::ingest::import(&[disguised.to_string_lossy().into_owned()])
            .err()
            .unwrap();
        assert!(
            format!("{error:#}").contains("PNG, JPEG and BMP"),
            "{error:#}"
        );
        assert!(
            !testing::decoded()
                .lock()
                .unwrap()
                .iter()
                .any(|bytes| bytes.starts_with(b"II*"))
        );
        // A PNG named .jpg opens: the decoder follows the contents.
        let misnamed = dir.path().join("misnamed.jpg");
        let bytes = testing::picture(PNG, 1, 1, &[1, 2, 3]);
        std::fs::write(&misnamed, &bytes).unwrap();
        let imported = crate::ingest::import(&[misnamed.to_string_lossy().into_owned()]).unwrap();
        assert_eq!(
            decode_volume(&imported.sources[0]).unwrap().bytes(),
            [1, 2, 3]
        );
        assert!(testing::decoded().lock().unwrap().contains(&bytes));
        // So does a JPEG.
        let photo = dir.path().join("photo.jpeg");
        std::fs::write(&photo, testing::picture(JPEG, 1, 2, &[4, 5, 6, 7, 8, 9])).unwrap();
        let imported = crate::ingest::import(&[photo.to_string_lossy().into_owned()]).unwrap();
        assert_eq!(imported.sources[0].info.dimensions, [1, 2, 1]);
    }
    #[test]
    fn ordinary_png_preserves_rgb_components() {
        use crate::pictures::testing::{self, PNG};
        testing::serve();
        let dir = crate::test_dir::tempdir().unwrap();
        let path = dir.path().join("color.png");
        std::fs::write(
            &path,
            testing::picture(PNG, 2, 1, &[255, 0, 20, 0, 200, 255]),
        )
        .unwrap();
        let imported = crate::ingest::import(&[path.to_string_lossy().into_owned()]).unwrap();
        let pixels = decode_volume(&imported.sources[0]).unwrap();
        assert_eq!(pixels.type_name(), "uint8");
        assert_eq!(pixels.bytes(), [255, 0, 20, 0, 200, 255]);
        assert_eq!(
            decode_frame(&imported.sources[0], 0).unwrap().bytes(),
            [255, 0, 20, 0, 200, 255]
        );
        assert!(!imported.sources[0].info.can_reconstruct);
    }
    #[test]
    fn oversized_single_picture_is_rejected_before_reading_its_source() {
        use crate::pictures::testing::{self, PNG};
        testing::serve();
        let dir = crate::test_dir::tempdir().unwrap();
        let path = dir.path().join("oversized.png");
        std::fs::write(&path, testing::picture(PNG, 1, 1, &[1, 2, 3])).unwrap();
        let mut imported = crate::ingest::import(&[path.to_string_lossy().into_owned()]).unwrap();
        let series = std::sync::Arc::get_mut(&mut imported.sources[0]).unwrap();
        series.info.dimensions = [8192, 8192, 1];
        std::fs::remove_file(&path).unwrap();
        let error = decode_volume(series)
            .err()
            .expect("oversized picture should fail");
        assert_eq!(
            error.to_string(),
            "Frame exceeds the supported 64 million sample limit"
        );
    }
    #[test]
    fn ordinary_bmp_opens_like_png() {
        // BMP pictures open as the Python viewer and VEAcom Next open them (TIFF is not supported).
        use crate::pictures::testing::{self, BMP};
        testing::serve();
        let dir = crate::test_dir::tempdir().unwrap();
        let path = dir.path().join("scan.bmp");
        std::fs::write(
            &path,
            testing::picture(BMP, 2, 1, &[255, 0, 20, 0, 200, 255]),
        )
        .unwrap();
        let imported = crate::ingest::import(&[path.to_string_lossy().into_owned()]).unwrap();
        assert_eq!(imported.sources[0].info.dimensions, [2, 1, 1]);
        let pixels = decode_volume(&imported.sources[0]).unwrap();
        assert_eq!(pixels.bytes(), [255, 0, 20, 0, 200, 255]);
    }
    #[test]
    fn ordinary_pictures_keep_the_frame_and_size_limits() {
        use crate::pictures::testing::{self, PNG};
        testing::serve();
        let dir = crate::test_dir::tempdir().unwrap();
        // Wider than 32768 pixels: refused while the import reads it, before its samples are asked for.
        let wide = dir.path().join("wide.png");
        std::fs::write(
            &wide,
            [
                PNG,
                b"VEACOM TEST PICTURE",
                &32769u32.to_le_bytes(),
                &1u32.to_le_bytes(),
            ]
            .concat(),
        )
        .unwrap();
        let error = crate::ingest::import(&[wide.to_string_lossy().into_owned()])
            .err()
            .unwrap();
        assert!(
            format!("{error:#}").contains("Invalid or excessive image dimensions"),
            "{error:#}"
        );
        // 5000 × 5000 RGB is 75 million samples: listed, but its samples are never asked for.
        let large = dir.path().join("large.png");
        std::fs::write(
            &large,
            [
                PNG,
                b"VEACOM TEST PICTURE",
                &5000u32.to_le_bytes(),
                &5000u32.to_le_bytes(),
            ]
            .concat(),
        )
        .unwrap();
        let imported = crate::ingest::import(&[large.to_string_lossy().into_owned()]).unwrap();
        assert_eq!(imported.sources[0].info.dimensions, [5000, 5000, 1]);
        let error = decode_frame(&imported.sources[0], 0).err().unwrap();
        assert!(
            error.to_string().contains("64 million sample limit"),
            "{error}"
        );
        assert!(decode_volume(&imported.sources[0]).is_err());
        // A picture whose file changed to another size after the import is not shown with the old one's geometry.
        std::fs::write(&large, testing::picture(PNG, 2, 1, &[0; 6])).unwrap();
        let small = crate::ingest::import(&[large.to_string_lossy().into_owned()]).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(50));
        std::fs::write(&large, testing::picture(PNG, 1, 2, &[0; 6])).unwrap();
        let error = decode_frame(&small.sources[0], 0).err().unwrap();
        assert!(crate::source_file::is_changed(&error), "{error}");
    }
    #[test]
    fn dicom_planar_rgb_is_interleaved_without_windowing() {
        let dir = crate::test_dir::tempdir().unwrap();
        let path = dir.path().join("color.dcm");
        fixture(&path, &[0, 0], false, 8, 10., -20., "RGB");
        let mut object = dicom_object::open_file(&path).unwrap();
        for (tag, value) in [
            (Tag(0x0028, 0x0002), 3u16),
            (Tag(0x0028, 0x0006), 1),
            (Tag(0x0028, 0x0100), 8),
        ] {
            object.put(DataElement::new(tag, VR::US, PrimitiveValue::from(value)));
        }
        object.put(DataElement::new(
            Tag(0x7fe0, 0x0010),
            VR::OB,
            PrimitiveValue::U8(vec![255, 0, 0, 200, 20, 255].into()),
        ));
        object.write_to_file(&path).unwrap();
        let imported = crate::ingest::import(&[path.to_string_lossy().into_owned()]).unwrap();
        let pixels = decode_volume(&imported.sources[0]).unwrap();
        assert_eq!(pixels.type_name(), "uint8");
        assert_eq!(pixels.bytes(), [255, 0, 20, 0, 200, 255]);
        assert!(!imported.sources[0].info.can_reconstruct);
    }
    #[test]
    fn multiframe_order_and_per_frame_rescale_are_preserved() {
        let dir = crate::test_dir::tempdir().unwrap();
        let path = dir.path().join("frames.dcm");
        fixture(&path, &[1, 2, 3, 4], false, 12, 1., 0., "MONOCHROME2");
        let mut object = dicom_object::open_file(&path).unwrap();
        object.put(DataElement::new(
            Tag(0x0028, 0x0011),
            VR::US,
            PrimitiveValue::from(2u16),
        ));
        object.put_str(Tag(0x0028, 0x0008), VR::IS, "2");
        object.write_to_file(&path).unwrap();
        let mut imported = crate::ingest::import(&[path.to_string_lossy().into_owned()]).unwrap();
        let source = std::sync::Arc::get_mut(&mut imported.sources[0]).unwrap();
        source.frames[0].slope = 2.;
        source.frames[0].intercept = -10.;
        source.frames[1].slope = 0.5;
        source.frames[1].intercept = 20.;
        source.frames.swap(0, 1);
        // An intentionally stale integer hint must fall back without losing fractions.
        source.info.pixel_type = "uint16".into();
        let volume = decode_volume(source).unwrap();
        assert_eq!(volume.type_name(), "float32");
        assert_eq!(
            (0..volume.len())
                .map(|i| volume.value(i))
                .collect::<Vec<_>>(),
            [21.5, 22., -8., -6.]
        );
        let second = decode_frame(source, 1).unwrap();
        assert_eq!(
            (0..second.len())
                .map(|i| second.value(i))
                .collect::<Vec<_>>(),
            [-8., -6.]
        );
    }
    #[test]
    fn chunked_decode_matches_decode_volume_and_signals_widening() {
        let dir = crate::test_dir::tempdir().unwrap();
        let mut paths = Vec::new();
        for index in 0..4u16 {
            let path = dir.path().join(format!("slice_{index}.dcm"));
            // Slice 0-1 fit int16, slice 2 overflows int16 into uint16, slice 3 stays positive.
            let samples = if index == 2 {
                [40000u16, 40001u16]
            } else {
                [index * 10, index * 10 + 1]
            };
            fixture(&path, &samples, false, 16, 1., 0., "MONOCHROME2");
            let mut object = dicom_object::open_file(&path).unwrap();
            object.put_str(
                Tag(0x0020, 0x000e),
                VR::UI,
                "1.2.826.0.1.3680043.10.543.900.1",
            );
            object.put_str(
                Tag(0x0008, 0x0018),
                VR::UI,
                format!("1.2.826.0.1.3680043.10.543.900.1.{index}"),
            );
            object.put_str(Tag(0x0020, 0x0032), VR::DS, format!("0\\0\\{}", index * 2));
            object.write_to_file(&path).unwrap();
            paths.push(path.to_string_lossy().into_owned());
        }
        let imported = crate::ingest::import(&paths).unwrap();
        let source = &imported.sources[0];
        assert!(is_single_file_per_frame(source));
        assert_eq!(frame_sample_count(source).unwrap(), 2);
        let full = decode_volume(source).unwrap();
        assert_eq!(full.type_name(), "uint16");

        // Chunk 0..2 fits int16, while chunk 2..4 signals TypeDoesNotFit under int16.
        assert!(matches!(
            decode_frame_chunk(source, 0, 2, "int16").unwrap(),
            ChunkOutcome::Decoded(PixelBuffer::I16(_))
        ));
        assert!(matches!(
            decode_frame_chunk(source, 2, 2, "int16").unwrap(),
            ChunkOutcome::TypeDoesNotFit
        ));
        // Assembling in uint16 produces bit-identical bytes to decode_volume.
        let mut assembled = Vec::new();
        for (start, count) in [(0, 2), (2, 2)] {
            match decode_frame_chunk(source, start, count, "uint16").unwrap() {
                ChunkOutcome::Decoded(pixels) => assembled.extend_from_slice(pixels.bytes()),
                ChunkOutcome::TypeDoesNotFit => panic!("unexpected TypeDoesNotFit"),
                ChunkOutcome::Float64Required => panic!("unexpected Float64Required"),
            }
        }
        assert_eq!(assembled, full.bytes());
    }

    #[test]
    fn direct_raw_pixel_path_matches_dom_decode_bit_for_bit() {
        struct Case<'a> {
            name: &'a str,
            pixels: Vec<u16>,
            signed: bool,
            bits_stored: u16,
            high_bit: u16,
            slope: f64,
            intercept: f64,
            syntax: &'a str,
        }
        let cases = [
            Case {
                name: "ct-u12-bias",
                pixels: vec![0, 1024, 2048, 4095, 0xF000 | 321, 500],
                signed: false,
                bits_stored: 12,
                high_bit: 11,
                slope: 1.0,
                intercept: -1024.0,
                syntax: "1.2.840.10008.1.2.1",
            },
            Case {
                name: "s12-shifted-high-bit",
                pixels: vec![
                    0,
                    1 << 2,
                    0x0FFF << 2,
                    0x0800 << 2,
                    0x07FF << 2,
                    0x0401 << 2,
                ],
                signed: true,
                bits_stored: 12,
                high_bit: 13,
                slope: 1.0,
                intercept: -100.0,
                syntax: "1.2.840.10008.1.2.1",
            },
            Case {
                name: "identity-u16",
                pixels: vec![0, 1, 32767, 32768, 65534, 65535],
                signed: false,
                bits_stored: 16,
                high_bit: 15,
                slope: 1.0,
                intercept: 0.0,
                syntax: "1.2.840.10008.1.2.1",
            },
            Case {
                name: "big-endian-s16",
                pixels: vec![0, 1234, (-512i16) as u16, (-32768i16) as u16, 32767, 42],
                signed: true,
                bits_stored: 16,
                high_bit: 15,
                slope: 1.0,
                intercept: -10.0,
                syntax: "1.2.840.10008.1.2.2",
            },
            Case {
                name: "pet-fractional-f32",
                pixels: vec![0, 17, 500, 4095, 12000, 65535],
                signed: false,
                bits_stored: 16,
                high_bit: 15,
                slope: 0.0025,
                intercept: 0.125,
                syntax: "1.2.840.10008.1.2.1",
            },
            Case {
                name: "high-precision-f64",
                pixels: vec![0, 1, 2, 3, 4, 5],
                signed: false,
                bits_stored: 16,
                high_bit: 15,
                slope: 1.0,
                intercept: 33_554_432.0,
                syntax: "1.2.840.10008.1.2.1",
            },
        ];

        for case in &cases {
            let Case {
                name,
                pixels,
                signed,
                bits_stored,
                high_bit,
                slope,
                intercept,
                syntax,
            } = case;
            let dir = crate::test_dir::tempdir().unwrap();
            let path = dir.path().join(format!("{name}.dcm"));
            fixture(
                &path,
                pixels,
                *signed,
                *bits_stored,
                *slope,
                *intercept,
                "MONOCHROME2",
            );
            let mut object = dicom_object::open_file(&path).unwrap();
            object.put(DataElement::new(
                Tag(0x0028, 0x0010),
                VR::US,
                PrimitiveValue::from(2u16),
            ));
            object.put(DataElement::new(
                Tag(0x0028, 0x0011),
                VR::US,
                PrimitiveValue::from(3u16),
            ));
            object.put(DataElement::new(
                Tag(0x0028, 0x0102),
                VR::US,
                PrimitiveValue::from(*high_bit),
            ));
            object.update_meta(|meta| meta.transfer_syntax = (*syntax).into());
            object.write_to_file(&path).unwrap();

            let imported = crate::ingest::import(&[path.to_string_lossy().into_owned()]).unwrap();
            let direct = imported.sources[0].clone();
            assert!(
                direct.frames[0].raw_pixels.is_some(),
                "{name}: expected direct raw pixel path to be active"
            );
            let mut fallback = (*direct).clone();
            fallback.frames[0].raw_pixels = None;

            let direct_vol = decode_volume(&direct).unwrap();
            let dom_vol = decode_volume(&fallback).unwrap();
            assert_eq!(
                direct_vol.type_name(),
                dom_vol.type_name(),
                "{name} volume type"
            );
            assert_eq!(direct_vol.bytes(), dom_vol.bytes(), "{name} volume bytes");

            let direct_frame = decode_frame(&direct, 0).unwrap();
            let dom_frame = decode_frame(&fallback, 0).unwrap();
            assert_eq!(
                direct_frame.type_name(),
                dom_frame.type_name(),
                "{name} frame type"
            );
            assert_eq!(
                direct_frame.bytes(),
                dom_frame.bytes(),
                "{name} frame bytes"
            );
        }
    }

    #[test]
    fn direct_raw_multiframe_parallel_matches_dom_and_detects_source_change() {
        let dir = crate::test_dir::tempdir().unwrap();
        let path = dir.path().join("multi8.dcm");
        let pixels: Vec<u16> = (0..(8 * 6)).map(|i| (i as u16 * 137) % 4096).collect();
        fixture(&path, &pixels, false, 12, 1.0, -1024.0, "MONOCHROME2");
        let mut object = dicom_object::open_file(&path).unwrap();
        object.put(DataElement::new(
            Tag(0x0028, 0x0010),
            VR::US,
            PrimitiveValue::from(2u16),
        ));
        object.put(DataElement::new(
            Tag(0x0028, 0x0011),
            VR::US,
            PrimitiveValue::from(3u16),
        ));
        object.put_str(Tag(0x0028, 0x0008), VR::IS, "8");
        object.write_to_file(&path).unwrap();

        let mut imported = crate::ingest::import(&[path.to_string_lossy().into_owned()]).unwrap();
        let direct = std::sync::Arc::get_mut(&mut imported.sources[0]).unwrap();
        direct.frames.reverse();
        assert!(direct.frames.iter().all(|f| f.raw_pixels.is_some()));
        let mut fallback = direct.clone();
        for frame in &mut fallback.frames {
            frame.raw_pixels = None;
        }

        let direct_vol = decode_volume(direct).unwrap();
        let dom_vol = decode_volume(&fallback).unwrap();
        assert_eq!(direct_vol.type_name(), dom_vol.type_name());
        assert_eq!(direct_vol.bytes(), dom_vol.bytes());

        for idx in [0, 3, 7] {
            let direct_frame = decode_frame(direct, idx).unwrap();
            let dom_frame = decode_frame(&fallback, idx).unwrap();
            assert_eq!(direct_frame.bytes(), dom_frame.bytes());
        }

        // Modifying the file after import must fail visibly on both frame and volume direct raw paths.
        let mut bytes = std::fs::read(&path).unwrap();
        bytes.push(0);
        std::fs::write(&path, bytes).unwrap();
        let frame_err = decode_frame(direct, 0)
            .err()
            .expect("modified frame must fail");
        assert_eq!(
            crate::message::coded(&frame_err).map(|note| note.code),
            Some("file.sourceChanged")
        );
        let volume_err = decode_volume(direct)
            .err()
            .expect("modified volume must fail");
        assert_eq!(
            crate::message::coded(&volume_err).map(|note| note.code),
            Some("file.sourceChanged")
        );
    }

    #[test]
    fn direct_raw_widens_to_float64_on_float32_overflow() {
        let dir = crate::test_dir::tempdir().unwrap();
        // Check 16-bit LE, 16-bit BE, and 8-bit raw paths for f32 overflow widening and non-finite rejection.
        for (name, bits, ts_uid) in [
            ("le16", 16u16, "1.2.840.10008.1.2.1"),
            ("be16", 16u16, "1.2.840.10008.1.2.2"),
            ("u8", 8u16, "1.2.840.10008.1.2.1"),
        ] {
            let path = dir.path().join(format!("overflow_{name}.dcm"));
            fixture(&path, &[0, 1, 2, 0], false, 8, 1e39, 0.0, "MONOCHROME2");
            let mut object = dicom_object::open_file(&path).unwrap();
            object.put(DataElement::new(
                Tag(0x0028, 0x0100),
                VR::US,
                PrimitiveValue::from(bits),
            ));
            if bits == 8 {
                object.put(DataElement::new(
                    Tag(0x7fe0, 0x0010),
                    VR::OB,
                    PrimitiveValue::U8(vec![0, 1, 2, 0].into()),
                ));
            }
            let file_obj = object
                .into_inner()
                .with_meta(
                    FileMetaTableBuilder::new()
                        .media_storage_sop_class_uid("1.2.840.10008.5.1.4.1.1.2")
                        .media_storage_sop_instance_uid(format!("1.2.826.0.1.3680043.8.498.{name}"))
                        .transfer_syntax(ts_uid),
                )
                .unwrap();
            file_obj.write_to_file(&path).unwrap();

            let imported = crate::ingest::import(&[path.to_string_lossy().into_owned()]).unwrap();
            let direct = imported.sources[0].as_ref();
            assert!(
                direct.frames[0].raw_pixels.is_some(),
                "{name} should use raw path"
            );
            let mut fallback = direct.clone();
            fallback.frames[0].raw_pixels = None;

            let direct_vol = decode_volume(direct).unwrap();
            let dom_vol = decode_volume(&fallback).unwrap();
            assert_eq!(direct_vol.type_name(), "float64", "{name} volume type");
            assert_eq!(direct_vol.bytes(), dom_vol.bytes(), "{name} volume bytes");

            let direct_frame = decode_frame(direct, 0).unwrap();
            let dom_frame = decode_frame(&fallback, 0).unwrap();
            assert_eq!(direct_frame.type_name(), "float64", "{name} frame type");
            assert_eq!(
                direct_frame.bytes(),
                dom_frame.bytes(),
                "{name} frame bytes"
            );

            assert!(
                matches!(
                    decode_frame_chunk(direct, 0, 1, "float32").unwrap(),
                    ChunkOutcome::Float64Required
                ),
                "{name} float32 chunk must report Float64Required"
            );
            assert!(
                matches!(
                    decode_frame_chunk(direct, 0, 1, "float64").unwrap(),
                    ChunkOutcome::Decoded(PixelBuffer::F64(_))
                ),
                "{name} float64 chunk must succeed"
            );

            // Non-finite f64 rescale must fail rather than widen to float64.
            let mut inf_source = direct.clone();
            inf_source.frames[0].slope = 1e308;
            assert!(
                decode_frame_chunk(&inf_source, 0, 1, "float64").is_err(),
                "{name} non-finite f64 chunk must error"
            );
            assert!(
                decode_volume(&inf_source).is_err(),
                "{name} non-finite volume must error"
            );
            inf_source.frames[0].intercept = f64::INFINITY;
            assert!(
                decode_frame_chunk(&inf_source, 0, 1, "float32").is_err(),
                "{name} immediate non-finite f64 must error on float32"
            );
        }
    }

    #[test]
    fn big_endian_8bit_ow_and_missing_samples_per_pixel_stay_on_dom_path() {
        let dir = crate::test_dir::tempdir().unwrap();

        // Explicit VR Big Endian with 8-bit PixelData stored as OW word-swaps adjacent byte pairs on disk.
        let be_ow = dir.path().join("be_8bit_ow.dcm");
        fixture(&be_ow, &[0, 0, 0, 0], false, 8, 1.0, 0.0, "MONOCHROME2");
        let mut obj = dicom_object::open_file(&be_ow).unwrap();
        obj.put(DataElement::new(
            Tag(0x0028, 0x0010),
            VR::US,
            PrimitiveValue::from(1u16),
        ));
        obj.put(DataElement::new(
            Tag(0x0028, 0x0011),
            VR::US,
            PrimitiveValue::from(2u16),
        ));
        obj.put(DataElement::new(
            Tag(0x0028, 0x0100),
            VR::US,
            PrimitiveValue::from(8u16),
        ));
        obj.put(DataElement::new(
            Tag(0x0028, 0x0101),
            VR::US,
            PrimitiveValue::from(8u16),
        ));
        obj.put(DataElement::new(
            Tag(0x0028, 0x0102),
            VR::US,
            PrimitiveValue::from(7u16),
        ));
        // Under Explicit VR Big Endian, OW stores 16-bit word u16::from_le_bytes([17, 42]) = 0x2A11 as [0x2A, 0x11] = [42, 17].
        obj.put(DataElement::new(
            Tag(0x7fe0, 0x0010),
            VR::OW,
            PrimitiveValue::U16(vec![u16::from_le_bytes([17, 42])].into()),
        ));
        obj.into_inner()
            .with_meta(
                FileMetaTableBuilder::new()
                    .media_storage_sop_class_uid("1.2.840.10008.5.1.4.1.1.2")
                    .media_storage_sop_instance_uid("1.2.826.0.1.3680043.8.498.801")
                    .transfer_syntax("1.2.840.10008.1.2.2"),
            )
            .unwrap()
            .write_to_file(&be_ow)
            .unwrap();

        let imported = crate::ingest::import(&[be_ow.to_string_lossy().into_owned()]).unwrap();
        let source = imported.sources[0].as_ref();
        assert!(
            source.frames[0].raw_pixels.is_none(),
            "big-endian 8-bit OW must stay on DOM path"
        );
        let vol = decode_volume(source).unwrap();
        let frame = decode_frame(source, 0).unwrap();
        assert_eq!(vol.bytes(), frame.bytes());
        match vol {
            PixelBuffer::U8(v) => assert_eq!(v, vec![17, 42]),
            PixelBuffer::U16(v) => assert_eq!(v, vec![17, 42]),
            PixelBuffer::I16(v) => assert_eq!(v, vec![17, 42]),
            other => panic!("unexpected pixel type: {}", other.type_name()),
        }

        // Monochrome image without SamplesPerPixel must not enable raw_pixels and must fail like DOM.
        let no_spp = dir.path().join("no_spp.dcm");
        fixture(
            &no_spp,
            &[10, 20, 30, 40],
            false,
            12,
            1.0,
            0.0,
            "MONOCHROME2",
        );
        let mut obj = dicom_object::open_file(&no_spp).unwrap();
        obj.remove_element(Tag(0x0028, 0x0002));
        obj.write_to_file(&no_spp).unwrap();
        let imported = crate::ingest::import(&[no_spp.to_string_lossy().into_owned()]).unwrap();
        if let Some(source) = imported.sources.first() {
            assert!(
                source.frames[0].raw_pixels.is_none(),
                "missing SamplesPerPixel must not select raw path"
            );
            assert!(decode_volume(source).is_err());
        }
    }

    #[test]
    fn decode_raw_bytes_chunk_matches_frame_chunk_and_rejects_short_buffers() {
        let dir = crate::test_dir::tempdir().unwrap();
        let a = dir.path().join("s0.dcm");
        let b = dir.path().join("s1.dcm");
        fixture(
            &a,
            &[0, 1024, 2048, 3095],
            false,
            12,
            1.0,
            -1024.0,
            "MONOCHROME2",
        );
        fixture(
            &b,
            &[500, 1500, 2500, 3500],
            false,
            12,
            1.0,
            -1024.0,
            "MONOCHROME2",
        );
        let mut second = dicom_object::open_file(&b).unwrap();
        second.put_str(Tag(0x0008, 0x0018), VR::UI, "1.2.826.0.1.3680043.8.498.2");
        second.put_str(Tag(0x0020, 0x0013), VR::IS, "2");
        second.put_str(Tag(0x0020, 0x0032), VR::DS, "0\\0\\1");
        second.write_to_file(&b).unwrap();
        let imported = crate::ingest::import(&[
            a.to_string_lossy().into_owned(),
            b.to_string_lossy().into_owned(),
        ])
        .unwrap();
        let series = imported.sources[0].as_ref();
        assert_eq!(series.frames.len(), 2);
        let mut raw_concat = Vec::new();
        for frame in &series.frames {
            let layout = frame.raw_pixels.expect("raw layout");
            let file_bytes = std::fs::read(&frame.source.path).unwrap();
            let start = layout.offset as usize;
            raw_concat.extend_from_slice(&file_bytes[start..start + layout.byte_len]);
        }
        let expected = match decode_frame_chunk(series, 0, 2, "int16").unwrap() {
            ChunkOutcome::Decoded(pixels) => pixels,
            _ => panic!("expected int16 chunk"),
        };
        let actual = match decode_raw_bytes_chunk(series, 0, 2, "int16", &raw_concat).unwrap() {
            ChunkOutcome::Decoded(pixels) => pixels,
            _ => panic!("expected raw int16 chunk"),
        };
        assert_eq!(actual.type_name(), expected.type_name());
        assert_eq!(actual.bytes(), expected.bytes());
        assert!(matches!(
            decode_raw_bytes_chunk(series, 0, 2, "uint8", &raw_concat).unwrap(),
            ChunkOutcome::TypeDoesNotFit
        ));
        assert!(
            decode_raw_bytes_chunk(series, 0, 2, "int16", &raw_concat[..raw_concat.len() - 2])
                .is_err()
        );
    }
}
