use crate::geometry::{FrameGeometry, Geometry};
use crate::source_file::SourceFile;
use serde::Serialize;
use std::sync::Arc;

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcquisitionMetadata {
    #[serde(skip_serializing_if = "String::is_empty")]
    pub protocol_name: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub sequence_name: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub scanning_sequence: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub sequence_variant: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub scan_options: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub mr_acquisition_type: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub manufacturer: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub image_type: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub acquisition_time: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub acquisition_date_time: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub acquisition_contrast: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub contrast_bolus_agent: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub contrast_bolus_route: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub contrast_bolus_start_time: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub contrast_bolus_administered: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub contrast_bolus_detected: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub contrast_bolus_phase: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub flip_angle: Option<f64>,
    /// Shown in the image corners: who, when and where (as stored), and the scanner's field and slice.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub patient_birth_date: String,
    /// Patient's Age as stored (e.g. 045Y, 006M), so the corner shows its own unit.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub patient_age_text: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub study_time: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub study_description: String,
    /// Body Part Examined (0018,0015), as stored: a series of another part of the body is never put beside this one
    /// as its counterpart in another study. Where the files of a series name several parts, all of them, separated
    /// by backslashes.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub body_part_examined: String,
    /// Distinct DICOM laterality codes recorded across the series, separated by backslashes.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub laterality: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub institution_name: String,
    /// The hospital's number for the study (Accession Number): the protocol number readers look for.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub accession_number: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub magnetic_field_strength: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub slice_thickness: Option<f64>,
    /// A PET's tracer, injection and patient, for its acquisition panel.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pet_acquisition: Option<PetAcquisition>,
}

/// What a PET records of its tracer, the injection and the patient, as stored, with the uptake time worked out from
/// the earliest recorded acquisition. Every field may be missing.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PetAcquisition {
    /// Radiopharmaceutical (0018,0031), e.g. "Fludeoxyglucose F^18^".
    #[serde(skip_serializing_if = "String::is_empty")]
    pub tracer: String,
    /// Radiopharmaceutical Code Sequence (0054,0304): its code value (e.g. C-B1031) and meaning.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub tracer_code: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub tracer_code_scheme: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub tracer_code_meaning: String,
    /// Radionuclide Code Sequence (0054,0300): its meaning, e.g. "^18^Fluorine".
    #[serde(skip_serializing_if = "String::is_empty")]
    pub radionuclide: String,
    /// Radionuclide Total Dose (0018,1074), in Bq.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub injected_activity: Option<f64>,
    /// Radionuclide Half Life (0018,1075), in seconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub half_life: Option<f64>,
    /// Radiopharmaceutical Start DateTime (0018,1078) and Start Time (0018,1072), as stored.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub injection_date_time: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub injection_time: String,
    /// The file timezone of injection times without their own offset.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub injection_offset: String,
    /// More than one administration could apply to this series.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub multiple_administrations: bool,
    /// Earliest recorded acquisition date and time, including its UTC offset when known.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub scan_start: String,
    /// Seconds from the injection to the scan start.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uptake_seconds: Option<f64>,
    /// Patient's Weight (0010,1030) in kg and Patient's Size (0010,1020) in m.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub weight: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<f64>,
    /// Blood glucose in mmol/l, from the Acquisition Context (0040,0555) as CP-1229 records it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub glucose: Option<f64>,
    /// Decay Correction (0054,1102): START, ADMIN or NONE.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub decay_correction: String,
    /// Manufacturer's Model Name (0008,1090) and Reconstruction Method (0054,1103), as stored: a patient's repeat
    /// studies are compared on the same system with the same reconstruction (EANM 2025, Supplemental File 3).
    #[serde(skip_serializing_if = "String::is_empty")]
    pub scanner_model: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub reconstruction: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhaseIdentity {
    pub kind: String,
    pub value: String,
    pub label: String,
    /// Display order within the original series; the source value remains separate.
    pub order: f64,
    #[serde(skip)]
    pub sort_values: Vec<f64>,
    /// For one gate of a gated SPECT, which gate it is.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gate: Option<Gate>,
}

/// One gate of a gated SPECT (Image Type `RECON GATED TOMO`): a time slot of the cardiac cycle within one R-R interval
/// window, the range of beat lengths that window accepted (PS3.3 C.8.4.8.1.6 and C.8.4.8.1.7, C.8.4.13).
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Gate {
    /// The time slot, from 1, of the Number of Time Slots (0054,0071).
    pub slot: u16,
    pub slots: u16,
    /// The R-R interval window, from 1, of the Number of R-R Intervals (0054,0061): given only where the file holds
    /// several, with the beats that window accepted: Low and High R-R Value (0018,1081) and (0018,1082), in ms.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interval: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub intervals: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub beats: Option<[f64; 2]>,
    /// Time Slot Time (0054,0073): the total time, in ms, the acquisition counted into this gate over all the beats it
    /// accepted (C.8.4.13.1.2). Not where the gate lies in the cardiac cycle.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub slot_time: Option<f64>,
}

impl PhaseIdentity {
    pub fn heap_bytes(&self) -> usize {
        self.kind.capacity()
            + self.value.capacity()
            + self.label.capacity()
            + self.sort_values.capacity() * std::mem::size_of::<f64>()
    }
}

/// What can tell one frame's phase from others at the same position, read at
/// import. Text is bounded and the import budget counts it; import clears the
/// hints once the series' phase is decided.
#[derive(Clone, Debug, Default)]
pub struct PhaseHints {
    pub explicit: Option<PhaseIdentity>,
    pub dimensions: Option<PhaseIdentity>,
    pub trigger_time: Option<f64>,
    pub acquisition_number: Option<i64>,
    pub in_stack_position: Option<u32>,
    pub stack_id: String,
    pub acquisition_time: String,
    pub acquisition_date_time: String,
    pub description: Option<String>,
    /// The dimension organization a dimension index belongs to (a hash of its UID), and
    /// the value that index stands for where the frame holds it.
    pub dimension_scope: Option<u64>,
    pub dimension_value: Option<f64>,
    /// The gate of a gated SPECT the frame belongs to: with its explicit temporal position, the gate number.
    pub gate: Option<Gate>,
}

impl PhaseHints {
    pub fn heap_bytes(&self) -> usize {
        self.explicit.as_ref().map_or(0, PhaseIdentity::heap_bytes)
            + self
                .dimensions
                .as_ref()
                .map_or(0, PhaseIdentity::heap_bytes)
            + self.stack_id.capacity()
            + self.acquisition_time.capacity()
            + self.acquisition_date_time.capacity()
            + self.description.as_ref().map_or(0, String::capacity)
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameMetadata {
    pub origin: [f64; 3],
    pub direction: [f64; 9],
    pub spacing: [f64; 3],
    pub position_known: bool,
    pub orientation_known: bool,
    pub spacing_known: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub instance_number: Option<i32>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub sop_instance_uid: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_frame_number: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_center: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_width: Option<f64>,
    /// Inclusive padding range in decoded modality units, never raw stored values.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub padding_range: Option<[f64; 2]>,
    /// Stored padding was masked before a non-injective modality LUT.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub padding_is_nan: bool,
    /// A segmentation frame: the segment it holds and the source image it was drawn on.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub segment_number: Option<u16>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub referenced_sop_instance_uid: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub referenced_frame_number: Option<u32>,
    /// The VOI LUT this frame is displayed with, an index into the series' `voi_luts`; only for
    /// frames that store no window, as a window takes precedence.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub voi_lut: Option<u32>,
    /// How the stored window maps values to grey when it is not LINEAR: SIGMOID or LINEAR_EXACT
    /// (VOI LUT Function, PS3.3 C.11.2.1.3). Only for frames that store a window.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub voi_function: Option<&'static str>,
    /// A gamma camera frame: which detector took it, in which view, energy window and phase.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nm: Option<NmFrame>,
    /// A projection radiograph: the spacing measurements use and what it means, the side and orientation.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub projection: Option<crate::projection::Projection>,
}

/// What a gamma camera (NM) frame is, from the vectors its file's Frame Increment Pointer names (PS3.3 C.8.4.8). The
/// view comes from the detector's View Code Sequence; the detector, energy window and phase are set only where the
/// file holds more than one of them, as only then do they tell frames apart.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NmFrame {
    /// ANT, POST, RAO, LAO, RPO, LPO, R LAT or L LAT.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub view: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detector: Option<u16>,
    /// The energy window's name, or its range in keV when it has none.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub energy_window: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase: Option<u16>,
}

/// A VOI LUT (PS3.3 C.11.2): modality values from `first` map to `data`, clamped at both ends;
/// outputs run from 0 to 2^bits - 1.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiLut {
    pub first: i64,
    pub bits: u16,
    pub data: Vec<u16>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub explanation: String,
}

/// One segment of a DICOM Segmentation (SEG) object.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Segment {
    pub number: u16,
    pub label: String,
    /// sRGB from the segment's recommended CIELab display value, when it has one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<[u8; 3]>,
}

/// What a segmentation series holds and which image series it belongs to. Its frames
/// are masks, not images: the viewer draws them over the referenced series.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Segmentation {
    /// SegmentationType: BINARY, FRACTIONAL or LABELMAP.
    pub kind: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub referenced_series_uid: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub referenced_series: Option<Vec<(String, String)>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub referenced_instances: Option<Vec<(String, Option<u32>)>>,
    pub segments: Vec<Segment>,
}

/// A series that a disc's DICOMDIR lists, known before its images are read: what the index says of it, and how far
/// the import is with its files. It is no image: the series an import gives are made from the files themselves.
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannedSeries {
    /// Series Instance UID: the series the import gives that have it are this one.
    pub uid: String,
    pub study_uid: String,
    pub patient_id: String,
    pub patient_name: String,
    pub study_date: String,
    pub description: String,
    pub modality: String,
    pub series_number: Option<i32>,
    /// The files the index lists for it.
    pub files: usize,
    /// Of them, those the import has finished with: read, or found unreadable.
    pub finished: usize,
}

/// How far a series that is still being read from a disc is read (see ingest::PlanWatch).
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reading {
    /// Its files read so far, and the files its disc's DICOMDIR lists for it.
    pub read: usize,
    pub files: usize,
}

/// A picture for a series of a disc's plan, before the series is read whole: the series as made from its middle file
/// alone (see ingest::HandOver::Preview). It is shown on the series' card and nowhere else.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannedPreview {
    /// The series' place in the plan.
    pub planned: usize,
    pub series: Series,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Series {
    pub catalog_revision: u64,
    pub source_revision: u64,
    pub id: String,
    pub uid: String,
    pub study_uid: String,
    pub patient_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_pet_id: Option<String>,
    /// Other catalog IDs a reconstruction's sources could have had before a phase or run was regrouped.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub legacy_grid_ids: Vec<String>,
    /// Where `patient_key` joins an ID without an issuer across studies (`crate::patient::patient_keys`): the key
    /// earlier builds made, scoped to the study. PET measurements those builds kept are found by it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub study_scoped_patient_key: Option<String>,
    /// A PET reconstruction's ID as those builds made it, with that key.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub study_scoped_pet_id: Option<String>,
    pub patient_id: String,
    pub patient_name: String,
    pub study_date: String,
    pub description: String,
    pub modality: String,
    pub series_number: i32,
    pub dimensions: [usize; 3],
    pub spacing: [f64; 3],
    pub origin: [f64; 3],
    pub direction: [f64; 9],
    pub window_center: f64,
    pub window_width: f64,
    /// VOI LUT Function (PS3.3 C.11.2.1.3) carried by the series default window when it is not LINEAR.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub voi_function: Option<&'static str>,
    /// No frame stores a window, so the core measured one from the pixels.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub window_from_pixels: bool,
    pub value_unit: String,
    /// What the stored PET values are multiplied by for SUV: SUVbw from Bq/ml, 1 for values already in SUV.
    pub suv_factor: Option<f64>,
    /// The same for SUL (lean body mass) and SUVbsa (body surface area), where the patient's height (and, for
    /// SUL, sex) are recorded.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sul_factor: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suv_bsa_factor: Option<f64>,
    pub can_reconstruct: bool,
    /// Set while the series is still being read from a disc and is shown as far as it is read: it grows, and it is not
    /// reconstructed until it is read whole.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reading: Option<Reading>,
    /// Serialized as `warnings` (English texts) and `warningNotes` (the same, for translation).
    #[serde(flatten)]
    pub warnings: crate::message::Notes,
    pub photometric_interpretation: String,
    pub frame_of_reference_uid: String,
    pub components: u8,
    pub pixel_type: String,
    pub spacing_known: bool,
    pub orientation_known: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub patient_age: Option<f64>,
    pub patient_sex: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub echo_time: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repetition_time: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inversion_time: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diffusion_b_value: Option<f64>,
    #[serde(flatten)]
    pub acquisition: AcquisitionMetadata,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase: Option<PhaseIdentity>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub frame_metadata: Vec<FrameMetadata>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cine: Option<crate::cine::CineTiming>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub padding_range: Option<[f64; 2]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub segmentation: Option<Segmentation>,
    /// The distinct VOI LUTs the frames refer to.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub voi_luts: Vec<VoiLut>,
}

pub fn is_suv_unit(unit: &str) -> bool {
    unit.get(..3).is_some_and(|prefix| {
        prefix.eq_ignore_ascii_case("SUV") || prefix.eq_ignore_ascii_case("SUL")
    })
}

impl Series {
    /// GML values retain their physical unit when the engine declines SUV calibration.
    pub fn stored_unit(&self) -> &str {
        if self.modality == "PT"
            && is_suv_unit(&self.value_unit)
            && !self.suv_factor.is_some_and(|v| v.is_finite() && v > 0.)
        {
            "g/ml"
        } else {
            &self.value_unit
        }
    }
}

/// Exact byte location and bit layout of a single uncompressed native scalar frame inside its verified source file.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RawPixelLayout {
    pub offset: u64,
    pub byte_len: usize,
    pub bits_allocated: u8,
    pub bits_stored: u8,
    pub high_bit: u8,
    pub signed: bool,
    pub big_endian: bool,
}

#[derive(Clone, Debug)]
pub struct Frame {
    pub source: Arc<SourceFile>,
    pub index: u32,
    pub cine: Option<Arc<crate::cine::FileCine>>,
    pub sop_uid: String,
    pub instance_number: i32,
    pub geometry: FrameGeometry,
    pub slope: f64,
    pub intercept: f64,
    pub activity: Option<Arc<crate::gamma_camera::ActivityMapping>>,
    pub ordinary_image: bool,
    /// Extra decoder threads for JPEG Baseline or Extended, one per stored component.
    pub jpeg_component_threads: u8,
    /// Pre-validated native uncompressed pixel layout, enabling direct verified reads without re-parsing the DICOM DOM.
    pub raw_pixels: Option<RawPixelLayout>,
    /// The VOI LUT that applies to the frame; `import` moves it into the series.
    pub voi_lut: Option<Arc<VoiLut>>,
    /// Set on every frame of a segmentation; `import` moves it into the series.
    pub segmentation: Option<Arc<Segmentation>>,
    pub metadata: FrameMetadata,
    pub phase_hints: PhaseHints,
}

#[derive(Clone)]
pub struct SourceSeries {
    pub info: Series,
    pub frames: Vec<Frame>,
    pub geometry: Geometry,
    pub documents: Vec<Arc<SourceFile>>,
}

pub enum PixelBuffer {
    I16(Vec<i16>),
    U16(Vec<u16>),
    U8(Vec<u8>),
    F32(Vec<f32>),
    F64(Vec<f64>),
}
impl PixelBuffer {
    /// Bytes retained by the pixel allocation, including spare capacity after removing an alpha channel.
    pub fn allocated_bytes(&self) -> usize {
        match self {
            Self::I16(v) => v.capacity() * size_of::<i16>(),
            Self::U16(v) => v.capacity() * size_of::<u16>(),
            Self::U8(v) => v.capacity(),
            Self::F32(v) => v.capacity() * size_of::<f32>(),
            Self::F64(v) => v.capacity() * size_of::<f64>(),
        }
    }

    pub fn is_padding(&self, source: &SourceSeries, frame: usize, value: f64) -> bool {
        let metadata = source.frames.get(frame).map(|f| &f.metadata);
        if value.is_nan() {
            return metadata.is_some_and(|m| m.padding_is_nan);
        }
        let Some(range) = metadata
            .and_then(|m| m.padding_range)
            .or(source.info.padding_range)
        else {
            return false;
        };
        let [a, b] = if matches!(self, Self::F32(_)) {
            range.map(|n| f64::from(n as f32))
        } else {
            range
        };
        (a.min(b)..=a.max(b)).contains(&value)
    }

    pub fn len(&self) -> usize {
        match self {
            Self::I16(v) => v.len(),
            Self::U16(v) => v.len(),
            Self::U8(v) => v.len(),
            Self::F32(v) => v.len(),
            Self::F64(v) => v.len(),
        }
    }
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
    pub fn value(&self, index: usize) -> f64 {
        match self {
            Self::I16(v) => v[index] as f64,
            Self::U16(v) => v[index] as f64,
            Self::U8(v) => v[index] as f64,
            Self::F32(v) => v[index] as f64,
            Self::F64(v) => v[index],
        }
    }
    pub fn type_name(&self) -> &'static str {
        match self {
            Self::I16(_) => "int16",
            Self::U16(_) => "uint16",
            Self::U8(_) => "uint8",
            Self::F32(_) => "float32",
            Self::F64(_) => "float64",
        }
    }
    /// Allocates a zero-initialized `PixelBuffer` of `samples` elements for a validated pixel type name.
    pub fn zeroed(type_name: &str, samples: usize) -> Option<Self> {
        Some(match type_name {
            "int16" => Self::I16(vec![0; samples]),
            "uint16" => Self::U16(vec![0; samples]),
            "uint8" => Self::U8(vec![0; samples]),
            "float32" => Self::F32(vec![0.0; samples]),
            "float64" => Self::F64(vec![0.0; samples]),
            _ => return None,
        })
    }
    /// The samples' bytes as they lie in memory, without a copy: little-endian, as the pixel routes send them (main.rs
    /// builds for little-endian targets only).
    pub fn bytes(&self) -> &[u8] {
        match self {
            Self::I16(v) => bytes_of(v),
            Self::U16(v) => bytes_of(v),
            Self::U8(v) => v,
            Self::F32(v) => bytes_of(v),
            Self::F64(v) => bytes_of(v),
        }
    }
    /// Mutable byte view of the underlying samples for direct little-endian population without an intermediate copy.
    #[cfg(target_endian = "little")]
    pub fn bytes_mut(&mut self) -> &mut [u8] {
        match self {
            Self::I16(v) => bytes_mut_of(v),
            Self::U16(v) => bytes_mut_of(v),
            Self::U8(v) => v,
            Self::F32(v) => bytes_mut_of(v),
            Self::F64(v) => bytes_mut_of(v),
        }
    }
}

/// Sample types whose every bit pattern is a value and which have no padding: their memory can be read as bytes.
trait Plain: Copy {}
impl Plain for i16 {}
impl Plain for u16 {}
impl Plain for f32 {}
impl Plain for f64 {}

fn bytes_of<T: Plain>(values: &[T]) -> &[u8] {
    // SAFETY: `Plain` types are primitive numbers, without padding or uninitialised bytes, and u8 needs no alignment;
    // the byte slice covers exactly the values' memory and borrows it for as long as they are borrowed.
    unsafe {
        std::slice::from_raw_parts(values.as_ptr().cast::<u8>(), std::mem::size_of_val(values))
    }
}

#[cfg(target_endian = "little")]
fn bytes_mut_of<T: Plain>(values: &mut [T]) -> &mut [u8] {
    // SAFETY: `Plain` types are primitive numbers where every bit pattern is valid, without padding, and u8 needs no
    // alignment; the mutable byte slice covers exactly `values` exclusively for the duration of the mutable borrow.
    unsafe {
        std::slice::from_raw_parts_mut(
            values.as_mut_ptr().cast::<u8>(),
            std::mem::size_of_val(values),
        )
    }
}

#[derive(Clone)]
pub struct Volume(pub Arc<PixelBuffer>);

impl AsRef<[u8]> for Volume {
    fn as_ref(&self) -> &[u8] {
        self.0.bytes()
    }
}

fn json_str_bound(text: &str) -> usize {
    // Plain UTF-8 bytes serialize 1:1 in JSON; quotes and backslashes take 2 bytes, control bytes take \u00XX (6 bytes).
    2 + text.len()
        + text
            .bytes()
            .filter(|&b| b < 0x20 || b == b'"' || b == b'\\')
            .count()
            * 5
}

fn optional_str_bound(key_len: usize, text: &str) -> usize {
    if text.is_empty() {
        0
    } else {
        key_len + 4 + json_str_bound(text)
    }
}

fn note_bound(note: &crate::message::Note) -> usize {
    let params: usize = note
        .params
        .iter()
        .map(|(key, value)| {
            key.len()
                + 4
                + match value {
                    crate::message::Param::Text(text) => json_str_bound(text),
                    crate::message::Param::Note(inner) => note_bound(inner),
                    crate::message::Param::Notes(items) => {
                        2 + items.iter().map(|n| note_bound(n) + 1).sum::<usize>()
                    }
                }
        })
        .sum();
    36 + note.code.len() + json_str_bound(&note.text) + params
}

impl FrameMetadata {
    /// Upper bound on `import_budget::serialized_size(self)` without formatting floating-point fields into JSON.
    pub fn estimated_serialized_bytes(&self) -> usize {
        // Fixed keys plus 15 f64 values (origin[3], direction[9], spacing[3], <= 24 B each) and 3 booleans.
        let mut total = 512usize;
        if self.instance_number.is_some() {
            total += 32;
        }
        total += optional_str_bound("sopInstanceUid".len(), &self.sop_instance_uid);
        if self.source_frame_number.is_some() {
            total += 36;
        }
        if self.window_center.is_some() {
            total += 44;
        }
        if self.window_width.is_some() {
            total += 44;
        }
        if self.padding_range.is_some() {
            total += 72;
        }
        if self.padding_is_nan {
            total += 24;
        }
        if self.segment_number.is_some() {
            total += 28;
        }
        total += optional_str_bound(
            "referencedSopInstanceUid".len(),
            &self.referenced_sop_instance_uid,
        );
        if self.referenced_frame_number.is_some() {
            total += 40;
        }
        if self.voi_lut.is_some() {
            total += 24;
        }
        if let Some(func) = self.voi_function {
            total += "voiFunction".len() + 4 + json_str_bound(func);
        }
        if let Some(nm) = &self.nm {
            total += 96 + optional_str_bound("energyWindow".len(), &nm.energy_window);
        }
        if let Some(projection) = &self.projection {
            total += 512
                + optional_str_bound("calibrationType".len(), &projection.calibration_type)
                + optional_str_bound(
                    "calibrationDescription".len(),
                    &projection.calibration_description,
                )
                + optional_str_bound("laterality".len(), &projection.laterality)
                + optional_str_bound("bodyPart".len(), &projection.body_part)
                + optional_str_bound("viewPosition".len(), &projection.view_position)
                + projection
                    .patient_orientation
                    .iter()
                    .map(|item| json_str_bound(item) + 1)
                    .sum::<usize>();
        }
        total
    }
}

impl AcquisitionMetadata {
    fn estimated_serialized_bytes(&self) -> usize {
        let mut total = 0usize;
        for (key_len, text) in [
            ("protocolName".len(), self.protocol_name.as_str()),
            ("sequenceName".len(), self.sequence_name.as_str()),
            ("scanningSequence".len(), self.scanning_sequence.as_str()),
            ("sequenceVariant".len(), self.sequence_variant.as_str()),
            ("scanOptions".len(), self.scan_options.as_str()),
            ("mrAcquisitionType".len(), self.mr_acquisition_type.as_str()),
            ("manufacturer".len(), self.manufacturer.as_str()),
            ("imageType".len(), self.image_type.as_str()),
            ("acquisitionTime".len(), self.acquisition_time.as_str()),
            (
                "acquisitionDateTime".len(),
                self.acquisition_date_time.as_str(),
            ),
            (
                "acquisitionContrast".len(),
                self.acquisition_contrast.as_str(),
            ),
            (
                "contrastBolusAgent".len(),
                self.contrast_bolus_agent.as_str(),
            ),
            (
                "contrastBolusRoute".len(),
                self.contrast_bolus_route.as_str(),
            ),
            (
                "contrastBolusStartTime".len(),
                self.contrast_bolus_start_time.as_str(),
            ),
            (
                "contrastBolusAdministered".len(),
                self.contrast_bolus_administered.as_str(),
            ),
            (
                "contrastBolusDetected".len(),
                self.contrast_bolus_detected.as_str(),
            ),
            (
                "contrastBolusPhase".len(),
                self.contrast_bolus_phase.as_str(),
            ),
            ("patientBirthDate".len(), self.patient_birth_date.as_str()),
            ("patientAgeText".len(), self.patient_age_text.as_str()),
            ("studyTime".len(), self.study_time.as_str()),
            ("studyDescription".len(), self.study_description.as_str()),
            ("bodyPartExamined".len(), self.body_part_examined.as_str()),
            ("laterality".len(), self.laterality.as_str()),
            ("institutionName".len(), self.institution_name.as_str()),
            ("accessionNumber".len(), self.accession_number.as_str()),
        ] {
            total += optional_str_bound(key_len, text);
        }
        if self.flip_angle.is_some() {
            total += 44;
        }
        if self.magnetic_field_strength.is_some() {
            total += 56;
        }
        if self.slice_thickness.is_some() {
            total += 48;
        }
        if let Some(pet) = &self.pet_acquisition {
            total += 512;
            for text in [
                pet.tracer.as_str(),
                pet.tracer_code.as_str(),
                pet.tracer_code_scheme.as_str(),
                pet.tracer_code_meaning.as_str(),
                pet.radionuclide.as_str(),
                pet.injection_date_time.as_str(),
                pet.injection_time.as_str(),
                pet.injection_offset.as_str(),
                pet.scan_start.as_str(),
                pet.decay_correction.as_str(),
                pet.scanner_model.as_str(),
                pet.reconstruction.as_str(),
            ] {
                total += optional_str_bound(24, text);
            }
        }
        total
    }
}

impl Series {
    /// Upper bound on `import_budget::serialized_size(self)` without serializing every frame's series metadata to JSON.
    pub fn estimated_serialized_bytes(&self) -> usize {
        // Fixed keys, numeric arrays/scalars (dimensions[3], spacing[3], origin[3], direction[9], windows, revisions),
        // booleans, and always-serialized string keys.
        let mut total = 1536usize;
        for text in [
            self.id.as_str(),
            self.uid.as_str(),
            self.study_uid.as_str(),
            self.patient_key.as_str(),
            self.patient_id.as_str(),
            self.patient_name.as_str(),
            self.study_date.as_str(),
            self.description.as_str(),
            self.modality.as_str(),
            self.value_unit.as_str(),
            self.photometric_interpretation.as_str(),
            self.frame_of_reference_uid.as_str(),
            self.pixel_type.as_str(),
            self.patient_sex.as_str(),
        ] {
            total += json_str_bound(text);
        }
        for (key_len, opt) in [
            ("previousPetId".len(), self.previous_pet_id.as_deref()),
            (
                "studyScopedPatientKey".len(),
                self.study_scoped_patient_key.as_deref(),
            ),
            (
                "studyScopedPetId".len(),
                self.study_scoped_pet_id.as_deref(),
            ),
            ("voiFunction".len(), self.voi_function),
        ] {
            if let Some(text) = opt {
                total += key_len + 4 + json_str_bound(text);
            }
        }
        if !self.legacy_grid_ids.is_empty() {
            total += 24
                + self
                    .legacy_grid_ids
                    .iter()
                    .map(|id| json_str_bound(id) + 1)
                    .sum::<usize>();
        }
        for flag in [
            self.window_from_pixels,
            self.sul_factor.is_some(),
            self.suv_bsa_factor.is_some(),
            self.reading.is_some(),
            self.patient_age.is_some(),
            self.echo_time.is_some(),
            self.repetition_time.is_some(),
            self.inversion_time.is_some(),
            self.diffusion_b_value.is_some(),
            self.padding_range.is_some(),
        ] {
            if flag {
                total += 80;
            }
        }
        if !self.warnings.is_empty() {
            // `Notes` flattens into both `warnings` (English strings) and `warningNotes` (full `Note` objects).
            total += 40
                + self
                    .warnings
                    .iter()
                    .map(|note| json_str_bound(&note.text) + note_bound(note) + 4)
                    .sum::<usize>();
        }
        total += self.acquisition.estimated_serialized_bytes();
        if let Some(phase) = &self.phase {
            total += 256
                + json_str_bound(&phase.kind)
                + json_str_bound(&phase.value)
                + json_str_bound(&phase.label);
        }
        if !self.frame_metadata.is_empty() {
            total += 24
                + self
                    .frame_metadata
                    .iter()
                    .map(|frame| frame.estimated_serialized_bytes() + 1)
                    .sum::<usize>();
        }
        if let Some(cine) = &self.cine {
            total += 64 + cine.slices.len() * 22 + cine.intervals_ms.len() * 26;
        }
        if let Some(seg) = &self.segmentation {
            total += 96
                + json_str_bound(&seg.kind)
                + json_str_bound(&seg.referenced_series_uid)
                + seg.referenced_series.as_ref().map_or(0, |pairs| {
                    24 + pairs
                        .iter()
                        .map(|(a, b)| json_str_bound(a) + json_str_bound(b) + 6)
                        .sum::<usize>()
                })
                + seg.referenced_instances.as_ref().map_or(0, |items| {
                    28 + items
                        .iter()
                        .map(|(uid, _)| json_str_bound(uid) + 18)
                        .sum::<usize>()
                })
                + seg
                    .segments
                    .iter()
                    .map(|s| 48 + json_str_bound(&s.label))
                    .sum::<usize>();
        }
        if !self.voi_luts.is_empty() {
            total += 24
                + self
                    .voi_luts
                    .iter()
                    .map(|lut| 64 + json_str_bound(&lut.explanation) + lut.data.len() * 6)
                    .sum::<usize>();
        }
        total
    }
}

#[derive(Serialize)]
pub struct ImportResult {
    pub series: Vec<Series>,
    #[serde(flatten)]
    pub warnings: crate::message::Notes,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pixel_bytes_are_the_samples_little_endian() {
        assert_eq!(
            PixelBuffer::I16(vec![-2, 0x0102]).bytes(),
            [0xfe, 0xff, 0x02, 0x01]
        );
        assert_eq!(PixelBuffer::U16(vec![0xabcd]).bytes(), [0xcd, 0xab]);
        assert_eq!(PixelBuffer::U8(vec![7, 8]).bytes(), [7, 8]);
        assert_eq!(PixelBuffer::F32(vec![1.0]).bytes(), 1.0f32.to_le_bytes());
        assert_eq!(
            PixelBuffer::F64(vec![-0.5, f64::NAN]).bytes(),
            [(-0.5f64).to_le_bytes(), f64::NAN.to_le_bytes()].concat()
        );
        assert!(PixelBuffer::F64(Vec::new()).bytes().is_empty());

        let mut i16_buf = PixelBuffer::zeroed("int16", 2).expect("int16");
        i16_buf
            .bytes_mut()
            .copy_from_slice(&[0xfe, 0xff, 0x02, 0x01]);
        assert_eq!(i16_buf.value(0), -2.0);
        assert_eq!(i16_buf.value(1), 0x0102 as f64);
        assert!(PixelBuffer::zeroed("unknown", 1).is_none());
    }

    #[test]
    fn estimated_serialized_bytes_upper_bounds_actual_json_size() {
        let default_series = Series::default();
        assert!(
            default_series.estimated_serialized_bytes()
                >= crate::import_budget::serialized_size(&default_series).unwrap()
        );

        let populated_frame = FrameMetadata {
            origin: [-123.4567890123456, 987.6543210987654, -0.000123456789],
            direction: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0],
            spacing: [0.48828125, 0.48828125, 1.25],
            position_known: true,
            orientation_known: true,
            spacing_known: true,
            instance_number: Some(300),
            sop_instance_uid: "1.2.840.10008.5.1.4.1.1.2.99999999999".into(),
            source_frame_number: Some(12),
            window_center: Some(40.123456789),
            window_width: Some(400.987654321),
            padding_range: Some([-32768.0, -32767.0]),
            padding_is_nan: true,
            segment_number: Some(3),
            referenced_sop_instance_uid: "1.2.840.10008.5.1.4.1.1.2.1".into(),
            referenced_frame_number: Some(4),
            voi_lut: Some(1),
            voi_function: Some("LINEAR_EXACT"),
            nm: Some(NmFrame {
                view: Some("RAO"),
                detector: Some(2),
                energy_window: "Tc-99m \"peak\"\n140keV".into(),
                phase: Some(1),
            }),
            projection: Some(crate::projection::Projection {
                basis: crate::projection::Basis::Calibrated,
                spacing: Some([0.143, 0.143]),
                pixel_spacing: Some([0.143, 0.143]),
                imager_pixel_spacing: Some([0.15, 0.15]),
                nominal_scanned_pixel_spacing: Some([0.16, 0.16]),
                magnification: Some(1.15),
                calibration_type: "GEOMETRY".into(),
                calibration_description: "Calibrated \"table\"\x00height".into(),
                source_detector: Some(1800.0),
                source_patient: Some(1500.0),
                patient_orientation: vec!["L".into(), "F".into()],
                laterality: "L".into(),
                body_part: "CHEST".into(),
                view_position: "PA".into(),
                ignored_magnification: None,
            }),
        };
        assert!(
            populated_frame.estimated_serialized_bytes()
                >= crate::import_budget::serialized_size(&populated_frame).unwrap()
        );

        let mut warnings = crate::message::Notes::default();
        warnings.push(crate::message::Note::new(
            "series.noPixelSpacing",
            "Sample warning with \"quotes\" and {detail}",
            std::collections::BTreeMap::from([(
                "detail",
                crate::message::Param::Text("line1\nline2".into()),
            )]),
        ));
        let populated_series = Series {
            catalog_revision: 42,
            source_revision: 7,
            id: "series-id-1234567890".into(),
            uid: "1.2.826.0.1.3680043.8.498.1234567890".into(),
            study_uid: "1.2.826.0.1.3680043.8.498.9876543210".into(),
            patient_key: "synthetic-patient-1".into(),
            previous_pet_id: Some("old-pet-id".into()),
            legacy_grid_ids: vec!["legacy-1".into(), "legacy-2".into()],
            study_scoped_patient_key: Some("scoped-patient-key".into()),
            study_scoped_pet_id: Some("scoped-pet-id".into()),
            patient_id: "SYNTH-001".into(),
            patient_name: "DOE^JANE \"QUOTE\"\\ESCAPE".into(),
            study_date: "20250101".into(),
            description: "CT CHEST WITH CONTRAST\x01".into(),
            modality: "PT".into(),
            series_number: 5,
            dimensions: [512, 512, 300],
            spacing: [0.48828125, 0.48828125, 1.25],
            origin: [-150.1234567, -150.1234567, -300.5],
            direction: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0],
            window_center: 40.0,
            window_width: 400.0,
            voi_function: Some("SIGMOID"),
            window_from_pixels: true,
            value_unit: "SUV".into(),
            suv_factor: Some(0.000123456789),
            sul_factor: Some(0.0000987654321),
            suv_bsa_factor: Some(0.0000456789),
            can_reconstruct: true,
            reading: Some(Reading {
                read: 150,
                files: 300,
            }),
            warnings,
            photometric_interpretation: "MONOCHROME2".into(),
            frame_of_reference_uid: "1.2.826.0.1.3680043.8.498.1".into(),
            components: 1,
            pixel_type: "float32".into(),
            spacing_known: true,
            orientation_known: true,
            patient_age: Some(54.0),
            patient_sex: "F".into(),
            echo_time: Some(12.5),
            repetition_time: Some(500.0),
            inversion_time: Some(1800.0),
            diffusion_b_value: Some(1000.0),
            acquisition: AcquisitionMetadata {
                protocol_name: "WB FDG PET/CT".into(),
                manufacturer: "SYNTHETIC".into(),
                pet_acquisition: Some(PetAcquisition {
                    tracer: "Fludeoxyglucose F^18^".into(),
                    injected_activity: Some(3.7e8),
                    half_life: Some(6586.2),
                    weight: Some(72.5),
                    height: Some(1.74),
                    glucose: Some(5.4),
                    multiple_administrations: true,
                    decay_correction: "START".into(),
                    ..PetAcquisition::default()
                }),
                ..AcquisitionMetadata::default()
            },
            phase: Some(PhaseIdentity {
                kind: "gate".into(),
                value: "1".into(),
                label: "Gate 1/8".into(),
                order: 1.0,
                sort_values: vec![1.0],
                gate: Some(Gate {
                    slot: 1,
                    slots: 8,
                    interval: Some(1),
                    intervals: Some(2),
                    beats: Some([600.0, 900.0]),
                    slot_time: Some(125.0),
                }),
            }),
            frame_metadata: vec![populated_frame],
            cine: Some(crate::cine::CineTiming {
                slices: vec![0, 1, 2],
                intervals_ms: vec![33.3333333],
                sweeping: true,
            }),
            padding_range: Some([-32768.0, -32768.0]),
            segmentation: Some(Segmentation {
                kind: "BINARY".into(),
                referenced_series_uid: "1.2.3.4".into(),
                referenced_series: Some(vec![("1.2.3.4".into(), "1.2.3.4.5".into())]),
                referenced_instances: Some(vec![("1.2.3.4.5.6".into(), Some(1))]),
                segments: vec![Segment {
                    number: 1,
                    label: "Liver".into(),
                    color: Some([255, 0, 128]),
                }],
            }),
            voi_luts: vec![VoiLut {
                first: -1024,
                bits: 12,
                data: vec![0, 2048, 4095],
                explanation: "Custom LUT".into(),
            }],
        };
        let actual = crate::import_budget::serialized_size(&populated_series).unwrap();
        let estimated = populated_series.estimated_serialized_bytes();
        assert!(
            estimated >= actual,
            "estimated {estimated} must upper-bound actual {actual}"
        );
    }
}
