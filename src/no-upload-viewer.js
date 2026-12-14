import {setupDragAndDrop} from './dragndrop.js';
import {arrayBufferToString} from './trace-compression.js';
import './dom-utils.js'; // Registers globalThis.$
import {setupFileInput} from './dom-utils.js';
import {createProgressDialog} from './progress-dialog.js';

const devtoolsBaseUrl = `/devtools_front_end/trace_app.html?panel=timeline`;

const iframeReady = new Promise(resolve => {
  window.addEventListener('message', e => {
    if (e.data.type === 'REHYDRATING_IFRAME_READY') {
      resolve(void 0);
    }
  });
});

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
 */
export async function displayTrace(traceInput, options) {
  document.documentElement.className = 'state--viewing';

  // Create and show the progress dialog
  const {dialog} = createProgressDialog(['Converting', 'Reticulating trace splines'], 2000);
  document.body.appendChild(dialog);
  dialog.showModal();

  if (traceInput instanceof Blob) {
    traceInput = await traceInput.arrayBuffer();
  }
  if (traceInput instanceof ArrayBuffer) {
    traceInput = await arrayBufferToString(traceInput);
  }

  let parsed = typeof traceInput === 'string' ? JSON.parse(traceInput) : traceInput;
  if (Array.isArray(parsed.entries)) {
    console.log('Received fieldtrace: ', parsed);
    const mainUrl = parsed.entries.filter(/** @param {{entryType?: string, name?: string}} e */ e => e.entryType === 'navigation')?.at(-1)?.name;
    const origin = URL.parse(mainUrl)?.origin?.replace('https://', '').replace('http://', '').replace('www.', '');
    if (origin) {
      document.title = `${origin} | fieldtrace`;
    }
    // It's a fieldtrace. Convert!
    console.log('Dynamically importing fieldtrace-convert.js...');
    // @ts-expect-error - fieldtrace-convert.js is compiled and copied to dist/ at build time
    const {toTrace} = await import('./fieldtrace-convert.js');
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
  iframe.src = `${devtoolsBaseUrl}`;

  await new Promise(resolve => {
    iframe.onload = resolve;
  });
  await iframeReady;
  // just a lil bit more.
  await new Promise(resolve => setTimeout(resolve, 500));

  // Close and remove the progress dialog
  dialog.close();
  dialog.remove();

  // Thanks Sam! https://crrev.com/c/7076796 "Add targetOrigin parameter to postMessage in RehydratingConnection (7076796)"
  iframe.contentWindow?.postMessage({type: 'REHYDRATING_TRACE_FILE', traceJson}, '*');
}

async function readParams() {
  const url = URL.parse(location.href);
  const fieldTrace = url?.searchParams.get('fieldtrace');
  if (!fieldTrace) return;

  await fetch(fieldTrace).then(r => r.arrayBuffer()).then(displayTrace);
}

/**
 * @param {FileList|null} fileList
 */
async function handleFile(fileList) {
  if (!fileList || fileList.length === 0) return;
  if (fileList.length !== 1) {
    throw console.error('Can only upload 1 trace at a time');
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

    displayTrace(pastedText);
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
    const msg = e.data.msg ?? e.data;
    const data = e.data.data;
    console.log('postMessage received', msg, data && Object.keys(data).length ? 'with data' : '');

    switch (msg) {
      case 'PING':
        e.source?.postMessage('PONG', {targetOrigin: e.origin});
        break;
      case 'VIEW':
      case 'TRACE':
        await displayTrace(data);
        e.source?.postMessage({msg: 'UPLOADCOMPLETE'}, {targetOrigin: e.origin});
        break;
      case 'UPLOADCOMPLETE-softnav':
        console.log('Trace sent to softnav viewer!');
        break;
      default:
    }
  });
}
