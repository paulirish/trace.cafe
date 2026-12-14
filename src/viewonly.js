import {setupDragAndDrop} from './dragndrop.js';
import {arrayBufferToString} from './trace-compression.js';
import './dom-utils.js'; // Registers globalThis.$
import {setupFileInput} from './dom-utils.js';
import {createProgressDialog} from './progress-dialog.js';

const chromiumHashVer = ['afb989e0e1cd54ffc8edd6b4865e32aef9ae3245', '143.0.7494.0'];
const devtoolsBaseUrl = `https://chrome-devtools-frontend.appspot.com/serve_rev/@${chromiumHashVer[0]}/trace_app.html?panel=timeline`;


const iframeReady = new Promise(resolve => {
  window.addEventListener('message', e => {
    if (e.data.type === 'REHYDRATING_IFRAME_READY') {
      resolve(void 0);
    }
  });
});





/**
 * @param {string | ArrayBuffer | Blob | Record<string, any>} traceInput
 */
async function displayTrace(traceInput) {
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
    const origin = URL.parse(mainUrl)?.origin?.replace('https://','').replace('http://','').replace('www.','');
    if (origin) {
      document.title = `${origin} | fieldtrace`;
    }
    // It's a fieldtrace. Convert!
    console.log('Dynamically importing fieldtrace-convert.js...');
    // @ts-expect-error - fieldtrace-convert.js is compiled and copied to dist/ at build time
    const { toTrace } = await import('./fieldtrace-convert.js');
    parsed = toTrace(parsed);
    console.log('Converted to trace format', parsed);
  } else {
    console.log('Already in trace format:', parsed);
  }
  const traceJson = JSON.stringify(parsed);

  const iframe = $('iframe#ifr-dt');
  iframe.src = `${devtoolsBaseUrl}`; // ?loadTimelineFromURL=data:

  await new Promise(resolve => {iframe.onload = resolve});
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

$('.toolbar-button--home').addEventListener('click', e => {
  e.preventDefault();
  location.href = '/view/';
});

setupDragAndDrop(handleFile);
readParams(); // Handle permalinks and load stuff
setupFileInput(handleFile);

/** @type {number | undefined} */
let copyResetTimer;

$('#copy-collector')?.addEventListener('click', async e => {
  const btn = /** @type {HTMLButtonElement} */ (e.currentTarget);
  const res = await fetch('./fieldtrace-debug.js');
  if (!res.ok) throw new Error(`Failed to fetch fieldtrace-debug.js (${res.status})`);
  const code = await res.text();
  await navigator.clipboard.writeText(code);

  btn.dataset.copied = 'true';
  btn.textContent = '✓ Copied to clipboard';
  clearTimeout(copyResetTimer);
  copyResetTimer = setTimeout(() => {
    delete btn.dataset.copied;
    btn.textContent = 'Copy DevTools snippet';
  }, 2500);
});

/**
 * Named helpers so the captured JS Self-Profiling flamechart has clear frames.
 * @param {number} durationMs
 */
function computeDemoChecksums(durationMs) {
  const end = performance.now() + durationMs;
  let acc = 0;
  while (performance.now() < end) {
    for (let i = 0; i < 500; i++) {
      acc = (acc * 31 + Math.imul(i, 2654435761)) | 0;
    }
  }
  return acc;
}

/**
 * Forces style recalculation and layout so layout/rendering work shows up in LoAF.
 */
function triggerDemoLayout() {
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;top:-9999px;left:0;width:320px;';
  for (let i = 0; i < 200; i++) {
    const row = document.createElement('div');
    row.textContent = `item ${i}`;
    row.style.padding = `${(i % 5) + 1}px`;
    box.appendChild(row);
  }
  document.body.appendChild(box);
  let totalHeight = 0;
  for (let i = 0; i < 10; i++) {
    box.style.width = `${280 + i * 8}px`;
    totalHeight += box.offsetHeight;
  }
  box.remove();
  return totalHeight;
}

/**
 * @param {string[]} payloads
 */
function processDemoAssets(payloads) {
  let hash = 0;
  for (const text of payloads) {
    for (let i = 0; i < text.length; i++) {
      hash = (hash * 33 + text.charCodeAt(i)) | 0;
    }
  }
  return hash + computeDemoChecksums(35);
}

async function runDemoCapture() {
  /** @type {PerformanceEntry[]} */
  const entries = [];
  /** @type {{stop(): Promise<unknown>} | undefined} */
  let profiler;
  try {
    const ProfilerCtor = /** @type {any} */ (window).Profiler;
    if (ProfilerCtor) {
      profiler = new ProfilerCtor({sampleInterval: 1, maxBufferSize: Number.MAX_SAFE_INTEGER});
    }
  } catch {}

  const obs = new PerformanceObserver(list => entries.push(...list.getEntries()));
  for (const type of PerformanceObserver.supportedEntryTypes) {
    obs.observe(/** @type {PerformanceObserverInit} */ ({
      type,
      buffered: true,
      durationThreshold: 0,
      includeSoftNavigationObservations: true,
    }));
  }

  // 1. Synchronous JS + layout work inside the click interaction (shows in EventTiming + LoAF)
  performance.mark('demo:click-start');
  computeDemoChecksums(65);
  triggerDemoLayout();
  performance.measure('demo:js-and-layout', 'demo:click-start');

  // 2. Same-origin network fetches (shows in Network track)
  performance.mark('demo:network-start');
  const bust = Date.now();
  const payloads = await Promise.all([
    fetch(`./fieldtrace-debug.js?demo=${bust}`, {cache: 'no-store'}).then(r => r.text()),
    fetch(`./fieldtrace-convert.js?demo=${bust}`, {cache: 'no-store'}).then(r => r.text()),
  ]);
  performance.measure('demo:network-fetches', 'demo:network-start');

  // 3. Post-fetch JS processing
  performance.mark('demo:process-start');
  processDemoAssets(payloads);
  performance.measure('demo:process-assets', 'demo:process-start');

  // Let final paint / LoAF / EventTiming entries flush before stopping
  await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 100)));

  const profile = (await profiler?.stop()) ?? undefined;
  entries.push(...obs.takeRecords());
  obs.disconnect();

  const fieldTrace = JSON.parse(JSON.stringify({entries: Array.from(new Set(entries)), profile}));
  await displayTrace(fieldTrace);
}

$('#run-demo')?.addEventListener('click', async e => {
  const btn = /** @type {HTMLButtonElement} */ (e.currentTarget);
  btn.disabled = true;
  btn.textContent = 'Capturing…';
  try {
    await runDemoCapture();
  } finally {
    btn.disabled = false;
    btn.textContent = 'Capture a fieldtrace of clicking this button';
  }
});


// Handle pasting of trace file contents.
document.body.addEventListener('paste', async e => {
  const pastedText = e.clipboardData?.getData('text/plain');
  if (!pastedText) return;
  if (!(pastedText.startsWith('[') || pastedText.startsWith('{'))) return;

  displayTrace(pastedText);
});

// If anyone opens trace.cafe as a popup, inform them
window.addEventListener('load', _ => {
  window.opener?.postMessage('CAFEOPEN', '*');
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
      console.log('Trace sent to softnav viewer!')
      break;
    default:
  }
});
