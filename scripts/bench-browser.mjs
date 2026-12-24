#!/usr/bin/env node
// Times generation of the full lattice in a real browser, from pressing G to:
//   results  the lattice arriving, ready to export
//   frame    the lattice being drawn
//   verdict  the validation verdict
//
//   npm run build && npm run bench:browser -- [--dist dist] [--filter regex]
//       [--pages 3] [--runs 3] [--gpu] [--stl part.stl]
//
// Serves an existing production build with the production headers. Each page
// load gives one cold run, the first after the live draft, and `--runs` warm
// ones; medians are printed. Run it on an idle machine, and pass --gpu for real
// drawing times: the default software renderer is slow and competes with
// generation for the processor.
/* global document, window, KeyboardEvent, MutationObserver, requestAnimationFrame */
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from '@playwright/test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { values: options } = parseArgs({
  options: {
    dist: { type: 'string', default: path.join(root, 'dist') },
    filter: { type: 'string', default: '.' },
    pages: { type: 'string', default: '3' },
    runs: { type: 'string', default: '3' },
    gpu: { type: 'boolean', default: false },
    stl: { type: 'string' },
  },
});

/** A 20 mm cube as a binary STL. */
function cubeStl(size = 20) {
  const corners = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]];
  const faces = [
    [0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4],
    [3, 7, 6], [3, 6, 2], [0, 4, 7], [0, 7, 3], [1, 2, 6], [1, 6, 5],
  ];
  const stl = Buffer.alloc(84 + faces.length * 50);
  stl.writeUInt32LE(faces.length, 80);
  faces.forEach((face, i) => face.flatMap((corner) => corners[corner])
    .forEach((value, k) => stl.writeFloatLE(value * size, 84 + i * 50 + 12 + k * 4)));
  return stl;
}

const cube = { name: 'cube.stl', mimeType: 'model/stl', buffer: cubeStl() };
const part = options.stl && { name: path.basename(options.stl), mimeType: 'model/stl', buffer: readFileSync(options.stl) };
const lattice = (latticeType, exportResolution, more) => ({ latticeType, exportResolution, ...more });
const cases = [
  ...['gyroid', 'octet', 'voronoi', 'schwarzP'].map((type) => ({ name: `cube ${type} level 1`, stl: cube, params: lattice(type, 1) })),
  ...(part ? [1, 2, 3, 4].map((level) => ({ name: `${part.name} gyroid level ${level}`, stl: part, params: lattice('gyroid', level) })) : []),
  ...['gyroid', 'octet', 'spinodal'].map((type) => ({ name: `sphere ${type} level 4`, params: lattice(type, 4) })),
].filter(({ name }) => new RegExp(options.filter).test(name));

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.svg': 'image/svg+xml' };
const headers = Object.fromEntries(
  readFileSync(path.join(root, 'public/_headers'), 'utf8').split('\n')
    .map((line) => line.match(/^\s+([A-Za-z-]+):\s*(.+)$/)).filter(Boolean)
    .filter(([, name]) => /^(Content-Security-Policy|Cross-Origin-)/.test(name)).map(([, name, value]) => [name, value]),
);
const dist = path.resolve(options.dist);
const server = createServer((request, response) => {
  const { pathname } = new URL(request.url, 'http://localhost');
  const file = path.join(dist, pathname === '/' ? 'index.html' : decodeURIComponent(pathname));
  if (!file.startsWith(dist) || !existsSync(file) || !statSync(file).isFile()) {
    response.writeHead(404).end();
    return;
  }
  const cache = pathname.startsWith('/assets/') ? { 'Cache-Control': 'public, max-age=31536000, immutable' } : {};
  response.writeHead(200, { ...headers, ...cache, 'Content-Type': types[path.extname(file)] ?? 'application/octet-stream' });
  createReadStream(file).pipe(response);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/`;

/** Runs in the page: press G, the shortcut for Generate, and time what follows. */
function measure() {
  return new Promise((resolve, reject) => {
    const footer = document.querySelector('.panel-footer');
    const times = {};
    let running = false;
    const start = performance.now();
    const elapsed = () => performance.now() - start;
    const finish = () => {
      if (!times.frame || !times.verdict) return;
      observer.disconnect();
      resolve(times);
    };
    const observer = new MutationObserver(() => {
      running ||= footer.querySelector('.progress') !== null;
      if (running && !times.results && footer.querySelector('.export-buttons')) {
        times.results = elapsed();
        requestAnimationFrame(() => requestAnimationFrame(() => {
          times.frame = elapsed();
          finish();
        }));
      }
      const verdict = document.querySelector('#validation-panel h2')?.textContent ?? '';
      if (times.results && !times.verdict && /^(All checks passed|Passed with warnings|\d+ of \d+ checks failed)$/.test(verdict)) {
        times.verdict = elapsed();
        finish();
      }
    });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'g' }));
    setTimeout(() => reject(new Error('Timed out')), 120_000);
  });
}

/** Runs in the page: wait until no live draft has been in the making for a second. */
function drafted() {
  return new Promise((resolve) => {
    let quietSince = performance.now();
    const timer = setInterval(() => {
      if (document.querySelector('.stage-drafting')) quietSince = performance.now();
      if (performance.now() - quietSince < 1000) return;
      clearInterval(timer);
      resolve();
    }, 50);
  });
}

const median = (values) => [...values].sort((a, b) => a - b)[values.length >> 1];
const summary = (runs) => ['results', 'frame', 'verdict'].map((key) => Math.round(median(runs.map((run) => run[key])))).join(' / ');
const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  args: options.gpu
    ? ['--enable-features=Vulkan', '--use-angle=vulkan', '--ignore-gpu-blocklist']
    : ['--use-gl=swiftshader', '--enable-unsafe-swiftshader'],
});
console.log(`Chromium ${browser.version()}, ${options.gpu ? 'GPU' : 'software'} rendering; median ms to results / frame / verdict`);
console.log('| Case | Triangles | Cold | Warm |\n| --- | ---: | ---: | ---: |');
try {
  for (const { name, stl, params } of cases) {
    const cold = [];
    const warm = [];
    let triangles = '';
    for (let load = 0; load < Number(options.pages); load++) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      await page.addInitScript((state) => localStorage.setItem('gen-lattice-1-state', JSON.stringify(state)), {
        version: 4, params, viewMode: 'cross_section', ...(stl ? {} : { sampleShape: 'sphere', sphereMode: true, sphereRadius: 25 }),
      });
      await page.goto(url);
      if (stl) {
        await page.locator('input[type="file"][accept*=".stl"]').first().setInputFiles(stl);
        await page.getByRole('heading', { level: 1, name: stl.name }).waitFor();
      }
      for (let run = 0; run <= Number(options.runs); run++) {
        await page.locator('.panel-footer').waitFor();
        await page.evaluate(drafted);
        (run === 0 ? cold : warm).push(await page.evaluate(measure));
      }
      triangles = (await page.textContent('body')).match(/([\d,]+) in the exported file/)?.[1] ?? '';
      await context.close();
    }
    console.log(`| ${name} | ${triangles} | ${summary(cold)} | ${warm.length > 0 ? summary(warm) : ''} |`);
  }
} finally {
  await browser.close();
  server.close();
}
