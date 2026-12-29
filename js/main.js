import { Chess } from '../vendor/chess.js';
import { BoardView } from './board.js';
import { Camera, CornerPicker, drawGrid } from './camera.js';
import { Engine } from './engine.js';
import { Tracker } from './tracker.js';

const $ = (id) => document.getElementById(id);
const PIECE = { p: 'Pawn', n: 'Knight', b: 'Bishop', r: 'Rook', q: 'Queen', k: 'King' };
const LOOK_EVERY = 150; // ms between camera frames
const SAVE_KEY = 'chess-coach-game';

const chess = new Chess();
const board = new BoardView($('board'), (from, to) => playByHand(from, to));
const camera = new Camera($('video'));
const picker = new CornerPicker($('corners'), $('loupe'), camera);

let engine = null;
let tracker = null;
let looking = null;      // timer while watching
let side = 'w';
let revealOnTap = false;
let revealed = false;
let speak = false;
let advice = null;       // { fen, best, line, score } for your current turn
let wakeLock = null;
let movingSince = null;
let choosing = false;    // the promotion question is open

// --- screens ------------------------------------------------------------------------------

function go(screen) {
  document.body.dataset.screen = screen;
  // One <video> serves both screens; Safari pauses it when it is moved.
  const home = screen === 'game' ? $('thumb') : document.querySelector('.stage');
  if (camera.live && camera.video.parentElement !== home) {
    home.prepend(camera.video);
    camera.video.play().catch(() => {});
  }
  scrollTo(0, 0);
}

$('setup-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = new FormData(e.target), how = e.submitter?.value ?? 'camera';
  side = form.get('side');
  revealOnTap = form.get('reveal') === 'tap';
  chess.reset();
  if (how === 'resume') {
    const saved = load();
    if (saved) { chess.loadPgn(saved.pgn); side = saved.side; }
  }
  startEngine();
  $('feedback').textContent = '';
  hideAlert();
  board.setSide(side);
  if (how === 'camera') await openCamera();
  else {
    stopWatching();
    beginGame();
    if (how === 'resume' && !chess.isGameOver()) {
      showAlert('To let the camera follow this game, set up the real board like the screen first.', [
        ['Use camera', openCamera], ['Keep entering by hand', hideAlert],
      ]);
    }
  }
});

async function openCamera() {
  try {
    if (!camera.live) await camera.start();
    keepAwake();
    align();
  } catch (e) {
    beginGame();
    showAlert(`${e.message} You can still enter moves by tapping the board.`, [['Try camera again', openCamera]]);
  }
}

function align(corners) {
  pauseWatching();
  go('align');
  // White's end can only be guessed while both armies are at home.
  picker.open(corners, !chess.history().length);
  checkFit();
}

picker.onchange = checkFit;
function checkFit() {
  $('watch').disabled = !picker.usable;
  if (!picker.usable) return help('The dots have crossed over. Drag them so they go around the board.');
  const t = makeTracker();
  help(t.elevation < 42
    ? 'The phone is low, so pieces will hide each other. Raise it to look down on the board more steeply.'
    : 'Drag the four dots to the outer corners of the 64 squares, not the wooden edge. Then check that White and Black are at the right ends.');
}
function help(text) { $('align-help').textContent = text; }

function makeTracker() {
  const { width, height } = camera.frame();
  return new Tracker(width, height, picker.corners.map((c) => c.map((n) => n * camera.scale)));
}

$('turn').addEventListener('click', () => { picker.turn(); checkFit(); });
$('align-cancel').addEventListener('click', () => {
  if (tracker) { go('game'); watch(); } else { stopWatching(); go('setup'); }
});
$('watch').addEventListener('click', () => {
  tracker = makeTracker();
  tracker.setPosition(chess.fen());
  tracker.view = [camera.width, camera.height];
  drawGrid($('thumb-grid'), picker.corners, picker.size);
  $('thumb-grid').setAttribute('viewBox', `0 0 ${picker.size.join(' ')}`);
  $('thumb').style.aspectRatio = picker.size.join(' / ');
  hideAlert();
  beginGame();
  watch();
});
$('refit').addEventListener('click', refit);

/** Opens the grid where the board is now, even if the phone has moved a little. */
function refit() {
  align(tracker ? tracker.liveCorners.map((c) => c.map((n) => n / camera.scale)) : picker.corners);
}

function beginGame() {
  $('watcher').hidden = !tracker;
  go('game');
  refresh();
}

$('new').addEventListener('click', () => {
  if (chess.history().length && !chess.isGameOver() && !$('new').dataset.sure) {
    // A second tap confirms, so a stray touch cannot end the game.
    $('new').dataset.sure = '1';
    $('new').textContent = 'Tap again to end game';
    setTimeout(resetNew, 3000);
    return;
  }
  resetNew();
  stopWatching();
  engine?.cancel();
  $('resume').hidden = !load();
  go('setup');
});
function resetNew() {
  delete $('new').dataset.sure;
  $('new').textContent = 'New game';
}

// --- watching the board -------------------------------------------------------------------

function watch() {
  clearInterval(looking);
  status('Hold still, learning how the board looks.');
  looking = setInterval(look, LOOK_EVERY);
}
function pauseWatching() { clearInterval(looking); looking = null; }
function stopWatching() {
  pauseWatching();
  tracker = null;
  camera.stop();
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}

function look() {
  if (!tracker || choosing || document.hidden) return;
  if (!camera.live) {
    pauseWatching();
    showAlert('The camera stopped.', [['Restart camera', async () => { await openCamera(); }]]);
    return;
  }
  if (camera.width !== tracker.view[0] || camera.height !== tracker.view[1]) {
    // The phone was turned, so the old corners mean nothing.
    align();
    return;
  }
  const event = tracker.push(camera.frame().data);
  drawGrid($('thumb-grid'), tracker.liveCorners.map((c) => c.map((n) => n / camera.scale)), picker.size);
  movingSince = event.type === 'moving' ? movingSince ?? Date.now() : null;
  const turn = chess.turn() === side ? 'your' : "your friend's";
  switch (event.type) {
    case 'moving': 
      status(Date.now() - movingSince < 5000
        ? 'Something is moving. I read the board once it is still.'
        : 'The picture is not still. Lean the phone on something and keep hands off the board.');
      return;
    case 'expecting': hideAlert(); status('Now make that move on the real board.'); return;
    case 'waiting': return;
    case 'watching':
      if (!$('alert').hidden) hideAlert();
      status(chess.isGameOver() ? 'Game over.' : `Watching for ${turn} move.`);
      return;
    case 'moves': hideAlert(); applySeen(event.moves); return;
    case 'replace': chess.undo(); hideAlert(); applySeen([event.move]); return;
    case 'undo': chess.undo(); hideAlert(); $('feedback').textContent = 'Move taken back.'; refresh(); return;
    case 'ask':
      showAlert('Which move was that?', event.moves.map((m) => [m.san, () => playByHand(m.from, m.to)]));
      return;
    case 'lost':
      showAlert('The board looks different, but no legal move fits. Tap the move on the screen, or refit the grid if the phone moved.', [
        ['Board matches the screen', () => { tracker.resync(); hideAlert(); }],
        ['Refit grid', refit],
      ]);
  }
}

async function applySeen(moves) {
  for (const m of moves) {
    const promotion = m.promotion && await askPromotion(m.color);
    play({ from: m.from, to: m.to, promotion }, moves.length === 1);
    if (promotion) tracker?.adopt(chess.fen());
  }
  refresh();
}

async function playByHand(from, to) {
  const move = chess.moves({ square: from, verbose: true }).find((m) => m.to === to);
  if (!move) return;
  const promotion = move.promotion && await askPromotion(move.color);
  play({ from, to, promotion }, true);
  tracker?.enter(from, to, chess.fen());
  if (tracker && !looking) watch();
  hideAlert();
  refresh();
}

$('undo').addEventListener('click', () => {
  if (!chess.undo()) return;
  tracker?.setPosition(chess.fen());
  $('feedback').textContent = tracker ? 'Move taken back. Put the real board back the same way.' : 'Move taken back.';
  if (tracker) {
    // Wait for the player to say so, or the old position becomes the reference.
    pauseWatching();
    showAlert('Put the real board back to match the screen.', [['Board matches the screen', () => { hideAlert(); tracker.resync(); watch(); }]]);
  } else hideAlert();
  refresh();
});

function askPromotion(color) {
  choosing = true;
  const dialog = $('promotion');
  for (const el of dialog.querySelectorAll('.pc')) {
    el.classList.toggle('white', color === 'w');
    el.classList.toggle('black', color === 'b');
  }
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise((done) => {
    dialog.addEventListener('close', () => { choosing = false; done(dialog.returnValue || 'q'); }, { once: true });
  });
}

// --- the coach ----------------------------------------------------------------------------

/** Plays a move, remembering what the coach had suggested so it can comment. */
function play(move, comment) {
  const before = advice?.fen === chess.fen() ? advice : null;
  const played = chess.move(move);
  if (played.color !== side) return;
  $('feedback').textContent = '';
  pending = comment && before ? { ...before, played } : null;
}
let pending = null; // your last move, waiting for the engine's verdict

function startEngine() {
  engine ??= new Engine({
    onError: (m) => showAlert(`The chess engine did not load. Check your connection and reload the page. (${m})`),
  });
}

async function refresh() {
  save();
  advice = null;
  revealed = !revealOnTap;
  const fen = chess.fen();
  const mine = chess.turn() === side;
  board.show(chess, chess.history({ verbose: true }).at(-1));
  board.point();
  listMoves();
  $('undo').disabled = !chess.history().length;
  $('reveal').hidden = true;
  $('best-words').textContent = $('line').textContent = '';

  if (chess.isGameOver()) {
    engine.cancel();
    pending = null;
    $('coach-top').textContent = 'Game over';
    headline(chess.isCheckmate() ? (mine ? 'You lost' : 'You won') : 'Draw', true);
    if (chess.isCheckmate()) $('best-words').textContent = 'Checkmate.';
    return;
  }
  $('coach-top').textContent = mine ? 'Finding your best move' : '';
  headline(mine ? 'Thinking' : 'Friend’s turn', true);

  const result = await engine.analyse(fen);
  if (!result || chess.fen() !== fen) return;
  if (!mine) {
    $('coach-top').textContent = standing(-result.score);
    judge(-result.score);
    return;
  }
  pending = null;
  advice = { fen, ...result };
  $('coach-top').textContent = standing(result.score);
  if (revealed) showAdvice();
  else { headline('Your turn', true); $('reveal').hidden = false; }
}

$('reveal').addEventListener('click', () => { revealed = true; showAdvice(); });

function showAdvice() {
  if (!advice) return;
  $('reveal').hidden = true;
  const line = toSan(advice.fen, advice.line.slice(0, 5));
  const best = toSan(advice.fen, [advice.best])[0];
  headline(best.san);
  $('best-words').textContent = inWords(best);
  $('line').textContent = line.length > 1 ? `Then likely ${line.slice(1).map((m) => m.san).join(' ')}` : '';
  board.point(best.from, best.to);
  if (speak) say(inWords(best));
}

function headline(text, quiet = false) {
  $('best').textContent = text;
  $('best').classList.toggle('waiting', quiet);
  $('best').classList.toggle('long', text.length > 4);
}

/** Compares your move with the best one, once the engine has looked at the result. */
function judge(scoreNow) {
  if (!pending) return;
  const { played, best, score, fen } = pending;
  pending = null;
  if (played.lan === best) { $('feedback').textContent = `${played.san} was the best move.`; return; }
  const cap = (n) => Math.max(-1000, Math.min(1000, n));
  const lost = cap(score) - cap(scoreNow);
  const better = toSan(fen, [best])[0].san;
  $('feedback').textContent =
    lost < 50 ? `${played.san} was a good move too.`
      : lost < 120 ? `${played.san} was a little weaker than ${better}.`
        : `${played.san} was a mistake. ${better} was much better.`;
}

function standing(score) {
  if (Math.abs(score) > 9000) {
    const n = Math.max(1, 10000 - Math.abs(score));
    return `${score > 0 ? 'You have' : 'Your friend has'} checkmate in ${n}`;
  }
  const pawns = (Math.abs(score) / 100).toFixed(1);
  if (Math.abs(score) < 50) return 'The game is even';
  return score > 0 ? `You are ahead by about ${pawns} pawns` : `You are behind by about ${pawns} pawns`;
}

function toSan(fen, line) {
  const c = new Chess(fen), out = [];
  for (const m of line) {
    try { out.push(c.move({ from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4] })); } catch { break; }
  }
  return out;
}

function inWords(m) {
  if (m.isKingsideCastle()) return 'Castle on the king’s side';
  if (m.isQueensideCastle()) return 'Castle on the queen’s side';
  let text = `${PIECE[m.piece]} on ${m.from} ${m.captured ? `takes ${PIECE[m.captured].toLowerCase()} on` : 'to'} ${m.to}`;
  if (m.promotion) text += `, becomes a ${PIECE[m.promotion].toLowerCase()}`;
  if (m.san.endsWith('#')) text += ', checkmate';
  else if (m.san.endsWith('+')) text += ', check';
  return text;
}

function listMoves() {
  const list = $('moves');
  list.replaceChildren();
  const san = chess.history();
  for (let i = 0; i < san.length; i += 2) {
    const li = document.createElement('li'), n = document.createElement('b');
    n.textContent = `${i / 2 + 1}. `;
    li.append(n, san.slice(i, i + 2).join(' '));
    list.append(li);
  }
  list.scrollTop = list.scrollHeight;
}

// --- small things -------------------------------------------------------------------------

function status(text) { if ($('status').textContent !== text) $('status').textContent = text; }

function showAlert(text, actions = []) {
  $('alert-text').textContent = text;
  $('alert-actions').replaceChildren(...actions.map(([label, act]) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'plain';
    b.textContent = label;
    b.addEventListener('click', act);
    return b;
  }));
  $('alert').hidden = false;
}
function hideAlert() { $('alert').hidden = true; }

$('voice').addEventListener('click', () => {
  speak = !speak;
  $('voice').setAttribute('aria-pressed', speak);
  $('voice').textContent = speak ? 'Stop saying moves' : 'Say moves aloud';
  if (speak) say(advice && revealed ? inWords(toSan(advice.fen, [advice.best])[0]) : 'Voice on');
  else window.speechSynthesis?.cancel();
});
function say(text) {
  if (!window.speechSynthesis) return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'en-US';
  speechSynthesis.speak(u);
}

async function keepAwake() {
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* not allowed on low battery */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !looking) return;
  keepAwake();
  camera.video.play().catch(() => {}); // some phones pause it while the screen is off
});

function save() {
  try {
    if (chess.history().length) localStorage.setItem(SAVE_KEY, JSON.stringify({ pgn: chess.pgn(), side }));
  } catch { /* private browsing: the game just is not kept */ }
}
function load() {
  try { return JSON.parse(localStorage.getItem(SAVE_KEY)); } catch { return null; }
}
$('resume').hidden = !load();
