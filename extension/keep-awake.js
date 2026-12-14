/*
 * gemini-web-acp —— Foreground Keep-Awake Shim (MAIN world, document_start)
 * -------------------------------------------------------------------------
 * Based on Krittof/gemini-web-bridge-cli (MIT).
 * Keeps Gemini Web's Angular/Quill SPA perceiving the document as visible and
 * focused even when the managed browser window stays occluded or minimized in
 * the background, preventing requestAnimationFrame/composer submission stalls.
 *
 * Toggleable via document.documentElement.dataset.gwaKeepAwake ('0' disables).
 */
(function (root) {
  'use strict';

  if (root.__GWA_KEEP_AWAKE__) return;
  root.__GWA_KEEP_AWAKE__ = true;

  const doc = root.document;
  if (!doc) return;

  function isActive() {
    const el = doc.documentElement;
    return !el || el.dataset?.gwaKeepAwake !== '0';
  }

  const docProto = (typeof Document !== 'undefined' && Document.prototype)
    ? Document.prototype
    : Object.getPrototypeOf(doc);

  if (docProto) {
    const origHidden = Object.getOwnPropertyDescriptor(docProto, 'hidden');
    const origVis = Object.getOwnPropertyDescriptor(docProto, 'visibilityState');
    const origWebkitHidden = Object.getOwnPropertyDescriptor(docProto, 'webkitHidden');
    const origWebkitVis = Object.getOwnPropertyDescriptor(docProto, 'webkitVisibilityState');
    const origHasFocus = docProto.hasFocus;

    try {
      if (origHidden?.configurable && typeof origHidden.get === 'function') {
        Object.defineProperty(docProto, 'hidden', {
          configurable: true,
          enumerable: true,
          get() {
            return isActive() ? false : origHidden.get.call(this);
          },
        });
      }
      if (origVis?.configurable && typeof origVis.get === 'function') {
        Object.defineProperty(docProto, 'visibilityState', {
          configurable: true,
          enumerable: true,
          get() {
            return isActive() ? 'visible' : origVis.get.call(this);
          },
        });
      }
      if (origWebkitHidden?.configurable && typeof origWebkitHidden.get === 'function') {
        Object.defineProperty(docProto, 'webkitHidden', {
          configurable: true,
          enumerable: true,
          get() {
            return isActive() ? false : origWebkitHidden.get.call(this);
          },
        });
      }
      if (origWebkitVis?.configurable && typeof origWebkitVis.get === 'function') {
        Object.defineProperty(docProto, 'webkitVisibilityState', {
          configurable: true,
          enumerable: true,
          get() {
            return isActive() ? 'visible' : origWebkitVis.get.call(this);
          },
        });
      }
      if (typeof origHasFocus === 'function') {
        docProto.hasFocus = function hasFocus() {
          return isActive() ? true : origHasFocus.call(this);
        };
      }
    } catch {}
  }

  function blockLifecycleEvent(evt) {
    if (!isActive()) return;
    evt?.stopImmediatePropagation?.();
  }

  for (const evtName of ['visibilitychange', 'webkitvisibilitychange', 'freeze']) {
    doc.addEventListener?.(evtName, blockLifecycleEvent, true);
    root.addEventListener?.(evtName, blockLifecycleEvent, true);
  }

  root.addEventListener?.('blur', (evt) => {
    if (!isActive()) return;
    if (!evt?.target || evt.target === root || evt.target === root.window || evt.target === doc) {
      evt?.stopImmediatePropagation?.();
    }
  }, true);
})(typeof globalThis !== 'undefined' ? globalThis : window);
