// Regras do jogo (puro, sem rede): criação de partida e apuração de jogada.
import { generateBoard, COLS, ROWS } from './gen.js';

export const HAND_SIZE = 6;
export const TURN_SECONDS = 60;

function shuffle(a, rnd = Math.random) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

let tileSeq = 0;
const mkTile = l => ({ id: `${Date.now().toString(36)}${(tileSeq++).toString(36)}${Math.random().toString(36).slice(2, 5)}`, l });

export function newGame(dict, rnd = Math.random) {
  const { solution, words, revealed } = generateBoard(dict, rnd);
  const board = solution.map((row, r) => row.map((x, c) => (x && revealed[r][c] ? x : '')));
  const bag = [];
  solution.forEach((row, r) => row.forEach((x, c) => { if (x && !revealed[r][c]) bag.push(x); }));
  shuffle(bag, rnd);
  const hands = { 1: [], 2: [] };
  for (const p of [1, 2]) while (hands[p].length < HAND_SIZE && bag.length) hands[p].push(mkTile(bag.pop()));
  const turn = rnd() < 0.5 ? 1 : 2;
  return {
    solution,
    words: words.map(w => ({ w: w.w, r: w.r, c: w.c, dir: w.dir, display: w.display })),
    board,                 // letras já fixadas no tabuleiro
    owner: board.map(row => row.map(x => (x ? 0 : null))), // 0 = já vinha no tabuleiro, 1/2 = jogador
    completed: words.map(() => false),
    bag,
    hands,
    scores: { 1: 0, 2: 0 },
    starter: turn,
    turn,
    turnNo: 1,
    turnStartedAt: Date.now(),
    last: null,
    finished: false,
  };
}

function wordCells(w) {
  const dr = w.dir === 'V' ? 1 : 0, dc = w.dir === 'H' ? 1 : 0;
  return Array.from(w.w, (_, i) => [w.r + dr * i, w.c + dc * i]);
}

export function wordComplete(state, w) {
  return wordCells(w).every(([r, c]) => state.board[r][c]);
}

// placements: [{ tileId, r, c }]
// Regra da última peça: saco vazio e só 1 peça na mão = é obrigatório jogar.
export const LAST_TILE_PENALTY = 3;
export const PASS_PENALTY = 1;
export function mustPlay(s, player) {
  return !s.finished && s.bag.length === 0 && (s.hands[player] || []).length === 1;
}

export function applyTurn(prev, player, placements, { timeout = false } = {}) {
  const s = structuredClone(prev);
  const forced = mustPlay(prev, player);
  const hand = s.hands[player];
  const correct = [], wrong = [];
  const seenCells = new Set();
  for (const p of placements) {
    const ti = hand.findIndex(t => t.id === p.tileId);
    const key = `${p.r},${p.c}`;
    if (ti < 0 || seenCells.has(key)) continue;
    if (p.r < 0 || p.c < 0 || p.r >= ROWS || p.c >= COLS) continue;
    if (!s.solution[p.r][p.c] || s.board[p.r][p.c]) continue;
    seenCells.add(key);
    const tile = hand[ti];
    if (tile.l === s.solution[p.r][p.c]) {
      hand.splice(ti, 1);
      s.board[p.r][p.c] = tile.l;
      s.owner[p.r][p.c] = player;
      correct.push({ r: p.r, c: p.c, l: tile.l });
    } else {
      wrong.push({ r: p.r, c: p.c, l: tile.l }); // peça fica na mão
    }
  }
  const newWords = [];
  s.words.forEach((w, i) => {
    if (!s.completed[i] && wordComplete(s, w)) {
      s.completed[i] = true;
      newWords.push(i);
    }
  });
  const wordPts = newWords.reduce((a, i) => a + s.words[i].w.length, 0);
  const bonus = correct.length === HAND_SIZE && wrong.length === 0 ? 5 : 0;
  // não jogou a última peça (deixou o tempo acabar): perde 3 pontos
  // passar a vez ou deixar o tempo acabar sem jogar: −1 (na última peça obrigatória: −3)
  const passed = !correct.length && !wrong.length;
  const penalty = passed ? (forced ? LAST_TILE_PENALTY : PASS_PENALTY) : 0;
  const raw = correct.length - wrong.length + wordPts + bonus - penalty;
  // o placar nunca fica negativo
  const pts = Math.max(raw, -s.scores[player]) || 0;
  s.scores[player] += pts;

  // reabastece a mão
  while (hand.length < HAND_SIZE && s.bag.length) hand.push(mkTile(s.bag.pop()));

  const boardFull = s.completed.every(Boolean);
  const noTiles = !s.bag.length && !s.hands[1].length && !s.hands[2].length;
  s.last = {
    player, turnNo: s.turnNo, correct, wrong, newWords, wordPts, bonus, penalty, forced, pts, raw, timeout,
    at: Date.now(),
  };
  if (boardFull || noTiles) {
    s.finished = true;
  } else {
    const nxt = player === 1 ? 2 : 1;
    // quem está sem peças não joga: a vez continua com quem ainda tem
    s.turn = s.hands[nxt].length ? nxt : player;
    s.turnNo += 1;
    s.turnStartedAt = Date.now();
  }
  return s;
}

export const DISCARD_COST = 5;

export function canDiscard(s, player) {
  return !s.finished && s.turn === player && s.bag.length > 0 && s.hands[player].length > 0
    && s.scores[player] >= DISCARD_COST && s.discardedTurn !== s.turnNo;
}

// Devolve a mão ao saco e compra peças novas (custa 5 pontos). A vez continua.
export function discardHand(prev, player, rnd = Math.random) {
  const s = structuredClone(prev);
  if (!canDiscard(s, player)) return null;
  const hand = s.hands[player];
  const n = hand.length;
  const old = hand.map(t => t.l);
  shuffle(s.bag, rnd);
  const fresh = [];
  while (fresh.length < n && s.bag.length) fresh.push(mkTile(s.bag.pop()));
  s.bag.push(...old);
  shuffle(s.bag, rnd);
  s.hands[player] = fresh;
  s.scores[player] -= DISCARD_COST;
  s.discardedTurn = s.turnNo;
  s.discard = { player, turnNo: s.turnNo, at: Date.now() };
  return s;
}

export function winnerOf(s) {
  if (s.scores[1] === s.scores[2]) return null;
  return s.scores[1] > s.scores[2] ? 1 : 2;
}
