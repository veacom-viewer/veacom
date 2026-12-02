# Lower-limb deformity planning

The deformity plan measures the frontal-plane alignment of a leg on a standing long-leg radiograph, runs Paley's
malalignment test, finds the CORA of each bone and simulates an osteotomy that the film measures again as it moves. It is
Phase 0 and Phase 1 of the November 2026 feasibility study: correct calibration and side on every radiograph, and the
manual planning kit. Every point the reader places is also a training label (docs/deformity-labels.md).

Code: `native/src/projection.rs` (calibration, side and orientation in the engine), `src/imaging/radiograph.ts` (their
names in the interface), `src/imaging/deformity/` (the geometry kernel), `src/ui/deformity*.ts` (plans, files, report)
and `src/components/Deformity*.tsx` (panel and drawing). Checks: `tests/radiograph.test.ts`, `tests/deformity.test.ts`,
`tests/deformity-plan.test.ts`, the engine's `projection` tests, and `tools/check-deformity-plan.cjs` on the synthetic films
of `tools/fixtures/make-longleg-study.mjs` and, for suggestions, two real films from Mendeley Data
(`tools/fixtures/fetch-mendeley-films.mjs`, docs/landmark-model.md).

## Calibration of every radiograph

A projection radiograph (CR, DX, MG, IO, PX, RG, XA, RF, or any image with Imager Pixel Spacing) measures with the spacing
PS3.3 10.7.1.1 and C.8.11.4 give, and the engine says which with each frame:

| Tags | Spacing used | Named |
| --- | --- | --- |
| Pixel Spacing that differs from Imager Pixel Spacing, or a Pixel Spacing Calibration Type of GEOMETRY or FIDUCIAL (other text is kept and claims nothing) | Pixel Spacing | "Calibrated for magnification (GEOMETRY)", "Calibrated on an object (FIDUCIAL)" or "Calibrated, method not stated"; after a length "calibrated" |
| Imager Pixel Spacing alone, with an Estimated Radiographic Magnification Factor of at least 1 | Imager Pixel Spacing ÷ ERMF | "Detector ÷ ERMF 1.10: table depth"; "ERMF ×1.10" |
| Imager Pixel Spacing alone, or equal to Pixel Spacing (with or without an ERMF) | Imager Pixel Spacing | "Detector plane, not corrected"; "detector plane" |
| Pixel Spacing alone | Pixel Spacing | "Pixel Spacing: correction not stated"; "calibration not stated" |
| Nominal Scanned Pixel Spacing, alone or equal to Pixel Spacing | Spacing on the scanned film | "Nominal spacing on the scanned film" |
| None | pixels | "Pixels only"; lengths in px |

- Imager Pixel Spacing is at the detector's front plane and is never adjusted for magnification (C.8.11.4): lengths
  measured with it are magnified, about 5% on a standing film (Sabharwal 2006).
- The ERMF is SID/SOD with SOD measured to the table or bucky (C.8.11.5), so it corrects to that depth, not the bone's.
  Where Imager Pixel Spacing is the only spacing it is applied, as the IHE Mammography Image profile asks, and named;
  those films measured in pixels only before. Pixel Spacing equal to Imager Pixel Spacing keeps its own millimetres, as
  before, now named the detector plane: applying the factor there too would change existing numbers, which waits for
  the owner. A factor below 1 or not a number is left out with a note.
- Pixel Spacing that differs from Nominal Scanned Pixel Spacing also indicates correction (10.7.1.1). Pixel Spacing alone leaves correction unknown.
- CT, MR, PET and the other cross-sections keep their Pixel Spacing; their labels do not change.

The pane names the film's side and calibration bottom left ("Both sides · Detector plane, not corrected"). The side
comes from the frame's, the image's or the series' laterality, in that order (C.7.3.1). Patient Orientation gives the
edge letters where Image Orientation is absent, following the view's flips and turns. Every length, polyline and ROI area
on a projection film carries its calibration after the number.

### Manual calibration

In the plan, Ball and Ruler calibrate the film on an object on it:

- **Ball**: three or more points on the ball's edge (up to eight), a circle fitted to them (Kåsa, refined on the geometric
  distance), and its diameter: 25.0 mm, 25.4 mm (1 inch), 30.0 mm or typed. The panel gives the diameter in pixels, the
  millimetres per pixel, the magnification against Imager Pixel Spacing where the film has it, and how far the points lie
  off the circle. The reader confirms the ball lay at the bones' depth; until then the calibration says it is not
  confirmed. Ball depth dominates the error (5 cm in front or behind shifted a 900 mm length by about 15 mm, Ahrend 2022).
- **Ruler**: two marks and the length between them. A ruler is assumed at the bones' depth like the ball: one lying on
  the detector needs its own factor, which the kit does not supply.

Calibrate sets the film's measurement scale, so every measurement on that film uses it and names it ("ball 25.0 mm").
It holds for that film only (series and frame): the object stands at that film's magnification, so the series' other
films, such as a repeat or a lateral, keep their own spacing and name it. On its film it outranks the Units panel's
known-length scale, which is the series'. It is announced like any calibration, and the inspector's pixel spacing
names it for the film shown. The plan's Remove takes it away; the Units panel's Remove takes away only the series'
scale. Editing a landmark or marker and undoing that edit leaves the applied scale in place. A
known-length calibration made later sets the whole series' scale, replaces the films' ball and ruler calibrations, and
is named as a scale set by hand. Opening a plan restores its saved spacing independently of the editable marker.
Undo and Redo of Open restore that film's plan and calibration together. Changing the viewer's display units keeps the
plan in its physical units. Plan files require the film's SOP Instance UID.

## Opening the plan

The assessment button opens the plan on a DX or CR whose Body Part Examined names the leg (LEG, LOWER LIMB, LOWEXM,
LOWER EXTREMITY), or whose image is at least twice as tall as it is wide, in the place it opens the pre-op checklist on a
CT. No toolbar button or mode is added. A film without a leg body part opens with a caution to check both hips and both
ankles are in the field, never a block (study step S0).

## The plan

A film gets a plan for each leg it shows (one when its laterality names one side); + adds another plan of the same leg,
to compare corrections. Each plan holds one leg's landmarks and an osteotomy.

### Landmarks

| Landmark | Points | Used for |
| --- | --- | --- |
| Femoral head | 3 to 12 on its outline; the hip centre is the fitted circle's centre | mechanical axes, mLPFA, MAD |
| Greater trochanter | its tip | mLPFA |
| Femoral shaft, upper and lower | the middle between the cortices | femoral anatomic axis, aLDFA, AMA |
| Knee centre | the top of the intercondylar notch | mechanical axes, MAD |
| Medial and lateral condyle | their most distal points | distal femoral joint line |
| Medial and lateral plateau | their edges on the joint line | proximal tibial joint line |
| Tibial shaft, upper and lower | the middle between the cortices | tibial anatomic axis |
| Plafond, medial and lateral | its edges on the joint line | distal tibial joint line |
| Ankle centre | the middle of the talar dome | mechanical axes, MAD |

Place points asks for them in this order; a click on the film places the one asked for and moves on. Every point is then a
handle to drag. A row's button places that landmark again, or adds a point to the head's outline. Esc stops. A medial
and lateral pair placed the wrong way round is a warning; the values use the film's side, so they do not turn into their
supplements.

### Suggestions

Suggest landmarks runs the landmark model on the film, on this computer (docs/landmark-model.md), and suggests all 14
landmarks of the active plan's leg, unless the model is not sure of the leg's hip, knee and ankle (as on a film that
stops above the ankles): then it suggests nothing and says so. Eleven were checked on BMPLE's 69 test films: the femoral head, knee centre, condyles, plateau
points and ankle centre against the BMPLE readers' points (note that those readers mark both medial and lateral plateau points inboard of the outer cortical rims, typically near 0.20 and 0.82 of outer plateau width, so the plateau points are checked against an inboard convention rather than outer cortical rims), the lower
femoral shaft against the reader's point, and the other three shaft points against shaft midlines traced between the
cortices. Three were not: the trochanter and the plafond, which the model learnt from synthetic films only. Beside the
button, one line says what the model was trained on and that it
cannot tell children, fixators or implants apart.

- A suggestion is a dashed ring with a cross and a question mark ("K?", "A?"), and the row says "suggested". No axis,
  line or value comes from it.
- An unchecked suggestion is a dashed diamond, its row says "suggested · unchecked", and one line under the button says
  what the shaft points were checked against and which points are unchecked. Accepted as it was, its row still says
  "unchecked", and mLPFA, LDTA or a CORA measured from it says "from an unchecked point" beside it in the panel and the
  report ("unchecked point" in its label on the image), as does the Paley rule in the panel, until the reader moves or
  places that point.
- Accept takes one landmark as it is; Accept all takes every suggestion. Dragging a suggestion (3 px or more) moves it,
  and letting go makes it the landmark, moved (for the head, that point moved and the others accepted). Place on a
  suggested row places the point by hand instead. Clear suggestions removes the ones left. Each of these is one Undo
  step.
- The first press downloads the model once (18 MB), with progress and Cancel; a run takes about half a second in the
  browser and 1.4 s in the desktop app, which runs it on one thread.
- The plan file records which points came from the model, accepted or moved, whether the model's channel was unchecked,
  and whether a suggestion was shown (docs/deformity-labels.md).

### Side

Medial and lateral come from the leg's side and the film's Patient Orientation. A film without it asks where the
patient's right is (image left or right) before any medial or lateral value; the usual AP convention is never assumed.
The reader answers from the film's R/L marker as the pane shows it, so the answer goes through the pane's turn and
left-right flip to the side of the stored image; while the pane is turned near a quarter it cannot be given.

### Values

All values are computed in the film's plane in millimetres (pixels need not be square), or in pixels without a
calibration, when angles assume square pixels and say so.

| Value | Definition | Normal (flagged range) |
| --- | --- | --- |
| mLPFA | at the hip centre, between the femoral mechanical axis and the line to the trochanter's tip | 90° (85–95), POSNA 2020 |
| mLDFA | lateral, between the femoral mechanical axis and the condyle line | 88° (85–90), POSNA; 87 ± 3° Marques Luís; 88 ± 3° Da Cunha |
| aLDFA | lateral, between the femoral anatomic axis and the condyle line | 81° (79–83), POSNA |
| MPTA | medial, between the tibial mechanical axis and the plateau line | 87° (85–90), POSNA |
| LDTA | lateral, between the tibial mechanical axis and the plafond line | 89° (86–92), POSNA |
| JLCA | between the condyle and plateau lines, positive converging medially | 0 ± 2°, POSNA |
| AMA | between the femoral anatomic and mechanical axes | 6 ± 1°, Marques Luís; 7° Fisher |
| HKA | between the femoral and tibial mechanical axes, varus positive | within 3° (Bellemans 2012); Moreland 1987 mean 1.5° R, 1.1° L varus |
| MAD | the knee centre's distance from the hip–ankle line, medial positive | 8 ± 7 mm medial (Paley); 4 ± 2 Marques Luís |
| WBL on plateau | where the hip–ankle line crosses the plateau, % from medial (needs no calibration) | |
| Femur, tibia, limb length | hip to knee, knee to ankle, hip to ankle | |

A value outside its range is written in the caution colour with the word "high" or "low". A value that cannot be given
says what it needs: the landmarks, the patient's right, or a calibration; a medial–lateral pair placed within half a
pixel of each other gives no line and says so. The normal values are data
(`src/imaging/deformity/normals.ts`), with their sources on the row's tooltip.

### Malalignment test and CORA

Paley's test, as a checklist: the MAD says whether the limb is malaligned (outside 1–15 mm medial: varus or valgus; it
needs a calibration), then mLDFA for the femur, MPTA for the tibia, JLCA beyond 2° for the joint, and the femoral and
tibial joint midpoints more than 3 mm apart across the leg (square to its axis) for subluxation. "Not assessable" is an answer, with what it
needs.

The CORA of each bone: the proximal axis drawn from the proximal joint at its normal angle (mLPFA 90° at the hip, MPTA
87° at the knee), the distal axis from the distal joint at its normal angle (mLDFA 88°, LDTA 89°), both mechanical.
They cross at the CORA; the angle between them is the deformity, drawn with the transverse bisector (across the bone,
40 mm each side). The panel gives its distance below the joint, or says it lies outside the bone (a multiapical
deformity or one at the joint). Under 1.5° it is within the joints' normal variation and is not drawn. Without a CORA
the panel says what the bone lacks (landmarks, a pair on one point, the patient's right), and that the axes are
parallel only when nothing is missing.

### Osteotomy

**Auto-plan (AO / Paley)** (`src/imaging/deformity/autoplan.ts`, `src/imaging/deformity/autoplanRules.ts`, headless CLI `tools/autoplan-cli.ts`) evaluates single tibial (HTO), single femoral (DFO), double-level (DFO + HTO) and mid-shaft CORA strategies against a chosen target weight-bearing line (`50%`, `55%`, `62.5%`, `67.5%` or custom, defaulting to `62.5%` in varus and `50%` in neutral/valgus). Target WBL percentage is defined explicitly in `PLATEAU_WIDTH_DEFINITION` between `tibialPlateauMedial` (0%) and `tibialPlateauLateral` (100%) with an optional `plateauRimExtensionSpanRatio` rule (default `0.46` for inboard model plateau points; `0` when plateau rims are placed or moved manually) and `KNEE_CENTRE_CONVENTION` (published `two_point` default: femoral axis to notch top, tibial axis from plateau midpoint; `plateau_midpoint` and `intercondylar_notch_top` selectable), and the chosen target point (`targetWblPoint`) is drawn directly on the tibial plateau on the radiograph so the reader verifies plateau width visually. When a leg is already within `minSingleCutAngle` (`0.5°`) of the requested target WBL, the planner reports `status: "at_target"` rather than `"unavailable"`. Every numerical threshold and geometric offset lives as sourced data in `autoplanRules.ts` (`AUTOPLAN_RULES_VERSION`) with its verified DOI citation (`Paley 2002`, `Fujisawa 1979`, `Lobenhoffer & Agneskirchner 2003`, `Bellemans 2012`, `Feucht 2014`, `Nakayama 2018`, `Schröter 2019`, `Micicoi 2020`, `Lin JPOSNA 2020`, `Feucht 2021`) or an explicit `"Proposal for the surgeons"` status. Strategy choice follows an ordered, surgeon-readable rule list (no arbitrary numeric weights) recorded verbatim in `why`, enforcing editable post-op guardrails (`MPTA 85°–95°`, `mLDFA 85°–90°`, standing knee joint-line obliquity `|KJLO| ≤ 5°` per Nakayama 2018, and single-cut angle `≤ 15°`), favouring the single-level plan at the limit (badge "At the limit", the miss shown, the double-level plan named in `why` as the alternative within every guardrail) when it misses a guardrail by at most `dloSingleMissMinDeg` and a double-level plan meets them all, and the double-level plan above that margin, favouring a single-level plan that is within every guardrail when both bones are outside normal and no double-level plan fits (the angle left outside normal is named), never refusing while a tibial, femoral or double-level candidate is within every guardrail, requiring shaft-midline bend corroboration whenever proximal and distal shaft landmarks are present (and gating unchecked plafond/trochanter landmarks so nothing unchecked silently sets `origin: "diaphyseal"`, listing any contributing unchecked landmarks in `originUncheckedLandmarks`), and returning `status: "no_strategy_within_limits"` with `recommendedId: null` only when no tibial, femoral or double-level strategy meets the guardrails. Correction angle is the primary output; wedge height in mm uses an assumed metaphyseal width (`assumedBoneWidth`) and is labelled approximate until cortices are marked. Optional JLCA compensation subtracts `jlcaCompFactor * (|JLCA| - 2°)` directly from the solved bony cut angle. When optional per-landmark 1-sigma uncertainty (`sigmaMm`, supplied automatically from Stage B v3 suggestions until a landmark is moved by hand) is present, analytic central differences give pre-op `metricSigma` and deterministic seeded Monte Carlo perturbation (`borderlineSampleCount`, default 200) computes strategy `stability`, `borderline` (`flipShare >= 0.15`), `alternativeId`, and covariance-preserving `postSigma`; when absent, uncertainty is `null` and never fabricated. In direct JSON inputs to `tools/autoplan-cli.ts`, `lateral` is a direction vector in image pixel space (the same space as `points`): for anisotropic pixel spacing `[sx, sy]`, a physical vector `(lx, ly)` converts to `[lx / sx, ly / sy]`. A collapsible **Compare strategies** table displays every candidate side by side (limits, cut angles, estimated wedge, post-op mLDFA/MPTA/KJLO/WBL and Monte Carlo stability share); clicking any strategy card or comparison column applies its cuts onto the radiograph in one Undo step for live adjustment. The planner is a research planning aid only: it shows which geometry fits the chosen target if an osteotomy is indicated.

Place the cut takes two clicks: the cortex that opens (or closes), then the hinge's; where a bone has a CORA of 1.5° or
more, **Place at CORA** pre-places a Paley rule 1 cut right through the CORA along its transverse bisector, hinged on
the convex cortex at the CORA angle. Multiple cuts (up to six, e.g. combined DFO + HTO or bifocal tibial cuts) can be
planned on the same leg: their rigid motions compose proximally to distally (`M_0 ∘ M_1 ∘ …`) so intermediate and distal
segments stay joined at every moved hinge and render cleanly without double-drawing or gaps.

The fragment starts as a polygon around the leg below the cut (the cut carried 40% further each side, 25 mm at least,
down to 60 mm past the ankle), never a half-plane, so a film of both legs moves one leg only. **Edit cutout** lets the
reader drag corners, click or double-click edges to insert vertices (up to 32) and right-click or double-click a vertex
to remove it; **Trace cutout** draws a freehand bone-hugging polygon; **Reset cutout** restores the default outline.
Then:

- On the film while simulating, grab the green rotation handle on a moved distal fragment to swing it live, drag the
  moved bone fragment itself to translate along its lateral and distal axes (Shift snaps to 1° or 1 mm, Alt gives fine
  precision), or drag the hinge and cut endpoints live against the subtle CORA bisector to watch Paley's rules respond.
- Opening or closing wedge, the angle and its direction (valgus turns the distal end laterally). Which wedge a cut
  makes follows from the hinge's side and the direction: the first cortex moving away from the proximal fragment opens
  the cut, moving into it closes it. The panel says so when that differs from the wedge chosen, and the report and the
  drawing give the wedge the geometry makes.
- Solve each cut for MAD 0, for the weight-bearing line at 62.5% of the plateau (Fujisawa), or for joint-specific
  targets (`mLDFA 87°` on the femur, `MPTA 87°` and `LDTA 89°` on the tibia) between 45° of varus and valgus, on the
  combined simulated leg: for a double-level correction, solve the femur to `mLDFA 87°` first and then solve the tibia
  to the final WBL or MAD.
- Shift lateral and distal, and lengthen along the bone, in mm, with one-click **Reset shifts**.
- **Planning guides** toggles calibrated millimetre wedge ticks and extended intramedullary shaft reference lines.
- The wedge height at the opening (or closing) cortex, 2 w sin(θ/2) with w the distance from the hinge to that cortex
  (Rolim 2016), and the limb's change in length.
- Paley's rule: 1 with the cut through the CORA and the hinge on its transverse bisector; 2 with the hinge on the
  bisector and the cut away from the CORA; 3 with the hinge more than 5 mm off it, and the translation it leaves,
  2 d sin(θ/2) for a hinge d off the bisector. The distances are in mm, so a film measured in pixels gets no rule.

Every landmark beyond a cut's line, distally along the bone, moves with the cumulative transform of all cuts proximal to
it and the leg is measured again at once (the outline says only which pixels are drawn moved); the panel lists now and
planned side by side, together with a per-cut summary for multi-level plans. The pane shows the moved fragments and the
vacated area uniformly dimmed, carries a crisp angle/wedge HUD near each cut, and says "Simulated". Each fragment is the
film itself, drawn by the pane's renderer with the segment's turn and shift as its view and cut to its outline: no pixel
is changed or copied into a new image, and the fragment can move past the film's edge. Show simulation turns this off
to edit the landmarks it moved.

### Undo, plans and saving

Every change is a step of the viewer's Undo (⌘Z, Ctrl+Z), with the measurements; a drag is one step. Plans stay in
memory while VEAcom is open. Nothing is written to disk unless the reader asks:

- **Save** writes the film's plans as a versioned JSON file (docs/deformity-labels.md) through the system's save dialog,
  or a download in the browser. **Open** reads one back onto the same film, through the page's file input: the reader
  picks the file in the system's dialog and the page receives its contents, never a path. A file for another film, from
  another version, or with a point or value out of range is refused and says why (docs/deformity-labels.md).
- **Report** saves the plan as one A4 picture (PNG): the pane as measured and as simulated, every value with its normal
  range, the calibration and the side, the malalignment test, the CORA and the osteotomy, the patient unless the reader
  hides patient data, and that the correction is simulated.
- **Save and next**, while a folder is being labelled (below), writes the film's plan beside the film and opens the
  next one.

Autosave waits for the approvals the CLOSE checklist records (docs/close-calipers.md, PR #31): the hospital's ethics
committee, its KVKK legal basis and its data protection officer. The plan file has the shape that opt-in would store.
No plan, landmark or value goes to the usage timings: they record only which control was used.

### Labelling a folder

To label many films, such as a public dataset's, the Open menu's **Label a folder of long-leg films** opens them one
after another (`src/ui/labelQueue.ts`, `src/components/LabelQueue.tsx`). It needs the desktop app, or Chrome or Edge to
write beside the films; other browsers download each plan instead.

- **The films** are the DICOM files directly inside the chosen folder (a Part 10 preamble, or a .dcm name), in the order
  a person would number them (2 before 10). Each has a state, read from the plan file beside it,
  `<film's file name>.veacom-plan.json`: no plan, plan saved, plan saved with suggestions shown (any landmark's
  `suggestionShown`), plan saved with no landmark, or a plan file that cannot be read (unsupported plan version, or over
  2 MB). The run starts at the first film without a plan, so a run stopped halfway goes on where it was. With patient
  data hidden, the folder's and the files' names are not shown: file names can name the patient.
- **Above the plan**, the queue shows the film, Previous and Next, a list to go to any film, and two settings:
  - **Suggestions** on or off. Off disables Suggest landmarks, Auto-plan (including its plateau target marker) and Place at CORA on the queue's films, so an unaided run records no suggestion or automatic plan shown (`suggestionShown` and `autoPlanShown` stay false).
  - **Legs**: right, left or both, for each film that has no plan yet (among those the film shows). A film whose
    laterality names only the other leg gets that leg: a film is never given a leg it does not show.
- **Opening a film** imports it, opens the plan on it, and takes the film shown before off the list (its files are not
  touched). Undo starts afresh on each film, so a step back never reaches another film's plan. The plan file beside the
  film is read: if it opens, it is put on the film, unless this session has already planned the film; if it does not
  open (another film's, not a plan, too large), or the reader plans the film while it is read, it is never replaced,
  Save and next waits, and the queue says why. A file that does not open as an image, opens into the series of a film
  opened before it in the run, or holds several frames (a plan file holds one), is the queue's place with nothing to
  save, so Next goes past it. While pictures or a video are made from the pane, the queue waits.
- **Save and next** is the only control that writes. It writes the film's plans (docs/deformity-labels.md), together with the film's queue open time and active seconds (pointer or key activity on the pane or panel, excluding gaps over 60 s and summed across revisits), beside the
  film, then opens the next. The desktop's main process keeps the folder's paths and writes only beside the folder's
  own films, given by their place in the list; in the browser the page writes through the folder handle it was given.
  Either way it writes only a deformity plan, only over the plan file it read when the folder was opened (or wrote
  since), and only if that file is a deformity plan: a file changed or added meanwhile, or any other file, is left alone
  and the plan stays on the film. A write that fails does not move on, nor does one during which the reader changed the
  plan: the next press saves it as it is.
- Nothing else is written: moving to another film keeps the plan in memory, as for any film, and autosave still waits
  for the approvals above.
- **A study code**, typed once, adds two controls: Save study file, and on the desktop Share results. Both hand over
  the folder's saved plans rebuilt from named fields only (docs/deformity-labels.md, "Sharing with a study").

## Platforms

The kit is page code and runs the same in the desktop app and the browser build; the calibration rules run in the
engine, native or WebAssembly. The landmark model runs in a Worker of the page in both (docs/landmark-model.md). Drawing uses the shared WebGL2 renderer, so it draws where the viewer draws, including
software rendering (llvmpipe on Linux CI, WARP on Windows): the fragment is one more draw of the film per frame.

A film taller or wider than the GPU's 2D texture limit (16,384 pixels on most GPUs, WARP and llvmpipe; 8,192 on
SwiftShader) is drawn in tiles, never downsampled: each tile's texture holds at most the limit, with 64 pixels more
around the part it draws for sampling that reads beyond a pixel, and the tiles give exactly the pixels one texture
would (`tests/source-renderer.browser.mjs`). Before, such a film failed to draw with the limit named.

## Not done yet

- DICOM SR (TID 1500) for the plan, GSPS, Secondary Capture and an Encapsulated PDF report: the plan is a JSON file and
  the report a PNG for now.
- Opt-in autosave, after the approvals above.
- A keyboard way to place and nudge points: they are placed and moved with the mouse, pen or touch only.
- A real-film check of the trochanter and plafond suggestions: no public dataset the model learnt from labels them, and
  no reference traced on its films is reliable enough yet.
- Snapping points to bone edges, automatic ball detection, stitched films, implant templates, dome osteotomies,
  sagittal analysis and printing the report through the system print dialog (PR #31's path).
