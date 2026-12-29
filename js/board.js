// The on-screen board: shows the position and the coach's arrow, and takes moves by tap.

const NAMES = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
const SVG = 'http://www.w3.org/2000/svg';

export class BoardView {
  #selected = null;

  /** @param onMove called with (from, to) for a legal move tapped by the player */
  constructor(root, onMove) {
    this.root = root;
    this.onMove = onMove;
    this.squares = new Map();
    this.arrow = document.createElementNS(SVG, 'svg');
    this.arrow.setAttribute('viewBox', '0 0 8 8');
    this.arrow.setAttribute('aria-hidden', 'true');
    this.setSide('w');
  }

  setSide(side) {
    this.side = side;
    this.squares.clear();
    this.root.replaceChildren();
    for (let i = 0; i < 64; i++) {
      const f = side === 'w' ? i % 8 : 7 - (i % 8);
      const r = side === 'w' ? 7 - (i >> 3) : i >> 3;
      const name = 'abcdefgh'[f] + (r + 1);
      const cell = document.createElement('button');
      cell.type = 'button';
      cell.className = `sq ${(f + r) % 2 ? 'pale' : 'deep'}`;
      if (i % 8 === 0) cell.dataset.rank = r + 1;
      if (i >= 56) cell.dataset.file = name[0];
      cell.addEventListener('click', () => this.#tap(name));
      this.squares.set(name, cell);
      this.root.append(cell);
    }
    this.root.append(this.arrow);
  }

  show(chess, last) {
    this.chess = chess;
    this.#selected = null;
    for (const [name, cell] of this.squares) {
      const piece = chess.get(name);
      const label = piece ? `${piece.color === 'w' ? 'white' : 'black'} ${NAMES[piece.type]}` : 'empty';
      cell.setAttribute('aria-label', `${name}, ${label}`);
      cell.classList.toggle('last', !!last && (name === last.from || name === last.to));
      cell.replaceChildren();
      if (piece) {
        const el = document.createElement('span');
        el.className = `pc ${label}`;
        cell.append(el);
      }
    }
    this.#mark();
  }

  /** Draws the coach's arrow, or clears it when called without squares. */
  point(from, to) {
    this.arrow.replaceChildren();
    if (!from) return;
    const at = (name) => {
      const f = name.charCodeAt(0) - 97, r = +name[1] - 1;
      return this.side === 'w' ? [f + 0.5, 7.5 - r] : [7.5 - f, r + 0.5];
    };
    const [x1, y1] = at(from), [x2, y2] = at(to);
    const d = Math.hypot(x2 - x1, y2 - y1), ux = (x2 - x1) / d, uy = (y2 - y1) / d;
    const p = (along, across) => `${x1 + ux * along - uy * across},${y1 + uy * along + ux * across}`;
    const neck = d - 0.42;
    const shape = document.createElementNS(SVG, 'polygon');
    shape.setAttribute('points', [p(0.2, -0.1), p(neck, -0.1), p(neck, -0.27), p(d + 0.05, 0), p(neck, 0.27), p(neck, 0.1), p(0.2, 0.1)].join(' '));
    this.arrow.append(shape);
  }

  #tap(name) {
    if (!this.chess) return;
    const from = this.#selected;
    this.#selected = null;
    if (from && from !== name && this.chess.moves({ square: from, verbose: true }).some((m) => m.to === name)) {
      this.#mark();
      this.onMove(from, name);
      return;
    }
    if (from !== name && this.chess.get(name)?.color === this.chess.turn()) this.#selected = name;
    this.#mark();
  }

  #mark() {
    const targets = this.#selected
      ? new Set(this.chess.moves({ square: this.#selected, verbose: true }).map((m) => m.to)) : new Set();
    for (const [name, cell] of this.squares) {
      cell.classList.toggle('picked', name === this.#selected);
      cell.classList.toggle('target', targets.has(name));
    }
  }
}
