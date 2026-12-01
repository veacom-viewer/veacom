'use strict';
// The main window's first size and place: as large as it asks for, but never wider or taller than the display's work
// area (the screen less the menu bar and Dock, or the taskbar), and centred in it. A window larger than the screen
// leaves its right side and its status bar off screen, out of reach on a small laptop. On a work area smaller than
// the window's minimum, the minimum gives way to the work area for the same reason.

/** The most the window asks for, and the least it may be made, in screen points. */
const PREFERRED = Object.freeze({ width: 1500, height: 960 });
const MINIMUM = Object.freeze({ width: 900, height: 640 });

/** BrowserWindow's x, y, width, height, minWidth and minHeight for a work area ({ x, y, width, height }). */
function windowBounds(workArea, preferred = PREFERRED, minimum = MINIMUM) {
  const width = Math.min(preferred.width, workArea.width), height = Math.min(preferred.height, workArea.height);
  return {
    x: workArea.x + Math.round((workArea.width - width) / 2),
    y: workArea.y + Math.round((workArea.height - height) / 2),
    width, height,
    minWidth: Math.min(minimum.width, workArea.width),
    minHeight: Math.min(minimum.height, workArea.height),
  };
}

module.exports = { windowBounds, PREFERRED, MINIMUM };
