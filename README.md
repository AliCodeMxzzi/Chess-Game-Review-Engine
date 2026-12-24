# Free Chess Game Review

A free chess game review that runs entirely in your browser. Paste a game from chess.com, Lichess or anywhere else, and Stockfish 19 grades every move, explains what went wrong and shows what you should have played. There is no account, server or API key, and your games are analyzed on your own computer.

**[Try the live demo](https://alicodemxzzi.github.io/Chess-Game-Review-Engine/chess-game-review.html)**

![Reviewing Paul Morphy's Opera Game](docs/screenshot.jpg)

*Morphy's Opera Game (1858): the app marks his queen sacrifice 16.Qb8+ as brilliant.*

## Features

- **Move grades:** nine classes, from Brilliant and Great to Mistake, Miss and Blunder
- **Accuracy score** for each player, plus error counts and the game's key moments
- **Coach-style feedback:** the engine's best move, its top three lines and the winning chances each move lost
- **Interactive board:** best-move arrows, evaluation bar, clickable evaluation graph and board flip
- **Flexible import:** full PGNs or bare move lists, with comments, variations, clock times and custom starting positions
- **Quick navigation:** arrow keys, or jump between key moves
- **Responsive layout** for desktop and mobile

## Run it

The quickest way is the [live demo](https://alicodemxzzi.github.io/Chess-Game-Review-Engine/chess-game-review.html). To run your own copy, there is nothing to install or build, but the page has to be served over HTTP rather than opened as a file. With Python installed, run this in the project folder:

```bash
python -m http.server 8080
```

Then open <http://localhost:8080/chess-game-review.html>, paste a game and click **Analyze Game**.

You need an internet connection because the libraries, engine and piece images load from public CDNs. On my computer, analysis took about 4 to 8 seconds per position, so a 40-move game takes roughly 5 to 10 minutes. You can stop at any time and keep the moves analyzed so far.

## How it works

1. **Parse.** The PGN is read and every move is checked against the rules with chess.js. Illegal moves are reported with their move number.
2. **Analyze.** Stockfish 19 lite runs as WebAssembly in a Web Worker, so the page stays responsive. Each position is searched to depth 16 or 18, depending on your processor, keeping the top three lines.
3. **Grade.** Engine scores are converted to winning chances, and each move is graded by how much it gave away. The same slip therefore matters less in a position that is already decided.

| Grade | When it is given |
|---|---|
| Brilliant | A sound piece sacrifice |
| Great | The only good move in the position |
| Best | The engine's first choice, or checkmate |
| Excellent | Loses less than 2 percentage points of winning chances |
| Good | Loses 2 to 5 points |
| Inaccuracy | Loses 5 to 10 points |
| Mistake | Loses 10 to 20 points |
| Blunder | Loses 20 points or more |
| Miss | Lets a forced mate slip, or fails to punish the opponent's error |

The cut-offs follow the expected-points table published by chess.com, and accuracy uses the formula published by Lichess. Brilliant, Great and Miss use my own rules, so they will not always match other sites.

## Testing

| Check | Result |
|---|---|
| Random games replayed and compared with python-chess | 300 of 300 matched (46,724 moves) |
| Games containing an illegal move | 300 of 300 rejected |
| Full-size Stockfish 19's best move in the app's top three lines | 68 of 71 positions |
| Severity within one level of full-size Stockfish 19 | 68 of 70 moves |

The last two rows come from two games: the Opera Game (1858) and Deep Blue vs. Kasparov, game 6 (1997). The full-size engine searched to depth 16. These checks were run separately, so the repository has no automated test suite.

## Limitations

- Only standard chess is supported, not Chess960 or other variants.
- There is no opening book, so book moves are graded like any others.
- The lite engine is smaller than full Stockfish, so borderline grades can differ.

## Project structure

```
├── chess-game-review.html   page layout and sample game
├── chess-game-review.css    dark theme and responsive layout
├── chess-game-review.js     PGN parsing, engine control, grading and interface
└── docs/screenshot.jpg
```

## Built with

Vanilla JavaScript, HTML and CSS, with [chess.js](https://github.com/jhlywa/chess.js), [chessboard.js](https://chessboardjs.com/), jQuery and [Stockfish.js](https://github.com/nmrugg/stockfish.js) (GPLv3). Piece images are the cburnett set, served by Lichess. These are loaded from CDNs and are not included in this repository.

This project is not affiliated with chess.com, Lichess or Stockfish.

## License

Released under the [MIT License](LICENSE). The libraries, engine and piece images keep their own licenses.

## Author

**Ali Moazzami** · [LinkedIn](https://linkedin.com/in/alimo04) · [GitHub](https://github.com/AliCodeMxzzi)
