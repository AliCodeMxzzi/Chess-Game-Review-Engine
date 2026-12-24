import { Chess } from 'https://cdn.jsdelivr.net/npm/chess.js@0.13.4/+esm';

// Engines are tried in order. Stockfish 19 lite is a single-threaded WebAssembly build, so it
// needs no special server headers. Stockfish 10 (plain JS, much slower) is only a fallback.
const ENGINES = [
  {
    name: 'Stockfish 19 lite',
    js: 'https://unpkg.com/stockfish@19.0.2/bin/stockfish-19-lite-single.js',
    wasm: 'https://unpkg.com/stockfish@19.0.2/bin/stockfish-19-lite-single.wasm',
  },
  { name: 'Stockfish 10', js: 'https://cdn.jsdelivr.net/npm/stockfish.js@10.0.2/stockfish.js' },
];
const MATE_SCORE = 99999;
const ANALYSIS_DEPTH = (navigator.hardwareConcurrency || 2) > 4 ? 18 : 16;
const KEY_QUALITIES = new Set(['brilliant', 'great', 'blunder', 'mistake', 'miss', 'inaccuracy']);

  const QUALITIES = {
    brilliant:  { symbol: '!!', label: 'Brilliant',  color: 'var(--brilliant)' },
    great:      { symbol: '!',  label: 'Great',      color: 'var(--great)' },
    best:       { symbol: '★',  label: 'Best',       color: 'var(--best)' },
    excellent:  { symbol: '✓✓', label: 'Excellent',  color: 'var(--excellent)' },
    good:       { symbol: '✓',  label: 'Good',       color: 'var(--good)' },
    inaccuracy: { symbol: '?!', label: 'Inaccuracy', color: 'var(--inaccuracy)' },
    mistake:    { symbol: '?',  label: 'Mistake',    color: 'var(--mistake)' },
    blunder:    { symbol: '??', label: 'Blunder',    color: 'var(--blunder)' },
    miss:       { symbol: '○',  label: 'Miss',       color: 'var(--miss)' },
  };

  let board = null;
  let worker = null;
  let stockfishReady = false;
  let analyzing = false;
  let stopRequested = false;

  let engineName = '';

  let game = null;
  let fens = [];
  let moves = [];
  let headers = {};
  let currentPly = 0;
  let positionAnalysis = [];
  let moveAnalysis = [];

  const $ = (id) => document.getElementById(id);

  function initBoard() {
    if (typeof Chessboard !== 'function') {
      throw new Error('Chessboard failed to load. Check your network connection and refresh.');
    }
    board = Chessboard('board', {
      position: 'start',
      draggable: false,
      pieceTheme: 'https://lichess1.org/assets/piece/cburnett/{piece}.svg',
    });
    if (!board) {
      throw new Error('Failed to initialize the chess board.');
    }
    window.addEventListener('resize', () => {
      if (!board) return;
      board.resize();
      drawBestMoveArrow();
      drawBoardClassification();
      drawEvalGraph();
    });
  }

  function uciToSan(fen, uciMove) {
    if (!uciMove || uciMove === '(none)') return '';
    try {
      const tmp = new Chess(fen);
      const move = tmp.move({
        from: uciMove.slice(0, 2),
        to: uciMove.slice(2, 4),
        promotion: uciMove[4] || undefined,
      });
      return move ? move.san : uciMove;
    } catch {
      return uciMove;
    }
  }

  function normalizeEvalWhitePOV(rawEval, turn) {
    return turn === 'b' ? -rawEval : rawEval;
  }

  function formatMate(mateWhitePOV) {
    return (mateWhitePOV < 0 ? '-M' : 'M') + Math.abs(mateWhitePOV);
  }

  function formatEvalWhitePOV(cpWhite, isMate, mateInSTM, turn) {
    if (isMate && mateInSTM != null) {
      if (mateInSTM === 0) return '#'; // checkmate is on the board
      return formatMate(turn === 'w' ? mateInSTM : -mateInSTM);
    }
    const pawns = cpWhite / 100;
    return (pawns >= 0 ? '+' : '') + pawns.toFixed(1);
  }

  function formatEvalShort(cp, isMate, mateIn, turn) {
    if (isMate && mateIn != null && turn) {
      return formatEvalWhitePOV(cp, true, mateIn, turn);
    }
    const pawns = cp / 100;
    return (pawns >= 0 ? '+' : '') + pawns.toFixed(1);
  }

  function winChance(cpFromMoversPOV) {
    return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cpFromMoversPOV)) - 1);
  }

  // Lichess move-accuracy curve: 100% when no winning chances are lost.
  function moveAccuracy(evalBeforeMover, evalAfterMover) {
    const drop = winChance(evalBeforeMover) - winChance(evalAfterMover);
    if (drop <= 0) return 100;
    const raw = 103.1668100711649 * Math.exp(-0.04354415386753951 * drop) - 3.166924740191411;
    return Math.max(0, Math.min(100, raw + 1));
  }

  // Lichess game accuracy: mean of a volatility-weighted average and a harmonic average.
  // winWhite holds White's winning chances for every position, including the first.
  function gameAccuracy(entries, winWhite) {
    if (!entries.length) return null;
    const size = Math.min(winWhite.length, Math.max(2, Math.min(8, Math.floor((winWhite.length - 1) / 10))));
    const weightAt = (moveIdx) => {
      const start = Math.max(0, moveIdx - (size - 2));
      const win = winWhite.slice(start, start + size);
      const mean = win.reduce((a, b) => a + b, 0) / win.length;
      const sd = Math.sqrt(win.reduce((a, b) => a + (b - mean) ** 2, 0) / win.length);
      return Math.max(0.5, Math.min(12, sd));
    };
    let sum = 0, weights = 0, inverse = 0;
    for (const { index, accuracy } of entries) {
      const w = weightAt(index);
      sum += w * accuracy;
      weights += w;
      inverse += 1 / Math.max(1, accuracy);
    }
    return (sum / weights + entries.length / inverse) / 2;
  }

  const PIECE_VALUES = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

  function gainOf(move) {
    let v = move.captured ? PIECE_VALUES[move.captured] : 0;
    if (move.promotion) v += PIECE_VALUES[move.promotion] - 1;
    return v;
  }

  // Most material the side to move can win by a sequence of captures on one square.
  function exchangeGain(chess, square) {
    const captures = chess.moves({ verbose: true })
      .filter((m) => m.captured && m.to === square)
      .sort((x, y) => PIECE_VALUES[x.piece] - PIECE_VALUES[y.piece]);
    if (!captures.length) return 0;
    const m = captures[0];
    chess.move(m);
    const gain = gainOf(m) - exchangeGain(chess, square);
    chess.undo();
    return Math.max(0, gain);
  }

  // Most the side to move can win by capturing a piece. If square is given, only on that square.
  function bestPieceWin(fen, square) {
    const chess = new Chess(fen);
    let best = 0;
    for (const m of chess.moves({ verbose: true })) {
      if (!m.captured || m.captured === 'p' || (square && m.to !== square)) continue;
      chess.move(m);
      best = Math.max(best, gainOf(m) - exchangeGain(chess, m.to));
      chess.undo();
    }
    return best;
  }

  // True when the move itself offers a piece (2+ points net): either the moved piece can be taken,
  // or the move newly exposes another one. Pieces that were already hanging do not count.
  function isSacrifice(move, fenBefore, fenAfter) {
    if (bestPieceWin(fenAfter, move.to) - gainOf(move) >= 2) return true;
    const parts = fenBefore.split(' ');
    parts[1] = parts[1] === 'w' ? 'b' : 'w'; // same position with the opponent to move
    parts[3] = '-';
    const alreadyHanging = bestPieceWin(parts.join(' '));
    return bestPieceWin(fenAfter) - gainOf(move) - alreadyHanging >= 2;
  }

  // Grades a move by how many winning-chance points (0-100) it gives up, so the same
  // centipawn loss matters less in a position that is already decided.
  // Cut-offs follow chess.com's published expected-points table: 2 / 5 / 10 / 20.
  function classifyMove(c) {
    if (c.isCheckmate) return 'best';

    const drop = Math.max(0, c.winBefore - c.winAfter);
    if (c.isBest || drop < 2) {
      const soundSacrifice = c.sacrifice && c.winAfter >= 45 && (c.winSecond == null || c.winSecond < 90);
      if (soundSacrifice && c.legalMoves > 1) return 'brilliant';
    }
    if (c.isBest) {
      const onlyGoodMove = c.legalMoves > 1 && c.winSecond != null && c.winBefore - c.winSecond >= 10;
      return onlyGoodMove && !c.isRecapture && c.winBefore >= 30 ? 'great' : 'best';
    }

    const lostMate = c.hadMate && !c.keepsMate && drop >= 5;
    const unpunished = c.opponentDrop >= 10 && drop >= 10 && c.winBefore >= 60 && c.winAfter >= 40;
    if (lostMate && c.winAfter >= 40) return 'miss';
    if (unpunished) return 'miss';

    if (drop < 2) return 'excellent';
    if (drop < 5) return 'good';
    if (drop < 10) return 'inaccuracy';
    if (drop < 20) return 'mistake';
    return 'blunder';
  }

  function makeBadge(quality) {
    const q = QUALITIES[quality] || QUALITIES.good;
    return `<span class="badge" style="background-color:${q.color}">${q.symbol} ${q.label}</span>`;
  }

  function makeGlyph(quality) {
    if (!quality || !QUALITIES[quality]) return '<span class="move-glyph move-glyph-empty"></span>';
    const q = QUALITIES[quality];
    return `<span class="move-glyph move-glyph-${quality}" style="background-color:${q.color}" title="${q.label}">${q.symbol}</span>`;
  }

  function getKeyMovePlies() {
    return moveAnalysis
      .map((ma, i) => (ma && KEY_QUALITIES.has(ma.quality) ? i + 1 : null))
      .filter((ply) => ply !== null);
  }

  function navigateKeyMove(direction) {
    const keys = getKeyMovePlies();
    if (!keys.length) return;
    if (direction === 1) {
      const next = keys.find((ply) => ply > currentPly);
      goToPly(next ?? keys[0]);
      return;
    }
    const prevKeys = keys.filter((ply) => ply < currentPly);
    goToPly(prevKeys.length ? prevKeys[prevKeys.length - 1] : keys[keys.length - 1]);
  }

  function updateKeyMoveButtons() {
    const keys = getKeyMovePlies();
    const hasKeys = keys.length > 0;
    $('prevKeyBtn').disabled = !hasKeys;
    $('nextKeyBtn').disabled = !hasKeys;
  }

  function extractHeaders(text) {
    const headers = {};
    const re = /\[(\w+)\s+"([^"]*)"\]/g;
    let m;
    while ((m = re.exec(text)) !== null) headers[m[1]] = m[2];
    return headers;
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
  }

  // Keep only the first game when several are pasted together.
  function firstGameOnly(text) {
    const lines = text.split(/\r?\n/);
    let seenMoves = false;
    let inComment = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      const isTag = !inComment && /^\[\w+\s+"/.test(line);
      if (isTag && seenMoves) return lines.slice(0, i).join('\n').trim();
      if (!isTag && line) seenMoves = true;
      for (const ch of line) {
        if (ch === '{') inComment = true;
        else if (ch === '}') inComment = false;
      }
    }
    return text;
  }

  function movetextTokens(text) {
    let body = text
      .replace(/^\s*\[\w+\s+"[^\n]*\]\s*$/gm, ' ')
      .replace(/\{[^}]*\}/g, ' ')
      .replace(/;[^\n]*/g, ' ');
    for (let prev = null; prev !== body;) {
      prev = body;
      body = body.replace(/\([^()]*\)/g, ' ');
    }
    return body
      .replace(/\$\d+/g, ' ')
      .replace(/\be\.?p\.?(?=\s|$)/g, ' ')
      .replace(/(^|\s)(1-0|0-1|1\/2-1\/2|\*)(?=\s|$)/g, ' ')
      .replace(/\d+\s*\.+/g, ' ')
      .split(/\s+/)
      .map((t) => t.replace(/[!?]+$/, '').replace(/^[0Oo]-[0Oo]-[0Oo]/, 'O-O-O').replace(/^[0Oo]-[0Oo](?!-)/, 'O-O'))
      .filter((t) => t && !/^\d+$/.test(t));
  }

  // Well-formed, one king each, and the side that just moved is not still in check.
  function isLegalStart(fen) {
    if (!new Chess().validate_fen(fen).valid) return false;
    const parts = fen.split(' ');
    if ((parts[0].match(/K/g) || []).length !== 1 || (parts[0].match(/k/g) || []).length !== 1) return false;
    if (/[pP]/.test(parts[0].split('/')[0] + parts[0].split('/')[7])) return false;
    parts[1] = parts[1] === 'w' ? 'b' : 'w';
    parts[3] = '-';
    return !new Chess(parts.join(' ')).in_check();
  }

  function parsePGN(pgnText) {
    const text = firstGameOnly(pgnText.trim());
    if (!text) throw new Error('PGN is empty');

    const hdrs = extractHeaders(text);
    if (hdrs.Variant && !/^(standard|chess|from position)$/i.test(hdrs.Variant)) {
      throw new Error(`${hdrs.Variant} games are not supported, only standard chess`);
    }
    const startFen = hdrs.FEN || new Chess().fen();
    if (hdrs.FEN && !isLegalStart(hdrs.FEN)) {
      throw new Error('The starting position (FEN) in this PGN is not valid');
    }

    const replay = new Chess(startFen);
    const fenList = [replay.fen()];
    for (const token of movetextTokens(text)) {
      const [, turn, , , , num] = replay.fen().split(' ');
      const mv = replay.move(token, { sloppy: true });
      if (!mv) {
        throw new Error(`Invalid move at move ${num}${turn === 'w' ? '.' : '...'} ${token}`);
      }
      fenList.push(replay.fen());
    }
    return { headers: hdrs, fens: fenList, moves: replay.history({ verbose: true }), game: replay };
  }

  // "12." or "12..." for the move at this index, also for games that start from a custom position.
  function moveNumberLabel(index) {
    const [, turn, , , , num] = fens[index].split(' ');
    return turn === 'w' ? `${num}.` : `${num}...`;
  }

  function updatePgnMeta() {
    const meta = $('pgnMeta');
    try {
      const parsed = parsePGN($('pgnInput').value);
      const h = parsed.headers;
      meta.innerHTML = [
        h.White && `<span><strong>White:</strong> ${escapeHtml(h.White)}${h.WhiteElo ? ' (' + escapeHtml(h.WhiteElo) + ')' : ''}</span>`,
        h.Black && `<span><strong>Black:</strong> ${escapeHtml(h.Black)}${h.BlackElo ? ' (' + escapeHtml(h.BlackElo) + ')' : ''}</span>`,
        h.Date && `<span><strong>Date:</strong> ${escapeHtml(h.Date)}</span>`,
        h.Event && `<span><strong>Event:</strong> ${escapeHtml(h.Event)}</span>`,
        h.Result && `<span><strong>Result:</strong> ${escapeHtml(h.Result)}</span>`,
      ].filter(Boolean).join('');
      $('pgnError').textContent = '';
    } catch (e) {
      meta.innerHTML = '';
    }
  }

  function loadGameFromPGN() {
    const parsed = parsePGN($('pgnInput').value);
    if (!parsed.moves.length) throw new Error('No moves found in this PGN');
    headers = parsed.headers;
    fens = parsed.fens;
    moves = parsed.moves;
    game = parsed.game;
    currentPly = 0;
    positionAnalysis = new Array(fens.length).fill(null);
    moveAnalysis = new Array(moves.length).fill(null);

    $('whiteName').textContent = headers.White || 'White';
    $('blackName').textContent = headers.Black || 'Black';
    $('whiteAccuracy').textContent = '—';
    $('blackAccuracy').textContent = '—';

    goToPly(0);
    renderMoveList();
    clearSummary();
    $('detailPanel').innerHTML = '<p class="placeholder-text">Select a move to see analysis details</p>';
    drawEvalGraph();
  }

  function goToPly(ply) {
    if (!board) return;
    currentPly = Math.max(0, Math.min(ply, fens.length - 1));
    board.position(fens[currentPly]);
    highlightMove();
    updateMoveInfo();
    updateEvalBar();
    drawBestMoveArrow();
    drawBoardClassification();
    updateDetailPanel();
    highlightActiveMove();
    drawEvalGraph();
    if (!analyzing) {
      $('prevBtn').disabled = currentPly <= 0;
      $('nextBtn').disabled = currentPly >= fens.length - 1;
    }
    updateKeyMoveButtons();
  }

  function highlightMove() {
    document.querySelectorAll('#board .square-55d63').forEach(el => {
      el.classList.remove('square-highlight-from', 'square-highlight-to');
    });
    if (currentPly === 0) return;
    const m = moves[currentPly - 1];
    const fromEl = document.querySelector(`#board .square-${m.from}`);
    const toEl = document.querySelector(`#board .square-${m.to}`);
    if (fromEl) fromEl.classList.add('square-highlight-from');
    if (toEl) toEl.classList.add('square-highlight-to');
  }

  function updateMoveInfo() {
    const info = $('moveInfo');
    if (!moves.length) {
      info.innerHTML = '<span class="placeholder-text">Load a game to begin</span>';
      return;
    }
    if (currentPly === 0) {
      info.innerHTML = `<strong>Start position</strong> · ${fens[0].split(' ')[1] === 'w' ? 'White' : 'Black'} to move`;
      return;
    }
    const m = moves[currentPly - 1];
    const pos = new Chess(fens[currentPly]);
    let status = `${pos.turn() === 'w' ? 'White' : 'Black'} to move`;
    if (pos.in_checkmate()) status = 'Checkmate';
    else if (pos.in_stalemate()) status = 'Stalemate';
    else if (currentPly === fens.length - 1) status = 'End of game';
    info.innerHTML = `<strong>Move: ${moveNumberLabel(currentPly - 1)} ${m.san}</strong> · ${status}`;
  }

  function updateEvalBar() {
    const analysis = positionAnalysis[currentPly];
    let whitePct = 50;

    if (analysis && analysis.lines && analysis.lines[1]) {
      const line = analysis.lines[1];
      const tmp = new Chess(fens[currentPly]);
      const turn = tmp.turn();

      if (line.isMate) {
        whitePct = normalizeEvalWhitePOV(line.eval, turn) > 0 ? 100 : 0;
        $('evalLabel').textContent = formatEvalWhitePOV(0, true, line.mateIn, turn);
      } else {
        const evalWhite = normalizeEvalWhitePOV(line.eval, turn);
        whitePct = Math.max(3, Math.min(97, winChance(evalWhite)));
        $('evalLabel').textContent = formatEvalWhitePOV(evalWhite, false, null, turn);
      }
    } else {
      $('evalLabel').textContent = '0.0';
    }

    $('evalBarBlack').style.height = (100 - whitePct) + '%';
    $('evalBarWhite').style.height = whitePct + '%';
  }

  function squareToPixel(square, orientation) {
    const container = $('boardContainer');
    const rect = container.getBoundingClientRect();
    const size = rect.width / 8;
    const file = square.charCodeAt(0) - 97;
    const rank = parseInt(square[1], 10) - 1;
    let col, row;
    if (orientation === 'white') {
      col = file;
      row = 7 - rank;
    } else {
      col = 7 - file;
      row = rank;
    }
    return { x: col * size + size / 2, y: row * size + size / 2, size };
  }

  function drawBestMoveArrow() {
    const svg = $('arrowOverlay');
    const container = $('boardContainer');
    const w = container.clientWidth;
    const h = container.clientHeight;
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    svg.innerHTML = '';

    const analysis = positionAnalysis[currentPly];
    if (!analysis || !analysis.bestMove || analysis.bestMove === '(none)') return;

    const orientation = board.orientation();
    const from = analysis.bestMove.slice(0, 2);
    const to = analysis.bestMove.slice(2, 4);
    const fromPt = squareToPixel(from, orientation);
    const toPt = squareToPixel(to, orientation);

    const dx = toPt.x - fromPt.x;
    const dy = toPt.y - fromPt.y;
    const len = Math.sqrt(dx * dx + dy * dy);
    if (len < 1) return;

    const shrink = fromPt.size * 0.18;
    const x1 = fromPt.x + (dx / len) * shrink;
    const y1 = fromPt.y + (dy / len) * shrink;
    const x2 = toPt.x - (dx / len) * shrink;
    const y2 = toPt.y - (dy / len) * shrink;

    const headLen = fromPt.size * 0.28;
    const angle = Math.atan2(dy, dx);
    const ax1 = x2 - headLen * Math.cos(angle - 0.4);
    const ay1 = y2 - headLen * Math.sin(angle - 0.4);
    const ax2 = x2 - headLen * Math.cos(angle + 0.4);
    const ay2 = y2 - headLen * Math.sin(angle + 0.4);

    svg.innerHTML = `
      <line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="rgba(79,152,163,0.85)" stroke-width="${fromPt.size * 0.18}" stroke-linecap="round"/>
      <polygon points="${x2},${y2} ${ax1},${ay1} ${ax2},${ay2}" fill="rgba(79,152,163,0.85)"/>
    `;
  }

  function drawBoardClassification() {
    const overlay = $('boardGlyphOverlay');
    if (!overlay) return;
    overlay.innerHTML = '';
    if (!board || currentPly === 0) return;

    const ma = moveAnalysis[currentPly - 1];
    if (!ma) return;

    const m = moves[currentPly - 1];
    const pt = squareToPixel(m.to, board.orientation());
    const q = QUALITIES[ma.quality];
    const el = document.createElement('div');
    el.className = `board-glyph board-glyph-${ma.quality}`;
    el.style.backgroundColor = q.color;
    el.textContent = q.symbol;
    el.title = q.label;
    el.style.left = `${pt.x + pt.size * 0.22}px`;
    el.style.top = `${pt.y - pt.size * 0.42}px`;
    overlay.appendChild(el);
  }

  function renderMoveList() {
    const list = $('moveList');
    if (!moves.length) {
      list.innerHTML = '<p class="placeholder-text" style="padding:1rem">No moves loaded</p>';
      return;
    }

    list.innerHTML = '';
    let pair = null;
    for (let i = 0; i < moves.length; i++) {
      if (!pair || moves[i].color === 'w') {
        const row = document.createElement('div');
        row.className = 'move-row';

        const num = document.createElement('span');
        num.className = 'move-row-num';
        num.textContent = moveNumberLabel(i);
        row.appendChild(num);

        pair = document.createElement('div');
        pair.className = 'move-pair';
        row.appendChild(pair);
        list.appendChild(row);
      }
      pair.appendChild(createMoveCell(i));
    }

    highlightActiveMove();
    updateKeyMoveButtons();
  }

  function createMoveCell(index) {
    const m = moves[index];
    const ma = moveAnalysis[index];
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `move-cell ${m.color === 'w' ? 'white' : 'black'}`;
    btn.dataset.ply = String(index + 1);
    btn.innerHTML = `${ma ? makeGlyph(ma.quality) : '<span class="move-glyph move-glyph-empty"></span>'}<span class="move-san">${m.san}</span>`;
    btn.addEventListener('click', () => goToPly(index + 1));
    return btn;
  }

  function highlightActiveMove() {
    document.querySelectorAll('.move-cell').forEach((el) => {
      el.classList.toggle('active', parseInt(el.dataset.ply, 10) === currentPly);
    });
    const active = document.querySelector('.move-cell.active');
    if (active) {
      active.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }

  function updateDetailPanel() {
    const panel = $('detailPanel');
    if (currentPly === 0 || !moveAnalysis[currentPly - 1]) {
      if (currentPly > 0 && !moveAnalysis[currentPly - 1]) {
        panel.innerHTML = '<p class="placeholder-text">Move not yet analyzed</p>';
      } else if (currentPly === 0) {
        panel.innerHTML = '<p class="placeholder-text">Select a move to see analysis details</p>';
      }
      return;
    }

    const ma = moveAnalysis[currentPly - 1];
    const m = moves[currentPly - 1];
    const q = QUALITIES[ma.quality];
    const fenBefore = fens[currentPly - 1];
    const posBefore = positionAnalysis[currentPly - 1];
    const gameBefore = new Chess(fenBefore);
    const gameAfter = new Chess(fens[currentPly]);

    const evalBeforeStr = formatEvalShort(ma.evalBeforeWhite, ma.evalBeforeMate, ma.evalBeforeMateIn, gameBefore.turn());
    const evalAfterStr = formatEvalShort(ma.evalAfterWhite, ma.evalAfterMate, ma.evalAfterMateIn, gameAfter.turn());

    let bestAlt = '';
    if (ma.bestMoveUci && ma.bestMoveUci !== ma.playedUci) {
      const bestSan = uciToSan(fenBefore, ma.bestMoveUci);
      const bestEval = posBefore && posBefore.lines && posBefore.lines[1]
        ? formatEvalShort(
            normalizeEvalWhitePOV(posBefore.lines[1].eval, gameBefore.turn()),
            posBefore.lines[1].isMate,
            posBefore.lines[1].mateIn,
            gameBefore.turn()
          )
        : '';
      bestAlt = `<div class="detail-stat"><strong>Best:</strong> ${bestSan} (${bestEval})</div>`;
    }

    const desc = buildMoveDescription(ma, m);
    let linesHtml = '';
    if (posBefore && posBefore.lines) {
      linesHtml = '<div class="engine-lines"><strong style="font-size:0.75rem;color:var(--text-faint)">Engine Lines</strong>';
      for (let i = 1; i <= 3; i++) {
        const line = posBefore.lines[i];
        if (!line || !line.pv || !line.pv.length) continue;
        const tmp = new Chess(fenBefore);
        const sanMoves = [];
        const tmpFen = fenBefore;
        let f = tmpFen;
        for (let j = 0; j < Math.min(4, line.pv.length); j++) {
          sanMoves.push(uciToSan(f, line.pv[j]));
          const t = new Chess(f);
          t.move({ from: line.pv[j].slice(0, 2), to: line.pv[j].slice(2, 4), promotion: line.pv[j][4] || undefined });
          f = t.fen();
        }
        const turnBefore = new Chess(fenBefore).turn();
        const ev = normalizeEvalWhitePOV(line.eval, turnBefore);
        linesHtml += `<div class="engine-line">Line ${i}: ${sanMoves.join(' ')} ${formatEvalShort(ev, line.isMate, line.mateIn, turnBefore)}</div>`;
      }
      linesHtml += '</div>';
    }

    panel.innerHTML = `
      <div class="detail-badge" style="background-color:${q.color}">${q.symbol} ${q.label}</div>
      <div class="detail-stat"><strong>Win chance lost:</strong> ${ma.winLoss.toFixed(1)}%${ma.cpLoss == null ? '' : ` (${ma.cpLoss}cp)`}</div>
      <div class="detail-stat"><strong>Eval:</strong> ${evalBeforeStr} → ${evalAfterStr}</div>
      ${bestAlt}
      <div class="detail-desc">${desc}</div>
      ${linesHtml}
    `;
  }

  function buildMoveDescription(ma, m) {
    const q = QUALITIES[ma.quality];
    const fenBefore = fens[currentPly - 1];
    let text = `${q.label}. `;

    if (ma.isCheckmate) return `${q.label}. ${m.san} is checkmate.`;

    if (ma.quality === 'blunder') text += 'This seriously damages your position. ';
    else if (ma.quality === 'mistake') text += 'This gives away a meaningful part of your chances. ';
    else if (ma.quality === 'inaccuracy') text += 'Playable, but there was something better. ';
    else if (ma.quality === 'miss') text += ma.lostMate ? 'You had a forced checkmate here. ' : 'Your opponent had just gone wrong, and this lets them off. ';
    else if (ma.quality === 'brilliant') text += 'A sound sacrifice: it gives up material and still holds up. ';
    else if (ma.quality === 'great') text += 'The only good move; everything else is clearly worse. ';
    if (ma.lostMate && ma.quality !== 'miss') text += 'A forced checkmate was available. ';
    if (ma.allowsMate) text += 'It allows a forced checkmate. ';

    if (ma.bestMoveUci && ma.bestMoveUci !== ma.playedUci) {
      const bestSan = uciToSan(fenBefore, ma.bestMoveUci);
      const posBefore = positionAnalysis[currentPly - 1];
      const turnBefore = new Chess(fenBefore).turn();
      const bestEval = posBefore && posBefore.lines && posBefore.lines[1]
        ? formatEvalShort(
            normalizeEvalWhitePOV(posBefore.lines[1].eval, turnBefore),
            posBefore.lines[1].isMate,
            posBefore.lines[1].mateIn,
            turnBefore
          )
        : '';
      text += `Best was ${bestSan} (${bestEval}).`;
    } else {
      text += `${m.san} was the engine\'s top choice.`;
    }

    return text;
  }

  function clearSummary() {
    $('whiteQualityChips').innerHTML = '';
    $('blackQualityChips').innerHTML = '';
    $('summaryStats').innerHTML = '';
    $('criticalMoments').innerHTML = '<p class="placeholder-text">Analyze a game to see critical moments</p>';
  }

  function updateSummary() {
    const whiteCounts = {};
    const blackCounts = {};
    const whiteAccs = [];
    const blackAccs = [];
    let whiteBlunders = 0, whiteMistakes = 0, whiteInacc = 0;
    let blackBlunders = 0, blackMistakes = 0, blackInacc = 0;

    Object.keys(QUALITIES).forEach(k => { whiteCounts[k] = 0; blackCounts[k] = 0; });

    for (let i = 0; i < moveAnalysis.length; i++) {
      const ma = moveAnalysis[i];
      if (!ma) continue;
      const isWhite = moves[i].color === 'w';
      const counts = isWhite ? whiteCounts : blackCounts;
      counts[ma.quality] = (counts[ma.quality] || 0) + 1;

      if (isWhite) whiteAccs.push({ index: i, accuracy: ma.accuracy });
      else blackAccs.push({ index: i, accuracy: ma.accuracy });

      if (ma.quality === 'blunder') isWhite ? whiteBlunders++ : blackBlunders++;
      if (ma.quality === 'mistake') isWhite ? whiteMistakes++ : blackMistakes++;
      if (ma.quality === 'inaccuracy') isWhite ? whiteInacc++ : blackInacc++;
    }

    const winWhite = positionAnalysis
      .map((p, i) => (p ? winChance(normalizeEvalWhitePOV(p.lines[1]?.eval ?? 0, fens[i].split(' ')[1])) : null))
      .filter((w) => w !== null);
    const whiteAvg = gameAccuracy(whiteAccs, winWhite);
    const blackAvg = gameAccuracy(blackAccs, winWhite);

    $('whiteAccuracy').innerHTML = whiteAccs.length ? `${whiteAvg.toFixed(1)}%<small>Accuracy</small>` : '—';
    $('blackAccuracy').innerHTML = blackAccs.length ? `${blackAvg.toFixed(1)}%<small>Accuracy</small>` : '—';

    function renderChips(counts, label) {
      return Object.entries(counts)
        .filter(([, c]) => c > 0)
        .map(([q, c]) => `<span class="quality-chip" style="background-color:${QUALITIES[q].color}">${QUALITIES[q].symbol} ${c}</span>`)
        .join('') || `<span class="placeholder-text">${label}: none</span>`;
    }

    $('whiteQualityChips').innerHTML = renderChips(whiteCounts, 'White');
    $('blackQualityChips').innerHTML = renderChips(blackCounts, 'Black');

    $('summaryStats').innerHTML = `
      <div class="summary-stat">White blunders: <span>${whiteBlunders}</span></div>
      <div class="summary-stat">Black blunders: <span>${blackBlunders}</span></div>
      <div class="summary-stat">White mistakes: <span>${whiteMistakes}</span></div>
      <div class="summary-stat">Black mistakes: <span>${blackMistakes}</span></div>
      <div class="summary-stat">White inaccuracies: <span>${whiteInacc}</span></div>
      <div class="summary-stat">Black inaccuracies: <span>${blackInacc}</span></div>
    `;

    const critical = moveAnalysis
      .map((ma, i) => ma ? { ma, i } : null)
      .filter((x) => x && x.ma.winLoss >= 5)
      .sort((a, b) => b.ma.winLoss - a.ma.winLoss)
      .slice(0, 3);

    if (critical.length) {
      $('criticalMoments').innerHTML = critical.map(({ ma, i }) => {
        const m = moves[i];
        return `<div class="critical-moment" data-ply="${i + 1}">${moveNumberLabel(i)} ${m.san} — ${ma.winLoss.toFixed(0)}% win chance lost ${makeBadge(ma.quality)}</div>`;
      }).join('');

      document.querySelectorAll('.critical-moment').forEach(el => {
        el.addEventListener('click', () => goToPly(parseInt(el.dataset.ply, 10)));
      });
    } else {
      $('criticalMoments').innerHTML = '<p class="placeholder-text">No significant errors found</p>';
    }
  }

  function drawEvalGraph() {
    const canvas = $('evalGraph');
    const ctx = canvas.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    canvas.width = rect.width * dpr;
    canvas.height = rect.height * dpr;
    ctx.scale(dpr, dpr);

    const W = rect.width;
    const H = rect.height;
    const padL = 40, padR = 12, padT = 12, padB = 28;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    ctx.clearRect(0, 0, W, H);

    if (!fens.length || !positionAnalysis.some(Boolean)) {
      ctx.fillStyle = '#5a5957';
      ctx.font = '12px Satoshi, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Analyze a game to see evaluation graph', W / 2, H / 2);
      return;
    }

    const evals = positionAnalysis.map((a, i) => {
      if (!a || !a.lines || !a.lines[1]) return 0;
      const line = a.lines[1];
      return Math.max(-800, Math.min(800, normalizeEvalWhitePOV(line.eval, fens[i].split(' ')[1])));
    });

    const n = evals.length;
    const xScale = (i) => padL + (i / Math.max(1, n - 1)) * plotW;
    const yScale = (ev) => padT + plotH / 2 - (ev / 800) * (plotH / 2);

    ctx.strokeStyle = 'rgba(205,204,202,0.15)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padL, padT + plotH / 2);
    ctx.lineTo(padL + plotW, padT + plotH / 2);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(xScale(0), yScale(evals[0]));
    for (let i = 1; i < n; i++) ctx.lineTo(xScale(i), yScale(evals[i]));
    ctx.lineTo(xScale(n - 1), padT + plotH / 2);
    ctx.lineTo(xScale(0), padT + plotH / 2);
    ctx.closePath();

    ctx.save();
    ctx.beginPath();
    ctx.moveTo(xScale(0), yScale(evals[0]));
    for (let i = 1; i < n; i++) ctx.lineTo(xScale(i), yScale(evals[i]));
    ctx.lineTo(xScale(n - 1), padT + plotH / 2);
    ctx.lineTo(xScale(0), padT + plotH / 2);
    ctx.closePath();
    ctx.clip();
    ctx.fillStyle = 'rgba(106, 174, 111, 0.4)';
    ctx.fillRect(padL, padT, plotW, plotH / 2);
    ctx.fillStyle = 'rgba(217, 83, 79, 0.4)';
    ctx.fillRect(padL, padT + plotH / 2, plotW, plotH / 2);
    ctx.restore();

    ctx.strokeStyle = '#6aae6f';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(xScale(0), yScale(evals[0]));
    for (let i = 1; i < n; i++) ctx.lineTo(xScale(i), yScale(evals[i]));
    ctx.stroke();

    moveAnalysis.forEach((ma, i) => {
      if (!ma) return;
      if (ma.quality === 'blunder' || ma.quality === 'mistake') {
        const ply = i + 1;
        const x = xScale(ply);
        ctx.strokeStyle = ma.quality === 'blunder' ? 'rgba(217,83,79,0.6)' : 'rgba(229,129,46,0.6)';
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(x, padT);
        ctx.lineTo(x, padT + plotH);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    });

    if (currentPly < n) {
      const cx = xScale(currentPly);
      ctx.strokeStyle = '#4f98a3';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(cx, padT);
      ctx.lineTo(cx, padT + plotH);
      ctx.stroke();
    }

    ctx.fillStyle = '#5a5957';
    ctx.font = '10px Satoshi, sans-serif';
    ctx.textAlign = 'center';
    for (let i = 0; i < moves.length; i++) {
      const [, turn, , , , num] = fens[i].split(' ');
      if (turn === 'w' && num % 5 === 0) ctx.fillText(num, xScale(i + 1), H - 6);
    }

    canvas._graphData = { padL, padT, plotW, plotH, n, xScale };
  }

  function startEngine(engine) {
    return new Promise((resolve, reject) => {
      const code = new Blob([`importScripts('${engine.js}');`], { type: 'application/javascript' });
      // The WebAssembly build reads its .wasm address from the URL hash.
      const url = URL.createObjectURL(code) + (engine.wasm ? '#' + encodeURIComponent(engine.wasm) : '');
      const w = new Worker(url);
      const finish = (err) => {
        clearTimeout(timeout);
        w.onmessage = null;
        w.onerror = null;
        if (err) {
          w.terminate();
          reject(err);
        } else {
          resolve(w);
        }
      };
      const timeout = setTimeout(() => finish(new Error(`${engine.name} timed out`)), 45000);
      w.onerror = () => finish(new Error(`${engine.name} failed to load`));
      w.onmessage = ({ data }) => {
        handleUciLines(data, (line) => {
          if (line === 'uciok') {
            w.postMessage('setoption name MultiPV value 3');
            w.postMessage('isready');
          }
          if (line === 'readyok') finish();
        });
      };
      w.postMessage('uci');
    });
  }

  async function initStockfish() {
    let lastError;
    for (const engine of ENGINES) {
      try {
        worker = await startEngine(engine);
        engineName = engine.name;
        stockfishReady = true;
        return;
      } catch (e) {
        lastError = e;
      }
    }
    throw lastError;
  }

  function handleUciLines(data, onLine) {
    for (const raw of String(data).split('\n')) {
      const msg = raw.trim();
      if (msg) onLine(msg);
    }
  }

  // Finished positions are scored by the rules; there is nothing for the engine to search.
  function finishedPosition(ply) {
    const pos = new Chess(fens[ply]);
    const result = (line) => ({ bestMove: '(none)', lines: { 1: { pv: [], ...line } } });
    if (pos.in_checkmate()) return result({ eval: -MATE_SCORE, isMate: true, mateIn: 0 });
    const draw = { eval: 0, isMate: false, mateIn: null };
    if (pos.in_stalemate() || pos.insufficient_material()) return result(draw);
    if (ply === fens.length - 1 && game.in_draw()) return result(draw); // threefold or 50-move rule
    return null;
  }

  function uciOf(m) {
    return m.from + m.to + (m.promotion || '');
  }

  function analyzePosition(ply, depth) {
    const finished = finishedPosition(ply);
    if (finished) return Promise.resolve(finished);

    return new Promise((resolve, reject) => {
      const lines = {};
      const cleanUp = () => {
        worker.removeEventListener('message', onMessage);
        worker.removeEventListener('error', onError);
      };
      const onError = () => {
        cleanUp();
        worker.terminate();
        worker = null;
        stockfishReady = false;
        reject(new Error('The engine stopped unexpectedly. Click Analyze Game to try again.'));
      };
      const onMessage = ({ data }) => {
        handleUciLines(data, (msg) => {
          if (msg.startsWith('bestmove')) {
            cleanUp();
            // A stopped search still ends with bestmove; waiting for it keeps the next search clean.
            resolve({ bestMove: msg.split(' ')[1], lines, stopped: stopRequested });
            return;
          }
          if (/\b(lowerbound|upperbound)\b/.test(msg)) return;
          const m = msg.match(/^info depth (\d+) .*?\bscore (cp|mate) (-?\d+).*? pv (.+)$/);
          if (!m) return;

          const multipv = (msg.match(/ multipv (\d+)/) || [, '1'])[1];
          const value = parseInt(m[3], 10);
          const isMate = m[2] === 'mate';
          lines[multipv] = {
            depth: parseInt(m[1], 10),
            eval: isMate ? (value > 0 ? MATE_SCORE : -MATE_SCORE) : value,
            isMate,
            mateIn: isMate ? value : null,
            pv: m[4].trim().split(/\s+/),
          };
        });
      };

      worker.addEventListener('message', onMessage);
      worker.addEventListener('error', onError);
      // Sending the moves, not just the position, lets the engine see repetitions.
      const played = moves.slice(0, ply).map(uciOf).join(' ');
      worker.postMessage(`position fen ${fens[0]}${played ? ' moves ' + played : ''}`);
      worker.postMessage(`go depth ${depth}`);
    });
  }

  function analyzeMove(plyIndex) {
    if (plyIndex === 0) return null;

    const moveIdx = plyIndex - 1;
    const m = moves[moveIdx];
    const isWhite = m.color === 'w';
    const before = positionAnalysis[plyIndex - 1];
    const after = positionAnalysis[plyIndex];
    if (!before || !after) return null;

    const lineBefore = before.lines[1];
    const lineAfter = after.lines[1];
    const secondLine = before.lines[2];
    const playedUci = uciOf(m);
    const isBest = playedUci === before.bestMove;

    // All engine scores are from the side to move, so the reply's score is negated.
    const moverBefore = lineBefore?.eval ?? 0;
    const moverAfter = -(lineAfter?.eval ?? 0);
    const winBefore = winChance(moverBefore);
    const winAfter = winChance(moverAfter);

    const posBefore = new Chess(fens[moveIdx]);
    const isCheckmate = new Chess(fens[plyIndex]).in_checkmate();
    const prevMove = moves[moveIdx - 1];
    const hadMate = !!lineBefore?.isMate && lineBefore.mateIn > 0;
    const keepsMate = isCheckmate || (!!lineAfter?.isMate && lineAfter.mateIn < 0);

    const quality = classifyMove({
      isCheckmate,
      isBest,
      winBefore,
      winAfter,
      winSecond: secondLine ? winChance(secondLine.eval) : null,
      legalMoves: posBefore.moves().length,
      isRecapture: !!(m.captured && prevMove?.captured && prevMove.to === m.to),
      sacrifice: isSacrifice(m, fens[moveIdx], fens[plyIndex]),
      hadMate,
      keepsMate,
      opponentDrop: moveAnalysis[moveIdx - 1]?.winLoss ?? 0,
    });

    // The engine's own first choice loses nothing; any difference is search noise.
    const noLoss = isBest || isCheckmate;
    const mateInvolved = lineBefore?.isMate || lineAfter?.isMate;
    return {
      quality,
      cpLoss: mateInvolved ? null : (noLoss ? 0 : Math.max(0, moverBefore - moverAfter)),
      winLoss: noLoss ? 0 : Math.max(0, winBefore - winAfter),
      accuracy: noLoss ? 100 : moveAccuracy(moverBefore, moverAfter),
      isCheckmate,
      lostMate: hadMate && !keepsMate && !isBest,
      allowsMate: !isBest && !!lineAfter?.isMate && lineAfter.mateIn > 0 && !(lineBefore?.isMate && lineBefore.mateIn < 0),
      playedUci,
      bestMoveUci: before.bestMove,
      evalBeforeWhite: isWhite ? moverBefore : -moverBefore,
      evalAfterWhite: isWhite ? moverAfter : -moverAfter,
      evalBeforeMate: lineBefore?.isMate,
      evalBeforeMateIn: lineBefore?.mateIn,
      evalAfterMate: lineAfter?.isMate,
      evalAfterMateIn: lineAfter?.mateIn,
    };
  }

  async function runAnalysis() {
    $('pgnError').textContent = '';
    try {
      loadGameFromPGN();
    } catch (e) {
      $('pgnError').textContent = e.message || 'Invalid PGN';
      return;
    }

    analyzing = true;
    stopRequested = false;
    $('analyzeBtn').disabled = true;
    $('stopBtn').style.display = '';
    $('progressWrap').style.display = '';
    $('prevBtn').disabled = true;
    $('nextBtn').disabled = true;

    positionAnalysis = new Array(fens.length).fill(null);
    moveAnalysis = new Array(moves.length).fill(null);

    if (!worker || !stockfishReady) {
      try {
        stockfishReady = false;
        await initStockfish();
      } catch (e) {
        $('pgnError').textContent = 'Failed to load Stockfish. Try serving via HTTP (see HTML comment).';
        resetAnalysisUI();
        return;
      }
    }

    worker.postMessage('ucinewgame');
    const total = fens.length;
    let failed = false;

    for (let i = 0; i < total; i++) {
      if (stopRequested) break;

      $('progressText').textContent = `Analyzing move ${Math.min(i + 1, moves.length)} of ${moves.length}…`;
      $('progressBar').style.width = ((i / total) * 100) + '%';

      try {
        positionAnalysis[i] = await analyzePosition(i, ANALYSIS_DEPTH);
      } catch (e) {
        $('pgnError').textContent = e.message;
        failed = true;
        break;
      }

      if (positionAnalysis[i]?.stopped) {
        positionAnalysis[i] = null; // cut short, so not reliable enough to grade
        break;
      }

      if (i > 0) {
        moveAnalysis[i - 1] = analyzeMove(i);
        renderMoveList();
        if (currentPly === i) {
          updateDetailPanel();
          drawBoardClassification();
        }
      }

      if (currentPly === i) drawBestMoveArrow();
      updateEvalBar();
      drawEvalGraph();
    }

    if (!stopRequested && !failed) {
      $('progressBar').style.width = '100%';
      $('progressText').textContent = `Analysis complete (${engineName}, depth ${ANALYSIS_DEPTH})`;
      updateSummary();
      updateKeyMoveButtons();
    } else {
      $('progressText').textContent = failed ? 'Analysis failed' : 'Analysis stopped';
      updateSummary();
      updateKeyMoveButtons();
    }

    resetAnalysisUI();
  }

  function resetAnalysisUI() {
    analyzing = false;
    $('analyzeBtn').disabled = false;
    $('stopBtn').style.display = 'none';
    $('prevBtn').disabled = currentPly <= 0;
    $('nextBtn').disabled = currentPly >= fens.length - 1;
  }

  function stopAnalysis() {
    stopRequested = true;
    if (worker) worker.postMessage('stop');
  }

  $('togglePgnBtn').addEventListener('click', () => {
    $('pgnPanel').classList.toggle('open');
  });

  $('helpBtn').addEventListener('click', () => {
    alert('Paste a PGN from chess.com (Share → Copy PGN), Lichess, or any source, then click Analyze Game. After analysis, each move gets a classification (Best, Brilliant, Blunder, etc.) shown in the move list and on the board.');
  });

  $('pgnInput').addEventListener('input', updatePgnMeta);

  $('analyzeBtn').addEventListener('click', runAnalysis);
  $('stopBtn').addEventListener('click', stopAnalysis);

  $('prevBtn').addEventListener('click', () => {
    if (!analyzing) goToPly(currentPly - 1);
  });

  $('nextBtn').addEventListener('click', () => {
    if (!analyzing) goToPly(currentPly + 1);
  });

  $('flipBtn').addEventListener('click', () => {
    board.flip();
    drawBestMoveArrow();
    drawBoardClassification();
  });

  $('prevKeyBtn').addEventListener('click', () => navigateKeyMove(-1));
  $('nextKeyBtn').addEventListener('click', () => navigateKeyMove(1));

  document.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'TEXTAREA' || e.target.tagName === 'INPUT') return;
    if (analyzing) return;
    if (e.key === 'ArrowLeft') goToPly(currentPly - 1);
    if (e.key === 'ArrowRight') goToPly(currentPly + 1);
  });

  $('evalGraph').addEventListener('click', (e) => {
    const canvas = $('evalGraph');
    const data = canvas._graphData;
    if (!data || !fens.length) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const frac = (x - data.padL) / data.plotW;
    const ply = Math.round(frac * (data.n - 1));
    goToPly(Math.max(0, Math.min(ply, fens.length - 1)));
  });

  document.querySelectorAll('#mobileTabs button').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#mobileTabs button').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const tab = btn.dataset.tab;
      document.querySelectorAll('.mobile-panel').forEach(p => {
        const panels = (p.dataset.panel || '').split(/\s+/);
        p.classList.toggle('active', panels.includes(tab));
      });
      if (tab === 'graph' || tab === 'summary') drawEvalGraph();
    });
  });

  try {
    initBoard();
    updatePgnMeta();
    loadGameFromPGN();
  } catch (e) {
    if (board) board.position('start');
    else $('pgnError').textContent = e.message || 'Failed to initialize app';
  }