use crate::charset;
use dicom_core::Tag;
use dicom_object::InMemDicomObject;
use sha2::{Digest, Sha256};

#[derive(Eq, Hash, PartialEq, serde::Serialize)]
pub struct PatientKey {
    id: String,
    issuer: String,
    issuer_qualifiers: Vec<(String, String, String)>,
    name: String,
    birth_date: String,
    study: Option<String>,
}

/// The keys of the patient a file belongs to.
pub struct PatientKeys {
    /// `patient_key`.
    pub patient: PatientKey,
    /// Where `patient` joins an ID without an issuer across studies, the key earlier builds made for it: scoped to the
    /// study, with the name as written. PET measurements those builds kept are found by it.
    pub study_scoped: Option<PatientKey>,
    /// Where `patient` has letters that earlier builds misread, the key they made. What is measured on the file's study
    /// is kept under it, now as then.
    pub kept: Option<PatientKey>,
}

/// The patient a file belongs to. An ID with an issuer names one patient wherever it appears. An ID without one names
/// one patient across studies together with the name (as `comparable_name` reads it) and the birth date; with any of
/// the three missing, the key is scoped to the study. The six letters that ISO_IR 148 and Latin-1 have at the same codes
/// count as the Turkish ones: files of one study can hold the same name and not name the same set (`charset`).
pub fn patient_key(obj: &InMemDicomObject) -> PatientKey {
    keys(obj, false).0
}

pub fn patient_keys(obj: &InMemDicomObject) -> PatientKeys {
    let (patient, study_scoped) = keys(obj, false);
    // The key scoped to the study has the name as written, and `patient` its base letters.
    if study_scoped.as_ref().unwrap_or(&patient).is_ascii() {
        return PatientKeys {
            patient,
            study_scoped,
            kept: None,
        };
    }
    let (kept, study_scoped) = keys(obj, true);
    PatientKeys {
        kept: (kept != patient).then_some(kept),
        patient,
        study_scoped,
    }
}

/// `patient_key`, and where it joins studies the key scoped to the study. With `misread`, those that builds before
/// `charset` made: they read ISO_IR 148 as Latin-1.
fn keys(obj: &InMemDicomObject, misread: bool) -> (PatientKey, Option<PatientKey>) {
    use crate::ingest::text as plain;
    let latin5 = misread && charset::in_latin5(obj, false);
    let text = |dataset: &InMemDicomObject, tag| {
        let text = plain(dataset, tag);
        if !misread {
            charset::turkish(text)
        } else if charset::in_latin5(dataset, latin5) {
            charset::misread(text)
        } else {
            text
        }
    };
    let id = text(obj, Tag(0x0010, 0x0020));
    let issuer = text(obj, Tag(0x0010, 0x0021));
    let qualifiers: Vec<_> = obj
        .get(Tag(0x0010, 0x0024))
        .and_then(|e| e.value().items())
        .into_iter()
        .flatten()
        .map(|item| {
            (
                text(item, Tag(0x0040, 0x0031)),
                text(item, Tag(0x0040, 0x0032)),
                text(item, Tag(0x0040, 0x0033)),
            )
        })
        .collect();
    let issued = !id.is_empty()
        && (!issuer.is_empty()
            || qualifiers.iter().any(|(local, universal, kind)| {
                !local.is_empty() || (!universal.is_empty() && !kind.is_empty())
            }));
    let name = text(obj, Tag(0x0010, 0x0010));
    let birth_date = plain(obj, Tag(0x0010, 0x0030));
    if issued {
        let key = PatientKey {
            id,
            issuer,
            issuer_qualifiers: qualifiers,
            name,
            birth_date,
            study: None,
        };
        return (key, None);
    }
    let study = plain(obj, Tag(0x0020, 0x000d));
    let comparable = comparable_name(&name);
    let scoped = PatientKey {
        id: id.clone(),
        issuer: issuer.clone(),
        issuer_qualifiers: qualifiers.clone(),
        name,
        birth_date: birth_date.clone(),
        study: Some(if study.is_empty() {
            plain(obj, Tag(0x0008, 0x0018))
        } else {
            study
        }),
    };
    if id.is_empty() || comparable.is_empty() || birth_date.is_empty() {
        return (scoped, None);
    }
    let joined = PatientKey {
        id,
        issuer,
        issuer_qualifiers: qualifiers,
        name: comparable,
        birth_date,
        study: None,
    };
    (joined, Some(scoped))
}

/// A name as studies without an issuer are joined by: without case, with `^` (between the name's parts) and runs of
/// spaces as one space, and with Turkish letters as their Latin base letters (Ş as s, İ and ı as i, â as a). Systems
/// that write only ASCII spell ŞEKER as SEKER, and Turkish case pairs (I and ı, İ and i) would otherwise keep IŞIK
/// and Işık apart. Combining marks are left out: a decomposed İ is an I with one. Other letters stay as written.
fn comparable_name(name: &str) -> String {
    let words: Vec<String> = name
        .split(|c: char| c == '^' || c.is_whitespace())
        .map(|word| {
            word.chars()
                .filter(|c| !matches!(c, '\u{300}'..='\u{36f}'))
                .flat_map(|c| latin_base(c).to_lowercase())
                .collect()
        })
        .filter(|word: &String| !word.is_empty())
        .collect();
    words.join(" ")
}

fn latin_base(c: char) -> char {
    match c {
        'Ç' | 'ç' => 'c',
        'Ğ' | 'ğ' => 'g',
        'İ' | 'ı' | 'Î' | 'î' => 'i',
        'Ö' | 'ö' => 'o',
        'Ş' | 'ş' => 's',
        'Ü' | 'ü' | 'Û' | 'û' => 'u',
        'Â' | 'â' => 'a',
        other => other,
    }
}

impl PatientKey {
    /// Whether its text has no letter outside ASCII, and so none that was ever misread.
    fn is_ascii(&self) -> bool {
        let qualifiers = self.issuer_qualifiers.iter();
        [&self.id, &self.issuer, &self.name]
            .into_iter()
            .chain(qualifiers.flat_map(|(local, universal, kind)| [local, universal, kind]))
            .all(|text| text.is_ascii())
    }

    /// Length-delimited fields prevent different identifiers from producing the same catalog key.
    pub fn digest(&self) -> String {
        let bytes =
            serde_json::to_vec(self).expect("patient identity has only strings and sequences");
        crate::random::hex(&Sha256::digest(bytes))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dicom_core::VR;

    fn file(id: &str, issuer: &str, name: &str, birth_date: &str, study: &str) -> InMemDicomObject {
        let mut obj = InMemDicomObject::new_empty();
        for (tag, vr, value) in [
            (Tag(0x0010, 0x0020), VR::LO, id),
            (Tag(0x0010, 0x0021), VR::LO, issuer),
            (Tag(0x0010, 0x0010), VR::PN, name),
            (Tag(0x0010, 0x0030), VR::DA, birth_date),
            (Tag(0x0020, 0x000d), VR::UI, study),
        ] {
            if !value.is_empty() {
                obj.put_str(tag, vr, value);
            }
        }
        obj
    }

    const CHARACTER_SET: Tag = Tag(0x0008, 0x0005);

    #[test]
    fn a_name_read_with_its_turkish_letters_or_misread_is_one_patients_and_keeps_the_key_of_earlier_builds()
     {
        // The digests those builds made of the name as they read it. Measurements are kept under them.
        for (issuer, birth_date, kept, scoped) in [
            (
                "",
                "19800101",
                r#"{"id":"P1","issuer":"","issuer_qualifiers":[],"name":"iþik þýrýn dað","birth_date":"19800101","study":null}"#,
                Some(
                    r#"{"id":"P1","issuer":"","issuer_qualifiers":[],"name":"IÞIK^ÞÝRÝN Dað","birth_date":"19800101","study":"1.2.2"}"#,
                ),
            ),
            (
                "SITE-A",
                "19800101",
                r#"{"id":"P1","issuer":"SITE-A","issuer_qualifiers":[],"name":"IÞIK^ÞÝRÝN Dað","birth_date":"19800101","study":null}"#,
                None,
            ),
            (
                "",
                "",
                r#"{"id":"P1","issuer":"","issuer_qualifiers":[],"name":"IÞIK^ÞÝRÝN Dað","birth_date":"","study":"1.2.2"}"#,
                None,
            ),
        ] {
            let unicode = file("P1", issuer, "IŞIK^ŞİRİN Dağ", birth_date, "1.2.2");
            let keys = patient_keys(&unicode);
            assert!(keys.kept.is_none(), "read right by those builds");
            // As the library reads the bytes of ISO_IR 148, in a file that names no set, Latin-1, or that set, and as
            // `charset::correct` leaves the last.
            let mut read = vec![file("P1", issuer, "IÞIK^ÞÝRÝN Dað", birth_date, "1.2.2")];
            for set in ["ISO_IR 100", "ISO_IR 148"] {
                let mut obj = read[0].clone();
                obj.put_str(CHARACTER_SET, VR::CS, set);
                read.push(obj);
            }
            let mut corrected = read[2].clone();
            charset::correct(&mut corrected);
            read.push(corrected);
            for obj in &read {
                let PatientKeys {
                    patient,
                    study_scoped,
                    kept: key,
                } = patient_keys(obj);
                assert!(patient == keys.patient && patient == patient_key(obj));
                assert_eq!(key.map(|key| key.digest()), Some(sha(kept)));
                assert_eq!(study_scoped.map(|key| key.digest()), scoped.map(sha));
            }
        }
        // Letters that Latin-1 and ISO_IR 148 share were read right.
        let mut shared = file("P1", "", "ÇÖL^ÜMÜT", "19800101", "1.2.1");
        shared.put_str(CHARACTER_SET, VR::CS, "ISO_IR 148");
        assert!(patient_keys(&shared).kept.is_none());
    }

    #[test]
    fn an_issuers_qualifiers_are_read_in_the_character_set_of_their_item() {
        use dicom_core::{DataElement, Length, value::DataSetSequence};
        let local = Tag(0x0040, 0x0031);
        let keys = |outer: &str, inner: Option<&str>| {
            let mut item = InMemDicomObject::new_empty();
            if let Some(set) = inner {
                item.put_str(CHARACTER_SET, VR::CS, set);
            }
            item.put_str(local, VR::UT, "Þ");
            let mut obj = file("P1", "", "HASTA", "19800101", "1.2.1");
            obj.put_str(CHARACTER_SET, VR::CS, outer);
            obj.put(DataElement::new(
                Tag(0x0010, 0x0024),
                VR::SQ,
                DataSetSequence::new(vec![item], Length::UNDEFINED),
            ));
            charset::correct(&mut obj);
            patient_keys(&obj)
        };
        let kept = sha(
            r#"{"id":"P1","issuer":"","issuer_qualifiers":[["Þ","",""]],"name":"HASTA","birth_date":"19800101","study":null}"#,
        );
        for (outer, inner) in [
            ("ISO_IR 148", None),
            ("ISO_IR 100", Some("ISO_IR 148")),
            ("ISO_IR 148", Some("ISO_IR 100")),
        ] {
            let keys = keys(outer, inner);
            assert_eq!(keys.patient.issuer_qualifiers[0].0, "Ş");
            assert_eq!(keys.kept.map(|key| key.digest()), Some(kept.clone()));
        }
    }

    fn sha(text: &str) -> String {
        crate::random::hex(&Sha256::digest(text.as_bytes()))
    }

    #[test]
    fn joins_studies_without_an_issuer_by_id_name_and_birth_date() {
        let first = patient_keys(&file("P1", "", "SENTETIK^HASTA", "19800101", "1.2.1"));
        let second = patient_keys(&file("P1", "", "sentetik  hasta ", "19800101", "1.2.2"));
        assert!(first.patient == second.patient);
        // Each study keeps the key earlier builds made for it.
        assert!(first.study_scoped.is_some() && second.study_scoped.is_some());
        assert!(first.study_scoped != second.study_scoped);
    }

    #[test]
    fn keeps_studies_apart_when_the_id_name_or_birth_date_differs_or_is_missing() {
        let key = |id, name, birth_date, study| patient_key(&file(id, "", name, birth_date, study));
        let first = key("P1", "SENTETIK^HASTA", "19800101", "1.2.1");
        assert!(first != key("P1", "SENTETIK^HASTA", "19800102", "1.2.2"));
        assert!(first != key("P2", "SENTETIK^HASTA", "19800101", "1.2.2"));
        assert!(first != key("P1", "SENTETIK^HASTAM", "19800101", "1.2.2"));
        assert!(first != key("P1", "HASTA^SENTETIK", "19800101", "1.2.2"));
        // With the ID, the name or the birth date missing, the key stays scoped to the study.
        for (id, name, birth_date) in [
            ("", "SENTETIK^HASTA", "19800101"),
            ("P1", "", "19800101"),
            ("P1", "^ ^", "19800101"),
            ("P1", "SENTETIK^HASTA", ""),
        ] {
            let one = patient_keys(&file(id, "", name, birth_date, "1.2.1"));
            assert!(one.study_scoped.is_none());
            assert!(one.patient != key(id, name, birth_date, "1.2.2"));
            assert!(one.patient == key(id, name, birth_date, "1.2.1"));
        }
    }

    #[test]
    fn keeps_ids_with_an_issuer_as_they_were() {
        let key = |issuer, name, study| patient_keys(&file("P1", issuer, name, "19800101", study));
        let first = key("SITE-A", "SENTETIK^HASTA", "1.2.1");
        assert!(first.study_scoped.is_none());
        assert!(first.patient == key("SITE-A", "SENTETIK^HASTA", "1.2.2").patient);
        assert!(first.patient != key("SITE-B", "SENTETIK^HASTA", "1.2.1").patient);
    }

    #[test]
    fn reads_turkish_letters_as_their_latin_base_letters() {
        for (a, b) in [
            ("ŞEKER^AYŞE", "SEKER^AYSE"),
            ("IŞIK^İLKER", "Işık ilker"),
            ("ÇAĞLAR^ÖZGÜR", "caglar ozgur"),
            ("KÂMİL^NÛR", "kamil nur"),
            ("I\u{307}LKER", "İLKER"),
        ] {
            assert_eq!(comparable_name(a), comparable_name(b), "{a} / {b}");
        }
        assert_eq!(comparable_name(" ŞEKER^AYŞE^^^ "), "seker ayse");
        assert_ne!(comparable_name("ŞEKER^AYŞE"), comparable_name("AYSE^SEKER"));
    }

    #[test]
    fn keeps_the_digests_earlier_builds_made() {
        // PET measurements are kept under these digests.
        let issued = patient_key(&file("P1", "SITE-A", "SENTETIK^HASTA", "19800101", "1.2.1"));
        assert_eq!(
            issued.digest(),
            sha(
                r#"{"id":"P1","issuer":"SITE-A","issuer_qualifiers":[],"name":"SENTETIK^HASTA","birth_date":"19800101","study":null}"#
            )
        );
        let joined = patient_keys(&file("P1", "", "SENTETIK^HASTA", "19800101", "1.2.1"));
        assert_eq!(
            joined.study_scoped.map(|key| key.digest()),
            Some(sha(
                r#"{"id":"P1","issuer":"","issuer_qualifiers":[],"name":"SENTETIK^HASTA","birth_date":"19800101","study":"1.2.1"}"#
            ))
        );
        let unnamed = patient_key(&file("P1", "", "", "19800101", "1.2.1"));
        assert_eq!(
            unnamed.digest(),
            sha(
                r#"{"id":"P1","issuer":"","issuer_qualifiers":[],"name":"","birth_date":"19800101","study":"1.2.1"}"#
            )
        );
    }
}
