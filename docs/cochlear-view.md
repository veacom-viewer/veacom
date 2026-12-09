# Cochlear view (research)

A first view for cochlear implant planning on a temporal-bone CT. The reader measures the cochlea's basal turn and VEAcom
computes from it. Nothing is placed automatically. Only in the 3D view, and only when asked, a research model outlines the
inner ear and VEAcom measures the cochlea on that outline ([The inner ear in 3D](#the-inner-ear-in-3d)).

It is a research feature, off by default. To turn it on, open the display panel (the side panel button at the top right)
and tick **Cochlea measurement** under **Research**. VEAcom then says once that it is a research feature, not for
clinical use, and the rows join the temporal-bone checklist at once, as its last group. Whenever they come into the list
shown, the list goes down to them and the bar under it shows Cochlea A until a row is picked. A checklist showing the
sinus list does not change. A CT whose descriptions name no checklist starts on the temporal-bone list while the feature
is on, where it otherwise starts on the sinus list; once the reader has marked, measured or chosen anything in it, it
stays on the list it is on. The switch is kept with the other workspace settings, for this user on this computer, from
one start to the next. With it off, VEAcom is unchanged.

Code: `src/imaging/cochlea.ts` (formulas), `src/ui/cochleaReading.ts` and `src/components/CochleaReadout.tsx` (the
readout), the `cochleaA` and `cochleaB` calipers in `src/imaging/calipers.ts`, `src/ui/research.ts` (the switch, a workspace setting). Check:
`tools/check-cochlear-view.cjs` on the synthetic temporal-bone CT of `tools/fixtures/make-temporal-study.mjs`. The 3D
inner ear's code is listed in its section.

## The view

The field's standard is the consensus cochlear coordinate system (Verbist 2010, PMID 20147866). It is built on the
"Cochlear View", the plane of the basal turn, with its z axis through the modiolus and 0° at the centre of the round
window. In VEAcom that is the three-plane MPR:

1. **Open the three planes** (M). The panes go through the crosshair; put it on the modiolus.
2. **Turn the coronal plane into the basal turn.** Drag the handles on its line in the other two panes. Each drag turns
   both other planes about the pane's normal, so the three stay square and the crosshair stays where they cross. The axial
   and sagittal panes become the two sections through the modiolar axis. Shift turns in 5° steps, Ctrl in 10°.
3. **Give the cochlear view a 1 mm MinIP**: Thick slab, MinIP, 1 mm. The 1 mm entry is only there with the feature on.
4. **Measure A and B** from the temporal-bone checklist (the assessment button on a CT). Its "Cochlea · research" rows
   have no answers; each side's Measure starts a caliper on the active pane:
   - A: click the centre of the round window, then the outer wall opposite, through the modiolar axis.
   - B: click the outer wall at right angles to A, through the axis, then the outer wall on the other side.

   Points stay where they are clicked. The line is drawn on the image and named ("Cochlea A right 9.21 mm"). It is kept
   with its plane and recovered with the study's other measurements. Moving a point measures again. A line that cannot
   be measured, such as one whose two points were moved onto each other, says Unavailable in its side's cell and does
   not count as measured. Its label on the image says why, and so does the copy when the row's other side is measured.

   Turning the feature off ends a caliper under way for one of these rows. Turning it on ends one under way for a row
   of the sinus list where that turns the checklist to the temporal-bone list.

An arrangement cannot do steps 1 to 3. A pane's plane in an arrangement is axial, coronal or sagittal, never tilted. The
tilt handles exist only in the three-plane MPR, and an arranged screen leaves it. A tilt written into data would be a guess
anyway: the plane differs per ear and per head position.

## The readout

Under the A and B rows, in the checklist's Right and Left columns:

- the angle between A and B;
- the length of the outer (lateral) wall to one and two turns;
- the angle reached by an array inserted 20, 24, 28 and 31.5 mm along the lateral wall.

Each estimate is marked ≈. Its line gives the published mean absolute error. An angle past the fitted range, or a side
with no estimate, says so in words, without the mark. B far from right angles to A, or not crossing it, is said in a
word beside the angle. A dismissible caution box gives the
source, the reader spread in A and the angle's assumptions. Copy for the report and the theatre card give A and B, not
the estimates.

### Formulas

Schurzig D, et al. OTO Open 2018;2(4), PMID 30719505, full text PMC6348517. The equations below were checked against
its full text (Europe PMC's MathML).

| | Formula | Paper |
| --- | --- | --- |
| First turn, mm | BTL = 1.18 A + 2.69 B − √(0.72 A B) | Equation 1 |
| Share of BTL at angle θ, % | p(θ) = 8.3·10⁻⁸ θ³ − 2.4·10⁻⁴ θ² + 0.34 θ + 3.7 | Equation 7 |
| Length to θ, mm | BTL · p(θ) / 100; two turns at θ = 720° | Equation 2 |
| Electrode path | BTL_i from A − 0.7 and B − 0.7 (a 0.35 mm array radius, MED-EL FLEX) | Equations 3 to 5 |
| Angle at inserted length L | p(θ) = 100 L / BTL_i, solved for θ by bisection | Equation 6 |

p rises everywhere (its derivative has no real root), so every length has one angle. The paper fitted it over 0° to
900°; past that the readout says "Over 900°, beyond the fitted range". The readout's first turn is BTL itself
(Equation 1, which the paper sets at 100%). The fitted p(360°) gives 98.9% of it; the two are left as published.

### Errors and limits

- **Lengths:** mean absolute error 0.12 ± 0.10, 0.38 ± 0.26 and 0.71 ± 0.43 mm at 1, 1.5 and 2 turns, against
  lateral-wall tracings on micro-CT of 20 temporal bones (abstract). This is the formula's own error, with A and B taken
  from the same micro-CT.
- **Readers:** four specialists measuring A on clinical CT of 20 cadaveric cochleae differed from each other by 0.77 ±
  0.42 mm on average on standard views and by 0.90 ± 0.31 mm on multiplanar reconstructions (mean absolute difference
  between readers; Iyaniwura 2017, PMID 28383464). These are averages, not limits: two readers can be further apart.
  0.9 mm in A moves the first turn by about 0.7 mm and two turns by about 1.1 mm (dBTL/dA = 1.18 − √(0.72 B/A)/2, about
  0.8). The box gives this for the side shown, so the 0.12 mm is not read as the whole uncertainty.
- **Angles:** predicted against post-operative insertion angle in 47 patients on cone-beam CT, mean absolute deviation 27°.
  The abstract gives ± 18°, the results section ± 22°. A and B were measured by hand there, so this figure includes the
  reader. It assumes a lateral-wall array 0.35 mm off the wall, inserted at the round window.
- **Anatomy:** validated on normal cochleae only; the paper expects a malformation to cost accuracy.

### Checks of A and B together

These limits are VEAcom's own, not published ones (`src/imaging/cochlea.ts`):

- B lies on A's plane when the two planes are within 2° and B's points within 0.5 mm of A's plane (half the 1 mm slab).
  Otherwise the side has no estimate, and the box says why.
- B more than 10° from right angles to A is said beside the angle and in the box.
- A and B that do not cross (within 0.25 mm of either end) are said in the box. Both should pass through the modiolar
  axis.

## Electrode contacts

Under the estimates, the reader can choose a maker's array and a depth. The readout then says where each contact lands,
as an angle from the round window with a range, on each side measured. Code: `src/imaging/electrodes.ts`, a port of
`fit.py` from the research repository (`cochlea-autoresearch/fit`), and `src/ui/electrodeReading.ts`. Tests:
`tests/electrodes.test.ts`, against `fit.py`'s own vectors (`tests/fixtures/electrode-fit-vectors.json`), to 10⁻⁴.

**The table.** `src/imaging/electrode-arrays.json` is shipped unchanged from the research repository, so every value keeps
its source: the document, the page, the day it was read (30 Nov 2026) and a short quote, or for a derived value its
inputs and arithmetic. It lists 20 arrays of MED-EL, Cochlear, Advanced Bionics and Oticon Medical. What the readout can
say depends on what the maker publishes:

| Mode | Arrays | What the readout shows |
| --- | --- | --- |
| anchored | AB HiFocus SlimJ, MED-EL Standard, MED-EL FLEX28 | every contact, with its range; FLEX28's first channel sits 1.2 mm behind the tip by a clinical paper (Mertens 2020), not by MED-EL, and Standard's by its predecessor's 2001 FDA summary |
| bracket | MED-EL FLEX20, 24, 26, SOFT, 34 | each channel at the two extremes (last channel at the marker, first channel at the tip), as MED-EL does not publish the tip offset |
| tip only | Cochlear Slim Straight, Slim 20 | the tip and the last contact |
| none | pre-curved and mid-scala arrays, FORM24, FORM19, Medium, Compressed, Hybrid L24, Oticon | one line with the table's reason |

**Depths.** To the marker; to a further marker where the array has one; and with 1 to 3 contacts left outside the round
window. With contacts outside, only the spacing matters, so a FLEX array gets one angle per channel, and its tip is not
placed.

**Each angle.** The same model as the readout above (Schurzig 2018, a straight lateral-wall array 0.35 mm off the wall,
inserted at the round window), at each contact's distance from the tip. Its range is ± 1.645 standard deviations of the
formula's error (27° mean absolute deviation as a standard deviation) and of the readers' spread in A (Iyaniwura 2017),
combined in quadrature: about 9 in 10 if the errors were normal, not checked on patients. B's spread is not in it, so it
is a lower bound. An array of another radius than MED-EL FLEX's has its formula borrowed: the box says how far the apical
contact moves with the array's own tip and base radius, never folded into the estimate.

**Words.** Past 900° a contact reads "Over 900°, beyond the fitted range"; before the fit's start (about 0.8 mm in) "At the
round window"; left outside "Outside the cochlea". The choice of array lives in the readout while the study is open, and
Copy for the report and the theatre card do not give it.

## The inner ear in 3D

With the switch on, the 3D view of a CT has an **Inner ear** button, in the desktop app and in the browser version. It runs the research model f0s0 of the
cochlea research repository (`cochlea-autoresearch/view3d`), measures the cochlea on the model's outline, and draws both
in front of the volume. Its panel says "Research only, not for clinical use" while it is open. The scene's height sets
how large the model is drawn (a perspective camera with a fixed vertical angle), so the panel takes width, not height:
it sits beside the scene while the two share 660 px or more, 330 px wide where the scene keeps 570 px and down to 260 px
in a narrower 3D view (the 3D view takes 55% of the window). Narrower still, as when the region editor is open, it goes
under the scene, the scene keeping at least 65% of the height and the panel scrolling by itself. The example ears'
panel follows the same rule.
Each step is a port of the research code:

1. The locator network finds the cochlea on a 64³ canvas of 0.8 mm at the middle of the scan or of the 3D view's crop,
   or on the cochlea the ear finder found (Both ears, below).
2. The measurer network reads a 96³ crop of 0.2 mm about it: the shares of cochlea and of the rest of the labyrinth, and
   heat-maps of the round window and the apex.
3. The outline is the 0.5 level of the summed shares, upsampled to 0.1 mm. Its surface: marching tetrahedra, then Taubin
   smoothing that moves no vertex more than 0.1 mm.
4. The engine measures the cochlea on the outline (`native/src/cochlea`, the Rust port of `reference.py` with its parity
   fixtures), from the round window heat-map's raw peak.
5. The scene: the axis, the round window, A and B, the first turn's outer wall by angle, and the wall past 360°.

The networks run in onnxruntime-web's WebAssembly build, in a worker; the measurement runs in the engine, natively on
the desktop and as WebAssembly in the browser (`web/engine`, `measureCochlea`). It does not use the research repository's
earlier head finder (`p2_H_*`), whose training marks (CADS) have an open licence question; the ear finder's data and
their terms are under Both ears. Code: `src/imaging/innerEar.ts` (inputs and outputs),
`src/imaging/innerEar.worker.ts` (the networks, the outline and its surface), `src/imaging/innerEarMesh.ts`,
`src/imaging/cochleaScene.ts`, `src/imaging/earFinder.ts` (the ear finder), `src/ui/innerEar3d.ts` (the run),
`src/ui/innerEarScene.ts` and `src/components/InnerEarPanel.tsx` (the drawing and its panel),
`electron/cochlea-model.cjs` (the models' files).

**Both ears.** On a region 120 mm or more from the patient's right to left (the scan, or the 3D view's crop), which holds
a whole head or both temporal bones, the ear finder finds both cochleae first. A narrower region goes straight to the
locator, as above. The 120 mm is the research card's rule for this network. The card keeps a volume cropped to one
temporal bone (about 36 to 60 mm) away from the finder, for a one-ear finder of its own, and names no rule for the
widths between; here every narrower region goes to the inner-ear model's locator. A region of that width can
still hold both ears, and the locator's cube about its middle then lies between them: crop around one ear.

- **The network** is OtoLocate-Head v5 of the cochlea research repository (`otoworld`), trained on the DeepMind TCIA
  head and neck CTs, released under CC BY 4.0, and on unmarked TotalSegmentator CTs (CC BY 4.0). As of December 2026,
  TCIA lists the DeepMind set's source images (Head-Neck Cetuximab, TCGA-HNSC) under its Restricted licence. It reads a
  256 mm cube of 2 mm voxels in the RAS frame and gives each cochlea a heat-map and offsets on a 4 mm grid.
  `src/imaging/earFinder.ts` ports the steps around it: the cube framed on the skull, the scan sampled into it, and each
  cochlea decoded. The image and its mirror image are each read, and each cochlea is the mean of the two, weighted by
  their peaks.
- **A pair is taken** only when it is plausible and the finder is sure of it. Plausible: 50 to 115 mm apart, the right
  cochlea at least 40 mm to the patient's right of the left one, their heights within 35 mm. Sure: each cochlea found
  at a peak of 0.65 or more and found again within 3.5 mm in the mirror image. These are two of the tests by which the
  research code took the finder's own answers on unmarked CTs as training labels; its others there, a tighter geometry
  and bone around each point, picked labels from adult CTs and are left out. Otherwise the panel says the finder could
  not find both ears with certainty and asks for a crop around one ear.
- **The reader picks the ear** with a Right and Left switch above the panel. The locator's canvas then lies on that
  cochlea, and the model outlines that ear; the switch outlines the other. Cancel goes back to the choice. The panel's
  About section says how far apart the finder put the cochleae, how far its mirror image moved this one, and how far
  from the finder's point the locator found the cochlea.
- **The two must agree.** When the locator finds the cochlea more than 5 mm from the finder's point, the panel says so
  and nothing is measured (`earFinder.strayMm`). On its test the finder lay at most 2.28 mm from the centroid of the
  contoured cochlea, and the locator within 2.04 mm of Wimmer F11's point C, on the modiolus at the basal turn, down to
  1 mm voxels and in any voxel order. Those are two different points, so the limit is no strict bound, and how often it
  refuses a good CT is unmeasured. The outline cannot tell a lost locator: the measurer draws one even on a crop of air
  (the hand checks below). Nor can the finder's certainty: on a synthetic head (the formula head of
  `tests/earFinder.test.ts`, with two 1800 HU spheres where the temporal bones lie, as a 0.8 mm DICOM series) it took a
  pair inside the spheres at peaks of 0.83 and 0.81, found again within 1.3 mm in the mirror image, and the limit then
  refused both ears (35.7 and 35.5 mm).

**Measured and estimated.** Solid means measured on this scan's model outline: the axis, the round window, A, B and the
outer wall from 0° to 360°, coloured by angle. On clinical CT only the first turn is measured, so the wall past 360° is
dotted in the estimate colour, the theme's caution colour (Schurzig 2018, Eq. 7). Where an electrode lands is the
panel's electrode table, from these A and B, as in the checklist and the example ears. Its angles read "≈" without a
range: the spread fit.py states for "A and B from the research model" is phase 2's arm S, not f0s0, so no error is
stated for this model. These A and B are the model's and stay apart from the reader's in the checklist.

**The panel** holds A, B and the first turn, the legend, a See-through switch, a Bone switch (the bone dimmed behind the
meshes, or none), the electrode table with one line under it and its other cautions in a closed Details, and, closed,
what the model searched and how long it took. "Down the axis" joins the 3D view's Front, Side and Top while the inner ear
shows.

**The surface** is the research demo's cast by default: matte ivory and opaque, the material of the example ears' inner
ear. A and B lie inside it, so their words go with it; the round window and the wall's angles stay, as on the demo's
cast. See-through turns it to glass, through which the axis, A and B and the wall show with all their words. Either way
it is shaded as the demo shades it: by the outline field's own gradient, on the measurer's 0.2 mm grid, at each vertex
(`fieldNormals`, a port of `field_normals` with its vectors). That is shading only. The mesh is still the 0.1 mm one
that the volume comes from. The demo also draws a coarser, smoother display mesh (0.2 mm grid, 60 Taubin passes),
baked shadows and a physical material. None of these is ported, so the outline's edge can still show the 0.1 mm grid.

**When it fails.** As the research code's failure rule says: no outline, a measurement that raises, or no A, B or
first-turn length; after the ear finder, also a locator that disagrees with it (Both ears). The panel gives the reason.
The locator looks only within 25.6 mm of its canvas' middle, so where the ear finder does not run or finds no pair, the
reader crops the 3D view around one ear (Crop, or Around point). On the synthetic temporal-bone CT the measurement gives
no first-turn length, and the panel says so. The measurer sees a 19.2 mm cube, so the semicircular canals end in a flat
cut at its edges (3 to 8% of the labelled labyrinth on six Wimmer CTs).

**The models' files** are not in the repository. They live on Hugging Face, each with a model card:
[ainergiz/veacom-inner-ear](https://huggingface.co/ainergiz/veacom-inner-ear) holds the f0s0 copy, trained on simulated
scans of the Stebani set (CC BY 4.0) and exported with `view3d/onnx_check.py`;
[ainergiz/veacom-ear-finder](https://huggingface.co/ainergiz/veacom-ear-finder) holds the ear finder
(`otolocate_head_v5_ccby_fp16.onnx`, 6.1 MB).
- **Pinned:** `electron/cochlea-model.json` and `electron/ear-finder-model.json` pin each repository's revision and each
  file's size and SHA-256.
- **Downloaded:** the first time the reader presses Inner ear, the desktop app downloads the files it needs from
  `viewer.veacom.app/models/`, whose Worker hands out exactly those files (`electron/model-files.cjs`,
  `web/site/worker.js`).
- **Kept:** each file is checked and kept in `userData/cochlea-model/<sha256>.onnx`.
- **In the browser version:** the page reads the same files from its own site's `models/` (`src/web/cochleaModel.ts`),
  checks them and keeps them in Cache Storage.
- **Development:** they are also read from the folder that `VEACOM_COCHLEA_MODEL_DIR` names (`f0s0_loc.onnx`,
  `f0s0_fine.onnx`, `otolocate_head_v5_ccby_fp16.onnx`).
- **When the download fails,** the panel says so and why, in the reader's language: no answer, a site that answered
  without the file (with its HTTP status), a request sent to another address, or a file that is not the pinned one.
- **Cancel** stops a download under way, in the main process or the browser's fetch (`cochlea:cancel`), as closing the
  3D view or changing the series does (`tests/innerEarDownload.test.ts`). Files already checked stay kept.

**Checks.** Unit tests compare the inputs with the research functions (`tests/innerEar.test.ts`) and the surface and the
scene with the hand-over's vectors (`tests/innerEarMesh.test.ts`, `tests/cochleaScene.test.ts`), and check the drawing
(`tests/innerEarScene.test.ts`) and the file loader (`tests/cochlea-model.test.ts`). `tests/earFinder.test.ts` compares
the ear finder's framing, input, decoding and joining with the research functions' own output on formula scans and
logits, and checks the rule for a pair, the 5 mm agreement limit and the 120 mm routing. `tools/check-cochlear-view.cjs`
checks the button, Cancel during the first download and the message of a failed download: it keeps the download from
arriving and never runs the model, and on its CT of one temporal bone the app asks only for the model's own files. With the files, in the desktop app on
30 Nov 2026:

- The hand-over's model vectors: the locator's channel sums within 2.6 × 10⁻⁵ of torch, the measurer's within
  3.6 × 10⁻⁴. That misses the hand-over's 10⁻⁴ mark. ONNX Runtime on the CPU meets it on the same inputs (1.2 × 10⁻⁵),
  so the gap is in the WebAssembly kernels.
- End to end on the open Wimmer F11 clinical CT, against the research pipeline: 156,466 outline voxels against 156,487;
  the round window 0.001 mm and the frame's origin 0.002 mm apart; A 8.3746 against 8.3760 mm, B 6.4329 against
  6.4331 mm, the first turn 21.1536 against 21.1515 mm.
- The export check records one outline voxel in 884,736 that flips between torch and ONNX Runtime on a real crop.
- A run takes about 12 s, 8.9 s of it the measurer, on one thread: the app is not cross-origin isolated, so
  onnxruntime-web runs single-threaded. The first run adds about 0.2 s to load the networks.

The ear finder, on 3 Dec 2026, on a whole-body CT of the TotalSegmentator set (CC BY 4.0, 1.5 mm voxels; one of the
200 scans of the finder's self-training, so not a test of it):

- The port with onnxruntime-web against the research pipeline with ONNX Runtime on the CPU: both cochleae within
  0.001 mm, the peaks within 4 × 10⁻⁵. In the desktop app (the test harness's `ears()`), with the CT written as a DICOM
  series in scanner order: within 0.5 mm. The series holds HU as whole numbers and the framing may start its samples
  elsewhere; which of the two moves the points was not measured. Both points lie at fluid density inside the otic
  capsule, the right one on the patient's right.
- No pair was taken on crops without both ears: the torso, the neck and chest, the skull base down, the head from 10 mm
  above the ears, and four crops holding one ear. On the brain above the ears the finder gave a plausible pair 70 mm
  apart, 104 mm from the ears, at peaks of 0.31 and 0.17: the peak rule refuses it.
- Slabs of both temporal bones, ±20 and ±35 mm high, the full width or a 220 or 160 mm square, and a head and neck
  crop gave the same points within 0.3 to 1.6 mm.
- The finder's two passes took 1.9 s in the app, after 0.6 s to load it; the framing and its input 0.1 s.
- In the browser version (`dist-web` served by `web/serve.mjs` with the three files under `models/`, headless Chrome):
  the same points and peaks as the desktop app, and the same refusal on each ear (below). The page is cross-origin
  isolated, so onnxruntime-web runs threaded there: both passes took 0.4 s, after 0.4 s to load the finder. The page
  kept the three files in Cache Storage and fetched none of them again after a reload.
- f0s0's locator, on canvases about these points, found its cochlea 18.4 mm away on both ears, so the panel says the two
  disagree and measures nothing (before that check, the measurement failed on both ears). On the CT as the research code
  stores it, rows and columns the other way round, the distances were 10.3 and 25 mm: the locator lays its canvas along
  the scan's own axes, as the research code does. Rounding HU to whole numbers changed neither. Resolution explains the
  failure, and the voxel order only moves a locator that is already lost. On the Wimmer F11 CT, blurred to a point
  spread as wide as the new voxels and resampled, the locator found the cochlea within 1.4 mm at 0.4, 0.6 and 1.0 mm,
  and the outline kept 93 to 99% of its volume (A, B and the first turn were not measured on these). In each of the 48
  voxel orders a file may use (the axes in any order, each forward or reversed), it stayed within 1.5 mm of C as shipped
  and 2.04 mm at 1.0 mm. At 1.5 mm its peak fell to 0.27, 37 mm away (32 to 43 mm with each axis forward or reversed),
  where the measurer's crop held only air and still gave a 193 mm³ outline: an outline alone is no check. On F11 as
  shipped, canvases moved 2 to 5 mm in 22 directions moved the locator's peak by 0.29 mm at most.

**Before a release:** the vectors' gap needs a look, and a run needs threads to be fast. Nothing here has been tried on
a patient's CT, and the two networks have not run together on a CT of both ears at 1 mm or finer: the locator is known
to work on crops of one temporal bone, and whether it finds the cochlea on a canvas full of head is unmeasured. So no
ear has yet been outlined after the finder, and how often the 5 mm agreement limit refuses a good CT is unknown. A CT
coarser than 1 mm gets no warning before the run. The files are published, CC BY 4.0, with the Stebani set and the
DeepMind TCIA set credited on the model cards; the ear finder's card also says that TCIA now lists the images of both
TCIA collections under its Restricted licence.

## Example ears: surrounding anatomy (preview)

With the switch on, the desktop app's Research section offers two example ears, GAMMA (left) and ZETA (right): ears of
the OpenEar library (cone-beam CT, Sieber et al. 2019, CC BY 4.0) whose structures the cochlea research repository
outlined. The files carry no scan, so their pane draws meshes only, under "Research preview. Not for clinical use."

- **What shows.** At first, what the file shows at start: the inner ear, the facial nerve, the chorda and the ossicles.
  A list beside the scene switches each structure, grouped as Inner ear, Nerves, Ossicles, Vessels, and Canal and drum.
  A mesh is built the first time it shows, so the sinus and dura costs nothing until then.
- **Colour** says the kind of structure and nothing else, from the `--anatomy-*` tokens in `src/theme.css`: the inner
  ear in the inner-ear view's cast, ivory ossicles, one yellow for the nerves (the chorda a lighter tint), and a muted
  red artery. The sinus and dura (tinted muted blue), the canal and the drum are translucent layers, so they bury
  nothing. A less certain outline (a median overlap with experts' outlines under 0.65 over seven bones) is hatched.
  Hatching is the one mark for all four such structures, because lighter tints and translucency already belong to kinds.
- **Pieces.** The model returns some structures in pieces. The file's `solid_triangle_count` first triangles are the
  substantial pieces, drawn in the structure's style; the stray pieces after them are hatched, whatever the structure's
  certainty. Where the file says `has_gaps` (two or more substantial pieces), the list says "has gaps" beside the name.
  Nothing is joined and nothing is hidden.
- **Facial recess line (preview).** The file's planned line for a 1.8 mm drill, aimed at the round window, with a faint
  ring of the drill's own width square to it at the level of the two labels. At the file's closest points, two words
  give the facial nerve's and the chorda's clearance: the distance less the drill's radius, so it also reads by eye as
  the gap between the ring and each nerve. The distances run to the drawn surfaces; nothing checks them against the true
  nerve, and no verdict is shown.
- **Views.** Whole looks from the side of the head, head up, and frames what shows with a small margin. Facial recess
  looks down the line from behind its entry. Round window looks along the line at the round window, about 12 mm across,
  and marks it with a ring and its name: a reference point from the scan's own outline.
  Head up and the sides come from the file's rotation, which the research repository estimated from the anatomy (the
  scans lie in their grinding block's frame), so the pane says "Orientation estimated" and gives no angle from it. A move
  eases over 150 ms, at once when the system asks for reduced motion; the inner-ear view's "Down the axis" now eases the
  same way (`src/ui/cameraView.ts`).
- **Numbers.** A, B and the first-turn length from the file, and the electrode table from that A and B. Its angles show
  without a range, with one line saying why: fit.py states no error for that model on these ears. Its other cautions wait
  in a closed Details. The numbers were measured by the research repository's final cochlea model
  (`phase3/openear_test.json`), whose locator weights are the `p2_H_*` head finder trained on CADS marks, which has an
  open licence question. VEAcom shows the numbers only and runs no part of that model.
- **About this preview** gives the scan's credit, each outline's overlap with experts' outlines (this ear, and the
  median over seven bones), and the rule for less certain.

The files are not in this repository, and VEAcom never downloads them: the outlines have an open licence question. The
desktop app reads `userData/example-ears/`, or for development the folder that `VEACOM_EXAMPLE_EAR_DIR` names
(`ear_GAMMA.json`, `ear_ZETA.json`), and checks each file before drawing it: its format, every number it gives, every
triangle's indices, both overlap scores of every structure, at most 32 MB, a rotation without a mirror. A recess line
may come without a neighbour's distance or label points and is then drawn without them. A file that fails a check
is not drawn: the pane says why in the reader's language (not JSON, another kind of file, another ear, too large, there
but not opened, or a value missing or out of range, named as the file names it). Without the files the pane says the
example ears are not on this computer. Code: `electron/example-ears.cjs`, `src/ui/exampleEar.ts`, `src/ui/anatomyScene.ts`, `src/ui/anatomyViews.ts`,
`src/components/ExampleEarView.tsx` and `src/components/ElectrodeTable.tsx`. Tests: `tests/example-ears.test.ts`,
`tests/exampleEar.test.ts`, `tests/anatomyScene.test.ts`, on a synthetic ear. `tools/check-cochlear-view.cjs` checks the
way in, the missing files, and the pane's text and layout on a synthetic file and on one it refuses; it does not look
at the drawing.

## Known limits

- A slab takes the samples whose centres lie within half its thickness, one plane step apart. Where the plane's step
  along its normal is over 0.5 mm, a 1 mm slab is one sample, and the corner still says MinIP 1 mm. On a temporal-bone
  grid of 0.3 × 0.3 × 0.4 mm the cochlear view takes three.
- The checklist, and so the A and B records, live in memory while the viewer is open, as the CLOSE calipers' do. The
  measurements themselves are recovered.
- Show does not set the view up: the reader opens the three planes and the slab as above.
- Nothing here has been tried on a patient's scan.
