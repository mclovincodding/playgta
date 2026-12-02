// Element fullscreen for the touch play view, across browsers (standard or WebKit-prefixed, e.g.
// Android and iPad). iPhone Safari has none: the play view then only fills the browser window. The
// iPhone's native video player is never used, because it would hide the controls.
// Takes the document, element and screen orientation so it can be tested with plain objects.

export class PlayViewFullscreen {
  #doc;
  #element;
  #orientation;
  /** True while the play view is open. */
  #wanted = false;
  /** The turn opened without a user gesture: try once more on the next one. */
  #pending = false;

  constructor({ doc, element, orientation }) {
    this.#doc = doc;
    this.#element = element;
    this.#orientation = orientation;
    for (const type of ['fullscreenchange', 'webkitfullscreenchange']) {
      doc.addEventListener(type, () => void this.#lockLandscape());
    }
  }

  /** The play view opened. Browsers only allow fullscreen right after a user gesture. */
  enter() {
    this.#wanted = true;
    void this.#request(true);
  }

  /** Call on a user gesture (a finger lifting). */
  gesture() {
    if (!this.#pending) return;
    this.#pending = false;
    void this.#request(false);
  }

  /** The play view closed. */
  leave() {
    this.#wanted = false;
    this.#pending = false;
    this.#unlock();
    if (this.#isFull()) void this.#exit();
  }

  #supported() {
    const enabled = this.#doc.fullscreenEnabled ?? this.#doc.webkitFullscreenEnabled ?? false;
    return Boolean(enabled && (this.#element.requestFullscreen || this.#element.webkitRequestFullscreen));
  }

  #isFull() {
    return (this.#doc.fullscreenElement ?? this.#doc.webkitFullscreenElement ?? null) === this.#element;
  }

  async #request(retryLater) {
    if (!this.#supported() || this.#isFull()) return;
    try {
      const element = this.#element;
      await (element.requestFullscreen ? element.requestFullscreen() : element.webkitRequestFullscreen());
    } catch {
      // No user gesture (the turn started on its own): the next finger lift tries again.
    }
    if (!this.#wanted) {
      if (this.#isFull()) await this.#exit();
    } else if (retryLater) {
      this.#pending = !this.#isFull();
    }
  }

  async #exit() {
    const doc = this.#doc;
    try {
      await (doc.exitFullscreen ? doc.exitFullscreen() : doc.webkitExitFullscreen());
    } catch {
      // already out
    }
  }

  /** Best effort (Android); iPad and desktop refuse it, and the "rotate your phone" hint covers it. */
  async #lockLandscape() {
    if (!this.#wanted || !this.#isFull()) {
      this.#unlock();
      return;
    }
    try {
      await this.#orientation?.lock?.('landscape');
    } catch {
      // not allowed here
    }
  }

  #unlock() {
    try {
      this.#orientation?.unlock?.();
    } catch {
      // nothing was locked
    }
  }
}
