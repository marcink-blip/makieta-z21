// Geometria toru – wspólna dla serwera i przeglądarki.
// Plan to siatka kafelków. Każdy kafelek ma "końce" w 8 kierunkach:
// 0=N, 1=NE, 2=E, 3=SE, 4=S, 5=SW, 6=W, 7=NW (końce ukośne leżą w narożnikach).
// Trasa (route) to para końców połączonych torem wewnątrz kafelka.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Track = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DX = [0, 1, 1, 1, 0, -1, -1, -1];
  const DY = [-1, -1, 0, 1, 1, 1, 0, -1];

  const TYPES = {
    straight:   { name: 'Tor prosty', routes: [[0, 4]] },
    curve:      { name: 'Łuk 45°', routes: [[0, 3]] },
    curve90:    { name: 'Łuk 90°', routes: [[0, 2]] },
    turnoutL:   { name: 'Rozjazd lewy', routes: [[0, 4], [0, 3]], acc: 'turnout' },
    turnoutR:   { name: 'Rozjazd prawy', routes: [[0, 4], [0, 5]], acc: 'turnout' },
    turnoutY:   { name: 'Rozjazd symetryczny', routes: [[0, 3], [0, 5]], acc: 'turnout' },
    crossing:   { name: 'Skrzyżowanie 90°', routes: [[0, 4], [2, 6]] },
    crossing45: { name: 'Skrzyżowanie 45°', routes: [[0, 4], [1, 5]] },
    // Rozjazdy krzyżowe na geometrii skrzyżowania 45°.
    // states: które trasy są przejezdne przy jednym napędzie (jeden adres DCC): 0 = na wprost, 1 = łuki
    sslip:      { name: 'Rozjazd krzyżowy pojedynczy', routes: [[0, 4], [1, 5], [0, 5]], acc: 'turnout', states: [[0, 1], [2]] },
    dslip:      { name: 'Rozjazd krzyżowy podwójny (angielski)', routes: [[0, 4], [1, 5], [0, 5], [1, 4]], acc: 'turnout', states: [[0, 1], [2, 3]] },
    buffer:     { name: 'Kozioł oporowy', routes: [[0]] },
    signal:     { name: 'Semafor', routes: [[0, 4]], acc: 'signal' },
    platform:   { name: 'Peron', routes: [] },
    label:      { name: 'Napis', routes: [] },
  };

  const key = (x, y) => x + ',' + y;

  function tileRoutes(tile) {
    const def = TYPES[tile.type];
    if (!def) return [];
    const r = tile.rot || 0;
    return def.routes.map((rt) => rt.map((d) => (d + r) % 8));
  }

  function tileEnds(tile) {
    const s = new Set();
    for (const rt of tileRoutes(tile)) for (const d of rt) s.add(d);
    return [...s];
  }

  function indexTiles(tiles) {
    const m = new Map();
    for (const t of tiles) m.set(key(t.x, t.y), t);
    return m;
  }

  // Sąsiad po końcu d: kafelek obok, o ile ma koniec skierowany z powrotem.
  function neighbor(tile, d, idx) {
    const t = idx.get(key(tile.x + DX[d], tile.y + DY[d]));
    if (!t) return null;
    const back = (d + 4) % 8;
    if (!tileEnds(t).includes(back)) return null;
    return { tile: t, dir: back };
  }

  // Końce, którymi można wyjechać z kafelka po wjeździe końcem `entry`.
  function exitsFrom(tile, entry) {
    const out = [];
    for (const rt of tileRoutes(tile)) {
      if (rt.length < 2) continue;
      if (rt[0] === entry) out.push(rt[1]);
      else if (rt[1] === entry) out.push(rt[0]);
    }
    return out;
  }

  // Graf sąsiedztwa odcinków: { blockId: [sąsiednie blockId] }.
  // Przechodzi przez kafelki bez odcinka (np. rozjazdy) zgodnie z trasami.
  function blockGraph(tiles) {
    const idx = indexTiles(tiles);
    const adj = {};
    for (const t of tiles) {
      if (!t.block) continue;
      adj[t.block] = adj[t.block] || new Set();
      for (const d of tileEnds(t)) {
        const seen = new Set();
        const stack = [];
        const n0 = neighbor(t, d, idx);
        if (n0) stack.push(n0);
        while (stack.length) {
          const { tile, dir } = stack.pop();
          const sk = key(tile.x, tile.y) + ':' + dir;
          if (seen.has(sk)) continue;
          seen.add(sk);
          if (tile.block) {
            if (tile.block !== t.block) adj[t.block].add(tile.block);
            continue;
          }
          for (const f of exitsFrom(tile, dir)) {
            const n = neighbor(tile, f, idx);
            if (n) stack.push(n);
          }
        }
      }
    }
    const out = {};
    for (const k of Object.keys(adj)) out[k] = [...adj[k]];
    return out;
  }

  // Końce odcinka: miejsca, w których tor wychodzi poza odcinek.
  // Strona 'A' = lewa (albo górna dla odcinków pionowych), 'B' = prawa (dolna).
  function blockEnds(tiles, bid, idx) {
    idx = idx || indexTiles(tiles);
    const own = tiles.filter((t) => t.block === bid);
    if (!own.length) return { axis: 'h', ends: [] };
    const xs = own.map((t) => t.x);
    const ys = own.map((t) => t.y);
    const axis = Math.max(...xs) - Math.min(...xs) >= Math.max(...ys) - Math.min(...ys) ? 'h' : 'v';
    const cx = xs.reduce((a, b) => a + b, 0) / xs.length;
    const cy = ys.reduce((a, b) => a + b, 0) / ys.length;
    const ends = [];
    for (const t of own) {
      for (const d of tileEnds(t)) {
        const n = neighbor(t, d, idx);
        if (n && n.tile.block === bid) continue;
        const px = t.x + DX[d] * 0.5;
        const py = t.y + DY[d] * 0.5;
        const side = axis === 'h' ? (px < cx ? 'A' : 'B') : (py < cy ? 'A' : 'B');
        ends.push({ x: t.x, y: t.y, d, side, n });
      }
    }
    return { axis, ends };
  }

  // ---------- trasy (drogi przebiegu) ----------
  // Najkrótsza droga po torach z pola `from` do pola `to`. Wynik: [{x, y, r}] – r = indeks trasy w kafelku.
  // avoid(tile) = true → tego pola nie wolno użyć (np. odcinek zajęty przez inny pociąg)
  // opts.startEnd / opts.endEnd – wymagany koniec wyjazdu z A i wjazdu do B (żeby objazd nie zmuszał do zawracania)
  function findPath(tiles, idx, from, to, avoid, opts) {
    opts = opts || {};
    const A = idx.get(key(from.x, from.y));
    const Z = idx.get(key(to.x, to.y));
    if (!A || !Z || A === Z) return null;
    const q = [];
    const prev = new Map();
    tileRoutes(A).forEach((r, ri) => {
      if (r.length < 2) return;
      for (const e of r) {
        if (opts.startEnd !== undefined && e !== opts.startEnd) continue;
        const n = neighbor(A, e, idx);
        if (!n) continue;
        const k = key(n.tile.x, n.tile.y) + ':' + n.dir;
        if (avoid && n.tile !== Z && avoid(n.tile)) continue;
        if (!prev.has(k)) { prev.set(k, { pk: null, x: A.x, y: A.y, r: ri }); q.push(n); }
      }
    });
    while (q.length) {
      const { tile, dir } = q.shift();
      const k = key(tile.x, tile.y) + ':' + dir;
      const rs = tileRoutes(tile);
      if (tile === Z && (opts.endEnd === undefined || dir === opts.endEnd)) {
        const path = [{ x: tile.x, y: tile.y, r: Math.max(0, rs.findIndex((r) => r.includes(dir))) }];
        let p = prev.get(k);
        while (p) { path.unshift({ x: p.x, y: p.y, r: p.r }); p = p.pk ? prev.get(p.pk) : null; }
        return path;
      }
      rs.forEach((r, ri) => {
        if (r.length < 2 || !r.includes(dir)) return;
        const out = r[0] === dir ? r[1] : r[0];
        const n = neighbor(tile, out, idx);
        if (!n) return;
        const nk = key(n.tile.x, n.tile.y) + ':' + n.dir;
        if (avoid && n.tile !== Z && avoid(n.tile)) return;
        if (!prev.has(nk)) { prev.set(nk, { pk: k, x: tile.x, y: tile.y, r: ri }); q.push(n); }
      });
    }
    return null;
  }

  // Kierunek, w którym droga wyjeżdża z pierwszego pola i wjeżdża do ostatniego.
  function pathEnds(idx, path) {
    if (!path || path.length < 2) return {};
    const A = idx.get(key(path[0].x, path[0].y));
    const Z = idx.get(key(path[path.length - 1].x, path[path.length - 1].y));
    const res = {};
    for (const e of tileEnds(A)) {
      const n = neighbor(A, e, idx);
      if (n && n.tile.x === path[1].x && n.tile.y === path[1].y) res.startEnd = e;
    }
    const pz = path[path.length - 2];
    for (const e of tileEnds(Z)) {
      const n = neighbor(Z, e, idx);
      if (n && n.tile.x === pz.x && n.tile.y === pz.y) res.endEnd = e;
    }
    return res;
  }

  // Jak ustawić zwrotnice dla drogi: [{acc, state}] + czy droga prowadzi przez rozjazd „w bok”.
  function pathSettings(idx, path) {
    const sets = [];
    let diverging = false;
    for (const p of path) {
      const t = idx.get(key(p.x, p.y));
      if (!t) continue;
      const def = TYPES[t.type];
      if (!def || def.acc !== 'turnout' || !t.acc) continue;
      if (t.type === 'dslip' && t.acc2) {
        const [a, b] = dslipStates(t, p.r);
        sets.push({ acc: t.acc, state: a }, { acc: t.acc2, state: b });
        if (p.r >= 2) diverging = true;
      } else if (def.states) {
        const s = Math.max(0, def.states.findIndex((set) => set.includes(p.r)));
        sets.push({ acc: t.acc, state: s });
        if (s === 1) diverging = true;
      } else {
        sets.push({ acc: t.acc, state: p.r });
        if (p.r === 1 || t.type === 'turnoutY') diverging = true;
      }
    }
    return { sets, diverging };
  }

  // Następny odcinek na drodze pociągu: wyjazd końcem `side` odcinka `bid`, dalej po torach
  // zgodnie z położeniem zwrotnic (accState(tile) → [s1, s2]). Zwraca id odcinka albo null.
  // Co jest za końcem `side` odcinka `bid` (po torach bez czujnika, zgodnie z położeniem zwrotnic):
  // { block } – następny odcinek, { deadEnd: true } – tor się kończy (kozioł / koniec toru), {} – nie wiadomo (pętla).
  function traceExit(tiles, idx, bid, side, accState) {
    const info = blockEnds(tiles, bid, idx);
    const ends = info.ends.filter((e) => e.side === side);
    if (!ends.length) return {};
    for (const end of ends) {
      let cur = end.n;
      if (!cur) return { deadEnd: true };
      const seen = new Set();
      while (cur) {
        const { tile, dir } = cur;
        const sk = key(tile.x, tile.y) + ':' + dir;
        if (seen.has(sk)) break;
        seen.add(sk);
        if (tile.block) { if (tile.block !== bid) return { block: tile.block }; break; }
        let routes = tileRoutes(tile).filter((r) => r.length === 2 && r.includes(dir));
        if (routes.length > 1) {
          // wjazd od strony iglic: decyduje ustawienie zwrotnicy
          const [s1, s2] = accState(tile);
          const act = activeRoutes(tile, s1, s2) || [];
          const all = tileRoutes(tile);
          const on = routes.filter((r) => act.some((i) => all[i] === r || (all[i][0] === r[0] && all[i][1] === r[1])));
          if (on.length) routes = on;
        }
        if (!routes.length) return { deadEnd: true }; // kozioł
        const r = routes[0];
        const out = r[0] === dir ? r[1] : r[0];
        cur = neighbor(tile, out, idx);
        if (!cur) return { deadEnd: true }; // koniec toru na planie
      }
    }
    return {};
  }

  function nextBlock(tiles, idx, bid, side, accState) {
    return traceExit(tiles, idx, bid, side, accState).block || null;
  }

  // Czy z danego końca odcinka (idąc po torach bez odcinka) dojedzie się do odcinka `target`?
  function endReaches(end, target, idx) {
    if (!end.n) return false;
    const seen = new Set();
    const stack = [end.n];
    while (stack.length) {
      const { tile, dir } = stack.pop();
      const sk = key(tile.x, tile.y) + ':' + dir;
      if (seen.has(sk)) continue;
      seen.add(sk);
      if (tile.block) { if (tile.block === target) return true; continue; }
      for (const f of exitsFrom(tile, dir)) { const n = neighbor(tile, f, idx); if (n) stack.push(n); }
    }
    return false;
  }

  // Niepołączone końce toru (do podświetlenia w edytorze).
  function openEnds(tiles) {
    const idx = indexTiles(tiles);
    const res = [];
    for (const t of tiles) {
      for (const d of tileEnds(t)) if (!neighbor(t, d, idx)) res.push({ x: t.x, y: t.y, d });
    }
    return res;
  }

  // Przejezdne trasy zwrotnicy dla stanu napędu s1 (i s2 – drugi napęd rozjazdu podwójnego).
  // Dwa napędy w rozjeździe podwójnym: s1 wybiera koniec N/NE, s2 koniec S/SW.
  const DSLIP2 = [[0, 2], [3, 1]];
  const DSLIP2_INV = [[0, 0], [1, 1], [0, 1], [1, 0]];
  function activeRoutes(tile, s1, s2) {
    const def = TYPES[tile.type];
    if (!def || def.acc !== 'turnout') return null;
    s1 = s1 ? 1 : 0;
    if (tile.type === 'dslip' && tile.acc2) {
      s2 = s2 ? 1 : 0;
      return [tile.swap ? DSLIP2[s2][s1] : DSLIP2[s1][s2]];
    }
    if (def.states) return def.states[Math.min(s1, def.states.length - 1)];
    return [Math.min(s1, def.routes.length - 1)];
  }

  // Stany obu napędów potrzebne do ustawienia trasy nr r rozjazdu podwójnego.
  function dslipStates(tile, r) {
    const [a, b] = DSLIP2_INV[r];
    return tile.swap ? [b, a] : [a, b];
  }

  return { DX, DY, TYPES, key, activeRoutes, dslipStates, blockEnds, endReaches, nextBlock, traceExit, findPath, pathSettings, pathEnds, DSLIP2, DSLIP2_INV, tileRoutes, tileEnds, indexTiles, neighbor, exitsFrom, blockGraph, openEnds };
});
