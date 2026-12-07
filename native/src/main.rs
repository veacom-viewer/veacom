//! The desktop's transport: the engine (the `veacom_core` library) reached by the app's main process over pipes, with
//! the session's catalog, volume cache and job queues.

// The engine's modules under the names this transport has always used.
#[allow(
    unused_imports,
    reason = "the transport keeps every module name it has always used, used or not"
)]
use veacom_core::{
    archive_temp, catalog, codec_guard, coded, color, confidentiality, decode, export,
    gamma_camera, geometry, import_budget, ingest, input_guard, measure, media_directory, message,
    modality_lut, model, note, palette, parallel, patient, pictures, progress, random, resources,
    rle_guard, sampling, source_file, tags, test_dir, window,
};
#[cfg(windows)]
mod drives;
mod memory;
mod pipe;
mod registration;

/// Volumes and other large buffers are mapped directly, so freeing them returns the memory.
#[global_allocator]
static ALLOCATOR: memory::PageAllocator = memory::PageAllocator;

use model::{ImportResult, PixelBuffer, SourceSeries, Volume};
use pipe::Reply;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashSet, VecDeque},
    sync::{
        Arc, Condvar, Mutex, RwLock,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};

struct Cache {
    entries: VecDeque<(String, Arc<PixelBuffer>)>,
    bytes: usize,
    limit: usize,
    /// A warmed volume too large to keep, held for the one request it was decoded for.
    handoff: Option<(String, Arc<PixelBuffer>)>,
}
impl Cache {
    fn get(&mut self, id: &str) -> Option<Arc<PixelBuffer>> {
        if self.handoff.as_ref().is_some_and(|(k, _)| k == id) {
            return self.handoff.take().map(|(_, v)| v);
        }
        let at = self.entries.iter().position(|(k, _)| k == id)?;
        let item = self.entries.remove(at)?;
        let value = item.1.clone();
        self.entries.push_back(item);
        Some(value)
    }
    fn remove(&mut self, id: &str) {
        if self.handoff.as_ref().is_some_and(|(k, _)| k == id) {
            self.handoff = None;
        }
        if let Some(at) = self.entries.iter().position(|(k, _)| k == id)
            && let Some((_, v)) = self.entries.remove(at)
        {
            self.bytes -= v.allocated_bytes();
        }
    }
    fn put(&mut self, id: String, value: Arc<PixelBuffer>) {
        self.remove(&id);
        let bytes = value.allocated_bytes();
        if bytes > self.limit {
            return;
        }
        while self.bytes + bytes > self.limit {
            if let Some((_, old)) = self.entries.pop_front() {
                self.bytes -= old.allocated_bytes();
            } else {
                break;
            }
        }
        self.bytes += bytes;
        self.entries.push_back((id, value));
    }
    /// Keeps a warmed volume for the request that follows it, even when it exceeds the
    /// cache, so that request does not decode it again.
    fn hand_off(&mut self, id: String, value: Arc<PixelBuffer>) {
        // Too large to cache: kept aside, and the volumes cached for other series stay.
        if value.allocated_bytes() > self.limit {
            self.remove(&id);
            self.handoff = Some((id, value));
        } else {
            self.put(id, value);
        }
    }
    fn clear(&mut self) {
        self.entries.clear();
        self.bytes = 0;
        self.handoff = None;
    }
}
struct Core {
    sources: RwLock<BTreeMap<String, Arc<SourceSeries>>>,
    catalog_bytes: Mutex<BTreeMap<String, usize>>,
    cache: Mutex<Cache>,
    meshes: Mutex<veacom_core::mesh::SurgicalMeshStore>,
    archives: Mutex<Vec<archive_temp::ArchiveTempDir>>,
    /// The discs those of `archives` that hold a disc's copy are of, for a later import of the same disc (see
    /// ingest::DiscCopy). Kept and let go with `archives`.
    disc_copies: Mutex<Vec<ingest::DiscCopy>>,
    jobs: Queue,
    frames: Queue,
    samples: Queue,
    early: Mutex<EarlyImport>,
}
type App = Arc<Core>;
/// The series the import under way has handed over before its end (see ingest::import_with), for importEarly.
#[derive(Default)]
struct EarlyImport {
    /// Counts imports, so a reader can tell one import's series from the next one's.
    import: u64,
    request_id: String,
    /// The series in the order they were handed over, a series that came again at each of its places: every place of
    /// one series holds it as it came last, once in memory (see `early_series`).
    series: Vec<Arc<model::Series>>,
    /// The ids this import added to the catalogue ahead of its end.
    added: Vec<String>,
    /// The series the DICOMDIR of a disc it reads lists (see ingest::Plan).
    plan: Option<Arc<ingest::Plan>>,
    /// Pictures for the plan's series, in the order the import handed them over, each with its series' place in the
    /// plan (see ingest::HandOver::Preview). `frame` serves them while the import runs.
    previews: Vec<(usize, Arc<SourceSeries>)>,
}
/// An HTTP-like status and the message: `error` is the English text; `note`, when the message is coded, lets the
/// interface translate it.
struct ApiError(u16, message::Note);
impl ApiError {
    fn reply(self) -> Reply {
        let body = if self.1.code.is_empty() {
            json!({"error":self.1.text})
        } else {
            json!({"error":self.1.text,"note":self.1})
        };
        Reply::json(self.0, &body)
    }
}
impl From<anyhow::Error> for ApiError {
    fn from(e: anyhow::Error) -> Self {
        if source_file::is_changed(&e) {
            return Self(422, source_file::changed().0);
        }
        let note = message::coded(&e)
            .cloned()
            .unwrap_or_else(|| format!("{e:#}").into());
        Self(422, note)
    }
}
type ApiResult<T> = Result<T, ApiError>;

fn not_found() -> ApiError {
    ApiError(
        404,
        note!("series.notFound", "Series not found; import it first"),
    )
}
/// Main gave the request up while it waited; nobody reads this.
fn abandoned() -> ApiError {
    ApiError(499, "Request cancelled".to_string().into())
}
fn next_revision() -> u64 {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}
fn check_revision(series: &SourceSeries, expected: Option<u64>) -> ApiResult<()> {
    if expected.is_some_and(|revision| revision != series.info.catalog_revision) {
        return Err(ApiError(
            409,
            note!(
                "series.replaced",
                "This series was replaced. Open the current series again."
            ),
        ));
    }
    Ok(())
}
fn source(core: &App, id: &str) -> ApiResult<Arc<SourceSeries>> {
    core.sources
        .read()
        .unwrap()
        .get(id)
        .cloned()
        .ok_or_else(not_found)
}

/// Ends the shared progress record when a job's work ends, also when the work panics.
struct FinishProgress;
impl Drop for FinishProgress {
    fn drop(&mut self) {
        progress::finish();
    }
}

/// Work done one at a time: imports, removals and volume decodes share one queue, frame decodes another. Turns are
/// given in the order they were asked for, as tokio's semaphore gave them.
struct Queue {
    state: Mutex<QueueState>,
    changed: Condvar,
}
#[derive(Default)]
struct QueueState {
    busy: bool,
    waiting: VecDeque<u64>,
    next: u64,
}
impl Queue {
    fn new() -> Self {
        Self {
            state: Mutex::new(QueueState::default()),
            changed: Condvar::new(),
        }
    }
    fn lock(&self) -> std::sync::MutexGuard<'_, QueueState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
    /// Waits for this queue's turn, which the returned value holds until dropped. A request main cancels while it
    /// waits leaves the line without its turn (paging cancels frame requests by the dozen; each would decode a whole
    /// file). Work is done on the thread that holds the turn, so the turn lasts until the work ends: a cancelled
    /// request never frees it early, and a job's progress record is never left "running" with nobody to finish it.
    #[allow(
        clippy::disallowed_methods,
        reason = "the one place a queue's turn is waited for (clippy.toml)"
    )]
    fn turn(&self, cancelled: &AtomicBool) -> ApiResult<Turn<'_>> {
        let mut state = self.lock();
        let ticket = state.next;
        state.next += 1;
        state.waiting.push_back(ticket);
        loop {
            if cancelled.load(Ordering::Acquire) {
                state.waiting.retain(|waiting| *waiting != ticket);
                drop(state);
                self.changed.notify_all();
                return Err(abandoned());
            }
            if !state.busy && state.waiting.front() == Some(&ticket) {
                state.waiting.pop_front();
                state.busy = true;
                return Ok(Turn { queue: self });
            }
            state = self.changed.wait(state).unwrap_or_else(|e| e.into_inner());
        }
    }
    /// Lets waiting requests see that main cancelled them.
    fn wake(&self) {
        let _state = self.lock();
        self.changed.notify_all();
    }
}
/// After main cancels a request, wakes every queue a request can wait in, so a cancelled one leaves at once
/// instead of after whatever is running there finishes.
fn wake_cancelled(core: &Core) {
    core.jobs.wake();
    core.frames.wake();
    core.samples.wake();
}
/// A queue's turn, given back when dropped.
struct Turn<'a> {
    queue: &'a Queue,
}
impl Turn<'_> {
    /// Runs the import or decode `progress::begin` was called for in this turn; its end (also by panic) finishes the
    /// progress record.
    fn job<T>(&self, work: impl FnOnce() -> T) -> T {
        let _finish = FinishProgress;
        work()
    }
}
impl Drop for Turn<'_> {
    fn drop(&mut self) {
        self.queue.lock().busy = false;
        self.queue.changed.notify_all();
    }
}
/// Never cancelled: background work and tests.
static KEPT: AtomicBool = AtomicBool::new(false);

/// What main asks: `op` names the operation, `body` holds what an HTTP route had in its JSON body or its path.
#[derive(Deserialize)]
struct Call {
    op: String,
    #[serde(default)]
    body: Option<Value>,
}
fn body<T: DeserializeOwned>(body: Option<Value>) -> ApiResult<T> {
    serde_json::from_value(body.unwrap_or(Value::Null))
        .map_err(|e| ApiError(400, format!("Invalid request: {e}").into()))
}
/// The drive letters the import window has just reached: a volume's name is read only for those.
#[cfg(windows)]
#[derive(Deserialize)]
struct DrivesCall {
    answering: Vec<char>,
}
#[derive(Deserialize)]
struct SeriesRef {
    id: String,
    revision: Option<u64>,
}
#[derive(Deserialize)]
struct FrameRef {
    id: String,
    revision: Option<u64>,
    index: usize,
}
fn ok(value: &impl Serialize) -> ApiResult<Reply> {
    Ok(Reply::json(200, value))
}
fn handle(core: &App, request: &pipe::Request) -> Reply {
    let result = (|| {
        let call: Call = serde_json::from_slice(request.call())
            .map_err(|_| ApiError(400, "Invalid engine request".to_string().into()))?;
        if progress::is_stopping() && call.op != "shutdown" {
            return Err(ApiError(
                503,
                note!("core.stopping", "Native core is shutting down"),
            ));
        }
        let cancelled = request.abandoned();
        match call.op.as_str() {
            "health" => ok(&health()),
            "processCounters" => ok(&resources::snapshot()),
            #[cfg(windows)]
            "drives" => {
                let call: DrivesCall = body(call.body)?;
                ok(&json!({"drives": drives::list(&call.answering)}))
            }
            "progress" => ok(&progress::snapshot()),
            "pictureNext" => Ok(next_picture(cancelled)),
            "pictureAnswer" => answer_picture(body(call.body)?, request.data()),
            "cancel" => cancel_job(call.body),
            "shutdown" => {
                progress::shutdown();
                request.stop_server();
                ok(&json!({"ok":true}))
            }
            "series" => ok(&list_series(core)),
            "import" => {
                import_series(core, cancelled, body(call.body)?).and_then(|result| ok(&result))
            }
            "importEarly" => ok(&early_series(core, body(call.body)?)),
            "importPrioritise" => ok(&prioritise_import(core, body(call.body)?)),
            "removeSeries" => {
                remove_series(core, cancelled, body(call.body)?).and_then(|result| ok(&result))
            }
            "volume" => {
                let series: SeriesRef = body(call.body)?;
                volume(core, cancelled, &series.id, series.revision)
            }
            "warm" => warm_volume(core, request, body::<SeriesRef>(call.body)?.id),
            "frame" => {
                let FrameRef {
                    id,
                    index,
                    revision,
                } = body(call.body)?;
                frame(core, cancelled, &id, index, revision)
            }
            "tags" => series_tags(core, body(call.body)?).and_then(|result| ok(&result)),
            "sample" => {
                sample_series(core, cancelled, body(call.body)?).and_then(|result| ok(&result))
            }
            "measure" => {
                measure_series(core, cancelled, body(call.body)?).and_then(|result| ok(&result))
            }
            "register" => {
                register_series(core, cancelled, body(call.body)?).and_then(|result| ok(&result))
            }
            "cochlea" => measure_cochlea(body(call.body)?).and_then(|result| ok(&result)),
            "meshExtract" => mesh_extract_series(core, cancelled, body(call.body)?),
            "meshExtractRaw" => mesh_extract_raw(core, body(call.body)?, request.data()),
            "meshSmoothDecimate" => mesh_smooth_decimate(core, body(call.body)?),
            "meshSplit" => mesh_split(core, body(call.body)?),
            "meshCenterline" => {
                mesh_centerline(core, body(call.body)?).and_then(|result| ok(&result))
            }
            "meshSdf" => mesh_sdf(core, body(call.body)?).and_then(|result| ok(&result)),
            "meshStl" => mesh_stl(core, body(call.body)?),
            "meshRelease" => ok(&mesh_release(core, body(call.body)?)),
            "export" => {
                export_series(core, request, body(call.body)?).and_then(|result| ok(&result))
            }
            "exportEstimate" => {
                estimate_export(core, body(call.body)?).and_then(|result| ok(&result))
            }
            "exportCancel" => {
                let operation: Value = body(call.body)?;
                ok(
                    &json!({"requested": operation["operation"].as_str().is_some_and(|id| request.cancel_export(id))}),
                )
            }
            _ => Err(ApiError(404, "Unknown engine operation".to_string().into())),
        }
    })();
    result.unwrap_or_else(ApiError::reply)
}
fn health() -> Value {
    json!({"ok":true,"version":env!("CARGO_PKG_VERSION"),"protocol":pipe::PROTOCOL,"transport":"little-endian","capabilities":{"dicom":true,"jpeg":true,"jpegLs":true,"rle":true,"jpeg2000":true,"png":true,"zip":true,"dicomdir":true,"color":true,"palette":true,"wideScalars":true}})
}
fn next_picture(cancelled: &AtomicBool) -> Reply {
    let Some(task) = pictures::next(Duration::from_secs(20), cancelled) else {
        return picture_ack();
    };
    Reply {
        status: 200,
        headers: vec![
            ("content-type", "application/octet-stream".into()),
            ("x-picture-id", task.id.to_string()),
            ("x-picture-want", task.want.name().into()),
        ],
        body: Box::new(task.bytes),
    }
}
fn picture_ack() -> Reply {
    Reply {
        status: 204,
        headers: Vec::new(),
        body: Box::new([]),
    }
}
#[derive(Deserialize)]
struct PictureAnswer {
    id: String,
    width: Option<u32>,
    height: Option<u32>,
    error: Option<String>,
    #[serde(default)]
    offset: usize,
    #[serde(default)]
    more: bool,
}
fn answer_picture(answer: PictureAnswer, bytes: &[u8]) -> ApiResult<Reply> {
    let invalid = || ApiError(400, "Invalid picture answer".into());
    let id = answer.id.parse().map_err(|_| invalid())?;
    let accepted = match answer.error {
        Some(error) => pictures::answer(id, Err(error.chars().take(300).collect())),
        None => pictures::answer_part(
            id,
            answer.width.ok_or_else(invalid)?,
            answer.height.ok_or_else(invalid)?,
            answer.offset,
            answer.more,
            bytes,
        ),
    };
    if !accepted {
        return Err(ApiError(
            404,
            "No picture is waiting for this answer".into(),
        ));
    }
    Ok(picture_ack())
}
/// Cancels the job `{"id"}` names (from progress), if it is still the one running; without a body, whatever runs.
fn cancel_job(body: Option<Value>) -> ApiResult<Reply> {
    #[derive(Deserialize)]
    struct CancelRequest {
        id: u64,
    }
    let Some(body) = body else {
        return ok(&json!({"requested":progress::cancel()}));
    };
    let request: CancelRequest = serde_json::from_value(body)
        .map_err(|_| ApiError(400, "Invalid cancel request".to_string().into()))?;
    ok(&json!({"requested":progress::cancel_operation(request.id)}))
}
fn list_series(core: &App) -> ImportResult {
    ImportResult {
        series: core
            .sources
            .read()
            .unwrap()
            .values()
            .map(|s| s.info.clone())
            .collect(),
        warnings: Default::default(),
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImportRequest {
    paths: Vec<String>,
    #[serde(default)]
    request_id: String,
}
fn import_series(
    core: &App,
    cancelled: &AtomicBool,
    request: ImportRequest,
) -> ApiResult<ImportResult> {
    if request.request_id.len() > 128 {
        return Err(ApiError(400, "Invalid import request id".into()));
    }
    if request.paths.len() > ingest::MAX_FILES {
        return Err(ApiError(
            400,
            note!(
                "import.tooManyPaths",
                "Select at most 50,000 paths per import"
            ),
        ));
    }
    if core.archives.lock().unwrap().len() >= 24 {
        return Err(ApiError(
            422,
            note!(
                "import.tooManyArchives",
                "This session already holds 24 extracted archives; restart before importing more archives"
            ),
        ));
    }
    let turn = core.jobs.turn(cancelled)?;
    progress::check()?;
    progress::begin("import", 0);
    let revision = {
        let mut early = core.early.lock().unwrap();
        early.import += 1;
        early.request_id = request.request_id;
        early.series.clear();
        early.added.clear();
        early.plan = None;
        early.previews.clear();
        early.import
    };
    turn.job(|| {
        // A series handed over early goes into the catalogue at once, so its frames can be shown while the rest is
        // read (frame does not wait for imports). Only series not open already: those stay as they are to the end.
        let hand_over = |handed: ingest::HandOver| {
            let found = match handed {
                ingest::HandOver::Series(found) => found,
                ingest::HandOver::Plan(plan) => {
                    core.early.lock().unwrap().plan = Some(plan);
                    return;
                }
                ingest::HandOver::Preview {
                    planned,
                    mut series,
                } => {
                    Arc::make_mut(&mut series).info.catalog_revision = next_revision();
                    core.early.lock().unwrap().previews.push((planned, series));
                    return;
                }
            };
            let mut sources = core.sources.write().unwrap();
            let mut early = core.early.lock().unwrap();
            // A series this import handed over already comes again as it grows (ingest::PlanWatch): it takes its
            // earlier self's place, and what was decoded of that goes.
            let mut grown = Vec::new();
            for mut source in found {
                let id = source.info.id.clone();
                let again = early.added.contains(&id);
                if sources.contains_key(&id) && !again {
                    continue;
                }
                Arc::make_mut(&mut source).info.catalog_revision = next_revision();
                let info = Arc::new(source.info.clone());
                if again {
                    grown.push(id.clone());
                    for place in early.series.iter_mut().filter(|series| series.id == id) {
                        *place = info.clone();
                    }
                } else {
                    early.added.push(id.clone());
                }
                early.series.push(info);
                sources.insert(id, source);
            }
            drop(early);
            discard_series_caches(core, &grown);
        };
        let earlier = core.disc_copies.lock().unwrap().clone();
        let imported = ingest::import_session(&request.paths, Some(&hand_over), revision, &earlier);
        let result = finish_import(core, imported);
        // Commit or retract early series while the work holds its turn, even if main cancelled the request.
        let mut added = {
            let mut early = core.early.lock().unwrap();
            early.series.clear();
            early.request_id.clear();
            early.plan = None;
            early.previews.clear();
            std::mem::take(&mut early.added)
        };
        if !added.is_empty() {
            let kept: HashSet<&str> = result
                .as_ref()
                .map(|result| {
                    result
                        .series
                        .iter()
                        .map(|series| series.id.as_str())
                        .collect()
                })
                .unwrap_or_default();
            let mut sources = core.sources.write().unwrap();
            added.retain(|id| !kept.contains(id.as_str()));
            for id in &added {
                sources.remove(id);
            }
            discard_series_caches(core, &added);
        }
        result
    })
}
/// Puts an import's series in the catalogue (replacing any of the same id, those added early among them) within the
/// session's limits, and keeps its archives' extractions.
fn finish_import(
    core: &App,
    imported: anyhow::Result<ingest::Imported>,
) -> ApiResult<ImportResult> {
    let mut imported = imported?;
    {
        let sources = core.sources.read().unwrap();
        let early = core.early.lock().unwrap();
        let provisional: HashSet<_> = early.added.iter().collect();
        for incoming in &mut imported.sources {
            let previous = sources.get(&incoming.info.id).filter(|s| {
                provisional.contains(&s.info.id)
                    && s.documents.len() == incoming.documents.len()
                    && s.documents
                        .iter()
                        .zip(&incoming.documents)
                        .all(|(a, b)| Arc::ptr_eq(a, b))
                    && s.frames.len() == incoming.frames.len()
                    && s.frames
                        .iter()
                        .zip(&incoming.frames)
                        .all(|(a, b)| a.index == b.index && Arc::ptr_eq(&a.source, &b.source))
            });
            let revision = previous.map_or_else(next_revision, |s| s.info.catalog_revision);
            Arc::make_mut(incoming).info.catalog_revision = revision;
        }
    }
    // The catalog's limits and the patient check, as the browser's session applies them (veacom_core::catalog).
    let costs = catalog::costs(&imported.sources)?;
    let mut result = ImportResult {
        series: imported.sources.iter().map(|s| s.info.clone()).collect(),
        warnings: imported.warnings.into(),
    };
    {
        let mut sources = core.sources.write().unwrap();
        if catalog::patient_conflict(&imported.sources, sources.values()) {
            result.warnings.push(catalog::conflict_note());
        }
        let mut catalog_bytes = core.catalog_bytes.lock().unwrap();
        if !catalog::fits(&sources, &catalog_bytes, &imported.sources, &costs) {
            return Err(ApiError(422, catalog::full_note()));
        }
        let mut replaced = Vec::new();
        for s in imported.sources {
            let revision = s.info.catalog_revision;
            catalog_bytes.insert(s.info.id.clone(), costs[&s.info.id]);
            if let Some(old) = sources.insert(s.info.id.clone(), s)
                && old.info.catalog_revision != revision
            {
                replaced.push(old.info.id.clone());
            }
        }
        discard_series_caches(core, &replaced);
    }
    core.archives.lock().unwrap().extend(imported.archives);
    core.disc_copies.lock().unwrap().extend(imported.discs);
    Ok(result)
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EarlyQuery {
    #[serde(default)]
    after: usize,
    #[serde(default)]
    request_id: String,
    /// Whether to give the series a disc's DICOMDIR lists as well.
    #[serde(default)]
    planned: bool,
    /// Whether to give how far each of those series is read (see `EarlyList::finished`).
    #[serde(default)]
    finished: bool,
    /// How many of the plan's pictures the reader has (see `EarlyList::previews`).
    #[serde(default)]
    previews_after: usize,
}
/// Written as import writes its series, so an early series and the final one compare field by field.
#[derive(Serialize)]
struct EarlyList {
    import: u64,
    series: Vec<model::Series>,
    /// The series the DICOMDIR of a disc being read lists, as they stand, when asked for (see ingest::Plan).
    #[serde(skip_serializing_if = "Option::is_none")]
    planned: Option<Vec<model::PlannedSeries>>,
    /// How many files of each of those series are read, in the plan's order, when asked for: the series once given,
    /// only this changes.
    #[serde(skip_serializing_if = "Option::is_none")]
    finished: Option<Vec<usize>>,
    /// Pictures for the plan's series, from the `previewsAfter`th on (see ingest::HandOver::Preview).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    previews: Vec<model::PlannedPreview>,
}
/// The series the import under way has handed over early, from the `after`th on (see ingest::import_with). A series
/// that came again since is given once, at the first of its places, as it came last.
fn early_series(core: &App, query: EarlyQuery) -> EarlyList {
    let early = core.early.lock().unwrap();
    let from = query.after.min(early.series.len());
    let current = query.request_id == early.request_id;
    let series = if current {
        let mut given = HashSet::new();
        early.series[from..]
            .iter()
            .filter(|series| given.insert(series.id.as_str()))
            .map(|series| (**series).clone())
            .collect()
    } else {
        Vec::new()
    };
    let planned = (early.plan.as_ref())
        .filter(|_| current && query.planned)
        .map(|plan| plan.series());
    let finished = (early.plan.as_ref())
        .filter(|_| current && query.finished)
        .map(|plan| plan.finished());
    let from = query.previews_after.min(early.previews.len());
    let previews = if current {
        let picture = |(planned, series): &(usize, Arc<SourceSeries>)| model::PlannedPreview {
            planned: *planned,
            series: series.info.clone(),
        };
        early.previews[from..].iter().map(picture).collect()
    } else {
        Vec::new()
    };
    EarlyList {
        import: early.import,
        series,
        planned,
        finished,
        previews,
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PrioritiseQuery {
    request_id: String,
    /// The series' place in the plan of the disc being read.
    planned: usize,
}
/// Has the import under way read the files of one of its disc's series next (ingest::Plan::want): the series the viewer
/// opened, which it then hands over as far as it is read.
fn prioritise_import(core: &App, query: PrioritiseQuery) -> Value {
    let early = core.early.lock().unwrap();
    let current = query.request_id == early.request_id;
    let wanted = current
        && early
            .plan
            .as_ref()
            .is_some_and(|plan| plan.want(query.planned));
    json!({ "wanted": wanted })
}
#[derive(Deserialize)]
struct RemoveRequest {
    ids: Vec<String>,
}
/// Series taken off the viewer's list: their catalog entries and decoded volumes go, which frees
/// the session's catalog limit too. Once the list is empty the extracted archives go as well,
/// since nothing reads from them any more. Serialised with imports by the jobs queue.
fn remove_series(core: &App, cancelled: &AtomicBool, request: RemoveRequest) -> ApiResult<Value> {
    if request.ids.len() > ingest::MAX_FILES {
        return Err(ApiError(
            400,
            "Too many series in one request".to_string().into(),
        ));
    }
    let _turn = core.jobs.turn(cancelled)?;
    let mut removed = 0usize;
    let remaining = {
        let mut sources = core.sources.write().unwrap();
        let mut catalog = core.catalog_bytes.lock().unwrap();
        for id in &request.ids {
            if sources.remove(id).is_some() {
                removed += 1;
            }
            catalog.remove(id);
        }
        discard_series_caches(core, &request.ids);
        if sources.is_empty() {
            core.meshes.lock().unwrap().clear();
        }
        sources.len()
    };
    if remaining == 0 {
        core.archives.lock().unwrap().clear();
        core.disc_copies.lock().unwrap().clear();
    }
    Ok(json!({"removed": removed, "remaining": remaining}))
}
/// Called under the catalogue write lock so pixels and derived handles expire with their source.
fn discard_series_caches(core: &App, ids: &[String]) {
    if ids.is_empty() {
        return;
    }
    let mut cache = core.cache.lock().unwrap();
    for id in ids {
        cache.remove(id);
    }
    drop(cache);
    core.meshes.lock().unwrap().release_series(ids);
}
fn load_volume(
    core: &App,
    id: &str,
    warming: bool,
    cancelled: &AtomicBool,
) -> ApiResult<(Arc<PixelBuffer>, Arc<SourceSeries>)> {
    load_volume_if(core, id, warming, cancelled, |_| Ok(()))
}

fn load_volume_if(
    core: &App,
    id: &str,
    warming: bool,
    cancelled: &AtomicBool,
    validate: impl Fn(&SourceSeries) -> ApiResult<()>,
) -> ApiResult<(Arc<PixelBuffer>, Arc<SourceSeries>)> {
    // Replacement and removal hold the catalogue write lock until the old pixels are evicted.
    let cached = || -> ApiResult<_> {
        let sources = core.sources.read().unwrap();
        let series = sources.get(id).cloned().ok_or_else(not_found)?;
        validate(&series)?;
        let volume = core.cache.lock().unwrap().get(id);
        Ok((volume, series))
    };
    if let (Some(volume), series) = cached()? {
        return Ok((volume, series));
    }
    let turn = core.jobs.turn(cancelled)?;
    progress::check()?;
    // An import can replace the source while we wait. Validate the current source before decoding it.
    let (volume, series) = cached()?;
    if let Some(volume) = volume {
        return Ok((volume, series));
    }
    progress::begin("decode", series.frames.len());
    let decoded = turn.job(|| decode::decode_volume(&series));
    let volume = Arc::new(decoded?);
    // A request main gave up while it decoded is not answered, and its volume is not kept, as a dropped HTTP request's
    // was not.
    if cancelled.load(Ordering::Acquire) {
        return Err(abandoned());
    }
    // Stored while this job still holds the turn, so a request waiting on it finds the volume.
    let mut cache = core.cache.lock().unwrap();
    if warming {
        cache.hand_off(id.to_string(), volume.clone());
    } else {
        cache.put(id.to_string(), volume.clone());
    }
    Ok((volume, series))
}
/// Pixels sent from the buffer the volume cache shares, without a copy.
fn pixel_reply(pixels: Arc<PixelBuffer>, components: u8) -> Reply {
    Reply {
        status: 200,
        headers: vec![
            ("content-type", "application/octet-stream".into()),
            ("cache-control", "no-store".into()),
            ("x-pixel-type", pixels.type_name().into()),
            ("x-components", components.to_string()),
        ],
        body: Box::new(Volume(pixels)),
    }
}
fn volume(core: &App, cancelled: &AtomicBool, id: &str, revision: Option<u64>) -> ApiResult<Reply> {
    let (pixels, series) = load_volume(core, id, false, cancelled)?;
    check_revision(&series, revision)?;
    Ok(pixel_reply(pixels, series.info.components))
}
// Decodes a series into the volume cache in the background; the viewer's own volume request then finds it
// ready, or waits for this decode instead of starting another.
fn warm_volume(core: &App, request: &pipe::Request, id: String) -> ApiResult<Reply> {
    source(core, &id)?;
    let core = core.clone();
    if !request.warm(move || {
        let _ = load_volume(&core, &id, true, &KEPT);
    }) {
        return Err(ApiError(503, "Imaging engine is busy".into()));
    }
    Ok(Reply::json(202, &json!({ "warming": true })))
}
/// A series of the catalogue, or a picture of a series that the import under way is still reading (see
/// EarlyImport::previews), whose one frame its card shows.
fn frame_source(core: &App, id: &str) -> ApiResult<Arc<SourceSeries>> {
    source(core, id).or_else(|missing| {
        let early = core.early.lock().unwrap();
        let picture = early
            .previews
            .iter()
            .find(|(_, series)| series.info.id == id);
        picture.map(|(_, series)| series.clone()).ok_or(missing)
    })
}
/// Longer than any identifier a readable file gives an image: a DICOM UID has at most 64 characters.
const MAX_HEADER_VALUE: usize = 1024;
/// A header value main's Headers accepts: visible ASCII and tabs, as HTTP allowed, and short enough that the reply's
/// head stays within what main reads (MAX_HEAD in pipe.rs).
fn header_value(value: &str) -> bool {
    value.len() <= MAX_HEADER_VALUE
        && value
            .bytes()
            .all(|b| (0x20..0x7f).contains(&b) || b == b'\t')
}
fn frame(
    core: &App,
    cancelled: &AtomicBool,
    id: &str,
    index: usize,
    revision: Option<u64>,
) -> ApiResult<Reply> {
    let series = frame_source(core, id)?;
    check_revision(&series, revision)?;
    let components = series.info.components;
    if index >= series.frames.len() {
        return Err(ApiError(404, "Frame index is out of bounds".into()));
    }
    let _turn = core.frames.turn(cancelled)?;
    if progress::is_stopping() {
        return Err(ApiError(
            503,
            note!("core.stopping", "Native core is shutting down"),
        ));
    }
    // As the catalogue has the series now: an import may have replaced it while this request waited.
    let series = frame_source(core, id)?;
    check_revision(&series, revision)?;
    if index >= series.frames.len() {
        return Err(ApiError(404, "Frame index is out of bounds".into()));
    }
    let metadata = series.frames[index].metadata.clone();
    // Each decode reads the whole file. Paging cancels requests by the dozen; holding the turn until the decode ends
    // keeps one decode at a time instead of one beside every cancelled one.
    let pixels = decode::decode_frame(&series, index)?;
    let mut reply = pixel_reply(Arc::new(pixels), components);
    reply
        .headers
        .push(("x-source-frame-index", index.to_string()));
    if !metadata.sop_instance_uid.is_empty() {
        if !header_value(&metadata.sop_instance_uid) {
            return Err(ApiError(422, "Invalid source frame identifier".into()));
        }
        reply
            .headers
            .push(("x-sop-instance-uid", metadata.sop_instance_uid.clone()));
    }
    if let Some(number) = metadata.source_frame_number {
        reply
            .headers
            .push(("x-source-frame-number", number.to_string()));
    }
    Ok(reply)
}
#[derive(Deserialize)]
struct TagsQuery {
    id: String,
    revision: Option<u64>,
    frame: Option<usize>,
}
/// The tags of the file holding frame `frame` of the series (the slice shown), or of its first frame.
fn series_tags(core: &App, query: TagsQuery) -> ApiResult<Value> {
    let series = source(core, &query.id)?;
    check_revision(&series, query.revision)?;
    if let Some(file) = series.documents.first() {
        return Ok(
            serde_json::to_value(tags::read_source_tags(file.open()?, &file.path)?).unwrap(),
        );
    }
    let frame = &series.frames[query
        .frame
        .filter(|n| *n < series.frames.len())
        .unwrap_or(0)];
    if frame.ordinary_image {
        return Ok(json!([]));
    }
    Ok(serde_json::to_value(tags::read_source_tags(
        frame.source.open()?,
        &frame.source.path,
    )?)
    .unwrap())
}
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum SampleOperation {
    SourceRegion(sampling::Region),
    Window(window::Window),
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SampleRequest {
    id: String,
    source_revision: u64,
    operation: SampleOperation,
}

fn sample_series(core: &App, cancelled: &AtomicBool, request: SampleRequest) -> ApiResult<Value> {
    let _sample = core.samples.turn(cancelled)?;
    let series = source(core, &request.id)?;
    let changed = || ApiError(409, "Source series changed".into());
    if series.info.source_revision != request.source_revision {
        return Err(changed());
    }
    let frame = match &request.operation {
        SampleOperation::SourceRegion(region) => {
            if region.points.len() > 10_000 {
                return Err(ApiError(400, "Too many region points".into()));
            }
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
    let pixels = if let Some(index) = frame {
        let _frame = core.frames.turn(cancelled)?;
        Arc::new(decode::decode_frame(&series, index)?)
    } else {
        let (pixels, loaded) = load_volume(core, &request.id, false, cancelled)?;
        if loaded.info.source_revision != request.source_revision {
            return Err(changed());
        }
        pixels
    };
    let result = match &request.operation {
        SampleOperation::SourceRegion(region) => {
            serde_json::to_value(sampling::region(&series, &pixels, region)?).unwrap()
        }
        SampleOperation::Window(window) => window::calculate(&series, &pixels, window)?,
    };
    if source(core, &request.id)?.info.source_revision != request.source_revision {
        return Err(changed());
    }
    Ok(result)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MeasureRequest {
    series_id: String,
    points: Vec<[f64; 3]>,
    kind: String,
    #[serde(default)]
    plane: Option<measure::Plane>,
}
fn measure_series(core: &App, cancelled: &AtomicBool, request: MeasureRequest) -> ApiResult<Value> {
    if request.points.len() > 10_000 {
        return Err(ApiError(400, "Too many measurement points".into()));
    }
    let (pixels, series) = if matches!(
        request.kind.as_str(),
        "length" | "line" | "distance" | "polyline" | "angle" | "cobb"
    ) {
        (
            Arc::new(PixelBuffer::U8(Vec::new())),
            source(core, &request.series_id)?,
        )
    } else {
        load_volume(core, &request.series_id, false, cancelled)?
    };
    Ok(measure::measure_with_plane(
        &series,
        &pixels,
        &request.points,
        &request.kind,
        request.plane.as_ref(),
    )?)
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegisterRequest {
    fixed_id: String,
    moving_id: String,
    fixed_revision: u64,
    moving_revision: u64,
}
/// The research cochlea measurement on the inner-ear outline the app's model drew (veacom_core::cochlea): a request it
/// cannot take is 400, an outline it finds no cochlea in 422.
fn measure_cochlea(
    request: veacom_core::cochlea::MeasureRequest,
) -> ApiResult<veacom_core::cochlea::SceneInputs> {
    use veacom_core::cochlea::{MeasureError, measure_request};
    measure_request(&request).map_err(|error| match error {
        MeasureError::Invalid(reason) => {
            ApiError(400, format!("Invalid cochlea request: {reason}").into())
        }
        MeasureError::Failed(reason) => {
            ApiError(422, format!("No cochlea measured: {reason}").into())
        }
    })
}

fn mesh_err(error: veacom_core::mesh::MeshError) -> ApiError {
    use veacom_core::mesh::MeshError;
    match error {
        MeshError::Invalid(reason) => {
            ApiError(400, format!("Invalid mesh request: {reason}").into())
        }
        MeshError::Failed(reason) => {
            ApiError(422, format!("Mesh operation failed: {reason}").into())
        }
        MeshError::NotFound(reason) => ApiError(404, reason.into()),
    }
}

/// Frames `{meta_json, binary_payload}` as `[u32 meta_len_le][meta_json][binary_payload]` in one binary reply.
fn framed_mesh_reply(meta: &impl Serialize, payload: Vec<u8>) -> ApiResult<Reply> {
    let meta_bytes = serde_json::to_vec(meta)
        .map_err(|e| ApiError(500, format!("Mesh reply encode: {e}").into()))?;
    let mut body = Vec::with_capacity(4 + meta_bytes.len() + payload.len());
    body.extend_from_slice(&(meta_bytes.len() as u32).to_le_bytes());
    body.extend_from_slice(&meta_bytes);
    body.extend_from_slice(&payload);
    Ok(Reply {
        status: 200,
        headers: vec![("content-type", "application/octet-stream".into())],
        body: Box::new(body),
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SeriesMeshExtractRequest {
    series_id: String,
    #[serde(default)]
    source_revision: Option<u64>,
    #[serde(default)]
    catalog_revision: Option<u64>,
    #[serde(flatten)]
    options: veacom_core::mesh::service::MeshExtractOptions,
}

fn mesh_extract_series(
    core: &App,
    cancelled: &AtomicBool,
    request: SeriesMeshExtractRequest,
) -> ApiResult<Reply> {
    let (pixels, series) = load_volume_if(core, &request.series_id, false, cancelled, |series| {
        check_revision(series, request.catalog_revision)?;
        if let Some(expected_rev) = request.source_revision
            && series.info.source_revision != expected_rev
        {
            return Err(ApiError(409, "Source series changed".into()));
        }
        veacom_core::mesh::VolumeGrid::validate_source(series).map_err(mesh_err)
    })?;
    let grid =
        veacom_core::mesh::VolumeGrid::from_series_pixels(&pixels, &series).map_err(mesh_err)?;
    let mut store = mesh_store_for_source(core, &series)?;
    let (meta, payload) = veacom_core::mesh::service::extract_from_volume_grid(
        &mut store,
        &grid,
        Some(request.series_id),
        &request.options,
    )
    .map_err(mesh_err)?;
    framed_mesh_reply(&meta, payload)
}

// Acquire the store under the catalogue lock so a replacement cannot publish between the revision
// check and extraction. A replacement or removal then waits to discard all resulting handles.
fn mesh_store_for_source<'a>(
    core: &'a App,
    series: &SourceSeries,
) -> ApiResult<std::sync::MutexGuard<'a, veacom_core::mesh::SurgicalMeshStore>> {
    let sources = core.sources.read().unwrap();
    let current = sources.get(&series.info.id).ok_or_else(not_found)?;
    check_revision(current, Some(series.info.catalog_revision))?;
    Ok(core.meshes.lock().unwrap())
}

fn mesh_extract_raw(
    core: &App,
    request: veacom_core::mesh::service::MeshExtractRawRequest,
    raw_bytes: &[u8],
) -> ApiResult<Reply> {
    let mut store = core.meshes.lock().unwrap();
    let (meta, payload) =
        veacom_core::mesh::service::extract_from_raw_bytes(&mut store, &request, raw_bytes)
            .map_err(mesh_err)?;
    framed_mesh_reply(&meta, payload)
}

fn mesh_smooth_decimate(
    core: &App,
    request: veacom_core::mesh::service::MeshSmoothDecimateRequest,
) -> ApiResult<Reply> {
    let mut store = core.meshes.lock().unwrap();
    let (meta, payload) = veacom_core::mesh::service::smooth_decimate_handle(&mut store, &request)
        .map_err(mesh_err)?;
    framed_mesh_reply(&meta, payload)
}

fn mesh_split(
    core: &App,
    request: veacom_core::mesh::service::MeshSplitRequest,
) -> ApiResult<Reply> {
    let mut store = core.meshes.lock().unwrap();
    let (meta, payload) =
        veacom_core::mesh::service::split_plane_handle(&mut store, &request).map_err(mesh_err)?;
    framed_mesh_reply(&meta, payload)
}

fn mesh_centerline(
    core: &App,
    request: veacom_core::mesh::service::MeshCenterlineRequest,
) -> ApiResult<veacom_core::mesh::centerline::CanalCenterline> {
    let mut store = core.meshes.lock().unwrap();
    veacom_core::mesh::service::centerline_handle(&mut store, &request).map_err(mesh_err)
}

fn mesh_sdf(
    core: &App,
    request: veacom_core::mesh::service::MeshSdfRequest,
) -> ApiResult<veacom_core::mesh::service::SdfBatchReply> {
    let mut store = core.meshes.lock().unwrap();
    veacom_core::mesh::service::sdf_query_handle(&mut store, &request).map_err(mesh_err)
}

fn mesh_stl(core: &App, request: veacom_core::mesh::service::MeshStlRequest) -> ApiResult<Reply> {
    let mut store = core.meshes.lock().unwrap();
    let bytes =
        veacom_core::mesh::service::stl_export_handle(&mut store, &request).map_err(mesh_err)?;
    Ok(Reply {
        status: 200,
        headers: vec![("content-type", "application/octet-stream".into())],
        body: Box::new(bytes),
    })
}

fn mesh_release(
    core: &App,
    request: veacom_core::mesh::service::MeshReleaseRequest,
) -> veacom_core::mesh::service::ReleaseReply {
    let mut store = core.meshes.lock().unwrap();
    veacom_core::mesh::service::release_handles(&mut store, &request)
}
/// Lays the moving series over the fixed one (registration.rs): both volumes are decoded as `volume` decodes them, and
/// neither is changed. A series an import replaced meanwhile is refused, as `sample` refuses it.
fn register_series(
    core: &App,
    cancelled: &AtomicBool,
    request: RegisterRequest,
) -> ApiResult<registration::Registration> {
    let changed = || ApiError(409, "Source series changed".into());
    let current = |id: &str, revision: u64| -> ApiResult<Arc<SourceSeries>> {
        let series = source(core, id)?;
        if series.info.source_revision != revision {
            return Err(changed());
        }
        Ok(series)
    };
    let fixed_source = current(&request.fixed_id, request.fixed_revision)?;
    let moving_source = current(&request.moving_id, request.moving_revision)?;
    registration::check_pair(&fixed_source, &moving_source)?;
    let (fixed, fixed_series) = load_volume(core, &request.fixed_id, false, cancelled)?;
    let (moving, moving_series) = load_volume(core, &request.moving_id, false, cancelled)?;
    if fixed_series.info.source_revision != request.fixed_revision
        || moving_series.info.source_revision != request.moving_revision
    {
        return Err(changed());
    }
    let result = registration::register(
        (&*fixed_series, &*fixed),
        (&*moving_series, &*moving),
        cancelled,
    );
    if cancelled.load(Ordering::Acquire) {
        return Err(abandoned());
    }
    let result = result?;
    let sources = core.sources.read().unwrap();
    for (id, revision) in [
        (&request.fixed_id, request.fixed_revision),
        (&request.moving_id, request.moving_revision),
    ] {
        if sources.get(id).map(|series| series.info.source_revision) != Some(revision) {
            return Err(changed());
        }
    }
    Ok(result)
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportRequest {
    #[serde(default)]
    reviewed_revisions: BTreeMap<String, u64>,
    #[serde(default)]
    series_id: Option<String>,
    #[serde(default)]
    series_ids: Vec<String>,
    /// The current slice alone: that frame of the one series asked for.
    #[serde(default)]
    frame: Option<usize>,
    #[serde(flatten)]
    options: export::ExportOptions,
}
fn export_series(core: &App, call: &pipe::Request, mut request: ExportRequest) -> ApiResult<Value> {
    request.options.cancelled = request
        .options
        .operation
        .as_deref()
        .and_then(|id| call.export_flag(id));
    request.options.check()?;
    let files = export_files(core, &request, true)?;
    Ok(serde_json::to_value(export::export_indexed(&files, &request.options)?).unwrap())
}
/// How big a ZIP export would come out and how long it would take, from a few of its files really compressed.
fn estimate_export(core: &App, request: ExportRequest) -> ApiResult<Value> {
    let files = export_files(core, &request, false)?;
    let result = export::estimate_indexed(&files, &request.options)?;
    Ok(serde_json::to_value(result).unwrap())
}
/// The source files of the series (or the one slice) an export asks for.
fn export_files(
    core: &App,
    request: &ExportRequest,
    writing: bool,
) -> ApiResult<Vec<Arc<source_file::SourceFile>>> {
    let mut ids = request.series_ids.clone();
    if let Some(id) = &request.series_id {
        ids.push(id.clone());
    }
    ids.sort();
    ids.dedup();
    if ids.is_empty() {
        return Err(ApiError(
            400,
            note!("export.noSeries", "Select at least one series to export"),
        ));
    }
    if request.frame.is_some() && ids.len() != 1 {
        return Err(ApiError(
            400,
            "Select exactly one series for current-slice export.".into(),
        ));
    }
    let mut files = Vec::new();
    for id in ids {
        let series = source(core, &id)?;
        if writing && request.options.full && request.options.anonymize {
            let revision = request.reviewed_revisions.get(&id).ok_or_else(|| ApiError(409,
                note!("export.pixelReview", "Review the selected images for identifying text before a full cleanup export.")))?;
            check_revision(&series, Some(*revision))?;
        }
        if series.frames.iter().any(|f| f.ordinary_image) {
            return Err(ApiError(
                422,
                note!(
                    "export.ordinaryImages",
                    "Ordinary images cannot be exported as original DICOM"
                ),
            ));
        }
        match request.frame {
            Some(index) => {
                let frame = series.frames.get(index).ok_or_else(|| {
                    ApiError(
                        422,
                        note!(
                            "export.sourceFrame",
                            "No acquired DICOM frame at this index"
                        ),
                    )
                })?;
                if frame.metadata.source_frame_number.is_some() {
                    return Err(ApiError(
                        422,
                        note!(
                            "export.multiframeSlice",
                            "This slice belongs to a multiframe DICOM. Choose the whole series or export this slice as an image."
                        ),
                    ));
                }
                files.push(frame.source.clone());
            }
            None => {
                files.extend(series.frames.iter().map(|frame| frame.source.clone()));
                files.extend(series.documents.iter().cloned());
            }
        }
    }
    if files.is_empty() {
        return Err(ApiError(
            400,
            note!("export.noSeries", "Select at least one series to export"),
        ));
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    files.dedup_by(|a, b| a.path == b.path && a.same_contents(b));
    Ok(files)
}
fn new_core(cache_limit: usize) -> App {
    Arc::new(Core {
        sources: RwLock::new(BTreeMap::new()),
        catalog_bytes: Mutex::new(BTreeMap::new()),
        cache: Mutex::new(Cache {
            entries: VecDeque::new(),
            bytes: 0,
            limit: cache_limit,
            handoff: None,
        }),
        meshes: Mutex::new(veacom_core::mesh::SurgicalMeshStore::default()),
        archives: Mutex::new(Vec::new()),
        disc_copies: Mutex::new(Vec::new()),
        jobs: Queue::new(),
        frames: Queue::new(),
        samples: Queue::new(),
        early: Mutex::new(EarlyImport::default()),
    })
}
/// Runs the engine below the priority of the app that started it. Decoding a study takes every core at once; at the
/// app's own priority it holds back the study's first picture, which the page, the GPU process and main need the
/// processor for at that moment (native/README.md has the measurement). The system gives a lower-priority process
/// the time the others leave: a study opened and left alone showed no measurable change in its loading time.
///
/// Called before any thread is started: on Linux a thread keeps the priority of the thread that started it, and a
/// later change reaches only the one thread it names. A failure is not reported: it leaves the engine at the app's
/// priority, where it still works, and tools/check-engine-pipe.cjs fails when the priority is not lowered.
fn run_below_the_app() {
    // 10 is what the `nice` command adds when it is given no number.
    #[cfg(unix)]
    // SAFETY: nice only changes this process's scheduling priority.
    unsafe {
        libc::nice(10);
    }
    #[cfg(windows)]
    // SAFETY: the pseudo-handle of this process is always valid, and the calls only read and change its scheduling
    // priority.
    unsafe {
        use windows_sys::Win32::System::Threading::{
            BELOW_NORMAL_PRIORITY_CLASS, GetCurrentProcess, GetPriorityClass, IDLE_PRIORITY_CLASS,
            NORMAL_PRIORITY_CLASS, SetPriorityClass,
        };
        // One class below the one the engine was started in. That is the app's class at normal and below; under an
        // app above normal Windows starts the engine at normal, which is below the app already.
        let lower = match GetPriorityClass(GetCurrentProcess()) {
            NORMAL_PRIORITY_CLASS => BELOW_NORMAL_PRIORITY_CLASS,
            BELOW_NORMAL_PRIORITY_CLASS => IDLE_PRIORITY_CLASS,
            _ => return,
        };
        SetPriorityClass(GetCurrentProcess(), lower);
    }
}

fn main() -> anyhow::Result<()> {
    // First: the pipes are the protocol from here on, and a print to fd 1 must not reach main.
    let (input, output) = pipe::stdio()?;
    run_below_the_app();
    if let Err(error) = archive_temp::cleanup_stale() {
        eprintln!("Archive cleanup could not complete: {error}");
    }
    let limit = std::env::var("VEACOM_CACHE_MIB")
        .ok()
        .and_then(|x| x.parse::<usize>().ok())
        .unwrap_or(256)
        .clamp(64, 2048)
        * 1024
        * 1024;
    let core = new_core(limit);
    let (serving, waking) = (core.clone(), core.clone());
    let mut server = pipe::Server::start(
        input,
        output,
        move |request| handle(&serving, request),
        move || {
            wake_cancelled(&waking);
            pictures::wake_poll();
        },
    )?;
    // Until the shutdown request, or main closing stdin (it quit or crashed): an engine without its app exits.
    server.wait_for_stop();
    progress::shutdown();
    pictures::stop();
    server.drain();
    core.sources.write().unwrap().clear();
    core.catalog_bytes.lock().unwrap().clear();
    core.cache.lock().unwrap().clear();
    core.archives.lock().unwrap().clear();
    core.disc_copies.lock().unwrap().clear();
    server.finish(Duration::from_secs(1));
    Ok(())
}

#[cfg(test)]
mod cache_tests {
    use super::*;

    fn volume(values: usize) -> Arc<PixelBuffer> {
        Arc::new(PixelBuffer::U16(vec![0; values]))
    }

    #[test]
    fn a_warmed_volume_too_large_to_cache_is_handed_to_one_request() {
        let mut cache = Cache {
            entries: VecDeque::new(),
            bytes: 0,
            limit: 64,
            handoff: None,
        };
        let large = volume(64);
        cache.hand_off("large".into(), large.clone());
        assert_eq!(cache.bytes, 0);
        assert!(Arc::ptr_eq(&cache.get("large").unwrap(), &large));
        assert!(cache.get("large").is_none());
        // One that fits stays cached as before, and repeated requests find it.
        cache.hand_off("small".into(), volume(8));
        assert!(cache.get("small").is_some() && cache.get("small").is_some());
        // A re-import drops a pending hand-off, as it drops cached pixels.
        cache.hand_off("large".into(), large);
        cache.remove("large");
        assert!(cache.get("large").is_none());
        cache.hand_off("large".into(), volume(64));
        cache.clear();
        assert!(cache.get("large").is_none() && cache.get("small").is_none());
    }

    #[test]
    fn an_rgb_picture_with_spare_capacity_obeys_the_cache_limit() {
        let mut rgba = vec![0; 64];
        rgba.truncate(48);
        let picture = Arc::new(PixelBuffer::U8(rgba));
        let mut cache = Cache {
            entries: VecDeque::new(),
            bytes: 0,
            limit: 64,
            handoff: None,
        };
        cache.put("picture".into(), picture.clone());
        assert_eq!(cache.bytes, 64);
        cache.put("small".into(), volume(4));
        assert!(cache.get("picture").is_none());
        cache.limit = 56;
        cache.put("picture".into(), picture.clone());
        assert!(cache.get("picture").is_none());
        assert!(cache.get("small").is_some());
        cache.hand_off("picture".into(), picture);
        assert!(cache.get("picture").is_some());
        assert!(cache.get("picture").is_none());
        assert!(cache.get("small").is_some());
    }

    #[test]
    fn a_warmed_volume_too_large_to_cache_leaves_the_cached_ones_alone() {
        let mut cache = Cache {
            entries: VecDeque::new(),
            bytes: 0,
            limit: 64,
            handoff: None,
        };
        cache.put("small".into(), volume(8));
        cache.hand_off("large".into(), volume(64));
        assert!(
            cache.get("small").is_some(),
            "pre-loading another series does not empty the cache"
        );
        assert!(cache.get("large").is_some());
    }
}

#[cfg(test)]
#[allow(
    clippy::disallowed_methods,
    reason = "a test plays the part of the pipe workers with its own threads"
)]
mod job_tests {
    use super::*;
    use dicom_core::{DataElement, PrimitiveValue, Tag, VR};
    use dicom_object::{FileMetaTableBuilder, InMemDicomObject};
    use std::{sync::mpsc, thread, time::Duration};

    /// The progress record is one per process: the tests that start jobs take turns.
    static PROGRESS: Mutex<()> = Mutex::new(());
    pub(super) fn progress_lock() -> std::sync::MutexGuard<'static, ()> {
        PROGRESS.lock().unwrap_or_else(|e| e.into_inner())
    }
    pub(super) fn slice(directory: &std::path::Path, name: &str, value: u16) -> String {
        write_slice(directory, name, value)
    }

    /// A synthetic 2 × 2 MR slice of `value`, in the one series every call shares.
    fn write_slice(directory: &std::path::Path, name: &str, value: u16) -> String {
        let instance = format!("2.25.{value}");
        let mut slice = InMemDicomObject::from_element_iter([
            DataElement::new(Tag(0x0008, 0x0016), VR::UI, "1.2.840.10008.5.1.4.1.1.4"),
            DataElement::new(Tag(0x0008, 0x0018), VR::UI, instance.as_str()),
            DataElement::new(Tag(0x0008, 0x0060), VR::CS, "MR"),
            DataElement::new(Tag(0x0010, 0x0010), VR::PN, "SYNTHETIC"),
            DataElement::new(Tag(0x0020, 0x000d), VR::UI, "2.25.1"),
            DataElement::new(Tag(0x0020, 0x000e), VR::UI, "2.25.2"),
            DataElement::new(Tag(0x0020, 0x0052), VR::UI, "2.25.3"),
            DataElement::new(Tag(0x0020, 0x0032), VR::DS, "0\\0\\0"),
            DataElement::new(Tag(0x0020, 0x0037), VR::DS, "1\\0\\0\\0\\1\\0"),
            DataElement::new(Tag(0x0028, 0x0004), VR::CS, "MONOCHROME2"),
            DataElement::new(Tag(0x0028, 0x0030), VR::DS, "1\\1"),
            DataElement::new(Tag(0x0018, 0x0050), VR::DS, "1"),
        ]);
        for (tag, number) in [
            (Tag(0x0028, 0x0010), 2u16),
            (Tag(0x0028, 0x0011), 2),
            (Tag(0x0028, 0x0002), 1),
            (Tag(0x0028, 0x0100), 16),
            (Tag(0x0028, 0x0101), 16),
            (Tag(0x0028, 0x0102), 15),
            (Tag(0x0028, 0x0103), 0),
        ] {
            slice.put(DataElement::new(tag, VR::US, PrimitiveValue::from(number)));
        }
        slice.put(DataElement::new(
            Tag(0x7fe0, 0x0010),
            VR::OW,
            PrimitiveValue::U16(vec![value; 4].into()),
        ));
        let path = directory.join(name);
        slice
            .with_meta(
                FileMetaTableBuilder::new()
                    .media_storage_sop_class_uid("1.2.840.10008.5.1.4.1.1.4")
                    .media_storage_sop_instance_uid(instance.as_str())
                    .transfer_syntax("1.2.840.10008.1.2.1"),
            )
            .unwrap()
            .write_to_file(&path)
            .unwrap();
        path.to_string_lossy().into_owned()
    }
    fn import_one(path: String) -> Arc<SourceSeries> {
        ingest::import(&[path]).ok().unwrap().sources.remove(0)
    }
    fn core() -> App {
        new_core(1 << 20)
    }
    fn values(pixels: &PixelBuffer) -> Vec<f64> {
        match pixels {
            PixelBuffer::I16(v) => v.iter().map(|&x| x as f64).collect(),
            PixelBuffer::U16(v) => v.iter().map(|&x| x as f64).collect(),
            PixelBuffer::U8(v) => v.iter().map(|&x| x as f64).collect(),
            PixelBuffer::F32(v) => v.iter().map(|&x| x as f64).collect(),
            PixelBuffer::F64(v) => v.clone(),
        }
    }

    #[test]
    fn dicomdir_import_reads_only_the_indexed_files_inside_the_selected_media() {
        let source = crate::test_dir::tempdir().unwrap();
        let out = crate::test_dir::tempdir().unwrap();
        let selected = write_slice(source.path(), "approved.dcm", 11);
        let opts =
            serde_json::from_value(json!({"directory":out.path(), "dicomdir":true})).unwrap();
        let media = export::export_series(&[selected.into()], &opts).unwrap();
        let root = std::path::Path::new(&media.directory);
        write_slice(root, "unreferenced.dcm", 22);
        let index = root.join("DICOMDIR");
        let imported = ingest::import(&[index.to_string_lossy().into_owned()]).unwrap();
        let uids: Vec<_> = imported
            .sources
            .iter()
            .flat_map(|s| &s.frames)
            .map(|f| f.sop_uid.as_str())
            .collect();
        assert_eq!(uids, ["2.25.11"]);

        let referenced = root.join("DICOM/IM000001");
        let original = std::fs::read(&referenced).unwrap();
        std::fs::copy(root.join("unreferenced.dcm"), &referenced).unwrap();
        assert!(ingest::import(&[index.to_string_lossy().into_owned()]).is_err());
        std::fs::write(&referenced, original).unwrap();
        #[cfg(unix)]
        {
            let target = root.join("DICOM/IM000001");
            std::fs::remove_file(&target).unwrap();
            std::os::unix::fs::symlink(root.join("unreferenced.dcm"), &target).unwrap();
            assert!(ingest::import(&[index.to_string_lossy().into_owned()]).is_err());
        }

        let mut obj = dicom_object::open_file(&index).unwrap();
        obj.update_value(Tag(0x0004, 0x1220), |sequence| {
            let record = sequence
                .items_mut()
                .unwrap()
                .iter_mut()
                .find(|r| r.get(Tag(0x0004, 0x1500)).is_some())
                .unwrap();
            record.put_str(Tag(0x0004, 0x1500), VR::CS, "..\\PRIVATE");
        });
        obj.write_to_file(&index).unwrap();
        assert!(ingest::import(&[index.to_string_lossy().into_owned()]).is_err());
        std::fs::write(&index, b"not a directory index").unwrap();
        assert!(ingest::import(&[index.to_string_lossy().into_owned()]).is_err());
        std::fs::remove_file(&index).unwrap();
        std::fs::create_dir(&index).unwrap();
        assert!(ingest::import(&[index.to_string_lossy().into_owned()]).is_err());
        write_slice(&index, "inside.dcm", 33);
        let imported = ingest::import(&[index.to_string_lossy().into_owned()]).unwrap();
        assert_eq!(imported.sources[0].frames.len(), 1);
        assert_eq!(imported.sources[0].frames[0].sop_uid, "2.25.33");
    }

    /// Whether `queue` gives a turn within `wait` (and gives it back at once).
    fn free_within(queue: &Queue, wait: Duration) -> bool {
        let cancelled = AtomicBool::new(false);
        thread::scope(|scope| {
            let waiting = scope.spawn(|| queue.turn(&cancelled).is_ok());
            if pipe::eventually(wait, || waiting.is_finished()) {
                return waiting.join().unwrap();
            }
            cancelled.store(true, Ordering::Release);
            queue.wake();
            assert!(!waiting.join().unwrap(), "a cancelled wait gets no turn");
            false
        })
    }

    #[test]
    fn a_job_whose_request_is_cancelled_still_ends_and_then_lets_the_next_job_run() {
        let _turn = PROGRESS.lock().unwrap_or_else(|e| e.into_inner());
        let jobs = Arc::new(Queue::new());
        let cancelled = Arc::new(AtomicBool::new(false));
        let (started, running) = mpsc::channel::<()>();
        let (release, wait) = mpsc::channel::<()>();
        let request = thread::spawn({
            let (jobs, cancelled) = (jobs.clone(), cancelled.clone());
            move || {
                let turn = jobs.turn(&cancelled).ok().expect("a turn");
                progress::begin("import", 0);
                turn.job(|| {
                    started.send(()).unwrap();
                    wait.recv().unwrap();
                });
            }
        });
        running.recv().unwrap();
        // Main gives up (the app reloads its page): the request is cancelled while its work runs on.
        cancelled.store(true, Ordering::Release);
        jobs.wake();
        assert!(
            !free_within(&jobs, Duration::from_millis(100)),
            "the work keeps the queue's turn"
        );
        release.send(()).unwrap();
        request.join().unwrap();
        assert!(
            free_within(&jobs, Duration::from_secs(10)),
            "the turn is given back when the work ends"
        );
        // Finished, so a cancel finds nothing to stop and cannot fail the next job before it begins.
        assert_eq!(progress::snapshot()["running"], json!(false));
        progress::check().unwrap();
    }

    #[test]
    fn a_request_cancelled_while_it_waits_leaves_the_line_and_the_rest_keep_their_order() {
        let frames = Arc::new(Queue::new());
        let holder = frames.turn(&KEPT).ok().unwrap();
        let (served, order) = mpsc::channel();
        let cancelled: Vec<_> = (0..4).map(|_| Arc::new(AtomicBool::new(false))).collect();
        let mut waiting = Vec::new();
        for (index, flag) in cancelled.iter().enumerate() {
            let (queue, flag, served) = (frames.clone(), flag.clone(), served.clone());
            waiting.push(thread::spawn(move || {
                let turn = queue.turn(&flag);
                served.send((index, turn.is_ok())).unwrap();
            }));
            // In line one after another, as paging asks.
            assert!(pipe::eventually(Duration::from_secs(5), || frames
                .lock()
                .waiting
                .len()
                == index + 1));
        }
        // The viewer pages on: requests 0 and 2 are cancelled before their turn.
        for index in [0, 2] {
            cancelled[index].store(true, Ordering::Release);
        }
        frames.wake();
        assert!(pipe::eventually(Duration::from_secs(5), || frames
            .lock()
            .waiting
            .len()
            == 2));
        drop(holder);
        for thread in waiting {
            thread.join().unwrap();
        }
        let served: Vec<_> = order.try_iter().collect();
        let given: Vec<_> = served
            .iter()
            .filter(|(_, turn)| *turn)
            .map(|(index, _)| *index)
            .collect();
        assert_eq!(
            given,
            [1, 3],
            "only the requests still wanted decode, in the order they asked"
        );
        assert!(
            served
                .iter()
                .filter(|(_, turn)| !*turn)
                .all(|(index, _)| [0, 2].contains(index))
        );
    }

    #[test]
    fn a_volume_is_decoded_from_the_series_the_catalog_holds_once_its_job_runs() {
        let _turn = PROGRESS.lock().unwrap_or_else(|e| e.into_inner());
        let temp = crate::test_dir::tempdir().unwrap();
        let first = import_one(write_slice(temp.path(), "first.dcm", 100));
        let second = import_one(write_slice(temp.path(), "second.dcm", 200));
        assert_eq!(first.info.id, second.info.id, "one series, imported twice");
        let id = first.info.id.clone();
        let core = core();
        core.sources.write().unwrap().insert(id.clone(), first);
        // A second import holds the jobs queue's turn when the viewer asks for the series' volume.
        let import = core.jobs.turn(&KEPT).ok().unwrap();
        let request = thread::spawn({
            let (core, id) = (core.clone(), id.clone());
            move || {
                load_volume(&core, &id, false, &KEPT)
                    .ok()
                    .map(|(pixels, _)| pixels)
            }
        });
        assert!(pipe::eventually(Duration::from_secs(5), || core
            .jobs
            .lock()
            .waiting
            .len()
            == 1));
        // It commits as import_series does: the series is replaced and its cached volume dropped.
        core.sources
            .write()
            .unwrap()
            .insert(id.clone(), second.clone());
        core.cache.lock().unwrap().remove(&id);
        drop(import);
        let expected = values(&decode::decode_volume(&second).unwrap());
        assert_eq!(
            values(&request.join().unwrap().expect("a volume")),
            expected
        );
        let (cached, _) = load_volume(&core, &id, false, &KEPT).ok().unwrap();
        assert_eq!(
            values(&cached),
            expected,
            "and the cache holds the new series' pixels, not the replaced one's"
        );
    }

    #[test]
    fn early_series_belong_only_to_the_request_that_started_the_import() {
        let _turn = PROGRESS.lock().unwrap_or_else(|e| e.into_inner());
        let temp = crate::test_dir::tempdir().unwrap();
        let series = import_one(write_slice(temp.path(), "early.dcm", 100));
        let core = core();
        {
            let mut early = core.early.lock().unwrap();
            early.import = 1;
            early.request_id = "startup-import".into();
            early.series.push(Arc::new(series.info.clone()));
        }
        for (request_id, after, count) in [
            ("startup-import", 0, 1),
            ("manual-import", 0, 0),
            ("", 0, 0),
            ("startup-import", 1, 0),
        ] {
            let query =
                serde_json::from_value(json!({ "requestId": request_id, "after": after })).unwrap();
            let result = early_series(&core, query);
            assert_eq!(result.series.len(), count, "{request_id} at {after}");
        }
    }

    #[test]
    fn a_series_that_came_again_is_given_once_as_it_came_last_and_a_plans_counts_when_asked() {
        let core = core();
        let series = |id: &str, revision: u64| {
            Arc::new(model::Series {
                id: id.into(),
                catalog_revision: revision,
                ..Default::default()
            })
        };
        let planned = model::PlannedSeries {
            files: 3,
            ..Default::default()
        };
        {
            let mut early = core.early.lock().unwrap();
            early.request_id = "disc-import".into();
            // "a" came, then "b", then "a" again: each of its places holds it as it came last (see hand_over).
            let again = series("a", 3);
            early.series = vec![again.clone(), series("b", 2), again];
            early.plan = Some(Arc::new(ingest::Plan::new(vec![planned])));
        }
        let given = |after: usize, finished: bool| {
            let query = json!({ "requestId": "disc-import", "after": after, "finished": finished });
            let list = early_series(&core, serde_json::from_value(query).unwrap());
            let series: Vec<_> = (list.series.iter())
                .map(|series| (series.id.clone(), series.catalog_revision))
                .collect();
            (series, list.finished)
        };
        let (a, b) = (("a".to_owned(), 3), ("b".to_owned(), 2));
        assert_eq!(given(0, false), (vec![a.clone(), b], None));
        assert_eq!(given(2, true), (vec![a], Some(vec![0])));
    }

    #[test]
    fn cached_pixels_do_not_hold_the_cache_while_waiting_for_the_catalogue() {
        let _turn = PROGRESS.lock().unwrap_or_else(|e| e.into_inner());
        let temp = crate::test_dir::tempdir().unwrap();
        let series = import_one(write_slice(temp.path(), "cached.dcm", 100));
        let id = series.info.id.clone();
        let core = core();
        core.sources.write().unwrap().insert(id.clone(), series);
        core.cache
            .lock()
            .unwrap()
            .put(id.clone(), Arc::new(PixelBuffer::U16(vec![100; 4])));
        let sources = core.sources.write().unwrap();
        let (started, wait) = mpsc::channel();
        let reader = thread::spawn({
            let core = core.clone();
            move || {
                started.send(()).unwrap();
                load_volume(&core, &id, false, &KEPT).is_ok()
            }
        });
        wait.recv().unwrap();
        let deadline = std::time::Instant::now() + Duration::from_millis(100);
        let mut cache_held = false;
        while std::time::Instant::now() < deadline {
            if core.cache.try_lock().is_err() {
                cache_held = true;
                break;
            }
            thread::yield_now();
        }
        drop(sources);
        assert!(reader.join().unwrap());
        assert!(
            !cache_held,
            "imports hold the catalogue while taking the cache; reversing that order deadlocks"
        );
    }

    #[test]
    fn a_cancelled_export_stops_before_writing_anything() {
        let temp = crate::test_dir::tempdir().unwrap();
        let source = std::path::PathBuf::from(write_slice(temp.path(), "slice.dcm", 100));
        let destination = temp.path().join("export");
        std::fs::create_dir(&destination).unwrap();
        for zip in [false, true] {
            let options = export::ExportOptions {
                operation: Some("export-1".into()),
                cancelled: Some(Arc::new(std::sync::atomic::AtomicBool::new(true))),
                directory: destination.to_string_lossy().into_owned(),
                anonymize: false,
                dicomdir: false,
                decompress: false,
                root: false,
                full: false,
                zip,
                smallest: false,
            };
            let error = export::export_series(std::slice::from_ref(&source), &options)
                .expect_err("cancelled");
            assert_eq!(error.to_string(), "Export cancelled; nothing was kept");
            assert_eq!(
                std::fs::read_dir(&destination).unwrap().count(),
                0,
                "nothing written (zip: {zip})"
            );
        }
    }

    /// The SOP Instance UIDs an import found, sorted.
    fn imported_images(imported: &ingest::Imported) -> Vec<String> {
        let mut found: Vec<_> = imported
            .sources
            .iter()
            .flat_map(|source| &source.frames)
            .map(|frame| frame.sop_uid.clone())
            .collect();
        found.sort();
        found
    }
    fn noted(imported: &ingest::Imported, code: &str) -> Option<String> {
        let note = imported.warnings.iter().find(|note| note.code == code)?;
        Some(note.text.clone())
    }
    /// A test's folder read as a disc: no drive is asked about it, and its copies may take any room.
    const ANY_DISC: ingest::Disc = ingest::Disc {
        size: u64::MAX,
        serial: None,
    };
    /// Imports `path` as a disc is imported: read once, into the import's own folder.
    fn read_once(path: &std::path::Path) -> anyhow::Result<ingest::Imported> {
        let paths = [path.to_string_lossy().into_owned()];
        ingest::import_session_from(&paths, None, 0, &|_| Some(ANY_DISC), &[])
    }

    #[test]
    fn a_disc_read_once_opens_as_its_folder_does_and_then_needs_the_disc_no_more() {
        let disc = crate::test_dir::tempdir().unwrap();
        let study = disc.path().join("study");
        std::fs::create_dir(&study).unwrap();
        write_slice(&study, "IM1", 11);
        write_slice(&study, "IM2", 12);
        // A DICOM file under a document's name is an image all the same; a program and a picture are not.
        write_slice(&study, "IM3.txt", 13);
        std::fs::write(study.join("viewer.exe"), b"a program, not an image").unwrap();
        std::fs::write(study.join("photo.png"), b"a picture beside a study").unwrap();
        let in_place = ingest::import(&[disc.path().to_string_lossy().into_owned()]).unwrap();
        let once = read_once(disc.path()).unwrap();
        assert_eq!(imported_images(&once), ["2.25.11", "2.25.12", "2.25.13"]);
        assert_eq!(imported_images(&once), imported_images(&in_place));
        // Every image is read from the import's own folder, which holds the images alone.
        assert_eq!(once.archives.len(), 1);
        let copies = once.archives[0].path().join("study");
        let frames: Vec<_> = once.sources.iter().flat_map(|s| &s.frames).collect();
        assert!(
            frames
                .iter()
                .all(|frame| frame.source.path.starts_with(&copies))
        );
        assert!(!copies.join("viewer.exe").exists() && !copies.join("photo.png").exists());
        // The disc is taken out: the images still open.
        drop(disc);
        for frame in frames {
            let mut bytes = Vec::new();
            std::io::Read::read_to_end(&mut frame.source.open().unwrap(), &mut bytes).unwrap();
            assert!(!bytes.is_empty());
        }
    }

    /// A folder laid out as a disc with an index: the engine's own DICOMDIR export of two slices.
    fn indexed_disc(out: &std::path::Path) -> std::path::PathBuf {
        let source = crate::test_dir::tempdir().unwrap();
        let slices =
            [11, 12].map(|value| write_slice(source.path(), &format!("{value}.dcm"), value));
        let opts = serde_json::from_value(json!({"directory": out, "dicomdir": true})).unwrap();
        let media = export::export_series(&slices.map(Into::into), &opts).unwrap();
        std::path::PathBuf::from(media.directory)
    }

    #[test]
    fn a_disc_with_an_index_gives_every_image_it_holds_and_says_which_the_index_leaves_out() {
        let out = crate::test_dir::tempdir().unwrap();
        let disc = indexed_disc(out.path());
        // An image beside the listed ones that the index leaves out, and a viewer's folder with a sample image.
        write_slice(&disc.join("DICOM"), "EXTRA", 22);
        std::fs::create_dir(disc.join("Viewer")).unwrap();
        std::fs::write(disc.join("Viewer").join("viewer.bin"), [7; 4096]).unwrap();
        write_slice(&disc.join("Viewer"), "sample.dcm", 33);
        let once = read_once(&disc).unwrap();
        assert_eq!(
            imported_images(&once),
            ["2.25.11", "2.25.12", "2.25.22", "2.25.33"]
        );
        assert!(
            noted(&once, "import.discUnlisted").is_some_and(|text| text.starts_with("2 files"))
        );
        assert_eq!(noted(&once, "import.discIndexUnreadable"), None);
        // Of the viewer's folder only the image is copied.
        let viewer = once.archives[0].path().join("Viewer");
        assert!(viewer.join("sample.dcm").exists() && !viewer.join("viewer.bin").exists());
        assert_eq!(noted(&once, "import.discIndexDiffers"), None);
        // A listed file that holds another image than the index says is read all the same, as it is when the disc is
        // read as a folder, and the difference is said.
        write_slice(&disc.join("DICOM"), "IM000002", 44);
        let differing = read_once(&disc).unwrap();
        assert_eq!(
            imported_images(&differing),
            ["2.25.11", "2.25.22", "2.25.33", "2.25.44"]
        );
        assert!(
            noted(&differing, "import.discIndexDiffers")
                .is_some_and(|text| text.contains("1 files"))
        );
    }

    #[test]
    fn a_disc_whose_index_lists_a_missing_file_or_cannot_be_read_still_opens_what_it_holds() {
        let out = crate::test_dir::tempdir().unwrap();
        let disc = indexed_disc(out.path());
        // A listed file is gone: the other opens, and the import says that a file could not be read.
        std::fs::remove_file(disc.join("DICOM").join("IM000002")).unwrap();
        let once = read_once(&disc).unwrap();
        assert_eq!(imported_images(&once), ["2.25.11"]);
        assert!(
            noted(&once, "import.fileUnreadable").is_some_and(|text| text.contains("IM000002"))
        );
        // An index that is no index: the disc is read as a folder is, and that is said once.
        std::fs::write(disc.join("DICOMDIR"), b"not an index").unwrap();
        let walked = read_once(&disc).unwrap();
        assert_eq!(imported_images(&walked), ["2.25.11"]);
        assert!(noted(&walked, "import.discIndexUnreadable").is_some());
        assert_eq!(walked.warnings.len(), 1);
    }

    #[test]
    fn a_discs_index_opened_by_itself_gives_the_images_it_lists_alone() {
        let out = crate::test_dir::tempdir().unwrap();
        let disc = indexed_disc(out.path());
        write_slice(&disc.join("DICOM"), "EXTRA", 22);
        let once = read_once(&disc.join("DICOMDIR")).unwrap();
        assert_eq!(imported_images(&once), ["2.25.11", "2.25.12"]);
        assert_eq!(noted(&once, "import.discUnlisted"), None);
        let copies = once.archives[0].path().join("DICOM");
        assert!(copies.join("IM000001").exists() && !copies.join("EXTRA").exists());
        // Here a file has to be the image the index says, as when the index is read where it lies.
        write_slice(&disc.join("DICOM"), "IM000002", 44);
        let strict = read_once(&disc.join("DICOMDIR")).unwrap();
        assert_eq!(imported_images(&strict), ["2.25.11"]);
        assert!(
            noted(&strict, "import.fileUnreadable").is_some_and(|text| text.contains("IM000002"))
        );
        std::fs::write(disc.join("DICOMDIR"), b"not an index").unwrap();
        assert!(read_once(&disc.join("DICOMDIR")).is_err());
    }

    #[test]
    fn a_disc_taken_out_before_it_is_read_whole_stops_the_import_and_says_so() {
        let out = crate::test_dir::tempdir().unwrap();
        let disc = indexed_disc(out.path());
        // The disc goes once its series are listed, before a file of it is copied.
        let sink = |handed_over: ingest::HandOver| {
            if matches!(handed_over, ingest::HandOver::Plan(_)) {
                std::fs::remove_dir_all(&disc).unwrap();
            }
        };
        let paths = [disc.to_string_lossy().into_owned()];
        let error = ingest::import_session_from(&paths, Some(&sink), 0, &|_| Some(ANY_DISC), &[])
            .err()
            .unwrap();
        assert_eq!(
            message::coded(&error).map(|note| note.code),
            Some("import.discRemoved")
        );
    }

    #[test]
    fn a_disc_with_an_index_hands_over_its_series_before_their_images_and_counts_their_files() {
        let out = crate::test_dir::tempdir().unwrap();
        let disc = indexed_disc(out.path());
        // Each hand-over, with how many of the plan's files were finished when it came.
        let handed = Mutex::new(Vec::new());
        let sink = |handed_over: ingest::HandOver| {
            let finished = match &handed_over {
                ingest::HandOver::Plan(plan) => plan.series().iter().map(|s| s.finished).sum(),
                ingest::HandOver::Series(_) | ingest::HandOver::Preview { .. } => 0,
            };
            handed.lock().unwrap().push((handed_over, finished));
        };
        let paths = [disc.to_string_lossy().into_owned()];
        let imported =
            ingest::import_session_from(&paths, Some(&sink), 0, &|_| Some(ANY_DISC), &[]).unwrap();
        let handed = handed.into_inner().unwrap();
        let Some(((ingest::HandOver::Plan(plan), 0), after)) = handed.split_first() else {
            panic!("the plan is handed over first, before any of its files is read");
        };
        let not_a_plan = |(handed_over, _): &(ingest::HandOver, usize)| {
            !matches!(handed_over, ingest::HandOver::Plan(_))
        };
        assert!(after.iter().all(not_a_plan));
        let planned = plan.series();
        let read = &imported.sources[0].info;
        assert_eq!(planned.len(), 1);
        assert_eq!(
            (
                planned[0].uid.as_str(),
                planned[0].patient_name.as_str(),
                planned[0].modality.as_str(),
                planned[0].files,
                planned[0].finished
            ),
            (read.uid.as_str(), "SYNTHETIC", "MR", 2, 2)
        );
        assert_eq!(noted(&imported, "import.discIndexDiffers"), None);
    }

    #[test]
    fn a_picture_of_a_series_still_being_read_is_served_to_its_import_until_the_import_ends() {
        let temp = crate::test_dir::tempdir().unwrap();
        let mut picture = import_one(write_slice(temp.path(), "middle.dcm", 100));
        Arc::make_mut(&mut picture).info.id = "preview:middle".into();
        let core = core();
        {
            let mut early = core.early.lock().unwrap();
            early.import = 1;
            early.request_id = "disc-import".into();
            early.previews.push((3, picture));
        }
        let cancelled = AtomicBool::new(false);
        assert!(frame(&core, &cancelled, "preview:middle", 0, None).is_ok());
        for (request_id, after, given) in [
            ("disc-import", 0, vec![3]),
            ("disc-import", 1, vec![]),
            ("other-import", 0, vec![]),
        ] {
            let query =
                serde_json::from_value(json!({ "requestId": request_id, "previewsAfter": after }));
            let previews = early_series(&core, query.unwrap()).previews;
            let planned: Vec<_> = previews.iter().map(|preview| preview.planned).collect();
            assert_eq!(planned, given, "{request_id} after {after}");
        }
        core.early.lock().unwrap().previews.clear();
        assert!(frame(&core, &cancelled, "preview:middle", 0, None).is_err());
    }

    #[test]
    fn a_series_is_asked_for_only_by_the_import_that_reads_its_disc() {
        let core = core();
        let plan = Arc::new(ingest::Plan::new(vec![model::PlannedSeries::default(); 2]));
        {
            let mut early = core.early.lock().unwrap();
            early.request_id = "disc-import".into();
            early.plan = Some(plan);
        }
        for (request_id, planned, wanted) in [
            ("disc-import", 1, true),
            ("disc-import", 2, false),
            ("other-import", 0, false),
        ] {
            let query =
                serde_json::from_value(json!({ "requestId": request_id, "planned": planned }));
            let answer = prioritise_import(&core, query.unwrap());
            assert_eq!(
                answer,
                json!({ "wanted": wanted }),
                "{request_id}, series {planned}"
            );
        }
    }

    #[test]
    fn a_discs_series_go_only_to_the_import_that_reads_the_disc_and_only_when_asked_for() {
        let core = core();
        {
            let mut early = core.early.lock().unwrap();
            early.import = 1;
            early.request_id = "disc-import".into();
            let planned = model::PlannedSeries {
                uid: "2.25.2".into(),
                files: 2,
                ..Default::default()
            };
            early.plan = Some(Arc::new(ingest::Plan::new(vec![planned])));
        }
        for (request_id, asked, given) in [
            ("disc-import", true, true),
            ("disc-import", false, false),
            ("other-import", true, false),
        ] {
            let query =
                serde_json::from_value(json!({ "requestId": request_id, "planned": asked }))
                    .unwrap();
            let planned = early_series(&core, query).planned;
            assert_eq!(planned.is_some(), given, "{request_id}, asked: {asked}");
        }
    }
}

#[cfg(test)]
#[allow(
    clippy::disallowed_methods,
    reason = "a test plays the part of the pipe workers with its own threads"
)]
mod protocol_tests {
    use super::*;
    use std::{
        io::{PipeReader, PipeWriter},
        thread,
    };

    /// The engine as main runs it, over pipes: requests by op, answers with status, headers and body.
    struct Engine {
        requests: PipeWriter,
        replies: PipeReader,
        next: u32,
        core: App,
        _server: pipe::Server,
    }
    impl Engine {
        fn start() -> Self {
            let (input, requests) = std::io::pipe().unwrap();
            let (mut replies, output) = std::io::pipe().unwrap();
            let core = new_core(1 << 20);
            let (serving, waking) = (core.clone(), core.clone());
            let server = pipe::Server::start(
                input,
                output,
                move |request| handle(&serving, request),
                move || {
                    wake_cancelled(&waking);
                },
            )
            .unwrap();
            let (kind, _, hello) = pipe::read_message(&mut replies).unwrap();
            assert_eq!(kind, 0);
            assert_eq!(
                serde_json::from_slice::<Value>(&hello).unwrap()["protocol"],
                json!(pipe::PROTOCOL)
            );
            Self {
                requests,
                replies,
                next: 1,
                core,
                _server: server,
            }
        }
        /// Sends a request without waiting for its answer, as main does before it cancels one.
        fn send(&mut self, request: Value) -> u32 {
            self.send_with_data(request, b"")
        }
        fn send_with_data(&mut self, request: Value, data: &[u8]) -> u32 {
            let id = self.next;
            self.next += 1;
            let payload = pipe::tests::call(&request, data);
            let mut message = vec![1u8];
            message.extend(id.to_le_bytes());
            message.extend((payload.len() as u32).to_le_bytes());
            message.extend(payload);
            std::io::Write::write_all(&mut self.requests, &message).unwrap();
            id
        }
        fn cancel(&mut self, id: u32) {
            let mut message = vec![3u8];
            message.extend(id.to_le_bytes());
            message.extend(0u32.to_le_bytes());
            std::io::Write::write_all(&mut self.requests, &message).unwrap();
        }
        fn call(&mut self, request: Value) -> (Value, Vec<u8>) {
            self.call_with_data(request, b"")
        }
        fn call_with_data(&mut self, request: Value, data: &[u8]) -> (Value, Vec<u8>) {
            let id = self.send_with_data(request, data);
            let (kind, from, head) = pipe::read_message(&mut self.replies).unwrap();
            assert_eq!((kind, from), (1, id));
            let head: Value = serde_json::from_slice(&head).unwrap();
            let length = head["length"].as_u64().unwrap() as u32;
            if length > 0
                && (head["headers"]["content-type"] != "application/json"
                    || length as usize > pipe::INLINE)
            {
                let mut credit = vec![2u8];
                credit.extend(id.to_le_bytes());
                credit.extend(4u32.to_le_bytes());
                credit.extend(length.to_le_bytes());
                std::io::Write::write_all(&mut self.requests, &credit).unwrap();
            }
            let mut body = Vec::new();
            while body.len() < head["length"].as_u64().unwrap() as usize {
                let (kind, from, piece) = pipe::read_message(&mut self.replies).unwrap();
                assert_eq!((kind, from), (2, id));
                body.extend(piece);
            }
            (head, body)
        }
        fn json(&mut self, request: Value) -> (u64, Value) {
            let op = request["op"].clone();
            let (head, body) = self.call(request);
            let value = serde_json::from_slice(&body).unwrap_or_else(|error| {
                panic!("{op} answered {head} with a body that is not JSON: {error}")
            });
            (head["status"].as_u64().unwrap(), value)
        }
    }

    #[test]
    fn a_cancelled_measurement_leaves_its_queue_while_another_measurement_runs() {
        let mut engine = Engine::start();
        let core = engine.core.clone();
        // A measurement in progress holds the turn; the next one waits behind it.
        let Ok(running) = core.samples.turn(&AtomicBool::new(false)) else {
            panic!("the measurement turn is free")
        };
        let id = engine.send(
            json!({"op": "sample", "body": {"id": "none", "sourceRevision": 1,
            "operation": {"kind": "window", "automatic": true}}}),
        );
        let waiting = || core.samples.lock().waiting.len();
        let wait_for = |count: usize| {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            while waiting() != count {
                assert!(
                    std::time::Instant::now() < deadline,
                    "{} waiting for the measurement turn, expected {count}",
                    waiting()
                );
                thread::sleep(std::time::Duration::from_millis(5));
            }
        };
        wait_for(1);
        engine.cancel(id);
        // Main cancelled it: it leaves now, not when the running measurement ends.
        wait_for(0);
        drop(running);
    }

    #[test]
    fn main_reaches_every_operation_by_name_with_the_bodies_http_had() {
        let _turn = job_tests_progress();
        let temp = crate::test_dir::tempdir().unwrap();
        let path = write_test_slice(temp.path());
        let mut engine = Engine::start();
        let (status, health) = engine.json(json!({"op": "health"}));
        assert_eq!(
            (status, health["ok"].clone(), health["protocol"].clone()),
            (200, json!(true), json!(pipe::PROTOCOL))
        );
        assert_eq!(engine.json(json!({"op": "unknown"})).0, 404);
        assert_eq!(
            engine.json(json!({"op": "import"})).0,
            400,
            "a body the operation cannot read"
        );
        assert_eq!(
            engine.json(json!({"op": "cochlea", "body": {"shape": [8, 8, 8], "affine": [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]], "mask": "00", "roundWindow": [0, 0, 0], "apex": [0, 0, 0]}})).0,
            400,
            "a cochlea outline that does not fill its grid"
        );
        let (status, imported) =
            engine.json(json!({"op": "import", "body": {"paths": [path], "requestId": "r1"}}));
        assert_eq!(status, 200, "{imported}");
        let id = imported["series"][0]["id"].as_str().unwrap().to_string();
        assert_eq!(
            engine.json(json!({"op": "series"})).1["series"][0]["id"],
            json!(id)
        );
        let (head, pixels) = engine.call(json!({"op": "frame", "body": {"id": id, "index": 0}}));
        assert_eq!(head["status"], json!(200));
        assert_eq!(head["headers"]["x-pixel-type"], json!("uint16"));
        assert_eq!(head["headers"]["x-source-frame-index"], json!("0"));
        assert_eq!(head["headers"]["x-sop-instance-uid"], json!("2.25.100"));
        assert_eq!(
            pixels,
            [100u16; 4]
                .iter()
                .flat_map(|v| v.to_le_bytes())
                .collect::<Vec<_>>()
        );
        let (head, volume) = engine.call(json!({"op": "volume", "body": {"id": id}}));
        assert_eq!(
            (head["headers"]["x-components"].clone(), volume.len()),
            (json!("1"), 8)
        );
        assert_eq!(
            engine
                .json(json!({"op": "frame", "body": {"id": id, "index": 1}}))
                .0,
            404
        );
        assert_eq!(
            engine.json(json!({"op": "tags", "body": {"id": id}})).0,
            200
        );
        assert_eq!(
            engine.json(json!({"op": "progress"})).1["running"],
            json!(false)
        );
        assert_eq!(
            engine.json(json!({"op": "cancel"})).1,
            json!({"requested": false})
        );
        assert_eq!(
            engine.json(json!({"op": "cancel", "body": {"id": 1}})).1,
            json!({"requested": false})
        );
        assert_eq!(
            engine
                .json(json!({"op": "importEarly", "body": {"after": 0, "requestId": "r1"}}))
                .1["series"],
            json!([])
        );
        assert_eq!(engine.json(json!({"op": "processCounters"})).0, 200);
        #[cfg(windows)]
        {
            let (status, listed) = engine.json(json!({"op": "drives", "body": {"answering": []}}));
            assert_eq!(status, 200);
            let fixed = |drive: &Value| drive["kind"] == "fixed" && drive["label"] == "";
            assert!(listed["drives"].as_array().unwrap().iter().any(fixed));
            assert_eq!(
                engine.json(json!({"op": "drives"})).0,
                400,
                "the letters that answer are not optional"
            );
        }
        let (status, length) = engine.json(json!({"op": "measure", "body": {"seriesId": id, "points": [[0, 0, 0], [1, 0, 0]], "kind": "length"}}));
        assert_eq!((status, length["value"].clone()), (200, json!(1.0)));
        let revision = imported["series"][0]["sourceRevision"].clone();
        let (status, refused) = engine.json(json!({"op": "register", "body": {"fixedId": id, "movingId": id, "fixedRevision": revision, "movingRevision": revision}}));
        assert_eq!(
            (status, refused["note"]["code"].clone()),
            (422, json!("registration.needsVolumes")),
            "one slice is no volume to align"
        );
        let (status, _) = engine.json(json!({"op": "register", "body": {"fixedId": id, "movingId": id, "fixedRevision": 0, "movingRevision": revision}}));
        assert_eq!(status, 409, "a series an import replaced is refused");
        assert_eq!(
            engine
                .json(json!({"op": "exportCancel", "body": {"operation": "none"}}))
                .1,
            json!({"requested": false})
        );
        assert_eq!(
            engine
                .json(json!({"op": "removeSeries", "body": {"ids": [id]}}))
                .1,
            json!({"removed": 1, "remaining": 0})
        );
        let (status, error) = engine.json(json!({"op": "volume", "body": {"id": id}}));
        assert_eq!(
            (status, error["note"]["code"].clone()),
            (404, json!("series.notFound"))
        );
    }

    #[test]
    fn colliding_study_and_series_uids_keep_patient_frames_separate() {
        use dicom_core::{Tag, VR};
        let _turn = job_tests_progress();
        let temp = crate::test_dir::tempdir().unwrap();
        let mut paths = Vec::new();
        for (value, name, issuer) in [
            (11, "SYNTHETIC^A", "SITE-A"),
            (22, "SYNTHETIC^B", "SITE-B"),
            (33, "SYNTHETIC^A", "SITE-B"),
        ] {
            let path = super::job_tests::slice(temp.path(), &format!("slice{value}.dcm"), value);
            let mut obj = dicom_object::open_file(&path).unwrap();
            obj.put_str(Tag(0x0010, 0x0010), VR::PN, name);
            obj.put_str(Tag(0x0010, 0x0020), VR::LO, "LOCAL-1");
            obj.put_str(Tag(0x0010, 0x0021), VR::LO, issuer);
            obj.write_to_file(&path).unwrap();
            paths.push(path);
        }
        let mut engine = Engine::start();
        let (status, result) = engine.json(json!({"op":"import", "body":{"paths":paths}}));
        assert_eq!(status, 200, "{result}");
        let series = result["series"].as_array().unwrap();
        assert_eq!(series.len(), 3, "{result}");
        assert!(
            result["warningNotes"]
                .as_array()
                .unwrap()
                .iter()
                .any(|n| n["code"] == "import.patientConflict")
        );
        let mut samples = Vec::new();
        for s in series {
            assert_eq!(s["dimensions"][2], 1);
            let (head, pixels) = engine.call(json!({"op":"frame","body":{"id":s["id"],"index":0}}));
            assert_eq!(head["status"], 200);
            samples.push(u16::from_le_bytes([pixels[0], pixels[1]]));
        }
        samples.sort();
        assert_eq!(samples, [11, 22, 33]);
    }

    #[test]
    fn a_later_import_of_the_same_study_for_another_patient_warns_too() {
        use dicom_core::{Tag, VR};
        let _turn = job_tests_progress();
        let temp = crate::test_dir::tempdir().unwrap();
        let mut engine = Engine::start();
        for (value, name, conflict) in [(11, "SYNTHETIC^A", false), (22, "SYNTHETIC^B", true)] {
            let path = super::job_tests::slice(temp.path(), &format!("slice{value}.dcm"), value);
            let mut obj = dicom_object::open_file(&path).unwrap();
            obj.put_str(Tag(0x0010, 0x0010), VR::PN, name);
            obj.write_to_file(&path).unwrap();
            let (status, result) = engine.json(json!({"op":"import", "body":{"paths":[path]}}));
            assert_eq!(status, 200, "{result}");
            let warned = result["warningNotes"]
                .as_array()
                .is_some_and(|notes| notes.iter().any(|n| n["code"] == "import.patientConflict"));
            assert_eq!(warned, conflict, "{name}: {result}");
        }
    }

    #[test]
    fn studies_without_an_issuer_join_as_one_patient_by_id_name_and_birth_date() {
        use dicom_core::{Tag, VR};
        let _turn = job_tests_progress();
        let temp = crate::test_dir::tempdir().unwrap();
        let mut paths = Vec::new();
        // Two studies of one patient with the name written two ways, and a third with another birth date.
        for (value, study, name, birth_date, modality) in [
            (11, "2.25.1011", "SENTETIK^HASTA", "19800101", "MR"),
            (22, "2.25.1022", "sentetik hasta", "19800101", "PT"),
            (33, "2.25.1033", "SENTETIK^HASTA", "19800102", "MR"),
        ] {
            let path = super::job_tests::slice(temp.path(), &format!("slice{value}.dcm"), value);
            let mut obj = dicom_object::open_file(&path).unwrap();
            obj.put_str(Tag(0x0010, 0x0010), VR::PN, name);
            obj.put_str(Tag(0x0010, 0x0020), VR::LO, "P1");
            obj.put_str(Tag(0x0010, 0x0030), VR::DA, birth_date);
            obj.put_str(Tag(0x0020, 0x000d), VR::UI, study);
            obj.put_str(Tag(0x0020, 0x000e), VR::UI, format!("{study}.1"));
            obj.put_str(Tag(0x0008, 0x0060), VR::CS, modality);
            obj.write_to_file(&path).unwrap();
            paths.push(path);
        }
        let mut engine = Engine::start();
        let (status, result) = engine.json(json!({"op":"import", "body":{"paths":paths}}));
        assert_eq!(status, 200, "{result}");
        let series = result["series"].as_array().unwrap();
        let study = |uid: &str| series.iter().find(|s| s["studyUid"] == uid).unwrap();
        let (first, second, third) = (study("2.25.1011"), study("2.25.1022"), study("2.25.1033"));
        assert_eq!(first["patientKey"], second["patientKey"], "{result}");
        assert_ne!(first["patientKey"], third["patientKey"], "{result}");
        // Each keeps the key earlier builds scoped to its study; a PET also its reconstruction ID made with it.
        assert!(first["studyScopedPatientKey"].is_string());
        assert_ne!(
            first["studyScopedPatientKey"],
            second["studyScopedPatientKey"]
        );
        assert!(first.get("studyScopedPetId").is_none());
        assert!(second["studyScopedPetId"].is_string());
        assert_ne!(second["studyScopedPetId"], second["id"]);
        assert!(
            !result["warningNotes"]
                .as_array()
                .is_some_and(|notes| notes.iter().any(|n| n["code"] == "import.patientConflict"))
        );
    }

    #[test]
    fn a_frame_named_longer_than_a_header_holds_fails_alone() {
        use dicom_core::{Tag, VR};
        let _turn = job_tests_progress();
        let temp = crate::test_dir::tempdir().unwrap();
        let path = super::job_tests::slice(temp.path(), "long.dcm", 11);
        let mut file = dicom_object::open_file(&path).unwrap();
        // No readable file names an image at this length: a DICOM UID has at most 64 characters.
        file.put_str(
            Tag(0x0008, 0x0018),
            VR::UI,
            format!("1.2.{}", "9".repeat(60_000)),
        );
        file.write_to_file(&path).unwrap();
        let mut engine = Engine::start();
        let (status, result) = engine.json(json!({"op":"import", "body":{"paths":[path]}}));
        assert_eq!(status, 200, "{result}");
        let id = &result["series"][0]["id"];
        let (status, refused) = engine.json(json!({"op":"frame", "body":{"id":id, "index":0}}));
        assert_eq!(status, 422, "{refused}");
        // The engine and the series are still there.
        let (status, listed) = engine.json(json!({"op":"series"}));
        assert_eq!((status, &listed["series"][0]["id"]), (200, id));
    }

    #[test]
    fn changed_source_never_supplies_pixels_tags_or_exports_under_the_old_uid() {
        use dicom_core::{Tag, VR};
        let _turn = job_tests_progress();
        let temp = crate::test_dir::tempdir().unwrap();
        let out = crate::test_dir::tempdir().unwrap();
        let path = super::job_tests::slice(temp.path(), "source.dcm", 11);
        let import = json!({"op":"import", "body":{"paths":[path]}});
        let mut engine = Engine::start();
        let (status, result) = engine.json(import.clone());
        assert_eq!(status, 200, "{result}");
        let id = &result["series"][0]["id"];
        let frame = json!({"op":"frame", "body":{"id":id, "index":0}});
        let tags = json!({"op":"tags", "body":{"id":id, "frame":0}});
        let (head, pixels) = engine.call(frame.clone());
        assert_eq!(head["headers"]["x-sop-instance-uid"], json!("2.25.11"));
        assert_eq!(pixels, 11u16.to_le_bytes().repeat(4));
        assert_eq!(engine.json(tags.clone()).0, 200);

        // A copy keeps the copied file's modification time, and files written within one tick of the clock that stamps
        // them share theirs: the replacement can then match the source in size and modification time. How often that
        // happens depends on the computer's clock, so every change here puts the source's time back.
        let imported = std::fs::metadata(&path).unwrap().modified().unwrap();
        let keep_time = || {
            let file = std::fs::File::options().write(true).open(&path).unwrap();
            file.set_modified(imported).unwrap();
        };
        let replacement = super::job_tests::slice(temp.path(), "replacement.dcm", 22);
        std::fs::copy(replacement, &path).unwrap();
        keep_time();
        for preserve_uid in [false, true] {
            if preserve_uid {
                let mut other = dicom_object::open_file(&path).unwrap();
                other.put_str(Tag(0x0008, 0x0018), VR::UI, "2.25.11");
                other.meta_mut().media_storage_sop_instance_uid = "2.25.11".into();
                other.write_to_file(&path).unwrap();
                keep_time();
            }
            for call in [
                frame.clone(),
                tags.clone(),
                json!({"op":"volume", "body":{"id":id}}),
                json!({"op":"export", "body":{"seriesId":id, "directory":out.path()}}),
                json!({"op":"export", "body":{"seriesId":id, "directory":out.path(), "zip":true}}),
                json!({"op":"exportEstimate", "body":{"seriesId":id, "directory":out.path(), "zip":true}}),
            ] {
                let op = call["op"].clone();
                let (status, error) = engine.json(call);
                assert_eq!(
                    (status, &error["note"]["code"]),
                    (422, &json!("file.sourceChanged")),
                    "{op}: {error}"
                );
            }
            assert_eq!(std::fs::read_dir(out.path()).unwrap().count(), 0);
        }
        let (status, fresh) = engine.json(import);
        assert_eq!(status, 200, "{fresh}");
        let (head, pixels) =
            engine.call(json!({"op":"frame", "body":{"id":fresh["series"][0]["id"], "index":0}}));
        assert_eq!(head["status"], 200);
        assert_eq!(pixels, 22u16.to_le_bytes().repeat(4));
    }

    #[test]
    fn old_pixel_and_tag_requests_cannot_follow_a_reimport() {
        use dicom_core::{DataElement, PrimitiveValue, Tag, VR};
        let _turn = job_tests_progress();
        let temp = crate::test_dir::tempdir().unwrap();
        let path = super::job_tests::slice(temp.path(), "source.dcm", 11);
        let mut engine = Engine::start();
        let import = json!({"op":"import","body":{"paths":[path]}});
        let (_, first) = engine.json(import.clone());
        let id = &first["series"][0]["id"];
        let old = first["series"][0]["catalogRevision"].as_u64().unwrap();
        let frame = |revision| json!({"op":"frame","body":{"id":id,"index":0,"revision":revision}});
        assert_eq!(engine.call(frame(old)).1, 11u16.to_le_bytes().repeat(4));
        let mut obj = dicom_object::open_file(&path).unwrap();
        obj.put(DataElement::new(
            Tag(0x7fe0, 0x0010),
            VR::OW,
            PrimitiveValue::U16(vec![22; 4].into()),
        ));
        obj.write_to_file(&path).unwrap();
        let (_, second) = engine.json(import);
        let new = second["series"][0]["catalogRevision"].as_u64().unwrap();
        assert!(new > old);
        assert_eq!(&second["series"][0]["id"], id);
        for op in ["frame", "volume", "tags"] {
            let (status, error) =
                engine.json(json!({"op":op,"body":{"id":id,"revision":old,"index":0}}));
            assert_eq!(
                (status, &error["note"]["code"]),
                (409, &json!("series.replaced"))
            );
        }
        assert_eq!(engine.call(frame(new)).1, 22u16.to_le_bytes().repeat(4));
    }

    #[test]
    fn full_export_requires_review_of_the_current_pixels_and_refuses_declared_burned_text() {
        use dicom_core::{Tag, VR};
        let _turn = job_tests_progress();
        let temp = crate::test_dir::tempdir().unwrap();
        let out = crate::test_dir::tempdir().unwrap();
        let path = super::job_tests::slice(temp.path(), "synthetic.dcm", 11);
        let mut engine = Engine::start();
        let import = json!({"op":"import","body":{"paths":[path]}});
        let (_, first) = engine.json(import.clone());
        let id = first["series"][0]["id"].as_str().unwrap();
        let revision = first["series"][0]["catalogRevision"].clone();
        let request = |review: Value, zip: bool| {
            json!({"op":"export","body":{"seriesId":id, "directory":out.path(),
            "anonymize":true, "full":true, "zip":zip, "reviewedRevisions":review}})
        };
        assert_eq!(
            engine.json(request(json!({}), false)).1["note"]["code"],
            "export.pixelReview"
        );
        let mut obj = dicom_object::open_file(&path).unwrap();
        obj.put_str(Tag(0x0028, 0x0301), VR::CS, "YES");
        obj.write_to_file(&path).unwrap();
        let (_, current) = engine.json(import);
        assert_eq!(
            engine.json(request(json!({id:revision}), false)).1["note"]["code"],
            "series.replaced"
        );
        for zip in [true, false] {
            let (_, error) = engine.json(request(
                json!({id:current["series"][0]["catalogRevision"]}),
                zip,
            ));
            assert_eq!(error["note"]["code"], "export.burnedReview", "{error}");
        }
        assert_eq!(std::fs::read_dir(out.path()).unwrap().count(), 0);
    }

    #[test]
    fn current_slice_refuses_multiframe_dicom_before_creating_output() {
        use dicom_core::{DataElement, PrimitiveValue, Tag, VR};
        let _turn = job_tests_progress();
        let temp = crate::test_dir::tempdir().unwrap();
        let out = crate::test_dir::tempdir().unwrap();
        let path = super::job_tests::slice(temp.path(), "frames.dcm", 11);
        let mut image = dicom_object::open_file(&path).unwrap();
        image.put_str(Tag(0x0028, 0x0008), VR::IS, "2");
        image.put(DataElement::new(
            Tag(0x7fe0, 0x0010),
            VR::OW,
            PrimitiveValue::U16(vec![11, 11, 11, 11, 22, 22, 22, 22].into()),
        ));
        image.write_to_file(&path).unwrap();
        let mut engine = Engine::start();
        let (status, result) = engine.json(json!({"op":"import", "body":{"paths":[path]}}));
        assert_eq!(status, 200, "{result}");
        let id = &result["series"][0]["id"];
        for zip in [false, true] {
            for index in [0, 1] {
                for op in ["export", "exportEstimate"] {
                    let (status, error) = engine.json(json!({"op":op, "body":{"seriesId":id, "directory":out.path(), "frame":index, "zip":zip}}));
                    assert_eq!(
                        (status, &error["note"]["code"]),
                        (422, &json!("export.multiframeSlice")),
                        "{error}"
                    );
                }
            }
        }
        assert_eq!(std::fs::read_dir(out.path()).unwrap().count(), 0);
        let (status, result) =
            engine.json(json!({"op":"export", "body":{"seriesId":id, "directory":out.path()}}));
        assert_eq!(status, 200, "{result}");
        let single = super::job_tests::slice(temp.path(), "single.dcm", 33);
        let (status, result) = engine.json(json!({"op":"import", "body":{"paths":[single]}}));
        assert_eq!(status, 200, "{result}");
        let (status, result) = engine.json(json!({"op":"export", "body":{"seriesId":result["series"][0]["id"], "directory":out.path(), "frame":0, "zip":true}}));
        assert_eq!(status, 200, "{result}");
    }

    fn job_tests_progress() -> std::sync::MutexGuard<'static, ()> {
        super::job_tests::progress_lock()
    }
    fn write_test_slice(directory: &std::path::Path) -> String {
        super::job_tests::slice(directory, "pipe.dcm", 100)
    }

    #[test]
    fn a_frame_request_main_cancels_while_another_decodes_is_never_decoded() {
        let temp = crate::test_dir::tempdir().unwrap();
        let path = super::job_tests::slice(temp.path(), "frame.dcm", 7);
        let core = new_core(1 << 20);
        core.sources.write().unwrap().insert(
            "s".into(),
            ingest::import(&[path]).ok().unwrap().sources.remove(0),
        );
        // A decode holds the frames queue; main asks for a frame, then pages on and cancels it.
        let holder = core.frames.turn(&KEPT).ok().unwrap();
        let cancelled = Arc::new(AtomicBool::new(false));
        let waiting = thread::spawn({
            let (core, cancelled) = (core.clone(), cancelled.clone());
            move || {
                frame(&core, &cancelled, "s", 0, None)
                    .err()
                    .map(|error| error.0)
            }
        });
        assert!(pipe::eventually(std::time::Duration::from_secs(5), || core
            .frames
            .lock()
            .waiting
            .len()
            == 1));
        cancelled.store(true, Ordering::Release);
        core.frames.wake();
        assert_eq!(
            waiting.join().unwrap(),
            Some(499),
            "it gave up waiting without decoding"
        );
        drop(holder);
        assert!(
            frame(&core, &KEPT, "s", 0, None).is_ok(),
            "and the queue still serves the next request"
        );
    }

    fn decode_framed(body: &[u8]) -> (Value, &[u8]) {
        let meta_len = u32::from_le_bytes(body[..4].try_into().unwrap()) as usize;
        let meta = serde_json::from_slice(&body[4..4 + meta_len]).unwrap();
        (meta, &body[4 + meta_len..])
    }

    #[test]
    fn replacing_a_series_expires_extracted_and_derived_mesh_handles() {
        use dicom_core::{Tag, VR};
        let _turn = job_tests_progress();
        let temp = crate::test_dir::tempdir().unwrap();
        let ct_stack = |uid: &str, first: u16, count: u16| {
            (0..count)
                .map(|z| {
                    let value = first + z;
                    let path = super::job_tests::slice(temp.path(), &format!("{value}.dcm"), value);
                    let mut obj = dicom_object::open_file(&path).unwrap();
                    let ct = "1.2.840.10008.5.1.4.1.1.2";
                    obj.put_str(Tag(0x0008, 0x0016), VR::UI, ct);
                    obj.meta_mut().media_storage_sop_class_uid = ct.into();
                    obj.put_str(Tag(0x0008, 0x0060), VR::CS, "CT");
                    obj.put_str(Tag(0x0020, 0x000e), VR::UI, uid);
                    obj.put_str(Tag(0x0020, 0x0032), VR::DS, format!("0\\0\\{z}"));
                    obj.write_to_file(&path).unwrap();
                    path
                })
                .collect::<Vec<_>>()
        };
        let paths = ct_stack("2.25.2", 100, 4);
        let mut engine = Engine::start();
        let import = |engine: &mut Engine, paths: &[String]| {
            let (status, result) = engine.json(json!({"op":"import","body":{"paths":paths}}));
            assert_eq!(status, 200, "{result}");
            result["series"][0].clone()
        };
        let series = import(&mut engine, &paths[..3]);
        let id = series["id"].as_str().unwrap();
        let extract = |series: &Value| {
            json!({"op":"meshExtract","body":{
                "seriesId":series["id"], "catalogRevision":series["catalogRevision"], "thresholdHu":50, "includeGeometry":false
            }})
        };
        let framed = |engine: &mut Engine, request: Value| {
            let (head, body) = engine.call(request);
            assert_eq!(head["status"], 200, "{}", String::from_utf8_lossy(&body));
            decode_framed(&body).0
        };
        let unrelated = import(&mut engine, &ct_stack("2.25.4", 200, 3));
        let kept = framed(&mut engine, extract(&unrelated))["periosteumHandle"].clone();
        let first_source = source(&engine.core, id).ok().unwrap();
        let mesh = framed(&mut engine, extract(&series));
        let outer = &mesh["periosteumHandle"];
        let smooth = framed(
            &mut engine,
            json!({"op":"meshSmoothDecimate","body":{
                "handle": outer, "includeGeometry":false
            }}),
        );
        let replacement = import(&mut engine, &paths);
        assert_eq!(replacement["id"], id);
        assert_ne!(series["catalogRevision"], replacement["catalogRevision"]);
        // A decode that captured the previous source before the import also fails at publication.
        assert_eq!(
            mesh_store_for_source(&engine.core, &first_source)
                .err()
                .map(|e| e.0),
            Some(409)
        );
        assert_eq!(engine.json(extract(&series)).0, 409);
        assert!(engine.core.cache.lock().unwrap().get(id).is_none());
        let stl = |handle: &Value| json!({"op":"meshStl","body":{"handle":handle}});
        for handle in [outer, &mesh["endosteumHandle"], &smooth["handle"]] {
            assert_eq!(engine.call(stl(handle)).0["status"], 404);
        }
        let new_mesh = framed(&mut engine, extract(&replacement));
        let fresh = stl(&new_mesh["periosteumHandle"]);
        assert_eq!(engine.call(fresh.clone()).0["status"], 200);
        assert_eq!(
            engine
                .json(json!({"op":"removeSeries","body":{"ids":[id]}}))
                .0,
            200
        );
        assert_eq!(engine.call(fresh).0["status"], 404);
        assert_eq!(engine.call(stl(&kept)).0["status"], 200);
    }

    #[test]
    fn surgical_mesh_pipe_roundtrip_extract_split_centerline_sdf_stl_release() {
        let mut engine = Engine::start();
        let (nx, ny, nz) = (28usize, 28, 40);
        let mut raw = Vec::with_capacity(nx * ny * nz * 2);
        for z in 0..nz {
            for y in 0..ny {
                for x in 0..nx {
                    let dx = x as f64 - 14.0;
                    let dy = y as f64 - 14.0;
                    let r = (dx * dx + dy * dy).sqrt();
                    let hu: i16 = if (4..36).contains(&z) && r <= 9.0 {
                        if r < 4.5 { 30 } else { 1200 }
                    } else {
                        50
                    };
                    raw.extend_from_slice(&hu.to_le_bytes());
                }
            }
        }
        let (head, body) = engine.call_with_data(
            json!({
                "op": "meshExtractRaw",
                "body": {
                    "dims": [nx, ny, nz],
                    "affine": [[1.0, 0.0, 0.0, -14.0], [0.0, 1.0, 0.0, -14.0], [0.0, 0.0, 1.0, 0.0], [0.0, 0.0, 0.0, 1.0]],
                    "pixelType": "int16",
                    "thresholdHu": 625.0,
                    "includeCortex": true,
                    "buildBvh": true,
                    "includeGeometry": true
                }
            }),
            &raw,
        );
        assert_eq!(head["status"], json!(200));
        let (meta, bundle) = decode_framed(&body);
        assert_eq!(meta["periosteum"]["watertight"], json!(true));
        assert_eq!(meta["endosteum"]["watertight"], json!(true));
        assert_eq!(meta["cortex"]["watertight"], json!(true));
        assert!(bundle.len() > 100);
        let endo_h = meta["endosteumHandle"].as_u64().unwrap();
        let cortex_h = meta["cortexHandle"].as_u64().unwrap();

        let (st_cl, cl) = engine.json(json!({
            "op": "meshCenterline",
            "body": { "handle": endo_h, "axisHint": [0.0, 0.0, 1.0], "stepMm": 2.0, "trimMm": 4.0 }
        }));
        assert_eq!(st_cl, 200);
        assert!((cl["meanRadiusMm"].as_f64().unwrap() - 4.5).abs() < 0.45);

        let (st_sdf, sdf) = engine.json(json!({
            "op": "meshSdf",
            "body": { "handle": endo_h, "points": [[0.0, 0.0, 20.0], [10.0, 0.0, 20.0]] }
        }));
        assert_eq!(st_sdf, 200);
        assert!(sdf["hits"][0]["signedDistance"].as_f64().unwrap() < -3.5);
        assert!(sdf["hits"][1]["signedDistance"].as_f64().unwrap() > 4.5);

        let (sp_head, sp_body) = engine.call(json!({
            "op": "meshSplit",
            "body": { "handle": cortex_h, "origin": [0.0, 0.0, 20.0], "normal": [0.0, 0.0, 1.0] }
        }));
        assert_eq!(sp_head["status"], json!(200));
        let (sp_meta, _) = decode_framed(&sp_body);
        assert_eq!(sp_meta["cutLoopCount"], json!(2));
        assert_eq!(sp_meta["positive"]["watertight"], json!(true));
        assert_eq!(sp_meta["negative"]["watertight"], json!(true));

        let (stl_head, stl_bytes) = engine.call(json!({
            "op": "meshStl",
            "body": { "handle": cortex_h }
        }));
        assert_eq!(stl_head["status"], json!(200));
        assert_eq!(
            &stl_bytes[0..80],
            veacom_core::mesh::stl::SANITIZED_STL_HEADER
        );

        let (st_rel, rel) = engine.json(json!({
            "op": "meshRelease",
            "body": { "all": true }
        }));
        assert_eq!(st_rel, 200);
        assert_eq!(rel["storeBytes"], json!(0));
        assert_eq!(rel["remainingHandles"], json!(0));
    }
}
