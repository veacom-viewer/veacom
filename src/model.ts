import type { CoreNote } from './i18n/core';
export type Vec3 = [number, number, number];
export type PixelArray = Float64Array | Float32Array | Int16Array | Uint16Array | Uint8Array;
export type Plane = 'axial' | 'coronal' | 'sagittal';
/** SUV by body weight (SUVbw), lean body mass (SUL) or body surface area (SUVbsa). */
export type SuvNormalization = 'bw' | 'lbm' | 'bsa';
export type ViewMode = 'source' | 'mpr';
export type Tool = 'scroll' | 'window' | 'pan' | 'zoom' | 'rotate' | 'none' | 'length' | 'angle' | 'cobb' | 'rectangle' | 'ellipse' | 'polygon' | 'polyline' | 'probe' | 'arrow' | 'text' | 'crosshair' | 'sphere';
/** What a sphere VOI on a PET stands for besides a lesion: a reference region (src/imaging/deauville.ts). */
export type ReferenceRole = 'liver' | 'bloodPool';
/** A Deauville score the reader confirmed: 1–5, or X (new uptake unlikely to be lymphoma). */
export type DeauvilleScore = 1 | 2 | 3 | 4 | 5 | 'X';
/** What a checklist caliper measures (src/imaging/calipers.ts). CLOSE: olfactory fossa depth, the anterior ethmoidal
 * artery's distance below the skull base, sphenoid pneumatisation against the sella lines, septal deviation. Cochlea
 * (research): the basal turn's diameter A and width B in the cochlear view (src/imaging/cochlea.ts). */
export const CALIPER_KINDS = ['keros', 'aea', 'sella', 'septum', 'cochleaA', 'cochleaB'] as const;
export type CaliperKind = typeof CALIPER_KINDS[number];
/** A measurement drawn for a checklist item and side: its kind, and the plane's up and normal when it was drawn. */
export interface CaliperTag { kind: CaliperKind; item: string; side: 'right' | 'left' | 'both'; up: Vec3; normal: Vec3 }
export interface FrameMetadata {
  origin: Vec3; direction: number[]; spacing: Vec3;
  windowCenter?: number; windowWidth?: number;
  /** Inclusive padding range in the decoded pixel array's modality-value units. */
  paddingRange?: [number, number];
  paddingIsNaN?: boolean;
  orientationKnown?: boolean; positionKnown?: boolean; spacingKnown?: boolean;
  instanceNumber?: number; sopInstanceUid?: string; sourceFrameNumber?: number;
  /** Segmentation frames: the segment they hold and the source image they were drawn on. */
  segmentNumber?: number; referencedSopInstanceUid?: string; referencedFrameNumber?: number;
  /** The VOI LUT this frame is shown with in DICOM window mode, an index into `Series.voiLuts`. Frames with a window have none. */
  voiLut?: number;
  /** The stored window's curve when it is not LINEAR (VOI LUT Function). */
  voiFunction?: VoiFunction;
  /** A gamma camera frame: which detector took it, in which view, energy window and phase. */
  nm?: NmFrame;
  /** A projection radiograph: the spacing measurements use and what it means, its side and orientation. */
  projection?: Projection;
  /** An ultrasound image whose file describes its regions: where on the image its millimetres hold. */
  ultrasound?: UltrasoundRegions;
  /** A ball or ruler calibration the reader set on this film alone (radiograph.ts withFilmCalibrations), and its scale. */
  measurementScale?: number; manualCalibration?: ManualCalibration;
}
/** Where on an ultrasound image its millimetres hold (native/src/model.rs). A box is a region's first and last column
 * and row, both included: [x0, y0, x1, y1]. */
export interface UltrasoundRegions {
  /** The 2D regions, all at one scale. Empty where no part of the image has millimetres. */
  scaled: [number, number, number, number][];
  /** The M-mode, spectral and waveform regions: their axes are time, velocity or a signal, not the patient. */
  traces?: [number, number, number, number][];
}
/** A scale the reader set from a known object on a film (the planning panel's ball or ruler). */
export interface ManualCalibration {
  method: 'ball' | 'ruler';
  /** The object's size in mm: the ball's diameter or the ruler's length between the two marks. */
  knownMm: number;
  /** The film's measurement scale it gave (mm per coordinate unit). */
  scale: number;
  /** The reader confirmed the ball lay at the bones' depth. */
  depthConfirmed?: boolean;
}
/** What the engine read of a projection radiograph's calibration, side and orientation (native/src/projection.rs). */
export interface Projection {
  /** What the spacing measurements use stands for (PS3.3 10.7.1.1): Pixel Spacing that was corrected or calibrated,
   * Imager Pixel Spacing divided by the Estimated Radiographic Magnification Factor, Imager Pixel Spacing at the
   * detector, Pixel Spacing that does not say, or none. */
  basis: 'calibrated' | 'magnification' | 'detector' | 'scanned' | 'unstated' | 'none';
  /** Row then column spacing in mm that measurements use. */
  spacing?: [number, number];
  pixelSpacing?: [number, number]; imagerPixelSpacing?: [number, number]; nominalScannedPixelSpacing?: [number, number];
  magnification?: number; calibrationType?: string; calibrationDescription?: string;
  sourceDetector?: number; sourcePatient?: number;
  /** Patient Orientation (0020,0020): the patient directions of the rows and the columns, such as L and F. */
  patientOrientation?: [string, string];
  /** R, L, B (both) or U (unpaired), from the frame, the image or the series. */
  laterality?: string;
  bodyPart?: string; viewPosition?: string;
}
/** What a gamma camera (NM) frame is, from its file's frame vectors. The view (ANT, POST, RAO, LAO, RPO, LPO, R LAT,
 * L LAT) comes from the detector's View Code Sequence; detector, energy window and phase are given only where the file
 * holds more than one of them. */
export interface NmFrame { view?: string; detector?: number; energyWindow?: string; phase?: number }
/**
 * One gate of a gated SPECT (Image Type RECON GATED TOMO): its time slot of the cardiac cycle and, where the file holds
 * several R-R interval windows, its window with the beat lengths that window accepted, in ms. `slotTime` is the Time
 * Slot Time (0054,0073): the time, in ms, the gate counted over all its beats, not where it lies in the cycle.
 */
export interface Gate { slot: number; slots: number; interval?: number; intervals?: number; beats?: [number, number]; slotTime?: number }
export type VoiFunction = 'SIGMOID' | 'LINEAR_EXACT';
/** A VOI LUT: modality values from `first` map to `data` (0 to 2^bits - 1), clamped at both ends. */
export interface VoiLut { first: number; bits: number; data: number[]; explanation?: string }
export interface Segment { number: number; label: string; color?: [number, number, number] }
/** A DICOM Segmentation: masks drawn over the image series it references, never shown as images. */
export interface Segmentation { kind: string; referencedSeriesUid?: string; referencedSeries?: [studyUid: string, seriesUid: string][]; referencedInstances?: [sopUid: string, frame: number | null][]; segments: Segment[] }
/** A complete DICOM cine instance. The engine maps its source frame numbers to catalog slices. */
export interface CineTiming {
  slices: number[];
  intervalsMs: number[];
  sweeping: boolean;
}

export interface Series {
  engineGeneration?: number;
  patientKey?: string;
  previousPetId?: string;
  legacyGridIds?: string[];
  /** Where `patientKey` joins an ID without an issuer across studies: the key earlier builds made, scoped to the
   * study, and a PET reconstruction's ID made with it. The PET measurements those builds kept are found by them. */
  studyScopedPatientKey?: string;
  studyScopedPetId?: string;
  /** Where earlier builds misread Turkish letters of the patient: the key they made. `id` is still made with it,
   * measurements are kept under it and studies are told apart by it (`studyKey`), so that what those builds kept
   * stays in its place. */
  keptPatientKey?: string;
  catalogRevision?: number;
  sourceRevision?: number;
  id: string; uid: string; studyUid: string; patientId: string; patientName: string;
  studyDate: string; description: string; modality: string; seriesNumber: number;
  dimensions: Vec3; spacing: Vec3; origin: Vec3;
  /** Row-major matrix, columns are the image i, j, k directions in patient LPS. */
  direction: number[];
  windowCenter: number; windowWidth: number; valueUnit: string;
  voiFunction?: VoiFunction;
  /** The file stores no window; the core measured this one from the pixels. */
  windowFromPixels?: boolean;
  segmentation?: Segmentation;
  voiLuts?: VoiLut[];
  /** What stored PET values are multiplied by for SUVbw (1 for values already in SUV); for SUL and SUVbsa, where the
   * patient's height (and, for SUL, sex) are recorded. */
  suvFactor: number | null; sulFactor?: number | null; suvBsaFactor?: number | null;
  /** Set while the series is still being read from a disc: it is shown as far as it is read, and grows. */
  reading?: { read: number; files: number };
  canReconstruct: boolean; warnings: string[];
  /** The same warnings as engine messages, for translation (src/i18n/core.ts). */
  warningNotes?: CoreNote[];
  photometricInterpretation: string;
  frameOfReferenceUid?: string;
  components?: 1 | 3;
  pixelType?: 'float64' | 'float32' | 'int16' | 'uint16' | 'uint8';
  spacingKnown?: boolean;
  orientationKnown?: boolean;
  positionKnown?: boolean;
  frameMetadata?: FrameMetadata[];
  cine?: CineTiming;
  /** Inclusive padding range in decoded modality values, shared by all frames. */
  paddingRange?: [number, number];
  paddingIsNaN?: boolean;
  measurementScale?: number;
  /** The ball or ruler behind measurementScale, on a film calibrated by itself (FrameMetadata, sourceFrameSeries). */
  manualCalibration?: ManualCalibration;
  measurementUnits?: 'auto' | 'px';
  /** The SUV the reader chose for PET values (Units panel); body weight when unset. */
  suvNormalization?: SuvNormalization;
  sourceFramesOnly?: boolean;
  /** From a projection frame (sourceFrameSeries); FrameMetadata carries it per frame. */
  projection?: Projection;
  /** From an ultrasound frame, as `projection` is. */
  ultrasound?: UltrasoundRegions;
  /** A phase of a series the engine parted, in order; one gate of a gated SPECT carries `gate` (kind `timeSlot`). */
  phase?: { kind: string; value: string; label: string; order: number; gate?: Gate };
  patientAge?: number; patientSex?: string;
  echoTime?: number; repetitionTime?: number; inversionTime?: number; diffusionBValue?: number;
  protocolName?: string; sequenceName?: string; scanningSequence?: string; sequenceVariant?: string;
  scanOptions?: string; mrAcquisitionType?: string; manufacturer?: string; imageType?: string;
  acquisitionTime?: string; acquisitionDateTime?: string; acquisitionContrast?: string;
  contrastBolusAgent?: string; contrastBolusRoute?: string; contrastBolusStartTime?: string;
  contrastBolusAdministered?: string; contrastBolusDetected?: string; contrastBolusPhase?: string;
  flipAngle?: number;
  /** For the image corners, as stored: Patient's Birth Date, Patient's Age (045Y), Study Time and so on. */
  patientBirthDate?: string; patientAgeText?: string; studyTime?: string; studyDescription?: string;
  institutionName?: string; accessionNumber?: string; magneticFieldStrength?: number; sliceThickness?: number;
  /** Body Part Examined (0018,0015), as stored; every part the series' files record, separated by backslashes. */
  bodyPartExamined?: string;
  laterality?: string;
  /** A PET's tracer, injection and patient, for its acquisition panel (imaging/petAcquisition.ts). */
  petAcquisition?: PetAcquisition;
  /** Blood glucose in mmol/l the reader typed for this PET's study (imaging/glucose.ts): a display setting, as
   * `suvNormalization` is, never read from the file. */
  typedGlucose?: number;
}
/** What a PET records of its tracer, the injection and the patient, as the engine reads it (native/src/model.rs). */
export interface PetAcquisition {
  /** Radiopharmaceutical (0018,0031), and the value and meaning of its code (0054,0304), e.g. C-B1031. */
  tracer?: string; tracerCode?: string; tracerCodeScheme?: string; tracerCodeMeaning?: string;
  /** The radionuclide's code meaning (0054,0300), e.g. "^18^Fluorine". */
  radionuclide?: string;
  /** Radionuclide Total Dose in Bq, and its half-life in seconds. */
  injectedActivity?: number; halfLife?: number;
  /** Radiopharmaceutical Start DateTime and Start Time, as stored. */
  injectionDateTime?: string; injectionTime?: string; injectionOffset?: string;
  multipleAdministrations?: boolean;
  /** Earliest recorded acquisition (DICOM DT with offset when known), and the seconds from injection to it. */
  scanStart?: string; uptakeSeconds?: number;
  /** Patient's Weight in kg and Size in m, as stored. */
  weight?: number; height?: number;
  /** Blood glucose in mmol/l (Acquisition Context, CP-1229). */
  glucose?: number;
  /** START, ADMIN or NONE. */
  decayCorrection?: string;
  /** Manufacturer's Model Name (0008,1090) and Reconstruction Method (0054,1103), as stored. */
  scannerModel?: string; reconstruction?: string;
}
/** One drawable frame of a DICOM Segmentation: where its plane lies and the outline of its mask. */
export interface MaskFrame {
  segment: number; label: string; color: string;
  /** The centre of the frame's first pixel and one pixel step along its rows (i) and columns (j), in patient mm. */
  origin: Vec3; i: Vec3; j: Vec3; normal: Vec3;
  /** Half the frame's slice thickness: how far from its plane a viewed slice still shows it. */
  reach: number;
  /** SVG paths in pixel-index units: the set pixels as row runs, and the edges between set and unset pixels. */
  fill: string; outline: string;
}
/** A segmentation's masks on one regular grid: 1-based indices into `segments`, 0 where no segment is set. */
export interface LabelVolume {
  dimensions: Vec3; origin: Vec3; i: Vec3; j: Vec3; k: Vec3; normal: Vec3;
  labels: Uint8Array;
  segments: Array<{ segment: number; label: string; color: string; rgb: [number, number, number] }>;
  /** Index bounds of the set voxels, inclusive. */
  min: Vec3; max: Vec3;
}
export interface SegmentationOverlay { id: string; series: Series; frames: MaskFrame[]; labels: LabelVolume | null }
export interface Volume {
  series: Series; data: PixelArray;
  /** When present, data contains only this acquired frame; series metadata remains complete. */
  sourceFrameIndex?: number;
}
export interface Annotation {
  /** Creation time keeps finding numbers in reading order after recovery. */
  createdAt?: number;
  id: string; type: Tool; points: Vec3[]; plane: Plane; slice: number;
  label?: string; color?: string;
  mode?: ViewMode; sourceFrame?: number;
  sourceSopInstanceUid?: string; sourceFrameNumber?: number;
  /** The tilt of the reconstructed plane it was drawn on (pitch, yaw in degrees); absent on a plain plane. `slice`
   * counts slices of that tilted plane. */
  oblique?: [number, number];
  /** Where the label sits once moved by hand: its top left corner from the last point, in patient mm. */
  labelShift?: Vec3;
  /** A sphere VOI (`sphere`: its centre, then a point on its surface) marked as a reference region. */
  role?: ReferenceRole;
  /** A sphere VOI's Deauville score, as the reader confirmed it. */
  fdgLymphoma?: boolean;
  deauville?: DeauvilleScore;
  /** Measurements and reference geometry the reader confirmed. */
  deauvilleBasis?: string;
  /** A sphere VOI's metabolic volume: its voxels at 41% of its SUVmax or above, or at SUVbw 2.5 or above. */
  threshold?: 'max41' | 'suv2.5';
  priorLesionId?: string;
  regionSeeds?: number[];
  /** A length or angle drawn as a CLOSE caliper: what it measures for the pre-operative checklist. */
  caliper?: CaliperTag;
}
export type WheelAction = 'scroll' | 'zoom' | 'rotate' | 'none';
export interface ViewState {
  plane: Plane; slice: number; windowCenter: number; windowWidth: number;
  zoom: number; pan: [number, number]; rotation: number; flipX: boolean; flipY: boolean;
  inverted: boolean; oblique?: [number, number];
  /** Thick slab: each reconstructed slice shown as the MIP, MinIP or mean through this many millimetres. */
  slab?: { mode: 'mip' | 'minip' | 'mean'; thickness: number };
  /** A whole-volume projection (MIP) seen from the front and turned about the patient's long axis: the slice is the
   * turn, in steps of 10° (geometry.PROJECTION_STEPS). */
  projection?: 'mip';
  palette?: 'gray' | 'hot' | 'ge' | 'rainbow';
  mode?: ViewMode;
  windowMode?: 'dicom' | 'manual';
  /** A calibrated range or paired planar view uses a linear window even when a frame specifies another curve. */
  sharedWindow?: boolean;
  /** Set by `resolveView` while a displayed source frame is shown with its VOI LUT: an index into `Series.voiLuts`. */
  voiLut?: number;
  /** Set by `resolveView` from the displayed source frame: the curve its window follows, manual changes included. */
  voiFunction?: VoiFunction;
}
export interface FusionSettings { volume: Volume; opacity: number; upperSuv: number; palette: 'hot' | 'ge' | 'rainbow' | 'hot_metal' | 'red_yellow';
  /** uptake: low uptake fades out (as before); classic: the same share everywhere in the PET, as scanners draw it. */
  blend: 'uptake' | 'classic';
  /** For an overlay in a frame of reference of its own, aligned to the pane's (imaging/registration.ts): the row-major
   * 4 × 4 rigid transform from the pane's patient coordinates to the overlay's. */
  transform?: readonly number[]; }
/** A stack paged together with its reference image as one sequence (ui/referenceImages.ts), as a pane sees it. */
export interface Joined {
  /** How many images the sequence has: the stack's slices and the reference image. */
  total: number;
  /** The reference image's place in the sequence, from 0 in paging order: its start (0) or its end (total - 1). */
  leadAt: number;
  /** The scanner numbered the complete sequence from its last paged image to its first. */
  reverseNumbers?: boolean;
  /** True in the pane that shows the reference image, false in the pane that shows the stack. */
  lead: boolean;
}
export interface LiveViewSource {
  get(slotId: string, fallback: ViewState): ViewState;
  subscribe(slotId: string, listener: () => void): () => void;
  isImmediate?(): boolean;
}
export interface ViewportProps {
  volume: Volume; view: ViewState; tool: Tool; annotations: Annotation[];
  active: boolean; crosshair: Vec3 | null; fusion?: FusionSettings | null;
  /** Set where the pane pages a stack with its reference image: the sequence, and the way to a place of it that the
   * other of the two holds (the pane then takes that series). */
  joined?: Joined | null;
  onCross?: (place: number) => void;
  /** Other panes' planes, drawn where they cut this one; `transform` takes a plane in a frame of reference of its own,
   * aligned to this pane's (imaging/registration.ts), into this pane's patient coordinates. */
  referencePlanes?: Array<{ id: string; series: Series; view: ViewState; color?: string; transform?: readonly number[] }>;
  /** A still left click sets the linked point (while 3D is open beside the panes). */
  clickPicksPoint?: boolean;
  mouseBindings?: Partial<Record<'left' | 'middle' | 'right', Tool>>;
  /** How fast a touchpad's swipe pages slices (src/imaging/interaction.ts); a mouse wheel pages one a notch. */
  touchpadSpeed?: number;
  /** What the wheel does without Ctrl: page slices (the default), zoom, turn the image 5° a notch, or nothing. */
  wheelAction?: WheelAction;
  reverseWheel?: boolean;
  showOverlay?: boolean;
  /** The scale bar at the bottom right (off unless asked for). */
  showScale?: boolean;
  /** The value under the pointer, in the bottom-right corner (off unless asked for). */
  showPointerValue?: boolean;
  hidePatientData?: boolean;
  hideMeasurements?: boolean;
  /** Segmentations to outline wherever their masks lie in the displayed plane. */
  segmentations?: SegmentationOverlay[];
  onActivate: () => void; onViewChange: (patch: Partial<ViewState>) => void;
  onAnnotationsChange: (annotations: Annotation[]) => void;
  onCrosshairChange: (point: Vec3) => void;
  onFrame?: (milliseconds: number) => void;
  /** A click on the plane's name, bottom left: the next plane (axial, coronal, sagittal). */
  onCyclePlane?: () => void;
  /** Ctrl + drag on a fused image sets the PET's scale: the top of it and its opacity. */
  onFusionAdjust?: (next: { upperSuv: number; opacity: number }) => void;
  /** In the three-plane MPR: a handle on another pane's line was dragged; the rotated panes turn together around the crosshair. */
  onRotateReference?: (rotations: ReadonlyArray<{ id: string; oblique: [number, number] }>) => void;
  /** Shown in the accessible name when several panes are open, so they can be told apart. */
  paneNumber?: number;
  /** The pane's series, or its fused overlay, is placed by an alignment (imaging/registration.ts): its corner says so. */
  aligned?: 'automatic' | 'adjusted';
  /** A CLOSE caliper under way in this pane: what to click, point by point (`key` names the caliper), and what setting
   * the pane up for it changed, with its Undo. */
  caliper?: { key: string; prompts: readonly string[]; setUp?: { text: string; onUndo: () => void } };
  /** Optional live view store so remote slice/window updates reach this viewport without full App re-renders. */
  slotId?: string;
  liveViews?: LiveViewSource;
}
export interface VolumeViewProps {
  volume: Volume; crosshair: Vec3 | null;
  annotations?: Annotation[];
  /** The pane beside that `initialView` is of. */
  paneId?: string;
  initialView?: ViewState;
  viewportSize?: [number, number];
  /** Shown segmentations, drawn in their colours inside the volume. */
  segmentations?: SegmentationOverlay[];
  /** The cochlea research feature is on: the view offers the research inner-ear model (docs/cochlear-view.md). */
  research?: boolean;
  /** A point marked in 3D, or, with `carving`, the burr's place. */
  onCrosshairChange: (point: Vec3, carving?: boolean) => void;
  onClose: () => void;
}
/** Where the engine lays a moving series over a fixed one: `matrix` (row-major 4 × 4) takes the moving series' patient
 * coordinates to the fixed series'. `similarity` is normalised mutual information as the entropy correlation
 * coefficient (0 unrelated, 1 identical), at the result and with the two coordinates taken as one; `overlap` the share of
 * the fixed volume's points inside the moving one. */
export interface EngineRegistration {
  matrix: number[]; rotation: Vec3; shift: Vec3; centre: Vec3; angle: number;
  similarity: number; similarityBefore: number; overlap: number; evaluations: number; levels: number;
}
export interface CoreState {
  status: 'starting' | 'ready' | 'restarting' | 'failed' | 'stopping' | 'stopped';
  generation: number; restartCount: number; message?: string;
}
/** A series that a disc's DICOMDIR lists, before it is read (the engine's PlannedSeries). */
export interface PlannedSeries {
  uid: string; studyUid: string; patientId: string; patientName: string; studyDate: string; description: string; modality: string;
  seriesNumber: number | null;
  /** The files the index lists for it, and how many of them the import has finished with. */
  files: number; finished: number;
}
/** A picture for a planned series: the series as made from its middle file alone (the engine's PlannedPreview). */
export interface PlannedPreview { planned: number; series: Series }
/** `source`: where the selection came from (usage timings), never its path. */
export interface ImportResult { series: Series[]; warnings: string[]; warningNotes?: CoreNote[]; source?: 'disk' | 'cd' | 'zip' | 'network'; }
/** Usage timings (electron/usage.cjs): the user's answer, and whether a collector is configured. */
export interface UsageStatus { consent: 'granted' | 'denied' | null; sending: boolean; environment: string; pendingBytes: number; }
export interface ExportResult { directory: string; warnings: string[]; warningNotes?: CoreNote[]; /** One ZIP per patient, when exported as ZIP. */ archives?: string[]; }
/** A ZIP export before it is made: its files, bytes now and after, seconds. */
export interface ExportEstimate { files: number; before: number; after: number; seconds: number; }
export interface IsoExportResult { path: string; warnings: string[]; warningNotes?: CoreNote[]; }
export interface UpdateStatus {
  phase: 'manual' | 'idle' | 'checking' | 'up-to-date' | 'unavailable' | 'available' | 'downloading' | 'ready' | 'installing' | 'error';
  currentVersion: string; message: string; version?: string; releaseNotes?: string; progress?: number;
  canDownload: boolean; canInstall: boolean; sourceBuild: boolean; signature?: string; checkedAt?: string;
}
/** What a bridge may be unable to do; the interface hides it then (see `bridgeCan` in api.ts). */
export type BridgeFeature =
  /** Writing a disc image and opening the burner. */
  | 'discBurning'
  /** Writing an export straight to a USB stick's root. */
  | 'usbExport'
  /** A remembered export folder, choosing it, and showing an export there. */
  | 'exportFolder'
  /** One ZIP per patient with images re-encoded without loss (the engine's export_zip, which needs JPEG-LS). */
  | 'zipExport'
  /** The import window, where a folder, a disc or a USB stick is chosen; without it, opening goes to the pickers. */
  | 'importWindow'
  /** Finding a CD or DVD and opening it. */
  | 'discImport'
  /** Checking for and installing updates. */
  | 'updates'
  /** Sending feedback to the team. */
  | 'feedback'
  /** Opening a RAR archive, which the engine reads through the system's own archive reader. */
  | 'rarImport';
/** A film of a folder being labelled, with the plan file beside it: its text, null when there is none, or `unreadable`. */
export interface LabelFilm { name: string; plan: string | null; unreadable?: true }
/** A folder chosen for labelling: `writes` says where Save and next puts a plan, beside its film or as a download (a
 * browser that cannot write into a folder). */
export interface LabelFolder { token: string; folder: string; films: LabelFilm[]; writes: 'beside' | 'download' }
export interface LabelFolderBridge {
  open(): Promise<LabelFolder | null>;
  /** Import capabilities for one film, for importSelected. */
  film(token: string, index: number): Promise<string[]>;
  /** Writes a film's plan, and gives the file's name. */
  write(token: string, index: number, text: string): Promise<string>;
}

export interface DesktopBridge {
  /** The browser build (viewer.veacom.app, src/web): no desktop window around the page, files chosen in the page. */
  web?: boolean;
  /** Features this bridge lacks are `false`; without the field (the desktop) it has them all. */
  features?: Partial<Record<BridgeFeature, boolean>>;
  /** The browser build's engine runs in a Web Worker and hands pixels over directly, instead of a `veacom://`
   *  capability URL (`getPixels`); the response has the same headers. `signal`: the caller giving up, which drops a
   *  request still waiting, as the desktop's own fetch is cancelled. */
  fetchPixels?(request: { seriesId: string; generation: number; revision?: number; index?: number }, signal?: AbortSignal): Promise<Response>;
  /** The saved interface language, passed by the main process ('tr' or 'en'). */
  locale?: string;
  /** Saves the interface language for the main process's own text and the next start. */
  setLocale?: (locale: 'tr' | 'en') => Promise<void>;
  /** What launches asked to open and the page has not taken yet: this launch's study and those of later launches. */
  takeStartupPaths(): Promise<string[][]>;
  /** Called when a later launch named a study while VEAcom runs (Explorer's "Open with VEAcom"): take it with takeStartupPaths. */
  onOpened?: (listener: () => void) => () => void;
  getCoreState(): Promise<CoreState>;
  /** Chromium's WebGL and compositing feature status, e.g. webgl: 'enabled' or 'unavailable_software'. */
  getGraphicsStatus?(): Promise<{ webgl?: string; gpuCompositing?: string }>;
  /** The page zoom (1 at 100%), which divides a wheel event's legacy notch units. */
  zoomFactor?(): number;
  onCoreState(listener: (state: CoreState) => void): () => void;
  listSeries(): Promise<ImportResult>;
  importSelected(capabilities: string[]): Promise<ImportResult>;
  getProgress(): Promise<{ id?: number; running: boolean; stage: string; completed: number; total: number; cancelled: boolean }>;
  /** Series this selection's import has already published, from the `after`th on; with `planned`, also the series a disc's
   * DICOMDIR lists; with `finished`, how many files of each are read; and the pictures of those series from the
   * `previewsAfter`th on. */
  importEarly(capabilities: string[], after: number, options?: { planned: boolean; finished: boolean; previewsAfter: number }): Promise<{ import: number; series: Series[]; planned?: PlannedSeries[]; finished?: number[]; previews?: PlannedPreview[] }>;
  /** Has this selection's import read the series `planned` of its disc's plan next: the series the reader opened. */
  prioritiseImport?(capabilities: string[], planned: number): Promise<{ wanted: boolean }>;
  cancelOperation(id?: number): Promise<{ requested: boolean }>;
  /** Stops the DICOM, USB or folder export under way. */
  cancelExport?: () => Promise<void>;
  /** The tags of the file holding frame `frame` (the slice shown), or of the series' first frame. */
  measure(id: string, generation: number, revision: number, operation: import('./imaging/nativeMeasurements').SamplingOperation, volume?: Volume): Promise<unknown>;
  /** The rigid transform laying one series over another acquired apart (native/src/registration.rs). */
  register?(request: { fixedId: string; movingId: string; generation: number; fixedRevision: number; movingRevision: number }): Promise<EngineRegistration>;
  /** The research cochlea measurement on an inner-ear outline (native/src/cochlea/request.rs): the frame, the outer wall
   *  and the measures, as the 3D scene takes them (imaging/cochleaScene.ts). */
  cochlea(request: { generation: number; shape: [number, number, number]; affine: number[][]; mask: string; roundWindow: Vec3; apex: Vec3 }): Promise<import('./imaging/cochleaScene').SceneInputs>;
  getTags(seriesId: string, generation: number, frame?: number, revision?: number): Promise<Record<string, unknown>[]>;
  removeSeries(ids: string[], generation: number): Promise<{ removed: number; remaining?: number }>;
  getPixels(request: { seriesId: string; generation: number; index?: number; revision?: number }): Promise<{ url: string; generation: number }>;
  openPaths: (kind: 'files' | 'folder' | 'archive') => Promise<string[]>;
  /** The import window, in a view of its own that this page cannot reach (electron/import-view.cjs): import capabilities
   *  for what the user opened there, none if they closed it. `disc` starts at a disc drive. */
  openImportWindow?: (start?: 'disc') => Promise<string[]>;
  /** The import window's clicks, for usage timings. */
  onImportAction?: (listener: (id: string, input: 'mouse' | 'key' | 'touch') => void) => () => void;
  importFiles: (files: File[]) => Promise<string[]>;
  /** Browser file selections made before the reader mounted, in drop order. Taken once. */
  takePendingFileDrops?: () => Array<() => Promise<string[]>>;
  /** Releases a captured browser drop that the reader rejected (for example while capturing). */
  discardPendingDrop?: () => void;
  openExternal: (url: string) => Promise<void>;
  saveFile: (suggestedName: string, data: ArrayBuffer | string) => Promise<string | null>;
  /** One of the landmark model's graphs for the deformity kit's suggestions (docs/landmark-model.md), fetched the first
   * time and kept: the desktop's main process downloads it from the release, the browser from its own site. */
  landmarkModel?: (part: 'stageA' | 'stageB' | 'poseV3', onProgress?: (received: number) => void) => Promise<ArrayBuffer>;
  /** Stops the model's download under way. */
  cancelLandmarkModel?: () => Promise<void>;
  /** One of the research inner-ear model's graphs (electron/cochlea-model.cjs): f0s0's locator and measurer, or the ear
   *  finder ('head') for a whole head. Downloaded from VEAcom's site the first time, which hands out the Hugging Face files
   *  the manifests pin, checked by size and SHA-256 and kept. */
  cochleaModel: (part: 'loc' | 'fine' | 'head') => Promise<ArrayBuffer>;
  /** Stops those graphs' downloads under way; the next request starts again. */
  cancelCochleaModel: () => Promise<void>;
  /** An example ear for the cochlea screen's surrounding-anatomy preview (electron/example-ears.cjs): read from this
   *  computer only; null when it is not there. */
  exampleEar?: (name: 'GAMMA' | 'ZETA') => Promise<ArrayBuffer | null>;
  /** A folder of films to label one after another (docs/deformity-planning.md, "Labelling a folder"): chosen in the
   * system's or the browser's own dialog; a film is named by the folder's token and its place in the list. */
  labelFolder?: LabelFolderBridge;
  exportDicom: (seriesId: string | string[], options: { anonymize: boolean; full?: boolean; dicomdir: boolean; decompress?: boolean; root?: boolean; here?: boolean; frame?: number; zip?: boolean; smallest?: boolean; engineGeneration?: number }) => Promise<ExportResult | null>;
  /** In-app feedback to the team (veacom.app), sent only once the user confirms it in main's own dialog. `reason` is the service's or main's short error code. */
  sendFeedback?: (payload: { kind: 'problem' | 'suggestion'; message: string; email: string; includeSystem: boolean }) => Promise<{ ok: boolean; cancelled?: boolean; status?: number; reason?: string }>;
  estimateExport?: (seriesId: string | string[], options: { anonymize: boolean; full: boolean; smallest: boolean; frame?: number; engineGeneration?: number }) => Promise<ExportEstimate>;
  /** The remembered export folder (the Desktop at first), choosing another, and showing an export in Explorer. */
  exportFolder?: () => Promise<string>;
  /** Text onto the system clipboard. */
  copyText?: (text: string) => Promise<void>;
  /** The system print dialog for the page; false when the reader cancels it. */
  printPage?: () => Promise<boolean>;
  /** A picture onto the system clipboard: its opaque RGBA pixels, rows from the top. */
  copyImage?: (picture: { width: number; height: number; pixels: ArrayBuffer }) => Promise<void>;
  chooseExportFolder?: () => Promise<string | null>;
  revealExport?: (target: string) => Promise<void>;
  beginVideo: (suggestedName: string, fps: number) => Promise<{ id: string } | null>;
  configureVideo: (id: string, settings: { width: number; height: number; description: ArrayBuffer }) => Promise<void>;
  appendVideo: (id: string, sample: ArrayBuffer, key: boolean) => Promise<void>;
  finishVideo: (id: string) => Promise<string>;
  cancelVideo: (id: string) => Promise<void>;
  /** A series exported as pictures: a folder chosen once, a file per slice (electron/image-export.cjs). */
  beginImages?: (suggestedName: string, here?: boolean) => Promise<{ id: string; directory: string } | null>;
  appendImage?: (id: string, name: string, data: ArrayBuffer) => Promise<void>;
  finishImages?: (id: string) => Promise<string>;
  cancelImages?: (id: string) => Promise<void>;
  /** Stops the disc (ISO) export under way. */
  cancelIso?: () => Promise<void>;
  exportIso?: (seriesId: string | string[], options: { anonymize: boolean; full?: boolean; label?: string; openBurner?: boolean; decompress?: boolean; engineGeneration?: number }) => Promise<IsoExportResult | null>;
  getAiConfig: () => Promise<{ enabled: boolean; configured: boolean; model: string }>;
  configureAi: (settings: { apiKey?: string; model: string; forget?: boolean }) => Promise<void>;
  askSecondOpinion: (request: { summary: string }) => Promise<string>;
  getVersion: () => string;
  getUpdateStatus(): Promise<UpdateStatus>;
  checkForUpdates(): Promise<UpdateStatus>;
  downloadUpdate(): Promise<UpdateStatus>;
  installUpdate(): Promise<UpdateStatus>;
  openUpdateNotes(): Promise<void>;
  onUpdateStatus(listener: (status: UpdateStatus) => void): () => void;
  reportRendererFailure?: (reason: 'render-failed' | 'uncaught-exception' | 'unhandled-rejection', exception: import('../electron/crash-exception.mjs').ExceptionClass) => void;
  localUsageCheck?: boolean;
  usageStatus?(): Promise<UsageStatus>;
  usageConsent?(value: 'granted' | 'denied'): Promise<UsageStatus>;
  usageRecord?(events: unknown[]): Promise<number>;
  /** While the page unloads: hands the last events over without waiting for an answer. */
  usageFinal?(events: unknown[]): void;
  usageMachine?(machine: { renderer: string; software: boolean }): Promise<void>;
}
declare global { interface Window { veacom?: DesktopBridge; } }
