import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {chromium} from 'playwright';

function createServer() {
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname === '/' ? '/index.html' : url.pathname;
    const filePath = path.join('dist', pathname);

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
      }
      res.writeHead(200, {'Content-Type': contentType});
      res.end(data);
    });
  });
}

async function openTestPage(browser, url) {
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err));
  await page.goto(url, {waitUntil: 'domcontentloaded'});
  await page.waitForSelector('textarea');
  return {page, pageErrors};
}

test('trace.cafe console logging stays bounded under message and log floods', async t => {
  const server = createServer();
  const port = await new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const browser = await chromium.launch();

  after(async () => {
    await browser.close();
    server.close();
  });

  await t.test('unrelated extension postMessages are not logged', async () => {
    const {page, pageErrors} = await openTestPage(browser, `${baseUrl}/`);

    const result = await page.evaluate(async () => {
      const textarea = document.querySelector('textarea');
      const consoleEl = document.querySelector('.console');
      textarea.textContent = '';
      consoleEl.classList.remove('populated');

      for (let i = 0; i < 100; i++) {
        window.postMessage({source: 'test-extension', hello: true}, '*');
      }
      await new Promise(resolve => setTimeout(resolve, 100));

      return {
        text: textarea.textContent,
        populated: consoleEl.classList.contains('populated'),
      };
    });

    assert.equal(result.text, '');
    assert.equal(result.populated, false);
    assert.deepEqual(pageErrors, []);
    await page.close();
  });

  await t.test('handled postMessages are still logged and answered', async () => {
    const {page, pageErrors} = await openTestPage(browser, `${baseUrl}/`);

    const result = await page.evaluate(async () => {
      const pong = new Promise(resolve => {
        window.addEventListener('message', function onMessage(event) {
          if (event.data === 'PONG') {
            window.removeEventListener('message', onMessage);
            resolve(true);
          }
        });
        window.postMessage('PING', '*');
      });
      const gotPong = await Promise.race([
        pong,
        new Promise(resolve => setTimeout(() => resolve(false), 1000)),
      ]);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

      return {
        gotPong,
        text: document.querySelector('textarea').textContent,
        populated: document.querySelector('.console').classList.contains('populated'),
      };
    });

    assert.equal(result.gotPong, true);
    assert.equal(result.populated, true);
    assert.match(result.text, /postMessage received\s+PING/);
    assert.deepEqual(pageErrors, []);
    await page.close();
  });

  await t.test('log history is capped to the most recent 500 entries', async () => {
    const {page, pageErrors} = await openTestPage(browser, `${baseUrl}/`);

    const result = await page.evaluate(async () => {
      document.querySelector('details').open = true;
      for (let i = 0; i < 600; i++) {
        console.log(`line ${i}`);
      }
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

      const lines = document.querySelector('textarea').textContent.split('\n');
      return {
        count: lines.length,
        first: lines[0],
        last: lines.at(-1),
        summary: document.querySelector('details summary span').textContent,
      };
    });

    assert.equal(result.count, 500);
    assert.match(result.first, /line 100$/);
    assert.match(result.last, /line 599$/);
    assert.equal(result.summary, 'line 599');
    assert.deepEqual(pageErrors, []);
    await page.close();
  });

  await t.test('closed console details defer textarea updates until reopened', async () => {
    const {page, pageErrors} = await openTestPage(browser, `${baseUrl}/`);

    const result = await page.evaluate(async () => {
      const details = document.querySelector('details');
      const textarea = document.querySelector('textarea');
      details.open = false;
      await new Promise(resolve => requestAnimationFrame(resolve));

      textarea.textContent = 'sentinel';
      console.log('while closed');
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const closedText = textarea.textContent;
      const closedSummary = document.querySelector('details summary span').textContent;

      details.open = true;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

      return {
        closedText,
        closedSummary,
        openText: textarea.textContent,
      };
    });

    assert.equal(result.closedText, 'sentinel');
    assert.equal(result.closedSummary, 'while closed');
    assert.match(result.openText, /while closed/);
    assert.deepEqual(pageErrors, []);
    await page.close();
  });
});
