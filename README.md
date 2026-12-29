# Chess practice coach

Point your phone at a real chess board. The site follows every move through the camera and shows you the best one, big enough to read from across the table. After each of your moves it tells you how good it was.

Everything runs in the phone's browser. No server, no account, and no picture ever leaves the phone.

It is made for practice games where your opponent knows the coach is on. Using an engine secretly against someone is cheating.

## Playing

1. Set up the pieces in the starting position, and stand the phone where it sees the whole board from above at an angle. A side view, about 45° or steeper, works well. A stand is best. A little sway or a bump is fine, but the board must stay in the picture.
2. Choose your colour and tap **Start with camera**.
3. Drag the four dots to the corners of the 64 squares, check that White and Black are at the right ends, and tap **Start watching**.
4. Play. Take your hand away after each move so the camera can see the board.

You can also enter a move on the screen first and then make it on the real board. If a move is read wrong, tap **Undo move**, or tap the right move on the screen. You can also take a move back on the real board and the site will notice. When castling, move the king first.

## Putting it online

The camera only works on an `https` address. GitHub Pages gives you one for free: in this repository open **Settings → Pages**, choose **Deploy from a branch**, then `main` and `/ (root)`.

To run it on a computer: `npm start`, then open http://localhost:8080.

## How it follows the game

It never tries to recognise pieces, which is unreliable from photos. It always knows the position, so for each legal move it predicts which pixels should change, including tall pieces that lean over other squares, and picks the move that fits what the camera saw. When two moves fit equally well it asks. Every frame is first lined up with the last known picture, so a swaying phone does not look like moving pieces. The code is in `js/tracker.js` and `js/steady.js`.

## Tests

```
npm install
npx playwright install chromium
npm test
```

The tests play whole games on a simulated 3D board seen from several angles. They are no substitute for a real board, real light and a real phone.

## Licence

GPL-3.0-or-later, because it includes Stockfish.

| Part | From | Licence |
| --- | --- | --- |
| Engine | [Stockfish.js 19.0.2](https://github.com/nmrugg/stockfish.js), lite single-threaded build | GPL-3.0 |
| Rules | [chess.js 1.4.0](https://github.com/jhlywa/chess.js) | BSD-2-Clause |
| Pieces | Colin M.L. Burnett's set, from [chessground](https://github.com/lichess-org/chessground) | GPL-3.0-or-later |
| Typeface | [Archivo](https://github.com/Omnibus-Type/Archivo) | OFL-1.1 |
