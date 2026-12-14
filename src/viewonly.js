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
 * Deep named call stacks so the JS Self-Profiling flamechart has realistic depth.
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

/** @param {number} ms */
function layoutFlameRows(ms) {
  return computeDemoChecksums(ms);
}

/** @param {number} ms */
function buildFlameHierarchy(ms) {
  return layoutFlameRows(ms * 0.5) + computeDemoChecksums(ms * 0.5);
}

/** @param {number} ms */
function parseTraceEvents(ms) {
  return buildFlameHierarchy(ms);
}

/**
 * Appends a substantial invisible DOM tree with non-trivial CSS selectors so LoAF captures
 * both forced style/layout (`forcedStyleAndLayoutDuration`) inside JS and a chunky
 * end-of-frame rendering pass (`styleAndLayoutStart` → Recalculate Style, Layout, Paint).
 * @param {number} [count]
 * @returns {HTMLDivElement}
 */
function mountDemoDomWorkload(count = 5500) {
  const container = document.createElement('div');
  container.className = 'demo-layout-workload';
  container.style.cssText = [
    'position:fixed',
    'inset:0',
    'opacity:0',
    'pointer-events:none',
    'overflow:hidden',
    'display:grid',
    'grid-template-columns:repeat(8,minmax(0,1fr))',
    'gap:4px',
  ].join(';');

  const style = document.createElement('style');
  style.textContent = `
    .demo-layout-workload .card:nth-child(odd) { padding: 6px 8px; border-radius: 4px; box-shadow: 0 1px 2px rgba(0,0,0,0.08); }
    .demo-layout-workload .card:nth-child(even) { padding: 4px 10px; border: 1px solid #ccc; }
    .demo-layout-workload .card:not(:last-child) > span:first-child { font-weight: 600; display: inline-block; }
    .demo-layout-workload .card > span:nth-of-type(2) { display: flex; justify-content: space-between; }
    .demo-layout-workload.expanded .card { padding: 9px 12px; letter-spacing: 0.02em; }
  `;
  container.appendChild(style);

  const frag = document.createDocumentFragment();
  for (let i = 0; i < count; i++) {
    const card = document.createElement('div');
    card.className = 'card';
    const title = document.createElement('span');
    title.textContent = `Node ${i}`;
    const meta = document.createElement('span');
    meta.textContent = `${(i * 17) % 997}ms`;
    card.append(title, meta);
    frag.appendChild(card);
  }
  container.appendChild(frag);
  document.body.appendChild(container);

  // Trigger one forced style+layout inside JS (shows as forcedStyleAndLayoutDuration),
  // then dirty the tree again so the frame's own styleAndLayoutStart render pass is large too.
  void container.offsetHeight;
  container.classList.add('expanded');
  return container;
}

function hydrateDemoScene() {
  parseTraceEvents(40);
  const workload = mountDemoDomWorkload(5500);
  // Clean up on the following frame after style recalc + layout + paint completes
  requestAnimationFrame(() => requestAnimationFrame(() => workload.remove()));
}

/** @param {string} rawMap */
function decodeVlqMappings(rawMap) {
  const parsed = JSON.parse(rawMap);
  const sourcesCount = Array.isArray(parsed.sources) ? parsed.sources.length : 0;
  return sourcesCount + buildFlameHierarchy(28);
}

/** @param {string} rawMap */
function parseDemoSourceMap(rawMap) {
  const start = performance.now();
  const result = decodeVlqMappings(rawMap);
  performance.measure('demo:parse-sourcemap', {start, end: performance.now()});
  return result;
}

/** @param {string} scriptText */
function tokenizeBundleSource(scriptText) {
  let hash = 0;
  for (let i = 0; i < scriptText.length; i++) {
    hash = (hash * 33 + scriptText.charCodeAt(i)) | 0;
  }
  return hash + parseTraceEvents(32);
}

/** @param {string} scriptText */
function indexDemoBundle(scriptText) {
  const start = performance.now();
  const result = tokenizeBundleSource(scriptText);
  performance.measure('demo:index-bundle', {start, end: performance.now()});
  return result;
}

/** @param {number} count */
function renderDemoSummary(count) {
  const start = performance.now();
  const res = parseTraceEvents(45) + count;
  const workload = mountDemoDomWorkload();
  requestAnimationFrame(() => requestAnimationFrame(() => workload.remove()));
  performance.measure('demo:render-summary', {start, end: performance.now()});
  return res;
}

/**
 * @param {string} url
 * @returns {Promise<void>}
 */
function loadDemoImage(url) {
  return new Promise(resolve => {
    const img = new Image();
    img.onload = () => resolve();
    img.onerror = () => resolve();
    img.src = url;
  });
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * @typedef {{entries: PerformanceEntry[], obs: PerformanceObserver, profiler: {stop(): Promise<unknown>} | undefined}} DemoRecorder
 */

/** @type {DemoRecorder | undefined} */
let activeDemoRecorder;

/**
 * Start observing + JS self-profiling. Warming on mouseenter ensures the profiler
 * is already collecting samples before the click handler fires.
 * @returns {DemoRecorder}
 */
function startDemoRecorder() {
  if (activeDemoRecorder) return activeDemoRecorder;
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

  activeDemoRecorder = {entries, obs, profiler};
  return activeDemoRecorder;
}

function discardDemoRecorder() {
  if (!activeDemoRecorder) return;
  const recorder = activeDemoRecorder;
  activeDemoRecorder = undefined;
  recorder.obs.disconnect();
  void recorder.profiler?.stop();
}

/**
 * @param {HTMLButtonElement} btn
 */
async function runDemoCapture(btn) {
  const recorder = startDemoRecorder();
  activeDemoRecorder = undefined;

  const bust = Date.now();
  performance.mark('demo:start');

  // 1. Synchronous JS + layout work inside the click interaction (EventTiming + LoAF + deep CPU stacks)
  const interactionStart = performance.now();
  hydrateDemoScene();
  performance.measure('demo:click-interaction', {start: interactionStart, end: performance.now()});

  // 2. Wave 1: parallel cluster of HTML, JS, CSS, and source map requests (realistic waterfall)
  const wave1Start = performance.now();
  const [rawMap] = await Promise.all([
    fetch(`/fieldtrace-convert.js.map?demo=${bust}`, {cache: 'no-store'}).then(r => r.text()),
    fetch(`/?demo=${bust}`, {cache: 'no-store'}).then(r => r.text()),
    fetch(`/fieldtrace-debug.js?demo=${bust}`, {cache: 'no-store'}).then(r => r.text()),
    fetch(`/file-namer.js?demo=${bust}`, {cache: 'no-store'}).then(r => r.text()),
    fetch(`/lhr-storage.js?demo=${bust}`, {cache: 'no-store'}).then(r => r.text()),
    fetch(`/devtools_front_end/ui/legacy/inspectorCommon.css?demo=${bust}`, {cache: 'no-store'}).then(r => r.text()),
    fetch(`/devtools_front_end/design_system_tokens.css?demo=${bust}`, {cache: 'no-store'}).then(r => r.text()),
    fetch(`/viewonly.js.map?demo=${bust}`, {cache: 'no-store'}).then(r => r.text()),
  ]);
  performance.measure('demo:wave-1-network', {start: wave1Start, end: performance.now()});

  parseDemoSourceMap(rawMap);

  // 3. Wave 2: follow-up parallel burst of larger JS, CSS, images, HTML, and source map
  await wait(20);
  const wave2Start = performance.now();
  const [scriptText] = await Promise.all([
    fetch(`/fieldtrace-convert.js?demo=${bust}`, {cache: 'no-store'}).then(r => r.text()),
    fetch(`/app.js?demo=${bust}`, {cache: 'no-store'}).then(r => r.text()),
    fetch(`/app.js.map?demo=${bust}`, {cache: 'no-store'}).then(r => r.text()),
    fetch(`/devtools_front_end/application_tokens.css?demo=${bust}`, {cache: 'no-store'}).then(r => r.text()),
    fetch(`/softnav-viewer.html?demo=${bust}`, {cache: 'no-store'}).then(r => r.text()),
    loadDemoImage(`/devtools_front_end/Images/accelerometer-top.png?demo=${bust}`),
    loadDemoImage(`/devtools_front_end/Images/search.svg?demo=${bust}`),
    loadDemoImage(`/devtools_front_end/Images/warning-filled.svg?demo=${bust}`),
  ]);
  performance.measure('demo:wave-2-network', {start: wave2Start, end: performance.now()});

  indexDemoBundle(scriptText);

  // 4. Final main-thread burst after both waves settle
  await wait(25);
  renderDemoSummary(16);
  performance.mark('demo:complete');
  performance.measure('demo:total', 'demo:start', 'demo:complete');

  // Let final paint / LoAF / EventTiming / ResourceTiming entries flush before stopping
  await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 100)));

  const profile = (await recorder.profiler?.stop()) ?? undefined;
  recorder.entries.push(...recorder.obs.takeRecords());
  recorder.obs.disconnect();

  const fieldTrace = JSON.parse(JSON.stringify({entries: Array.from(new Set(recorder.entries)), profile}));

  // Pause briefly after stopping capture so the user sees completion before switching views
  btn.dataset.captured = 'true';
  btn.textContent = `✓ Captured ${fieldTrace.entries.length} entries — opening in DevTools…`;
  await wait(650);

  await displayTrace(fieldTrace);
}

const demoBtn = $('button#run-demo');
demoBtn?.addEventListener('mouseenter', () => {
  startDemoRecorder();
});
demoBtn?.addEventListener('mouseleave', () => {
  if (!demoBtn.disabled) discardDemoRecorder();
});
demoBtn?.addEventListener('click', async e => {
  const btn = /** @type {HTMLButtonElement} */ (e.currentTarget);
  const origText = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Capturing click, JS & network…';
  try {
    await runDemoCapture(btn);
  } finally {
    delete btn.dataset.captured;
    btn.disabled = false;
    btn.textContent = origText;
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
