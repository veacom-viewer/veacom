import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { hideUpdateNotice, updateNoticeHidden } from '../src/ui/updateNotice';

describe("the new-release notice's Don't show again", () => {
  const stored = new Map<string, string>();
  beforeEach(() => {
    stored.clear();
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => { stored.set(key, value); },
    } });
  });
  afterEach(() => { delete (globalThis as { localStorage?: unknown }).localStorage; });

  it('hides the notice for the release it was pressed for, and a newer release has a notice again', () => {
    assert.equal(updateNoticeHidden('0.1.0-beta.6'), false);
    hideUpdateNotice('0.1.0-beta.6');
    assert.equal(updateNoticeHidden('0.1.0-beta.6'), true);
    assert.equal(updateNoticeHidden('0.1.0-beta.7'), false);
  });

  it('shows the notice where the window keeps no storage', () => {
    delete (globalThis as { localStorage?: unknown }).localStorage;
    hideUpdateNotice('0.1.0-beta.6');
    assert.equal(updateNoticeHidden('0.1.0-beta.6'), false);
  });
});
