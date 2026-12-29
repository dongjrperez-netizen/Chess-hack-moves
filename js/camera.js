import { homographyFromCorners, isUsableQuad, project } from './geometry.js';
import { orientFromStart } from './tracker.js';

const SVG = 'http://www.w3.org/2000/svg';
const LONG_SIDE = 400; // tracking resolution

/** The phone's rear camera, and small frames from it for the tracker. */
export class Camera {
  constructor(video) {
    this.video = video;
    this.canvas = document.createElement('canvas');
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
  }

  async start() {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('This page can only use the camera over https. Open it from its https address.');
    }
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      });
    } catch (e) {
      throw new Error({
        NotAllowedError: 'Camera access is blocked. Allow the camera for this site in your browser settings, then try again.',
        NotFoundError: 'No camera was found on this device.',
        NotReadableError: 'Another app is using the camera. Close it, then try again.',
      }[e.name] ?? `The camera did not start: ${e.message}`);
    }
    this.video.srcObject = this.stream;
    await this.video.play();
  }

  stop() {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.video.srcObject = null;
  }

  get live() { return !!this.stream?.getVideoTracks().some((t) => t.readyState === 'live'); }
  get width() { return this.video.videoWidth; }
  get height() { return this.video.videoHeight; }
  get scale() { return LONG_SIDE / Math.max(this.width, this.height); }

  /** Current picture as RGBA at tracking resolution. */
  frame() {
    const w = Math.round(this.width * this.scale), h = Math.round(this.height * this.scale);
    if (this.canvas.width !== w || this.canvas.height !== h) Object.assign(this.canvas, { width: w, height: h });
    this.ctx.drawImage(this.video, 0, 0, w, h);
    return { data: this.ctx.getImageData(0, 0, w, h).data, width: w, height: h };
  }
}

/** Four draggable handles for the corners of the board, drawn over the video. */
export class CornerPicker {
  constructor(svg, loupe, camera) {
    Object.assign(this, { svg, loupe, camera });
    this.touched = false;
    svg.addEventListener('pointerdown', (e) => this.#grab(e));
    svg.addEventListener('pointermove', (e) => this.#drag(e));
    for (const type of ['pointerup', 'pointercancel']) svg.addEventListener(type, () => this.#release());
    svg.addEventListener('keydown', (e) => this.#nudge(e));
  }

  /** Starts from the given corners, or from a guess in the middle of the picture. */
  open(corners, canGuess = true) {
    const { width: w, height: h } = this.camera;
    this.size = [w, h];
    this.svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    const s = Math.min(w, h) * 0.36, x = w / 2, y = h / 2;
    this.corners = corners ?? [[x - s, y + s], [x + s, y + s], [x + s * 0.8, y - s * 0.8], [x - s * 0.8, y - s * 0.8]];
    this.turnedByHand = !!corners || !canGuess;
    this.#draw();
  }

  get usable() { return isUsableQuad(this.corners); }

  /** Moves a1 to the next corner. */
  turn() {
    this.turnedByHand = true;
    this.corners = [...this.corners.slice(1), this.corners[0]];
    this.#draw();
  }

  /** In the starting position, works out by itself which end is White's. */
  guessTurn() {
    if (this.turnedByHand || !this.usable) return;
    const { data, width, height } = this.camera.frame();
    const k = this.camera.scale;
    const turned = orientFromStart(data, width, height, this.corners.map((c) => c.map((n) => n * k)));
    this.corners = turned.map((c) => c.map((n) => n / k));
    this.#draw();
  }

  #point(e) {
    const m = this.svg.getScreenCTM().inverse();
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(m);
    return [p.x, p.y];
  }

  #grab(e) {
    const p = this.#point(e);
    const gaps = this.corners.map((c) => Math.hypot(c[0] - p[0], c[1] - p[1]));
    const i = gaps.indexOf(Math.min(...gaps));
    if (gaps[i] > Math.max(...this.size) * 0.15) return;
    e.preventDefault();
    this.svg.setPointerCapture(e.pointerId);
    // Keep the finger's offset, so the corner never jumps or hides under it.
    this.held = { i, dx: this.corners[i][0] - p[0], dy: this.corners[i][1] - p[1] };
    this.#magnify();
  }

  #drag(e) {
    if (!this.held) return;
    const [x, y] = this.#point(e);
    this.#place(this.held.i, x + this.held.dx, y + this.held.dy);
    this.#magnify();
  }

  #release() {
    if (!this.held) return;
    this.held = null;
    this.loupe.hidden = true;
    this.guessTurn();
    this.onchange?.();
  }

  #nudge(e) {
    const i = [...this.svg.querySelectorAll('.handle')].indexOf(e.target);
    const step = { ArrowLeft: [-2, 0], ArrowRight: [2, 0], ArrowUp: [0, -2], ArrowDown: [0, 2] }[e.key];
    if (i < 0 || !step) return;
    e.preventDefault();
    this.turnedByHand = true;
    this.#place(i, this.corners[i][0] + step[0], this.corners[i][1] + step[1]);
    this.svg.querySelectorAll('.handle')[i].focus();
    this.onchange?.();
  }

  #place(i, x, y) {
    this.corners[i] = [Math.max(0, Math.min(this.size[0], x)), Math.max(0, Math.min(this.size[1], y))];
    this.#draw();
  }

  #magnify() {
    const { loupe, camera } = this;
    const [x, y] = this.corners[this.held.i];
    const n = loupe.width, r = Math.max(...this.size) * 0.045;
    const ctx = loupe.getContext('2d');
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, n, n);
    ctx.drawImage(camera.video, x - r, y - r, r * 2, r * 2, 0, 0, n, n);
    ctx.strokeStyle = '#ffb000';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(n / 2, 0); ctx.lineTo(n / 2, n); ctx.moveTo(0, n / 2); ctx.lineTo(n, n / 2);
    ctx.stroke();
    // Sit on the side of the picture away from the finger.
    loupe.classList.toggle('right', x < this.size[0] / 2);
    loupe.hidden = false;
  }

  #draw() { drawGrid(this.svg, this.corners, this.size, true); }
}

/** Draws the board grid over the video, with White's and Black's ends named. */
export function drawGrid(svg, corners, [w], handles = false) {
  svg.replaceChildren();
  const add = (tag, attrs, text) => {
    const el = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    if (text) el.textContent = text;
    svg.append(el);
    return el;
  };
  const h = homographyFromCorners(corners);
  if (h && isUsableQuad(corners)) {
    for (let i = 0; i <= 8; i++) {
      for (const [a, b] of [[[i, 0], [i, 8]], [[0, i], [8, i]]]) {
        const [x1, y1] = project(h, ...a), [x2, y2] = project(h, ...b);
        add('line', { x1, y1, x2, y2 });
      }
    }
    if (handles) {
      for (const [y, text] of [[1, 'White'], [7, 'Black']]) {
        const [tx, ty] = project(h, 4, y);
        add('text', { x: tx, y: ty, 'font-size': w * 0.045 }, text);
      }
    }
  } else {
    add('polygon', { points: corners.join(' '), class: 'bad' });
  }
  if (!handles) return;
  ['a1', 'h1', 'h8', 'a8'].forEach((name, i) => {
    const [cx, cy] = corners[i];
    add('circle', { cx, cy, r: w * 0.022, class: 'handle', tabindex: 0, role: 'button', 'aria-label': `Corner ${name}. Use arrow keys to move.` });
  });
}
