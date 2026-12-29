import { Chess } from '../vendor/chess.js';
import { cameraFromCorners, convexHull, fillPolygon } from './geometry.js';
import { Steady } from './steady.js';

/*
 * Follows a game on a real board from camera frames.
 *
 * It never tries to recognise a piece. The position is always known, so for every legal
 * move we can predict which pixels should change (including tall pieces leaning over the
 * squares behind them, and pieces hidden by others). The move whose prediction best
 * overlaps the change the camera sees is the one that was played.
 */

const HEIGHT = { p: 0.9, r: 1.0, n: 1.15, b: 1.3, q: 1.55, k: 1.75 };
const TYPES = 'prnbqk';
const PIECES = 'PRNBQKprnbqk';

const DIFF_LOW = 7, DIFF_HIGH = 24;   // colour difference counted as "no change" / "changed"
const MOTION_DIFF = 18;                // per-pixel difference that counts as movement
const MOTION_SHARE = 0.003;            // share of the board area that may flicker while still
const STILL_FRAMES = 3;                // frames without movement before we look
const FAINT = 0.24;
const ACCEPT = 0.42, MARGIN = 0.07;    // overlap needed, and lead over the runner-up
const EXPLAINED = 0.6;                 // share of the change a single move should account for
const PART_SEEN = 0.2;                 // a move loses score when one of its squares shows less
const ASK_AFTER = 4, LOST_AFTER = 28;  // still frames before asking, or giving up

/** Piece index per square (0-63, a1 = 0, h8 = 63), or -1. */
export function placement(fen) {
  const out = new Int8Array(64).fill(-1);
  let rank = 7, file = 0;
  for (const c of fen.split(' ')[0]) {
    if (c === '/') { rank--; file = 0; }
    else if (c >= '1' && c <= '8') file += +c;
    else out[rank * 8 + file++] = PIECES.indexOf(c);
  }
  return out;
}

export class Tracker {
  /** @param corners image points of a1, h1, h8, a8 in frame pixels */
  constructor(width, height, corners) {
    this.width = width;
    this.height = height;
    this.size = width * height;
    const camera = cameraFromCorners(corners, width, height);
    if (!camera) throw new Error('The four corners do not form a board.');
    const [x, y, z] = camera.position;
    /** Camera angle above the board in degrees; below about 42, pieces hide each other. */
    this.elevation = (Math.atan2(z, Math.hypot(x - 4, y - 4)) * 180) / Math.PI;
    this.#buildSilhouettes(camera);
    this.#buildRegion(corners);
    this.corners = corners;
    this.steady = new Steady(width, height, this.region);
    this.last = null;
    this.avg = null;
    this.still = 0;
    this.previous = null;
    this.labels = new Int16Array(this.size);
    this.diff = new Float32Array(this.size);
  }

  /** Tells the tracker the current position. The next still frame becomes its reference. */
  setPosition(fen) {
    this.expected = null;
    this.current = this.#describe(fen);
    this.reference = null;
    this.previous = null;
    this.#resetCounters();
  }

  /**
   * The player entered a move on the screen. The real board may show it already, or the
   * player may still have to make it; in that case wait for it before following the reply.
   */
  enter(from, to, fenAfter) {
    const entry = this.current?.moves.find(({ move }) => move.from === from && move.to === to);
    if (!entry || !this.reference || !this.avg || this.expected || this.reported) {
      this.expected = null;
      this.setPosition(fenAfter);
      return;
    }
    const mass = this.#difference(this.avg, this.reference);
    const { score } = this.#overlap(entry, this.diff, mass);
    if (score >= FAINT) {
      this.#advance([entry.move]);
      this.adopt(fenAfter);
      return;
    }
    this.expected = { entry, fenAfter };
    this.previous = null;
    this.#resetCounters();
  }

  /** Corrects the known position without touching the reference picture (promotions). */
  adopt(fen) {
    this.current = this.#describe(fen);
  }

  /** The board as seen now matches the known position; look at it afresh. */
  resync() {
    if (this.expected) this.adopt(this.expected.fenAfter);
    this.expected = null;
    this.reference = null;
    this.previous = null;
    this.#resetCounters();
  }

  /**
   * Feeds one RGBA frame. Returns an event:
   *  {type:'moving'}            something is moving over the board
   *  {type:'watching'}          still, nothing new
   *  {type:'moves', moves}      one move, or two when both players moved quickly
   *  {type:'replace', move}     the last move was really this one (piece slid further)
   *  {type:'undo'}              the last move was taken back
   *  {type:'ask', moves}        cannot tell which of these was played
   *  {type:'expecting'}         waiting for a move entered on the screen to be made for real
   *  {type:'lost'}              the board changed in a way no legal move explains
   */
  push(rgba) {
    const raw = this.#blur(rgba);
    if (!this.last) this.steady.setReference(raw);
    else if (!this.steady.follow(raw)) {
      this.still = 0;
      this.disturbed = true;
      this.#resetCounters();
      return { type: 'moving' };
    }
    const frame = this.steady.apply(raw, this.region);
    const moving = !this.last || this.#motion(frame, this.last) > MOTION_SHARE;
    this.last = frame;
    if (moving) {
      this.still = 0;
      this.disturbed = true;
      this.#resetCounters();
      return { type: 'moving' };
    }
    this.still++;
    if (this.still === 1 || !this.avg) this.avg = Float32Array.from(frame);
    else for (let i = 0; i < frame.length; i++) this.avg[i] += (frame[i] - this.avg[i]) * 0.4;
    if (this.still < STILL_FRAMES) return { type: 'moving' };

    if (!this.reference) {
      this.#keepReference();
      return { type: 'watching', ready: true };
    }
    return this.#look();
  }

  #resetCounters() {
    this.streak = null;
    this.waited = 0;
    this.reported = false;
  }

  #look() {
    const mass = this.#difference(this.avg, this.reference);
    const same = mass < this.squareArea * 0.12;
    // A move needs a hand. If nothing has moved since the board last looked right, any
    // change is only the light, however long the player thinks: take it in. A hand that
    // blends into the board can slip by, so never take in what resembles a move.
    if (!same && !this.disturbed) {
      const candidates = this.expected ? [this.expected.entry] : this.current.moves;
      this.disturbed = candidates.some((m) => this.#overlap(m, this.diff, mass).score > FAINT / 2);
    }
    if (same || !this.disturbed) {
      this.#absorb(!this.disturbed);
      this.disturbed = false;
      this.#resetCounters();
      return { type: this.expected ? 'expecting' : 'watching' };
    }
    if (this.expected) return this.#lookForExpected(mass);
    const ranked = this.#rank(this.current, this.diff, mass);
    const [first, second] = ranked;

    if (this.previous) {
      const before = this.#compareWithPrevious(first?.score ?? 0, mass);
      if (before) {
        if (!this.#steady(before.key)) return { type: 'watching' };
        return before.commit();
      }
    }

    // When much of the change is left over, first check below whether two moves were played.
    const complete = first?.explained >= EXPLAINED || this.waited >= ASK_AFTER;
    const lead = first ? first.score - (second?.score ?? 0) : 0;
    // A white piece on a pale square barely shows; accept that if nothing else comes close.
    const faint = this.waited >= ASK_AFTER && first?.score >= FAINT && lead >= MARGIN * 2.5;
    if (first && complete && ((first.score >= ACCEPT && lead >= MARGIN) || faint)) {
      if (!this.#steady(first.move.san)) return { type: 'watching' };
      this.#advance([first.move]);
      return { type: 'moves', moves: [first.move] };
    }

    this.streak = null;
    this.waited++;
    if (this.waited === ASK_AFTER) {
      const pair = this.#rankPairs(mass);
      if (pair && pair.score > (first?.score ?? 0) + MARGIN) {
        this.#advance(pair.moves);
        return { type: 'moves', moves: pair.moves };
      }
      this.#difference(this.avg, this.reference);
    }
    if (!this.reported && this.waited > ASK_AFTER && first && first.score >= ACCEPT) {
      this.reported = true;
      return { type: 'ask', moves: ranked.filter((r) => r.score > first.score - MARGIN * 1.5).slice(0, 3).map((r) => r.move) };
    }
    if (!this.reported && this.waited >= LOST_AFTER && this.#solidChange() > this.squareArea * 0.25) {
      this.reported = true;
      return { type: 'lost' };
    }
    return { type: this.reported ? 'waiting' : 'watching' };
  }

  #lookForExpected(mass) {
    const { entry, fenAfter } = this.expected;
    const seen = this.#overlap(entry, this.diff, mass);
    if (seen.score >= FAINT && (seen.explained >= EXPLAINED || this.waited >= ASK_AFTER)) {
      if (!this.#steady('expected')) return { type: 'expecting' };
      this.expected = null;
      this.#advance([entry.move]);
      this.adopt(fenAfter);
      return { type: 'watching' };
    }
    this.streak = null;
    this.waited++;
    if (this.waited === ASK_AFTER) {
      const pair = this.#rankPairs(mass, [entry]);
      if (pair && pair.score > seen.score + MARGIN) {
        this.expected = null;
        this.#advance(pair.moves);
        return { type: 'moves', moves: [pair.moves[1]] };
      }
    }
    if (!this.reported && this.waited >= LOST_AFTER && this.#solidChange() > this.squareArea * 0.25) {
      this.reported = true;
      return { type: 'lost' };
    }
    return { type: this.reported ? 'waiting' : 'expecting' };
  }

  /** Require the same answer on two looks in a row. */
  #steady(key) {
    if (this.streak === key) return true;
    this.streak = key;
    return false;
  }

  #compareWithPrevious(currentScore, currentMass) {
    const mass = this.#difference(this.avg, this.previous.reference);
    const lastMove = this.previous.played;
    const last = this.previous.moves.find((m) => m.move.san === lastMove.san);
    if (mass < last.pixels.length * 0.5 && currentMass > mass * 1.7) {
      return {
        key: 'undo',
        commit: () => {
          this.current = this.previous;
          this.#keepReference();
          this.previous = null;
          this.#resetCounters();
          return { type: 'undo' };
        },
      };
    }
    const [best, next] = this.#rank(this.previous, this.diff, mass);
    const related = best && best.move.san !== lastMove.san &&
      (best.move.from === lastMove.from || best.move.isKingsideCastle() || best.move.isQueensideCastle());
    if (related && best.score >= ACCEPT && best.score - (next?.score ?? 0) >= MARGIN && best.score > currentScore + MARGIN) {
      return {
        key: `replace ${best.move.san}`,
        commit: () => {
          const { previous } = this;
          this.current = this.#describe(best.move.after);
          this.#keepReference();
          this.previous = { ...previous, played: best.move };
          this.#resetCounters();
          return { type: 'replace', move: best.move };
        },
      };
    }
    this.#difference(this.avg, this.reference);
    return null;
  }

  #advance(moves) {
    // With two moves at once there is no picture of the position in between.
    this.previous = moves.length === 1 ? { ...this.current, reference: this.reference, played: moves[0] } : null;
    this.current = this.#describe(moves.at(-1).after);
    this.#keepReference();
    this.#resetCounters();
  }

  #keepReference() {
    this.reference = Float32Array.from(this.avg);
    this.disturbed = false;
    this.steady.setReference(this.reference);
  }

  /** The board's corners in the latest frame, following a phone that sways. */
  get liveCorners() { return this.corners.map((c) => this.steady.locate(c)); }

  /** Drift with the light; unless `all`, not where something looks different. */
  #absorb(all) {
    const { reference, avg, diff } = this;
    const rate = all ? 0.3 : 0.08;
    for (const p of this.region) {
      if (!all && diff[p] > 0.3) continue;
      for (let i = p * 3; i < p * 3 + 3; i++) reference[i] += (avg[i] - reference[i]) * rate;
    }
  }

  // --- predicting ---------------------------------------------------------------------

  #describe(fen) {
    const board = placement(fen);
    const before = this.#paint(board).slice();
    const seen = new Set();
    const moves = [];
    for (const move of new Chess(fen).moves({ verbose: true })) {
      const key = move.from + move.to; // the four promotions look alike
      if (seen.has(key)) continue;
      seen.add(key);
      moves.push({ move, ...this.#predict(board, before, move.after) });
    }
    return { fen, moves };
  }

  #predict(board, before, fenAfter) {
    const target = placement(fenAfter);
    const after = this.#paint(target);
    const pixels = [];
    const parts = new Map();
    for (let s = 0; s < 64; s++) if (board[s] !== target[s]) parts.set(s, []);
    for (const p of this.region) {
      if (before[p] === after[p]) continue;
      pixels.push(p);
      for (const label of [before[p], after[p]]) {
        if (label) parts.get(((label - 1) / 12) | 0)?.push(p);
      }
    }
    return { pixels, parts: [...parts.values()].filter((l) => l.length > this.squareArea * 0.08) };
  }

  /** Labels each pixel with the piece and square visible there, nearest piece on top. */
  #paint(board) {
    const { labels } = this;
    labels.fill(0);
    for (const s of this.farToNear) {
      if (board[s] < 0) continue;
      const label = s * 12 + board[s] + 1;
      const shape = this.silhouettes[s][board[s] % 6];
      for (let i = 0; i < shape.length; i++) labels[shape[i]] = label;
    }
    return labels;
  }

  #buildSilhouettes(camera) {
    const ring = Array.from({ length: 12 }, (_, i) => [Math.cos((i * Math.PI) / 6), Math.sin((i * Math.PI) / 6)]);
    const [cx, cy] = camera.position;
    this.silhouettes = Array.from({ length: 64 }, (_, s) => {
      const x = (s % 8) + 0.5, y = (s >> 3) + 0.5;
      return [...TYPES].map((type) => {
        const h = HEIGHT[type];
        const points = [[0.34, 0], [0.3, h * 0.35], [0.17, h]].flatMap(([r, z]) =>
          ring.map(([a, b]) => camera.project(x + a * r, y + b * r, z)));
        return Int32Array.from(fillPolygon(convexHull(points), this.width, this.height));
      });
    });
    const distance = (s) => ((s % 8) + 0.5 - cx) ** 2 + ((s >> 3) + 0.5 - cy) ** 2;
    this.farToNear = Array.from({ length: 64 }, (_, s) => s).sort((a, b) => distance(b) - distance(a));
  }

  #buildRegion(corners) {
    const inside = new Uint8Array(this.size);
    const boardPixels = fillPolygon(corners, this.width, this.height);
    for (const p of boardPixels) inside[p] = 1;
    for (const shapes of this.silhouettes) for (const p of shapes[4]) inside[p] = 1;
    this.region = Int32Array.from(inside.keys()).filter((p) => inside[p]);
    this.squareArea = boardPixels.length / 64;
    this.cell = Math.max(8, Math.sqrt(this.squareArea) * 1.3);
  }

  // --- comparing ----------------------------------------------------------------------

  #rank(state, diff, mass) {
    return state.moves
      .map((m) => ({ move: m.move, ...this.#overlap(m, diff, mass) }))
      .sort((a, b) => b.score - a.score);
  }

  /** Dice overlap of predicted and observed change, and how much of the latter it explains. */
  #overlap({ pixels, parts }, diff, mass) {
    let weakest = 1;
    for (const part of parts) {
      let seen = 0;
      for (const p of part) seen += diff[p];
      weakest = Math.min(weakest, seen / part.length / PART_SEEN);
    }
    let hit = 0;
    for (const p of pixels) hit += diff[p];
    return { score: (weakest * 2 * hit) / (pixels.length + mass), explained: hit / mass };
  }

  #rankPairs(mass, only) {
    const { diff } = this;
    // A first move must at least have vacated its square.
    const firsts = (only ?? this.current.moves)
      .map((m) => {
        let hit = 0;
        for (const p of m.pixels) hit += diff[p];
        return { m, share: hit / m.pixels.length };
      })
      .sort((a, b) => b.share - a.share)
      .slice(0, 8);
    const board = placement(this.current.fen);
    const before = this.#paint(board).slice();
    const results = [];
    for (const { m } of firsts) {
      for (const reply of new Chess(m.move.after).moves({ verbose: true })) {
        const { score } = this.#overlap(this.#predict(board, before, reply.after), diff, mass);
        if (score > ACCEPT) results.push({ moves: [m.move, reply], score, after: reply.after.split(' ')[0] });
      }
    }
    results.sort((a, b) => b.score - a.score);
    const best = results[0];
    if (!best || best.score < ACCEPT + 0.08) return null;
    const rival = results.find((r) => r.after !== best.after);
    return rival && best.score - rival.score < MARGIN ? null : best;
  }

  /**
   * Fills this.diff with 0..1 change per pixel. Brightness is compared relative to the
   * surroundings, so a lamp or a soft shadow falling over part of the board is no change.
   */
  #difference(now, then) {
    const { diff, region, width } = this;
    const cell = this.cell, across = Math.ceil(width / cell) + 1, down = Math.ceil(this.height / cell) + 1;
    const nodes = across * down, BINS = 100;
    // Median brightness ratio around each node of a coarse grid. A piece covers less than
    // half of such a neighbourhood, so it does not sway the median.
    const bins = new Uint16Array(nodes * 3 * BINS), counts = new Uint32Array(nodes * 3);
    for (let k = 0; k < region.length; k += 2) {
      const p = region[k], x = p % width, y = (p / width) | 0;
      const cx = Math.round(x / cell), cy = Math.round(y / cell);
      for (let c = 0; c < 3; c++) {
        const i = p * 3 + c;
        if (then[i] < 25) continue;
        const bin = Math.min(BINS - 1, ((now[i] / then[i]) * 50) | 0);
        for (let ny = Math.max(0, cy - 1); ny <= Math.min(down - 1, cy + 1); ny++) {
          for (let nx = Math.max(0, cx - 1); nx <= Math.min(across - 1, cx + 1); nx++) {
            const n = (ny * across + nx) * 3 + c;
            bins[n * BINS + bin]++;
            counts[n]++;
          }
        }
      }
    }
    const gains = new Float32Array(nodes * 3).fill(1);
    for (let n = 0; n < gains.length; n++) {
      if (counts[n] < 30) continue;
      let sum = 0, b = 0;
      while ((sum += bins[n * BINS + b]) < counts[n] / 2) b++;
      const inBin = bins[n * BINS + b];
      gains[n] = (b + 1 - (sum - counts[n] / 2) / inBin) / 50;
    }
    const gainAt = (x, y, c) => {
      const u = x / cell, v = y / cell, i = u | 0, j = v | 0, a = u - i, b = v - j, n = (j * across + i) * 3 + c;
      return (gains[n] * (1 - a) + gains[n + 3] * a) * (1 - b) + (gains[n + across * 3] * (1 - a) + gains[n + across * 3 + 3] * a) * b;
    };
    diff.fill(0);
    let mass = 0;
    for (const p of region) {
      const i = p * 3, x = p % width, y = (p / width) | 0;
      const d = Math.max(
        Math.abs(now[i] - then[i] * gainAt(x, y, 0)),
        Math.abs(now[i + 1] - then[i + 1] * gainAt(x, y, 1)),
        Math.abs(now[i + 2] - then[i + 2] * gainAt(x, y, 2)),
      );
      const v = d <= DIFF_LOW ? 0 : d >= DIFF_HIGH ? 1 : (d - DIFF_LOW) / (DIFF_HIGH - DIFF_LOW);
      diff[p] = v;
      mass += v;
    }
    return mass;
  }

  /** Changed area, not counting the thin outlines a nudged phone leaves around pieces. */
  #solidChange() {
    const { diff, width: w } = this;
    let n = 0;
    for (const p of this.region) {
      if (diff[p] > 0.5 && diff[p - 2] > 0.5 && diff[p + 2] > 0.5 && diff[p - 2 * w] > 0.5 && diff[p + 2 * w] > 0.5) n++;
    }
    return n;
  }

  #motion(a, b) {
    let n = 0, sumA = 0, sumB = 0;
    for (const p of this.region) { sumA += a[p * 3 + 1]; sumB += b[p * 3 + 1]; }
    const gain = sumB ? sumA / sumB : 1; // exposure may change between frames
    const differs = (p) => Math.abs(a[p * 3 + 1] - b[p * 3 + 1] * gain) > MOTION_DIFF;
    for (const p of this.region) {
      // Hands and pieces are solid; the thin outlines left by a swaying phone are not.
      if (differs(p) && differs(p - 2) && differs(p + 2) && differs(p - 2 * this.width) && differs(p + 2 * this.width)) n++;
    }
    return n / this.region.length;
  }

  /** RGBA to RGB floats with a 3x3 box blur, against sensor noise. */
  #blur(rgba) {
    const { width: w, height: h } = this;
    const out = new Float32Array(this.size * 3);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const p = y * w + x;
        for (let c = 0; c < 3; c++) {
          let s = 0;
          for (let q = p - w; q <= p + w; q += w) s += rgba[(q - 1) * 4 + c] + rgba[q * 4 + c] + rgba[(q + 1) * 4 + c];
          out[p * 3 + c] = s / 9;
        }
      }
    }
    return out;
  }
}

/**
 * Finds which way round the board is, from the starting position: White's end is the
 * brighter one. `corners` run around the board; returns them rotated to a1, h1, h8, a8.
 */
export function orientFromStart(rgba, width, height, corners) {
  let best = null;
  for (let k = 0; k < 4; k++) {
    const turned = corners.map((_, i) => corners[(i + k) % 4]);
    const camera = cameraFromCorners(turned, width, height);
    if (!camera) continue;
    let sum = 0;
    for (let f = 0; f < 8; f++) {
      for (const [r, sign] of [[0, 1], [1, 1], [6, -1], [7, -1]]) {
        for (const z of [0.15, 0.4, 0.6]) {
          const [u, v] = camera.project(f + 0.5, r + 0.5, z).map(Math.round);
          if (u < 0 || v < 0 || u >= width || v >= height) continue;
          const i = (v * width + u) * 4;
          sum += sign * (rgba[i] + rgba[i + 1] + rgba[i + 2]);
        }
      }
    }
    if (!best || sum > best.sum) best = { sum, turned };
  }
  return best?.turned ?? corners;
}
