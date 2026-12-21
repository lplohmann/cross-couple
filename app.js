const { createClient } = window.supabase;
import { newGame, applyTurn, winnerOf, discardHand, canDiscard, mustPlay, LAST_TILE_PENALTY, PASS_PENALTY, DISCARD_COST, HAND_SIZE, TURN_SECONDS } from './logic.js';
import { COLS, ROWS } from './gen.js';

const SUPABASE_URL = 'https://gedsqhsaufnmalhxbyhp.supabase.co';
const SUPABASE_KEY = 'sb_publishable_c40m4fpxpdISbTO2-Tekng_XcIyqulD';
const GRACE_SECONDS = 15; // após o tempo, o outro aparelho pode passar a vez se o jogador sumir

const sb = createClient(SUPABASE_URL, SUPABASE_KEY, { realtime: { params: { eventsPerSecond: 20 } } });
const $app = document.getElementById('app');
const $toast = document.getElementById('toast');

const ui = {
  me: Number(new URLSearchParams(location.search).get('me')) || Number(localStorage.getItem('cc_me')) || null,
  screen: 'home',
  players: { 1: { name: 'Jogador 1', color: '#3b82f6' }, 2: { name: 'Jogador 2', color: '#ec4899' } },
  scoreboard: [],
  history: [],
  game: null,          // { id, version, status, state }
  pending: [],         // [{ tileId, r, c }]
  selTile: null,
  selCell: null,
  ghost: { turnNo: 0, list: [] },
  online: {},          // presença
  submitting: false,
  seenResultKey: null,
  winnerShownFor: null,
  seenDiscardKey: null,
};
let dict = null;
let channel = null;
let tickTimer = null;

const other = p => (p === 1 ? 2 : 1);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const pname = p => esc(ui.players[p]?.name || `Jogador ${p}`);
const pcolor = p => ui.players[p]?.color || '#888';

// ---------- Dados ----------
async function loadPlayers() {
  const { data } = await sb.from('players').select('*').order('id');
  if (data) data.forEach(p => (ui.players[p.id] = p));
}
async function loadScoreboard() {
  const [{ data: sc }, { data: hist }] = await Promise.all([
    sb.from('scoreboard').select('*'),
    sb.from('results').select('*').order('finished_at', { ascending: false }).limit(15),
  ]);
  ui.scoreboard = sc || [];
  ui.history = hist || [];
}
async function loadCurrentGame() {
  const { data } = await sb.from('games').select('*').in('status', ['waiting', 'playing']).order('created_at', { ascending: false }).limit(1);
  return data && data[0] ? data[0] : null;
}
async function loadDict() {
  if (!dict) dict = await (await fetch('words.json')).json();
  return dict;
}

function setGame(row) {
  const prev = ui.game;
  const changedTurn = !prev || prev.id !== row.id || prev.state.turnNo !== row.state.turnNo;
  ui.game = row;
  if (changedTurn || row.state.finished) cancelDrag();
  if (changedTurn) {
    ui.pending = [];
    ui.selTile = null;
    ui.selCell = null;
    ui.ghost = { turnNo: 0, list: [] };
  }
  // jogada nova de alguém: mostra resultado
  const last = row.state.last;
  const key = last ? `${row.id}:${last.turnNo}` : null;
  if (key && key !== ui.seenResultKey) {
    const firstLoad = ui.seenResultKey === null && !prev;
    ui.seenResultKey = key;
    if (!firstLoad) {
      ui.scoreOverride = { player: last.player, value: row.state.scores[last.player] - last.pts };
      setTimeout(() => announce(last), 50);
    }
  } else if (!key) ui.seenResultKey = `${row.id}:0`;
  const dc = row.state.discard;
  const dkey = dc ? `${row.id}:${dc.turnNo}` : null;
  if (dkey && dkey !== ui.seenDiscardKey) {
    const firstLoad = ui.seenDiscardKey === null && !prev;
    ui.seenDiscardKey = dkey;
    if (!firstLoad) {
      ui.scoreOverride = { player: dc.player, value: row.state.scores[dc.player] + DISCARD_COST };
      setTimeout(() => announceDiscard(dc.player), 50);
    }
  } else if (!dkey) ui.seenDiscardKey = `${row.id}:0`;
  if (changedTurn && row.state.turn === ui.me && !row.state.finished && prev) {
    navigator.vibrate?.([80, 60, 80]);
  }
}

// ---------- Realtime ----------
function connectRealtime() {
  channel = sb.channel('cross-couple', { config: { broadcast: { self: false }, presence: { key: String(ui.me) } } });
  channel
    .on('postgres_changes', { event: '*', schema: 'public', table: 'games' }, ({ new: row }) => {
      if (!row || !row.id) return;
      const same = ui.game && ui.game.id === row.id;
      if (same && row.version < ui.game.version) return;
      if (row.status === 'waiting' || row.status === 'playing') {
        if (!same && ui.game && ui.game.status !== 'finished' && row.created_at < ui.game.created_at) return;
        const wasWaiting = !same || ui.game.status === 'waiting';
        if (!same && row.status === 'waiting') closeOverlay();
        setGame(row);
        if (row.status === 'playing' && wasWaiting) { ui.screen = 'game'; closeOverlay(); }
        if (row.status === 'waiting' && row.state.host === ui.me) ui.screen = 'game';
        render();
      } else if (same) {
        if (row.status === 'abandoned') {
          const who = row.state.host;
          ui.game = null;
          ui.screen = 'home';
          if (who && who !== ui.me) toast(`${pname(who)} cancelou o convite`, 2500);
          loadScoreboard().then(render);
          render();
          return;
        }
        setGame(row);
        render();
        maybeShowWinner();
      }
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'players' }, ({ new: p }) => {
      if (p?.id) { ui.players[p.id] = p; render(); }
    })
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'results' }, async () => {
      await loadScoreboard();
      if (ui.screen === 'home') render();
    })
    .on('broadcast', { event: 'live' }, ({ payload }) => {
      if (!ui.game || payload.gameId !== ui.game.id || payload.turnNo !== ui.game.state.turnNo) return;
      ui.ghost = { turnNo: payload.turnNo, list: payload.list || [] };
      if (ui.screen === 'game') renderBoardOnly();
    })
    .on('presence', { event: 'sync' }, () => {
      const st = channel.presenceState();
      ui.online = {};
      Object.keys(st).forEach(k => (ui.online[k] = true));
      if (ui.screen === 'game') renderHudOnly();
    })
    .subscribe(status => {
      if (status === 'SUBSCRIBED') channel.track({ at: Date.now() });
    });
}

function sendLive() {
  if (!channel || !ui.game) return;
  const hand = ui.game.state.hands[ui.me];
  const list = ui.pending.map(p => ({ r: p.r, c: p.c, l: hand.find(t => t.id === p.tileId)?.l }));
  channel.send({ type: 'broadcast', event: 'live', payload: { gameId: ui.game.id, turnNo: ui.game.state.turnNo, list } });
}

// force = false: só redesenha se a partida mudou (usado na sincronização periódica)
async function refresh({ force = true } = {}) {
  const before = ui.game;
  const g = await loadCurrentGame();
  if (g) {
    if (!ui.game || g.id !== ui.game.id || g.version > ui.game.version) setGame(g);
  } else if (ui.game && (ui.game.status === 'playing' || ui.game.status === 'waiting')) {
    const { data } = await sb.from('games').select('*').eq('id', ui.game.id).single();
    if (data && data.status === 'abandoned') { ui.game = null; ui.screen = 'home'; }
    else if (data && (force || data.version !== ui.game.version)) setGame(data);
  }
  if (force || ui.game !== before) render();
  maybeShowWinner();
}

// ---------- Ações ----------
async function startNewGame() {
  const btn = document.getElementById('newgame');
  if (btn) { btn.disabled = true; btn.textContent = 'Gerando tabuleiro…'; }
  const existing = await loadCurrentGame();
  if (existing) {
    setGame(existing);
    ui.screen = 'game';
    render();
    return;
  }
  const d = await loadDict();
  const state = newGame(d);
  state.host = ui.me;
  const { data, error } = await sb.from('games').insert({ state, status: 'waiting' }).select().single();
  if (error) { toast('Erro ao criar partida: ' + esc(error.message)); render(); return; }
  setGame(data);
  ui.screen = 'game';
  closeOverlay();
  render();
}

// O outro jogador aceita o convite: a partida começa agora, com o relógio zerado
async function joinGame() {
  const g = ui.game;
  if (!g || g.status !== 'waiting') return;
  const state = { ...g.state, turnStartedAt: Date.now() };
  const { data } = await sb.from('games')
    .update({ state, status: 'playing', version: g.version + 1, updated_at: new Date().toISOString() })
    .eq('id', g.id).eq('version', g.version).select();
  if (data && data.length) { setGame(data[0]); ui.screen = 'game'; render(); }
  else refresh();
}

async function cancelWaiting() {
  const g = ui.game;
  if (!g || g.status !== 'waiting') { ui.screen = 'home'; return render(); }
  await sb.from('games').update({ status: 'abandoned', version: g.version + 1, updated_at: new Date().toISOString() })
    .eq('id', g.id).eq('version', g.version);
  ui.game = null;
  ui.screen = 'home';
  await loadScoreboard();
  render();
}

async function submitTurn({ timeout = false, forPlayer = ui.me } = {}) {
  if (ui.submitting || !ui.game) return;
  const g = ui.game;
  if (g.state.finished || g.state.turn !== forPlayer) return;
  ui.submitting = true;
  const placements = forPlayer === ui.me ? ui.pending.slice() : [];
  if (!timeout && forPlayer === ui.me && !placements.length && mustPlay(g.state, ui.me)) { ui.submitting = false; return; }
  const next = applyTurn(g.state, forPlayer, placements, { timeout });
  const status = next.finished ? 'finished' : 'playing';
  const { data, error } = await sb.from('games')
    .update({ state: next, version: g.version + 1, status, updated_at: new Date().toISOString() })
    .eq('id', g.id).eq('version', g.version).select();
  ui.submitting = false;
  if (error || !data || !data.length) {
    await refresh();
    return;
  }
  setGame(data[0]);
  if (next.finished) {
    const w = winnerOf(next);
    await sb.from('results').insert({ game_id: g.id, winner: w, score1: next.scores[1], score2: next.scores[2] });
    loadScoreboard();
  }
  render();
  maybeShowWinner();
}

async function discard() {
  if (ui.submitting || !ui.game) return;
  const g = ui.game;
  if (!canDiscard(g.state, ui.me)) return;
  if (!confirm(`Descartar suas peças e receber letras novas? Custa ${DISCARD_COST} pontos. Seu tempo continua correndo.`)) return;
  const next = discardHand(g.state, ui.me);
  if (!next) return;
  ui.submitting = true;
  const { data } = await sb.from('games')
    .update({ state: next, version: g.version + 1, updated_at: new Date().toISOString() })
    .eq('id', g.id).eq('version', g.version).select();
  ui.submitting = false;
  if (!data || !data.length) return refresh();
  ui.pending = [];
  ui.selTile = null;
  ui.selCell = null;
  sendLive();
  setGame(data[0]);
  renderGameParts();
  document.querySelectorAll('#rack .tile:not(.slot)').forEach((el, i) => { el.style.animationDelay = `${300 + i * 90}ms`; el.classList.add('deal'); });
}

async function endGameNow() {
  if (!ui.game) return;
  if (!confirm('Encerrar a partida agora? Vence quem tiver mais pontos neste momento.')) return;
  const g = ui.game;
  const next = structuredClone(g.state);
  next.finished = true;
  next.endedEarly = true;
  const { data } = await sb.from('games')
    .update({ state: next, version: g.version + 1, status: 'finished', updated_at: new Date().toISOString() })
    .eq('id', g.id).eq('version', g.version).select();
  if (data && data.length) {
    setGame(data[0]);
    await sb.from('results').insert({ game_id: g.id, winner: winnerOf(next), score1: next.scores[1], score2: next.scores[2] });
    loadScoreboard();
    render();
    maybeShowWinner();
  } else refresh();
}

function placeTile(tileId, r, c) {
  const s = ui.game.state;
  if (s.turn !== ui.me || s.finished) return;
  if (!s.solution[r][c] || s.board[r][c]) return;
  ui.pending = ui.pending.filter(p => p.tileId !== tileId && !(p.r === r && p.c === c));
  ui.pending.push({ tileId, r, c });
  ui.selTile = null;
  ui.selCell = null;
  navigator.vibrate?.(15);
  sendLive();
  renderGameParts();
}
function unplace(r, c) {
  ui.pending = ui.pending.filter(p => !(p.r === r && p.c === c));
  sendLive();
  renderGameParts();
}
function recall() {
  ui.pending = [];
  ui.selTile = null;
  sendLive();
  renderGameParts();
}

// ---------- Interação (tocar e arrastar) ----------
// No iPhone o Safari às vezes para de entregar os eventos de ponteiro, ou não avisa que o dedo saiu da tela.
// Por isso o arraste escuta ponteiro E toque: vale o que chegar primeiro, e um gesto perdido é descartado no próximo.
// Enquanto há uma peça no dedo, tabuleiro e peças não são redesenhados: o Safari perde o gesto se o elemento tocado sai da tela.
let drag = null; // { tileId, from, letter, x0, y0, x, y, moved, el, pid (ponteiro), tid (toque) }
let renderAfterDrag = false;

function startDrag(target, x, y) {
  if (!ui.game || ui.screen !== 'game') return false;
  const s = ui.game.state;
  if (s.turn !== ui.me || s.finished) return false;
  const tileEl = target.closest('[data-tile]');
  const cellEl = target.closest('[data-cell]');
  let tileId = null, from = null;
  if (tileEl && !tileEl.classList.contains('used')) tileId = tileEl.dataset.tile;
  else if (cellEl && cellEl.classList.contains('pending')) {
    const [r, c] = cellEl.dataset.cell.split(',').map(Number);
    const p = ui.pending.find(p => p.r === r && p.c === c);
    if (p) { tileId = p.tileId; from = { r, c }; }
  }
  if (!tileId) return false;
  cancelDrag();
  const letter = s.hands[ui.me].find(t => t.id === tileId)?.l;
  drag = { tileId, from, letter, x0: x, y0: y, x, y, moved: false, el: null, pid: null, tid: null };
  return true;
}
function moveDrag(x, y) {
  drag.x = x; drag.y = y;
  if (!drag.moved && Math.hypot(x - drag.x0, y - drag.y0) > 6) {
    drag.moved = true;
    drag.el = document.createElement('div');
    drag.el.className = 'drag-tile';
    drag.el.textContent = drag.letter;
    document.body.appendChild(drag.el);
  }
  if (!drag.moved) return;
  drag.el.style.left = x + 'px';
  drag.el.style.top = y + 'px';
  const t = dropTarget(x, y);
  document.querySelectorAll('.cell.target').forEach(el => { if (el !== t) el.classList.remove('target'); });
  if (t) t.classList.add('target');
}
// Tira a peça do dedo e devolve o gesto que estava em andamento
function clearDrag() {
  const d = drag;
  drag = null;
  if (d.el) d.el.remove();
  document.querySelectorAll('.cell.target').forEach(x => x.classList.remove('target'));
  return d;
}
function flushRender() {
  if (!renderAfterDrag) return;
  renderAfterDrag = false;
  render();
}
function cancelDrag() {
  if (!drag) return;
  clearDrag();
  flushRender();
}
// Solta a peça na última posição conhecida (no iOS o cancelamento pode vir com coordenadas zeradas)
function endDrag({ cancelled = false } = {}) {
  const d = clearDrag();
  if (d.moved) {
    const under = dropTarget(d.x, d.y);
    if (under) {
      const [r, c] = under.dataset.cell.split(',').map(Number);
      placeTile(d.tileId, r, c);
    } else if (d.from) {
      unplace(d.from.r, d.from.c);
    }
    suppressClickUntil = Date.now() + 350;
  } else if (d.tid !== null && !cancelled) {
    // toque simples: o navegador não gera clique, porque o touchstart foi cancelado
    if (d.from) unplace(d.from.r, d.from.c);
    else tapTile(d.tileId);
  }
  flushRender();
}

function onPointerDown(e) {
  // o ponteiro principal só desce de novo se o gesto anterior acabou sem aviso
  if (drag && e.isPrimary) cancelDrag();
  if (!startDrag(e.target, e.clientX, e.clientY)) return;
  e.preventDefault();
  drag.pid = e.pointerId;
}
function onPointerMove(e) {
  if (!drag || e.pointerId !== drag.pid) return;
  moveDrag(e.clientX, e.clientY);
  if (drag.moved) e.preventDefault();
}
function onPointerUp(e) {
  if (!drag || e.pointerId !== drag.pid) return;
  const cancelled = e.type === 'pointercancel';
  if (!cancelled && (e.clientX || e.clientY)) moveDrag(e.clientX, e.clientY);
  endDrag({ cancelled });
}

const touchById = (list, id) => Array.from(list).find(t => t.identifier === id);
function onTouchStart(e) {
  if (drag && drag.tid !== null && !touchById(e.touches, drag.tid)) cancelDrag();
  const t = e.changedTouches[0];
  // o pointerdown deste mesmo toque normalmente já começou o arraste
  const mine = drag && drag.tid === null && Math.hypot(t.clientX - drag.x0, t.clientY - drag.y0) < 2;
  if (!mine && !startDrag(e.target, t.clientX, t.clientY)) return;
  drag.tid = t.identifier;
  // impede os gestos do próprio iOS (toque longo, seleção, rolagem) de tomarem o toque
  if (e.cancelable) e.preventDefault();
}
function onTouchMove(e) {
  if (!drag) return;
  if (e.cancelable) e.preventDefault();
  const t = touchById(e.changedTouches, drag.tid);
  if (t) moveDrag(t.clientX, t.clientY);
}
function onTouchEnd(e) {
  if (!drag || drag.tid === null || touchById(e.touches, drag.tid)) return;
  const cancelled = e.type === 'touchcancel';
  const t = touchById(e.changedTouches, drag.tid);
  if (t && !cancelled) moveDrag(t.clientX, t.clientY);
  endDrag({ cancelled });
}
// Quadrado vazio mais próximo do ponto onde a peça está sendo segurada (um pouco acima do dedo)
function dropTarget(x, y) {
  const px = x, py = y - 34;
  let best = null, bestD = Infinity;
  document.querySelectorAll('#board .cell.empty').forEach(el => {
    const r = el.getBoundingClientRect();
    const d = Math.hypot(r.left + r.width / 2 - px, r.top + r.height / 2 - py);
    if (d < bestD) { bestD = d; best = el; }
  });
  const size = document.querySelector('#board .cell')?.getBoundingClientRect().width || 40;
  return best && bestD < size * 0.9 ? best : null;
}
let suppressClickUntil = 0;
function tapTile(id) {
  if (ui.selCell) return placeTile(id, ui.selCell.r, ui.selCell.c);
  ui.selTile = ui.selTile === id ? null : id;
  renderGameParts();
}
function onClick(e) {
  // o clique "fantasma" que o navegador gera ao soltar um arrasto cai num elemento pai, não numa peça/quadrado
  if (Date.now() < suppressClickUntil && !e.target.closest('[data-tile],[data-cell],[data-act]')) return;
  const act = e.target.closest('[data-act]');
  if (act) return handleAction(act.dataset.act, act);
  if (!ui.game || ui.screen !== 'game') return;
  const s = ui.game.state;
  if (s.turn !== ui.me || s.finished) return;
  const tileEl = e.target.closest('[data-tile]');
  const cellEl = e.target.closest('[data-cell]');
  if (tileEl && !tileEl.classList.contains('used')) {
    return tapTile(tileEl.dataset.tile);
  }
  if (cellEl) {
    const [r, c] = cellEl.dataset.cell.split(',').map(Number);
    if (cellEl.classList.contains('pending')) return unplace(r, c);
    if (cellEl.classList.contains('empty')) {
      if (ui.selTile) return placeTile(ui.selTile, r, c);
      ui.selCell = ui.selCell && ui.selCell.r === r && ui.selCell.c === c ? null : { r, c };
      return renderGameParts();
    }
  }
}

async function handleAction(act, el) {
  switch (act) {
    case 'pick': ui.me = Number(el.dataset.p); localStorage.setItem('cc_me', ui.me); if (channel) sb.removeChannel(channel); connectRealtime(); render(); break;
    case 'switch': ui.me = null; localStorage.removeItem('cc_me'); render(); break;
    case 'rename': {
      const p = Number(el.dataset.p);
      const n = prompt('Nome do jogador:', ui.players[p].name);
      if (n && n.trim()) { await sb.from('players').update({ name: n.trim().slice(0, 20) }).eq('id', p); ui.players[p].name = n.trim().slice(0, 20); render(); }
      break;
    }
    case 'new': closeOverlay(); startNewGame(); break;
    case 'continue': ui.screen = 'game'; render(); break;
    case 'home': closeOverlay(); ui.screen = 'home'; await loadScoreboard(); render(); break;
    case 'ok': submitTurn(); break;
    case 'recall': recall(); break;
    case 'end': endGameNow(); break;
    case 'discard': discard(); break;
    case 'join': joinGame(); break;
    case 'cancel-wait': cancelWaiting(); break;
  }
}

// ---------- Render ----------
function render() {
  if (drag) { renderAfterDrag = true; return; }
  if (!ui.me) return renderPick();
  if (ui.screen === 'game' && ui.game) {
    if (ui.game.status === 'waiting') {
      if (ui.game.state.host === ui.me) return renderWaiting();
    } else return renderGame();
  }
  renderHome();
}

// Logotipo: COUPLE na horizontal cruzando com CROSS na vertical, no estilo do próprio jogo
let logoShown = false;
function logoHTML() {
  setTimeout(() => (logoShown = true), 1500);
  const tilt = [-4, 3, -2, 4, -3, 2, -3, 3, -2, 4, -3, 2];
  let n = 0;
  const row = (word, start) => Array.from(word).map((l, i) =>
    `<span class="lt ${(i + start) % 2 ? 'lt-b' : 'lt-a'}" style="--r:${tilt[n % 12]}deg;--d:${n++ * 60}ms">${l}</span>`).join('');
  const r1 = row('CROSS', 0);
  const heart = `<span class="lt lt-heart" style="--r:8deg;--d:${n++ * 60}ms">♥</span>`;
  const r2 = row('COUPLE', 1);
  return `
    <div class="logo ${logoShown ? 'still' : ''}" aria-label="Cross Couple">
      <div class="logo-row">${r1}${heart}</div>
      <div class="logo-row">${r2}</div>
      <div class="logo-tag">palavras cruzadas <b>a dois</b>, ao vivo</div>
    </div>`;
}

function renderPick() {
  $app.innerHTML = `
    ${logoHTML()}
    <h2 style="text-align:center">Quem é você?</h2>
    <div class="pick">
      ${[1, 2].map(p => `<button data-act="pick" data-p="${p}" style="background:${pcolor(p)}">${pname(p)}</button>`).join('')}
    </div>
    <p class="footer-note">Dá para trocar os nomes depois, na tela inicial.</p>`;
}

function renderWaiting() {
  const other = ui.me === 1 ? 2 : 1;
  $app.innerHTML = `
    ${logoHTML()}
    <div class="waiting">
      <div class="wait-dots"><span></span><span></span><span></span></div>
      <div class="wait-title">Aguardando o outro jogador entrar na partida</div>
      <div class="wait-sub">Peça para <b style="color:${pcolor(other)}">${pname(other)}</b> abrir o Cross Couple e tocar em <b>Entrar na partida</b>. O jogo começa assim que ${pname(other)} entrar.</div>
      <button data-act="cancel-wait">Cancelar e voltar ao placar</button>
    </div>`;
}

function renderHome() {
  const sc = { 1: { wins: 0, points: 0, games: 0 }, 2: { wins: 0, points: 0, games: 0 } };
  ui.scoreboard.forEach(r => (sc[r.id] = r));
  const playing = ui.game && ui.game.status === 'playing';
  const waiting = ui.game && ui.game.status === 'waiting';
  const host = waiting ? ui.game.state.host : null;
  let main;
  if (playing) main = `<button class="primary" data-act="continue">Continuar partida</button>`;
  else if (waiting && host !== ui.me) main = `
    <div class="invite" style="--c:${pcolor(host)}">
      <div class="invite-t"><b style="color:${pcolor(host)}">${pname(host)}</b> está esperando você para jogar!</div>
      <button class="primary pulse" data-act="join">Entrar na partida</button>
    </div>`;
  else if (waiting) main = `<button class="primary" data-act="continue">Aguardando ${pname(ui.me === 1 ? 2 : 1)}…</button>`;
  else main = `<button class="primary" id="newgame" data-act="new">Nova partida</button>`;
  $app.innerHTML = `
    ${logoHTML()}
    <div class="stack">${main}</div>
    <h2>Placar geral</h2>
    <div class="score-cards">
      ${[1, 2].map(p => `
        <div class="score-card ${p === ui.me ? 'me' : ''}" style="--c:${pcolor(p)}">
          <button class="edit" data-act="rename" data-p="${p}">✎</button>
          <div class="name">${pname(p)}</div>
          <div class="wins">${sc[p].wins}</div>
          <div class="lbl">vitórias</div>
          <div class="pts">${sc[p].points}</div>
          <div class="lbl">pontos no total</div>
        </div>`).join('')}
    </div>
    ${ui.history.length ? `<h2>Últimas partidas</h2>
      <ul class="history">${ui.history.map(h => `
        <li><span>${new Date(h.finished_at).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })}
        · ${h.winner ? `<span class="w" style="color:${pcolor(h.winner)}">${pname(h.winner)}</span> venceu` : 'Empate'}</span>
        <span>${h.score1} × ${h.score2}</span></li>`).join('')}</ul>` : ''}
    <div class="footer-note">Você é <b>${pname(ui.me)}</b> neste aparelho · <button class="link" data-act="switch">trocar</button></div>`;
}

function renderGame() {
  const s = ui.game.state;
  $app.innerHTML = `
    <div class="topbar">
      <button class="link" data-act="home">‹ Início</button>
      <span id="bagcount"></span>
      <button class="link" data-act="end">Encerrar</button>
    </div>
    <div class="hud" id="hud"></div>
    <div class="timebar"><div id="timebar"></div></div>
    <div class="status" id="status"></div>
    <div class="board" id="board"></div>
    <div class="rack" id="rack"></div>
    <div class="actions" id="actions"></div>`;
  renderGameParts();
  if (s.finished) maybeShowWinner();
}

function renderGameParts() {
  renderHudOnly();
  renderBoardOnly();
  renderRack();
  tick();
}

function renderHudOnly() {
  const $h = document.getElementById('hud');
  if (!$h || !ui.game) return;
  const s = ui.game.state;
  $h.innerHTML = `
    ${[1, 2].map((p, i) => `
      <div class="pchip ${s.turn === p && !s.finished ? 'active' : ''}" data-p="${p}" style="--c:${pcolor(p)}; order:${i * 2}">
        <span class="dot ${ui.online[p] ? 'on' : ''}"></span>
        <span class="n">${pname(p)}${p === ui.me ? ' (você)' : ''}</span>
        <span class="s">${ui.scoreOverride && ui.scoreOverride.player === p ? ui.scoreOverride.value : s.scores[p]}</span>
      </div>`).join('')}
    <div class="timer" id="timer" style="order:1"><span id="secs">60</span><small>seg</small></div>`;
  const left = s.bag.length;
  const $b = document.getElementById('bagcount');
  if ($b) $b.textContent = `${left} peça${left === 1 ? '' : 's'} faltando · ${s.completed.filter(Boolean).length}/${s.words.length} palavras`;
}

function renderBoardOnly() {
  if (drag) { renderAfterDrag = true; return; }
  const $b = document.getElementById('board');
  if (!$b || !ui.game) return;
  const s = ui.game.state;
  const myTurn = s.turn === ui.me && !s.finished;
  const hand = s.hands[ui.me] || [];
  const pend = new Map(ui.pending.map(p => [`${p.r},${p.c}`, hand.find(t => t.id === p.tileId)?.l]));
  const ghost = !myTurn && ui.ghost.turnNo === s.turnNo ? new Map(ui.ghost.list.map(g => [`${g.r},${g.c}`, g.l])) : new Map();
  const doneCells = new Set();
  s.words.forEach((w, i) => {
    if (!s.completed[i]) return;
    for (let k = 0; k < w.w.length; k++) doneCells.add(w.dir === 'H' ? `${w.r},${w.c + k}` : `${w.r + k},${w.c}`);
  });
  let html = '';
  for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) {
    const key = `${r},${c}`;
    if (!s.solution[r][c]) { html += `<div class="cell block"></div>`; continue; }
    if (s.board[r][c]) {
      const o = s.owner[r][c];
      html += `<div class="cell ${o ? 'p' + o : 'fixed'} ${doneCells.has(key) ? 'done' : ''}" data-cell="${key}">${s.board[r][c]}</div>`;
    } else if (pend.has(key)) {
      html += `<div class="cell pending" data-cell="${key}">${pend.get(key) || ''}</div>`;
    } else if (ghost.has(key)) {
      html += `<div class="cell empty ghost" style="--c:${pcolor(s.turn)}" data-cell="${key}">${ghost.get(key) || ''}</div>`;
    } else {
      const sel = ui.selCell && ui.selCell.r === r && ui.selCell.c === c;
      html += `<div class="cell empty ${sel ? 'target' : ''}" data-cell="${key}"></div>`;
    }
  }
  $b.innerHTML = html;
}

function renderRack() {
  if (drag) { renderAfterDrag = true; return; }
  const $r = document.getElementById('rack');
  const $a = document.getElementById('actions');
  if (!$r || !ui.game) return;
  const s = ui.game.state;
  const myTurn = s.turn === ui.me && !s.finished;
  const hand = s.hands[ui.me] || [];
  const used = new Set(ui.pending.map(p => p.tileId));
  let tiles = hand.map(t => `<div class="tile ${used.has(t.id) ? 'used' : ''} ${ui.selTile === t.id ? 'sel' : ''}" data-tile="${t.id}">${t.l}</div>`);
  for (let i = hand.length; i < HAND_SIZE; i++) tiles.push(`<div class="tile slot"></div>`);
  $r.className = 'rack';
  $r.innerHTML = tiles.join('');
  if (s.finished) {
    $a.innerHTML = `<button class="primary" data-act="new">Nova partida</button>`;
  } else if (myTurn) {
    $a.innerHTML = `
      <button data-act="recall" ${ui.pending.length ? '' : 'disabled'}>Recolher</button>
      <button data-act="discard" ${canDiscard(s, ui.me) ? '' : 'disabled'} title="Trocar peças (−${DISCARD_COST})">Trocar −${DISCARD_COST}</button>
      <button class="ok" data-act="ok" ${mustPlay(s, ui.me) && !ui.pending.length ? 'disabled' : ''}>OK${ui.pending.length ? ` (${ui.pending.length})` : mustPlay(s, ui.me) ? '' : ` · passar −${PASS_PENALTY}`}</button>`;
  } else {
    $a.innerHTML = `<button disabled style="flex:1">Vez de ${pname(s.turn)}…</button>`;
  }
}

function tick() {
  if (!ui.game || ui.screen !== 'game') return;
  if (ui.game.status !== 'playing') return;
  const s = ui.game.state;
  const $s = document.getElementById('secs');
  const $t = document.getElementById('timer');
  const $bar = document.getElementById('timebar');
  const $st = document.getElementById('status');
  if (s.finished) {
    if ($s) $s.textContent = '–';
    if ($bar) $bar.style.width = '0%';
    if ($st) $st.innerHTML = 'Partida encerrada';
    return;
  }
  const elapsed = (Date.now() - s.turnStartedAt) / 1000;
  const left = Math.max(0, Math.ceil(TURN_SECONDS - elapsed));
  if ($s) $s.textContent = left;
  if ($t) $t.classList.toggle('warn', left <= 10);
  // a barra começa cheia e verde e vai esvaziando até ficar vermelha
  if ($bar) {
    const frac = Math.max(0, 1 - elapsed / TURN_SECONDS);
    $bar.style.width = `${frac * 100}%`;
    $bar.style.background = `hsl(${Math.round(frac * 120)}, 75%, 48%)`;
  }
  const myTurn = s.turn === ui.me;
  if ($st) {
    $st.innerHTML = myTurn
      ? (mustPlay(s, ui.me) && !ui.pending.length ? `<b>Última peça!</b> Você precisa jogá-la. Se o tempo acabar, <b>−${LAST_TILE_PENALTY} pontos</b>`
        : ui.pending.length ? `Coloque suas peças e toque em <b>OK</b>` : `<b>Sua vez!</b> Toque numa peça e depois num quadrado (ou arraste)`)
      : `Vez de <b style="color:${pcolor(s.turn)}">${pname(s.turn)}</b>, aguarde…`;
  }
  if (myTurn && left <= 0 && !ui.submitting) submitTurn({ timeout: true });
  // se o outro sumiu, passa a vez dele depois de um tempo extra
  if (!myTurn && elapsed > TURN_SECONDS + GRACE_SECONDS && !ui.submitting) submitTurn({ timeout: true, forPlayer: s.turn });
}

// ---------- Feedback ----------
let toastTimer = null;
function toast(html, ms = 4200) {
  $toast.innerHTML = html;
  $toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $toast.classList.add('hidden'), ms);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
let fxToken = 0;
ui.fxDone = Promise.resolve();
ui.scoreOverride = null; // { player, value } enquanto a animação conta os pontos

function cellEl(r, c) { return document.querySelector(`#board [data-cell="${r},${c}"]`); }
function cellCenter(r, c) {
  const el = cellEl(r, c);
  if (!el) return null;
  const b = el.getBoundingClientRect();
  return { x: b.left + b.width / 2, y: b.top + b.height / 2, w: b.width };
}
function floatText(x, y, html, cls) {
  const el = document.createElement('div');
  el.className = `fx-float ${cls}`;
  el.innerHTML = html;
  el.style.left = x + 'px';
  el.style.top = y + 'px';
  document.body.appendChild(el);
  el.addEventListener('animationend', () => el.remove());
  setTimeout(() => el.remove(), 3000);
}
function bumpScore(player, delta) {
  if (!ui.scoreOverride || ui.scoreOverride.player !== player) return;
  ui.scoreOverride.value = Math.max(0, ui.scoreOverride.value + delta);
  const chip = document.querySelector(`.pchip[data-p="${player}"] .s`);
  if (chip) {
    chip.textContent = ui.scoreOverride.value;
    chip.classList.remove('bump', 'bump-bad');
    void chip.offsetWidth;
    chip.classList.add(delta >= 0 ? 'bump' : 'bump-bad');
  }
}
function centerBanner(html, cls, ms) {
  const el = document.createElement('div');
  el.className = `fx-banner ${cls || ''}`;
  el.innerHTML = html;
  document.body.appendChild(el);
  setTimeout(() => el.classList.add('out'), ms);
  setTimeout(() => el.remove(), ms + 500);
}

// Animação da troca de peças: banner no centro e placar descendo 5
function announceDiscard(p) {
  const token = ++fxToken;
  renderHudOnly();
  ui.fxDone = (async () => {
    await sleep(150);
    centerBanner(`<div class="b-icon">🔄</div><div class="b-title">TROCA</div><div class="b-pts">−${DISCARD_COST} pontos</div><div class="b-small">${p === ui.me ? 'você trocou suas peças' : `${pname(p)} trocou as peças`}</div>`, 'discard', 1600);
    navigator.vibrate?.([80, 60, 80]);
    await sleep(450);
    for (let i = 0; i < DISCARD_COST; i++) { if (token !== fxToken) break; bumpScore(p, -1); await sleep(120); }
    await sleep(1300);
    if (token === fxToken) { ui.scoreOverride = null; renderHudOnly(); }
  })();
}

// Mostra a apuração da rodada em sequência, no tabuleiro dos dois aparelhos
function announce(last) {
  const token = ++fxToken;
  const s = ui.game.state;
  const alive = () => token === fxToken && ui.screen === 'game';
  const p = last.player;
  ui.scoreOverride = { player: p, value: s.scores[p] - last.pts };
  renderHudOnly();
  ui.fxDone = (async () => {
    await sleep(250);
    if (last.penalty) {
      const who = p === ui.me ? 'Você' : pname(p);
      const title = last.forced || last.timeout ? 'TEMPO!' : 'PASSOU';
      const why = last.forced ? `${p === ui.me ? 'você não jogou' : `${pname(p)} não jogou`} a última peça`
        : last.timeout ? `${who} deixou o tempo acabar` : `${who} passou a vez`;
      if (alive()) centerBanner(`<div class="b-icon">${last.timeout || last.forced ? '⏱️' : '⏭️'}</div><div class="b-title">${title}</div><div class="b-pts">−${last.penalty} ponto${last.penalty > 1 ? 's' : ''}</div><div class="b-small">${why}</div>`, 'discard', last.forced ? 1700 : 1300);
      navigator.vibrate?.([120, 60, 120]);
      await sleep(500);
      for (let i = 0; i < last.penalty; i++) { if (!alive()) break; bumpScore(p, -1); await sleep(150); }
      await sleep(last.forced ? 1500 : 1100);
    } else if (!last.correct.length && !last.wrong.length) {
      if (alive()) centerBanner(`<div class="b-small">${p === ui.me ? 'Você' : pname(p)}</div><div>${last.timeout ? '⏱️ Tempo esgotado' : 'Passou a vez'}</div>`, 'neutral', 1100);
      await sleep(1300);
    }
    // 1) cada peça certa: +1
    for (const { r, c } of last.correct) {
      if (!alive()) break;
      const el = cellEl(r, c), pt = cellCenter(r, c);
      if (el) { el.classList.remove('flash-ok'); void el.offsetWidth; el.classList.add('flash-ok'); }
      if (pt) floatText(pt.x, pt.y, '+1', 'plus');
      bumpScore(p, 1);
      navigator.vibrate?.(10);
      await sleep(330);
    }
    // 2) cada peça errada: −1 e a letra some
    for (const { r, c, l } of last.wrong) {
      if (!alive()) break;
      const el = cellEl(r, c), pt = cellCenter(r, c);
      if (el) {
        el.textContent = l;
        el.classList.add('flash-bad');
        setTimeout(() => { if (el.isConnected && !s.board[r][c]) { el.textContent = ''; el.classList.remove('flash-bad'); } }, 750);
      }
      if (pt) floatText(pt.x, pt.y, '−1', 'minus');
      bumpScore(p, -1);
      navigator.vibrate?.(40);
      await sleep(420);
    }
    // 3) cada palavra completada: destaca a palavra e mostra +pontos em cima dela
    for (const i of last.newWords) {
      if (!alive()) break;
      await sleep(200);
      const w = s.words[i];
      const cells = Array.from(w.w, (_, k) => (w.dir === 'H' ? [w.r, w.c + k] : [w.r + k, w.c]));
      cells.forEach(([r, c], k) => setTimeout(() => {
        const el = cellEl(r, c);
        if (el) { el.classList.remove('flash-word'); void el.offsetWidth; el.classList.add('flash-word'); }
      }, k * 70));
      await sleep(cells.length * 70 + 150);
      const a = cellCenter(...cells[0]), z = cellCenter(...cells[cells.length - 1]);
      if (a && z) floatText((a.x + z.x) / 2, (a.y + z.y) / 2, `+${w.w.length}<small>${esc(w.display.toUpperCase())}</small>`, 'word');
      bumpScore(p, w.w.length);
      navigator.vibrate?.([20, 40, 20]);
      await sleep(900);
    }
    // 4) bônus por usar as 6 peças
    if (last.bonus && alive()) {
      await sleep(150);
      centerBanner(`<div class="b-title">BÔNUS</div><div class="b-pts">+${last.bonus} pontos</div><div class="b-small">usou as 6 peças!</div>`, 'bonus', 1700);
      startConfetti(['#fbbf24', '#fde68a', '#ffffff', pcolor(p)], { short: true });
      bumpScore(p, last.bonus);
      navigator.vibrate?.([60, 40, 120]);
      await sleep(2100);
    }
    if (token === fxToken) {
      ui.scoreOverride = null;
      renderHudOnly();
    }
  })();
}

// ---------- Vencedor ----------
function closeOverlay() {
  document.querySelector('.overlay')?.remove();
  stopConfetti();
}
function maybeShowWinner() {
  if (!ui.game || !ui.game.state.finished) return;
  if (ui.winnerShownFor === ui.game.id) return;
  ui.winnerShownFor = ui.game.id;
  const s = ui.game.state;
  const w = winnerOf(s);
  ui.fxDone.then(() => sleep(600)).then(() => {
    closeOverlay();
    const o = document.createElement('div');
    o.className = 'overlay';
    const color = w ? pcolor(w) : '#fbbf24';
    o.innerHTML = `
      <div class="winner" style="--c:${color}">
        <div class="trophy">${w ? '🏆' : '🤝'}</div>
        <div class="wname">${w ? pname(w) : 'Empate!'}</div>
        <div class="wsub">${w ? (w === ui.me ? 'Você venceu! 🎉' : 'venceu esta partida 💖') : 'Ninguém perde hoje 💞'}</div>
        <div class="final">
          ${[1, 2].map(p => `<div style="--c:${pcolor(p)}"><div>${pname(p)}</div><div class="s">${s.scores[p]}</div></div>`).join('')}
        </div>
        <div class="lbl" style="opacity:.7;font-size:13px">Palavras da partida</div>
        <div class="wordlist">${s.words.map(x => `<span>${esc(x.display)}</span>`).join('')}</div>
        <div class="stack">
          <button class="primary" data-act="new">Jogar de novo</button>
          <button data-act="home">Ver placar geral</button>
        </div>
      </div>`;
    document.body.appendChild(o);
    o.addEventListener('click', onClick);
    startConfetti(w ? [color, '#fbbf24', '#ffffff', '#a855f7'] : ['#fbbf24', '#3b82f6', '#ec4899', '#fff']);
    navigator.vibrate?.([100, 50, 100, 50, 300]);
  });
}

let confettiRAF = null;
function startConfetti(colors, { short = false } = {}) {
  const cv = document.getElementById('confetti');
  const ctx = cv.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  cv.width = innerWidth * dpr; cv.height = innerHeight * dpr;
  ctx.scale(dpr, dpr);
  const parts = [];
  const burst = (x, y, n) => {
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2, v = 4 + Math.random() * 9;
      parts.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v - 6, w: 6 + Math.random() * 6, h: 8 + Math.random() * 10,
        rot: Math.random() * 6, vr: (Math.random() - .5) * .4, c: colors[i % colors.length], life: 0, heart: Math.random() < .15 });
    }
  };
  burst(innerWidth / 2, innerHeight / 2.3, short ? 90 : 160);
  let t = short ? 1000 : 0;
  const step = () => {
    t++;
    if (t === 30) burst(innerWidth * .2, innerHeight * .5, 80);
    if (t === 55) burst(innerWidth * .8, innerHeight * .45, 80);
    if (t < 240 && t % 6 === 0) parts.push({ x: Math.random() * innerWidth, y: -20, vx: (Math.random() - .5) * 2, vy: 2, w: 7, h: 11, rot: 0, vr: .2, c: colors[t % colors.length], life: 0 });
    ctx.clearRect(0, 0, innerWidth, innerHeight);
    for (const p of parts) {
      p.vy += .22; p.vx *= .985; p.vy *= .985; p.x += p.vx; p.y += p.vy; p.rot += p.vr; p.life++;
      ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.rot); ctx.fillStyle = p.c;
      if (p.heart) { ctx.font = '18px sans-serif'; ctx.fillText('💖', -9, 6); }
      else { ctx.scale(1, Math.cos(p.life * .15)); ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h); }
      ctx.restore();
    }
    for (let i = parts.length - 1; i >= 0; i--) if (parts[i].y > innerHeight + 40) parts.splice(i, 1);
    if (parts.length || (!short && t < 240)) confettiRAF = requestAnimationFrame(step);
    else ctx.clearRect(0, 0, innerWidth, innerHeight);
  };
  cancelAnimationFrame(confettiRAF);
  step();
}
function stopConfetti() {
  cancelAnimationFrame(confettiRAF);
  const cv = document.getElementById('confetti');
  cv.getContext('2d').clearRect(0, 0, cv.width, cv.height);
}

// ---------- Inicialização ----------
document.addEventListener('pointerdown', onPointerDown, { passive: false });
document.addEventListener('pointermove', onPointerMove, { passive: false });
document.addEventListener('pointerup', onPointerUp);
document.addEventListener('pointercancel', onPointerUp);
document.addEventListener('touchstart', onTouchStart, { passive: false });
document.addEventListener('touchmove', onTouchMove, { passive: false });
document.addEventListener('touchend', onTouchEnd);
document.addEventListener('touchcancel', onTouchEnd);
$app.addEventListener('click', onClick);
$toast.addEventListener('click', () => $toast.classList.add('hidden'));
document.addEventListener('visibilitychange', () => { 
  if (document.hidden) cancelDrag();
  else refresh();
});

async function init() {
  try {
    await loadPlayers();
    await loadScoreboard();
    const g = await loadCurrentGame();
    if (g) { setGame(g); ui.screen = g.status === 'playing' || g.state.host === ui.me ? 'game' : 'home'; }
    if (ui.me) connectRealtime();
    render();
    tickTimer = setInterval(tick, 250);
    setInterval(() => { if (ui.screen === 'game' && ui.game && !ui.game.state.finished) refresh({ force: false }); }, 15000);
  } catch (err) {
    $app.innerHTML = `<p class="loading">Não consegui conectar. Verifique a internet e recarregue.<br><small>${esc(err.message)}</small></p>`;
  }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}
init();
