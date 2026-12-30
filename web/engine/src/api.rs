//! What the Worker calls. In the desktop app these are requests over the engine's pipes; here they are function calls
//! on the Worker's thread, one at a time. Errors carry the same JSON body (`{error, note}`), which the interface
//! translates the same way.
//!
//! Every call runs on the Worker's own thread (`parallel::on_this_thread`), the only one that can read the page's
//! files; in the threads build a series held in memory is decoded on the lent threads as well (`decode_volume_of`).

use crate::session::Session;
use std::{
    cell::{Cell, RefCell},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicI32, AtomicU32, Ordering},
    },
};
use veacom_core::{decode, message, model::PixelBuffer, parallel, progress, sampling, window};
use wasm_bindgen::prelude::*;

/// The cancel flag and progress record in the module's own memory. In the threads build that memory is shared with
/// the page, which writes the flag and reads the record directly: while a decode runs on the pool, the Worker's own
/// thread waits for it and can pass on nothing. Cancellation and progress use the same request id as the browser queue.
static REQUEST_ID: AtomicU32 = AtomicU32::new(0);
static SHARED_CANCEL: AtomicI32 = AtomicI32::new(0);
static SHARED_PROGRESS: [AtomicU32; 4] = [const { AtomicU32::new(0) }; 4];

thread_local! {
    static SESSION: RefCell<Session> = RefCell::new(Session::default());
    static MESHES: RefCell<veacom_core::mesh::SurgicalMeshStore> =
        RefCell::new(veacom_core::mesh::SurgicalMeshStore::default());
    /// The page's progress listener and its cancel flag (a request id or zero).
    static WATCH: RefCell<Option<(js_sys::Function, js_sys::Int32Array)>> = const { RefCell::new(None) };
    static LAST_REPORT: Cell<f64> = const { Cell::new(0.) };
    static READ_HOOK_TICK: Cell<u32> = const { Cell::new(0) };
    /// Reused input buffer for batched raw volume chunks; cleared when the volume decode ends.
    static RAW_CHUNK_IN: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    /// The running export's own stop flag, which the engine checks between files.
    static EXPORT_CANCEL: RefCell<Arc<AtomicBool>> = RefCell::new(Arc::new(AtomicBool::new(false)));
}

fn error(error: anyhow::Error) -> JsError {
    let note = message::coded(&error)
        .cloned()
        .unwrap_or_else(|| format!("{error:#}").into());
    let body = if note.code.is_empty() {
        serde_json::json!({ "error": note.text })
    } else {
        serde_json::json!({ "error": note.text, "note": note })
    };
    JsError::new(&body.to_string())
}

fn session<T>(run: impl FnOnce(&mut Session) -> anyhow::Result<T>) -> Result<T, JsError> {
    SESSION
        .with_borrow_mut(|session| parallel::on_this_thread(|| run(session)))
        .map_err(error)
}

fn json(value: impl serde::Serialize) -> Result<String, JsError> {
    serde_json::to_string(&value).map_err(|e| error(e.into()))
}

#[wasm_bindgen(js_name = beginRequest)]
pub fn begin_request(id: u32) {
    REQUEST_ID.store(id, Ordering::Release);
    READ_HOOK_TICK.set(0);
}

pub(super) fn request_cancelled() -> bool {
    let cancelled = SHARED_CANCEL.load(Ordering::Acquire) as u32;
    cancelled != 0 && cancelled == REQUEST_ID.load(Ordering::Acquire)
}

fn cancel(id: i32) {
    if id != 0 && id as u32 == REQUEST_ID.load(Ordering::Acquire) {
        progress::cancel();
        EXPORT_CANCEL.with_borrow(|flag| flag.store(true, Ordering::Release));
    }
}

fn publish_progress() {
    let now = crate::blob::now();
    if now - LAST_REPORT.get() < 100. {
        return;
    }
    LAST_REPORT.set(now);
    let mut record = progress::snapshot();
    record["id"] = REQUEST_ID.load(Ordering::Acquire).into();
    let number = |key: &str| record[key].as_u64().unwrap_or(0) as u32;
    SHARED_PROGRESS[0].store(
        record["running"].as_bool().unwrap_or(false) as u32,
        Ordering::Release,
    );
    SHARED_PROGRESS[1].store(number("completed"), Ordering::Release);
    SHARED_PROGRESS[2].store(number("total"), Ordering::Release);
    SHARED_PROGRESS[3].store(number("id"), Ordering::Release);
    WATCH.with_borrow(|watch| {
        if let Some((listener, _)) = watch {
            let _ = listener.call1(&JsValue::NULL, &JsValue::from_str(&record.to_string()));
        }
    });
}

/// Called before every file read during imports and decodes (`memory_fs::on_read`), on whichever thread reads:
/// cancels the job the page asked to cancel, and passes on the progress record at most ten times a second (on the
/// Worker's own thread to the page's listener; on any thread into the shared record).
fn read_hook() {
    cancel(SHARED_CANCEL.load(Ordering::Acquire));
    WATCH.with_borrow(|watch| {
        if let Some((_, flag)) = watch {
            cancel(js_sys::Atomics::load(flag, 0).unwrap_or(0));
        }
    });
    let tick = READ_HOOK_TICK.get();
    READ_HOOK_TICK.set(tick.wrapping_add(1));
    if tick & 15 != 0 {
        return;
    }
    publish_progress();
}

/// Where the shared cancel flag and progress record are in the module's memory: `[flag, record]` byte addresses.
#[wasm_bindgen(js_name = sharedState)]
pub fn shared_state() -> Vec<u32> {
    vec![
        &SHARED_CANCEL as *const AtomicI32 as u32,
        SHARED_PROGRESS.as_ptr() as u32,
    ]
}

/// The most a series' files may take when they are held whole for the threads (`decode_volume_of`), so the memory
/// this costs stays bounded. Most CT and MR series are well under it.
#[cfg(feature = "threads")]
static HOLD_LIMIT: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(256 * 1024 * 1024);

/// For the measurement page (`?hold=` bytes): a lower limit, to time the decoding of a series too large to hold.
#[cfg(feature = "threads")]
#[doc(hidden)]
#[wasm_bindgen(js_name = setHoldLimit)]
pub fn set_hold_limit(bytes: f64) {
    HOLD_LIMIT.store(bytes as u64, Ordering::Relaxed);
}

/// The files a series' frames are read from, each once.
#[cfg(feature = "threads")]
fn frame_files(source: &veacom_core::model::SourceSeries) -> Vec<&std::path::Path> {
    let mut paths: Vec<&std::path::Path> = source
        .frames
        .iter()
        .map(|frame| frame.source.path.as_path())
        .collect();
    paths.sort();
    paths.dedup();
    paths
}

/// Files to preload for a volume. None means there is no helper transfer to wait for (cached, unknown, or already
/// available to every helper). An empty list still allows pending transfers to finish: a volume above the preload
/// limit can decode on the helpers once they have its files.
#[cfg(feature = "threads")]
#[wasm_bindgen(js_name = volumeFiles)]
pub fn volume_files(id: &str) -> Option<Vec<u32>> {
    if SESSION.with_borrow(|session| session.has_volume(id)) {
        return None;
    }
    let source = SESSION.with_borrow(|session| session.source(id)).ok()?;
    let paths = frame_files(&source);
    if crate::blob::on_helpers(&paths) {
        return None;
    }
    Some(crate::blob::unheld(
        &paths,
        HOLD_LIMIT.load(Ordering::Relaxed),
    ))
}

/// On a helper: takes the page files the engine Worker listed, by their numbers (`addFile`), so that parallel runs
/// read them on this thread too.
#[cfg(feature = "threads")]
#[wasm_bindgen(js_name = helperTakeFiles)]
pub fn helper_take_files(ids: Vec<u32>, files: Vec<web_sys::Blob>) {
    for (id, file) in ids.into_iter().zip(files) {
        crate::blob::add_here(id, file);
    }
}

/// On a helper: lets go of files the engine Worker no longer lists.
#[cfg(feature = "threads")]
#[wasm_bindgen(js_name = helperForgetFiles)]
pub fn helper_forget_files(ids: Vec<u32>) {
    crate::blob::forget_here(&ids);
}

/// Every helper has taken these files: parallel runs may read them on any thread from now on.
#[cfg(feature = "threads")]
#[wasm_bindgen(js_name = filesOnHelpers)]
pub fn files_on_helpers(ids: Vec<u32>) {
    crate::blob::mark_on_helpers(&ids);
}

/// Sends the helpers back to their Workers' events, to take the files just sent to them.
#[cfg(feature = "threads")]
#[wasm_bindgen(js_name = wakeHelpers)]
pub fn wake_helpers() {
    crate::helpers::wake();
}

/// File `id`, read whole by the Worker. False when it is not a listed file of that length: then it is read here.
#[cfg(feature = "threads")]
#[wasm_bindgen(js_name = holdFile)]
pub fn hold_file(id: u32, bytes: Vec<u8>) -> bool {
    crate::blob::hold_read(id, bytes)
}

/// Drops files held before a volume request stopped in the Worker.
#[cfg(feature = "threads")]
#[wasm_bindgen(js_name = releaseHeldFiles)]
pub fn release_held_files() {
    crate::blob::release();
}

/// Decodes a whole series, from the cache when it is there. In the threads build, when every helper has the series'
/// files, each thread reads the files of the frames it decodes, and nothing is held. Otherwise the files are first held
/// whole in shared memory, and given back after: the Worker reads most of them beforehand (`volumeFiles`), and `hold`
/// reads the rest here.
fn decode_volume_of(id: &str, revision: Option<u64>) -> anyhow::Result<Arc<PixelBuffer>> {
    #[cfg(feature = "threads")]
    if !SESSION.with_borrow(|session| session.has_volume(id)) {
        let source = SESSION.with_borrow(|session| session.source(id))?;
        let paths = frame_files(&source);
        if crate::blob::on_helpers(&paths) {
            return SESSION.with_borrow_mut(|session| session.volume(id, revision));
        }
        // Above HOLD_LIMIT, or when memory runs short, the series is decoded on this thread alone, reading as it goes.
        let volume = match crate::blob::hold(&paths, HOLD_LIMIT.load(Ordering::Relaxed)) {
            Ok(true) => SESSION.with_borrow_mut(|session| session.volume(id, revision)),
            Ok(false) => SESSION.with_borrow_mut(|session| {
                parallel::on_this_thread(|| session.volume(id, revision))
            }),
            Err(error) => Err(error),
        };
        crate::blob::release();
        return volume;
    }
    SESSION.with_borrow_mut(|session| parallel::on_this_thread(|| session.volume(id, revision)))
}

#[wasm_bindgen(start)]
fn start() {
    console_error_panic_hook::set_once();
    veacom_core::clock::set_source(crate::blob::now);
    veacom_core::memory_fs::on_read(read_hook);
    #[cfg(feature = "threads")]
    crate::helpers::lend();
}

/// Where progress goes (a function taking the progress record as JSON) and the shared cancel flag.
#[wasm_bindgen]
pub fn watch(listener: js_sys::Function, cancel: js_sys::Int32Array) {
    WATCH.with_borrow_mut(|watch| *watch = Some((listener, cancel)));
}

/// The progress record as JSON (`{id, running, stage, completed, total, cancelled}`).
#[wasm_bindgen]
pub fn progress() -> String {
    progress::snapshot().to_string()
}

/// Lists a user's file (from a drop or a file chooser) at a path such as `/in/1/Study/1.dcm`. `head` may hold an
/// initial byte prefix read by the page beforehand. Returns the number the file is known by (`volumeFiles`).
#[wasm_bindgen(js_name = addFile)]
pub fn add_file(path: &str, file: web_sys::Blob, head: Option<Vec<u8>>) -> u32 {
    crate::blob::add(path, file, head)
}

/// The numbers of the files listed now: an import and a removal forget the files no series reads from.
#[wasm_bindgen(js_name = listedFiles)]
pub fn listed_files() -> Vec<u32> {
    crate::blob::listed()
}

/// Closes everything and forgets every listed file.
#[wasm_bindgen]
pub fn reset() {
    SESSION.with_borrow_mut(|session| *session = Session::default());
    MESHES.with_borrow_mut(|meshes| {
        meshes.clear();
    });
    crate::blob::clear();
}

/// Imports files, folders or ZIPs by path and adds their series to the catalog; returns `{series, warnings}`. The files
/// are listed on this thread alone: on every thread, the header parsing's many small allocations waited for each other
/// on the module's one allocator, and the listing took longer.
#[wasm_bindgen(js_name = importPaths)]
pub fn import_paths(paths: Vec<String>) -> Result<String, JsError> {
    let imported = session(|session| {
        let result = session.import(&paths)?;
        // Each committed series has a new revision. Queued worker calls can still name its old mesh handles.
        MESHES.with_borrow_mut(|meshes| meshes.release_series(&session.last_import));
        Ok(result)
    });
    release_files();
    json(imported?)
}

/// After an import, whatever its outcome, and after a removal: the page's files that no series reads from go (a failed
/// import's, an archive once extracted, a closed series'), and so do the first pieces read ahead for the import.
#[wasm_bindgen(js_name = pruneFiles)]
pub fn release_files() {
    crate::blob::drop_heads();
    crate::blob::retain(&SESSION.with_borrow_mut(Session::prune_archives));
}

/// Every series in the catalog, as `{series, warnings}`.
#[wasm_bindgen(js_name = listSeries)]
pub fn list_series() -> Result<String, JsError> {
    json(SESSION.with_borrow(Session::list))
}

/// Takes series off the catalog; returns `{removed, remaining}`.
#[wasm_bindgen(js_name = removeSeries)]
pub fn remove_series(ids: Vec<String>) -> Result<String, JsError> {
    let (removed, remaining) = SESSION.with_borrow_mut(|session| session.remove(&ids));
    MESHES.with_borrow_mut(|meshes| {
        meshes.release_series(&ids);
        if remaining == 0 {
            meshes.clear();
        }
    });
    release_files();
    json(serde_json::json!({ "removed": removed, "remaining": remaining }))
}

fn pixel_object(pixels: &PixelBuffer, components: u8) -> Result<js_sys::Object, JsError> {
    let object = js_sys::Object::new();
    let set = |key: &str, value: JsValue| {
        js_sys::Reflect::set(&object, &key.into(), &value)
            .map(|_| ())
            .map_err(|_| JsError::new("pixel response"))
    };
    set("bytes", js_sys::Uint8Array::from(pixels.bytes()).into())?;
    set("pixelType", pixels.type_name().into())?;
    set("components", components.into())?;
    Ok(object)
}

/// Requests name the catalog revision of the series they were made for (`catalogRevision`), so an answer never comes
/// from the series imported again since; without one, the series as it is now.
fn revision(value: Option<f64>) -> Option<u64> {
    value.map(|n| n as u64)
}

/// The whole series decoded: `{bytes, pixelType, components}`.
#[wasm_bindgen]
pub fn volume(id: &str, catalog_revision: Option<f64>) -> Result<js_sys::Object, JsError> {
    let volume = decode_volume_of(id, revision(catalog_revision)).map_err(error)?;
    let components = session(|session| Ok(session.source(id)?.info.components))?;
    pixel_object(&volume, components)
}

/// The research cochlea measurement on the inner-ear outline the page's model drew (veacom_core::cochlea), as the
/// desktop engine's `cochlea` operation answers it: the request and the answer as JSON (src/model.ts, `cochlea`).
#[wasm_bindgen(js_name = measureCochlea)]
pub fn measure_cochlea(request: &str) -> Result<String, JsError> {
    use veacom_core::cochlea::{MeasureError, MeasureRequest, measure_request};
    let request: MeasureRequest = serde_json::from_str(request)
        .map_err(|e| JsError::new(&format!("Invalid cochlea request: {e}")))?;
    json(measure_request(&request).map_err(|error| match error {
        MeasureError::Invalid(reason) => {
            JsError::new(&format!("Invalid cochlea request: {reason}"))
        }
        MeasureError::Failed(reason) => JsError::new(&format!("No cochlea measured: {reason}")),
    })?)
}

/// Describes whether a series can be decoded chunk by chunk in JS without growing WASM linear memory by the full volume.
#[wasm_bindgen(js_name = volumePlan)]
pub fn volume_plan(id: &str, catalog_revision: Option<f64>) -> Result<String, JsError> {
    json(session(|session| {
        session.volume_plan(id, revision(catalog_revision))
    })?)
}

/// Starts the engine progress record for a chunked volume decode driven by the Worker.
#[wasm_bindgen(js_name = beginVolumeProgress)]
pub fn begin_volume_progress(total: usize) {
    progress::begin("decode", total);
}

/// Ends the engine progress record for a chunked volume decode and releases any held helper fallback files.
#[wasm_bindgen(js_name = endVolumeProgress)]
pub fn end_volume_progress() {
    progress::finish();
    RAW_CHUNK_IN.with_borrow_mut(|buf| {
        buf.clear();
        buf.shrink_to_fit();
    });
    #[cfg(feature = "threads")]
    crate::blob::release();
}

/// Advances the progress record after a direct-copy raw volume chunk handled without a Wasm decode call.
#[wasm_bindgen(js_name = stepVolumeProgress)]
pub fn step_volume_progress(count: usize) -> Result<(), JsError> {
    cancel(SHARED_CANCEL.load(Ordering::Acquire));
    progress::step_by(count).map_err(error)?;
    publish_progress();
    Ok(())
}

fn write_chunk_outcome_into(
    outcome: decode::ChunkOutcome,
    target: &js_sys::Uint8Array,
) -> Result<String, JsError> {
    match outcome {
        decode::ChunkOutcome::Decoded(pixels) => {
            let bytes = pixels.bytes();
            if target.byte_length() as usize != bytes.len() {
                return Err(error(anyhow::anyhow!(
                    "Decoded chunk size ({}) differs from target buffer ({})",
                    bytes.len(),
                    target.byte_length()
                )));
            }
            target.copy_from(bytes);
            publish_progress();
            Ok("ok".to_owned())
        }
        decode::ChunkOutcome::TypeDoesNotFit => Ok("typeDoesNotFit".to_owned()),
        decode::ChunkOutcome::Float64Required => Ok("float64Required".to_owned()),
    }
}

/// Decodes frames `start..start + count` directly into caller-allocated JS `target`, avoiding a temporary JS buffer.
#[wasm_bindgen(js_name = volumeChunkInto)]
pub fn volume_chunk_into(
    id: &str,
    start: usize,
    count: usize,
    pixel_type: &str,
    target: &js_sys::Uint8Array,
    catalog_revision: Option<f64>,
) -> Result<String, JsError> {
    cancel(SHARED_CANCEL.load(Ordering::Acquire));
    let series = SESSION
        .with_borrow(|session| session.volume_chunk_source(id, revision(catalog_revision)))
        .map_err(error)?;
    let outcome = decode_chunk_of(&series, start, count, pixel_type).map_err(error)?;
    write_chunk_outcome_into(outcome, target)
}

/// Decodes frames `start..start + count` from pre-read contiguous raw bytes directly into JS `target`.
#[wasm_bindgen(js_name = decodeRawChunkInto)]
pub fn decode_raw_chunk_into(
    id: &str,
    start: usize,
    count: usize,
    pixel_type: &str,
    raw_bytes: &js_sys::Uint8Array,
    target: &js_sys::Uint8Array,
    catalog_revision: Option<f64>,
) -> Result<String, JsError> {
    cancel(SHARED_CANCEL.load(Ordering::Acquire));
    let series = SESSION
        .with_borrow(|session| session.volume_chunk_source(id, revision(catalog_revision)))
        .map_err(error)?;
    let byte_len = raw_bytes.byte_length() as usize;
    let outcome = RAW_CHUNK_IN
        .with_borrow_mut(|buf| {
            if buf.capacity() < byte_len {
                let extra = byte_len.saturating_sub(buf.len());
                buf.try_reserve_exact(extra).map_err(|_| {
                    anyhow::anyhow!(veacom_core::coded!(
                        "decode.noMemory",
                        "Not enough memory for the decoded volume"
                    ))
                })?;
            }
            buf.resize(byte_len, 0);
            raw_bytes.copy_to(buf);
            #[cfg(feature = "threads")]
            {
                decode::decode_raw_bytes_chunk(&series, start, count, pixel_type, buf)
            }
            #[cfg(not(feature = "threads"))]
            {
                parallel::on_this_thread(|| {
                    decode::decode_raw_bytes_chunk(&series, start, count, pixel_type, buf)
                })
            }
        })
        .map_err(error)?;
    write_chunk_outcome_into(outcome, target)
}

/// Decodes frames `start..start + count` of a single-file-per-frame series into `pixelType`.
/// Returns `{status: "ok", bytes, pixelType, components}`, `{status: "typeDoesNotFit"}`, or `{status: "float64Required"}`.
#[wasm_bindgen(js_name = volumeChunk)]
pub fn volume_chunk(
    id: &str,
    start: usize,
    count: usize,
    pixel_type: &str,
    catalog_revision: Option<f64>,
) -> Result<js_sys::Object, JsError> {
    let series = SESSION
        .with_borrow(|session| session.volume_chunk_source(id, revision(catalog_revision)))
        .map_err(error)?;
    let outcome = decode_chunk_of(&series, start, count, pixel_type).map_err(error)?;
    let object = js_sys::Object::new();
    let set = |key: &str, value: JsValue| {
        js_sys::Reflect::set(&object, &key.into(), &value)
            .map(|_| ())
            .map_err(|_| JsError::new("chunk response"))
    };
    match outcome {
        decode::ChunkOutcome::Decoded(pixels) => {
            set("status", "ok".into())?;
            set("bytes", js_sys::Uint8Array::from(pixels.bytes()).into())?;
            set("pixelType", pixels.type_name().into())?;
            set("components", series.info.components.into())?;
        }
        decode::ChunkOutcome::TypeDoesNotFit => {
            set("status", "typeDoesNotFit".into())?;
        }
        decode::ChunkOutcome::Float64Required => {
            set("status", "float64Required".into())?;
        }
    }
    Ok(object)
}

/// Stores a chunk-assembled volume in the session cache when it fits the cache budget so whole-volume
/// sampling (`sample`) and repeat volume loads reuse it without decoding the series again.
#[wasm_bindgen(js_name = cacheVolume)]
pub fn cache_volume(
    id: &str,
    bytes: &js_sys::Uint8Array,
    pixel_type: &str,
    catalog_revision: Option<f64>,
) -> Result<bool, JsError> {
    let byte_len = bytes.byte_length() as usize;
    session(|session| {
        session.cache_volume_with(
            id,
            revision(catalog_revision),
            pixel_type,
            byte_len,
            |dst| {
                bytes.copy_to(dst);
                Ok(())
            },
        )
    })
}

fn decode_chunk_of(
    series: &veacom_core::model::SourceSeries,
    start: usize,
    count: usize,
    pixel_type: &str,
) -> anyhow::Result<decode::ChunkOutcome> {
    #[cfg(feature = "threads")]
    {
        struct ReleaseChunk<'a> {
            all: &'a [&'a std::path::Path],
            done: &'a [&'a std::path::Path],
            keep_shared: bool,
        }
        impl Drop for ReleaseChunk<'_> {
            fn drop(&mut self) {
                crate::blob::release_paths(if self.keep_shared {
                    self.done
                } else {
                    self.all
                });
            }
        }
        let end = start
            .checked_add(count)
            .filter(|end| *end <= series.frames.len())
            .ok_or_else(|| anyhow::anyhow!("Chunk range is outside this series"))?;
        let paths: Vec<&std::path::Path> = series.frames[start..end]
            .iter()
            .map(|frame| frame.source.path.as_path())
            .collect();
        if crate::blob::on_helpers(&paths) {
            return decode::decode_frame_chunk(series, start, count, pixel_type);
        }
        match crate::blob::hold(&paths, HOLD_LIMIT.load(Ordering::Relaxed)) {
            Ok(true) => {
                // Files not referenced by later chunks can be freed immediately; multi-frame files stay held until
                // their last chunk or any error/restart.
                let done: Vec<&std::path::Path> = paths
                    .iter()
                    .copied()
                    .filter(|path| {
                        !series.frames[end..]
                            .iter()
                            .any(|frame| frame.source.path.as_path() == *path)
                    })
                    .collect();
                let mut guard = ReleaseChunk {
                    all: &paths,
                    done: &done,
                    keep_shared: false,
                };
                let outcome = decode::decode_frame_chunk(series, start, count, pixel_type)?;
                guard.keep_shared = matches!(outcome, decode::ChunkOutcome::Decoded(_));
                Ok(outcome)
            }
            Ok(false) => parallel::on_this_thread(|| {
                decode::decode_frame_chunk(series, start, count, pixel_type)
            }),
            Err(error) => {
                crate::blob::release_paths(&paths);
                Err(error)
            }
        }
    }
    #[cfg(not(feature = "threads"))]
    {
        parallel::on_this_thread(|| decode::decode_frame_chunk(series, start, count, pixel_type))
    }
}

/// One source frame: `{bytes, pixelType, components, index, sopInstanceUid, sourceFrameNumber}`, the last two telling
/// the viewer it is the frame it asked for.
#[wasm_bindgen]
pub fn frame(
    id: &str,
    index: usize,
    catalog_revision: Option<f64>,
) -> Result<js_sys::Object, JsError> {
    let frame = session(|session| session.frame(id, index, revision(catalog_revision)))?;
    let object = pixel_object(&frame.pixels, frame.components)?;
    let set = |key: &str, value: JsValue| {
        js_sys::Reflect::set(&object, &key.into(), &value)
            .map(|_| ())
            .map_err(|_| JsError::new("pixel response"))
    };
    set("index", (index as u32).into())?;
    set(
        "sopInstanceUid",
        frame.metadata.sop_instance_uid.as_str().into(),
    )?;
    set(
        "sourceFrameNumber",
        frame
            .metadata
            .source_frame_number
            .map_or(JsValue::UNDEFINED, JsValue::from),
    )?;
    Ok(object)
}

/// Exports series (or frame `frame` of one series) as DICOM, with the desktop's options (`{anonymize, full, dicomdir,
/// decompress}`): `{result, files}`, the export's result JSON and every written file as `{name, bytes}`, for the page
/// to pack into one download. `reviewed`: `{seriesId: catalogRevision}` of the series whose pixels the reader reviewed,
/// which a full cleanup needs.
#[wasm_bindgen(js_name = exportDicom)]
pub fn export_dicom(
    ids: Vec<String>,
    frame: Option<u32>,
    options: &str,
    reviewed: &str,
) -> Result<js_sys::Object, JsError> {
    let options: serde_json::Value = serde_json::from_str(options).map_err(|e| error(e.into()))?;
    let reviewed: std::collections::BTreeMap<String, u64> =
        serde_json::from_str(reviewed).map_err(|e| error(e.into()))?;
    let cancelled = Arc::new(AtomicBool::new(false));
    EXPORT_CANCEL.with_borrow_mut(|flag| *flag = cancelled.clone());
    let (result, files) = session(|session| {
        session.export(
            &ids,
            frame.map(|n| n as usize),
            options,
            &reviewed,
            cancelled,
        )
    })?;
    let list = js_sys::Array::new();
    for (name, bytes) in files {
        let item = js_sys::Object::new();
        js_sys::Reflect::set(&item, &"name".into(), &name.into())
            .map_err(|_| JsError::new("export response"))?;
        js_sys::Reflect::set(
            &item,
            &"bytes".into(),
            &js_sys::Uint8Array::from(bytes.as_slice()).into(),
        )
        .map_err(|_| JsError::new("export response"))?;
        list.push(&item);
    }
    let object = js_sys::Object::new();
    js_sys::Reflect::set(&object, &"result".into(), &json(result)?.into())
        .map_err(|_| JsError::new("export response"))?;
    js_sys::Reflect::set(&object, &"files".into(), &list)
        .map_err(|_| JsError::new("export response"))?;
    Ok(object)
}

/// The tags of the file holding frame `frame` of the series, or of its first frame, as JSON.
#[wasm_bindgen]
pub fn tags(
    id: &str,
    frame: Option<u32>,
    catalog_revision: Option<f64>,
) -> Result<String, JsError> {
    json(session(|session| {
        session.tags(id, frame.map(|n| n as usize), revision(catalog_revision))
    })?)
}

/// What a measurement samples from the series' source pixels: a region's statistics or a window.
#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum SampleOperation {
    SourceRegion(sampling::Region),
    Window(window::Window),
}

/// Samples the source pixels of series `id` imported at `revision`, with the desktop engine's checks (its `sample`
/// request): from the one frame the operation lies in, or else from the whole volume.
#[wasm_bindgen]
pub fn sample(id: &str, revision: f64, operation: &str) -> Result<String, JsError> {
    json(sample_of(id, revision as u64, operation).map_err(error)?)
}

fn sample_of(id: &str, revision: u64, operation: &str) -> anyhow::Result<serde_json::Value> {
    let operation: SampleOperation = serde_json::from_str(operation)?;
    let series = SESSION.with_borrow(|session| session.source(id))?;
    anyhow::ensure!(
        series.info.source_revision == revision,
        "Source series changed"
    );
    let frame = match &operation {
        SampleOperation::SourceRegion(region) => {
            anyhow::ensure!(region.points.len() <= 10_000, "Too many region points");
            region.plane.single_frame(&series)?
        }
        SampleOperation::Window(window) => match &window.frame {
            Some(frame) => {
                frame.validate(&series)?;
                Some(frame.index)
            }
            None => None,
        },
    };
    let pixels = match frame {
        Some(index) => Arc::new(parallel::on_this_thread(|| {
            decode::decode_frame(&series, index)
        })?),
        None => decode_volume_of(id, None)?,
    };
    parallel::on_this_thread(|| match &operation {
        SampleOperation::SourceRegion(region) => Ok(serde_json::to_value(sampling::region(
            &series, &pixels, region,
        )?)?),
        SampleOperation::Window(window) => window::calculate(&series, &pixels, window),
    })
}

// The measurement page (web/index.html) names series by their position in the last import.

fn imported(index: usize) -> anyhow::Result<String> {
    SESSION
        .with_borrow(|session| session.last_import.get(index).cloned())
        .ok_or_else(|| anyhow::anyhow!("No such series"))
}

/// The middle frames' page: one frame drawn with the series' default window, as RGBA (columns × rows × 4).
#[wasm_bindgen(js_name = renderFrame)]
pub fn render_frame(series: usize, frame: usize) -> Result<Vec<u8>, JsError> {
    // Looked up before the session is borrowed for the decoding.
    let id = imported(series).map_err(error)?;
    session(|session| {
        let info = session.source(&id)?.info.clone();
        let pixels = session.frame(&id, frame, None)?.pixels;
        let metadata = info.frame_metadata.get(frame);
        let frame_has_window = metadata.and_then(|f| f.window_width).is_some();
        Ok(crate::view::window_rgba(
            &pixels,
            info.components as usize,
            metadata
                .and_then(|f| f.window_center)
                .unwrap_or(info.window_center),
            metadata
                .and_then(|f| f.window_width)
                .unwrap_or(info.window_width),
            if frame_has_window {
                metadata.and_then(|f| f.voi_function)
            } else {
                metadata.and_then(|f| f.voi_function).or(info.voi_function)
            },
            info.photometric_interpretation == "MONOCHROME1",
        ))
    })
}

/// Decodes a whole series; returns its sample count.
#[wasm_bindgen(js_name = decodeVolume)]
pub fn decode_volume(series: usize) -> Result<usize, JsError> {
    let id = imported(series).map_err(error)?;
    Ok(decode_volume_of(&id, None).map_err(error)?.len())
}

/// A whole decoded series as `{bytes, pixelType, components}`, for the page to checksum (to compare transfer syntaxes).
#[wasm_bindgen(js_name = volumeBytes)]
pub fn volume_bytes(series: usize) -> Result<js_sys::Object, JsError> {
    let id = imported(series).map_err(error)?;
    let volume = decode_volume_of(&id, None).map_err(error)?;
    let components = session(|session| Ok(session.source(&id)?.info.components))?;
    pixel_object(&volume, components)
}

/// Reads made from the browser's files since the last reset: `[count, bytes, milliseconds]`.
#[wasm_bindgen(js_name = fileReads)]
pub fn file_reads() -> Vec<f64> {
    let (reads, bytes, ms) = crate::blob::stats();
    vec![reads as f64, bytes as f64, ms]
}

/// Bytes the engine holds in memory for extracted ZIP entries.
#[wasm_bindgen(js_name = extractedBytes)]
pub fn extracted_bytes() -> f64 {
    veacom_core::memory_fs::memory_bytes() as f64
}

fn mesh_error(err: veacom_core::mesh::MeshError) -> JsError {
    JsError::new(&err.to_string())
}

fn mesh_response_object(
    meta: &impl serde::Serialize,
    bytes: &[u8],
) -> Result<js_sys::Object, JsError> {
    let object = js_sys::Object::new();
    let meta_json = json(meta)?;
    js_sys::Reflect::set(&object, &"meta".into(), &meta_json.into())
        .map_err(|_| JsError::new("mesh meta response"))?;
    js_sys::Reflect::set(
        &object,
        &"bytes".into(),
        &js_sys::Uint8Array::from(bytes).into(),
    )
    .map_err(|_| JsError::new("mesh binary response"))?;
    Ok(object)
}

/// Extracts watertight dual-shell surgical meshes from a decoded series in the browser engine.
/// Returns `{meta: string, bytes: Uint8Array}` matching the desktop engine's `meshExtract` operation.
#[wasm_bindgen(js_name = meshExtractSeries)]
pub fn mesh_extract_series(
    id: &str,
    options_json: &str,
    catalog_revision: Option<f64>,
) -> Result<js_sys::Object, JsError> {
    let options: veacom_core::mesh::service::MeshExtractOptions =
        serde_json::from_str(options_json)
            .map_err(|e| JsError::new(&format!("Invalid mesh extract options: {e}")))?;
    let source = SESSION
        .with_borrow(|session| Ok::<_, anyhow::Error>(session.source(id)?.clone()))
        .map_err(error)?;
    veacom_core::mesh::VolumeGrid::validate_source(&source).map_err(mesh_error)?;
    let pixels = decode_volume_of(id, revision(catalog_revision)).map_err(error)?;
    let grid =
        veacom_core::mesh::VolumeGrid::from_series_pixels(&pixels, &source).map_err(mesh_error)?;
    let (meta, bytes) = MESHES
        .with_borrow_mut(|store| {
            veacom_core::mesh::service::extract_from_volume_grid(
                store,
                &grid,
                Some(id.to_owned()),
                &options,
            )
        })
        .map_err(mesh_error)?;
    mesh_response_object(&meta, &bytes)
}

/// Extracts watertight dual-shell surgical meshes from raw little-endian voxel bytes (benchmarks & parity tests).
#[wasm_bindgen(js_name = meshExtractRaw)]
pub fn mesh_extract_raw(request_json: &str, raw_bytes: &[u8]) -> Result<js_sys::Object, JsError> {
    let request: veacom_core::mesh::service::MeshExtractRawRequest =
        serde_json::from_str(request_json)
            .map_err(|e| JsError::new(&format!("Invalid raw mesh request: {e}")))?;
    let (meta, bytes) = MESHES
        .with_borrow_mut(|store| {
            veacom_core::mesh::service::extract_from_raw_bytes(store, &request, raw_bytes)
        })
        .map_err(mesh_error)?;
    mesh_response_object(&meta, &bytes)
}

/// Runs bounded Taubin smoothing and/or topology-preserving QEM decimation on a cached mesh handle.
#[wasm_bindgen(js_name = meshSmoothDecimate)]
pub fn mesh_smooth_decimate(request_json: &str) -> Result<js_sys::Object, JsError> {
    let request: veacom_core::mesh::service::MeshSmoothDecimateRequest =
        serde_json::from_str(request_json)
            .map_err(|e| JsError::new(&format!("Invalid smooth/decimate request: {e}")))?;
    let (meta, bytes) = MESHES
        .with_borrow_mut(|store| {
            veacom_core::mesh::service::smooth_decimate_handle(store, &request)
        })
        .map_err(mesh_error)?;
    mesh_response_object(&meta, &bytes)
}

/// Splits a cached surgical mesh by a 3D plane with watertight annular hole-bridging capping.
#[wasm_bindgen(js_name = meshSplit)]
pub fn mesh_split(request_json: &str) -> Result<js_sys::Object, JsError> {
    let request: veacom_core::mesh::service::MeshSplitRequest = serde_json::from_str(request_json)
        .map_err(|e| JsError::new(&format!("Invalid mesh split request: {e}")))?;
    let (meta, bytes) = MESHES
        .with_borrow_mut(|store| veacom_core::mesh::service::split_plane_handle(store, &request))
        .map_err(mesh_error)?;
    mesh_response_object(&meta, &bytes)
}

/// Extracts the medullary canal centerline and 3D inscribed radius profile from a cached endosteal mesh handle.
#[wasm_bindgen(js_name = meshCenterline)]
pub fn mesh_centerline(request_json: &str) -> Result<String, JsError> {
    let request: veacom_core::mesh::service::MeshCenterlineRequest =
        serde_json::from_str(request_json)
            .map_err(|e| JsError::new(&format!("Invalid centerline request: {e}")))?;
    let result = MESHES
        .with_borrow_mut(|store| veacom_core::mesh::service::centerline_handle(store, &request))
        .map_err(mesh_error)?;
    json(result)
}

/// Evaluates exact 3D BVH signed distances for a batch of patient-mm query points against a cached mesh handle.
#[wasm_bindgen(js_name = meshSdf)]
pub fn mesh_sdf(request_json: &str) -> Result<String, JsError> {
    let request: veacom_core::mesh::service::MeshSdfRequest = serde_json::from_str(request_json)
        .map_err(|e| JsError::new(&format!("Invalid SDF query request: {e}")))?;
    let result = MESHES
        .with_borrow_mut(|store| veacom_core::mesh::service::sdf_query_handle(store, &request))
        .map_err(mesh_error)?;
    json(result)
}

/// Encodes a cached surgical mesh into a strictly de-identified little-endian binary STL buffer.
#[wasm_bindgen(js_name = meshStl)]
pub fn mesh_stl(request_json: &str) -> Result<js_sys::Uint8Array, JsError> {
    let request: veacom_core::mesh::service::MeshStlRequest = serde_json::from_str(request_json)
        .map_err(|e| JsError::new(&format!("Invalid STL export request: {e}")))?;
    let bytes = MESHES
        .with_borrow_mut(|store| veacom_core::mesh::service::stl_export_handle(store, &request))
        .map_err(mesh_error)?;
    Ok(js_sys::Uint8Array::from(bytes.as_slice()))
}

/// Releases cached surgical mesh handles and their BVHs back to baseline memory.
#[wasm_bindgen(js_name = meshRelease)]
pub fn mesh_release(request_json: &str) -> Result<String, JsError> {
    let request: veacom_core::mesh::service::MeshReleaseRequest =
        serde_json::from_str(request_json)
            .map_err(|e| JsError::new(&format!("Invalid mesh release request: {e}")))?;
    let result = MESHES
        .with_borrow_mut(|store| veacom_core::mesh::service::release_handles(store, &request));
    json(result)
}
