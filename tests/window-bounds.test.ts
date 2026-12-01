import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createRequire } from 'node:module';

interface Area { x: number; y: number; width: number; height: number }
interface Bounds extends Area { minWidth: number; minHeight: number }
const require = createRequire(import.meta.url);
const { windowBounds } = require('../electron/window-bounds.cjs') as { windowBounds: (workArea: Area) => Bounds };

describe('main window bounds', () => {
  it('fills a work area smaller than 1500 × 960, never past it', () => {
    assert.deepEqual(windowBounds({ x: 0, y: 0, width: 1280, height: 800 }), { x: 0, y: 0, width: 1280, height: 800, minWidth: 900, minHeight: 640 });
    assert.deepEqual(windowBounds({ x: 0, y: 0, width: 1440, height: 900 }), { x: 0, y: 0, width: 1440, height: 900, minWidth: 900, minHeight: 640 });
  });

  it('asks for no more than 1500 × 960, centred in a larger work area', () => {
    assert.deepEqual(windowBounds({ x: 0, y: 0, width: 1512, height: 982 }), { x: 6, y: 11, width: 1500, height: 960, minWidth: 900, minHeight: 640 });
    assert.deepEqual(windowBounds({ x: 0, y: 0, width: 1920, height: 1080 }), { x: 210, y: 60, width: 1500, height: 960, minWidth: 900, minHeight: 640 });
  });

  it('keeps to a work area that starts below a menu bar or on a second display', () => {
    // A 14-inch MacBook Pro: the menu bar takes the top 38 points, the Dock the bottom.
    assert.deepEqual(windowBounds({ x: 0, y: 38, width: 1512, height: 870 }), { x: 6, y: 38, width: 1500, height: 870, minWidth: 900, minHeight: 640 });
    assert.deepEqual(windowBounds({ x: -1280, y: 0, width: 1280, height: 760 }), { x: -1280, y: 0, width: 1280, height: 760, minWidth: 900, minHeight: 640 });
  });

  it('lets the minimum give way on a work area smaller than it', () => {
    assert.deepEqual(windowBounds({ x: 0, y: 25, width: 800, height: 575 }), { x: 0, y: 25, width: 800, height: 575, minWidth: 800, minHeight: 575 });
  });
});
