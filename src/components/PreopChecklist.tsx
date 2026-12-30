import { studyKey } from '../domain/patient';
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { flushSync } from 'react-dom';
import { ClipboardCheck, Copy, Crosshair, Eye, Printer, Ruler, X } from './icons';
import type { CaliperKind, Plane, Series } from '../model';
import type { MessageKey } from '../i18n';
import { useTranslation } from '../i18n/react';
import { copyText } from '../ui/clipboard';
import { printPage } from '../ui/print';
import { TheatreCard } from './TheatreCard';
import { CALIPERS, caliperName, caliperReport, caliperShort, ITEM_CALIPERS } from '../imaging/calipers';
import { keepChecklist, keptChecklist, subscribeChecklists } from '../ui/checklistStore';
import { rememberView, rememberedView } from '../ui/checklistViews';
import { modifierKey } from '../ui/presets';
import { CHECKLISTS, answerByKey, answersOf, checklistGroups, checklistKey, checklistKind, checklistSummary, isCochleaItem, moveCell, nextPlane, noteAnswered, startingKind, unmarkedItems, type ChecklistCell, type ChecklistItem, type ChecklistState, type ChecklistKind, type Side, type SliceNote } from '../ui/preopChecklist';
import { usage } from '../usage/tracker';
import { CochleaReadout } from './CochleaReadout';
import './PreopChecklist.css';

/** The pre-operative checklist beside the images: each finding marked per side, one line an item, and under the list the
 * selected item with the slice each side was seen on, its caliper, and Show, which turns the pane to the item's plane. */
export function PreopChecklist({ series, research, hidePatient, onClose, onNote, onGoTo, onMeasure, measuring, onMeasureEnd, measureBlocked, paneShows, onShow, showBlocked, onRestored, headingRef }: {
  series: Series; onClose: () => void;
  /** The cochlea research feature is on (the display panel's Research section): the temporal-bone list shows A and B. */
  research: boolean;
  /** The reader hid the patient's data: the theatre card leaves it out too. */
  hidePatient: boolean;
  /** The slice on screen now (null without one). */
  onNote: () => SliceNote | null;
  onGoTo: (note: SliceNote) => void;
  /** Starts the caliper for an item and side, or stops the one under way. */
  onMeasure: (item: string, side: Side, kind: CaliperKind) => void;
  /** The caliper under way in this study. */
  measuring: { item: string; side: Side } | null;
  /** Ends the caliper under way. */
  onMeasureEnd: () => void;
  /** Why a caliper cannot be used on the active pane now, or null. */
  measureBlocked: (kind: CaliperKind) => MessageKey | null;
  /** The plane the active pane shows (calipers.showsPlane), or null. */
  paneShows: Plane | null;
  /** Shows the item called `name` on `plane`, at the first slice noted for it there, else where it was `last` looked at. */
  onShow: (name: string, plane: Plane, places: { noted: SliceNote[]; last?: SliceNote }) => void;
  /** Why an item cannot be shown on a plane now, or null. */
  showBlocked: (plane: Plane) => MessageKey | null;
  /** Undo put back an earlier checklist: caliper drawings moved since measure again into the records it brought back. */
  onRestored: () => void;
  headingRef?: (heading: HTMLHeadingElement | null) => void;
}) {
  const { locale, t } = useTranslation();
  const key = studyKey(series);
  const detected = checklistKind(series);
  // Kept per study while the viewer is open (closing the panel keeps it); a caliper on the image records into it too.
  const saved = useSyncExternalStore(subscribeChecklists, () => keptChecklist(key));
  // The list is the one the reader chose, else the one the descriptions of the series shown name. With the cochlea
  // feature on, a CT whose descriptions name no list starts on the temporal-bone list, where its rows are.
  const state: ChecklistState = saved ? { ...saved, kind: saved.chosen ? saved.kind : detected ?? saved.kind } : { kind: startingKind(series, research), answers: {}, notes: {} };
  // "Copied" holds while Copy would give the text that was copied. An answer or a measurement changes that text, and so
  // do the list, the language and the research switch, which takes its rows out of the copy or puts them in.
  const report = checklistSummary(state.kind, state.answers, state.notes, locale, research);
  const [copiedText, setCopiedText] = useState<string | null>(null);
  const copied = copiedText === report;
  // The panel's state lives in a store, so the usage timings are told that an answer changed something.
  const update = (next: ChecklistState) => { keepChecklist(key, next); usage.touch('panel'); };
  const body = useRef<HTMLDivElement>(null);
  // The side column the keys last used, for ↑ and ↓ out of a one-answer row.
  const column = useRef<'right' | 'left'>('right');
  // The research rows (the cochlea's A and B) join the temporal-bone list only while the feature is on; every view of
  // the list below reads these groups.
  const groups = checklistGroups(state.kind, research);
  const items = groups.flatMap(group => group.items);
  // The row the bar under the list shows: the one last clicked or reached by the keys. With none picked, the first row,
  // or the first cochlea row while the list has them: the reader who turned the feature on came for those.
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const firstCochlea = items.find(item => isCochleaItem(item.id));
  const selected = items.find(item => item.id === selectedId) ?? firstCochlea ?? items[0];
  const select = (id: string) => { if (id !== selected.id) setSelectedId(id); };
  // A caliper under way belongs to a row. It ends once the list shown has no such row: the reader chose the other list,
  // the pane went to a series of the study whose descriptions name the other list, or the research switch turned the
  // list of a CT whose descriptions name none (startingKind).
  const rowGone = measuring !== null && !items.some(item => item.id === measuring.item);
  useEffect(() => { if (rowGone) onMeasureEnd(); }, [rowGone]);
  // The cochlea rows are the last of a long list. When they come into it (the checklist opens with the feature on, the
  // feature is turned on, or the list turns to the temporal bone's), the list goes down to their group and the bar goes
  // to Cochlea A from a row picked before. Before the page is painted, so the list is not seen at its top first. Only
  // the list scrolls: scrollIntoView would also move whatever else can scroll around the panel.
  const cochleaShown = firstCochlea !== undefined;
  useLayoutEffect(() => {
    const rows = body.current, group = rows?.querySelector('[data-item="cochlea-a"]')?.closest('.preop-group');
    if (!cochleaShown || !rows || !group) return;
    setSelectedId(null);
    rows.scrollTop += group.getBoundingClientRect().top - rows.getBoundingClientRect().top;
  }, [cochleaShown]);
  const sidesOf = (sided: boolean): Side[] => sided ? ['right', 'left'] : ['both'];
  const total = items.reduce((sum, item) => sum + (item.sided ? 2 : 1), 0);
  /** What a row its caliper measures alone shows on a side: – with nothing drawn; its measurement; or "Unavailable", in
   * the caution colour with the stored reason, where the caliper could not measure. Only a measurement counts as done. */
  const measuredOn = (item: ChecklistItem, side: Side) => {
    const result = item.measure ? state.notes[item.id]?.[side]?.caliper?.result : undefined;
    if (!result) return { text: '–', tone: 'is-empty', measured: false, reason: undefined };
    const measured = 'reading' in result;
    return { text: caliperShort(result, locale), tone: measured ? undefined : 'is-caution', measured, reason: 'unavailable' in result ? t(result.unavailable) : undefined };
  };
  const done = items.reduce((sum, item) => sum + sidesOf(item.sided).filter(side => item.measure ? measuredOn(item, side).measured : state.answers[item.id]?.[side]).length, 0);
  /** `next` after `sides` of `item` were answered. With the pane on one of the item's planes, the slice on screen is
   * remembered for Show, and a side marked present notes it by itself (noteAnswered). */
  const answered = (next: ChecklistState, item: ChecklistItem, sides: readonly Side[]) => {
    const here = paneShows && item.planes?.includes(paneShows) ? onNote() : null;
    if (here && paneShows) rememberView(key, item.id, paneShows, here);
    return noteAnswered(next, item, sides, here, paneShows);
  };
  const answer = (item: ChecklistItem, side: Side, value: string) => {
    select(item.id);
    update(answered({ ...state, answers: { ...state.answers, [item.id]: { ...state.answers[item.id], [side]: state.answers[item.id]?.[side] === value ? undefined : value } } }, item, [side]));
  };
  // What Clear, or a slice note in place of a measurement, took away: Undo puts it back while the checklist is still as
  // that change left it, so it never overwrites anything done since.
  const [undo, setUndo] = useState<{ before: ChecklistState; after: ChecklistState; text: string } | null>(null);
  const undoable = undo !== null && undo.after === saved ? undo : null;
  const change = (next: ChecklistState, text: string) => { update(next); if (saved) setUndo({ before: saved, after: next, text }); };
  const sideName = (side: Side) => side === 'both' ? '' : t(side === 'right' ? 'checklist.right' : 'checklist.left');
  const note = (id: string, side: Side, label: string) => {
    const here = onNote();
    if (!here) return;
    const next = { ...state, notes: { ...state.notes, [id]: { ...state.notes[id], [side]: here } } };
    // A side holds one note: a slice note drops a caliper's record there (its drawing stays on the image).
    if (state.notes[id]?.[side]?.caliper) change(next, t('checklist.noteReplaced', { where: side === 'both' ? label : `${label} · ${sideName(side)}` }));
    else update(next);
  };
  /** Show: the pane turns to the item's next plane (nextPlane), at a slice noted for it there (the side the keys are on
   * first), else where it was last looked at there. Turning from one of its planes to the other remembers where it was. */
  const show = (item: ChecklistItem) => {
    const plane = nextPlane(item, paneShows);
    if (!plane || showBlocked(plane)) return;
    select(item.id);
    const here = paneShows && paneShows !== plane && item.planes?.includes(paneShows) ? onNote() : null;
    if (here && paneShows) rememberView(key, item.id, paneShows, here);
    const sides: Side[] = !item.sided ? ['both'] : column.current === 'left' ? ['left', 'right'] : ['right', 'left'];
    const noted = sides.map(side => state.notes[item.id]?.[side]).filter((place): place is SliceNote => place !== undefined);
    onShow(item.label[locale], plane, { noted, last: rememberedView(key, item.id, plane) });
  };
  /** Clear empties the list shown. The other list's rows are not on screen, so the reader would not see their answers
   * and notes go: those stay. */
  const clear = () => {
    const shown = new Set(items.map(item => item.id));
    const others = <Kept,>(record: Partial<Record<string, Kept>>) => Object.fromEntries(Object.entries(record).filter(([id]) => !shown.has(id)));
    const next = { ...state, answers: others(state.answers), notes: others(state.notes) };
    const marked = items.some(({ id }) => [state.answers[id], state.notes[id]].some(sides => Object.values(sides ?? {}).some(Boolean)));
    if (marked) change(next, t('checklist.cleared')); else update(next);
  };
  const restore = (button: HTMLElement) => {
    if (!undoable) return;
    // The Undo line goes with it: focus moves to Clear beside where it was (found now, while the button is in the page).
    const clearButton = button.closest('.preop-checklist')?.querySelector<HTMLElement>('[data-action="checklist-clear"]');
    update(undoable.before);
    setUndo(null);
    onRestored();
    requestAnimationFrame(() => clearButton?.focus());
  };
  const copy = async () => {
    try { await copyText(report); setCopiedText(report); } catch { setCopiedText(null); }
  };
  const mac = modifierKey(navigator.platform) === '⌘';
  // Alt chords, not single keys: the setting that turns single-key shortcuts off (WCAG 2.1.4) leaves them on.
  const answerKeys = (digit: number, both = false) => mac ? `⌥${both ? '⇧' : ''}${digit}` : `Alt+${both ? 'Shift+' : ''}${digit}`;
  /** The side of a row an element is in, or null outside the rows. */
  const cellOf = (element: Element): ChecklistCell | null => {
    const row = items.findIndex(item => item.id === element.closest<HTMLElement>('[data-item]')?.dataset.item);
    if (row < 0) return null;
    const side = element.closest<HTMLElement>('[data-side]')?.dataset.side as Side | undefined;
    return { row, side: side ?? (items[row].sided ? column.current : 'both') };
  };
  /** Moves the keyboard to a side: its answers take focus (which selects the row), and the whole row comes into view. */
  const focusCell = (cell: ChecklistCell) => {
    if (cell.side !== 'both') column.current = cell.side;
    const row = body.current?.querySelector<HTMLElement>(`[data-item="${items[cell.row].id}"]`);
    row?.querySelector<HTMLElement>(`[data-side="${cell.side}"] .preop-choice`)?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: 'nearest' });
  };
  /** The checklist's keys (docs/close-calipers.md): from its heading or a row, never while a caliper waits for its points.
   * Fields and the image never get here: the panel only hears keys pressed inside it. */
  const keys = (event: KeyboardEvent<HTMLElement>) => {
    const meaning = checklistKey(event), target = event.target as Element;
    if (!meaning || measuring) return;
    const at = cellOf(target);
    // Enter shows the item from a row's answers, where the keys put focus; on a button it presses the button.
    if ('show' in meaning) {
      if (!at || !target.matches('.preop-choice')) return;
      event.preventDefault();
      usage.action('checklist-key-show', 'key');
      show(items[at.row]);
      return;
    }
    if (!at && !('move' in meaning && meaning.move === 'down' && target.matches('h2'))) return;
    event.preventDefault();
    if ('move' in meaning) {
      usage.action('checklist-key-move', 'key', { burst: true }); usage.touch('panel');
      focusCell(at ? moveCell(items, at, meaning.move, column.current) : { row: 0, side: items[0].sided ? column.current : 'both' });
      return;
    }
    const byKey = at && answerByKey(state, items, at, meaning.answer, meaning.both);
    if (!byKey) return;
    usage.action(meaning.both ? 'checklist-key-both' : 'checklist-key-answer', 'key');
    const item = items[at.row];
    update(answered(byKey.state, item, meaning.both ? sidesOf(item.sided) : [at.side]));
    focusCell(byKey.next);
  };
  // Rows Copy leaves out (nothing answered or measured), counted above the names; pressing the count goes to the first.
  const unmarked = unmarkedItems(state.kind, state.answers, state.notes, research);
  const goToUnmarked = () => {
    const row = items.findIndex(item => item.id === unmarked[0]);
    if (row < 0) return;
    usage.touch('panel');
    focusCell({ row, side: items[row].sided ? 'right' : 'both' });
  };
  // The theatre card, stamped with when it was printed: in the page from the first print on, and only ever on paper.
  const [printedAt, setPrintedAt] = useState<Date | null>(null);
  const [printFailed, setPrintFailed] = useState(false);
  const print = async () => {
    flushSync(() => { setPrintedAt(new Date()); setPrintFailed(false); });
    try { await printPage(); } catch { setPrintFailed(true); }
  };

  // The selected item's bar: Show names the plane it turns to; each side its note or measurement, Note and Measure.
  const caliper = ITEM_CALIPERS[selected.id], target = nextPlane(selected, paneShows);
  const showWhy = target ? showBlocked(target) : null;
  const undoKeys = mac ? '⌘Z' : 'Ctrl+Z';
  return <section className="preop-checklist" aria-label={t('checklist.title')} data-testid="preop-checklist" onKeyDown={event => {
    // ⌘Z here undoes what the checklist just lost, not the last measurement on the image.
    if (undoable && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'z') {
      event.preventDefault(); event.stopPropagation(); usage.action('checklist-undo', 'key'); restore(event.currentTarget); return;
    }
    keys(event);
  }}>
    <header><ClipboardCheck size={17} aria-hidden="true" /><h2 ref={headingRef} tabIndex={-1}>{t('checklist.title')}</h2>
      <span className="preop-count" aria-label={t('checklist.count', { done, total })}>{done} / {total}</span>
      <button type="button" className="icon-button" aria-label={t('checklist.close')} data-action="checklist-close" onClick={onClose}><X size={16} /></button></header>
    {/* Both lists on every CT: the descriptions can name the wrong one (a temporal bone series in a study filed as a
        sinus CT), and then only the reader can turn the list. A press on the list already shown chooses nothing: a
        choice the reader cannot see would stop the list following the series shown. */}
    <div className="preop-kinds" role="radiogroup" aria-label={t('checklist.kind')}>
      {(['pns', 'temporal'] as const).map((kind: ChecklistKind) => <button key={kind} type="button" role="radio" aria-checked={state.kind === kind} data-action="checklist-kind" className={state.kind === kind ? 'is-selected' : ''}
        onClick={() => { if (kind !== state.kind) update({ ...state, kind, chosen: true }); }}>{CHECKLISTS[kind].title[locale]}</button>)}
    </div>
    <div className="preop-columns">
      <span>{unmarked.length > 0 && <button type="button" className="text-button preop-unmarked" data-action="checklist-unmarked" data-tooltip={t('checklist.unmarkedTip')}
        aria-description={t('checklist.unmarkedTip')} onClick={goToUnmarked}>{t('checklist.unmarked', { count: unmarked.length })}</button>}</span>
      <span aria-hidden="true">{t('checklist.right')}</span><span aria-hidden="true">{t('checklist.left')}</span></div>
    <div className="preop-body" ref={body}>
      {groups.map(group => <div className="preop-group" key={group.title.en}>
        <h3>{group.title[locale]}</h3>
        {group.items.map(item => {
          const options = answersOf(item), isSelected = item.id === selected.id;
          const named = (side: Side) => side === 'both' ? item.label[locale] : `${item.label[locale]} · ${sideName(side)}`;
          return <div className={`preop-row${item.sided ? '' : ' is-single'}${isSelected ? ' is-selected' : ''}`} key={item.id} data-item={item.id} onFocus={() => select(item.id)}>
            {/* The name selects the row for the bar below; its hint is in the bar and on the name's tooltip. */}
            <button type="button" className="preop-name" data-action="checklist-select" aria-current={isSelected ? 'true' : undefined} data-tooltip={item.hint[locale]}
              onClick={() => select(item.id)}>{item.label[locale]}</button>
            {sidesOf(item.sided).map(side => {
              const cell = item.measure ? measuredOn(item, side) : null;
              return <div className="preop-side" key={side} data-side={side}>
                {/* A row its caliper measures alone shows the measurement where others have answers; the keys still focus it. */}
                {cell ? <div className="preop-choice preop-measured" role="group" tabIndex={-1} aria-label={named(side)} aria-description={cell.reason}>
                  <span className={cell.tone} data-tooltip={cell.reason}>{cell.text}</span></div>
                /* The keys focus the whole side (tabIndex -1 keeps Tab on its buttons); each answer shows its keys. */
                : <div className="preop-choice" role="radiogroup" tabIndex={-1} aria-label={named(side)}>
                  {options.map((option, index) => {
                    const digit = index + 1;
                    return <button key={option.value} type="button" role="radio" data-action="checklist-answer" aria-checked={state.answers[item.id]?.[side] === option.value}
                      data-tooltip={option.value === 'unknown' ? t('checklist.unknown') : option[locale]} data-shortcut={answerKeys(digit)}
                      data-tooltip-hint={item.sided ? t('checklist.bothKey', { keys: answerKeys(digit, true) }) : undefined} aria-keyshortcuts={`Alt+${digit}${item.sided ? ` Alt+Shift+${digit}` : ''}`}
                      className={`preop-option is-${option.value}${state.answers[item.id]?.[side] === option.value ? ' is-on' : ''}`} onClick={() => answer(item, side, option.value)}>{option[locale]}</button>;
                  })}
                </div>}
              </div>;
            })}
          </div>;
        })}
        {/* Under the cochlea's A and B: what they give on each side, in the same columns. */}
        {group.items.some(item => item.id === 'cochlea-b') && <CochleaReadout notes={state.notes} study={key} />}
      </div>)}
    </div>
    <div className="preop-detail" role="group" aria-label={selected.label[locale]} data-testid="checklist-detail" data-detail-item={selected.id}>
      <div className="preop-detail-head"><strong>{selected.label[locale]}</strong>
        {target && <button type="button" className="secondary-button compact preop-show" data-action="checklist-show" aria-disabled={showWhy ? true : undefined}
          aria-description={showWhy ? t(showWhy) : undefined} data-tooltip={t(`checklist.show.${target}`)} data-tooltip-hint={showWhy ? t(showWhy) : t('checklist.showKey')}
          onClick={showWhy ? undefined : () => show(selected)}><Eye size={14} aria-hidden="true" />{t(`checklist.show.${target}`)}</button>}</div>
      <p className="preop-detail-hint">{selected.hint[locale]}</p>
      <div className="preop-detail-sides">
        {sidesOf(selected.sided).map(side => {
          const seen = state.notes[selected.id]?.[side], measured = seen?.caliper?.result;
          const armed = measuring?.item === selected.id && measuring.side === side;
          const why = caliper && !armed ? measureBlocked(caliper) : null;
          const nearLimit = measured && 'reading' in measured && 'nearLimit' in measured.reading && measured.reading.nearLimit;
          const unavailableReason = measured && 'unavailable' in measured ? t(measured.unavailable) : undefined;
          const named = (label: string) => side === 'both' ? label : `${label} · ${sideName(side)}`;
          return <div className="preop-detail-side" key={side} data-detail-side={side}>
            {side !== 'both' && <span className="preop-detail-name">{sideName(side)}</span>}
            {/* A side holds one note: the slice noted here (by the reader, or by itself on Var) or a caliper's measurement,
                whichever came last. */}
            <span className="preop-detail-seen">
              {seen && <button type="button" className="preop-seen" data-action="checklist-go"
                data-tooltip={measured ? t('checklist.measuredOn', { value: caliperReport(measured, locale), slice: seen.shown }) : t('checklist.seenOn', { slice: seen.shown })}
                data-tooltip-hint={seen.auto ? t('checklist.autoNoted') : undefined}
                aria-description={unavailableReason}
                onClick={() => onGoTo(seen)}>{measured ? caliperShort(measured, locale) : t('checklist.seenOn', { slice: seen.shown })}</button>}
              {nearLimit && <span className="preop-limit">{t('caliper.nearLimit')}</span>}
              {unavailableReason && <span className="preop-limit">{unavailableReason}</span>}</span>
            <button type="button" className="secondary-button compact preop-tool" data-action="checklist-note" aria-label={named(t('checklist.note'))} data-tooltip={t('checklist.note')}
              onClick={() => note(selected.id, side, selected.label[locale])}><Crosshair size={14} aria-hidden="true" />{t('checklist.noteShort')}</button>
            {caliper && <button type="button" className="secondary-button compact preop-tool" data-action="checklist-caliper"
              aria-pressed={armed} aria-disabled={why ? true : undefined} aria-description={why ? t(why) : undefined}
              aria-label={armed ? t('caliper.stop') : named(t('caliper.measure', { name: caliperName(caliper, locale) }))}
              data-tooltip={armed ? t('caliper.stop') : t('caliper.measure', { name: caliperName(caliper, locale) })} data-tooltip-hint={why ? t(why) : armed ? undefined : t(CALIPERS[caliper].plane === null ? 'caliper.onCochlearView' : CALIPERS[caliper].plane === 'coronal' ? 'caliper.onCoronal' : 'caliper.onSagittal')}
              onClick={why ? undefined : () => onMeasure(selected.id, side, caliper)}><Ruler size={14} aria-hidden="true" />{t('caliper.measureShort')}</button>}
          </div>;
        })}
      </div>
    </div>
    {undoable && <p className="preop-undo" role="status">{undoable.text}
      <button type="button" className="text-button" data-action="checklist-undo" data-tooltip={t('notice.undo')} data-shortcut={undoKeys}
        aria-keyshortcuts={mac ? 'Meta+Z' : 'Control+Z'} onClick={event => restore(event.currentTarget)}>{t('notice.undo')}</button></p>}
    {printFailed && <p className="preop-print-failed" role="alert">{t('checklist.printFailed')}</p>}
    <footer>
      <button type="button" className="secondary-button compact" data-action="checklist-clear" onClick={clear}>{t('checklist.clear')}</button>
      <button type="button" className="secondary-button compact" data-action="checklist-print" data-tooltip={t('checklist.print')} data-tooltip-hint={t('checklist.printHint')}
        aria-description={t('checklist.printHint')} onClick={() => void print()}><Printer size={14} />{t('checklist.print')}</button>
      <button type="button" className="primary-button compact" data-action="checklist-copy" onClick={() => void copy()}><Copy size={14} />{copied ? t('report.copied') : t('report.copy')}</button></footer>
    {printedAt && <TheatreCard series={series} state={state} research={research} hidePatient={hidePatient} printedAt={printedAt} />}
  </section>;
}

export default PreopChecklist;
