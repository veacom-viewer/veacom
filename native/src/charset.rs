//! Text in ISO_IR 148 (Latin alphabet No. 5), a character set of Turkish files. The DICOM library does not know it and
//! reads its text as Latin alphabet No. 1. The two differ in six letters, which this module puts right: Ğ, İ, Ş, ğ, ı
//! and ş have the codes of Ð, Ý, Þ, ð, ý and þ (ISO/IEC 8859-9 and 8859-1).

use dicom_core::{
    Tag, VR,
    header::Header,
    value::{PrimitiveValue, Value},
};
use dicom_object::InMemDicomObject;
use std::mem::take;

const SPECIFIC_CHARACTER_SET: Tag = Tag(0x0008, 0x0005);

/// Starts an ISO 2022 escape sequence. The text after it may be in another set: it stays as the library read it.
const ESCAPE: char = '\u{1b}';

/// The letters as the library reads them, each with the one it stands for.
const LETTERS: [(char, char); 6] = [
    ('Ð', 'Ğ'),
    ('Ý', 'İ'),
    ('Þ', 'Ş'),
    ('ð', 'ğ'),
    ('ý', 'ı'),
    ('þ', 'ş'),
];

/// Whether the text of `obj` is in ISO_IR 148: by the set it names (PS3.3 C.12.1.1.2), or where it names none by
/// `outer`, for an item that of the dataset it is in (PS3.5 7.5.3).
pub fn in_latin5(obj: &InMemDicomObject, outer: bool) -> bool {
    let Some(sets) = obj.get(SPECIFIC_CHARACTER_SET) else {
        return outer;
    };
    // Text starts in the first set; ISO 2022 escapes in it change to the others.
    sets.to_str().is_ok_and(|sets| {
        let first = sets.split('\\').next().unwrap_or_default();
        matches!(
            first.trim_end_matches([' ', '\0']),
            "ISO_IR 148" | "ISO_IR_148" | "ISO 2022 IR 148"
        )
    })
}

/// Text the library read from ISO_IR 148, with its Turkish letters. Text that has them already stays as it is.
pub fn turkish(text: String) -> String {
    exchanged(text, LETTERS)
}

/// The same text as the library, and builds before `turkish`, read it.
pub fn misread(text: String) -> String {
    exchanged(text, LETTERS.map(|(read, letter)| (letter, read)))
}

/// Whether two files, or a file and the index that lists it, give the same text. Both readings of a letter count as the
/// Turkish one: one of the two can name a set it is not in.
pub fn same_text(one: &str, other: &str) -> bool {
    one == other || turkish(one.to_owned()) == turkish(other.to_owned())
}

fn exchanged(text: String, letters: [(char, char); 6]) -> String {
    if text.is_ascii() || text.contains(ESCAPE) {
        return text;
    }
    let letter = |c| {
        let pair = letters.iter().find(|(from, _)| *from == c);
        pair.map_or(c, |(_, to)| *to)
    };
    text.chars().map(letter).collect()
}

/// Puts the Turkish letters of `obj` right, in its sequences too, wherever its text is in ISO_IR 148. For an object
/// that is read: the library cannot write these letters in that set, so one that is written keeps its text as it was.
pub fn correct(obj: &mut InMemDicomObject) {
    fn holds_latin5(obj: &InMemDicomObject) -> bool {
        in_latin5(obj, false)
            || obj
                .iter()
                .filter_map(|element| element.items())
                .flatten()
                .any(holds_latin5)
    }
    if holds_latin5(obj) {
        correct_dataset(obj, false);
    }
}

fn correct_dataset(obj: &mut InMemDicomObject, outer: bool) {
    let latin5 = in_latin5(obj, outer);
    let tags: Vec<Tag> = obj
        .iter()
        .filter(|element| element.items().is_some() || (latin5 && in_character_set(element.vr())))
        .map(|element| element.tag())
        .collect();
    for tag in tags {
        obj.update_value(tag, |value| match value {
            Value::Sequence(sequence) => {
                for item in sequence.items_mut() {
                    correct_dataset(item, latin5);
                }
            }
            Value::Primitive(PrimitiveValue::Str(text)) => *text = turkish(take(text)),
            // An escape in one value leaves the others too: the patient key reads the values as one text.
            Value::Primitive(PrimitiveValue::Strs(texts))
                if !texts.iter().any(|text| text.contains(ESCAPE)) =>
            {
                for text in texts {
                    *text = turkish(take(text));
                }
            }
            _ => {}
        });
    }
}

/// Whether text of this kind is in the character set the dataset names (PS3.5 6.1.2.3): the rest is in the default one.
fn in_character_set(vr: VR) -> bool {
    matches!(
        vr,
        VR::LO | VR::LT | VR::PN | VR::SH | VR::ST | VR::UC | VR::UT
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use dicom_core::{DataElement, Length, value::DataSetSequence};

    const NAME: Tag = Tag(0x0010, 0x0010);
    const COMMENTS: Tag = Tag(0x0010, 0x4000);

    fn dataset(set: Option<&str>, name: &str) -> InMemDicomObject {
        let mut obj = InMemDicomObject::new_empty();
        if let Some(set) = set {
            obj.put_str(SPECIFIC_CHARACTER_SET, VR::CS, set);
        }
        obj.put_str(NAME, VR::PN, name);
        obj
    }

    fn corrected(mut obj: InMemDicomObject, tag: Tag) -> String {
        correct(&mut obj);
        obj.element(tag).unwrap().to_str().unwrap().into_owned()
    }

    #[test]
    fn puts_right_the_six_letters_of_a_file_that_names_the_set_first() {
        for set in [
            "ISO_IR 148",
            "ISO_IR 148 ",
            "ISO_IR_148",
            "ISO 2022 IR 148",
            "ISO 2022 IR 148\\ISO 2022 IR 100",
        ] {
            assert_eq!(
                corrected(dataset(Some(set), "ÐÝÞ^ðýþ ÇÖÜçöü"), NAME),
                "ĞİŞ^ğış ÇÖÜçöü",
                "{set}"
            );
        }
        // Several values in one element, and a text of the kind that holds one.
        let mut obj = dataset(Some("ISO_IR 148"), "A");
        obj.put_str(COMMENTS, VR::LT, "Iþýk\\Dað");
        obj.put_str(Tag(0x0010, 0x1000), VR::LO, "Þ1\\Þ2");
        assert_eq!(corrected(obj.clone(), COMMENTS), "Işık\\Dağ");
        assert_eq!(corrected(obj, Tag(0x0010, 0x1000)), "Ş1\\Ş2");
    }

    #[test]
    fn leaves_other_sets_escapes_and_text_outside_the_set_as_they_are() {
        // These letters are Icelandic in Latin-1, and Unicode has them all.
        for set in [
            None,
            Some(""),
            Some("ISO_IR 100"),
            Some("ISO_IR 192"),
            Some("\\ISO 2022 IR 148"),
        ] {
            assert_eq!(corrected(dataset(set, "ÞÓR^ÝR"), NAME), "ÞÓR^ÝR", "{set:?}");
        }
        let escaped = "ÞAH^\u{1b}-AÞ";
        assert_eq!(
            corrected(dataset(Some("ISO 2022 IR 148"), escaped), NAME),
            escaped
        );
        // One value with an escape leaves the others of its element as they are.
        let values = ["ÞAH", "\u{1b}-AÞ"].map(String::from);
        let mut obj = dataset(Some("ISO 2022 IR 148"), "A");
        obj.put(DataElement::new(
            NAME,
            VR::PN,
            PrimitiveValue::Strs(values.into_iter().collect()),
        ));
        assert_eq!(corrected(obj, NAME), "ÞAH\\\u{1b}-AÞ");
        // A code string is in the default set whatever the file names.
        let mut obj = dataset(Some("ISO_IR 148"), "A");
        obj.put_str(Tag(0x0008, 0x0008), VR::CS, "Þ");
        assert_eq!(corrected(obj, Tag(0x0008, 0x0008)), "Þ");
    }

    #[test]
    fn an_item_is_in_the_set_of_its_dataset_unless_it_names_its_own() {
        let sequence = Tag(0x0010, 0x1002);
        let names = |outer: Option<&str>| {
            let mut middle = dataset(None, "Þ");
            middle.put(DataElement::new(
                sequence,
                VR::SQ,
                DataSetSequence::new(vec![dataset(None, "Þ")], Length::UNDEFINED),
            ));
            let items = vec![
                middle,
                dataset(Some("ISO_IR 100"), "Þ"),
                dataset(Some("ISO_IR 148"), "Þ"),
            ];
            let mut obj = dataset(outer, "Þ");
            obj.put(DataElement::new(
                sequence,
                VR::SQ,
                DataSetSequence::new(items, Length::UNDEFINED),
            ));
            correct(&mut obj);
            let name =
                |obj: &InMemDicomObject| obj.element(NAME).unwrap().to_str().unwrap().into_owned();
            let items = obj.element(sequence).unwrap().items().unwrap();
            let inner = items[0].element(sequence).unwrap().items().unwrap();
            [&obj, &items[0], &inner[0], &items[1], &items[2]].map(name)
        };
        assert_eq!(names(Some("ISO_IR 148")), ["Ş", "Ş", "Ş", "Þ", "Ş"]);
        assert_eq!(names(Some("ISO_IR 100")), ["Þ", "Þ", "Þ", "Þ", "Ş"]);
        assert_eq!(names(None), ["Þ", "Þ", "Þ", "Þ", "Ş"]);
    }

    #[test]
    fn a_text_is_the_same_in_a_file_that_names_its_set_and_in_one_that_does_not() {
        assert!(same_text("Ş1", "Þ1") && same_text("Þ1", "Ş1") && same_text("P1", "P1"));
        assert!(!same_text("Ş1", "S1") && !same_text("Ş1", "Ş2") && !same_text("Ş1", ""));
    }

    #[test]
    fn a_misread_text_and_its_turkish_reading_give_each_other_back() {
        let latin1: String = (0xa0..=0xffu8).map(char::from).collect();
        let read = turkish(latin1.clone());
        assert_eq!(misread(read.clone()), latin1);
        assert_eq!(turkish(read.clone()), read);
        assert_eq!(misread(latin1.clone()), latin1);
        let escaped = "Ş^\u{1b}-AÞ";
        assert_eq!(turkish(escaped.into()), escaped);
        assert_eq!(misread(escaped.into()), escaped);
    }
}
