'use strict';
/* global Track, ICONS */
// Rysowanie planu toru w SVG (edytor i pulpit).
const Render = (() => {
  const T = Track;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const pt = (cx, cy, d, h) => [cx + T.DX[d] * h, cy + T.DY[d] * h];

  function routeD(cx, cy, h, r) {
    if (r.length === 1) { const [x, y] = pt(cx, cy, r[0], h); return `M${x} ${y}L${cx} ${cy}`; }
    const [x1, y1] = pt(cx, cy, r[0], h);
    const [x2, y2] = pt(cx, cy, r[1], h);
    if ((r[1] - r[0] + 8) % 8 === 4) return `M${x1} ${y1}L${x2} ${y2}`;
    return `M${x1} ${y1}Q${cx} ${cy} ${x2} ${y2}`;
  }

  // ctx: { color, cls, accState, accState2, sigGo, bed, panel }
  function tile(t, C, ctx = {}) {
    const cx = t.x * C + C / 2;
    const cy = t.y * C + C / 2;
    const h = C / 2;
    const rot = t.rot || 0;
    if (t.type === 'label') {
      return ctx.bed ? '' : `<text x="${t.x * C + 3}" y="${cy}" class="lbl" font-size="${C * 0.4}">${esc(t.text || 'Napis')}</text>`;
    }
    if (t.type === 'platform') {
      if (ctx.bed) return '';
      return `<rect x="${t.x * C - 0.5}" y="${cy - C * 0.2}" width="${C + 1}" height="${C * 0.4}" class="plat" transform="rotate(${(rot - 2) * 45} ${cx} ${cy})"/>`;
    }
    const def = T.TYPES[t.type];
    if (!def) return '';
    const routes = T.tileRoutes(t);
    if (ctx.bed) {
      let b = routes.map((r) => `<path d="${routeD(cx, cy, h, r)}" class="bed"/>`).join('');
      if (t.type === 'buffer') {
        const [ax, ay] = pt(cx, cy, (rot + 2) % 8, h * 0.45);
        const [bx, by] = pt(cx, cy, (rot + 6) % 8, h * 0.45);
        b += `<path d="M${ax} ${ay}L${bx} ${by}" class="bed"/>`;
      }
      return b;
    }
    const style = ctx.color ? ` style="stroke:${ctx.color}"` : '';
    const cls = ctx.cls || '';
    let s = '';
    if (def.acc === 'turnout') {
      const act = T.activeRoutes(t, ctx.accState || 0, ctx.accState2 || 0);
      routes.forEach((r, i) => { if (!act.includes(i)) s += `<path d="${routeD(cx, cy, h, r)}" class="trk off"/>`; });
      // w pulpicie rozjazd ustawiony „w bok” świeci na żółto
      const side = ctx.panel && !def.states && t.type !== 'turnoutY' && (ctx.accState || 0) === 1 && !/occ|run/.test(cls);
      for (const i of act) s += `<path d="${routeD(cx, cy, h, routes[i])}" class="trk ${cls}${side ? ' side' : ''}"${style}/>`;
      s += `<circle cx="${cx}" cy="${cy}" r="${C * 0.075}" class="tpivot"/>`;
    } else {
      for (const r of routes) s += `<path d="${routeD(cx, cy, h, r)}" class="trk ${cls}"${style}/>`;
    }
    if (t.type === 'buffer') {
      const [ax, ay] = pt(cx, cy, (rot + 2) % 8, h * 0.45);
      const [bx, by] = pt(cx, cy, (rot + 6) % 8, h * 0.45);
      s += `<path d="M${ax} ${ay}L${bx} ${by}" class="trk ${cls}"${style}/>`;
    }
    if (t.type === 'signal') {
      const side = (rot + 2) % 8;
      const k = rot % 2 ? 0.5 : 0.72;
      const [mx, my] = pt(cx, cy, side, h * k);
      const [bx, by] = pt(cx, cy, side, h * 0.12);
      const st = ctx.sigKind || (ctx.sigGo === undefined ? 'idle' : ctx.sigGo ? 'go' : 'stop');
      const hw = C * 0.2;
      const hh = C * 0.4;
      s += `<path d="M${bx} ${by}L${mx} ${my}" class="mast"/>` +
        `<g class="sighead ${st}"><rect x="${mx - hw / 2}" y="${my - hh / 2}" width="${hw}" height="${hh}" rx="${hw * 0.45}"/>` +
        `<circle cx="${mx}" cy="${my - hh * 0.22}" r="${hw * 0.3}" class="lr"/><circle cx="${mx}" cy="${my + hh * 0.22}" r="${hw * 0.3}" class="lg"/></g>`;
    }
    return s;
  }

  // Rodzaj obrazu sygnałowego do narysowania świateł: stop / go / slow (Hp2) / shunt (Sh1)
  function aspectKind(acc, idx) {
    const look = (acc.aspects[idx] || {}).look;
    if (look) return look; // wygląd wybrany ręcznie w ustawieniach semafora
    if (idx === Number(acc.stopAspect ?? 0)) return 'stop';
    const n = ((acc.aspects[idx] || {}).name || '').toLowerCase();
    if (/sh ?1|sh0|manew|rangier/.test(n)) return 'shunt';
    if (/^(vr ?0|ks ?2|s5)\b|następny stój/.test(n)) return 'warn';
    if (/hp ?2|ogranicz|zwoln|langsam/.test(n)) return 'slow';
    return 'go';
  }

  function blockAnchors(layout) {
    const m = {};
    for (const b of layout.blocks) {
      const ts = layout.tiles.filter((t) => t.block === b.id);
      if (!ts.length) continue;
      const ax = ts.reduce((a, t) => a + t.x, 0) / ts.length;
      const ay = ts.reduce((a, t) => a + t.y, 0) / ts.length;
      let best = ts[0];
      let bd = Infinity;
      for (const t of ts) { const d = (t.x - ax) ** 2 + (t.y - ay) ** 2; if (d < bd) { bd = d; best = t; } }
      m[b.id] = best;
    }
    return m;
  }

  function blockState(st, bid) {
    const rb = st && st.blocks[bid];
    if (!rb || !rb.occupied) return 'free';
    const moving = Object.values(st.locos).some((l) => l.block === bid && l.step > 0);
    return moving ? 'run' : 'occ';
  }

  // o: { mode: 'edit'|'panel', C, sel, grid }
  function inner(layout, st, o) {
    const C = o.C || 40;
    const W = layout.settings.gridW;
    const H = layout.settings.gridH;
    const panel = o.mode === 'panel';
    const blocks = Object.fromEntries(layout.blocks.map((b) => [b.id, b]));
    // filtr w układzie współrzędnych planu – inaczej poziome/pionowe linie (zerowa wysokość) znikają
    let s = `<defs><filter id="glow" filterUnits="userSpaceOnUse" x="0" y="0" width="${W * C}" height="${H * C}"><feGaussianBlur stdDeviation="${C * 0.07}" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>`;
    if (!panel) {
      const g = o.grid || 'lines';
      if (g === 'lines') {
        s += `<pattern id="gmin" width="${C}" height="${C}" patternUnits="userSpaceOnUse"><path d="M${C} 0H0V${C}" class="gline"/></pattern>` +
          `<pattern id="gmaj" width="${C * 5}" height="${C * 5}" patternUnits="userSpaceOnUse"><path d="M${C * 5} 0H0V${C * 5}" class="gmajor"/></pattern></defs>`;
        s += `<rect width="${W * C}" height="${H * C}" fill="url(#gmin)"/><rect width="${W * C}" height="${H * C}" fill="url(#gmaj)"/>`;
        s += `<rect x="0.5" y="0.5" width="${W * C - 1}" height="${H * C - 1}" class="gborder"/>`;
      } else if (g === 'dots') {
        s += `<pattern id="gdots" width="${C}" height="${C}" patternUnits="userSpaceOnUse"><circle cx="0" cy="0" r="1.3" class="gdot"/></pattern></defs>`;
        s += `<rect width="${W * C}" height="${H * C}" fill="url(#gdots)"/>`;
      } else s += '</defs>';
    } else s += '</defs>';

    // perony i napisy pod torami
    for (const t of layout.tiles) if (t.type === 'platform') s += tile(t, C, {});
    // podsypka
    for (const t of layout.tiles) s += tile(t, C, { bed: true });
    const sorted = [...layout.tiles].filter((t) => t.type !== 'platform').sort((a, b) => (a.block ? 1 : 0) - (b.block ? 1 : 0));
    for (const t of sorted) {
      const ctx = { panel };
      if (t.acc) {
        ctx.accState = st && st.acc ? st.acc[t.acc] || 0 : 0;
        if (t.acc2) ctx.accState2 = st && st.acc ? st.acc[t.acc2] || 0 : 0;
        if (t.type === 'signal') {
          ctx.sigGo = st ? !!(st.acc && st.acc[t.acc]) : undefined;
          const acc = layout.accessories.find((q) => q.id === t.acc);
          const ai = st && st.aspect ? st.aspect[t.acc] : undefined;
          if (acc && Array.isArray(acc.aspects) && ai !== undefined) ctx.sigKind = aspectKind(acc, ai);
        }
      }
      if (t.type === 'signal' && !t.acc && st && t.block) ctx.sigGo = !(st.blocks[t.block] && st.blocks[t.block].stop);
      if (t.block && blocks[t.block]) {
        if (!panel) ctx.color = blocks[t.block].color;
        else ctx.cls = 'blk ' + blockState(st, t.block);
      } else if (panel) ctx.cls = 'none';
      s += tile(t, C, ctx);
    }
    if (!panel) {
      for (const e of T.openEnds(layout.tiles)) {
        const [x, y] = pt(e.x * C + C / 2, e.y * C + C / 2, e.d, C / 2);
        s += `<circle cx="${x}" cy="${y}" r="${C * 0.09}" class="openend"/>`;
      }
      if (o.sel) s += `<rect x="${o.sel.x * C + 1}" y="${o.sel.y * C + 1}" width="${C - 2}" height="${C - 2}" rx="4" class="selrect"/>`;
    }
    // ustawione trasy (zielone) i podgląd nowej trasy
    const drawPath = (path, cls) => {
      for (const p of path || []) {
        const t = layout.tiles.find((q) => q.x === p.x && q.y === p.y);
        const r = t && T.tileRoutes(t)[p.r];
        if (r && r.length === 2) s += `<path d="${routeD(p.x * C + C / 2, p.y * C + C / 2, C / 2, r)}" class="${cls}"/>`;
      }
    };
    for (const path of o.trainPaths || []) drawPath(path, 'trainpath');
    for (const path of o.routes || []) drawPath(path, 'routeon');
    if (o.preview) drawPath(o.preview, 'routeprev');
    if (o.pickFrom) s += `<circle cx="${o.pickFrom.x * C + C / 2}" cy="${o.pickFrom.y * C + C / 2}" r="${C * 0.22}" class="pickdot"/>`;

    // etykiety odcinków i lokomotyw
    const anchors = blockAnchors(layout);
    const cab = (typeof ICONS !== 'undefined' && ICONS.cab) || '';
    for (const b of layout.blocks) {
      const a = anchors[b.id];
      if (!a) continue;
      const x = a.x * C + C / 2;
      const rb = st && st.blocks[b.id];
      const stop = !!(rb && rb.stop);
      const here = panel && st ? Object.values(st.locos).filter((l) => l.block === b.id) : [];
      const fs = C * (panel ? 0.26 : 0.3);
      const label = (stop ? 'STOP · ' : '') + b.name;
      const bw = label.length * fs * 0.56 + C * 0.5;
      const bh = C * (panel ? 0.4 : 0.46);
      // pulpit: etykieta leży na torze (jak na schemacie), edytor: pod torem
      const cy = a.y * C + C / 2;
      // pulpit: etykieta na torze; gdy stoi tam lokomotywa – jej znacznik zastępuje etykietę, a STOP idzie nad tor
      const ly = panel ? (here.length ? cy - C * 0.62 : cy) : a.y * C + C + C * 0.42;
      if (!panel || !here.length || stop) {
        s += `<g class="bl${stop ? ' stop' : ''}"><rect x="${x - bw / 2}" y="${ly - bh / 2}" width="${bw}" height="${bh}" rx="${bh / 2}" class="bbadge"/>` +
          `<text x="${x}" y="${ly}" class="blabel" font-size="${fs}" text-anchor="middle">${esc(label)}</text></g>`;
      }
      // lokomotywa, która zjechała z tego odcinka na tor bez czujnika – przerywany znacznik nad torem
      const lost = panel && st ? Object.values(st.locos).filter((l) => !l.block && l.lastBlock === b.id) : [];
      lost.forEach((l, i) => {
        const loco = layout.locos.find((q) => q.address === l.address);
        const txt = `${loco ? loco.name : 'Lok ' + l.address} · poza odcinkiem`;
        const lfs = C * 0.26;
        const lh = C * 0.48;
        const lw = txt.length * lfs * 0.58 + C * 0.5;
        const ly2 = cy - C * (stop ? 1.25 : 0.68) - i * (lh + C * 0.1) - lh / 2;
        s += `<g class="lchip lost"><rect x="${x - lw / 2}" y="${ly2}" width="${lw}" height="${lh}" rx="${lh / 2}"/>` +
          `<text x="${x}" y="${ly2 + lh / 2}" font-size="${lfs}" text-anchor="middle">${esc(txt)}</text></g>`;
      });
      if (!here.length) continue;
      const cfs = C * 0.3;
      const ch = C * 0.6;
      const is = C * 0.38;
      const chips = here.map((l) => {
        const loco = layout.locos.find((q) => q.address === l.address);
        const name = loco ? loco.name : 'Lok ' + l.address;
        const v = (st.blockAxis && st.blockAxis[b.id]) === 'v';
        const arrow = l.towards === 'A' ? (v ? ' ▲' : ' ◀') : l.towards === 'B' ? (v ? ' ▼' : ' ▶') : '';
        const txt = (l.step ? `${name}  ${Math.round(l.cms * 3.132)} km/h` : name) + arrow;
        return { l, txt, w: txt.length * cfs * 0.58 + C * 1.0 };
      });
      const gap = C * 0.15;
      let x0 = x - (chips.reduce((t, c) => t + c.w, 0) + gap * (chips.length - 1)) / 2;
      for (const c of chips) {
        const l = c.l;
        const cls = l.stop && !l.stop.done ? 'braking' : l.step ? 'moving' : 'still';
        const yy = cy - ch / 2;
        s += `<g class="lchip ${cls}"><rect x="${x0}" y="${yy}" width="${c.w}" height="${ch}" rx="${C * 0.18}"/>` +
          `<svg x="${x0 + C * 0.16}" y="${yy + (ch - is) / 2}" width="${is}" height="${is}" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lic">${cab}</svg>` +
          `<text x="${x0 + C * 0.64}" y="${yy + ch / 2}" font-size="${cfs}">${esc(c.txt)}</text></g>`;
        x0 += c.w + gap;
      }
    }
    return s;
  }

  // Obszar zajęty przez narysowane elementy (+1 pole marginesu) – w jednostkach SVG.
  function cropBox(layout, C) {
    if (!layout.tiles.length) return { x: 0, y: 0, w: layout.settings.gridW * C, h: layout.settings.gridH * C };
    const xs = layout.tiles.map((t) => t.x);
    const ys = layout.tiles.map((t) => t.y);
    const x0 = Math.max(0, Math.min(...xs) - 1);
    const y0 = Math.max(0, Math.min(...ys) - 2);
    const x1 = Math.min(layout.settings.gridW, Math.max(...xs) + 2);
    const y1 = Math.min(layout.settings.gridH, Math.max(...ys) + 2);
    return { x: x0 * C, y: y0 * C, w: (x1 - x0) * C, h: (y1 - y0) * C };
  }

  function svg(layout, st, o) {
    const C = o.C || 40;
    const vb = o.vb || { x: 0, y: 0, w: layout.settings.gridW * C, h: layout.settings.gridH * C };
    const size = o.fixed ? ` width="${vb.w}" height="${vb.h}"` : '';
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb.x} ${vb.y} ${vb.w} ${vb.h}"${size} preserveAspectRatio="xMidYMid meet" class="tracksvg ${o.mode}" style="--tw:${C * 0.1}px">${inner(layout, st, o)}</svg>`;
  }

  function icon(type, rot) {
    const C = 32;
    const t = { x: 0, y: 0, type, rot: type === 'label' ? 0 : rot, text: 'Aa' };
    return `<svg viewBox="0 0 ${C} ${C}" width="${C}" height="${C}" class="tracksvg icon" style="--tw:${C * 0.1}px">${tile(t, C, { sigGo: true })}</svg>`;
  }

  return { svg, inner, icon, tile, esc, cropBox, aspectKind };
})();
