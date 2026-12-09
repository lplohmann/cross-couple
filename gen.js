// Gerador de tabuleiro de palavras cruzadas (8 colunas x 12 linhas)
export const COLS = 8, ROWS = 12;

function shuffle(a, rnd) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function tryBuild(keys, rnd, maxWords) {
  const g = Array.from({ length: ROWS }, () => Array(COLS).fill(null));
  const dirs = Array.from({ length: ROWS }, () => Array(COLS).fill(''));
  const placed = [];
  const used = new Set();
  const at = (r, c) => (r < 0 || c < 0 || r >= ROWS || c >= COLS ? null : g[r][c]);

  function canPlace(w, r, c, dir) {
    const dr = dir === 'V' ? 1 : 0, dc = dir === 'H' ? 1 : 0;
    const er = r + dr * (w.length - 1), ec = c + dc * (w.length - 1);
    if (r < 0 || c < 0 || er >= ROWS || ec >= COLS) return -1;
    if (at(r - dr, c - dc) !== null || at(er + dr, ec + dc) !== null) return -1;
    let cross = 0;
    for (let i = 0; i < w.length; i++) {
      const rr = r + dr * i, cc = c + dc * i, cur = g[rr][cc];
      if (cur !== null) {
        if (cur !== w[i]) return -1;
        // a letra só pode ser compartilhada com uma palavra na outra direção
        // (impede MAR / MARCA / MARCAS uma em cima da outra)
        if (dirs[rr][cc].includes(dir)) return -1;
        cross++;
      } else {
        // vizinhos perpendiculares precisam estar vazios
        if (at(rr + dc, cc + dr) !== null || at(rr - dc, cc - dr) !== null) return -1;
      }
    }
    if (cross === w.length) return -1;
    return cross;
  }

  function put(w, r, c, dir) {
    const dr = dir === 'V' ? 1 : 0, dc = dir === 'H' ? 1 : 0;
    for (let i = 0; i < w.length; i++) {
      g[r + dr * i][c + dc * i] = w[i];
      dirs[r + dr * i][c + dc * i] += dir;
    }
    placed.push({ w, r, c, dir });
    used.add(w);
  }

  // primeira palavra
  const first = keys.find(k => k.length >= 6 && k.length <= 8);
  const fdir = rnd() < 0.5 ? 'H' : 'V';
  if (fdir === 'H') put(first, Math.floor(rnd() * ROWS), 0, 'H');
  else put(first, Math.floor(rnd() * (ROWS - first.length + 1)), Math.floor(rnd() * COLS), 'V');

  let fails = 0;
  while (placed.length < maxWords && fails < 4) {
    let best = null, bestScore = -1;
    const start = Math.floor(rnd() * Math.max(1, keys.length - 600));
    for (const w of keys.slice(start, start + 600)) {
      if (used.has(w)) continue;
      for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) {
        const cell = g[r][c];
        if (cell === null) continue;
        for (let i = 0; i < w.length; i++) {
          if (w[i] !== cell) continue;
          for (const dir of ['H', 'V']) {
            const sr = dir === 'V' ? r - i : r, sc = dir === 'H' ? c - i : c;
            const x = canPlace(w, sr, sc, dir);
            if (x > 0) {
              const s = x * 10 - w.length * 1.5 + rnd() * 8;
              if (s > bestScore) { bestScore = s; best = { w, r: sr, c: sc, dir }; }
            }
          }
        }
      }
    }
    if (best) { put(best.w, best.r, best.c, best.dir); fails = 0; } else fails++;
  }
  return { g, placed };
}

// Retorna { solution: string[ROWS][COLS] (letra ou ''), words: [{w,r,c,dir,display}], revealed: bool[][] }
export function generateBoard(dict, rnd = Math.random, minW = 18, maxW = 24) {
  const all = Object.keys(dict);
  let best = null;
  for (let attempt = 0; attempt < 400; attempt++) {
    const keys = shuffle(all.slice(0, 5000), rnd);
    const target = minW + Math.floor(rnd() * (maxW - minW + 1));
    const res = tryBuild(keys, rnd, target);
    if (!best || res.placed.length > best.placed.length) best = res;
    if (res.placed.length >= minW) { best = res; break; }
  }
  const solution = best.g.map(row => row.map(x => x || ''));
  const words = best.placed.map(p => ({ ...p, display: dict[p.w] }));
  // Decide quais letras já aparecem no tabuleiro (~30%), garantindo pelo menos 1 por palavra
  const revealed = solution.map(row => row.map(() => false));
  const cells = [];
  solution.forEach((row, r) => row.forEach((x, c) => { if (x) cells.push([r, c]); }));
  shuffle(cells, rnd);
  const nReveal = Math.round(cells.length * 0.3);
  for (let i = 0; i < nReveal; i++) revealed[cells[i][0]][cells[i][1]] = true;
  // Ajusta até valer para TODAS as palavras ao mesmo tempo: cada uma com pelo menos
  // 1 letra visível e nenhuma já completa. (Antes o ajuste de uma palavra podia
  // completar outra que já tinha sido verificada, como aconteceu com ECO.)
  const cellsOf = p => Array.from(p.w, (_, i) => (p.dir === 'V' ? [p.r + i, p.c] : [p.r, p.c + i]));
  const wordsAt = new Map();
  words.forEach(p => cellsOf(p).forEach(([r, c]) => {
    const k = r * COLS + c;
    if (!wordsAt.has(k)) wordsAt.set(k, []);
    wordsAt.get(k).push(p);
  }));
  const shown = p => cellsOf(p).filter(([r, c]) => revealed[r][c]).length;
  for (let pass = 0; pass < 50; pass++) {
    let changed = false;
    for (const p of words) {
      const cs = cellsOf(p), n = shown(p);
      if (n === 0) {
        // revela uma letra que não complete nenhuma palavra que cruza
        const ok = cs.filter(([r, c]) => (wordsAt.get(r * COLS + c) || []).every(q => q === p || shown(q) < q.w.length - 1));
        const pick = (ok.length ? ok : cs)[Math.floor(rnd() * (ok.length ? ok.length : cs.length))];
        revealed[pick[0]][pick[1]] = true;
        changed = true;
      } else if (n === cs.length) {
        // esconde uma letra que não deixe uma palavra que cruza sem nenhuma letra visível
        const ok = cs.filter(([r, c]) => (wordsAt.get(r * COLS + c) || []).every(q => q === p || shown(q) > 1));
        const pick = (ok.length ? ok : cs)[Math.floor(rnd() * (ok.length ? ok.length : cs.length))];
        revealed[pick[0]][pick[1]] = false;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return { solution, words, revealed };
}
