// Drives the real site in a phone-sized browser whose camera sees the simulated board.
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
import { serve } from './server.js';

const shots = process.env.SHOTS;
if (shots) await mkdir(shots, { recursive: true });
const server = await serve();
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader'] });
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
const problems = [];
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `: ${detail}`}`);
  if (!ok) problems.push(name);
};
const open = async () => {
  const page = await context.newPage();
  page.on('pageerror', (e) => check('no page errors', false, e.message));
  await page.route('**/index.html', async (route) => {
    const res = await route.fetch();
    const map = '<script type="importmap">{"imports":{"three":"/node_modules/three/build/three.module.js"}}</script>';
    await route.fulfill({ response: res, body: (await res.text()).replace('<head>', `<head>${map}`) });
  });
  await page.goto(`${base}/index.html`);
  return page;
};
const shot = async (page, name) => shots && page.screenshot({ path: `${shots}/${name}.png` });
const text = (page, id) => page.locator(`#${id}`).innerText();

async function withCamera() {
  const page = await open();
  await shot(page, '1-setup');
  await page.evaluate(async () => {
    const { Sim } = await import('/tests/sim.js');
    const { Chess } = await import('/vendor/chess.js');
    const sim = new Sim({ width: 960, height: 540, azimuth: 90, elevation: 50, noise: 3, shake: 4 });
    const chess = new Chess();
    sim.set(chess.fen());
    sim.render();
    const stream = sim.canvas.captureStream(10);
    navigator.mediaDevices.getUserMedia = async () => stream;
    let still = false;
    setInterval(() => { if (!sim.busy) { sim.render(still); still = true; } }, 100);
    window.sim = sim;
    window.friendPlays = async (san) => {
      sim.busy = true;
      const side = chess.turn(), move = chess.move(san);
      for (const _ of sim.play(move.to, chess.fen(), side)) await new Promise((r) => setTimeout(r, 160));
      still = false;
      sim.busy = false;
    };
  });
  await page.click('text=Start with camera');
  await page.waitForSelector('.handle');
  // Drag each dot to a true corner, starting from the "wrong" end on purpose.
  const target = await page.evaluate(() => {
    const m = document.getElementById('corners').getScreenCTM();
    const pts = sim.corners().map(([x, y]) => { const p = new DOMPoint(x, y).matrixTransform(m); return [p.x, p.y]; });
    const centre = pts.reduce((a, p) => [a[0] + p[0] / 4, a[1] + p[1] / 4], [0, 0]);
    // bottom-left, bottom-right, top-right, top-left as seen on screen
    const at = (sx, sy) => pts.reduce((b, p) => (sx * (p[0] - centre[0]) + sy * (p[1] - centre[1]) > sx * (b[0] - centre[0]) + sy * (b[1] - centre[1]) ? p : b));
    return [at(-1, 1), at(1, 1), at(1, -1), at(-1, -1)];
  });
  for (let i = 0; i < 4; i++) {
    const dots = await page.locator('.handle').evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; }));
    const [tx, ty] = target[i];
    const free = dots.map((d) => (target.slice(0, i).some((t) => Math.hypot(t[0] - d[0], t[1] - d[1]) < 3) ? Infinity : Math.hypot(d[0] - tx, d[1] - ty)));
    const [x, y] = dots[free.indexOf(Math.min(...free))];
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(tx, ty, { steps: 4 });
    if (i === 2) await shot(page, '2-dragging');
    await page.mouse.up();
  }
  await shot(page, '3-aligned');
  await page.click('#watch');
  await page.waitForFunction(() => document.getElementById('status').textContent.startsWith('Watching'), null, { timeout: 8000 });
  await page.waitForFunction(() => document.getElementById('line').textContent, null, { timeout: 15000 });
  check('suggests a first move', /^[a-hNBRQKO]/.test(await text(page, 'best')), await text(page, 'best'));
  const played = [];
  for (const san of ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Nd4', 'Nxe5']) {
    played.push(san);
    if (san === 'Nxe5') await page.waitForFunction(() => document.getElementById('line').textContent);
    if (san === 'Nc6') await page.waitForTimeout(12000); // the friend thinks for a while
    await page.evaluate((s) => friendPlays(s), san);
    const ok = await page.waitForFunction((want) => [...document.querySelectorAll('#moves li')].map((l) => l.textContent.replace(/^\d+\. /, '')).join(' ') === want, played.join(' '), { timeout: 6000 }).then(() => true, () => false);
    check(`sees ${san}`, ok, `${await text(page, 'moves')} / ${await text(page, 'status')}`);
    if (san === 'Nc6') { await page.waitForFunction(() => document.getElementById('line').textContent); await shot(page, '4-game'); }
  }
  await page.waitForFunction(() => document.getElementById('feedback').textContent, null, { timeout: 8000 }).catch(() => {});
  check('comments on a bad move', /Nxe5 was/.test(await text(page, 'feedback')), await text(page, 'feedback'));
  await page.setViewportSize({ width: 844, height: 390 });
  await shot(page, '5-landscape');
  await page.close();
}

async function byHand() {
  const page = await open();
  await page.click('text=When I tap');
  await page.click('text=Enter moves by hand');
  const tap = async (...squares) => { for (const s of squares) await page.click(`[aria-label^="${s},"]`); };
  await page.waitForSelector('#reveal:not([hidden])', { timeout: 15000 });
  check('best move stays hidden until asked', !(await text(page, 'best-words').catch(() => '')));
  await page.click('#reveal');
  check('reveals on tap', /to/.test(await text(page, 'best-words')));
  // March a pawn to promotion.
  for (const [a, b] of ['a2 a4', 'b7 b5', 'a4 b5', 'a7 a6', 'b5 a6', 'c8 b7', 'a6 b7', 'b8 c6', 'b7 a8'].map((m) => m.split(' '))) await tap(a, b);
  await shot(page, '6-promotion');
  await page.click('dialog [value=n]');
  await page.waitForFunction(() => document.getElementById('moves').textContent.includes('=')).catch(() => {});
  check('promotes to the chosen piece', (await text(page, 'moves')).includes('bxa8=N'), await text(page, 'moves'));
  await page.click('#undo');
  check('undo', !(await text(page, 'moves')).includes('=N'));
  await page.reload();
  await page.click('#resume');
  check('continues the last game', (await text(page, 'moves')).includes('axb7'), await text(page, 'moves'));
  await page.click('#new');
  await page.click('#new');
  await page.click('text=Enter moves by hand');
  for (const [a, b] of ['f2 f3', 'e7 e5', 'g2 g4', 'd8 h4'].map((m) => m.split(' '))) await tap(a, b);
  check('announces checkmate', (await text(page, 'best')) === 'You lost', await text(page, 'best'));
  await page.close();
}

async function noCamera() {
  const page = await open();
  await page.evaluate(() => { navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('no', 'NotAllowedError'); }; });
  await page.click('text=Start with camera');
  await page.waitForSelector('#alert:not([hidden])');
  check('explains a blocked camera', (await text(page, 'alert-text')).includes('blocked'));
  await page.close();
}

const results = await Promise.allSettled([withCamera(), byHand(), noCamera()]);
for (const r of results) if (r.status === 'rejected') check('test run', false, r.reason.message);
await browser.close();
server.close();
process.exit(problems.length ? 1 : 0);
