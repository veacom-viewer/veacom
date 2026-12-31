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
    /// An ultrasound image whose file describes its regions: where on the image its millimetres hold.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ultrasound: Option<UltrasoundRegions>,
}

/// Where on an ultrasound image its millimetres hold (US Region Calibration, PS3.3 C.8.5.5). Each region is
/// calibrated for itself: nothing is said of the image between them. A box is a region's first and last column and
/// row, [x0, y0, x1, y1], counted from 0 and both included.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UltrasoundRegions {
    /// Row then column spacing in mm, the same in every box of `scaled`.
    #[serde(skip)]
    pub spacing: Option<[f64; 2]>,
    /// The 2D regions, in cm both ways. Empty where no part of the image has millimetres.
    pub scaled: Vec<[u32; 4]>,
    /// The M-mode, spectral and waveform regions: their axes are time, velocity or a signal, not the patient.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub traces: Vec<[u32; 4]>,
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
    /// Where earlier builds misread Turkish letters of the patient (`crate::patient::PatientKeys`): the key they made.
    /// `id` is still made with it, and measurements are kept under it: what those builds kept stays in its place.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kept_patient_key: Option<String>,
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

const MAX_F64_JSON_LEN: usize = 24;

const fn field_key_bytes(key: &str) -> usize {
    // Leading comma (or opening brace for the first field), quotes, and colon.
    key.len() + 4
}

fn uint_len(value: u64) -> usize {
    value
        .checked_ilog10()
        .map_or(1, |digits| digits as usize + 1)
}

fn int_len(value: i64) -> usize {
    usize::from(value < 0) + uint_len(value.unsigned_abs())
}

const fn bool_len(value: bool) -> usize {
    if value { 4 } else { 5 }
}

fn f64_bound(value: f64) -> usize {
    if !value.is_finite() {
        4 // JSON null
    } else if value == 0.0 {
        3 + usize::from(value.is_sign_negative()) // "0.0" or "-0.0"
    } else if value.fract() == 0.0 && value.abs() < 1e15 {
        // Exact integers below 1e15 format as "[-]<digits>.0" (or shorter scientific notation).
        (usize::from(value.is_sign_negative()) + uint_len(value.abs() as u64) + 2)
            .min(MAX_F64_JSON_LEN)
    } else {
        // zmij formats every finite f64 within its 24-byte buffer.
        MAX_F64_JSON_LEN
    }
}

fn f64_slice_bound(values: &[f64]) -> usize {
    let commas = values.len().saturating_sub(1);
    2 + commas + values.iter().map(|&v| f64_bound(v)).sum::<usize>()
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

fn optional_str_bound(key: &str, text: &str) -> usize {
    if text.is_empty() {
        0
    } else {
        field_key_bytes(key) + json_str_bound(text)
    }
}

fn note_bound(note: &crate::message::Note) -> usize {
    // Always has `"text":...` plus closing `}`.
    let mut total = 1 + field_key_bytes("text") + json_str_bound(&note.text);
    total += optional_str_bound("code", note.code);
    if !note.params.is_empty() {
        total += field_key_bytes("params")
            + 1
            + note
                .params
                .iter()
                .map(|(key, value)| {
                    // Comma/brace + quoted key + colon + value.
                    2 + json_str_bound(key)
                        + match value {
                            crate::message::Param::Text(text) => json_str_bound(text),
                            crate::message::Param::Note(inner) => note_bound(inner),
                            crate::message::Param::Notes(items) => {
                                2 + items.len().saturating_sub(1)
                                    + items.iter().map(note_bound).sum::<usize>()
                            }
                        }
                })
                .sum::<usize>();
    }
    total
}

impl FrameMetadata {
    /// Upper bound on `import_budget::serialized_size(self)` without formatting floating-point fields into JSON.
    pub fn estimated_serialized_bytes(&self) -> usize {
        let mut total = 1usize // closing brace (first field's leading comma covers opening brace)
            + field_key_bytes("origin") + f64_slice_bound(&self.origin)
            + field_key_bytes("direction") + f64_slice_bound(&self.direction)
            + field_key_bytes("spacing") + f64_slice_bound(&self.spacing)
            + field_key_bytes("positionKnown") + bool_len(self.position_known)
            + field_key_bytes("orientationKnown") + bool_len(self.orientation_known)
            + field_key_bytes("spacingKnown") + bool_len(self.spacing_known);
        if let Some(n) = self.instance_number {
            total += field_key_bytes("instanceNumber") + int_len(i64::from(n));
        }
        total += optional_str_bound("sopInstanceUid", &self.sop_instance_uid);
        if let Some(n) = self.source_frame_number {
            total += field_key_bytes("sourceFrameNumber") + uint_len(u64::from(n));
        }
        if let Some(v) = self.window_center {
            total += field_key_bytes("windowCenter") + f64_bound(v);
        }
        if let Some(v) = self.window_width {
            total += field_key_bytes("windowWidth") + f64_bound(v);
        }
        if let Some(range) = self.padding_range {
            total += field_key_bytes("paddingRange") + f64_slice_bound(&range);
        }
        if self.padding_is_nan {
            total += field_key_bytes("paddingIsNan") + 4;
        }
        if let Some(n) = self.segment_number {
            total += field_key_bytes("segmentNumber") + uint_len(u64::from(n));
        }
        total += optional_str_bound(
            "referencedSopInstanceUid",
            &self.referenced_sop_instance_uid,
        );
        if let Some(n) = self.referenced_frame_number {
            total += field_key_bytes("referencedFrameNumber") + uint_len(u64::from(n));
        }
        if let Some(n) = self.voi_lut {
            total += field_key_bytes("voiLut") + uint_len(u64::from(n));
        }
        if let Some(func) = self.voi_function {
            total += field_key_bytes("voiFunction") + json_str_bound(func);
        }
        if let Some(nm) = &self.nm {
            // 2 covers an empty `{}` object when all optional NM fields are omitted.
            total += field_key_bytes("nm") + 2;
            if let Some(view) = nm.view {
                total += field_key_bytes("view") + json_str_bound(view);
            }
            if let Some(detector) = nm.detector {
                total += field_key_bytes("detector") + uint_len(u64::from(detector));
            }
            total += optional_str_bound("energyWindow", &nm.energy_window);
            if let Some(phase) = nm.phase {
                total += field_key_bytes("phase") + uint_len(u64::from(phase));
            }
        }
        if let Some(projection) = &self.projection {
            let basis_len = match projection.basis {
                crate::projection::Basis::Calibrated => "calibrated".len() + 2,
                crate::projection::Basis::Magnification => "magnification".len() + 2,
                crate::projection::Basis::Detector => "detector".len() + 2,
                crate::projection::Basis::Scanned => "scanned".len() + 2,
                crate::projection::Basis::Unstated => "unstated".len() + 2,
                crate::projection::Basis::None => "none".len() + 2,
            };
            total += field_key_bytes("projection") + 1 + field_key_bytes("basis") + basis_len;
            if let Some(v) = projection.spacing {
                total += field_key_bytes("spacing") + f64_slice_bound(&v);
            }
            if let Some(v) = projection.pixel_spacing {
                total += field_key_bytes("pixelSpacing") + f64_slice_bound(&v);
            }
            if let Some(v) = projection.imager_pixel_spacing {
                total += field_key_bytes("imagerPixelSpacing") + f64_slice_bound(&v);
            }
            if let Some(v) = projection.nominal_scanned_pixel_spacing {
                total += field_key_bytes("nominalScannedPixelSpacing") + f64_slice_bound(&v);
            }
            if let Some(v) = projection.magnification {
                total += field_key_bytes("magnification") + f64_bound(v);
            }
            total += optional_str_bound("calibrationType", &projection.calibration_type);
            total += optional_str_bound(
                "calibrationDescription",
                &projection.calibration_description,
            );
            if let Some(v) = projection.source_detector {
                total += field_key_bytes("sourceDetector") + f64_bound(v);
            }
            if let Some(v) = projection.source_patient {
                total += field_key_bytes("sourcePatient") + f64_bound(v);
            }
            if !projection.patient_orientation.is_empty() {
                total += field_key_bytes("patientOrientation")
                    + 2
                    + projection.patient_orientation.len().saturating_sub(1)
                    + projection
                        .patient_orientation
                        .iter()
                        .map(|item| json_str_bound(item))
                        .sum::<usize>();
            }
            total += optional_str_bound("laterality", &projection.laterality);
            total += optional_str_bound("bodyPart", &projection.body_part);
            total += optional_str_bound("viewPosition", &projection.view_position);
        }
        if let Some(regions) = &self.ultrasound {
            let boxes = |boxes: &[[u32; 4]]| {
                2 + boxes
                    .iter()
                    .map(|ends| 6 + ends.iter().map(|n| uint_len(u64::from(*n))).sum::<usize>())
                    .sum::<usize>()
            };
            total += field_key_bytes("ultrasound")
                + 1
                + field_key_bytes("scaled")
                + boxes(&regions.scaled)
                + field_key_bytes("traces")
                + boxes(&regions.traces);
        }
        total
    }
}

impl AcquisitionMetadata {
    fn estimated_serialized_bytes(&self) -> usize {
        let mut total = 0usize;
        for (key, text) in [
            ("protocolName", self.protocol_name.as_str()),
            ("sequenceName", self.sequence_name.as_str()),
            ("scanningSequence", self.scanning_sequence.as_str()),
            ("sequenceVariant", self.sequence_variant.as_str()),
            ("scanOptions", self.scan_options.as_str()),
            ("mrAcquisitionType", self.mr_acquisition_type.as_str()),
            ("manufacturer", self.manufacturer.as_str()),
            ("imageType", self.image_type.as_str()),
            ("acquisitionTime", self.acquisition_time.as_str()),
            ("acquisitionDateTime", self.acquisition_date_time.as_str()),
            ("acquisitionContrast", self.acquisition_contrast.as_str()),
            ("contrastBolusAgent", self.contrast_bolus_agent.as_str()),
            ("contrastBolusRoute", self.contrast_bolus_route.as_str()),
            (
                "contrastBolusStartTime",
                self.contrast_bolus_start_time.as_str(),
            ),
            (
                "contrastBolusAdministered",
                self.contrast_bolus_administered.as_str(),
            ),
            (
                "contrastBolusDetected",
                self.contrast_bolus_detected.as_str(),
            ),
            ("contrastBolusPhase", self.contrast_bolus_phase.as_str()),
            ("patientBirthDate", self.patient_birth_date.as_str()),
            ("patientAgeText", self.patient_age_text.as_str()),
            ("studyTime", self.study_time.as_str()),
            ("studyDescription", self.study_description.as_str()),
            ("bodyPartExamined", self.body_part_examined.as_str()),
            ("laterality", self.laterality.as_str()),
            ("institutionName", self.institution_name.as_str()),
            ("accessionNumber", self.accession_number.as_str()),
        ] {
            total += optional_str_bound(key, text);
        }
        if let Some(v) = self.flip_angle {
            total += field_key_bytes("flipAngle") + f64_bound(v);
        }
        if let Some(v) = self.magnetic_field_strength {
            total += field_key_bytes("magneticFieldStrength") + f64_bound(v);
        }
        if let Some(v) = self.slice_thickness {
            total += field_key_bytes("sliceThickness") + f64_bound(v);
        }
        if let Some(pet) = &self.pet_acquisition {
            total += field_key_bytes("petAcquisition") + 2;
            for (key, text) in [
                ("tracer", pet.tracer.as_str()),
                ("tracerCode", pet.tracer_code.as_str()),
                ("tracerCodeScheme", pet.tracer_code_scheme.as_str()),
                ("tracerCodeMeaning", pet.tracer_code_meaning.as_str()),
                ("radionuclide", pet.radionuclide.as_str()),
                ("injectionDateTime", pet.injection_date_time.as_str()),
                ("injectionTime", pet.injection_time.as_str()),
                ("injectionOffset", pet.injection_offset.as_str()),
                ("scanStart", pet.scan_start.as_str()),
                ("decayCorrection", pet.decay_correction.as_str()),
                ("scannerModel", pet.scanner_model.as_str()),
                ("reconstruction", pet.reconstruction.as_str()),
            ] {
                total += optional_str_bound(key, text);
            }
            for (key, opt) in [
                ("injectedActivity", pet.injected_activity),
                ("halfLife", pet.half_life),
                ("uptakeSeconds", pet.uptake_seconds),
                ("weight", pet.weight),
                ("height", pet.height),
                ("glucose", pet.glucose),
            ] {
                if let Some(v) = opt {
                    total += field_key_bytes(key) + f64_bound(v);
                }
            }
            if pet.multiple_administrations {
                total += field_key_bytes("multipleAdministrations") + 4;
            }
        }
        total
    }
}

impl Series {
    /// Upper bound on `import_budget::serialized_size(self)` without serializing every frame's series metadata to JSON.
    pub fn estimated_serialized_bytes(&self) -> usize {
        let mut total = 1usize // closing brace
            + field_key_bytes("catalogRevision") + uint_len(self.catalog_revision)
            + field_key_bytes("sourceRevision") + uint_len(self.source_revision)
            + field_key_bytes("id") + json_str_bound(&self.id)
            + field_key_bytes("uid") + json_str_bound(&self.uid)
            + field_key_bytes("studyUid") + json_str_bound(&self.study_uid)
            + field_key_bytes("patientKey") + json_str_bound(&self.patient_key)
            + field_key_bytes("patientId") + json_str_bound(&self.patient_id)
            + field_key_bytes("patientName") + json_str_bound(&self.patient_name)
            + field_key_bytes("studyDate") + json_str_bound(&self.study_date)
            + field_key_bytes("description") + json_str_bound(&self.description)
            + field_key_bytes("modality") + json_str_bound(&self.modality)
            + field_key_bytes("seriesNumber") + int_len(i64::from(self.series_number))
            + field_key_bytes("dimensions") + 4
            + self.dimensions.iter().map(|&d| uint_len(d as u64)).sum::<usize>()
            + field_key_bytes("spacing") + f64_slice_bound(&self.spacing)
            + field_key_bytes("origin") + f64_slice_bound(&self.origin)
            + field_key_bytes("direction") + f64_slice_bound(&self.direction)
            + field_key_bytes("windowCenter") + f64_bound(self.window_center)
            + field_key_bytes("windowWidth") + f64_bound(self.window_width)
            + field_key_bytes("valueUnit") + json_str_bound(&self.value_unit)
            + field_key_bytes("suvFactor") + self.suv_factor.map_or(4, f64_bound)
            + field_key_bytes("canReconstruct") + bool_len(self.can_reconstruct)
            + field_key_bytes("warnings") + 2
            + field_key_bytes("warningNotes") + 2
            + field_key_bytes("photometricInterpretation") + json_str_bound(&self.photometric_interpretation)
            + field_key_bytes("frameOfReferenceUid") + json_str_bound(&self.frame_of_reference_uid)
            + field_key_bytes("components") + uint_len(u64::from(self.components))
            + field_key_bytes("pixelType") + json_str_bound(&self.pixel_type)
            + field_key_bytes("spacingKnown") + bool_len(self.spacing_known)
            + field_key_bytes("orientationKnown") + bool_len(self.orientation_known)
            + field_key_bytes("patientSex") + json_str_bound(&self.patient_sex);

        for (key, opt) in [
            ("previousPetId", self.previous_pet_id.as_deref()),
            (
                "studyScopedPatientKey",
                self.study_scoped_patient_key.as_deref(),
            ),
            ("studyScopedPetId", self.study_scoped_pet_id.as_deref()),
            ("keptPatientKey", self.kept_patient_key.as_deref()),
            ("voiFunction", self.voi_function),
        ] {
            if let Some(text) = opt {
                total += field_key_bytes(key) + json_str_bound(text);
            }
        }
        if !self.legacy_grid_ids.is_empty() {
            total += field_key_bytes("legacyGridIds")
                + 2
                + self.legacy_grid_ids.len().saturating_sub(1)
                + self
                    .legacy_grid_ids
                    .iter()
                    .map(|id| json_str_bound(id))
                    .sum::<usize>();
        }
        if self.window_from_pixels {
            total += field_key_bytes("windowFromPixels") + 4;
        }
        for (key, opt) in [
            ("sulFactor", self.sul_factor),
            ("suvBsaFactor", self.suv_bsa_factor),
            ("patientAge", self.patient_age),
            ("echoTime", self.echo_time),
            ("repetitionTime", self.repetition_time),
            ("inversionTime", self.inversion_time),
            ("diffusionBValue", self.diffusion_b_value),
        ] {
            if let Some(v) = opt {
                total += field_key_bytes(key) + f64_bound(v);
            }
        }
        if let Some(reading) = self.reading {
            total += field_key_bytes("reading")
                + 1
                + field_key_bytes("read")
                + uint_len(reading.read as u64)
                + field_key_bytes("files")
                + uint_len(reading.files as u64);
        }
        if let Some(range) = self.padding_range {
            total += field_key_bytes("paddingRange") + f64_slice_bound(&range);
        }
        if !self.warnings.is_empty() {
            total += self.warnings.len().saturating_sub(1) * 2
                + self
                    .warnings
                    .iter()
                    .map(|note| json_str_bound(&note.text) + note_bound(note))
                    .sum::<usize>();
        }
        total += self.acquisition.estimated_serialized_bytes();
        if let Some(phase) = &self.phase {
            total += field_key_bytes("phase")
                + 1
                + field_key_bytes("kind")
                + json_str_bound(&phase.kind)
                + field_key_bytes("value")
                + json_str_bound(&phase.value)
                + field_key_bytes("label")
                + json_str_bound(&phase.label)
                + field_key_bytes("order")
                + f64_bound(phase.order);
            if let Some(gate) = phase.gate {
                total += field_key_bytes("gate")
                    + 1
                    + field_key_bytes("slot")
                    + uint_len(u64::from(gate.slot))
                    + field_key_bytes("slots")
                    + uint_len(u64::from(gate.slots));
                if let Some(n) = gate.interval {
                    total += field_key_bytes("interval") + uint_len(u64::from(n));
                }
                if let Some(n) = gate.intervals {
                    total += field_key_bytes("intervals") + uint_len(u64::from(n));
                }
                if let Some(beats) = gate.beats {
                    total += field_key_bytes("beats") + f64_slice_bound(&beats);
                }
                if let Some(v) = gate.slot_time {
                    total += field_key_bytes("slotTime") + f64_bound(v);
                }
            }
        }
        if !self.frame_metadata.is_empty() {
            total += field_key_bytes("frameMetadata")
                + 2
                + self.frame_metadata.len().saturating_sub(1)
                + self
                    .frame_metadata
                    .iter()
                    .map(FrameMetadata::estimated_serialized_bytes)
                    .sum::<usize>();
        }
        if let Some(cine) = &self.cine {
            total += field_key_bytes("cine")
                + 1
                + field_key_bytes("slices")
                + 2
                + cine.slices.len().saturating_sub(1)
                + cine
                    .slices
                    .iter()
                    .map(|&s| uint_len(s as u64))
                    .sum::<usize>()
                + field_key_bytes("intervalsMs")
                + f64_slice_bound(&cine.intervals_ms)
                + field_key_bytes("sweeping")
                + bool_len(cine.sweeping);
        }
        if let Some(seg) = &self.segmentation {
            total += field_key_bytes("segmentation")
                + 1
                + field_key_bytes("kind")
                + json_str_bound(&seg.kind)
                + optional_str_bound("referencedSeriesUid", &seg.referenced_series_uid)
                + field_key_bytes("segments")
                + 2
                + seg.segments.len().saturating_sub(1)
                + seg
                    .segments
                    .iter()
                    .map(|s| {
                        1 + field_key_bytes("number")
                            + uint_len(u64::from(s.number))
                            + field_key_bytes("label")
                            + json_str_bound(&s.label)
                            + s.color.map_or(0, |rgb| {
                                field_key_bytes("color")
                                    + 4
                                    + rgb.iter().map(|&c| uint_len(u64::from(c))).sum::<usize>()
                            })
                    })
                    .sum::<usize>();
            if let Some(pairs) = &seg.referenced_series {
                total += field_key_bytes("referencedSeries")
                    + 2
                    + pairs.len().saturating_sub(1)
                    + pairs
                        .iter()
                        .map(|(a, b)| 3 + json_str_bound(a) + json_str_bound(b))
                        .sum::<usize>();
            }
            if let Some(items) = &seg.referenced_instances {
                total += field_key_bytes("referencedInstances")
                    + 2
                    + items.len().saturating_sub(1)
                    + items
                        .iter()
                        .map(|(uid, frame)| {
                            3 + json_str_bound(uid) + frame.map_or(4, |n| uint_len(u64::from(n)))
                        })
                        .sum::<usize>();
            }
        }
        if !self.voi_luts.is_empty() {
            total += field_key_bytes("voiLuts")
                + 2
                + self.voi_luts.len().saturating_sub(1)
                + self
                    .voi_luts
                    .iter()
                    .map(|lut| {
                        1 + field_key_bytes("first")
                            + int_len(lut.first)
                            + field_key_bytes("bits")
                            + uint_len(u64::from(lut.bits))
                            + field_key_bytes("data")
                            + 2
                            + lut.data.len().saturating_sub(1)
                            + lut
                                .data
                                .iter()
                                .map(|&v| uint_len(u64::from(v)))
                                .sum::<usize>()
                            + optional_str_bound("explanation", &lut.explanation)
                    })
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
        let default_actual = crate::import_budget::serialized_size(&default_series).unwrap();
        assert_eq!(default_series.estimated_serialized_bytes(), default_actual);

        // Edge-case floats (subnormals, extremes, negative zero, NaN, infinities, large integers).
        for value in [
            0.0,
            -0.0,
            1.0,
            -1.0,
            1e14,
            -999_999_999_999_999.0,
            1e15,
            f64::MIN,
            f64::MAX,
            f64::MIN_POSITIVE,
            -f64::from_bits(1),
            -0.00012345678901234567,
            f64::NAN,
            f64::INFINITY,
            f64::NEG_INFINITY,
        ] {
            let actual = serde_json::to_string(&value).unwrap().len();
            assert!(
                f64_bound(value) >= actual,
                "f64_bound({value:?}) = {} < actual {actual}",
                f64_bound(value)
            );
        }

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
            ultrasound: Some(UltrasoundRegions {
                spacing: Some([0.3, 0.2]),
                scaled: vec![[0, 0, 639, 300], [1000, 1000, 100_000, 100_000]],
                traces: vec![[0, 301, 639, 479]],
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
            kept_patient_key: Some("kept-patient-key".into()),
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

        // A typical CT slice and series must stay close to actual serialized size so large imports
        // do not lose frame capacity to reservation slack.
        let typical_ct_frame = FrameMetadata {
            origin: [-150.25, -150.25, -120.5],
            direction: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0],
            spacing: [0.48828125, 0.48828125, 1.25],
            position_known: true,
            orientation_known: true,
            spacing_known: true,
            instance_number: Some(150),
            sop_instance_uid: "1.2.826.0.1.3680043.8.498.12345678901234567890".into(),
            source_frame_number: None,
            window_center: Some(40.0),
            window_width: Some(400.0),
            padding_range: None,
            padding_is_nan: false,
            segment_number: None,
            referenced_sop_instance_uid: String::new(),
            referenced_frame_number: None,
            voi_lut: None,
            voi_function: None,
            nm: None,
            projection: None,
            ultrasound: None,
        };
        let typical_ct_series = Series {
            id: "1.2.826.0.1.3680043.8.498.100".into(),
            uid: "1.2.826.0.1.3680043.8.498.100".into(),
            study_uid: "1.2.826.0.1.3680043.8.498.1".into(),
            patient_key: "SYNTH-001".into(),
            patient_id: "SYNTH-001".into(),
            patient_name: "DOE^JANE".into(),
            study_date: "20250101".into(),
            description: "CT CHEST".into(),
            modality: "CT".into(),
            series_number: 2,
            dimensions: [512, 512, 1],
            spacing: [0.48828125, 0.48828125, 1.25],
            origin: [-150.25, -150.25, -120.5],
            direction: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0],
            window_center: 40.0,
            window_width: 400.0,
            value_unit: "HU".into(),
            can_reconstruct: true,
            photometric_interpretation: "MONOCHROME2".into(),
            frame_of_reference_uid: "1.2.826.0.1.3680043.8.498.50".into(),
            components: 1,
            pixel_type: "int16".into(),
            spacing_known: true,
            orientation_known: true,
            patient_sex: "F".into(),
            ..Series::default()
        };
        let ct_frame_actual = crate::import_budget::serialized_size(&typical_ct_frame).unwrap();
        let ct_frame_est = typical_ct_frame.estimated_serialized_bytes();
        assert!(
            ct_frame_est >= ct_frame_actual && ct_frame_est <= ct_frame_actual + 128,
            "typical CT frame estimate {ct_frame_est} vs actual {ct_frame_actual}"
        );
        let ct_series_actual = crate::import_budget::serialized_size(&typical_ct_series).unwrap();
        let ct_series_est = typical_ct_series.estimated_serialized_bytes();
        assert!(
            ct_series_est >= ct_series_actual && ct_series_est <= ct_series_actual + 128,
            "typical CT series estimate {ct_series_est} vs actual {ct_series_actual}"
        );
    }
}
