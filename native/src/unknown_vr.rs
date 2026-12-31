//! Public elements stored without their type (VR UN). A system that did not know an element passes it on this way, and
//! the library then gives its bytes: a CT whose Modality is stored so read as no CT, and its name as numbers. Whoever
//! knows the element may read its value as Implicit VR Little Endian, in a file of any transfer syntax (PS3.5 6.2.2).

use anyhow::{Context, Result, bail, ensure};
use dicom_core::{PrimitiveValue, Tag, VR, dictionary::DataDictionary, header::Header};
use dicom_dictionary_std::StandardDataDictionary;
use dicom_object::{InMemDicomObject, mem::InMemElement};
use dicom_parser::{
    StatefulDecode,
    dataset::{LazyDataToken, lazy_read::LazyDataSetReader},
};
use dicom_transfer_syntax_registry::entries::IMPLICIT_VR_LITTLE_ENDIAN;

use crate::input_guard::{MAX_DEPTH, MAX_ELEMENTS};

const SPECIFIC_CHARACTER_SET: Tag = Tag(0x0008, 0x0005);
const PIXEL_REPRESENTATION: Tag = Tag(0x0028, 0x0103);
const ITEM: Tag = Tag(0xfffe, 0xe000);

/// Gives the public elements of `obj` that are stored as UN, in its sequences too, their own type and value. One that
/// the dictionary does not know, or whose bytes are not such a value, stays as it is; so do private elements, whose
/// readers go by their creator, and the pixels.
pub fn restore(obj: &mut InMemDicomObject) {
    fn any(obj: &InMemDicomObject) -> bool {
        obj.iter().any(|element| {
            untyped(element) || element.items().is_some_and(|items| items.iter().any(any))
        })
    }
    if any(obj) {
        let mut left = MAX_ELEMENTS;
        restore_dataset(obj, &Around::default(), 0, &mut left);
    }
}

/// The value of an element of the image itself that is stored as UN, or `value` where it cannot be read.
pub fn typed(tag: Tag, value: PrimitiveValue) -> PrimitiveValue {
    let PrimitiveValue::U8(bytes) = &value else {
        return value;
    };
    let mut left = MAX_ELEMENTS;
    read(tag, bytes, &Around::default(), 0, &mut left)
        .ok()
        .and_then(|element| element.into_value().into_primitive())
        .unwrap_or(value)
}

/// What the elements around one say about it: the character set of its text, and whether the pixels are signed, which
/// makes the values that some elements give for pixels signed too.
#[derive(Clone, Default)]
struct Around {
    set: String,
    signed: bool,
}

impl Around {
    /// For the elements of `obj`, which is an item of a dataset with `self`.
    fn within(&self, obj: &InMemDicomObject) -> Self {
        let own = |tag: Tag, vr: VR| obj.get(tag).filter(|element| element.vr() == vr);
        let set = own(SPECIFIC_CHARACTER_SET, VR::CS).and_then(|element| element.to_str().ok());
        let signed =
            own(PIXEL_REPRESENTATION, VR::US).and_then(|element| element.to_int::<u16>().ok());
        Self {
            set: set.map_or_else(|| self.set.clone(), |set| set.into_owned()),
            signed: signed.map_or(self.signed, |signed| signed != 0),
        }
    }
}

fn untyped(element: &InMemElement) -> bool {
    let tag = element.tag();
    element.vr() == VR::UN && tag.0.is_multiple_of(2) && tag.0 != 0x7fe0
}

/// `outer` is what the dataset says that `obj` is an item of, `depth` the sequences it lies in, `left` the elements that
/// may still be read from bytes.
fn restore_dataset(obj: &mut InMemDicomObject, outer: &Around, depth: usize, left: &mut usize) {
    let mut stored: Vec<(Tag, Vec<u8>)> = Vec::new();
    let mut sequences = Vec::new();
    for element in obj.iter() {
        if untyped(element) {
            match element.value().primitive() {
                Some(PrimitiveValue::U8(bytes)) => stored.push((element.tag(), bytes.to_vec())),
                Some(PrimitiveValue::Empty) => stored.push((element.tag(), Vec::new())),
                _ => {}
            }
        } else if element.items().is_some() {
            sequences.push(element.tag());
        }
    }
    // What the others are read by comes first.
    stored.sort_by_key(|(tag, _)| !matches!(*tag, SPECIFIC_CHARACTER_SET | PIXEL_REPRESENTATION));
    let mut around = outer.within(obj);
    for (tag, bytes) in stored {
        if let Ok(element) = read(tag, &bytes, &around, depth, left) {
            obj.put(element);
            if matches!(tag, SPECIFIC_CHARACTER_SET | PIXEL_REPRESENTATION) {
                around = outer.within(obj);
            }
        }
    }
    for tag in sequences {
        obj.update_value(tag, |value| {
            for item in value.items_mut().into_iter().flatten() {
                restore_dataset(item, &around, depth + 1, left);
            }
        });
    }
}

/// Reads an element from its bytes as a file in Implicit VR Little Endian holds them. Only one that would be written
/// with the same bytes is read: a value of the wrong length or text that its character set does not know would lose
/// some in a copy of the file.
fn read(
    tag: Tag,
    bytes: &[u8],
    around: &Around,
    depth: usize,
    left: &mut usize,
) -> Result<InMemElement> {
    StandardDataDictionary
        .by_tag(tag)
        .context("Unknown element")?;
    let mut dataset = Vec::with_capacity(bytes.len() + around.set.len() + 40);
    let mut push = |tag: Tag, value: &[u8]| -> Result<()> {
        dataset.extend(tag.0.to_le_bytes());
        dataset.extend(tag.1.to_le_bytes());
        dataset.extend(u32::try_from(value.len())?.to_le_bytes());
        dataset.extend(value);
        Ok(())
    };
    if tag != SPECIFIC_CHARACTER_SET && !around.set.is_empty() {
        let mut set = around.set.as_bytes().to_vec();
        set.resize(set.len().next_multiple_of(2), b' ');
        push(SPECIFIC_CHARACTER_SET, &set)?;
    }
    if tag != PIXEL_REPRESENTATION && around.signed {
        push(PIXEL_REPRESENTATION, &1u16.to_le_bytes())?;
    }
    push(tag, bytes)?;
    let stored = values(&dataset, tag, depth, left)?;
    let syntax = IMPLICIT_VR_LITTLE_ENDIAN.erased();
    let object = InMemDicomObject::read_dataset_with_ts(dataset.as_slice(), &syntax)?;
    let mut again = MAX_ELEMENTS;
    let mut written = Vec::with_capacity(dataset.len());
    object.write_dataset_with_ts(&mut written, &syntax)?;
    ensure!(
        values(&written, tag, depth, &mut again)? == stored,
        "Not a value of its type"
    );
    let element = object.element(tag)?.clone();
    ensure!(element.vr() != VR::UN, "Unknown element");
    Ok(element)
}

/// What the element `tag` of a dataset in Implicit VR Little Endian holds, by its bytes: its value, or that of every
/// element in its items, with how deep it lies; text without what fills it up. The bytes of a sequence were one value to
/// the checks that every file goes through (input_guard): its elements and how deep they lie are held to the same limits
/// here, before anything is built from them.
fn values(
    dataset: &[u8],
    tag: Tag,
    depth: usize,
    left: &mut usize,
) -> Result<Vec<(usize, Tag, Vec<u8>)>> {
    let syntax = IMPLICIT_VR_LITTLE_ENDIAN.erased();
    let mut reader = LazyDataSetReader::new_with_ts(std::io::Cursor::new(dataset), &syntax)?;
    let mut found = Vec::new();
    let mut inside = depth;
    while let Some(token) = reader.advance() {
        match token? {
            LazyDataToken::SequenceStart { tag, .. } => {
                inside += 1;
                ensure!(inside <= MAX_DEPTH, "Sequences nested too deep");
                found.push((inside, tag, Vec::new()));
            }
            LazyDataToken::ItemStart { .. } => found.push((inside, ITEM, Vec::new())),
            LazyDataToken::SequenceEnd => inside -= 1,
            LazyDataToken::LazyValue { header, decoder } => {
                let length = header.len.get().context("Undefined value length")?;
                let mut value = Vec::new();
                decoder.read_to_vec(length, &mut value)?;
                if !binary(header.vr) {
                    let end = value.iter().rposition(|byte| !matches!(byte, b' ' | 0));
                    value.truncate(end.map_or(0, |end| end + 1));
                }
                if inside > depth || header.tag == tag {
                    found.push((inside, header.tag, value));
                }
            }
            LazyDataToken::PixelSequenceStart => bail!("Pixels in a sequence"),
            _ => continue,
        }
        if inside > depth {
            *left = left.checked_sub(1).context("Too many elements")?;
        }
    }
    ensure!(inside == depth, "Truncated sequence");
    Ok(found)
}

fn binary(vr: VR) -> bool {
    matches!(
        vr,
        VR::AT
            | VR::FL
            | VR::FD
            | VR::OB
            | VR::OD
            | VR::OF
            | VR::OL
            | VR::OV
            | VR::OW
            | VR::SL
            | VR::SS
            | VR::SV
            | VR::UL
            | VR::UN
            | VR::US
            | VR::UV
    )
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use dicom_core::{DataElement, Length, value::DataSetSequence};

    /// Stores the public elements of `obj` as UN, but the pixels and those of `kept`: an element's bytes are those of a
    /// file in Implicit VR.
    pub(crate) fn untype(obj: &mut InMemDicomObject, kept: &[Tag]) {
        for tag in obj.tags().collect::<Vec<_>>() {
            if tag.0 % 2 == 1 || tag.0 == 0x7fe0 || kept.contains(&tag) {
                continue;
            }
            let element = obj.take_element(tag).unwrap();
            let mut alone = InMemDicomObject::new_empty();
            if tag != SPECIFIC_CHARACTER_SET
                && let Some(set) = obj.get(SPECIFIC_CHARACTER_SET)
            {
                let set = match set.value().primitive() {
                    Some(PrimitiveValue::U8(bytes)) => String::from_utf8(bytes.to_vec()).unwrap(),
                    _ => set.to_str().unwrap().into_owned(),
                };
                alone.put_str(SPECIFIC_CHARACTER_SET, VR::CS, set);
            }
            let mut before = Vec::new();
            let syntax = IMPLICIT_VR_LITTLE_ENDIAN.erased();
            alone.write_dataset_with_ts(&mut before, &syntax).unwrap();
            alone.put(element);
            let mut bytes = Vec::new();
            alone.write_dataset_with_ts(&mut bytes, &syntax).unwrap();
            put_bytes(obj, tag, &bytes[before.len() + 8..]);
        }
    }

    fn put_bytes(obj: &mut InMemDicomObject, tag: Tag, bytes: &[u8]) {
        obj.put(DataElement::new(
            tag,
            VR::UN,
            PrimitiveValue::from(bytes.to_vec()),
        ));
    }

    fn text(obj: &InMemDicomObject, tag: Tag) -> String {
        crate::ingest::text(obj, tag)
    }

    const NAME: Tag = Tag(0x0010, 0x0010);
    const ITEMS: Tag = Tag(0x0008, 0x1115);

    #[test]
    fn elements_get_their_own_type_and_value_back() {
        let mut inner = InMemDicomObject::new_empty();
        inner.put_str(NAME, VR::PN, "ÖZGÜR^ŞULE");
        inner.put_str(Tag(0x0020, 0x000e), VR::UI, "1.2.3");
        let mut whole = InMemDicomObject::new_empty();
        whole.put_str(SPECIFIC_CHARACTER_SET, VR::CS, "ISO_IR 192");
        whole.put_str(Tag(0x0008, 0x0060), VR::CS, "CT");
        whole.put_str(NAME, VR::PN, "ŞEKER^AYŞE");
        whole.put_str(Tag(0x0028, 0x0030), VR::DS, "0.5\\0.25");
        whole.put(DataElement::new(
            Tag(0x0028, 0x0010),
            VR::US,
            PrimitiveValue::from(512u16),
        ));
        whole.put(DataElement::new(
            ITEMS,
            VR::SQ,
            DataSetSequence::new(vec![inner], Length::UNDEFINED),
        ));
        // Stored so: all of it, all but the character set, and only what lies in the sequence's item.
        let mut all = whole.clone();
        untype(&mut all, &[]);
        assert!(all.iter().all(|element| element.vr() == VR::UN));
        let mut most = whole.clone();
        untype(&mut most, &[SPECIFIC_CHARACTER_SET]);
        let mut nested = whole.clone();
        nested.update_value(ITEMS, |value| {
            for item in value.items_mut().unwrap() {
                let mut own = std::mem::replace(item, InMemDicomObject::new_empty());
                own.put_str(SPECIFIC_CHARACTER_SET, VR::CS, "ISO_IR 192");
                untype(&mut own, &[]);
                own.remove_element(SPECIFIC_CHARACTER_SET);
                *item = own;
            }
        });
        for mut stored in [all, most, nested] {
            restore(&mut stored);
            assert_eq!(text(&stored, Tag(0x0008, 0x0060)), "CT");
            assert_eq!(text(&stored, NAME), "ŞEKER^AYŞE");
            assert_eq!(text(&stored, Tag(0x0028, 0x0030)), "0.5\\0.25");
            let rows = stored.element(Tag(0x0028, 0x0010)).unwrap();
            assert_eq!(rows.to_int::<u32>().unwrap(), 512);
            let item = &stored.element(ITEMS).unwrap().items().unwrap()[0];
            assert_eq!(text(item, NAME), "ÖZGÜR^ŞULE");
            for tag in whole.tags() {
                let vr = |obj: &InMemDicomObject| obj.element(tag).unwrap().vr();
                assert_eq!(vr(&stored), vr(&whole), "{tag}");
            }
        }
        // The value alone, as the checks before reading ask for it.
        let rows = typed(
            Tag(0x0028, 0x0010),
            PrimitiveValue::from([0u8, 2].as_slice()),
        );
        assert_eq!(rows, PrimitiveValue::from(512u16));
        let frames = PrimitiveValue::from("12");
        assert_eq!(typed(Tag(0x0028, 0x0008), frames.clone()), frames);
    }

    #[test]
    fn what_cannot_be_read_stays_as_it_is() {
        // An item and in it the sequence again, both of undefined length, and all of them closed.
        let nested = |depth: usize| {
            let start = [
                0xfe, 0xff, 0x00, 0xe0, 0xff, 0xff, 0xff, 0xff, 0x08, 0x00, 0x15, 0x11, 0xff, 0xff,
                0xff, 0xff,
            ];
            let end = [
                0xfe, 0xff, 0xdd, 0xe0, 0, 0, 0, 0, 0xfe, 0xff, 0x0d, 0xe0, 0, 0, 0, 0,
            ];
            [start.repeat(depth - 1), end.repeat(depth - 1)].concat()
        };
        let mut allowed = InMemDicomObject::new_empty();
        put_bytes(&mut allowed, ITEMS, &nested(MAX_DEPTH));
        restore(&mut allowed);
        assert_eq!(allowed.element(ITEMS).unwrap().vr(), VR::SQ);
        let empty_items = [0xfe, 0xff, 0x00, 0xe0, 0, 0, 0, 0].repeat(MAX_ELEMENTS + 1);
        for (tag, bytes) in [
            // An element the dictionary does not know, a private one, and one of the pixels'.
            (Tag(0x0008, 0x0fff), b"CT".to_vec()),
            (Tag(0x0009, 0x0010), b"SOMEONE ".to_vec()),
            (Tag(0x7fe0, 0x0010), vec![1, 2, 3, 4]),
            // Sequences that are none, that end early, that lie too deep and that hold too much.
            (ITEMS, vec![1, 2, 3, 4, 5, 6, 7, 8]),
            (ITEMS, vec![0xfe, 0xff, 0x00, 0xe0, 100, 0, 0, 0, 1, 2]),
            (ITEMS, nested(MAX_DEPTH + 1)),
            (ITEMS, empty_items),
            // Values that would lose bytes: two and a half numbers, and text that is no UTF-8.
            (Tag(0x0018, 0x1310), vec![1, 0, 2, 0, 3]),
            (Tag(0x0018, 0x9087), vec![1; 10]),
            (NAME, b"\xdeEKER^AY\xdeE".to_vec()),
            (
                ITEMS,
                [
                    &[0xfe, 0xff, 0x00, 0xe0, 18, 0, 0, 0][..],
                    &[0x10, 0x00, 0x10, 0x00, 10, 0, 0, 0],
                    b"\xdeEKER^AY\xdeE",
                ]
                .concat(),
            ),
        ] {
            let mut obj = InMemDicomObject::new_empty();
            obj.put_str(SPECIFIC_CHARACTER_SET, VR::CS, "ISO_IR 192");
            put_bytes(&mut obj, tag, &bytes);
            put_bytes(&mut obj, Tag(0x0010, 0x0020), b"P1");
            restore(&mut obj);
            let element = obj.element(tag).unwrap();
            assert_eq!(element.vr(), VR::UN, "{tag}");
            assert_eq!(*element.to_bytes().unwrap(), *bytes, "{tag}");
            // The others are read all the same.
            assert_eq!(text(&obj, Tag(0x0010, 0x0020)), "P1");
        }
    }

    #[test]
    fn what_fills_up_a_value_and_empty_values_do_not_matter() {
        let mut obj = InMemDicomObject::new_empty();
        for (tag, bytes) in [
            (Tag(0x0008, 0x0018), &b"1.2.3 "[..]),
            (Tag(0x0008, 0x0060), b"CT\0\0"),
            (Tag(0x0008, 0x0080), b""),
            (Tag(0x0020, 0x0011), b" 7  "),
            // Of an odd length, which a copy fills up.
            (Tag(0x0010, 0x0020), b"P12"),
            (ITEMS, b""),
        ] {
            put_bytes(&mut obj, tag, bytes);
        }
        obj.put(DataElement::new(NAME, VR::UN, PrimitiveValue::Empty));
        restore(&mut obj);
        assert!(obj.iter().all(|element| element.vr() != VR::UN));
        assert_eq!(text(&obj, Tag(0x0008, 0x0018)), "1.2.3");
        assert_eq!(text(&obj, Tag(0x0008, 0x0060)), "CT");
        assert_eq!(text(&obj, Tag(0x0010, 0x0020)), "P12");
        assert_eq!(
            obj.element(Tag(0x0020, 0x0011))
                .unwrap()
                .to_int::<i32>()
                .unwrap(),
            7
        );
        assert_eq!(obj.element(Tag(0x0008, 0x0080)).unwrap().vr(), VR::LO);
        assert_eq!(obj.element(NAME).unwrap().vr(), VR::PN);
        assert!(obj.element(ITEMS).unwrap().items().unwrap().is_empty());
    }

    #[test]
    fn values_given_for_signed_pixels_are_signed() {
        for untyped in [false, true] {
            let mut inner = InMemDicomObject::new_empty();
            put_bytes(&mut inner, Tag(0x0028, 0x0120), &(-2000i16).to_le_bytes());
            let mut obj = InMemDicomObject::new_empty();
            obj.put(DataElement::new(
                PIXEL_REPRESENTATION,
                VR::US,
                PrimitiveValue::from(1u16),
            ));
            if untyped {
                put_bytes(&mut obj, PIXEL_REPRESENTATION, &[1, 0]);
            }
            // One before the element that says so, and one after it.
            put_bytes(&mut obj, Tag(0x0018, 0x9810), &(-3i16).to_le_bytes());
            put_bytes(&mut obj, Tag(0x0028, 0x0106), &(-1024i16).to_le_bytes());
            put_bytes(&mut obj, Tag(0x0028, 0x0010), &40000u16.to_le_bytes());
            obj.put(DataElement::new(
                ITEMS,
                VR::SQ,
                DataSetSequence::new(vec![inner], Length::UNDEFINED),
            ));
            restore(&mut obj);
            let velocity = obj.element(Tag(0x0018, 0x9810)).unwrap();
            assert_eq!(velocity.to_int::<i32>().unwrap(), -3);
            let smallest = obj.element(Tag(0x0028, 0x0106)).unwrap();
            assert_eq!(
                (smallest.vr(), smallest.to_int::<i32>().unwrap()),
                (VR::SS, -1024)
            );
            let rows = obj.element(Tag(0x0028, 0x0010)).unwrap();
            assert_eq!((rows.vr(), rows.to_int::<i32>().unwrap()), (VR::US, 40000));
            let item = &obj.element(ITEMS).unwrap().items().unwrap()[0];
            let padding = item.element(Tag(0x0028, 0x0120)).unwrap();
            assert_eq!(
                (padding.vr(), padding.to_int::<i32>().unwrap()),
                (VR::SS, -2000)
            );
        }
    }

    #[test]
    fn a_name_in_an_untyped_sequence_is_not_left_in_a_cleaned_copy() {
        let mut inner = InMemDicomObject::new_empty();
        inner.put_str(Tag(0x0008, 0x1050), VR::PN, "HIDDEN^NAME");
        let mut obj = InMemDicomObject::new_empty();
        for (tag, vr, value) in [
            (Tag(0x0008, 0x0016), VR::UI, "1.2.840.10008.5.1.4.1.1.7"),
            (Tag(0x0008, 0x0018), VR::UI, "2.25.770001"),
            (Tag(0x0008, 0x0060), VR::CS, "OT"),
            (NAME, VR::PN, "HIDDEN^PATIENT"),
            (Tag(0x0020, 0x000d), VR::UI, "2.25.770002"),
            (Tag(0x0020, 0x000e), VR::UI, "2.25.770003"),
        ] {
            obj.put_str(tag, vr, value);
        }
        obj.put(DataElement::new(
            ITEMS,
            VR::SQ,
            DataSetSequence::new(vec![inner], Length::UNDEFINED),
        ));
        untype(&mut obj, &[]);
        // The same in a sequence that ends too early, which cannot be read.
        let mut bytes = Vec::new();
        for part in [
            &[0xfe, 0xff, 0x00, 0xe0, 90, 0, 0, 0][..],
            &[0x08, 0x00, 0x50, 0x10, 12, 0, 0, 0],
            b"HIDDEN^NAME ",
        ] {
            bytes.extend(part);
        }
        put_bytes(&mut obj, Tag(0x0008, 0x1140), &bytes);
        let folder = crate::test_dir::tempdir().unwrap();
        let path = folder.path().join("untyped.dcm");
        let meta = dicom_object::FileMetaTableBuilder::new()
            .media_storage_sop_class_uid("1.2.840.10008.5.1.4.1.1.7")
            .media_storage_sop_instance_uid("2.25.770001")
            .transfer_syntax("1.2.840.10008.1.2.1")
            .build()
            .unwrap();
        obj.with_exact_meta(meta).write_to_file(&path).unwrap();
        let holds = |path: &std::path::Path| {
            let bytes = std::fs::read(path).unwrap();
            bytes.windows(6).any(|part| part == b"HIDDEN")
        };
        assert!(holds(&path));
        let out = crate::test_dir::tempdir().unwrap();
        for full in [false, true] {
            let result = crate::export::export_series(
                std::slice::from_ref(&path),
                &crate::export::ExportOptions {
                    operation: None,
                    cancelled: None,
                    directory: out.path().to_string_lossy().into_owned(),
                    anonymize: true,
                    dicomdir: false,
                    decompress: false,
                    root: false,
                    full,
                    zip: false,
                    smallest: false,
                },
            )
            .unwrap();
            let copy = std::path::Path::new(&result.directory).join("DICOM/IM000001");
            assert!(!holds(&copy), "{full}");
        }
    }
}
