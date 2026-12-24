import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {chromium} from 'playwright';

// Minimal mock trace content
const sampleTrace = JSON.stringify({
  traceEvents: [
    {
      cat: 'disabled-by-default-devtools.timeline',
      name: 'TracingStartedInBrowser',
      ph: 'I',
      pid: 1,
      tid: 1,
      ts: 100,
      args: {data: {frames: []}},
    },
  ],
});

const sampleTraceGz = zlib.gzipSync(Buffer.from(sampleTrace));

// firebase.json carries line comments, which JSON.parse rejects
const {redirects = [], rewrites = []} = JSON.parse(
  fs.readFileSync('firebase.json', 'utf-8').replace(/^\s*\/\/.*$/gm, ''),
).hosting;

function createServer() {
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;

    // Fast-path stub for devtools frontend iframe to avoid fetching 130+ bundled files during test
    if (pathname.includes('trace_app.html')) {
      res.writeHead(200, {'Content-Type': 'text/html'});
      // Keeps the trace it receives so tests can check what DevTools would load
      res.end(`<!doctype html><title>DevTools Stub</title><script>
        addEventListener('message', e => {
          if (e.data?.type === 'REHYDRATING_TRACE_FILE') window.receivedTrace = JSON.parse(e.data.traceJson);
        });
        parent.postMessage({type:"REHYDRATING_IFRAME_READY"},"*");
      </script>`);
      return;
    }

    // Resolve paths like Firebase Hosting: static files first, then redirects, then rewrites
    let filePath = path.join('dist', pathname);
    if (!fs.statSync(filePath, {throwIfNoEntry: false})?.isFile()) {
      const redirect = redirects.find(r => path.posix.matchesGlob(pathname, r.source));
      if (redirect) {
        res.writeHead(redirect.type ?? 301, {Location: redirect.destination});
        res.end();
        return;
      }

      const rewrite = rewrites.find(r => path.posix.matchesGlob(pathname, r.source));
      if (rewrite) filePath = path.join('dist', rewrite.destination);
    }

    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404, {'Content-Type': 'text/plain'});
        res.end('Not Found');
        return;
      }
      let contentType = 'text/html';
      if (filePath.endsWith('.js')) {
        contentType = 'application/javascript';
      } else if (filePath.endsWith('.css')) {
        contentType = 'text/css';
      } else if (filePath.endsWith('.json') || filePath.endsWith('.map')) {
        contentType = 'application/json';
      } else if (filePath.endsWith('.png')) {
        contentType = 'image/png';
      } else if (filePath.endsWith('.svg')) {
        contentType = 'image/svg+xml';
      }
      res.writeHead(200, {'Content-Type': contentType});
      res.end(data);
    });
  });
}

/**
 * Creates a page with pageerror collection and Firebase Storage mock.
 * @param {import('playwright').Browser} browser
 * @param {string} url
 */
async function openTestPage(browser, url) {
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err));

  /** @type {Array<{method: string, url: string, postData: string | null}>} */
  const uploadedFiles = [];

  // Mock Firebase Storage upload and download APIs
  await page.route('**/*firebasestorage.googleapis.com/**', async route => {
    const req = route.request();
    const reqUrl = new URL(req.url());

    if (req.method() === 'POST') {
      const traceName = reqUrl.searchParams.get('name') ?? 'traces/mocktrace1';
      uploadedFiles.push({
        method: req.method(),
        url: req.url(),
        postData: req.postData(),
      });

      await route.fulfill({
        status: 200,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Expose-Headers': 'X-Goog-Upload-URL, X-Goog-Upload-Status, X-Goog-Upload-Chunk-Granularity',
          'X-Goog-Upload-Status': 'final',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: traceName,
          bucket: 'trace-uploading-maybe.appspot.com',
          generation: '1',
          timeCreated: new Date().toISOString(),
          downloadTokens: 'mock-token',
        }),
      });
      return;
    }

    if (req.method() === 'GET') {
      await route.fulfill({
        status: 200,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: 'traces/mocktrace1',
          bucket: 'trace-uploading-maybe.appspot.com',
          generation: '1',
          timeCreated: new Date().toISOString(),
          downloadTokens: 'mock-token',
          metadata: {oName: 'mock-trace'},
        }),
      });
      return;
    }

    await route.continue();
  });

  await page.goto(url, {waitUntil: 'domcontentloaded'});
  return {page, pageErrors, uploadedFiles};
}

test('trace.cafe ingestion & viewer test suite', async t => {
  const server = createServer();
  const port = await new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const browser = await chromium.launch(
    process.env.CHROME_PATH ? {executablePath: process.env.CHROME_PATH} : undefined,
  );

  after(async () => {
    await browser.close();
    server.close();
  });

  // --- /no-upload/ & /view/ tests ---

  await t.test('no-upload: postMessage VIEW', async () => {
    const {page, pageErrors} = await openTestPage(browser, `${baseUrl}/no-upload/`);

    const postMessagePromise = page.evaluate(() => {
      return new Promise(resolve => {
        window.addEventListener('message', e => {
          if (e.data?.msg === 'UPLOADCOMPLETE') resolve(true);
        });
      });
    });

    await page.evaluate(trace => {
      window.postMessage({msg: 'VIEW', data: trace}, '*');
    }, sampleTrace);

    const msgReceived = await postMessagePromise;
    assert.equal(msgReceived, true);

    const isViewing = await page.evaluate(() => document.documentElement.classList.contains('state--viewing'));
    assert.equal(isViewing, true);

    const iframeSrc = await page.locator('iframe#ifr-dt').getAttribute('src');
    assert.ok(iframeSrc?.includes('trace_app.html'));
    assert.deepEqual(pageErrors, []);
    await page.close();
  });

  await t.test('no-upload: postMessage TRACE with raw object on /view/', async () => {
    const {page, pageErrors} = await openTestPage(browser, `${baseUrl}/view/`);

    const postMessagePromise = page.evaluate(() => {
      return new Promise(resolve => {
        window.addEventListener('message', e => {
          if (e.data?.msg === 'UPLOADCOMPLETE') resolve(true);
        });
      });
    });

    await page.evaluate(traceObj => {
      window.postMessage({msg: 'TRACE', data: traceObj}, '*');
    }, JSON.parse(sampleTrace));

    const msgReceived = await postMessagePromise;
    assert.equal(msgReceived, true);

    const isViewing = await page.evaluate(() => document.documentElement.classList.contains('state--viewing'));
    assert.equal(isViewing, true);
    assert.deepEqual(pageErrors, []);
    await page.close();
  });

  await t.test('no-upload: iframe embed receives CAFEOPEN and loads trace via postMessage', async () => {
    const page = await browser.newPage();
    const pageErrors = [];
    page.on('pageerror', err => pageErrors.push(err));

    await page.goto(`${baseUrl}/`, {waitUntil: 'domcontentloaded'});
    const result = await page.evaluate(
      ({embedUrl, trace}) => {
        return new Promise(resolve => {
          const iframe = document.createElement('iframe');
          let gotCafeOpen = false;
          window.addEventListener('message', e => {
            if (e.source !== iframe.contentWindow) return;
            if (e.data === 'CAFEOPEN') {
              gotCafeOpen = true;
              iframe.contentWindow.postMessage({msg: 'VIEW', data: trace}, '*');
            } else if (e.data?.msg === 'UPLOADCOMPLETE') {
              resolve({gotCafeOpen, uploadComplete: true});
            }
          });
          iframe.src = embedUrl;
          document.body.appendChild(iframe);
        });
      },
      {embedUrl: `${baseUrl}/no-upload/`, trace: sampleTrace},
    );

    assert.deepEqual(result, {gotCafeOpen: true, uploadComplete: true});
    assert.deepEqual(pageErrors, []);
    await page.close();
  });

  await t.test('no-upload: clipboard paste', async () => {
    const {page, pageErrors} = await openTestPage(browser, `${baseUrl}/no-upload/`);

    await page.evaluate(trace => {
      const dataTransfer = new DataTransfer();
      dataTransfer.setData('text/plain', trace);
      document.body.dispatchEvent(new ClipboardEvent('paste', {
        clipboardData: dataTransfer,
        bubbles: true,
        cancelable: true,
      }));
    }, sampleTrace);

    await page.waitForFunction(() => document.documentElement.classList.contains('state--viewing'));
    const iframeSrc = await page.locator('iframe#ifr-dt').getAttribute('src');
    assert.ok(iframeSrc?.includes('trace_app.html'));
    assert.deepEqual(pageErrors, []);
    await page.close();
  });

  await t.test('no-upload: file input (.json.gz)', async () => {
    const {page, pageErrors} = await openTestPage(browser, `${baseUrl}/no-upload/`);

    await page.setInputFiles('input#fileinput', {
      name: 'trace.json.gz',
      mimeType: 'application/x-gzip',
      buffer: sampleTraceGz,
    });

    await page.waitForFunction(() => document.documentElement.classList.contains('state--viewing'));
    const iframeSrc = await page.locator('iframe#ifr-dt').getAttribute('src');
    assert.ok(iframeSrc?.includes('trace_app.html'));
    assert.deepEqual(pageErrors, []);
    await page.close();
  });

  await t.test('no-upload: overlapping loads keep a single progress dialog and deliver the latest trace', async () => {
    const {page, pageErrors} = await openTestPage(browser, `${baseUrl}/no-upload/`);
    const secondTrace = JSON.stringify({
      traceEvents: [{cat: 'test', name: 'SecondTraceEvent', ph: 'I', pid: 1, tid: 1, ts: 200}],
    });

    await page.evaluate(({first, second}) => {
      window.postMessage({msg: 'VIEW', data: first}, '*');
      window.postMessage({msg: 'VIEW', data: second}, '*');
    }, {first: sampleTrace, second: secondTrace});

    const maxDialogs = await page.evaluate(() => document.querySelectorAll('dialog#progress-dialog').length);
    assert.ok(maxDialogs <= 1, `expected at most 1 progress dialog, got ${maxDialogs}`);

    const received = await page
      .waitForFunction(() => document.querySelector('iframe#ifr-dt')?.contentWindow?.receivedTrace)
      .then(h => h.jsonValue());
    assert.equal(received.traceEvents[0].name, 'SecondTraceEvent');
    assert.equal(await page.locator('dialog#progress-dialog').count(), 0);
    assert.deepEqual(pageErrors, []);
    await page.close();
  });

  await t.test('no-upload: malformed paste and postMessage recover to landing state without errors', async () => {
    const {page, pageErrors} = await openTestPage(browser, `${baseUrl}/no-upload/`);

    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.setData('text/plain', '{not valid json');
      document.body.dispatchEvent(new ClipboardEvent('paste', {clipboardData: dt, bubbles: true, cancelable: true}));
      window.postMessage({msg: 'VIEW', data: '{also broken'}, '*');
      window.postMessage({msg: 'VIEW'}, '*');
    });

    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => document.documentElement.classList.contains('state--landing')), true);
    assert.equal(await page.locator('dialog#progress-dialog').count(), 0);
    assert.deepEqual(pageErrors, []);
    await page.close();
  });

  await t.test('no-upload: null postMessage and multi-file drop do not throw', async () => {
    const {page, pageErrors} = await openTestPage(browser, `${baseUrl}/no-upload/`);

    await page.evaluate(trace => {
      window.postMessage(null, '*');
      window.postMessage(undefined, '*');
      const dt = new DataTransfer();
      dt.items.add(new File([trace], 'a.json', {type: 'application/json'}));
      dt.items.add(new File([trace], 'b.json', {type: 'application/json'}));
      document.body.dispatchEvent(new DragEvent('drop', {dataTransfer: dt, bubbles: true, cancelable: true}));
    }, sampleTrace);

    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => document.documentElement.classList.contains('state--landing')), true);
    assert.deepEqual(pageErrors, []);
    await page.close();
  });

  for (const viewerPath of ['/no-upload', '/no-upload/', '/view', '/view/', '/fieldtrace', '/fieldtrace/']) {
    await t.test(`route: served at ${viewerPath}`, async () => {
      const {page, pageErrors} = await openTestPage(browser, `${baseUrl}${viewerPath}`);

      await page.setInputFiles('input#fileinput', {
        name: 'trace.json.gz',
        mimeType: 'application/x-gzip',
        buffer: sampleTraceGz,
      });

      await page.waitForFunction(() => document.documentElement.classList.contains('state--viewing'));
      assert.deepEqual(pageErrors, []);
      await page.close();
    });
  }

  await t.test('redirect: /viewonly.html redirects to /view/', async () => {
    const res = await fetch(`${baseUrl}/viewonly.html`, {redirect: 'manual'});
    assert.equal(res.status, 301);
    assert.equal(res.headers.get('location'), '/view/');
  });

  // --- /fieldtrace/ tests ---

  await t.test('fieldtrace: demo button captures multiple clicks and opens a live fieldtrace', async () => {
    const {page, pageErrors} = await openTestPage(browser, `${baseUrl}/fieldtrace/`);

    await page.click('#run-demo');
    await page.click('#run-demo');
    await page.click('#finish-demo');
    await page.waitForFunction(() =>
      document.documentElement.classList.contains('state--viewing') &&
      Boolean(document.querySelector('iframe#ifr-dt')?.getAttribute('src')?.includes('trace_app.html')),
    );

    const iframeSrc = await page.locator('iframe#ifr-dt').getAttribute('src');
    assert.ok(iframeSrc?.includes('trace_app.html'));
    assert.deepEqual(pageErrors, []);
    await page.close();
  });

  await t.test('fieldtrace: demo trace reaches DevTools zoomed onto the clicks', async () => {
    const {page, pageErrors} = await openTestPage(browser, `${baseUrl}/fieldtrace/`);

    // Read the page before clicking, as a visitor would. Clicking right after load can land
    // inside the breadcrumb's padding, which is clamped at 0, so there'd be nothing to leave out.
    await page.waitForFunction(() => performance.now() > 1000);
    await page.click('#run-demo');
    await page.click('#finish-demo');

    const trace = await page
      .waitForFunction(() => document.querySelector('iframe#ifr-dt')?.contentWindow?.receivedTrace)
      .then(handle => handle.jsonValue());

    const click = trace.traceEvents.find(e => e.ph === 'b' && e.name.startsWith('Click #1 at '));
    assert.ok(click, 'the converted trace keeps the click measure');

    const zoom = trace.metadata?.modifications?.initialBreadcrumb?.child?.window;
    assert.ok(zoom, 'the trace opens with a breadcrumb');
    assert.ok(zoom.min <= click.ts && click.ts <= zoom.max, 'the breadcrumb covers the click');
    assert.ok(zoom.min > 0, 'the breadcrumb leaves out the time before the first click');
    assert.deepEqual(pageErrors, []);
    await page.close();
  });

  await t.test('fieldtrace: copy button puts the collector snippet on the clipboard', async () => {
    const {page, pageErrors} = await openTestPage(browser, `${baseUrl}/fieldtrace/`);
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], {origin: baseUrl});

    await page.click('#copy-collector');
    await page.locator('#copy-collector', {hasText: 'Copied'}).waitFor();

    const copied = await page.evaluate(() => navigator.clipboard.readText());
    assert.equal(copied, fs.readFileSync('dist/fieldtrace-debug.js', 'utf-8'));
    assert.deepEqual(pageErrors, []);
    await page.close();
  });

  await t.test('fieldtrace: hovering the demo button while the capture finishes starts no new recorder', async () => {
    const {page, pageErrors} = await openTestPage(browser, `${baseUrl}/fieldtrace/`);
    // Count PerformanceObservers that are observing and not yet disconnected
    await page.evaluate(() => {
      window.liveObservers = 0;
      const Base = window.PerformanceObserver;
      window.PerformanceObserver = class extends Base {
        observe(options) {
          if (!this.live) window.liveObservers++;
          this.live = true;
          super.observe(options);
        }
        disconnect() {
          if (this.live) window.liveObservers--;
          this.live = false;
          super.disconnect();
        }
      };
    });

    await page.click('#run-demo');
    await page.click('#finish-demo');
    assert.equal(await page.locator('#run-demo').isDisabled(), true);
    await page.hover('#run-demo', {force: true});
    await page.mouse.move(0, 0);
    await page.waitForFunction(() => document.querySelector('iframe#ifr-dt')?.getAttribute('src')?.includes('trace_app.html'));

    assert.equal(await page.evaluate(() => window.liveObservers), 0);
    assert.deepEqual(pageErrors, []);
    await page.close();
  });

  await t.test('fieldtrace: home button returns to /fieldtrace/ landing state', async () => {
    const {page, pageErrors} = await openTestPage(browser, `${baseUrl}/fieldtrace/`);

    await page.setInputFiles('input#fileinput', {
      name: 'trace.json.gz',
      mimeType: 'application/x-gzip',
      buffer: sampleTraceGz,
    });
    await page.waitForFunction(() => document.documentElement.classList.contains('state--viewing'));

    const [response] = await Promise.all([
      page.waitForNavigation(),
      page.click('.toolbar-button--home'),
    ]);

    assert.equal(response?.status(), 200);
    assert.ok(page.url().endsWith('/fieldtrace/'));
    assert.equal(await page.locator('input#fileinput').count(), 1);
    assert.deepEqual(pageErrors, []);
    await page.close();
  });

  // --- index.html (app.js) tests ---

  await t.test('app: file input (.json.gz)', async () => {
    const {page, pageErrors, uploadedFiles} = await openTestPage(browser, baseUrl);

    await page.setInputFiles('input#fileinput', {
      name: 'paulet.json.gz',
      mimeType: 'application/x-gzip',
      buffer: sampleTraceGz,
    });

    // Wait for upload to initiate and navigate to /t/<traceId>
    await page.waitForURL(url => url.pathname.startsWith('/t/'), {timeout: 5000});
    await page.waitForFunction(() => document.documentElement.classList.contains('state--viewing'));

    assert.equal(uploadedFiles.length, 1);
    assert.ok(uploadedFiles[0].postData?.includes('"contentEncoding":"gzip"'));
    assert.ok(uploadedFiles[0].postData?.includes('"oName":"paulet.json.gz"'));

    const iframeSrc = await page.locator('iframe#ifr-dt').getAttribute('src');
    assert.ok(iframeSrc?.includes('trace_app.html?traceURL='));
    assert.deepEqual(pageErrors, []);
    await page.close();
  });

  await t.test('app: drag-and-drop (.json)', async () => {
    const {page, pageErrors, uploadedFiles} = await openTestPage(browser, baseUrl);

    await page.evaluate(trace => {
      const dt = new DataTransfer();
      const file = new File([trace], 'trace.json', {type: 'application/json'});
      dt.items.add(file);
      document.body.dispatchEvent(new DragEvent('drop', {
        dataTransfer: dt,
        bubbles: true,
        cancelable: true,
      }));
    }, sampleTrace);

    await page.waitForURL(url => url.pathname.startsWith('/t/'), {timeout: 5000});
    await page.waitForFunction(() => document.documentElement.classList.contains('state--viewing'));

    assert.equal(uploadedFiles.length, 1);
    assert.ok(uploadedFiles[0].postData?.includes('"oName":"trace.json"'));

    const iframeSrc = await page.locator('iframe#ifr-dt').getAttribute('src');
    assert.ok(iframeSrc?.includes('trace_app.html?traceURL='));
    assert.deepEqual(pageErrors, []);
    await page.close();
  });

  await t.test('app: clipboard paste', async () => {
    const {page, pageErrors, uploadedFiles} = await openTestPage(browser, baseUrl);

    await page.evaluate(trace => {
      const dt = new DataTransfer();
      dt.setData('text/plain', trace);
      document.body.dispatchEvent(new ClipboardEvent('paste', {
        clipboardData: dt,
        bubbles: true,
        cancelable: true,
      }));
    }, sampleTrace);

    await page.waitForURL(url => url.pathname.startsWith('/t/'), {timeout: 5000});
    await page.waitForFunction(() => document.documentElement.classList.contains('state--viewing'));

    assert.equal(uploadedFiles.length, 1);
    const iframeSrc = await page.locator('iframe#ifr-dt').getAttribute('src');
    assert.ok(iframeSrc?.includes('trace_app.html?traceURL='));
    assert.deepEqual(pageErrors, []);
    await page.close();
  });
});
