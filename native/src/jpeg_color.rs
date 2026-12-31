//! The colors of a lossy JPEG of three components. DICOM names them in Photometric Interpretation (PS3.5 8.2.1), but
//! the JPEG library does not see it: unless the stream says otherwise, it takes the components for YCbCr and converts
//! them, and with the identifiers 1, 2 and 3 it does so whatever Adobe's marker says. An image stored as RGB then comes
//! out in wrong colors.

use anyhow::{Context, Result};
use dicom_core::Tag;
use dicom_object::DefaultDicomObject;
use std::ops::Range;

/// The identifiers that say RGB to the library.
const RGB: [u8; 3] = *b"RGB";

/// Makes the library read the frames of an RGB image as RGB, all of them or the one that is to be decoded: their
/// components take the identifiers R, G and B, in `object` only. A stream that says itself that it is YCbCr keeps its
/// own word, as before: files exist whose Photometric Interpretation is wrong. For an object whose compressed frames
/// have been checked (codec_guard).
pub fn name_components(object: &mut DefaultDicomObject, frame: Option<u32>) -> Result<()> {
    let is = |tag: Tag, expected: &str| {
        object
            .get(tag)
            .and_then(|element| element.to_str().ok())
            .is_some_and(|text| text.trim_matches([' ', '\0']) == expected)
    };
    let lossy = matches!(
        object.meta().transfer_syntax(),
        "1.2.840.10008.1.2.4.50" | "1.2.840.10008.1.2.4.51"
    );
    if !lossy || !is(Tag(0x0028, 0x0004), "RGB") || !is(Tag(0x0028, 0x0002), "3") {
        return Ok(());
    }
    let frames = object
        .get(Tag(0x0028, 0x0008))
        .map(|element| element.to_int::<usize>())
        .transpose()?
        .unwrap_or(1);
    let mut named = Ok(());
    object.update_value(Tag(0x7fe0, 0x0010), |value| {
        named = (|| {
            let offsets = value.offset_table().context("Missing offset table")?;
            let fragments = value.fragments().context("Missing compressed frames")?;
            let ranges = crate::codec_guard::frame_ranges(fragments, offsets, frames)?;
            let fragments = value.fragments_mut().context("Missing compressed frames")?;
            for (index, range) in ranges.into_iter().enumerate() {
                if frame.is_none_or(|frame| frame as usize == index) {
                    name_frame(&mut fragments[range]);
                }
            }
            Ok(())
        })();
    });
    named
}

fn name_frame(pieces: &mut [Vec<u8>]) {
    if let [stream] = pieces {
        for (place, name) in new_identifiers(stream) {
            stream[place] = name;
        }
        return;
    }
    let mut stream = pieces.concat();
    let changes = new_identifiers(&stream);
    if changes.is_empty() {
        return;
    }
    for (place, name) in changes {
        stream[place] = name;
    }
    let mut rest = stream.as_slice();
    for piece in pieces {
        let (own, others) = rest.split_at(piece.len());
        piece.copy_from_slice(own);
        rest = others;
    }
}

/// The places in a frame's stream that name a component, each with the identifier it takes, where the library would
/// convert components that are RGB; nothing where it reads them rightly or the stream says that they are YCbCr.
fn new_identifiers(stream: &[u8]) -> Vec<(usize, u8)> {
    let mut places = Vec::new();
    let mut components: Option<[u8; 3]> = None;
    let mut subsampled = false;
    let mut no_transform = false;
    let mut at = 0;
    while let Some((marker, segment)) = next_segment(stream, &mut at) {
        let start = segment.start;
        let payload = &stream[segment];
        match marker {
            // JFIF is YCbCr, and so is Adobe's marker with any transform but none.
            0xe0 if payload.starts_with(b"JFIF\0") => return Vec::new(),
            0xee if payload.starts_with(b"Adobe\0") && payload.len() >= 12 => {
                if payload[11] != 0 {
                    return Vec::new();
                }
                no_transform = true;
            }
            // The frame header of the processes that the library converts. A lossless frame it never does.
            0xc0..=0xc2 if payload.len() == 15 && payload[5] == 3 => {
                let own = [payload[6], payload[9], payload[12]];
                if own == RGB {
                    return Vec::new();
                }
                components = Some(own);
                subsampled = payload[10] != payload[7] || payload[13] != payload[7];
                places.extend([6, 9, 12].into_iter().map(|n| start + n).zip(RGB));
            }
            0xda => {
                let Some(own) = components else {
                    return Vec::new();
                };
                // Color at a lower resolution than brightness: YCbCr, unless Adobe's marker says that it is not. The
                // markers all come before the first scan.
                if subsampled && !no_transform {
                    return Vec::new();
                }
                let count = payload.first().map_or(0, |&count| usize::from(count));
                for n in 0..count {
                    let named = payload.get(1 + 2 * n);
                    let Some(which) = own.iter().position(|id| Some(id) == named) else {
                        return Vec::new();
                    };
                    places.push((start + 1 + 2 * n, RGB[which]));
                }
            }
            _ => {}
        }
    }
    if components.is_some() {
        places
    } else {
        Vec::new()
    }
}

/// The next marker of a stream that has a length, and where its content is. Steps over the compressed data between
/// scans, in which a marker is never one of the codes left out here.
fn next_segment(stream: &[u8], at: &mut usize) -> Option<(u8, Range<usize>)> {
    loop {
        *at += stream.get(*at..)?.iter().position(|&byte| byte == 0xff)?;
        match *stream.get(*at + 1)? {
            0xff => *at += 1,
            // The library stops at the end of the image, whatever follows it.
            0xd9 => return None,
            0x00 | 0x01 | 0xd0..=0xd8 => *at += 2,
            marker => {
                let length = stream.get(*at + 2..*at + 4)?;
                let end = *at + 2 + usize::from(u16::from_be_bytes([length[0], length[1]]));
                let content = *at + 4..end;
                stream.get(content.clone())?;
                *at = end;
                return Some((marker, content));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dicom_core::{
        DataElement, PrimitiveValue, VR,
        value::{PixelFragmentSequence, Value},
    };
    use dicom_object::{FileMetaTableBuilder, InMemDicomObject};

    /// What the components of every pixel hold in the streams made here.
    const STORED: [u8; 3] = [200, 90, 140];
    /// STORED taken for YCbCr, by PS3.3 C.7.6.3.1.2.
    const CONVERTED: [u8; 3] = [217, 204, 133];
    const BASELINE: &str = "1.2.840.10008.1.2.4.50";

    fn segment(stream: &mut Vec<u8>, marker: u8, payload: &[u8]) {
        stream.extend([0xff, marker]);
        stream.extend((payload.len() as u16 + 2).to_be_bytes());
        stream.extend(payload);
    }

    /// The codes of a difference's length, nine of 4 bits, that every stream here has as its first table.
    fn lengths(stream: &mut Vec<u8>) {
        let mut table = [0u8; 26];
        table[4] = 9;
        for (n, value) in table[17..].iter_mut().enumerate() {
            *value = n as u8;
        }
        segment(stream, 0xc4, &table);
    }

    /// A difference: its length's code, and its bits.
    fn difference(bits: &mut String, value: i32) {
        let size = (32 - value.unsigned_abs().leading_zeros()) as usize;
        bits.push_str(&format!("{size:04b}"));
        if size > 0 {
            let coded = if value < 0 {
                value + (1 << size) - 1
            } else {
                value
            };
            bits.push_str(&format!("{coded:0size$b}"));
        }
    }

    fn entropy(stream: &mut Vec<u8>, mut bits: String) {
        while !bits.len().is_multiple_of(8) {
            bits.push('1');
        }
        for at in (0..bits.len()).step_by(8) {
            let byte = u8::from_str_radix(&bits[at..at + 8], 2).unwrap();
            stream.push(byte);
            if byte == 0xff {
                stream.push(0);
            }
        }
    }

    fn end(mut stream: Vec<u8>) -> Vec<u8> {
        stream.extend([0xff, 0xd9]);
        if !stream.len().is_multiple_of(2) {
            stream.push(0);
        }
        stream
    }

    /// A baseline JPEG whose blocks each hold one value; `wide` gives the first component twice the resolution of the
    /// others, and `scans` puts every component in a scan of its own.
    fn jpeg(ids: [u8; 3], markers: &[(u8, &[u8])], wide: bool, scans: bool) -> Vec<u8> {
        let mut stream = vec![0xff, 0xd8];
        for (marker, payload) in markers {
            segment(&mut stream, *marker, payload);
        }
        // A step of 8 for the mean makes its coefficient the block's value less 128.
        let mut table = [1u8; 65];
        (table[0], table[1]) = (0, 8);
        segment(&mut stream, 0xdb, &table);
        let (first, width) = if wide { (0x21, 16) } else { (0x11, 8) };
        let [a, b, c] = ids;
        let frame = [8, 0, 8, 0, width, 3, a, first, 0, b, 0x11, 0, c, 0x11, 0];
        segment(&mut stream, 0xc0, &frame);
        lengths(&mut stream);
        // One code, 0, for "no other coefficient".
        let mut table = [0u8; 18];
        (table[0], table[1]) = (0x10, 1);
        segment(&mut stream, 0xc4, &table);
        let blocks = |bits: &mut String, component: usize| {
            difference(bits, i32::from(STORED[component]) - 128);
            bits.push('0');
            if wide && component == 0 {
                difference(bits, 0);
                bits.push('0');
            }
        };
        if scans {
            for (component, id) in ids.into_iter().enumerate() {
                segment(&mut stream, 0xda, &[1, id, 0, 0, 63, 0]);
                let mut bits = String::new();
                blocks(&mut bits, component);
                entropy(&mut stream, bits);
            }
        } else {
            segment(&mut stream, 0xda, &[3, a, 0, b, 0, c, 0, 0, 63, 0]);
            let mut bits = String::new();
            (0..3).for_each(|component| blocks(&mut bits, component));
            entropy(&mut stream, bits);
        }
        end(stream)
    }

    /// A lossless JPEG of 8 x 8 equal pixels, each predicted from the one before it.
    fn lossless(ids: [u8; 3]) -> Vec<u8> {
        let mut stream = vec![0xff, 0xd8];
        let [a, b, c] = ids;
        let frame = [8, 0, 8, 0, 8, 3, a, 0x11, 0, b, 0x11, 0, c, 0x11, 0];
        segment(&mut stream, 0xc3, &frame);
        lengths(&mut stream);
        segment(&mut stream, 0xda, &[3, a, 0, b, 0, c, 0, 1, 0, 0]);
        let mut bits = String::new();
        for value in STORED {
            difference(&mut bits, i32::from(value) - 128);
        }
        (3..8 * 8 * 3).for_each(|_| difference(&mut bits, 0));
        entropy(&mut stream, bits);
        end(stream)
    }

    /// An image of two equal frames, each in fragments that end at `cuts`.
    fn object(
        syntax: &str,
        photometric: &str,
        stream: &[u8],
        cuts: &[usize],
    ) -> DefaultDicomObject {
        let mut o = InMemDicomObject::new_empty();
        for (tag, vr, value) in [
            (Tag(0x0008, 0x0016), VR::UI, "1.2.840.10008.5.1.4.1.1.3.1"),
            (Tag(0x0008, 0x0018), VR::UI, "2.25.880001"),
            (Tag(0x0008, 0x0060), VR::CS, "US"),
            (Tag(0x0020, 0x000d), VR::UI, "2.25.880002"),
            (Tag(0x0020, 0x000e), VR::UI, "2.25.880003"),
            (Tag(0x0028, 0x0004), VR::CS, photometric),
            (Tag(0x0028, 0x0008), VR::IS, "2"),
        ] {
            o.put_str(tag, vr, value);
        }
        let width = if stream.windows(3).any(|part| part == [16, 3, 1]) {
            16
        } else {
            8
        };
        for (tag, n) in [
            (Tag(0x0028, 0x0002), 3u16),
            (Tag(0x0028, 0x0006), 0),
            (Tag(0x0028, 0x0010), 8),
            (Tag(0x0028, 0x0011), width),
            (Tag(0x0028, 0x0100), 8),
            (Tag(0x0028, 0x0101), 8),
            (Tag(0x0028, 0x0102), 7),
            (Tag(0x0028, 0x0103), 0),
        ] {
            o.put(DataElement::new(tag, VR::US, PrimitiveValue::from(n)));
        }
        let mut pieces = Vec::new();
        let mut from = 0;
        for &cut in cuts.iter().chain([&stream.len()]) {
            pieces.push(stream[from..cut].to_vec());
            from = cut;
        }
        let length: usize = pieces.iter().map(|piece| piece.len() + 8).sum();
        pieces.extend(pieces.clone());
        o.put(DataElement::new(
            Tag(0x7fe0, 0x0010),
            VR::OB,
            Value::PixelSequence(PixelFragmentSequence::new(vec![0, length as u32], pieces)),
        ));
        o.with_meta(FileMetaTableBuilder::new().transfer_syntax(syntax))
            .unwrap()
    }

    /// The first pixel of the image as it is shown, the same in a frame and in the volume.
    fn shown(object: DefaultDicomObject) -> [u8; 3] {
        let directory = crate::test_dir::tempdir().unwrap();
        let path = directory.path().join("color.dcm");
        object.write_to_file(&path).unwrap();
        let imported = crate::ingest::import(&[path.to_string_lossy().into_owned()]).unwrap();
        let source = &imported.sources[0];
        let volume = crate::decode::decode_volume(source).unwrap();
        for index in 0..2 {
            let frame = crate::decode::decode_frame(source, index).unwrap();
            let same = |n| frame.value(n) == volume.value(index * frame.len() + n);
            assert!((0..frame.len()).all(same));
            // Every pixel of these images is the first one.
            assert!((0..frame.len()).all(|n| frame.value(n) == frame.value(n % 3)));
        }
        [0, 1, 2].map(|n| volume.value(n) as u8)
    }

    #[test]
    fn a_lossy_jpeg_shows_the_colors_its_file_names() {
        const JFIF: (u8, &[u8]) = (0xe0, b"JFIF\0\x01\x01\0\0\x01\0\x01\0\0");
        const NONE: (u8, &[u8]) = (0xee, b"Adobe\0\x64\0\0\0\0\0");
        const YCC: (u8, &[u8]) = (0xee, b"Adobe\0\x64\0\0\0\0\x01");
        let (numbers, zero) = ([1, 2, 3], [0, 1, 2]);
        for (photometric, ids, markers, wide, expected) in [
            // The file says RGB, and the stream nothing else.
            ("RGB", numbers, vec![], false, STORED),
            ("RGB", zero, vec![], false, STORED),
            ("RGB", *b"RGB", vec![], false, STORED),
            ("RGB", *b"rgb", vec![], false, STORED),
            ("RGB", numbers, vec![NONE], false, STORED),
            ("RGB", zero, vec![NONE], false, STORED),
            ("RGB", numbers, vec![NONE], true, STORED),
            // The stream says YCbCr itself: a wrong header does not change that.
            ("RGB", numbers, vec![JFIF], false, CONVERTED),
            ("RGB", numbers, vec![YCC], false, CONVERTED),
            ("RGB", numbers, vec![], true, CONVERTED),
            // The file says YCbCr.
            ("YBR_FULL_422", numbers, vec![], true, CONVERTED),
            ("YBR_FULL", numbers, vec![], false, CONVERTED),
            ("YBR_FULL", zero, vec![], false, CONVERTED),
        ] {
            for scans in [false, true] {
                let stream = jpeg(ids, &markers, wide, scans);
                let scan = stream.windows(2).position(|at| at == [0xff, 0xda]).unwrap();
                // Whole, and in fragments that end inside a header and in the compressed data.
                for cuts in [vec![], vec![scan + 6, scan + 14]] {
                    let rgb = shown(object(BASELINE, photometric, &stream, &cuts));
                    let close = rgb.iter().zip(expected).all(|(a, b)| a.abs_diff(b) <= 1);
                    let case = format!("{photometric} {ids:?} {markers:?} {wide} {scans} {cuts:?}");
                    assert!(close, "{case}: {rgb:?}");
                }
            }
        }
    }

    #[test]
    fn what_follows_the_end_of_the_image_says_nothing_about_it() {
        let stream = jpeg([1, 2, 3], &[], false, false);
        let mut longer = stream.clone();
        segment(&mut longer, 0xe0, b"JFIF\0\x01\x01\0\0\x01\0\x01\0\0");
        segment(&mut longer, 0xda, &[1, 9, 0, 0, 63, 0]);
        assert_eq!(new_identifiers(&longer), new_identifiers(&stream));
        assert_eq!(shown(object(BASELINE, "RGB", &longer, &[])), STORED);
    }

    #[test]
    fn a_lossless_jpeg_shows_the_colors_its_file_names() {
        for syntax in ["1.2.840.10008.1.2.4.57", "1.2.840.10008.1.2.4.70"] {
            // The decoder gives the components of a lossless stream as they are, whatever it calls them.
            for ids in [[1, 2, 3], *b"RGB"] {
                let color = |photometric| shown(object(syntax, photometric, &lossless(ids), &[]));
                assert_eq!(color("RGB"), STORED);
                let converted = color("YBR_FULL");
                assert!(
                    (converted.iter().zip(CONVERTED)).all(|(a, b)| a.abs_diff(b) <= 1),
                    "{converted:?}"
                );
            }
        }
    }

    #[test]
    fn an_export_without_compression_has_the_same_colors_and_the_source_stays_as_it_is() {
        let stream = jpeg([1, 2, 3], &[], false, false);
        let directory = crate::test_dir::tempdir().unwrap();
        let path = directory.path().join("color.dcm");
        object(BASELINE, "RGB", &stream, &[])
            .write_to_file(&path)
            .unwrap();
        let before = std::fs::read(&path).unwrap();
        let out = crate::test_dir::tempdir().unwrap();
        let export = |decompress: bool| {
            let folder = out.path().join(decompress.to_string());
            let result = crate::export::export_series(
                std::slice::from_ref(&path),
                &crate::export::ExportOptions {
                    operation: None,
                    cancelled: None,
                    directory: folder.to_string_lossy().into_owned(),
                    anonymize: false,
                    dicomdir: false,
                    decompress,
                    root: false,
                    full: false,
                    zip: false,
                    smallest: false,
                },
            );
            std::path::Path::new(&result.unwrap().directory).join("DICOM/IM000001")
        };
        let plain = dicom_object::open_file(export(true)).unwrap();
        let pixels = plain.element(Tag(0x7fe0, 0x0010)).unwrap();
        let pixels = pixels.to_bytes().unwrap();
        assert!(pixels.chunks(3).all(|pixel| pixel == STORED));
        assert_eq!(std::fs::read(export(false)).unwrap(), before);
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }

    #[test]
    fn a_stream_that_cannot_be_followed_is_left_to_the_decoder() {
        let stream = jpeg([1, 2, 3], &[], false, true);
        for length in 0..stream.len() {
            // Never a panic, and a scan that is cut off is not half renamed.
            let changes = new_identifiers(&stream[..length]);
            assert!(changes.is_empty() || changes.len() >= 3);
        }
        assert_eq!(new_identifiers(&stream).len(), 6);
        let mut other = stream.clone();
        let scan = stream.windows(2).position(|at| at == [0xff, 0xda]).unwrap();
        other[scan + 5] = 9;
        assert!(new_identifiers(&other).is_empty());
    }
}
