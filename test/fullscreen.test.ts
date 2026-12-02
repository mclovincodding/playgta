import { describe, expect, it } from 'bun:test';
import { PlayViewFullscreen } from '../public/js/fullscreen.js';

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** A fake page: `allow` says whether the browser grants fullscreen now (it needs a user gesture). */
function fakePage({ supported = true, prefix = false } = {}) {
  const page = { allow: true, requests: 0, locks: [] as string[], unlocks: 0 };
  const none: unknown = null;
  const doc = Object.assign(new EventTarget(), {
    fullscreenEnabled: !prefix && supported ? true : undefined,
    webkitFullscreenEnabled: prefix && supported ? true : undefined,
    fullscreenElement: none,
    webkitFullscreenElement: none,
  });
  const change = (element: unknown) => {
    if (prefix) doc.webkitFullscreenElement = element;
    else doc.fullscreenElement = element;
    doc.dispatchEvent(new Event(prefix ? 'webkitfullscreenchange' : 'fullscreenchange'));
  };
  const element: Record<string, unknown> = {};
  const request = () => {
    page.requests++;
    if (!page.allow) return Promise.reject(new TypeError('needs a user gesture'));
    change(element);
    return Promise.resolve();
  };
  const exit = () => {
    change(null);
    return Promise.resolve();
  };
  if (supported) element[prefix ? 'webkitRequestFullscreen' : 'requestFullscreen'] = request;
  Object.assign(doc, prefix ? { webkitExitFullscreen: exit } : { exitFullscreen: exit });
  const orientation = {
    lock: (value: string) => {
      page.locks.push(value);
      return Promise.resolve();
    },
    unlock: () => {
      page.unlocks++;
    },
  };
  const isFull = () => (prefix ? doc.webkitFullscreenElement : doc.fullscreenElement) === element;
  const view = new PlayViewFullscreen({ doc, element, orientation });
  return { page, view, isFull, change };
}

describe('play view fullscreen', () => {
  it('goes fullscreen in landscape, and leaves again', async () => {
    for (const prefix of [false, true]) {
      const { page, view, isFull } = fakePage({ prefix });
      view.enter();
      await flush();
      expect(isFull()).toBe(true);
      expect(page.locks).toStrictEqual(['landscape']);
      view.leave();
      await flush();
      expect(isFull()).toBe(false);
      expect(page.unlocks).toBeGreaterThan(0);
    }
  });

  it('retries once on the next gesture when the turn started without one', async () => {
    const { page, view, isFull } = fakePage();
    page.allow = false;
    view.enter();
    await flush();
    expect(isFull()).toBe(false);
    page.allow = true;
    view.gesture();
    await flush();
    expect(isFull()).toBe(true);
  });

  it('does not force a player back in after they left fullscreen themselves', async () => {
    const { page, view, isFull, change } = fakePage();
    view.enter();
    await flush();
    change(null); // the phone's back gesture
    view.gesture();
    await flush();
    expect(isFull()).toBe(false);
    expect(page.requests).toBe(1);
  });

  it('does nothing on a gesture outside the play view', async () => {
    const { page, view } = fakePage();
    page.allow = false;
    view.enter();
    await flush();
    view.leave();
    page.allow = true;
    view.gesture();
    await flush();
    expect(page.requests).toBe(1);
  });

  it('stays out when the view closed while the browser was still entering', async () => {
    const { view, isFull } = fakePage();
    view.enter();
    view.leave();
    await flush();
    expect(isFull()).toBe(false);
  });

  it('leaves the page alone where there is no element fullscreen (iPhone)', async () => {
    const { page, view } = fakePage({ supported: false });
    view.enter();
    view.gesture();
    view.leave();
    await flush();
    expect(page.requests).toBe(0);
    expect(page.locks).toStrictEqual([]);
  });
});
