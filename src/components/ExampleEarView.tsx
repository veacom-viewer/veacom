// The example ears' 3D pane (research preview, not for clinical use): the surrounding anatomy of an ear the cochlea
// research repository outlined (OpenEar library, cone-beam CT), its cochlea's size, and the electrode table from its A
// and B. These ears come without their scans, so the pane draws meshes only. docs/cochlear-view.md.
import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { errorMessage, LocalizedError } from '../i18n';
import { useTranslation } from '../i18n/react';
import type { MessageKey } from '../i18n';
import type { Vec3 } from '../model';
import { anatomyDrawing, anatomyPalette, structureKind, type AnatomyPalette, type RecessLabel } from '../ui/anatomyScene';
import { EAR_FOV_DEG, EAR_VIEWS, earView, type EarView } from '../ui/anatomyViews';
import { blendViews, cameraPosition, ease, orbit, type CameraView } from '../ui/cameraView';
import { ANATOMY_SECTIONS, clearance, earFileReason, EXAMPLE_EAR_SIDES, readExampleEar, type ExampleEar, type ExampleEarName, type RecessNeighbour, type Structure } from '../ui/exampleEar';
import { focusOnMount } from '../ui/navigation';
import { ElectrodeTable, electrodeNotes, electrodeResults, useElectrodeChoice } from './ElectrodeTable';
import { X } from './icons';

type Load = { phase: 'loading' } | { phase: 'failed'; message: string } | { phase: 'ready'; ear: ExampleEar; palette: AnatomyPalette };
interface Session { show: (id: string, shown: boolean) => void; recess: (shown: boolean) => void; goTo: (view: EarView) => void }
/** A word on the scene: a recess neighbour's clearance, or the round window while its view is chosen. */
interface SceneWord { key: RecessNeighbour | 'round_window'; x: number; y: number; below: boolean }
/** How wide each word on the scene can run, px, in either language, for keeping words apart. */
const WORD_WIDTH: Record<RecessLabel | 'round_window', number> = { facial_nerve: 170, chorda_tympani: 120, round_window: 140 };
/** The pane's background, as the 3D view's ray march writes it. */
const BACKGROUND_RGB = [0.025, 0.035, 0.045] as const;
const VIEW_WORDS: Record<EarView, MessageKey> = { whole: 'anatomy.view.whole', recess: 'anatomy.view.recess', roundWindow: 'anatomy.view.roundWindow' };
const SECTION_WORDS: Record<typeof ANATOMY_SECTIONS[number]['key'], MessageKey> = {
  innerEar: 'anatomy.group.innerEar', nerves: 'anatomy.group.nerves', ossicles: 'anatomy.group.ossicles', vessels: 'anatomy.group.vessels', canalDrum: 'anatomy.group.canalDrum',
};
/** The structures the screen names in its own words; another keeps its file's label. */
const STRUCTURE_WORDS: Readonly<Partial<Record<string, MessageKey>>> = {
  scala_tympani: 'anatomy.structure.scalaTympani', scala_vestibuli: 'anatomy.structure.scalaVestibuli', facial_nerve: 'anatomy.structure.facialNerve',
  chorda_tympani: 'anatomy.structure.chorda', malleus: 'anatomy.structure.malleus', incus: 'anatomy.structure.incus', stapes: 'anatomy.structure.stapes',
  tympanic_membrane: 'anatomy.structure.eardrum', external_auditory_canal: 'anatomy.structure.earCanal', carotid: 'anatomy.structure.carotid',
  sinus_dura: 'anatomy.structure.sinus', cochleovestibular_nerve: 'anatomy.structure.cochleovestibular',
};

export function ExampleEarView({ name, onClose }: { name: ExampleEarName; onClose: () => void }) {
  const { t } = useTranslation();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const sessionRef = useRef<Session | null>(null);
  const [load, setLoad] = useState<Load>({ phase: 'loading' });
  const [shown, setShown] = useState<ReadonlySet<string>>(() => new Set());
  const [recess, setRecess] = useState(false);
  /** The view last chosen, until the reader turns the camera away from it. */
  const [view, setView] = useState<EarView | null>('whole');
  const [words, setWords] = useState<SceneWord[]>([]);
  const side = EXAMPLE_EAR_SIDES[name], earName = t('anatomy.ear', { ear: name, side: t(side === 'left' ? 'anatomy.left' : 'anatomy.right') });
  const structureName = (item: Structure) => { const key = STRUCTURE_WORDS[item.id]; return key ? t(key) : item.label; };

  // The file, from this computer only (electron/example-ears.cjs), read and checked before anything is drawn, and the
  // theme's colours for it.
  useEffect(() => {
    let live = true;
    setLoad({ phase: 'loading' }); setRecess(false); setView('whole'); setWords([]);
    const read = async () => {
      if (!window.veacom?.exampleEar) throw new LocalizedError('anatomy.desktopOnly');
      const bytes = await window.veacom.exampleEar(name);
      if (!bytes) throw new LocalizedError('anatomy.noFile');
      const styles = getComputedStyle(document.documentElement);
      return { ear: readExampleEar(bytes, name), palette: anatomyPalette(token => styles.getPropertyValue(token)) };
    };
    read().then(({ ear, palette }) => {
      if (!live) return;
      setShown(new Set(ear.structures.filter(item => item.shownAtStart).map(item => item.id)));
      setLoad({ phase: 'ready', ear, palette });
    }, (error: unknown) => {
      if (!live) return;
      const reason = earFileReason(error);
      setLoad({ phase: 'failed', message: reason ? t('anatomy.badFile', { detail: reason }) : error instanceof LocalizedError ? errorMessage(error) : t('anatomy.badFile', { detail: errorMessage(error) }) });
    });
    return () => { live = false; };
  }, [name]);

  const ear = load.phase === 'ready' ? load.ear : null, palette = load.phase === 'ready' ? load.palette : null;

  // The scene: the anatomy, lit as the inner-ear view lights its ear, seen by a camera eased between the three views.
  useEffect(() => {
    const canvas = canvasRef.current, host = hostRef.current;
    if (!ear || !palette || !canvas || !host) return;
    const drawingEar = ear, renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: 'high-performance' });
    renderer.setClearColor(new THREE.Color().setRGB(...BACKGROUND_RGB, THREE.SRGBColorSpace), 1);
    const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(EAR_FOV_DEG, 1, 0.05, 2000);
    const keyLight = new THREE.DirectionalLight(0xffffff, 1.35), rimLight = new THREE.DirectionalLight(0xbcd4ff, 0.55);
    const drawing = anatomyDrawing(ear, palette);
    scene.add(new THREE.HemisphereLight(0xffffff, 0x30343c, 1.15), keyLight, keyLight.target, rimLight, rimLight.target, drawing.group);
    // The scene starts with what the file shows at start, as the list does.
    let visible = new Set(ear.structures.filter(item => item.shownAtStart).map(item => item.id)), recessShown = false, chosen: EarView | null = 'whole';
    for (const id of visible) drawing.setShown(id, true);
    // What the whole view frames: every vertex of what shows, or of everything when nothing does.
    const wholeOf = () => drawing.positionsOf(visible.size ? visible : ear.structures.map(item => item.id));
    const aspectOf = () => { const box = host.getBoundingClientRect(); return box.height > 0 ? box.width / box.height : 1.6; };
    let current: CameraView = earView(ear, 'whole', wholeOf(), aspectOf()), stopEase = () => {}, frame = 0, width = 0, height = 0, ratio = 0;
    const point = new THREE.Vector3(), right = new THREE.Vector3(), up = new THREE.Vector3(), ray = new THREE.Raycaster(), toward = new THREE.Vector3();

    function render() {
      frame = 0;
      const box = host!.getBoundingClientRect(), pixels = window.devicePixelRatio || 1;
      if (box.width < 1 || box.height < 1) return;
      if (box.width !== width || box.height !== height || pixels !== ratio) {
        width = box.width; height = box.height; ratio = pixels;
        renderer.setPixelRatio(pixels); renderer.setSize(Math.floor(width), Math.floor(height), false);
        camera.aspect = width / height; camera.updateProjectionMatrix();
      }
      camera.position.set(...cameraPosition(current)); camera.up.set(...current.up);
      point.set(...current.target); camera.lookAt(point); camera.updateMatrixWorld();
      right.setFromMatrixColumn(camera.matrixWorld, 0); up.setFromMatrixColumn(camera.matrixWorld, 1);
      keyLight.position.copy(camera.position).addScaledVector(up, current.distance * 0.6).addScaledVector(right, current.distance * 0.4);
      keyLight.target.position.copy(point);
      rimLight.position.copy(point).multiplyScalar(2).sub(camera.position); rimLight.target.position.copy(point);
      renderer.render(scene, camera);
      // The two recess words, at the labelled structures' points nearest the line: only while that structure shows and
      // no solid one stands in front of its point, and the second turned below its point if the two would touch.
      const next: SceneWord[] = [], boxes: Array<[number, number, number, number]> = [];
      const free = (box: [number, number, number, number]) => !boxes.some(other => box[0] < other[2] && other[0] < box[2] && box[1] < other[3] && other[1] < box[3]);
      // The round window, the view's own target (a reference point from the scan's outline): ringed and named, never hidden.
      const roundWindow = drawingEar.roundWindow;
      if (chosen === 'roundWindow' && roundWindow) {
        point.set(...roundWindow).project(camera);
        if (point.z >= -1 && point.z <= 1) {
          const x = Math.round((point.x + 1) * width / 2), y = Math.round((1 - point.y) * height / 2);
          next.push({ key: 'round_window', x, y, below: false });
          boxes.push([x - 8, y - 12, x + 12 + WORD_WIDTH.round_window, y + 12]);
        }
      }
      if (recessShown) for (const anchor of drawing.recessAnchors) {
        if (!drawing.isShown(anchor.neighbour)) continue;
        point.set(...anchor.at);
        const reach = toward.subVectors(point, camera.position).length();
        ray.set(camera.position, toward.normalize()); ray.far = Math.max(0, reach - 0.2);
        if (ray.intersectObjects(drawing.occluders(anchor.neighbour), false).length) continue;
        point.project(camera);
        if (point.z < -1 || point.z > 1 || Math.abs(point.x) > 1 || Math.abs(point.y) > 1) continue;
        // Above its point, else below it, wherever it covers no word placed before it.
        const x = Math.round((point.x + 1) * width / 2), y = Math.round((1 - point.y) * height / 2), half = WORD_WIDTH[anchor.neighbour] / 2;
        const above: [number, number, number, number] = [x - half, y - 30, x + half, y - 6], below: [number, number, number, number] = [x - half, y + 6, x + half, y + 30];
        const under = !free(above) && free(below);
        boxes.push(under ? below : above);
        next.push({ key: anchor.neighbour, x, y, below: under });
      }
      setWords(previous => previous.length === next.length && previous.every((word, index) => word.key === next[index].key && word.x === next[index].x && word.y === next[index].y && word.below === next[index].below) ? previous : next);
    }
    const requestRender = () => { if (!frame) frame = requestAnimationFrame(render); };
    sessionRef.current = {
      show(id, on) { drawing.setShown(id, on); visible = new Set(visible); if (on) visible.add(id); else visible.delete(id); requestRender(); },
      recess(on) { drawing.setRecess(on); recessShown = on; requestRender(); },
      goTo(next) {
        stopEase(); chosen = next;
        const from = current, to = earView(ear, next, wholeOf(), aspectOf());
        stopEase = ease(fraction => { current = blendViews(from, to, fraction); requestRender(); });
      },
    };

    // Drag turns the ear about its centre, Shift or the middle button pans, the wheel zooms: as in the 3D view.
    let pointer: { id: number; x: number; y: number; pan: boolean } | null = null;
    const down = (event: PointerEvent) => {
      if (pointer) return;
      // The reader takes the camera: no view is chosen any more, and the round window loses its word.
      stopEase(); chosen = null; setView(null); event.preventDefault(); canvas.focus(); canvas.setPointerCapture(event.pointerId);
      pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, pan: event.button === 1 || event.shiftKey };
    };
    const move = (event: PointerEvent) => {
      if (pointer?.id !== event.pointerId) return;
      const dx = event.clientX - pointer.x, dy = event.clientY - pointer.y;
      pointer.x = event.clientX; pointer.y = event.clientY;
      if (pointer.pan) {
        const step = 2 * current.distance * Math.tan(EAR_FOV_DEG / 2 * Math.PI / 180) / Math.max(1, height);
        const sideways = [current.up[1] * current.direction[2] - current.up[2] * current.direction[1], current.up[2] * current.direction[0] - current.up[0] * current.direction[2], current.up[0] * current.direction[1] - current.up[1] * current.direction[0]];
        current = { ...current, target: [0, 1, 2].map(axis => current.target[axis] - sideways[axis] * dx * step + current.up[axis] * dy * step) as Vec3 };
      } else current = orbit(current, -dx * 0.008, -dy * 0.008);
      requestRender();
    };
    const release = (event: PointerEvent) => { if (pointer?.id !== event.pointerId) return; if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId); pointer = null; };
    const wheel = (event: WheelEvent) => {
      // Zooming keeps the view's line of sight, so the view stays chosen.
      event.preventDefault(); stopEase();
      current = { ...current, distance: Math.max(2, Math.min(400, current.distance * Math.exp(event.deltaY * 0.001))) }; requestRender();
    };
    const contextMenu = (event: Event) => event.preventDefault();
    canvas.addEventListener('pointerdown', down); canvas.addEventListener('pointermove', move); canvas.addEventListener('pointerup', release);
    canvas.addEventListener('pointercancel', release); canvas.addEventListener('wheel', wheel, { passive: false }); canvas.addEventListener('contextmenu', contextMenu);
    const observer = new ResizeObserver(requestRender);
    observer.observe(host);
    requestRender();
    return () => {
      stopEase(); cancelAnimationFrame(frame); observer.disconnect(); sessionRef.current = null;
      canvas.removeEventListener('pointerdown', down); canvas.removeEventListener('pointermove', move); canvas.removeEventListener('pointerup', release);
      canvas.removeEventListener('pointercancel', release); canvas.removeEventListener('wheel', wheel); canvas.removeEventListener('contextmenu', contextMenu);
      drawing.dispose(); renderer.dispose();
    };
  }, [ear, palette]);

  const toggle = (id: string, on: boolean) => {
    setShown(previous => { const next = new Set(previous); if (on) next.add(id); else next.delete(id); return next; });
    sessionRef.current?.show(id, on);
  };
  const toggleRecess = (on: boolean) => { setRecess(on); sessionRef.current?.recess(on); };
  const goTo = (next: EarView) => { setView(next); sessionRef.current?.goTo(next); };
  const choice = useElectrodeChoice();
  const sides = ear ? [{ side: ear.side, a: ear.cochlea.a, b: ear.cochlea.b }] : [];
  // These A and B come from a measurement whose error fit.py does not state, so the angles show without a range.
  const { contacts, placed } = electrodeResults(choice, sides, null), notes = electrodeNotes(t, choice, placed, null), rangeLine = t('electrode.rangeNone');
  /** A recess word: the neighbour and the clearance the file's drill leaves it. */
  const recessWord = (neighbour: RecessNeighbour) => {
    const line = ear?.recess, distance = line?.distances[neighbour];
    return !line || distance === undefined ? null
      : t('anatomy.recessWord', { name: t(neighbour === 'facial_nerve' ? 'anatomy.structure.facialNerve' : 'anatomy.chordaShort'), mm: clearance(distance, line.drillMm).toFixed(1) });
  };

  return <section ref={focusOnMount} tabIndex={-1} className="volume-view anatomy-view" aria-label={t('anatomy.title')} data-usage-ignore>
    <div className="v3d-toolbar">
      <strong className="v3d-title" data-tooltip={`${t('anatomy.title')} · ${earName}`}>{t('anatomy.title')} <span>· {earName}</span></strong>
      <span className="anatomy-notice">{t('anatomy.notice')}</span>
      <div className="v3d-group" role="group" aria-label={t('anatomy.views')}>
        {EAR_VIEWS.map(item => <button key={item} type="button" className="secondary-button compact" aria-pressed={view === item} disabled={!ear || (item !== 'whole' && !ear.recess)}
          data-tooltip={ear && item !== 'whole' && !ear.recess ? t('anatomy.noLine') : undefined} onClick={() => goTo(item)}>{t(VIEW_WORDS[item])}</button>)}
      </div>
      <button type="button" className="secondary-button compact v3d-close" onClick={onClose} aria-label={t('view3d.close')}><X size={15} aria-hidden="true" />{t('view3d.closeButton')}<kbd className="button-kbd">Esc</kbd></button>
    </div>
    {/* The scene and its panel: side by side from 660 px, the panel under the scene when narrower (.scene-area). */}
    <div className="scene-area"><div className="scene-split">
      <div ref={hostRef} className="anatomy-stage">
        {ear && <canvas ref={canvasRef} tabIndex={0} aria-label={t('anatomy.canvas')} />}
        {load.phase === 'loading' && <p className="anatomy-state" role="status">{t('anatomy.loading')}</p>}
        {load.phase === 'failed' && <p className="anatomy-state" role="alert">{load.message}</p>}
        {ear && <div className="v3d-canvas-hint">{t('view3d.orbitHint')}<div>{t(ear.oriented ? 'anatomy.oriented' : 'anatomy.unoriented')}</div></div>}
        {words.map(word => word.key === 'round_window'
          ? <span key={word.key}><span className="anatomy-ring" style={{ left: word.x, top: word.y }} /><span className="v3d-ear-label beside" style={{ left: word.x, top: word.y }}>{t('anatomy.view.roundWindow')}</span></span>
          : <span key={word.key} className={word.below ? 'v3d-ear-label below' : 'v3d-ear-label'} style={{ left: word.x, top: word.y }}>{recessWord(word.key)}</span>)}
      </div>
      {ear && <aside className="anatomy-panel" aria-label={t('anatomy.panel')}>
        <section>
          <h3>{t('anatomy.cochlea')}</h3>
          <dl className="v3d-inner-ear-values">
            <dt>A</dt><dd>{ear.cochlea.a.toFixed(2)} mm</dd>
            <dt>B</dt><dd>{ear.cochlea.b.toFixed(2)} mm</dd>
            <dt>{t('cochlea.firstTurn')}</dt><dd>{ear.cochlea.firstTurn.toFixed(2)} mm</dd>
          </dl>
          <p className="field-help">{t('anatomy.cochleaNote')}</p>
        </section>
        <section>
          <h3>{t('anatomy.list')}</h3>
          {ANATOMY_SECTIONS.map(section => {
            const items = ear.structures.filter(item => (section.groups as readonly string[]).includes(item.group));
            return items.length > 0 && <div key={section.key} role="group" aria-label={t(SECTION_WORDS[section.key])} className="anatomy-group">
              <p className="anatomy-group-name">{t(SECTION_WORDS[section.key])}</p>
              {items.map(item => <label key={item.id} className="anatomy-row">
                <span className="anatomy-swatch" data-kind={structureKind(item)} aria-hidden="true" />
                <span className="anatomy-name">{structureName(item)}{item.lessCertain && <small>{t('anatomy.lessCertain')}</small>}{item.hasGaps && <small>{t('anatomy.hasGaps')}</small>}</span>
                <input type="checkbox" role="switch" checked={shown.has(item.id)} onChange={event => toggle(item.id, event.target.checked)} />
              </label>)}
            </div>;
          })}
          <p className="field-help">{t('anatomy.legend')}</p>
        </section>
        <section>
          <label className="anatomy-row">
            <span className="anatomy-swatch" data-kind="line" aria-hidden="true" />
            <span className="anatomy-name">{t('anatomy.recess')}</span>
            <input type="checkbox" role="switch" checked={recess} disabled={!ear.recess} onChange={event => toggleRecess(event.target.checked)} />
          </label>
          {ear.recess ? <p className="field-help">{t('anatomy.recessDrill', { drill: ear.recess.drillMm.toFixed(1) })} {t('anatomy.recessNote')}</p> : <p className="field-help">{t('anatomy.noLine')}</p>}
        </section>
        <section className="cochlea-readout">
          <ElectrodeTable choice={choice} sides={sides} contacts={contacts} placed={placed} notes={notes} inputs={null} />
          {/* One line under the table; the other cautions wait in Details. */}
          {choice.array?.estimate.available && <>
            <p className="field-help">{rangeLine}</p>
            <details className="anatomy-details"><summary>{t('anatomy.details')}</summary>{notes.filter(note => note !== rangeLine).map(note => <p key={note} className="field-help">{note}</p>)}</details>
          </>}
        </section>
        <details className="anatomy-about">
          <summary>{t('anatomy.about')}</summary>
          <p>{t('anatomy.aboutScan')}</p>
          <p>{t('anatomy.aboutOutlines')}</p>
          <table>
            <thead><tr><th scope="col">{t('anatomy.aboutStructure')}</th><th scope="col">{t('anatomy.aboutThisEar')}</th><th scope="col">{t('anatomy.aboutMedian')}</th></tr></thead>
            <tbody>{ear.structures.map(item => <tr key={item.id}><th scope="row">{structureName(item)}</th>
              <td>{item.overlap.thisEar?.toFixed(2) ?? '–'}</td><td>{item.overlap.median?.toFixed(2) ?? '–'}</td></tr>)}</tbody>
          </table>
          <p>{t('anatomy.aboutLessCertain')}</p>
        </details>
      </aside>}
    </div></div>
  </section>;
}

export default ExampleEarView;
