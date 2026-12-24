import {setupDragAndDrop} from './dragndrop.js';
import {arrayBufferToString} from './trace-compression.js';
import './dom-utils.js'; // Registers globalThis.$
import {setupFileInput} from './dom-utils.js';
import {createProgressDialog} from './progress-dialog.js';

const devtoolsBaseUrl = `/devtools_front_end/trace_app.html?panel=timeline`;

let displayLoadSeq = 0;
/** @type {AbortController | null} */
let activeLoadAbort = null;

function closeProgressDialogs() {
  for (const el of document.querySelectorAll('dialog#progress-dialog')) {
    const dialog = /** @type {HTMLDialogElement} */ (el);
    if (dialog.open) dialog.close();
    dialog.remove();
  }
}

/**
 * Wait for the DevTools iframe to both finish loading and signal REHYDRATING_IFRAME_READY.
 * Resolves to false if aborted by a newer displayTrace() call.
 * @param {HTMLIFrameElement} iframe
 * @param {AbortSignal} signal
 * @returns {Promise<boolean>}
 */
function loadDevToolsIframe(iframe, signal) {
  return new Promise(resolve => {
    let loaded = false;
    let ready = false;

    const cleanup = () => {
      iframe.removeEventListener('load', onLoad);
      window.removeEventListener('message', onMessage);
      signal.removeEventListener('abort', onAbort);
    };

    const maybeDone = () => {
      if (loaded && ready) {
        cleanup();
        resolve(true);
      }
    };

    const onLoad = () => {
      loaded = true;
      maybeDone();
    };

    /** @param {MessageEvent} e */
    const onMessage = e => {
      if (e.source === iframe.contentWindow && e.data && typeof e.data === 'object' && e.data.type === 'REHYDRATING_IFRAME_READY') {
        ready = true;
        maybeDone();
      }
    };

    const onAbort = () => {
      cleanup();
      resolve(false);
    };

    iframe.addEventListener('load', onLoad);
    window.addEventListener('message', onMessage);
    signal.addEventListener('abort', onAbort, {once: true});
    iframe.src = `${devtoolsBaseUrl}`;
  });
}

/**
 * Attach a saved DevTools breadcrumb so the trace opens zoomed onto the target window
 * while still allowing the user to zoom back out to the full trace in the minimap.
 * @param {Record<string, any>} trace
 * @param {{startMs: number, endMs: number}} windowMs
 */
function attachInitialBreadcrumb(trace, windowMs) {
  const events = Array.isArray(trace.traceEvents) ? trace.traceEvents : [];
  let traceMin = Infinity;
  let traceMax = 0;
  for (const evt of events) {
    if (typeof evt.ts !== 'number') continue;
    if (evt.ts > 0 && evt.ts < traceMin) traceMin = evt.ts;
    const end = evt.ts + (typeof evt.dur === 'number' ? evt.dur : 0);
    if (end > traceMax) traceMax = end;
  }
  if (!Number.isFinite(traceMin) || traceMax <= traceMin) return;

  // TracingStartedInBrowser is emitted at ts=0 by fieldtrace, anchoring traceBounds.min at 0.
  const fullMin = 0;
  const fullMax = traceMax;
  const spanUs = Math.max(1000, Math.round((windowMs.endMs - windowMs.startMs) * 1000));
  const padUs = Math.round(spanUs * 0.08);
  const childMin = Math.max(fullMin, Math.round(windowMs.startMs * 1000) - padUs);
  const childMax = Math.min(fullMax, Math.round(windowMs.endMs * 1000) + padUs);
  if (childMax - childMin < 1000) return;

  trace.metadata = {
    ...(trace.metadata || {}),
    modifications: {
      entriesModifications: {hiddenEntries: [], expandableEntries: []},
      annotations: {entryLabels: [], labelledTimeRanges: [], linksBetweenEntries: []},
      initialBreadcrumb: {
        window: {min: fullMin, max: fullMax, range: fullMax - fullMin},
        child: {
          window: {min: childMin, max: childMax, range: childMax - childMin},
          child: null,
        },
      },
    },
  };
}

/**
 * @param {string | ArrayBuffer | Blob | Record<string, any>} traceInput
 * @param {{zoomWindowMs?: {startMs: number, endMs: number}}} [options]
 * @returns {Promise<boolean>}
 */
export async function displayTrace(traceInput, options) {
  if (traceInput == null) {
    console.warn('Ignoring empty trace input');
    return false;
  }

  // Cancel any in-flight load and ensure only one progress dialog exists at a time.
  const loadId = ++displayLoadSeq;
  activeLoadAbort?.abort();
  const controller = new AbortController();
  activeLoadAbort = controller;
  closeProgressDialogs();

  const previousClassName = document.documentElement.className || 'state--landing';
  document.documentElement.className = 'state--viewing';

  // Create and show the progress dialog
  const {dialog} = createProgressDialog(['Converting', 'Reticulating trace splines'], 2000);
  document.body.appendChild(dialog);
  dialog.showModal();

  try {
    if (traceInput instanceof Blob) {
      traceInput = await traceInput.arrayBuffer();
      if (loadId !== displayLoadSeq) return false;
    }
    if (traceInput instanceof ArrayBuffer) {
      traceInput = await arrayBufferToString(traceInput);
      if (loadId !== displayLoadSeq) return false;
    }

    let parsed = typeof traceInput === 'string' ? JSON.parse(traceInput) : traceInput;
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('Trace input must be a JSON object or array');
    }

    if (Array.isArray(parsed.entries)) {
      console.log('Received fieldtrace: ', parsed);
      const mainUrl = parsed.entries.filter(/** @param {{entryType?: string, name?: string} | null} e */ e => e?.entryType === 'navigation')?.at(-1)?.name;
      const origin = mainUrl ? URL.parse(mainUrl)?.origin?.replace('https://', '').replace('http://', '').replace('www.', '') : undefined;
      if (origin) {
        document.title = `${origin} | fieldtrace`;
      }
      // It's a fieldtrace. Convert!
      console.log('Dynamically importing fieldtrace-convert.js...');
      // @ts-expect-error - fieldtrace-convert.js is compiled and copied to dist/ at build time
      const {toTrace} = await import('./fieldtrace-convert.js');
      if (loadId !== displayLoadSeq) return false;
      parsed = toTrace(parsed);
      console.log('Converted to trace format', parsed);
    } else {
      console.log('Already in trace format:', parsed);
    }
    if (options?.zoomWindowMs) {
      attachInitialBreadcrumb(parsed, options.zoomWindowMs);
    }
    const traceJson = JSON.stringify(parsed);

    const iframe = $('iframe#ifr-dt');
    const iframeLoaded = await loadDevToolsIframe(iframe, controller.signal);
    if (!iframeLoaded || loadId !== displayLoadSeq) return false;

    // just a lil bit more.
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 500);
      controller.signal.addEventListener('abort', () => {
        clearTimeout(timer);
        resolve(void 0);
      }, {once: true});
    });
    if (loadId !== displayLoadSeq) return false;

    // Close and remove the progress dialog
    if (dialog.open) dialog.close();
    dialog.remove();

    // Thanks Sam! https://crrev.com/c/7076796 "Add targetOrigin parameter to postMessage in RehydratingConnection (7076796)"
    iframe.contentWindow?.postMessage({type: 'REHYDRATING_TRACE_FILE', traceJson}, '*');
    return true;
  } catch (err) {
    if (loadId === displayLoadSeq) {
      document.documentElement.className = previousClassName;
      console.warn('Failed to display trace:', err);
    }
    return false;
  } finally {
    if (dialog.open) dialog.close();
    dialog.remove();
    if (activeLoadAbort === controller) {
      activeLoadAbort = null;
    }
  }
}

async function readParams() {
  const url = URL.parse(location.href);
  const fieldTrace = url?.searchParams.get('fieldtrace');
  if (!fieldTrace) return;

  try {
    const res = await fetch(fieldTrace);
    if (!res.ok) throw new Error(`Failed to fetch fieldtrace (${res.status})`);
    await displayTrace(await res.arrayBuffer());
  } catch (err) {
    console.warn('Failed to load fieldtrace param:', err);
  }
}

/**
 * @param {FileList|null} fileList
 */
async function handleFile(fileList) {
  if (!fileList || fileList.length === 0) return;
  if (fileList.length !== 1) {
    console.warn('Can only open 1 trace at a time');
    return;
  }
  await displayTrace(fileList[0]);
}

/**
 * Wire up drag-and-drop, file picker, clipboard paste, query params,
 * home button, and postMessage ingestion for a non-uploading viewer page.
 * @param {string} [homePath]
 */
export function initNoUploadViewer(homePath = location.pathname) {
  $('.toolbar-button--home').addEventListener('click', e => {
    e.preventDefault();
    location.href = homePath;
  });

  setupDragAndDrop(handleFile);
  readParams();
  setupFileInput(handleFile);

  // Handle pasting of trace file contents.
  document.body.addEventListener('paste', async e => {
    const pastedText = e.clipboardData?.getData('text/plain');
    if (!pastedText) return;
    if (!(pastedText.startsWith('[') || pastedText.startsWith('{'))) return;

    await displayTrace(pastedText);
  });

  // If anyone opens trace.cafe as a popup or iframe, inform them
  window.addEventListener('load', _ => {
    window.opener?.postMessage('CAFEOPEN', '*');
    if (window.parent !== window) {
      window.parent.postMessage('CAFEOPEN', '*');
    }
  });

  // Allow receiving traces over postMessage
  window.addEventListener('message', async e => {
    if (e.data == null) return;
    const isObj = typeof e.data === 'object';
    const msg = isObj ? (e.data.msg ?? e.data) : e.data;
    const data = isObj ? e.data.data : undefined;
    const hasData = typeof data === 'string'
      ? data.length > 0
      : Boolean(data && typeof data === 'object' && Object.keys(data).length);
    console.log('postMessage received', msg, hasData ? 'with data' : '');

    const targetOrigin = e.origin && e.origin !== 'null' ? e.origin : '*';
    switch (msg) {
      case 'PING':
        e.source?.postMessage('PONG', {targetOrigin});
        break;
      case 'VIEW':
      case 'TRACE':
        if (await displayTrace(data)) {
          e.source?.postMessage({msg: 'UPLOADCOMPLETE'}, {targetOrigin});
        }
        break;
      case 'UPLOADCOMPLETE-softnav':
        console.log('Trace sent to softnav viewer!');
        break;
      default:
    }
  });
}
