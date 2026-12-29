// Stockfish in a worker. Only one search runs at a time; asking again replaces the last one.

const WORKER = new URL('../vendor/stockfish/stockfish-19-lite-single.js', import.meta.url);

export class Engine {
  #worker = null;
  #job = null;      // the search running now
  #next = null;     // the search to run once it stops
  #ready = false;

  constructor({ moveTime = 1500, onError } = {}) {
    this.moveTime = moveTime;
    this.#worker = new Worker(WORKER);
    this.#worker.onerror = (e) => onError?.(e.message);
    this.#worker.onmessage = (e) => this.#read(String(e.data));
    this.#send('uci');
    this.#send('isready');
  }

  /**
   * Resolves to { best, line, score } with moves in UCI form and the score in centipawns
   * for the side to move (mate counts as about 10000), or null if replaced by a newer call.
   */
  analyse(fen) {
    this.#next?.resolve(null);
    return new Promise((resolve) => {
      this.#next = { fen, resolve, line: [], score: 0 };
      if (this.#job) this.#send('stop');
      else this.#start();
    });
  }

  cancel() {
    this.#next?.resolve(null);
    this.#next = null;
    if (this.#job) { this.#job.dropped = true; this.#send('stop'); }
  }

  #start() {
    if (!this.#ready || !this.#next) return;
    this.#job = this.#next;
    this.#next = null;
    this.#send(`position fen ${this.#job.fen}`);
    this.#send(`go movetime ${this.moveTime}`);
  }

  #read(text) {
    if (text === 'readyok') { this.#ready = true; this.#start(); return; }
    const job = this.#job;
    if (!job) return;
    if (text.startsWith('info') && !/ (upper|lower)bound /.test(text)) {
      const score = text.match(/ score (cp|mate) (-?\d+)/);
      const line = text.match(/ pv (.+)$/);
      if (!score || !line) return;
      const n = Number(score[2]);
      job.score = score[1] === 'cp' ? n : n > 0 ? 10000 - n : -10000 - n;
      job.line = line[1].trim().split(' ');
    } else if (text.startsWith('bestmove')) {
      const best = text.split(' ')[1];
      this.#job = null;
      job.resolve(this.#next || job.dropped || best === '(none)' ? null : { best, line: job.line, score: job.score });
      this.#start();
    }
  }

  #send(command) { this.#worker.postMessage(command); }
}
