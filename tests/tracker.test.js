// Plays whole games on a simulated board from several camera positions and checks that
// the tracker reports exactly the moves that were played.
import { chromium } from 'playwright';
import { availableParallelism } from 'node:os';
import { serve } from './server.js';

const server = await serve();
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader'] });

const GAMES = {
  opera: 'e4 e5 Nf3 d6 d4 Bg4 dxe5 Bxf3 Qxf3 dxe5 Bc4 Nf6 Qb3 Qe7 Nc3 c6 Bg5 b5 Nxb5 cxb5 Bxb5+ Nbd7 O-O-O Rd8 Rxd7 Rxd7 Rd1 Qe6 Bxd7+ Nxd7 Qb8+ Nxb8 Rd8#',
  mixed: 'd4 Nf6 c4 e6 Nf3 d5 Bg5 Be7 e3 O-O Nc3 h6 Bh4 b6 cxd5 Nxd5 Bxe7 Qxe7 Nxd5 exd5 Rc1 Be6 Qa4 c5 Qa3 Rc8 Bb5 a6 dxc5 bxc5 O-O Ra7 Be2 Nd7 Nd4 Qf8 Nxe6 fxe6 e4 d4 f4 Qe7 e5 Rb8 Bc4 Kh8',
  passant: 'e4 a6 e5 d5 exd6 Qxd6 d4 Nc6 d5 Bg4 dxc6 O-O-O cxb7+ Kb8 Be2 Bxe2 Qxe2 Qe6 Be3 Nf6 Nf3 Nd5 O-O Nxe3 fxe3 g6 Ng5 Bh6 Kh1',
};
const VIEWS = [
  { name: 'behind White', azimuth: 0, elevation: 45 },
  { name: 'behind Black', azimuth: 180, elevation: 45 },
  { name: 'from the side', azimuth: 90, elevation: 50 },
  { name: 'corner, dim', azimuth: 35, elevation: 40, noise: 9 },
  { name: 'high up', azimuth: 0, elevation: 75 },
  { name: 'hand-held', azimuth: 0, elevation: 50, shake: 3, only: 'opera' },
  { name: 'hand-held side', azimuth: 90, elevation: 50, shake: 5, only: 'passant' },
  { name: 'exposure wanders', azimuth: 0, elevation: 50, exposure: 0.12, only: 'opera' },
  { name: 'held upright', azimuth: 0, elevation: 50, distance: 21, shake: 2, only: 'mixed' },
  // Lower than the app recommends (it warns): pieces hide each other, so allow a few misses.
  { name: 'low', azimuth: 90, elevation: 38, misses: 2 },
  { name: 'green vinyl, side', azimuth: 270, elevation: 55, light: '#eceadb', dark: '#3e6b4c', white: '#efe6cc', black: '#1b1b1b' },
];

// Every job gets its own tab; a few run side by side.
const [, , only, onlyGame] = process.argv;
let failed = 0;
const jobs = VIEWS.filter((v) => !only || v.name.includes(only))
  .flatMap((view) => Object.entries(GAMES)
      .filter(([name]) => (!view.only || view.only === name) && (!onlyGame || name === onlyGame)).map(([name, sans]) => async (page) => {
    const result = await page.evaluate(run, { view, sans: sans.split(' ') });
    const ok = result.errors.length <= (view.misses ?? 0);
    if (!ok) failed++;
    console.log([`${ok ? 'ok  ' : 'FAIL'} ${view.name} / ${name}: ${result.right}/${result.total} moves, ${result.ms} ms per look`,
      ...result.errors.map((e) => `       ${e}`)].join('\n'));
  }));
if (!only || only === 'situations') {
  for (const part of [0, 1, 2]) jobs.unshift(async (page) => {
    for (const [name, ok] of Object.entries(await page.evaluate(situations, part))) {
      if (!ok) failed++;
      console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
    }
  });
}
await Promise.all(Array.from({ length: Math.max(1, Math.min(4, availableParallelism())) }, async () => {
  const page = await browser.newPage();
  page.on('console', (m) => console.log(m.text()));
  page.on('pageerror', (e) => console.error(e));
  await page.goto(`${base}/tests/page.html`);
  while (jobs.length) await jobs.shift()(page);
}));
await browser.close();
server.close();
process.exit(failed ? 1 : 0);

async function run({ view, sans }) {
  const [{ Sim }, { Tracker, orientFromStart }, { Chess }] =
    await Promise.all([import('/tests/sim.js'), import('/js/tracker.js'), import('/vendor/chess.js')]);
  const sim = new Sim(view);
  const chess = new Chess();
  sim.set(chess.fen());
  const errors = [];
  // Corners as a person would drag them: a pixel or so off, starting from any corner.
  const true_ = sim.corners();
  const tapped = true_.map(([x, y]) => [x + (sim.random() - 0.5) * 3, y + (sim.random() - 0.5) * 3]);
  const oriented = orientFromStart(sim.render(), 400, 225, tapped.map((_, i) => tapped[(i + 2) % 4]));
  if (oriented[0] !== tapped[0]) errors.push('board orientation guessed wrong');
  const tracker = new Tracker(400, 225, tapped);
  tracker.setPosition(chess.fen());
  for (let i = 0; i < 6; i++) tracker.push(sim.render(i > 0));
  let right = 0, ms = 0, looks = 0;
  for (const san of sans) {
    const side = chess.turn();
    const move = chess.move(san);
    const heard = [];
    const feed = (frame) => {
      const t = performance.now();
      const e = tracker.push(frame);
      ms += performance.now() - t;
      looks++;
      if (!['moving', 'watching', 'waiting', 'expecting'].includes(e.type)) heard.push([e.type, ...(e.moves ?? [e.move]).map((m) => m?.san)].join(' '));
    };
    for (const frame of sim.play(move.to, chess.fen(), side)) feed(frame);
    for (let i = 0; i < 12; i++) feed(sim.render(i > 0));
    if (heard.join() === `moves ${move.san}`) right++;
    else {
      errors.push(`${move.san}: ${heard.join(', ') || 'nothing seen'}`);
      tracker.setPosition(chess.fen());
      for (let i = 0; i < 6; i++) tracker.push(sim.render(i > 0));
    }
  }
  sim.renderer.dispose();
  sim.renderer.forceContextLoss();
  return { right, total: sans.length, errors, ms: (ms / looks).toFixed(1) };
}

async function situations(part) {
  const [{ Sim }, { Tracker }, { Chess }] =
    await Promise.all([import('/tests/sim.js'), import('/js/tracker.js'), import('/vendor/chess.js')]);
  const out = {};
  const after = (...sans) => { const c = new Chess(); sans.forEach((s) => c.move(s)); return c.fen(); };
  const start = new Chess().fen();
  let count = 0;
  const scenario = (name, steps, expected, view) => {
    if (count++ % 3 !== part) return;
    const sim = new Sim({ azimuth: 90, elevation: 48, ...view });
    sim.set(start);
    const tracker = new Tracker(400, 225, sim.corners());
    tracker.setPosition(start);
    for (let i = 0; i < 6; i++) tracker.push(sim.render(i > 0));
    const heard = [];
    let last;
    for (const step of steps) {
      step(sim, tracker);
      for (let i = 0; i < (step.ticks ?? 40); i++) {
        step.during?.(sim, i / step.ticks);
        const e = tracker.push(sim.render(i > 0 && !step.redraw));
        last = e.type;
        if (!['moving', 'watching', 'waiting', 'expecting'].includes(e.type)) heard.push([e.type, ...(e.moves ?? [e.move]).filter(Boolean).map((m) => m.san)].join(' '));
      }
    }
    out[`${name}: ${heard.join(', ') || 'nothing'} (${last})`] =
      // It may say it is puzzled while something is in the way, as long as it then carries on.
      heard.filter((h) => h !== 'lost' || !name.startsWith('long wait')).join() === expected.join();
    sim.renderer.forceContextLoss();
  };
  const to = (fen) => (sim) => sim.update(fen);
  scenario('taking a move back', [to(after('e4')), to(start)], ['moves e4', 'undo']);
  scenario('piece rests on e3, then goes to e4', [to(after('e3')), to(after('e4'))], ['moves e3', 'replace e4']);
  scenario('two quick moves', [to(after('d4', 'd5'))], ['moves d4 d5']);
  scenario('resting a hand over the board', [
    (sim) => { sim.hand.visible = true; sim.hand.position.set(5.5, 1.2, 0); sim.hand.rotation.set(0, 0, Math.PI / 2); },
    (sim) => { sim.hand.visible = false; },
    to(after('Nf3')),
  ], ['lost', 'moves Nf3']);
  scenario('straightening a piece', [(sim) => { sim.pieces.get(1).position.x += 0.12; }, to(after('e4'))], ['moves e4']);
  scenario('lights dimmed', [(sim) => { sim.lamp.intensity *= 0.75; sim.ambient.intensity *= 0.8; }, to(after('e4'))], ['moves e4']);
  const tap = (from, square, fen) => (sim, tracker) => tracker.enter(from, square, fen);
  scenario('move tapped on the screen first', [tap('e2', 'e4', after('e4')), to(after('e4')), to(after('e4', 'e5'))], ['moves e5']);
  scenario('tapped first, then both moves made', [tap('e2', 'e4', after('e4')), to(after('e4', 'e5'))], ['moves e5']);
  scenario('phone nudged between moves', [
    to(after('e4')),
    (sim) => { sim.camera.position.x += 0.35; sim.camera.position.z += 0.2; sim.camera.updateMatrixWorld(); },
    to(after('e4', 'c5')),
  ], ['moves e4', 'moves c5']);

  // The opponent thinks for a while (150 ms per tick), and the world does not stand still.
  const wait = (ticks, during, redraw = true) => Object.assign(() => {}, { ticks, during, redraw });
  const long = (name, during, view, redraw) => scenario(`long wait, ${name}`,
    [to(after('e4')), wait(200, during, redraw), to(after('e4', 'e5')), wait(100, null, false), to(after('e4', 'e5', 'Nf3'))],
    ['moves e4', 'moves e5', 'moves Nf3'], view);
  long('nothing changes', null, {}, false);
  long('hand-held', null, { shake: 3 });
  long('a shadow creeps in', (sim, t) => { sim.shadow = t; }, {}, false);
  long('the lamp moves', (sim, t) => { sim.lamp.position.set(5 - 8 * t, 11, -4 + 6 * t); });
  long('the phone slowly slips', (sim, t) => { sim.camera.setViewOffset(400, 225, 35 * t, -20 * t, 400, 225); });
  long('the phone is picked up and put back', (sim, t) => {
    const away = t > 0.3 && t < 0.6;
    sim.camera.setViewOffset(400, 225, away ? 260 : t >= 0.6 ? 14 : 0, away ? 120 : t >= 0.6 ? 9 : 0, 400, 225);
  });
  long('an arm rests on the edge', (sim, t) => {
    sim.hand.visible = t > 0.2 && t < 0.9;
    sim.hand.position.set(3.9, 0.7, 5.5);
    sim.hand.rotation.set(Math.PI / 2, 0, 0.3);
  });
  return out;
}
