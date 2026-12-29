// A 3D chess board to point a pretend camera at: turned pieces, shadows, a hand that
// reaches in for each move, sensor noise and drifting light. It shares no code with the
// tracker, so it is a fair test of it.
import * as THREE from 'three';
import { placement } from '../js/tracker.js';

const PROFILE = {
  p: [[.31, 0], [.31, .08], [.2, .16], [.11, .5], [.19, .55], [.1, .58], [.17, .7], [.15, .82], [0, .88]],
  r: [[.34, 0], [.34, .1], [.22, .2], [.18, .7], [.26, .76], [.26, 1], [0, 1]],
  n: [[.34, 0], [.34, .1], [.2, .2], [.18, .4], [.28, .7], [.22, 1.0], [0, 1.15]],
  b: [[.33, 0], [.33, .1], [.2, .2], [.11, .8], [.2, .86], [.17, 1.1], [.05, 1.25], [0, 1.3]],
  q: [[.36, 0], [.36, .1], [.23, .22], [.13, 1.1], [.22, 1.17], [.24, 1.45], [.08, 1.5], [0, 1.58]],
  k: [[.37, 0], [.37, .1], [.24, .22], [.15, 1.2], [.24, 1.28], [.22, 1.5], [.05, 1.55], [.05, 1.75], [0, 1.75]],
};

export function rng(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class Sim {
  constructor({ width = 400, height = 225, azimuth = 0, elevation = 45, distance = 15, fov = 46, noise = 5,
    light = '#e8d3a8', dark = '#7a4a2a', white = '#e9d9b4', black = '#2a1c16', seed = 1,
    shake = 0, exposure = 0 } = {}) {
    Object.assign(this, { shake, exposure, ticks: 0 });
    this.random = rng(seed);
    this.noise = noise;
    this.canvas = document.createElement('canvas');
    this.canvas.width = width;
    this.canvas.height = height;
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setSize(width, height, false);
    this.renderer.shadowMap.enabled = true;
    const scene = (this.scene = new THREE.Scene());
    scene.background = new THREE.Color('#5a5148');
    // Board x -> world x, rank -> world -z, height -> world y.
    this.world = (x, y, z = 0) => new THREE.Vector3(x - 4, z, 4 - y);
    const table = new THREE.Mesh(new THREE.PlaneGeometry(60, 60), new THREE.MeshStandardMaterial({ color: '#6b5a48' }));
    table.rotation.x = -Math.PI / 2;
    table.position.y = -0.31;
    table.receiveShadow = true;
    scene.add(table);
    const frame = new THREE.Mesh(new THREE.BoxGeometry(9.2, 0.29, 9.2), new THREE.MeshStandardMaterial({ color: '#4b2d1a' }));
    frame.position.y = -0.155;
    scene.add(frame);
    for (let s = 0; s < 64; s++) {
      const f = s % 8, r = s >> 3;
      const tile = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshStandardMaterial({ color: (f + r) % 2 ? light : dark, roughness: 0.6 }));
      tile.rotation.x = -Math.PI / 2;
      tile.position.copy(this.world(f + 0.5, r + 0.5, 0));
      tile.receiveShadow = true;
      scene.add(tile);
    }
    this.ambient = new THREE.HemisphereLight('#ffffff', '#887766', 1.6);
    scene.add(this.ambient);
    this.lamp = new THREE.DirectionalLight('#fff2dd', 1.8);
    this.lamp.position.set(5, 11, -4);
    this.lamp.castShadow = true;
    this.lamp.shadow.mapSize.set(1024, 1024);
    this.lamp.shadow.radius = 6;
    Object.assign(this.lamp.shadow.camera, { left: -8, right: 8, top: 8, bottom: -8 });
    scene.add(this.lamp);
    this.materials = [white, black].map((color) => new THREE.MeshStandardMaterial({ color, roughness: 0.45 }));
    this.hand = new THREE.Mesh(new THREE.CapsuleGeometry(0.75, 7, 6, 12), new THREE.MeshStandardMaterial({ color: '#c58f6d' }));
    this.hand.castShadow = true;
    this.hand.visible = false;
    scene.add(this.hand);
    this.pieces = new Map();

    const a = (azimuth * Math.PI) / 180, e = (elevation * Math.PI) / 180;
    this.camera = new THREE.PerspectiveCamera(fov, width / height, 0.1, 100);
    this.camera.position.set(Math.sin(a) * Math.cos(e) * distance, Math.sin(e) * distance, Math.cos(a) * Math.cos(e) * distance);
    this.camera.lookAt(0, 0, 0);
    this.camera.updateMatrixWorld();
  }

  /** A hand-held phone: slow sway plus tremor, `shake` pixels wide. */
  #sway() {
    const t = this.ticks++, { width, height } = this.canvas, { shake, random } = this;
    const at = (a, b) => shake * (Math.sin(t * a + b) * 0.7 + (random() - 0.5) * 0.6);
    this.camera.setViewOffset(width, height, at(0.21, 0), at(0.17, 2), width, height);
    this.camera.rotation.z = (this.tilt ??= this.camera.rotation.z) + at(0.13, 1) * 0.0015;
  }

  corners() {
    return [[0, 0], [8, 0], [8, 8], [0, 8]].map(([x, y]) => {
      const v = this.world(x, y).project(this.camera);
      return [((v.x + 1) / 2) * this.canvas.width, ((1 - v.y) / 2) * this.canvas.height];
    });
  }

  set(fen) {
    for (const m of this.pieces.values()) this.scene.remove(m);
    this.pieces.clear();
    placement(fen).forEach((p, s) => p >= 0 && this.#add(s, p));
  }

  #add(s, p) {
    const type = 'prnbqk'[p % 6];
    const points = PROFILE[type].map(([r, z]) => new THREE.Vector2(r, z));
    const mesh = new THREE.Mesh(new THREE.LatheGeometry(points, 20), this.materials[p < 6 ? 0 : 1]);
    mesh.castShadow = mesh.receiveShadow = true;
    // Nobody places pieces dead centre.
    const j = () => (this.random() - 0.5) * 0.22;
    mesh.position.copy(this.world((s % 8) + 0.5 + j(), (s >> 3) + 0.5 + j()));
    mesh.userData.piece = p;
    this.scene.add(mesh);
    this.pieces.set(s, mesh);
  }

  /** Changes the board to `fen`, moving only the pieces that differ. */
  update(fen) {
    placement(fen).forEach((p, s) => {
      const mesh = this.pieces.get(s);
      if (mesh && mesh.userData.piece !== p) { this.scene.remove(mesh); this.pieces.delete(s); }
      if (p >= 0 && !this.pieces.has(s)) this.#add(s, p);
    });
  }

  /** Steps of one move: the hand comes in, the board changes, the hand leaves. */
  *play(square, fen, side) {
    const f = square.charCodeAt(0) - 97 + 0.5, r = +square[1] - 0.5;
    const back = side === 'w' ? -1 : 1;
    for (const reach of [4, 0, 0.1, 5]) {
      this.hand.visible = true;
      this.hand.position.copy(this.world(f, r + back * (reach + 3.6), 2.2));
      this.hand.rotation.set(Math.PI / 2 - back * 0.25, 0, 0);
      if (reach === 0.1) this.update(fen);
      yield this.render();
    }
    this.hand.visible = false;
  }

  /** Pass still = true to skip drawing the scene again when nothing in it has moved. */
  render(still = false) {
    const { canvas: { width, height }, ctx, random, noise } = this;
    if (this.shake) this.#sway();
    if (!still || this.shake || !this.clean) {
      this.ambient.intensity = Math.min(1.9, Math.max(1.3, this.ambient.intensity + (random() - 0.5) * 0.06));
      this.renderer.render(this.scene, this.camera);
      ctx.drawImage(this.renderer.domElement, 0, 0);
      this.clean = ctx.getImageData(0, 0, width, height);
    }
    // A phone's automatic exposure wanders.
    const gain = 1 + this.exposure * Math.sin(this.ticks * 0.3 + (this.shake ? 0 : this.ticks++ * 0.3));
    // shadow: 0..1, a soft shadow (someone leaning in) lying over part of the picture.
    const dim = this.shadow ? (x, y) => 1 - 0.45 * this.shadow / (1 + Math.exp((x + y * 0.5 - width * 0.62) / (width * 0.05))) : null;
    const image = new ImageData(new Uint8ClampedArray(this.clean.data), width, height);
    if (dim) {
      for (let y = 0, i = 0; y < height; y++) for (let x = 0; x < width; x++, i += 4) {
        const k = dim(x, y);
        for (let c = 0; c < 3; c++) image.data[i + c] *= k;
      }
    }
    for (let i = 0; i < image.data.length; i++) if (i % 4 < 3) image.data[i] = image.data[i] * gain + (random() + random() - 1) * noise * 2;
    ctx.putImageData(image, 0, 0);
    return image.data;
  }
}
