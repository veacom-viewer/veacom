'use strict';
// Layout checks run in the page (page.evaluate), for the desktop checks: no control, text or panel past its pane or the
// window, the status bar inside the window, and nothing scrolling sideways. A part that clips or scrolls (a panel, the
// canvas host) is checked as a whole: what lies inside it may run under its edge, which its clip or scroll bar is for.
// And where a research panel sits by its scene (styles.css, .scene-area): beside it while the two share 660 px or more,
// the scene keeping 400 px and the whole height; under it otherwise, the scene keeping at least 65% of the height.

/** What runs past its pane or the window, as readable lines; none when the layout is right. `panes` are selectors. */
function layoutProblems(panes) {
  const problems = [], slack = 1, view = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
  const round = rect => `${Math.round(rect.left)},${Math.round(rect.top)} to ${Math.round(rect.right)},${Math.round(rect.bottom)}`;
  const past = (rect, box) => rect.right > box.right + slack || rect.bottom > box.bottom + slack || rect.left < box.left - slack || rect.top < box.top - slack;
  const clips = element => { const style = getComputedStyle(element); return style.overflowX !== 'visible' || style.overflowY !== 'visible'; };
  const name = element => {
    const classes = typeof element.className === 'string' && element.className.trim() ? `.${element.className.trim().split(/\s+/).join('.')}` : '';
    const text = element.textContent?.trim().replace(/\s+/g, ' ').slice(0, 40);
    return `${element.tagName.toLowerCase()}${classes}${text ? ` "${text}"` : ''}`;
  };
  const page = document.documentElement;
  if (page.scrollWidth > innerWidth + slack || page.scrollHeight > innerHeight + slack) problems.push(`the page scrolls: ${page.scrollWidth} × ${page.scrollHeight} in ${innerWidth} × ${innerHeight}`);
  for (const selector of panes) {
    const found = [...document.querySelectorAll(selector)].filter(pane => pane.getBoundingClientRect().width > 0);
    if (!found.length) problems.push(`${selector} is not on screen`);
    for (const pane of found) {
      const box = pane.getBoundingClientRect();
      if (past(box, view)) problems.push(`${selector} runs past the window: ${round(box)} in ${innerWidth} × ${innerHeight}`);
      for (const element of pane.querySelectorAll('*')) {
        let clipped = false;
        for (let parent = element.parentElement; parent && parent !== pane; parent = parent.parentElement) if (clips(parent)) { clipped = true; break; }
        if (clipped) continue;
        const rect = element.getBoundingClientRect();
        if (!rect.width || !rect.height || getComputedStyle(element).visibility === 'hidden') continue;
        if (past(rect, box)) problems.push(`${name(element)} runs past ${selector}: ${round(rect)} in ${round(box)}`);
        if (/auto|scroll/.test(getComputedStyle(element).overflowX) && element.scrollWidth > element.clientWidth + slack) problems.push(`${name(element)} scrolls sideways: ${element.scrollWidth} in ${element.clientWidth}`);
      }
    }
  }
  return problems;
}

/** Where each research panel sits by its scene, against the rule, as readable lines; none when it keeps to it. */
function scenePanelProblems() {
  const problems = [];
  for (const split of document.querySelectorAll('.scene-split')) {
    const scene = split.querySelector(':scope > .v3d-host, :scope > .anatomy-stage'), panel = split.querySelector(':scope > .anatomy-panel');
    if (!scene || !panel) continue;
    const area = split.getBoundingClientRect(), at = scene.getBoundingClientRect(), side = panel.getBoundingClientRect();
    const under = side.top >= at.bottom - 1, room = Math.round(area.width);
    if (room >= 660 && under) problems.push(`the panel is under the scene in ${room} px`);
    if (room < 660 && !under) problems.push(`the panel is beside the scene in ${room} px`);
    if (!under && at.width < 400) problems.push(`the scene is ${Math.round(at.width)} px wide beside the panel`);
    if (!under && at.height < area.height - 1) problems.push(`the scene is ${Math.round(at.height)} px tall beside the panel, of ${Math.round(area.height)}`);
    if (under && at.height < area.height * 0.65 - 1) problems.push(`the scene is ${Math.round(at.height)} px tall, under 65% of ${Math.round(area.height)}`);
  }
  return problems;
}

/** The parts of the main window: the toolbar, the series list, the panes, the 3D view and the status bar. */
const WINDOW_PANES = ['.toolbar-region', '.app-status'];

module.exports = { layoutProblems, scenePanelProblems, WINDOW_PANES };
