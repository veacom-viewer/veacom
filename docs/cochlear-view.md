# Cochlear view (research)

A first view for cochlear implant planning on a temporal-bone CT. The reader measures the cochlea's basal turn and VEAcom
computes from it. Nothing is placed automatically, and no model runs.

It is a research feature, off by default. To turn it on, open the display panel (the side panel button at the top right)
and tick **Cochlea measurement** under **Research**. VEAcom then says once that it is a research feature, not for
clinical use, and the rows appear at once. The choice is kept with the other workspace settings, for this user on this
computer, from one start to the next. With it off, VEAcom is unchanged.

Code: `src/imaging/cochlea.ts` (formulas), `src/ui/cochleaReading.ts` and `src/components/CochleaReadout.tsx` (the
readout), the `cochleaA` and `cochleaB` calipers in `src/imaging/calipers.ts`, `src/ui/research.ts` (the switch, a workspace setting). Check:
`tools/check-cochlear-view.cjs` on the synthetic temporal-bone CT of `tools/fixtures/make-temporal-study.mjs`.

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

   Turning the feature off ends a caliper under way for one of these rows.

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

## Known limits

- A slab takes the samples whose centres lie within half its thickness, one plane step apart. Where the plane's step
  along its normal is over 0.5 mm, a 1 mm slab is one sample, and the corner still says MinIP 1 mm. On a temporal-bone
  grid of 0.3 × 0.3 × 0.4 mm the cochlear view takes three.
- The checklist, and so the A and B records, live in memory while the viewer is open, as the CLOSE calipers' do. The
  measurements themselves are recovered.
- Show does not set the view up: the reader opens the three planes and the slab as above.
- Nothing here has been tried on a patient's scan.
