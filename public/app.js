'use strict';
/* global Track, Render */

// ============================================================
//  Rdzeń: stan, API, zapis
// ============================================================
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = Render.esc;
const uid = (p) => p + Math.random().toString(36).slice(2, 8);
const COLORS = ['#4e9af1', '#f1a14e', '#5cc98a', '#c77dde', '#e8d35a', '#5ad1d1', '#ef6f8a', '#9aa5ff', '#a3d977', '#f08c5a'];
const APP_VERSION = '0.10.2'; // musi się zgadzać z VERSION w server/index.js
const KMH = 3.132; // cm/s na makiecie HO (1:87) -> km/h w skali

function lsGet(k) { try { return localStorage.getItem('mk_' + k); } catch (_) { return null; } }
function lsSet(k, v) { try { localStorage.setItem('mk_' + k, v); } catch (_) { /* brak */ } }

const S = {
  layout: null,
  st: null,
  dirty: false,
  tab: lsGet('tab') || 'panel',
  ed: { grid: lsGet('grid') || 'lines', tool: 'select', rot: 2, sel: null, block: '', zoom: Number(lsGet('zoom')) || 40, drag: false, last: null },
  loco: null,
  pop: null,
  dragging: null,
  cv: { mode: 'prog', cv: 1, value: '', result: null, busy: false },
  cal: { block: '', step: 40, cm: '' },
};

async function api(url, body, method) {
  const r = await fetch(url, {
    method: method || (body ? 'POST' : 'GET'),
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'Błąd ' + r.status);
  return j;
}

async function cmd(c, okMsg) {
  try {
    const r = await api('/api/cmd', c);
    if (okMsg) toast(okMsg, 'ok');
    return r;
  } catch (e) {
    toast(e.message, 'err');
    return null;
  }
}

let saveTimer = null;
function changed(rerender) {
  S.dirty = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 500);
  if (rerender) render();
}
// Identyfikator tej karty przeglądarki – serwer odsyła go przy zmianie projektu,
// żeby inne otwarte karty wiedziały, że mają nieaktualną kopię.
const CLIENT_ID = Math.random().toString(36).slice(2, 10);
let saving = null;
async function saveNow() {
  clearTimeout(saveTimer);
  if (saving) { await saving; if (!S.dirty) return; } // zapisy po kolei – inaczej drugi miałby starą wersję
  if (!S.dirty) return;
  S.dirty = false;
  saving = (async () => {
    try {
      const r = await fetch('/api/layout', { method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Client': CLIENT_ID }, body: JSON.stringify(S.layout) });
      const j = await r.json().catch(() => ({}));
      if (r.status === 409 && j.layout) {
        S.layout = j.layout;
        S.dirty = false;
        toast('Projekt był zmieniony w innej karcie lub oknie – wczytano aktualną wersję. Ostatnia zmiana z tej karty nie została zapisana, powtórz ją.', 'err');
        render();
        return;
      }
      if (!r.ok) throw new Error(j.error || 'Błąd ' + r.status);
      if (j.rev) S.layout._rev = j.rev;
    } catch (e) { S.dirty = true; toast('Nie zapisano: ' + e.message, 'err'); }
  })();
  try { await saving; } finally { saving = null; }
}

// Inna karta zapisała projekt – pobierz świeżą kopię (chyba że tu są niezapisane zmiany)
async function reloadLayout() {
  if (S.dirty || saving) return;
  try {
    S.layout = await api('/api/layout');
    if (S.tab === 'panel' || S.tab === 'plan') render(); else softRender();
  } catch (_) { /* spróbujemy przy następnym zdarzeniu */ }
}

function toast(msg, kind = 'info') {
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), kind === 'err' ? 6000 : 3000);
}

// ============================================================
//  Pomocnicze
// ============================================================
const L = () => S.layout;
const blockById = (id) => L().blocks.find((b) => b.id === id);
const locoByAddr = (a) => L().locos.find((l) => l.address === Number(a));
const accById = (id) => L().accessories.find((a) => a.id === id);
const locoName = (a) => locoByAddr(a)?.name || 'Lok ' + a;
const blockName = (id) => blockById(id)?.name || '—';
const tileAt = (x, y) => L().tiles.find((t) => t.x === x && t.y === y);
const selTile = () => (S.ed.sel ? tileAt(S.ed.sel.x, S.ed.sel.y) : null);
const fmt = (n, d = 1) => (n === null || n === undefined || isNaN(n) ? '—' : Number(n).toLocaleString('pl-PL', { maximumFractionDigits: d }));
const nowSrv = () => Date.now() + (S.clockOff || 0);

function maxStep(l) { return l.steps === 14 ? 14 : l.steps === 28 ? 28 : 126; }

function speedCms(l, step) {
  if (!step) return 0;
  const pts = (l.speedTable || []).filter((p) => p.step > 0 && p.cms > 0).sort((a, b) => a.step - b.step);
  if (!pts.length) return ((l.vmaxCms || 40) * step) / maxStep(l);
  const all = [{ step: 0, cms: 0 }, ...pts];
  for (let i = 1; i < all.length; i++) {
    if (step <= all[i].step) { const a = all[i - 1]; const b = all[i]; return a.cms + ((b.cms - a.cms) * (step - a.step)) / (b.step - a.step); }
  }
  const last = all[all.length - 1];
  return (last.cms * step) / last.step;
}

function brakeCm(l, step) {
  if (!step) return 0;
  const len = Number(l.lengthCm) || 0;
  const det = Number(l.detLen) || 0;
  const front = len > det && det > 0 ? (len - det) / 2 : 0;
  return brakeRaw(l, step) + front + (Number(l.stopOffset) || 0);
}

function brakeRaw(l, step) {
  const v = speedCms(l, step);
  const latency = (v * (L().settings.latencyMs ?? 150)) / 1000;
  const pts = (l.brakeTable || []).filter((p) => p.step > 0 && p.cm >= 0);
  if (pts.length) {
    const near = pts.reduce((b, p) => (Math.abs(p.step - step) < Math.abs(b.step - step) ? p : b));
    const vm = speedCms(l, near.step) || 1;
    let d = near.cm * (v / vm) ** 2;
    if (near.cv4 !== undefined && near.cv4 !== null && Number(near.cv4) !== Number(l.cv4 || 0)) {
      const T = (cv) => ((Number(cv) || 0) * 0.896 * step) / maxStep(l);
      d += (v * (T(l.cv4) - T(near.cv4))) / 2;
    }
    return Math.max(0, d);
  }
  const t = ((l.cv4 || 0) * 0.896 * step) / maxStep(l);
  return (v * t) / 2 + latency;
}

// Kierunek na planie: strona A = lewo/góra, B = prawo/dół (zależnie od ułożenia odcinka)
function dirArrow(bid, side) {
  const v = (S.st?.blockAxis?.[bid] || 'h') === 'v';
  return side === 'A' ? (v ? '▲' : '◀') : side === 'B' ? (v ? '▼' : '▶') : '';
}
function dirLabel(bid, side) {
  const v = (S.st?.blockAxis?.[bid] || 'h') === 'v';
  if (side === 'A') return v ? '▲ jadące w górę' : '◀ jadące w lewo';
  if (side === 'B') return v ? '▼ jadące w dół' : '▶ jadące w prawo';
  return 'w obu kierunkach';
}
function stopDirSelect(path, bid, value) {
  return `<select data-path="${path}" data-re title="Których pociągów dotyczy STOP i ograniczenie prędkości">${['both', 'A', 'B'].map((k) => `<option value="${k}" ${(value || 'both') === k ? 'selected' : ''}>${dirLabel(bid, k === 'both' ? null : k)}</option>`).join('')}</select>`;
}
// po której stronie odcinka stoi semafor na planie → których pociągów dotyczy
function signalSideFromPlan(a) {
  const t = L().tiles.find((x) => x.acc === a.id);
  const own = L().tiles.filter((x) => x.block === a.block);
  if (!t || !own.length) return null;
  const v = (S.st?.blockAxis?.[a.block] || 'h') === 'v';
  const c = own.reduce((s, x) => s + (v ? x.y : x.x), 0) / own.length;
  return (v ? t.y : t.x) < c ? 'A' : 'B';
}

function blockOptions(sel, withNone = true) {
  return (withNone ? `<option value="">— brak —</option>` : '') +
    L().blocks.map((b) => `<option value="${b.id}" ${b.id === sel ? 'selected' : ''}>${esc(b.name)}${b.length ? ` (${b.length} cm)` : ''}</option>`).join('');
}
function locoOptions(sel) {
  return L().locos.map((l) => `<option value="${l.address}" ${Number(sel) === l.address ? 'selected' : ''}>${esc(l.name)} (adr. ${l.address})</option>`).join('');
}

function newBlock(name) {
  const n = L().blocks.length + 1;
  const b = { id: uid('b'), name: name || `Odcinek ${n}`, length: 100, color: COLORS[(n - 1) % COLORS.length], stopMargin: L().settings.stopMargin ?? 10, autoResume: true };
  L().blocks.push(b);
  return b;
}

function logHTML(n) {
  const log = (S.st?.log || []).slice(-n).reverse();
  if (!log.length) return '<div class="muted small">Brak wpisów</div>';
  return log.map((e) => `<div class="logline ${e.level}"><time>${new Date(e.t).toLocaleTimeString('pl-PL')}</time><span>${esc(e.msg)}</span></div>`).join('');
}

// ============================================================
//  Powiązanie pól formularzy z projektem (data-path)
// ============================================================
function resolvePath(root, path) {
  const segs = path.split('.');
  let o = root;
  for (let i = 0; i < segs.length - 1; i++) {
    const s = segs[i];
    if (s.includes('#')) { const [k, id] = s.split('#'); o = o[k].find((x) => String(x.id) === id); }
    else { if (o[s] === undefined) o[s] = {}; o = o[s]; }
    if (!o) return null;
  }
  return { obj: o, key: segs[segs.length - 1] };
}

function readValue(el) {
  let v = el.type === 'checkbox' ? el.checked : el.value;
  const t = el.dataset.type;
  if (t === 'num') v = v === '' ? null : parseFloat(String(v).replace(',', '.'));
  if (t === 'int') v = v === '' ? null : parseInt(v, 10);
  if (t === 'bool') v = v === '1' || v === true;
  if ((t === 'num' || t === 'int') && Number.isNaN(v)) v = null;
  return v;
}

document.addEventListener('change', (e) => {
  const el = e.target;
  if (el.dataset.path) {
    const r = resolvePath(S.layout, el.dataset.path);
    if (!r) return;
    const v = readValue(el);
    if (v === null) delete r.obj[r.key]; else r.obj[r.key] = v;
    changed(el.dataset.re !== undefined);
    if (el.dataset.redraw !== undefined) redrawPlan();
    return;
  }
  if (el.dataset.ui) {
    const r = resolvePath(S, el.dataset.ui);
    if (r) r.obj[r.key] = readValue(el);
    return;
  }
  if (el.dataset.photo) { uploadPhoto(el.dataset.photo, el.files[0]); return; }
  const a = el.dataset.actChange;
  if (a && ACTC[a]) ACTC[a](el, e);
});

document.addEventListener('input', (e) => {
  const el = e.target;
  if (el.classList.contains('thr-range')) {
    const box = el.closest('.thr');
    box.querySelector('.thr-step').textContent = el.value;
    el.style.setProperty('--p', (el.value / el.max) * 100 + '%');
    sendSpeed(Number(box.dataset.addr), Number(el.value));
  } else if (el.dataset.actInput === 'zoom') {
    S.ed.zoom = Number(el.value);
    lsSet('zoom', el.value);
    redrawPlan();
  }
});

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (S.pop && !e.target.closest('#pop') && !e.target.closest('#panelSvg')) closePop();
  if (!el) return;
  const fn = ACT[el.dataset.act];
  if (fn) fn(el, e);
});

document.addEventListener('pointerdown', (e) => {
  if (e.target.classList?.contains('thr-range')) S.dragging = Number(e.target.closest('.thr').dataset.addr);
});
document.addEventListener('pointerup', () => { S.dragging = null; });

// ============================================================
//  Zakładki
// ============================================================
const TABS = {
  panel: { title: 'Sterowanie', icon: 'dashboard', sub: 'Jazda i sterowanie makietą na żywo', render: renderPanel, mount: mountPanel, live: livePanel },
  plan: { title: 'Projekt toru', icon: 'route', sub: 'Rysowanie planu i podział na odcinki', render: renderPlan, mount: mountPlan, live: () => {} },
  blocks: { title: 'Odcinki', icon: 'blocks', sub: 'Odcinki izolowane, długości i czujniki', render: renderBlocks },
  locos: { title: 'Lokomotywy', icon: 'train', sub: 'Tabor, kalibracja i programowanie CV', render: renderLocos },
  acc: { title: 'Akcesoria', icon: 'signal', sub: 'Zwrotnice, semafory i inne odbiorniki', render: renderAcc },
  auto: { title: 'Automatyka', icon: 'auto', sub: 'Zatrzymywanie i wahadła', render: renderAuto },
  central: { title: 'Centralka', icon: 'router', sub: 'Połączenie z Z21 i detektory', render: renderCentral },
};

function render() {
  if (!TABS[S.tab]) S.tab = 'panel';
  $('#tabs').innerHTML = Object.entries(TABS).map(([k, t]) => `<button class="${k === S.tab ? 'on' : ''}" data-act="tab" data-tab="${k}" title="${t.title}">${ic(t.icon)}<span>${t.title}</span></button>`).join('');
  const t = TABS[S.tab];
  document.title = `${t.title} · Makieta HO`;
  $('#main').innerHTML = t.render();
  if (t.mount) t.mount();
  liveTop();
}

let softT = 0;
function softRender() {
  if (softT) return;
  softT = setTimeout(() => {
    softT = 0;
    const a = document.activeElement;
    if (a && a.closest('#main') && a.matches('input, select, textarea')) return;
    const y = window.scrollY;
    render();
    window.scrollTo(0, y);
  }, 350);
}

function onState() {
  liveTop();
  const t = TABS[S.tab];
  if (t.live) t.live(); else softRender();
}

function themeIcon() {
  const b = $('#themeBtn');
  if (b) b.innerHTML = ic(document.documentElement.dataset.theme === 'light' ? 'moon' : 'sun');
}

function liveTop() {
  const c = S.st?.conn;
  if (!c) return;
  const pill = $('#connPill');
  pill.className = 'conn ' + (c.online ? 'on' : 'off');
  pill.innerHTML = ic('wifi') + '<span>' + (c.online ? (c.mode === 'sim' ? 'Symulator' : 'Połączono (Z21)') : 'Brak połączenia') + '</span>';
  const pb = $('#powerBtn');
  const t = c.track || {};
  const alarm = t.short || t.estop;
  pb.className = 'power ' + (alarm ? 'alarm' : t.power ? 'on' : 'off');
  pb.innerHTML = ic(t.short ? 'bolt' : 'power') + `<span>${t.short ? 'Zwarcie' : t.estop ? 'Zatrzymano – wznów' : t.power ? 'Tor zasilony' : 'Tor wyłączony'}</span>`;
  const sys = c.sys;
  $('#trackStat').innerHTML = c.online && sys ? `${ic('gauge')}${fmt(sys.mainCurrent, 0)} mA · ${fmt((sys.vccVoltage || 0) / 1000)} V` : '';
}

// ============================================================
//  PROJEKT TORU (edytor)
// ============================================================
function renderPlan() {
  const ed = S.ed;
  const st = L().settings;
  const tools = [['select', ic('pointer'), 'Zaznacz (V)'], ['erase', ic('eraser'), 'Gumka (E)'], ['block', ic('brush'), 'Przypisz odcinek (B)']];
  const tileTools = Object.entries(Track.TYPES);
  const rotBtns = (act, val) => `<div class="rotrow"><span class="muted small">Obrót</span>
      <button class="iconbtn sm" data-act="${act}" data-d="-1" title="Obróć w lewo">${ic('rotl')}</button><b>${val * 45}°</b>
      <button class="iconbtn sm" data-act="${act}" data-d="1" title="Obróć w prawo">${ic('rotr')}</button><kbd>R</kbd></div>`;
  return `<div class="plan-wrap">
    <aside class="card plan-side">
      <h3>Narzędzia</h3>
      <div class="tools">${tools.map(([k, ic, t]) => `<button class="tool ${ed.tool === k ? 'on' : ''}" data-act="tool" data-tool="${k}" title="${t}">${ic}</button>`).join('')}</div>
      <h3>Elementy toru</h3>
      <div class="tools">${tileTools.map(([k, d]) => `<button class="tool ${ed.tool === k ? 'on' : ''}" data-act="tool" data-tool="${k}" title="${d.name}">${Render.icon(k, ed.rot)}</button>`).join('')}</div>
      ${rotBtns('rot', ed.rot)}
      ${ed.tool === 'block' ? `<h3>Odcinek do przypisania</h3>
        <div class="row"><select data-act-change="ed-block" style="flex:1"><option value="">— usuń przypisanie —</option>${blockOptions(ed.block, false)}</select></div>
        <div class="row"><button class="btn sm" data-act="ed-block-new">${ic('plus')}Nowy odcinek</button></div>` : ''}
      <p class="hint">${toolHint()}</p>
      <div class="side-sep"></div>
      <div class="props" id="planProps"></div>
    </aside>
    <section class="card plan-main">
      <div class="toolbar">
        <label>${ic('search')}<input type="range" min="20" max="72" value="${ed.zoom}" data-act-input="zoom" title="Powiększenie"></label>
        <label>Siatka <select data-act-change="grid-style">${[['lines', 'linie'], ['dots', 'kropki'], ['none', 'brak']].map(([k, n]) => `<option value="${k}" ${S.ed.grid === k ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
        <label>Rozmiar <input type="number" min="5" max="250" value="${st.gridW}" data-path="settings.gridW" data-type="int" data-re> × <input type="number" min="5" max="250" value="${st.gridH}" data-path="settings.gridH" data-type="int" data-re></label>
        <span class="muted small" id="planStats"></span>
        <span style="flex:1"></span>
        <button class="btn sm" data-act="plan-demo">Wczytaj przykład</button>
        <button class="btn sm danger" data-act="plan-clear">${ic('trash')}Wyczyść</button>
      </div>
      <div class="plan-scroll"><svg id="planSvg" xmlns="http://www.w3.org/2000/svg" class="tracksvg edit"></svg></div>
    </section>
  </div>`;
}

function toolHint() {
  const t = S.ed.tool;
  if (t === 'select') return 'Kliknij element, aby zmienić ustawienia. Prawy przycisk obraca element.';
  if (t === 'erase') return 'Kliknij lub przeciągnij, aby usuwać elementy.';
  if (t === 'block') return 'Wybierz odcinek i „maluj” tory, które do niego należą (izolowany fragment z czujnikiem).';
  return 'Kliknij pole, aby postawić element; przeciągnij, aby rysować dłuższy tor. Ponowne kliknięcie obraca element (Shift – w drugą stronę).';
}

function mountPlan() {
  const svg = $('#planSvg');
  svg.addEventListener('pointerdown', (e) => planPtr(e, 'down'));
  svg.addEventListener('pointermove', (e) => planPtr(e, 'move'));
  svg.addEventListener('pointerup', (e) => planPtr(e, 'up'));
  svg.addEventListener('pointercancel', (e) => planPtr(e, 'up'));
  svg.addEventListener('pointerleave', (e) => planPtr(e, 'leave'));
  svg.addEventListener('contextmenu', (e) => e.preventDefault());
  redrawPlan();
}

function redrawPlan() {
  const svg = $('#planSvg');
  if (!svg) return;
  const C = S.ed.zoom;
  const st = L().settings;
  svg.setAttribute('viewBox', `0 0 ${st.gridW * C} ${st.gridH * C}`);
  svg.setAttribute('width', st.gridW * C);
  svg.setAttribute('height', st.gridH * C);
  svg.style.setProperty('--tw', C * 0.12 + 'px');
  svg.innerHTML = Render.inner(L(), null, { mode: 'edit', C, sel: S.ed.sel, grid: S.ed.grid }) + '<g id="hoverLayer"></g>';
  drawHover();
  $('#planProps').innerHTML = propsHTML();
  const open = Track.openEnds(L().tiles).length;
  $('#planStats').textContent = `${L().tiles.length} elementów · ${open ? open + ' niepołączonych końców' : 'wszystko połączone'}`;
}

// Podświetlenie pola pod kursorem i półprzezroczysty podgląd stawianego elementu.
function drawHover() {
  const g = document.getElementById('hoverLayer');
  if (!g) return;
  const h = S.ed.hover;
  if (!h) { g.innerHTML = ''; return; }
  const C = S.ed.zoom;
  let s = `<rect x="${h.x * C + 0.5}" y="${h.y * C + 0.5}" width="${C - 1}" height="${C - 1}" class="hovercell"/>`;
  const tool = S.ed.tool;
  if (Track.TYPES[tool] && tool !== 'label' && !tileAt(h.x, h.y)) {
    s += `<g class="ghost">${Render.tile({ x: h.x, y: h.y, type: tool, rot: S.ed.rot }, C, { sigGo: true })}</g>`;
  }
  g.innerHTML = s;
}

function planPtr(e, type) {
  const ed = S.ed;
  if (type === 'move' || type === 'leave') {
    const hc = type === 'leave' ? null : cellAt(e.currentTarget, e);
    const k = hc ? hc.x + ',' + hc.y : '';
    if (k !== (ed.hover ? ed.hover.x + ',' + ed.hover.y : '')) { ed.hover = hc; drawHover(); }
    if (type === 'leave') return;
  }
  if (type === 'up') { ed.drag = false; ed.last = null; return; }
  if (type === 'move' && !ed.drag) return;
  const svg = e.currentTarget;
  const c = cellAt(svg, e);
  if (!c) return;
  if (type === 'down') {
    if (e.button === 2) {
      const t = tileAt(c.x, c.y);
      if (t) { rotateTile(t, e.shiftKey ? -1 : 1); ed.sel = { x: c.x, y: c.y }; changed(false); redrawPlan(); }
      return;
    }
    ed.drag = true;
    ed.last = null;
    svg.setPointerCapture(e.pointerId);
  }
  const k = c.x + ',' + c.y;
  if (ed.last === k) return;
  const first = ed.last === null;
  // przy szybkim ruchu myszy uzupełnij pominięte pola
  if (!first && ed.lastXY) {
    const dx = c.x - ed.lastXY.x;
    const dy = c.y - ed.lastXY.y;
    const n = Math.max(Math.abs(dx), Math.abs(dy));
    for (let i = 1; i < n; i++) {
      applyTool({ x: ed.lastXY.x + Math.round((dx * i) / n), y: ed.lastXY.y + Math.round((dy * i) / n) }, false, e);
    }
  }
  ed.last = k;
  ed.lastXY = c;
  applyTool(c, first, e);
}

function applyTool(c, first, e) {
  const ed = S.ed;
  const t = tileAt(c.x, c.y);
  switch (ed.tool) {
    case 'select':
      if (!first) return;
      ed.sel = t ? { x: c.x, y: c.y } : null;
      redrawPlan();
      return;
    case 'erase':
      if (!t) return;
      removeTile(t);
      break;
    case 'block':
      if (!t || t.type === 'label') return;
      if (ed.block) t.block = ed.block; else delete t.block;
      linkSignal(t);
      break;
    default: {
      const type = ed.tool;
      if (t) {
        if (!first) return;
        if (t.type === type) rotateTile(t, e.shiftKey ? -1 : 1);
        else { t.type = type; ensureAcc(t); }
      } else {
        const nt = { x: c.x, y: c.y, type, rot: ed.rot };
        if (type === 'label') {
          ed.drag = false;
          const txt = prompt('Tekst napisu:', 'Stacja');
          if (!txt) return;
          nt.text = txt;
          nt.rot = 0;
        }
        L().tiles.push(nt);
        ensureAcc(nt);
      }
      ed.sel = { x: c.x, y: c.y };
    }
  }
  changed(false);
  redrawPlan();
}

function rotateTile(t, d) { t.rot = ((t.rot || 0) + d + 8) % 8; }

function nextAccAddr() {
  const used = new Set(L().accessories.map((a) => a.address));
  let a = 1;
  while (used.has(a)) a++;
  return a;
}

function newTurnoutAcc(name) {
  const n = L().accessories.filter((a) => a.type === 'turnout').length + 1;
  const a = { id: uid('a'), name: name || `Zwrotnica ${n}`, type: 'turnout', address: nextAccAddr(), invert: false };
  L().accessories.push(a);
  return a;
}

function ensureAcc(t) {
  const def = Track.TYPES[t.type];
  if (t.acc2 && t.type !== 'dslip') { const id = t.acc2; delete t.acc2; removeAccIfUnused(id); }
  if (def.acc) {
    const cur = t.acc && accById(t.acc);
    if (cur && cur.type === def.acc) return;
    if (t.acc) removeAccIfUnused(t.acc, t);
    const n = L().accessories.filter((a) => a.type === def.acc).length + 1;
    const a = { id: uid('a'), name: def.acc === 'turnout' ? `Zwrotnica ${n}` : `Semafor S${n}`, type: def.acc, address: nextAccAddr(), invert: false };
    L().accessories.push(a);
    t.acc = a.id;
    linkSignal(t);
  } else if (t.acc) {
    const id = t.acc;
    delete t.acc;
    removeAccIfUnused(id);
  }
}

function linkSignal(t) {
  if (t.type !== 'signal' || !t.acc || !t.block) return;
  const a = accById(t.acc);
  if (a && !a.block) a.block = t.block;
}

function removeAccIfUnused(id, except) {
  if (L().tiles.some((x) => (x.acc === id || x.acc2 === id) && x !== except)) return;
  L().accessories = L().accessories.filter((a) => a.id !== id);
}

function removeTile(t) {
  L().tiles = L().tiles.filter((x) => x !== t);
  if (t.acc) removeAccIfUnused(t.acc);
  if (t.acc2) removeAccIfUnused(t.acc2);
  if (S.ed.sel && S.ed.sel.x === t.x && S.ed.sel.y === t.y) S.ed.sel = null;
}

function propsHTML() {
  const t = selTile();
  if (!t) {
    return `<h3>Właściwości elementu</h3><p class="muted small">Kliknij element narzędziem „Zaznacz”, aby zmienić jego ustawienia.</p>
      <h3>Skróty klawiszowe</h3>
      <dl class="kv small"><dt><kbd>R</kbd> / <kbd>Shift+R</kbd></dt><dd>obrót</dd><dt><kbd>Del</kbd></dt><dd>usuń zaznaczony</dd><dt><kbd>V</kbd> <kbd>E</kbd> <kbd>B</kbd></dt><dd>zaznacz / gumka / odcinek</dd><dt>prawy przycisk</dt><dd>obróć element</dd></dl>
      <div class="note small" style="margin-top:12px">Pomarańczowe kropki to niepołączone końce toru. Tory łączą się, gdy ich końce stykają się na krawędzi lub w narożniku pola.</div>`;
  }
  const def = Track.TYPES[t.type];
  const i = L().tiles.indexOf(t);
  let h = `<h3>${def.name}</h3><div class="muted small">Pole ${t.x}, ${t.y}</div>`;
  if (t.type !== 'label') {
    h += `<div class="rotrow"><span class="muted small">Obrót</span><button class="iconbtn sm" data-act="tile-rot" data-d="-1" title="Obróć w lewo">${ic('rotl')}</button><b>${(t.rot || 0) * 45}°</b><button class="iconbtn sm" data-act="tile-rot" data-d="1" title="Obróć w prawo">${ic('rotr')}</button></div>`;
    h += `<div class="row"><label class="f">Odcinek (czujnik zajętości)<select data-act-change="tile-block">${blockOptions(t.block)}<option value="__new">+ nowy odcinek…</option></select></label></div>`;
  } else {
    h += `<div class="row"><label class="f">Tekst<input type="text" value="${esc(t.text)}" data-path="tiles.${i}.text" data-redraw></label></div>`;
  }
  const a = def.acc && t.acc && accById(t.acc);
  const slip = def.states && !(t.type === 'dslip' && t.acc2);
  if (t.type === 'dslip' && a) {
    h += `<h3 style="margin-top:16px">Napędy</h3>
      <label class="chk small"><input type="checkbox" ${t.acc2 ? 'checked' : ''} data-act-change="dslip-two"> Dwa napędy (osobne adresy DCC)</label>
      <p class="hint" style="margin-top:4px">${t.acc2
        ? 'Napęd 1 obsługuje końce od strony N/NE, napęd 2 od strony S/SW. Na pulpicie kolejne kliknięcia przełączają 4 trasy.'
        : 'Jeden adres: pozycja 1 = oba przejazdy na wprost, pozycja 2 = oba łuki.'}</p>
      ${t.acc2 ? `<label class="chk small" style="margin-top:8px"><input type="checkbox" ${t.swap ? 'checked' : ''} data-path="tiles.${i}.swap" data-redraw> Zamień napędy 1 i 2</label>` : ''}`;
  }
  const accBox = (a, title) => {
    const ap = 'accessories#' + a.id;
    const sig = t.type === 'signal';
    const lab = sig ? ['Stój', 'Wolna droga'] : slip ? ['Na wprost', 'Łuki'] : ['Pozycja 1', 'Pozycja 2'];
    return `<h3 style="margin-top:16px">${title}</h3>
      <div class="row"><label class="f">Nazwa<input type="text" value="${esc(a.name)}" data-path="${ap}.name"></label></div>
      <div class="row"><label class="f" style="width:auto">Adres DCC<input type="number" min="1" max="2048" value="${a.address}" data-path="${ap}.address" data-type="int"></label><label class="chk"><input type="checkbox" ${a.invert ? 'checked' : ''} data-path="${ap}.invert"> odwróć</label></div>
      ${sig ? `<div class="row"><label class="f">Zatrzymuje pociągi na odcinku<select data-path="${ap}.block">${blockOptions(a.block)}</select></label></div>` : ''}
      <div class="row"><button class="btn sm" data-act="acc-test" data-id="${a.id}" data-state="0">${lab[0]}</button><button class="btn sm" data-act="acc-test" data-id="${a.id}" data-state="1">${lab[1]}</button></div>`;
  };
  if (a) {
    const sig = t.type === 'signal';
    h += accBox(a, sig ? 'Semafor' : t.acc2 ? 'Napęd 1 (strona N/NE)' : 'Napęd zwrotnicy');
    const a2 = t.acc2 && accById(t.acc2);
    if (a2) h += accBox(a2, 'Napęd 2 (strona S/SW)');
  }
  h += `<div class="row" style="margin-top:16px"><button class="btn danger" data-act="tile-del">Usuń element</button></div>`;
  return h;
}

document.addEventListener('keydown', (e) => {
  if (S.tab !== 'plan' || e.target.matches('input, select, textarea') || e.metaKey || e.ctrlKey) return;
  const k = e.key.toLowerCase();
  const t = selTile();
  if (k === 'r') {
    if (t && S.ed.tool === 'select') { rotateTile(t, e.shiftKey ? -1 : 1); changed(false); redrawPlan(); }
    else { S.ed.rot = (S.ed.rot + (e.shiftKey ? 7 : 1)) % 8; render(); }
  } else if ((k === 'delete' || k === 'backspace') && t) {
    e.preventDefault();
    removeTile(t);
    changed(false);
    redrawPlan();
  } else if (k === 'escape' || k === 'v') setTool('select');
  else if (k === 'e') setTool('erase');
  else if (k === 'b') setTool('block');
});

function setTool(tool) { S.ed.tool = tool; render(); }

// ============================================================
//  ODCINKI
// ============================================================
// „can:d45f:0” → „Detektor D45F · wejście 1”
function sensorName(key, s) {
  if (s && s.label) return s.label;
  const m = /^can:([0-9a-f]{4}):(\d+)$/.exec(key || '');
  if (m) return `Detektor ${m[1].toUpperCase()} · wejście ${Number(m[2]) + 1}`;
  const r = /^rbus:(\d+):(\d+)$/.exec(key || '');
  if (r) return `R-BUS moduł ${r[1]} · wejście ${r[2]}`;
  return key || '';
}

// Lista wejść detektorów do ręcznego wyboru (zajęte wejścia na górze – łatwo znaleźć to, na którym stoi pociąg).
function sensorSelect(b) {
  const sensors = Object.values(S.st?.sensors || {});
  if (b.sensor && !sensors.some((x) => x.key === b.sensor)) sensors.push({ key: b.sensor, label: sensorName(b.sensor) + ' – brak danych', occupied: false, nodata: true });
  sensors.sort((x, y) => (y.occupied - x.occupied) || x.key.localeCompare(y.key, 'pl', { numeric: true }));
  const owner = (key) => L().blocks.find((o) => o.sensor === key && o.id !== b.id);
  const opts = sensors.map((x) => {
    const o = owner(x.key);
    const rc = x.railcom?.length ? ' · RailCom: ' + x.railcom.map((a) => locoName(a)).join(', ') : '';
    return `<option value="${esc(x.key)}" ${x.key === b.sensor ? 'selected' : ''}>${x.nodata ? '? ' : x.occupied ? '● ' : '○ '}${esc(sensorName(x.key, x))}${rc}${o ? ' (teraz: ' + esc(o.name) + ')' : ''}</option>`;
  }).join('');
  return `<select data-act-change="sensor-pick" data-id="${b.id}"><option value="">— brak czujnika —</option>${opts}</select>`;
}

function renderBlocks() {
  const st = S.st || {};
  const rows = L().blocks.map((b) => {
    const rb = st.blocks?.[b.id] || {};
    const p = 'blocks#' + b.id;
    const sensLabel = b.sensor ? st.sensors?.[b.sensor]?.label || b.sensor : st.simSensors?.[b.id] ? 'symulator (tymczasowy)' : '—';
    const learning = st.learn?.block === b.id;
    const nTiles = L().tiles.filter((t) => t.block === b.id).length;
    const locos = Object.values(st.locos || {}).filter((l) => l.block === b.id).map((l) => esc(locoName(l.address))).join(', ');
    return `<tr>
      <td><span class="dot ${rb.occupied ? 'occ' : 'free'}" title="${rb.occupied ? 'zajęty' : 'wolny'}"></span></td>
      <td><input type="color" value="${b.color || '#888888'}" data-path="${p}.color"></td>
      <td><input type="text" value="${esc(b.name)}" data-path="${p}.name"></td>
      <td><input type="number" min="0" value="${b.length ?? ''}" data-path="${p}.length" data-type="num"></td>
      <td><input type="number" min="0" value="${b.stopMargin ?? 10}" data-path="${p}.stopMargin" data-type="num"></td>
      <td class="small">${learning
        ? `<b style="color:var(--warn)">Czekam na zajęcie…</b> <button class="btn sm" data-act="learn" data-id="">Anuluj</button>`
        : `<div class="sensor-cell">${sensorSelect(b)}<button class="btn sm" data-act="learn" data-id="${b.id}" title="Kliknij, a potem postaw lokomotywę na tym odcinku">Wykryj</button></div>`}</td>
      <td><label class="chk"><input type="checkbox" ${b.autoResume !== false ? 'checked' : ''} data-path="${p}.autoResume"></label></td>
      <td>${nTiles || '<span style="color:var(--warn)">0</span>'}</td>
      <td class="small">${locos || '<span class="muted">—</span>'}</td>
      <td>${(() => { const sig = L().accessories.find((x) => x.type === 'signal' && x.block === b.id); return sig ? `<span class="small muted" title="Ustawiasz w Akcesoriach przy semaforze">${esc(dirLabel(b.id, sig.stopDir && sig.stopDir !== 'both' ? sig.stopDir : null))} (semafor)</span>` : stopDirSelect(p + '.stopDir', b.id, b.stopDir); })()}</td>
      <td><button class="btn sm ${rb.stop ? 'ok' : ''}" data-act="block-stop" data-id="${b.id}">${rb.stop ? 'Zwolnij' : 'STOP'}</button></td>
      <td><button class="btn sm danger" data-act="block-del" data-id="${b.id}">${ic("trash")}Usuń</button></td>
    </tr>`;
  });
  return `<div class="stack">
    <section class="card">
      ${(st.missingSensors || []).length ? `<div class="note warn" style="margin-bottom:14px">${ic('signal')} <b>Brak danych z detektora dla ${st.missingSensors.length} ${st.missingSensors.length === 1 ? 'wejścia' : 'wejść'}.</b>
        Program co kilka sekund pyta centralkę o stan. Jeśli Z21 nie odpowiada na pytanie, stan pojawi się przy pierwszej zmianie – wystarczy, że pociąg ruszy albo zjedzie z odcinka.
        Wiadomości z detektorów od startu: ${st.conn?.detMsgs ?? 0}. <button class="btn sm" data-act="query-det">${ic('refresh')}Zapytaj teraz</button></div>` : ''}
      <div class="card-h"><h2>Odcinki izolowane (bloki)</h2><button class="btn pri" data-act="block-add">${ic("plus")}Dodaj odcinek</button></div>
      <div class="tscroll"><table class="t"><thead><tr><th></th><th>Kolor</th><th>Nazwa</th><th>Długość [cm]</th><th>Margines [cm]</th><th>Czujnik</th><th>Auto-odjazd</th><th>Pól</th><th>Lokomotywy</th><th>STOP dotyczy</th><th>Sygnał</th><th></th></tr></thead>
      <tbody>${rows.join('') || '<tr><td colspan="11" class="empty">Brak odcinków – dodaj pierwszy.</td></tr>'}</tbody></table></div>
    </section>
    <section class="card small">
      <h3>Jak skonfigurować odcinek</h3>
      <ol>
        <li><b>Długość</b> – zmierz tor od przerwy izolacyjnej do przerwy izolacyjnej. Od niej zależy, kiedy program zacznie hamować.</li>
        <li><b>Margines</b> – ile cm przed końcem odcinka ma stanąć czoło pociągu.</li>
        <li><b>Czujnik</b> – wybierz wejście detektora z listy (● = teraz zajęte, widać też adres RailCom lokomotywy) albo kliknij „Wykryj” i <i>wtedy</i> wjedź lub postaw lokomotywę na odcinku. „Wykryj” reaguje na zmianę z wolnego na zajęty, więc jeśli pociąg już tam stoi, zdejmij go na chwilę albo zjedź i wjedź ponownie.</li>
        <li><b>Tory na planie</b> – w zakładce „Projekt toru” narzędziem „Przypisz odcinek” zaznacz, które tory należą do odcinka. Na tej podstawie program wie, które odcinki ze sobą sąsiadują.</li>
        <li><b>Auto-odjazd</b> – po zwolnieniu sygnału lokomotywa ruszy z poprzednią prędkością.</li>
      </ol>
    </section>
  </div>`;
}

// ============================================================
//  LOKOMOTYWY
// ============================================================
function renderLocos() {
  if (!S.loco || !L().locos.find((l) => l.id === S.loco)) S.loco = L().locos[0]?.id;
  const l = L().locos.find((x) => x.id === S.loco);
  const list = L().locos.map((x) => `<button class="${x.id === S.loco ? 'on' : ''}" data-act="loco-sel" data-id="${x.id}"><span class="lpic">${locoPic(x)}</span><span class="nm"><b>${esc(x.name)}</b><small class="muted">adres ${x.address}</small></span></button>`).join('');
  return `<div class="grid2">
    <aside class="card"><div class="card-h"><h2>Lokomotywy</h2><button class="btn pri sm" data-act="loco-add">${ic("plus")}Dodaj</button></div>
      <div class="list">${list || '<div class="empty">Brak lokomotyw</div>'}</div></aside>
    <div class="stack">${l ? locoDetail(l) : '<div class="card empty">Dodaj pierwszą lokomotywę.</div>'}</div>
  </div>`;
}

// Skład lokomotywy: lokomotywa + wagony (kolejność od lokomotywy na zewnątrz). side: 'rear' = wagony z tyłu, 'front' = z przodu.
// total = długość całego składu; lead = odległość od czoła składu do pierwszej części, którą widzi detektor, gdy skład jedzie
// wagonami do przodu (suma długości wagonów bez poboru prądu z przodu, aż do pierwszego oświetlonego).
function consistInfo(loco, cons) {
  const ws = (cons && cons.wagons) || [];
  const locoLen = Number(loco && loco.lengthCm) || 0;
  const total = locoLen + ws.reduce((a, w) => a + (Number(w.lengthCm) || 0), 0);
  let lead = 0;
  for (let i = ws.length - 1; i >= 0; i--) {
    if (ws[i].lit) break;
    lead += Number(ws[i].lengthCm) || 0;
  }
  return { total, lead, locoLen };
}

function consistsCard(l) {
  const p = 'locos#' + l.id;
  const list = l.consists || [];
  const cards = list.map((c, i) => {
    const cp = `${p}.consists.${i}`;
    const info = consistInfo(l, c);
    const wrows = (c.wagons || []).map((w, j) => `<tr>
      <td class="muted">${j + 1}</td>
      <td><input type="text" value="${esc(w.name || '')}" data-path="${cp}.wagons.${j}.name" placeholder="np. węglarka"></td>
      <td><input type="number" min="0" step="0.5" value="${w.lengthCm ?? ''}" data-path="${cp}.wagons.${j}.lengthCm" data-type="num" data-re style="width:90px"></td>
      <td><label class="chk small"><input type="checkbox" ${w.lit ? 'checked' : ''} data-path="${cp}.wagons.${j}.lit" data-re> pobiera prąd (oświetlenie)</label></td>
      <td class="nowrap stepbtns"><button class="wb" data-act="cons-wmove" data-id="${l.id}" data-i="${i}" data-j="${j}" data-d="-1">${ic('chevup')}</button><button class="wb" data-act="cons-wmove" data-id="${l.id}" data-i="${i}" data-j="${j}" data-d="1">${ic('chevdown')}</button><button class="wb" data-act="cons-wdel" data-id="${l.id}" data-i="${i}" data-j="${j}">${ic('x')}</button></td></tr>`).join('');
    return `<div class="consist">
      <div class="row" style="align-items:flex-end">
        <label class="f">Nazwa składu<input type="text" value="${esc(c.name || '')}" data-path="${cp}.name" data-re></label>
        <label class="f">Wagony są<select data-path="${cp}.side" data-re><option value="rear" ${c.side !== 'front' ? 'selected' : ''}>z tyłu lokomotywy (ciągnie je jadąc naprzód)</option><option value="front" ${c.side === 'front' ? 'selected' : ''}>z przodu lokomotywy (popycha je jadąc naprzód)</option></select></label>
        <button class="btn sm danger" data-act="cons-del" data-id="${l.id}" data-i="${i}">${ic('trash')}Usuń skład</button>
      </div>
      <div class="tscroll"><table class="t"><thead><tr><th>#</th><th>Wagon (od lokomotywy na zewnątrz)</th><th>Długość [cm]</th><th>Detektor</th><th></th></tr></thead><tbody>${wrows || '<tr><td colspan="5" class="muted small">Brak wagonów – sama lokomotywa.</td></tr>'}</tbody></table></div>
      <div class="row" style="align-items:center"><button class="btn sm" data-act="cons-wadd" data-id="${l.id}" data-i="${i}">${ic('plus')}Dodaj wagon</button>
        <span class="muted small">Długość składu: <b>${fmt(info.total, 1)} cm</b>${info.locoLen ? '' : ' – uzupełnij „Długość lokomotywy” w karcie lokomotywy'}. Gdy wagony jadą z przodu, detektor zauważy skład ${info.lead > 0 ? `<b>${fmt(info.lead, 1)} cm</b> za jego czołem (wagon bez prądu z przodu)` : 'od razu (z przodu jest część pobierająca prąd)'}.</span></div>
    </div>`;
  }).join('');
  return `<section class="card">
    <div class="card-h"><h2>Składy (wagony)</h2><button class="btn pri" data-act="cons-add" data-id="${l.id}">${ic('plus')}Nowy skład</button></div>
    <p class="small muted" style="margin-top:0">Opisz, jakie wagony ciągnie lub popycha ta lokomotywa. W Pociągach wybierzesz tylko nazwę składu – program sam policzy długość składu, o ile wcześniej ma zatrzymać czoło (wagony bez prądu popychane z przodu) i czy ogon mieści się na odcinku. Wagon, który pobiera prąd (oświetlenie, opornik w osiach), jest dla detektora widoczny.</p>
    ${cards || '<div class="muted small">Brak składów – lokomotywa jeździ sama.</div>'}
  </section>`;
}

function locoDetail(l) {
  const p = 'locos#' + l.id;
  const lr = S.st?.locos?.[l.address];
  const fnInputs = Array.from({ length: 29 }, (_, i) => `<label>F${i}<input type="text" value="${esc(l.fnNames?.[i] || '')}" data-path="${p}.fnNames.${i}" placeholder="—"></label>`).join('');

  const sp = (l.speedTable || []).map((r, i) => `<tr>
    <td><input type="number" min="1" max="${maxStep(l)}" value="${r.step}" data-path="${p}.speedTable.${i}.step" data-type="int" data-re></td>
    <td><input type="number" min="0" step="0.1" value="${r.cms}" data-path="${p}.speedTable.${i}.cms" data-type="num" data-re></td>
    <td>${fmt(r.cms * KMH, 0)} km/h</td>
    <td><button class="btn sm danger" data-act="sp-del" data-i="${i}">×</button></td></tr>`).join('');

  const br = (l.brakeTable || []).map((r, i) => `<tr>
    <td><input type="number" min="1" max="${maxStep(l)}" value="${r.step}" data-path="${p}.brakeTable.${i}.step" data-type="int" data-re></td>
    <td><input type="number" min="0" value="${r.cm}" data-path="${p}.brakeTable.${i}.cm" data-type="num" data-re></td>
    <td><input type="number" min="0" max="255" value="${r.cv4 ?? ''}" placeholder="?" data-path="${p}.brakeTable.${i}.cv4" data-type="int" data-re title="Wartość CV4 w dekoderze w chwili pomiaru. Gdy zmienisz CV4, program przeliczy drogę hamowania."></td>
    <td><button class="btn sm danger" data-act="br-del" data-i="${i}">×</button></td></tr>`).join('');

  const preview = [10, 20, 40, 60, 80, 100, 126].filter((s) => s <= maxStep(l)).map((s) => {
    const v = speedCms(l, s);
    return `<tr><td>${s}</td><td>${fmt(v)} cm/s</td><td>${fmt(v * KMH, 0)} km/h</td><td>${fmt(brakeCm(l, s), 0)} cm</td></tr>`;
  }).join('');

  const c = S.st?.calib;
  const myCal = c && c.loco === l.address;
  if (!S.cal.block) S.cal.block = L().blocks.find((b) => b.length)?.id || '';
  const calStatus = myCal ? `<div class="note ${c.phase === 'measure' ? 'warn' : ''}" style="margin-top:10px">
      ${c.mode === 'speed'
        ? `<b>Pomiar prędkości – stopień ${c.step}.</b> ${c.phase === 'timing' ? 'Mierzę czas przejazdu odcinka „' + esc(blockName(c.block)) + '” – czekam na zjazd z odcinka…' : 'Czekam aż lokomotywa wjedzie na odcinek „' + esc(blockName(c.block)) + '”. Upewnij się, że przed nim zdąży się rozpędzić.'}${!l.detLen ? '<div style="margin-top:6px;color:var(--yellow)">Uzupełnij „długość wykrywaną”, jeśli za odcinkiem nie ma czujnika.</div>' : ''}
         ${c.results.length ? `<div>Wyniki: ${c.results.map((x) => fmt(x) + ' cm/s').join(', ')}</div>` : ''}`
        : c.phase === 'measure'
          ? `<b>Test hamowania – stopień ${c.step}.</b> Zmierz linijką odległość od początku odcinka „${esc(blockName(c.block))}” (przerwy izolacyjnej) do miejsca, w którym zatrzymał się pierwszy zasilany wózek/ślizgacz.
             <div class="row"><input type="number" min="0" placeholder="cm" value="${S.cal.cm}" data-ui="cal.cm" data-type="num"><button class="btn pri" data-act="cal-brake-save">Zapisz drogę hamowania</button></div>`
          : `<b>Test hamowania – stopień ${c.step}.</b> Lokomotywa jedzie. W chwili wjazdu na „${esc(blockName(c.block))}” program wyśle polecenie stop.`}
      <div class="row"><button class="btn" data-act="cal-stop" data-halt="1">Zakończ i zatrzymaj</button><button class="btn" data-act="cal-stop">Zakończ (jedzie dalej)</button></div>
    </div>` : '';

  const cv = S.cv;
  return `
  <section class="card">
    <div class="card-h"><h2>${esc(l.name)}</h2><button class="btn sm danger" data-act="loco-del" data-id="${l.id}">${ic("trash")}Usuń lokomotywę</button></div>
    <div class="row">
      <label class="f">Nazwa<input type="text" value="${esc(l.name)}" data-path="${p}.name" data-re></label>
      <label class="f">Adres DCC<input type="number" min="1" max="9999" value="${l.address}" data-path="${p}.address" data-type="int" data-re></label>
      <label class="f">Stopnie prędkości<select data-path="${p}.steps" data-type="int" data-re>${[128, 28, 14].map((s) => `<option value="${s}" ${l.steps === s ? 'selected' : ''}>${s}</option>`).join('')}</select></label>
      <label class="f" title="Szacunkowa prędkość maksymalna – używana, dopóki nie wykonasz kalibracji">V max [cm/s]<input type="number" min="1" step="0.5" value="${l.vmaxCms ?? ''}" data-path="${p}.vmaxCms" data-type="num" data-re></label>
      <label class="f" title="Wartość CV3 (opóźnienie przyspieszania) w dekoderze – program uwzględnia rozpędzanie przy liczeniu położenia">CV3 przyspieszanie<input type="number" min="0" max="255" value="${l.cv3 ?? ''}" data-path="${p}.cv3" data-type="int" data-re></label>
      <label class="f" title="Wartość CV4 (opóźnienie hamowania) w dekoderze">CV4 hamowanie<input type="number" min="0" max="255" value="${l.cv4 ?? ''}" data-path="${p}.cv4" data-type="int" data-re></label>
    </div>
    ${lr ? `<p class="hint">Teraz: ${lr.block ? 'na odcinku „' + esc(blockName(lr.block)) + '”' : 'położenie nieznane'} · stopień ${lr.step} · ${lr.fwd ? 'do przodu' : 'do tyłu'}</p>` : ''}
  </section>

  <section class="card">
    <div class="card-h"><h2>${ic('image')}Zdjęcie i wygląd</h2></div>
    <div class="photo-row">
      <div class="photo-box">${locoPic(l)}</div>
      <div class="photo-ctl">
        <p class="small muted" style="margin:0 0 10px">Zdjęcie pojawi się na pulpicie jazdy i na liście lokomotyw. Najlepiej wygląda boczne ujęcie lokomotywy na jednolitym tle (najlepiej przezroczystym – plik PNG). Duże zdjęcia są automatycznie zmniejszane.</p>
        <div class="row">
          <label class="btn pri">${ic('upload')}Wgraj zdjęcie<input type="file" accept="image/*" data-photo="${l.id}" hidden></label>
          <label class="chk small"><input type="checkbox" ${lsGet('bgcut') !== '0' ? 'checked' : ''} data-act-change="bgcut"> usuń jasne tło i przytnij</label>
          ${l.photo ? `<button class="btn danger" data-act="photo-del" data-id="${l.id}">${ic('trash')}Usuń zdjęcie</button>` : ''}
        </div>
        <div class="row">
          <label class="f">Rodzaj (gdy brak zdjęcia)<select data-path="${p}.kind" data-re><option value="e" ${(l.kind || 'e') === 'e' ? 'selected' : ''}>elektryczna</option><option value="d" ${l.kind === 'd' ? 'selected' : ''}>spalinowa</option></select></label>
          <label class="f">Kolor<input type="color" value="${l.color || '#2b62c9'}" data-path="${p}.color" data-re></label>
        </div>
      </div>
    </div>
  </section>

  <section class="card">
    <div class="card-h"><h2>${ic('list')}Funkcje dekodera</h2></div>
    <div class="row">
      <label class="f" style="flex:1;min-width:260px">Szablon lokomotywy<select data-ui="presetSel"><option value="">— wybierz szablon —</option>${LOCO_PRESETS.map((p) => `<option value="${p.id}" ${S.presetSel === p.id || (!S.presetSel && l.preset === p.id) ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
      <button class="btn pri" data-act="preset-apply" data-id="${l.id}">${ic('download')}Wczytaj nazwy funkcji</button>
    </div>
    ${(() => {
      const pr = LOCO_PRESETS.find((p) => p.id === l.preset);
      if (!pr) return '<p class="hint">Szablon wpisuje nazwy funkcji F0–F28 z karty producenta. Ikony na pulpicie jazdy dobierają się same.</p>';
      return `<div class="note small" style="margin-top:12px"><b>${esc(pr.source)}</b><br>${esc(pr.note || '')}
        <div style="margin-top:8px">Fabryczne CV: ${Object.entries(pr.cv).map(([k, v]) => `<span class="pill" style="margin:2px 4px 2px 0">CV${k} = ${v}</span>`).join('')}</div></div>`;
    })()}
    <h3 style="margin-top:18px">Nazwy funkcji</h3>
    <div class="fn-grid">${fnInputs}</div>
  </section>

  ${consistsCard(l)}

  <section class="card">
    <div class="card-h"><h2>Kalibracja prędkości i hamowania</h2></div>
    <p class="small muted" style="margin-top:0">Żeby lokomotywa stawała w tym samym miejscu, program musi znać jej rzeczywistą prędkość dla stopni oraz drogę hamowania.
    Pomiar automatyczny: lokomotywa przejeżdża przez wybrany odcinek o znanej długości, a program mierzy czas.
    Jeśli za odcinkiem jest kolejny odcinek z czujnikiem – liczy czas do wjazdu na niego. Jeśli nie (tor bez czujnika) – liczy czas do zwolnienia odcinka; wtedy lokomotywa przejeżdża długość odcinka <b>plus swoją długość wykrywaną</b>, którą trzeba wpisać.
    Ustaw lokomotywę daleko przed odcinkiem, żeby zdążyła się rozpędzić (przy dużym CV3 trwa to długo). Możesz przejeżdżać tam i z powrotem – każdy przejazd to kolejny pomiar, program liczy średnią.</p>
    <div class="row">
      <label class="f" title="Odległość od pierwszego do ostatniego koła lub ślizgacza, które pobiera prąd z szyn (to „widzi” czujnik zajętości). Zmierz linijką.">Długość wykrywana lokomotywy [cm]<input type="number" min="0" step="0.5" value="${l.detLen ?? ''}" data-path="${p}.detLen" data-type="num" placeholder="np. 16"></label>
      <label class="f" title="Długość ze zderzakami (LüP) – np. 21,8 cm dla Vectrona. Program liczy z niej, o ile czoło wystaje przed pierwsze zasilane koło.">Długość lokomotywy [cm]<input type="number" min="0" step="0.1" value="${l.lengthCm ?? ''}" data-path="${p}.lengthCm" data-type="num" data-re placeholder="np. 21,8"></label>
      <label class="f" title="Jeśli lokomotywa staje za daleko – wpisz o ile cm (np. 5). Jeśli za wcześnie – wartość ujemną (np. -3).">Korekta zatrzymania [cm]<input type="number" step="0.5" value="${l.stopOffset ?? ''}" data-path="${p}.stopOffset" data-type="num" data-re placeholder="0"></label>
      <label class="f" title="Niektóre detektory zgłaszają zwolnienie odcinka z opóźnieniem. Jeśli pomiary wychodzą za wolne, wpisz to opóźnienie.">Opóźnienie zwolnienia czujnika [ms]<input type="number" min="0" step="10" value="${L().settings.sensorOffDelayMs ?? 0}" data-path="settings.sensorOffDelayMs" data-type="int"></label>
    </div>
    <div class="row">
      <label class="f">Odcinek pomiarowy<select data-ui="cal.block">${blockOptions(S.cal.block, false)}</select></label>
      <label class="f">Stopień<input type="number" min="1" max="${maxStep(l)}" value="${Math.min(S.cal.step, maxStep(l))}" data-ui="cal.step" data-type="int"></label>
      <button class="btn pri" data-act="cal-start" data-mode="speed" ${myCal ? 'disabled' : ''}>Zmierz prędkość</button>
      <button class="btn" data-act="cal-start" data-mode="brake" ${myCal ? 'disabled' : ''}>Test hamowania</button>
    </div>
    ${calStatus}
    <div class="grid2" style="grid-template-columns:1fr 1fr;margin-top:14px">
      <div>
        <h3>Tabela prędkości</h3>
        <table class="t"><thead><tr><th>Stopień</th><th>cm/s</th><th>skala</th><th></th></tr></thead><tbody>${sp || '<tr><td colspan="4" class="muted small">Brak pomiarów – używana jest prędkość V max liniowo.</td></tr>'}</tbody></table>
        <div class="row"><button class="btn sm" data-act="sp-add">${ic("plus")}Dodaj ręcznie</button></div>
        <h3 style="margin-top:16px">Zmierzona droga hamowania</h3>
        <table class="t"><thead><tr><th>Stopień</th><th>cm</th><th>CV4 przy pomiarze</th><th></th></tr></thead><tbody>${br || '<tr><td colspan="4" class="muted small">Brak – droga liczona z CV4.</td></tr>'}</tbody></table>
        ${(l.brakeTable || []).some((r) => r.cv4 === undefined || r.cv4 === null) ? '<p class="hint" style="color:var(--yellow)">Wpisz, przy jakim CV4 robiony był pomiar – wtedy po zmianie CV4 w dekoderze program sam przeliczy drogę hamowania.</p>' : ''}
        <div class="row"><button class="btn sm" data-act="br-add">${ic("plus")}Dodaj ręcznie</button></div>
      </div>
      <div>
        <h3>Podgląd – jak program to policzy</h3>
        <table class="t"><thead><tr><th>Stopień</th><th>Prędkość</th><th>Skala</th><th>Droga ham.</th></tr></thead><tbody>${preview}</tbody></table>
      </div>
    </div>
  </section>

  <section class="card">
    <div class="card-h"><h2>Programowanie CV</h2></div>
    <div class="row">
      <label class="f">Tryb<select data-ui="cv.mode" data-act-change="cv-mode">
        <option value="prog" ${cv.mode === 'prog' ? 'selected' : ''}>Tor programowy</option>
        <option value="pom" ${cv.mode === 'pom' ? 'selected' : ''}>Tor główny (POM, adres ${l.address})</option></select></label>
      <label class="f">CV<input type="number" min="1" max="1024" value="${cv.cv}" data-ui="cv.cv" data-type="int"></label>
      <label class="f">Wartość<input type="number" min="0" max="255" value="${cv.value}" data-ui="cv.value" data-type="int"></label>
      <button class="btn" data-act="cv-read" ${cv.busy ? 'disabled' : ''}>Odczytaj</button>
      <button class="btn pri" data-act="cv-write" ${cv.busy ? 'disabled' : ''}>Zapisz</button>
      <span class="cvres">${cv.busy ? '…' : cv.result ?? ''}</span>
    </div>
    <div class="row small">${[[1, 'adres'], [2, 'V start'], [3, 'przyspieszanie'], [4, 'hamowanie'], [5, 'V max'], [29, 'konfiguracja'], [8, 'producent'], [266, 'głośność']].map(([n, t]) => `<button class="btn sm" data-act="cv-quick" data-cv="${n}">CV${n} ${t}</button>`).join('')}</div>
    <p class="hint">Tor programowy: lokomotywa musi stać na wyjściu PROG centralki. POM zapisuje na torze głównym; odczyt w trybie POM wymaga dekodera z RailCom.</p>
  </section>`;
}

// ============================================================
//  AKCESORIA
// ============================================================
// Szablony obrazów sygnałowych dla dekodera Z21 Signal (adresy liczone od adresu bazowego semafora).
// Każdy obraz: [nazwa, przesunięcie adresu od bazowego, wyjście (0 = czerwony/1, 1 = zielony/2), wygląd na planie, ograniczenie km/h]
// Dekoder Z21 Signal (10836) używa kolejnych adresów od adresu bazowego – jeśli obraz się nie zgadza,
// popraw adres/wyjście tak jak w konfiguracji sygnału w aplikacji Z21.
const sigTpl = (group, name, list) => ({
  group, name,
  span: Math.max(...list.map((x) => x[1])) + 1,
  aspects: (A) => list.map(([n, d, out, look, lim]) => ({ name: n, cmds: [{ addr: A + d, out }], ...(look ? { look } : {}), ...(lim ? { limitKmh: lim } : {}) })),
});
const SIGNAL_TEMPLATES = {
  db_ausfahr: sigTpl('DB – semafory świetlne (H/V)', 'Sygnał wyjazdowy (Hp0 / Hp1 / Hp2 / Sh1)', [
    ['Hp0 – Stój', 0, 0, 'stop'], ['Hp1 – Jazda', 0, 1, 'go'], ['Hp2 – Jazda z ograniczeniem', 1, 1, 'slow', 40], ['Hp0 + Sh1 – Manewry', 1, 0, 'shunt', 25]]),
  db_einfahr: sigTpl('DB – semafory świetlne (H/V)', 'Sygnał wjazdowy (Hp0 / Hp1 / Hp2)', [
    ['Hp0 – Stój', 0, 0, 'stop'], ['Hp1 – Jazda', 0, 1, 'go'], ['Hp2 – Jazda z ograniczeniem', 1, 1, 'slow', 40]]),
  db_block: sigTpl('DB – semafory świetlne (H/V)', 'Sygnał odstępowy / blokowy (Hp0 / Hp1)', [
    ['Hp0 – Stój', 0, 0, 'stop'], ['Hp1 – Jazda', 0, 1, 'go']]),
  db_einfahr_vr: sigTpl('DB – semafory świetlne (H/V)', 'Sygnał wjazdowy z przedsygnałem na maszcie', [
    ['Hp0 – Stój', 0, 0, 'stop'], ['Hp1 + Vr0 – Jazda, następny stój', 0, 1, 'warn'], ['Hp1 + Vr1 – Jazda, następny jazda', 1, 0, 'go'], ['Hp1 + Vr2 – Jazda, następny ograniczenie', 1, 1, 'go'],
    ['Hp2 + Vr0 – Ograniczenie, następny stój', 2, 0, 'slow', 40], ['Hp2 + Vr1 – Ograniczenie, następny jazda', 2, 1, 'slow', 40], ['Hp2 + Vr2 – Ograniczenie, następny ograniczenie', 3, 0, 'slow', 40]]),
  db_ausfahr_vr: sigTpl('DB – semafory świetlne (H/V)', 'Sygnał wyjazdowy z przedsygnałem na maszcie (+ Sh1)', [
    ['Hp0 – Stój', 0, 0, 'stop'], ['Hp1 + Vr0 – Jazda, następny stój', 0, 1, 'warn'], ['Hp1 + Vr1 – Jazda, następny jazda', 1, 0, 'go'], ['Hp1 + Vr2 – Jazda, następny ograniczenie', 1, 1, 'go'],
    ['Hp2 + Vr0 – Ograniczenie, następny stój', 2, 0, 'slow', 40], ['Hp2 + Vr1 – Ograniczenie, następny jazda', 2, 1, 'slow', 40], ['Hp2 + Vr2 – Ograniczenie, następny ograniczenie', 3, 0, 'slow', 40],
    ['Hp0 + Sh1 – Manewry', 3, 1, 'shunt', 25]]),
  db_vor: sigTpl('DB – semafory świetlne (H/V)', 'Przedsygnał / tarcza ostrzegawcza (Vr0 / Vr1 / Vr2)', [
    ['Vr0 – Spodziewaj się stój', 0, 0, 'warn'], ['Vr1 – Spodziewaj się jazdy', 0, 1, 'go'], ['Vr2 – Spodziewaj się ograniczenia', 1, 1, 'slow']]),
  db_sperr: sigTpl('DB – semafory świetlne (H/V)', 'Tarcza zaporowa / sygnał manewrowy (Sh0 / Sh1)', [
    ['Sh0 – Stój, manewry zabronione', 0, 0, 'stop'], ['Sh1 – Manewry dozwolone', 0, 1, 'shunt', 25]]),
  db_ks: sigTpl('DB – sygnały Ks', 'Sygnał wielostawny Ks (Hp0 / Ks1 / Ks2 / Sh1)', [
    ['Hp0 – Stój', 0, 0, 'stop'], ['Ks1 – Jazda', 0, 1, 'go'], ['Ks2 – Jazda, następny stój', 1, 0, 'warn'], ['Hp0 + Sh1 – Manewry', 1, 1, 'shunt', 25]]),
  pkp_sem: sigTpl('PKP – semafory świetlne', 'Semafor świetlny (S1 / S2 / S5 / S10 / Sz)', [
    ['S1 – Stój', 0, 0, 'stop'], ['S2 – Jazda z największą prędkością', 0, 1, 'go'], ['S5 – Jazda, następny stój', 1, 0, 'warn'],
    ['S10 – Jazda 40 km/h, następny stój', 1, 1, 'slow', 40], ['Sz – Sygnał zastępczy', 2, 0, 'shunt', 20]]),
  pkp_tm: sigTpl('PKP – semafory świetlne', 'Tarcza manewrowa (Ms1 / Ms2)', [
    ['Ms1 – Jazda manewrowa zabroniona', 0, 0, 'stop'], ['Ms2 – Jazda manewrowa dozwolona', 0, 1, 'shunt', 25]]),
};
const sigTplOptions = (sel) => {
  const groups = {};
  for (const [k, t] of Object.entries(SIGNAL_TEMPLATES)) (groups[t.group] = groups[t.group] || []).push(`<option value="${k}" ${k === sel ? 'selected' : ''}>${t.name} – ${t.span} ${t.span === 1 ? 'adres' : 'adresy'}</option>`);
  return Object.entries(groups).map(([g, o]) => `<optgroup label="${g}">${o.join('')}</optgroup>`).join('');
};

function signalCard(a) {
  const p = 'accessories#' + a.id;
  const asp = Array.isArray(a.aspects) ? a.aspects : [];
  const cur = S.st?.aspect?.[a.id];
  const LOOKS = [['', 'automatycznie'], ['stop', 'czerwone'], ['go', 'zielone'], ['slow', 'zielone + pomarańczowe'], ['warn', 'pomarańczowe'], ['shunt', 'czerwone + białe'], ['off', 'zgaszony']];
  const stopI = Number(a.stopAspect ?? 0), goI = Number(a.goAspect ?? 1);
  const rows = asp.map((x, i) => `<div class="asprow ${cur === i ? 'cur' : ''}">
      <label class="ac nm"><span>Obraz</span><input type="text" value="${esc(x.name)}" data-path="${p}.aspects.${i}.name" title="${esc(x.name)}" aria-label="Obraz"></label>
      <label class="ac ad"><span>Adres</span><input type="number" min="1" max="2048" value="${x.cmds?.[0]?.addr ?? ''}" data-path="${p}.aspects.${i}.cmds.0.addr" data-type="int" aria-label="Adres"></label>
      <label class="ac out"><span>Wyjście</span><select data-path="${p}.aspects.${i}.cmds.0.out" data-type="int" aria-label="Wyjście"><option value="0" ${!Number(x.cmds?.[0]?.out) ? 'selected' : ''}>1 – czerw.</option><option value="1" ${Number(x.cmds?.[0]?.out) ? 'selected' : ''}>2 – ziel.</option></select></label>
      <label class="ac look"><span>Na planie</span><select data-path="${p}.aspects.${i}.look" data-re aria-label="Na planie" title="Jak ten obraz ma wyglądać na planie">${LOOKS.map(([k, n]) => `<option value="${k}" ${(x.look || '') === k ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
      <label class="ac lim"><span>km/h</span><input type="number" min="0" max="300" step="5" value="${x.limitKmh ?? ''}" placeholder="—" data-path="${p}.aspects.${i}.limitKmh" data-type="num" aria-label="Ograniczenie km/h" title="Maksymalna prędkość w skali przy tym obrazie (puste = bez ograniczenia)"></label>
      <label class="ac role"><span>Rola</span><select data-act-change="asp-role-sel" data-id="${a.id}" data-i="${i}" aria-label="Rola" class="${stopI === i ? 'r-stop' : goI === i ? 'r-go' : ''}"><option value="">—</option><option value="stopAspect" ${stopI === i ? 'selected' : ''}>STOP</option><option value="goAspect" ${goI === i && stopI !== i ? 'selected' : ''}>jazda</option></select></label>
      <div class="ac test"><button class="btn sm ${cur === i ? 'on' : ''}" data-act="asp-test" data-id="${a.id}" data-i="${i}" title="Wyślij ten obraz na semafor">${ic('play')}Ustaw</button></div>
      <div class="ac del"><button class="wb" data-act="asp-del" data-id="${a.id}" data-i="${i}" title="Usuń obraz">${ic('x')}</button></div></div>`).join('');
  return `<section class="card">
    <div class="card-h"><h2>${ic('signal')}${esc(a.name)} – obrazy sygnałowe</h2></div>
    <div class="row">
      ${a.block ? `<label class="f">Zatrzymuje pociągi${stopDirSelect(p + '.stopDir', a.block, a.stopDir)}</label>
        ${(() => { const sd = signalSideFromPlan(a); return sd && sd !== (a.stopDir || 'both') ? `<button class="btn" data-act="sig-dir-plan" data-id="${a.id}" data-side="${sd}" title="Semafor stoi na planie po tej stronie odcinka">Wg planu: ${esc(dirLabel(a.block, sd))}</button>` : ''; })()}` : ''}
      <label class="f">Szablon<select data-ui="sigTpl" data-re style="width:420px;max-width:calc(100vw - 80px)">${sigTplOptions(S.sigTpl || 'db_ausfahr')}</select></label>
      <label class="f">Adres bazowy (z aplikacji Z21)<input type="number" min="1" max="2048" value="${a.address}" data-path="${p}.address" data-type="int"></label>
      <button class="btn pri" data-act="asp-tpl" data-id="${a.id}">${ic('download')}Wczytaj szablon</button>
      <span class="muted small" style="align-self:center">${(() => { const t = SIGNAL_TEMPLATES[S.sigTpl || 'db_ausfahr']; const A = Number(a.address) || 1; return t ? `zajmie adres${t.span > 1 ? 'y ' + A + '–' + (A + t.span - 1) : ' ' + A}` : ''; })()}</span>
      ${asp.length ? `<button class="btn danger" data-act="asp-clear" data-id="${a.id}">Zwykły semafor (bez obrazów)</button>` : ''}
    </div>
    ${asp.length ? `<div class="asplist"><div class="asprow head"><span>Obraz</span><span>Adres</span><span>Wyjście</span><span>Na planie</span><span>km/h</span><span>Rola</span><span>Test</span><span></span></div>${rows}</div>
      <div class="row"><button class="btn sm" data-act="asp-add" data-id="${a.id}">${ic('plus')}Dodaj obraz</button></div>
      <p class="hint">Kliknij „Ustaw” przy każdym obrazie i sprawdź na makiecie, czy semafor pokazuje to, co w nazwie. Jeśli nie – popraw adres lub wyjście tak, jak w konfiguracji sygnału w aplikacji Z21.
      Obraz oznaczony „STOP” program wysyła, gdy zatrzymuje pociągi na odcinku; obraz „jazda” – gdy zwalnia drogę.
      „Ogranicz. km/h” – przy tym obrazie pociąg na odcinku zwolni do tej prędkości w skali (np. Hp2 = 40), a po wyjeździe z odcinka lub zmianie obrazu wróci do poprzedniej.
      Żeby prędkość była trafna, lokomotywa powinna mieć skalibrowaną prędkość.</p>`
    : '<p class="hint">Teraz semafor działa jak zwykły: adres ' + a.address + ', wyjście 1 = stój, wyjście 2 = wolna droga. Dla dekodera Z21 Signal wczytaj szablon z obrazami.</p>'}
  </section>`;
}

// ostrzeżenie: dwa akcesoria na tym samym adresie (np. semafor zajmuje adresy 1 i 2, a zwrotnica też ma 1)
function accConflicts() {
  const used = {};
  for (const a of L().accessories) {
    const addrs = new Set([a.address]);
    for (const x of a.aspects || []) for (const c of x.cmds || []) addrs.add(Number(c.addr));
    for (const ad of addrs) (used[ad] = used[ad] || []).push(a.name);
  }
  const bad = Object.entries(used).filter(([, n]) => n.length > 1);
  if (!bad.length) return '';
  return `<div class="note warn">${ic('signal')} <b>Ten sam adres DCC używają różne akcesoria:</b> ${bad.map(([ad, n]) => `adres ${ad}: ${n.map(esc).join(', ')}`).join(' · ')}. Przełączenie jednego przestawi też drugie – zmień adres w odpowiedniej zakładce.</div>`;
}

const ACC_TABS = [
  ['turnout', 'Zwrotnice', 'router', 'Zwrotnice i rozjazdy. Rozjazd angielski ma dwa adresy – oba widać tutaj jako osobne pozycje.'],
  ['signal', 'Semafory', 'signal', 'Semafory: adres, odcinek, który zatrzymują, kierunek i obrazy sygnałowe dekodera Z21 Signal.'],
  ['other', 'Inne', 'bulb', 'Dowolne odbiorniki na adresie akcesoriów: oświetlenie, rozprzęgacze, napędy.'],
];

function accRow(a, st) {
  const p = 'accessories#' + a.id;
  const used = L().tiles.filter((t) => t.acc === a.id).length;
  const state = st.acc?.[a.id] || 0;
  return `<tr>
    <td><input type="text" value="${esc(a.name)}" data-path="${p}.name"></td>
    <td><select data-path="${p}.type" data-re title="Zmiana typu przeniesie pozycję do innej zakładki">${[['turnout', 'Zwrotnica'], ['signal', 'Semafor'], ['other', 'Inne']].map(([k, n]) => `<option value="${k}" ${a.type === k ? 'selected' : ''}>${n}</option>`).join('')}</select></td>
    <td><input type="number" min="1" max="2048" value="${a.address}" data-path="${p}.address" data-type="int"></td>
    <td><label class="chk"><input type="checkbox" ${a.invert ? 'checked' : ''} data-path="${p}.invert"></label></td>
    <td>${used ? used : '<span class="muted">nie</span>'}</td>
    <td class="nowrap"><button class="btn sm ${state === 0 ? 'on' : ''}" data-act="acc-test" data-id="${a.id}" data-state="0">Poz. 1</button> <button class="btn sm ${state === 1 ? 'on' : ''}" data-act="acc-test" data-id="${a.id}" data-state="1">Poz. 2</button></td>
    <td><button class="btn sm danger" data-act="acc-del" data-id="${a.id}">${ic('trash')}</button></td>
  </tr>`;
}

function signalDetail(a, st) {
  const p = 'accessories#' + a.id;
  const used = L().tiles.filter((t) => t.acc === a.id).length;
  const state = st.acc?.[a.id] || 0;
  const asp = Array.isArray(a.aspects) ? a.aspects : [];
  return `<section class="card">
      <div class="card-h"><h2>${ic('signal')}${esc(a.name)}</h2><button class="btn sm danger" data-act="acc-del" data-id="${a.id}">${ic('trash')}Usuń</button></div>
      <div class="row">
        <label class="f">Nazwa<input type="text" value="${esc(a.name)}" data-path="${p}.name" data-re></label>
        <label class="f">Typ<select data-path="${p}.type" data-re>${[['turnout', 'Zwrotnica'], ['signal', 'Semafor'], ['other', 'Inne']].map(([k, n]) => `<option value="${k}" ${a.type === k ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
        <label class="f">Zatrzymuje na odcinku<select data-path="${p}.block" data-re>${blockOptions(a.block)}</select></label>
        <label class="chk"><input type="checkbox" ${a.invert ? 'checked' : ''} data-path="${p}.invert"> odwróć</label>
        <span class="muted small">Na planie: ${used ? used + '×' : 'nie'}</span>
        ${asp.length ? '' : `<div class="f">Test<div class="row" style="gap:6px"><button class="btn sm ${state === 0 ? 'on' : ''}" data-act="acc-test" data-id="${a.id}" data-state="0">Stój</button><button class="btn sm ${state === 1 ? 'on' : ''}" data-act="acc-test" data-id="${a.id}" data-state="1">Wolna</button></div></div>`}
      </div>
    </section>
    ${signalCard(a)}`;
}

function renderAcc() {
  const st = S.st || {};
  if (!S.accTab) S.accTab = lsGet('accTab') || 'turnout';
  const all = L().accessories;
  const of = (k) => all.filter((a) => (a.type || 'other') === k);
  const tabs = `<div class="subtabs">${ACC_TABS.map(([k, n, i]) => `<button class="${S.accTab === k ? 'on' : ''}" data-act="acc-tab" data-k="${k}">${ic(i)}${n}<span class="cnt">${of(k).length}</span></button>`).join('')}</div>`;
  const [, title, , desc] = ACC_TABS.find((t) => t[0] === S.accTab) || ACC_TABS[0];
  const list = of(S.accTab);
  const addBtn = `<button class="btn pri" data-act="acc-add">${ic('plus')}${S.accTab === 'turnout' ? 'Dodaj zwrotnicę' : S.accTab === 'signal' ? 'Dodaj semafor' : 'Dodaj akcesorium'}</button>`;
  let body;
  if (S.accTab === 'signal') {
    if (!list.find((x) => x.id === S.selSig)) S.selSig = list[0]?.id;
    const side = masterList(list, S.selSig, 'sig-pick', (a) => {
      const asp = a.aspects || [];
      const cur = st.aspect?.[a.id];
      const now = asp.length ? (asp[cur]?.name || '—') : ((st.acc?.[a.id] || 0) === 0 ? 'Stój' : 'Wolna');
      const blk = blockById(a.block)?.name;
      return { on: false, sub: `adr. ${a.address}${blk ? ' · ' + blk : ' · bez odcinka'} · ${now}` };
    });
    body = list.length ? `<div class="md">${side}<div class="stack">${list.filter((a) => a.id === S.selSig).map((a) => signalDetail(a, st)).join('')}</div></div>`
      : '<div class="card empty small">Brak semaforów. Postaw semafor na planie albo kliknij „Dodaj semafor”.</div>';
  } else {
    body = `<section class="card"><div class="tscroll"><table class="t"><thead><tr><th>Nazwa</th><th>Typ</th><th>Adres DCC</th><th>Odwróć</th><th>Na planie</th><th>Stan / test</th><th></th></tr></thead>
      <tbody>${list.map((a) => accRow(a, st)).join('') || `<tr><td colspan="7" class="empty">${S.accTab === 'turnout' ? 'Brak zwrotnic. Zwrotnice postawione na planie dodają się tutaj automatycznie.' : 'Brak pozycji.'}</td></tr>`}</tbody></table></div>
      <p class="hint">Adresy są takie same jak w aplikacji Z21 (od 1). Jeśli zwrotnica przestawia się odwrotnie niż na planie, zaznacz „Odwróć”.</p></section>`;
  }
  return `<div class="stack">${tabs}${accConflicts()}${autoSection(title, desc, addBtn, body)}</div>`;
}

// ============================================================
//  AUTOMATYKA
// ============================================================
// ============================================================
//  HARMONOGRAM
// ============================================================
const DAYS = [[1, 'pn'], [2, 'wt'], [3, 'śr'], [4, 'cz'], [5, 'pt'], [6, 'sb'], [7, 'nd']];
function fmtNext(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const now = new Date();
  const hm = d.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return `dziś ${hm}`;
  return `${d.toLocaleDateString('pl-PL', { weekday: 'short', day: 'numeric', month: 'numeric' })} ${hm}`;
}
function schedTriggerText(sc) {
  const t = sc.trigger || {};
  if (t.type === 'time') return `o ${t.time || '?'}${t.days && t.days.length && t.days.length < 7 ? ' (' + DAYS.filter(([k]) => t.days.includes(k)).map(([, n]) => n).join(', ') + ')' : ' codziennie'}`;
  if (t.type === 'interval') return `co ${t.everyMin || '?'} min${t.from && t.to ? ` (${t.from}–${t.to})` : ''}`;
  return 'uruchamiany ręcznie';
}

function schedulesCard() {
  const list = L().schedules || [];
  const st = S.st?.sched || {};
  const on = S.st ? S.st.scheduleOn !== false : L().settings.scheduleOn !== false;
  const scenOpts = (sel) => (L().scenarios || []).map((x) => `<option value="${x.id}" ${x.id === sel ? 'selected' : ''}>${esc(x.name)}</option>`).join('');
  const trainOpts = (sel) => (L().trains || []).map((x) => `<option value="${x.id}" ${x.id === sel ? 'selected' : ''}>${esc(x.name)}</option>`).join('');
  if (!list.find((x) => x.id === S.selSched)) S.selSched = list[0]?.id;
  const side = masterList(list, S.selSched, 'sched-pick', (sc) => {
    const r = st[sc.id] || {};
    return { on: r.running, err: r.error, sub: r.running ? `pozycja ${r.item + 1}: ${r.text || ''}` : `${schedTriggerText(sc)}${sc.enabled && r.next ? ' · ' + fmtNext(r.next) : ''}` };
  });
  const cards = list.filter((sc) => sc.id === S.selSched).map((sc) => {
    const p = 'schedules#' + sc.id;
    const r = st[sc.id] || {};
    const t = sc.trigger || { type: 'manual' };
    const items = (sc.items || []).map((it, i) => `<tr class="${r.running && r.item === i ? 'curstep' : ''}">
      <td class="muted">${i + 1}</td>
      <td><div class="stepargs"><select data-path="${p}.items.${i}.kind" data-re style="width:auto">${[['', 'Scenariusz'], ['train', 'Pociąg']].map(([k, n]) => `<option value="${k}" ${(it.kind || '') === k ? 'selected' : ''}>${n}</option>`).join('')}</select>
        ${it.kind === 'train'
          ? `<select data-path="${p}.items.${i}.train">${trainOpts(it.train) || '<option value="">— brak pociągów —</option>'}</select>
             <select data-path="${p}.items.${i}.until" data-re>${[['', 'do końca okrążeń'], ['minutes', 'przez czas'], ['none', 'tylko uruchom']].map(([k, n]) => `<option value="${k}" ${(it.until || '') === k ? 'selected' : ''}>${n}</option>`).join('')}</select>
             ${it.until === 'minutes' ? `<input type="number" min="0.5" step="0.5" value="${it.minutes ?? 5}" data-path="${p}.items.${i}.minutes" data-type="num" style="width:72px"> min` : ''}`
          : `<select data-path="${p}.items.${i}.scen">${scenOpts(it.scen) || '<option value="">— brak scenariuszy —</option>'}</select>`}</div></td>
      <td><div class="stepargs">potem przerwa <input type="number" min="0" step="5" value="${it.pauseSec ?? 0}" data-path="${p}.items.${i}.pauseSec" data-type="num" style="width:76px"> s</div></td>
      <td class="nowrap stepbtns"><button class="wb" data-act="sit-move" data-sc="${sc.id}" data-i="${i}" data-d="-1">${ic('chevup')}</button><button class="wb" data-act="sit-move" data-sc="${sc.id}" data-i="${i}" data-d="1">${ic('chevdown')}</button><button class="wb" data-act="sit-del" data-sc="${sc.id}" data-i="${i}">${ic('x')}</button></td></tr>`).join('');
    return `<section class="card">
      <div class="card-h"><h2>${ic('auto')}${esc(sc.name)} ${r.running ? '<span class="pill on">● działa</span>' : ''}</h2>
        <div class="row">${r.running ? `<button class="btn" data-act="sched-stop" data-id="${sc.id}">${ic('pause')}Zatrzymaj</button>` : `<button class="btn ok" data-act="sched-start" data-id="${sc.id}">${ic('play')}Uruchom teraz</button>`}
        <button class="btn sm danger" data-act="sched-del" data-id="${sc.id}">${ic('trash')}</button></div></div>
      ${r.running || r.error || r.next ? `<div class="note small ${r.error ? 'warn' : ''}" style="margin-bottom:12px">${r.error ? 'Błąd: ' + esc(r.error) : r.running ? `Pozycja ${r.item + 1}: ${esc(r.text || '')}${r.until ? ` – jeszcze ${Math.max(0, Math.ceil((r.until - nowSrv()) / 1000))} s` : ''}${r.rounds ? ` · runda ${r.rounds + 1}` : ''}` : ''}${!r.running && r.next && sc.enabled ? `Następne uruchomienie: <b>${fmtNext(r.next)}</b>${on ? '' : ' (harmonogram wstrzymany)'}` : ''}</div>` : ''}
      <div class="row">
        <label class="f">Nazwa<input type="text" value="${esc(sc.name)}" data-path="${p}.name" data-re></label>
        <label class="f">Uruchamianie<select data-path="${p}.trigger.type" data-re>${[['manual', 'ręcznie'], ['time', 'o godzinie'], ['interval', 'co kilka minut']].map(([k, n]) => `<option value="${k}" ${t.type === k ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
        ${t.type === 'time' ? `<label class="f">Godzina<input type="text" value="${esc(t.time || '18:00')}" data-path="${p}.trigger.time" placeholder="18:00" style="width:90px"></label>
          <div class="f">Dni<div class="days">${DAYS.map(([k, n]) => `<button class="btn sm ${(t.days || [1, 2, 3, 4, 5, 6, 7]).includes(k) ? 'on' : ''}" data-act="sched-day" data-id="${sc.id}" data-d="${k}">${n}</button>`).join('')}</div></div>` : ''}
        ${t.type === 'interval' ? `<label class="f">Co [min]<input type="number" min="1" value="${t.everyMin ?? 10}" data-path="${p}.trigger.everyMin" data-type="num" style="width:80px"></label>
          <label class="f">Od<input type="text" value="${esc(t.from || '')}" data-path="${p}.trigger.from" placeholder="np. 16:00" style="width:90px"></label>
          <label class="f">Do<input type="text" value="${esc(t.to || '')}" data-path="${p}.trigger.to" placeholder="np. 22:00" style="width:90px"></label>` : ''}
        ${t.type !== 'manual' ? `<label class="chk" style="margin-bottom:8px"><input type="checkbox" ${sc.enabled ? 'checked' : ''} data-path="${p}.enabled" data-re> aktywny</label>` : ''}
        <label class="chk" style="margin-bottom:8px"><input type="checkbox" ${sc.repeat ? 'checked' : ''} data-path="${p}.repeat"> powtarzaj listę w kółko</label>
      </div>
      <div class="tscroll" style="margin-top:12px"><table class="t steps"><thead><tr><th>#</th><th>Co uruchomić</th><th>Po zakończeniu</th><th></th></tr></thead><tbody>${items || '<tr><td colspan="4" class="muted small">Brak pozycji</td></tr>'}</tbody></table></div>
      <div class="row"><button class="btn sm" data-act="sit-add" data-sc="${sc.id}">${ic('plus')}Dodaj scenariusz</button><button class="btn sm" data-act="sit-add-train" data-sc="${sc.id}">${ic('plus')}Dodaj pociąg</button></div>
    </section>`;
  }).join('');
  return autoSection('Harmonogram', 'Pociągi i scenariusze uruchamiane po kolei – ręcznie, o godzinie albo co kilka minut. Czerwony STOP wstrzymuje harmonogram do ponownego włączenia.',
    `<label class="chk"><input type="checkbox" ${on ? 'checked' : ''} data-act-change="sched-master"> harmonogram włączony</label><button class="btn pri" data-act="sched-add">${ic('plus')}Nowy harmonogram</button>`,
    list.length ? `<div class="md">${side}<div>${cards}</div></div>` : `<div class="card empty small">Brak harmonogramów. Najpierw utwórz pociągi lub scenariusze, potem kliknij „Nowy harmonogram”.</div>`);
}

// ============================================================
//  SCENARIUSZE
// ============================================================
const STEP_TYPES = {
  route: { name: 'Ustaw trasę', icon: 'route' },
  drive: { name: 'Jedź', icon: 'play' },
  stopAt: { name: 'Zatrzymaj na odcinku', icon: 'stop' },
  waitBlock: { name: 'Czekaj na wjazd na odcinek', icon: 'blocks' },
  dwell: { name: 'Postój (zatrzymaj i stój)', icon: 'pause' },
  driveFor: { name: 'Jedź przez czas, potem stop', icon: 'play' },
  wait: { name: 'Czekaj (jazda trwa dalej)', icon: 'pause' },
  stop: { name: 'Zatrzymaj teraz', icon: 'pause' },
  fn: { name: 'Funkcja lokomotywy', icon: 'bulb' },
  signal: { name: 'Ustaw semafor', icon: 'signal' },
  acc: { name: 'Przestaw zwrotnicę', icon: 'div' },
  release: { name: 'Zwolnij trasę', icon: 'x' },
};

function stepDefaults(type) {
  const b = L().blocks[0]?.id || '';
  return {
    route: { route: (L().routes || [])[0]?.id || '' },
    drive: { kmh: 40, dir: 'fwd' },
    stopAt: { block: b },
    waitBlock: { block: b },
    wait: { sec: 30 },
    dwell: { sec: 30 },
    driveFor: { kmh: 20, dir: 'back', sec: 3 },
    stop: {},
    fn: { fn: 2, mode: 'pulse', sec: 1.5 },
    signal: { signal: L().accessories.find((a) => a.type === 'signal')?.id || '', aspect: 1 },
    acc: { acc: L().accessories.find((a) => a.type === 'turnout')?.id || '', state: 0 },
    release: { route: (L().routes || [])[0]?.id || '' },
  }[type] || {};
}

function stepEditor(sc, s, i) {
  const p = `scenarios#${sc.id}.steps.${i}`;
  const sel = (field, opts, val, type = '') => `<select data-path="${p}.${field}" ${type ? `data-type="${type}"` : ''} data-re>${opts.map(([v, n]) => `<option value="${esc(v)}" ${String(val) === String(v) ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select>`;
  const routes = (L().routes || []).map((r) => [r.id, r.name]);
  const blocks = L().blocks.map((b) => [b.id, b.name]);
  const loco = locoByAddr(sc.loco);
  switch (s.type) {
    case 'route': case 'release': return routes.length ? sel('route', routes, s.route) : '<span class="muted small">najpierw utwórz trasę</span>';
    case 'drive': return `<input type="number" min="1" max="300" step="5" value="${s.kmh ?? 40}" data-path="${p}.kmh" data-type="num" style="width:76px"> km/h ${sel('dir', [['fwd', 'naprzód ▶'], ['back', '◀ wstecz'], ['same', 'bez zmiany kierunku']], s.dir || 'fwd')}`;
    case 'stopAt': case 'waitBlock': return sel('block', blocks, s.block);
    case 'wait': return `<input type="number" min="0" step="5" value="${s.sec ?? 30}" data-path="${p}.sec" data-type="num" style="width:76px"> s <span class="muted small">– lokomotywa się nie zatrzymuje</span>`;
    case 'dwell': return `<input type="number" min="0" step="5" value="${s.sec ?? 30}" data-path="${p}.sec" data-type="num" style="width:76px"> s <span class="muted small">– najpierw hamuje do zera</span>`;
    case 'driveFor': return `<input type="number" min="1" max="300" step="5" value="${s.kmh ?? 20}" data-path="${p}.kmh" data-type="num" style="width:76px"> km/h ${sel('dir', [['fwd', 'naprzód ▶'], ['back', '◀ wstecz'], ['same', 'bez zmiany kierunku']], s.dir || 'back')} przez <input type="number" min="0.5" step="0.5" value="${s.sec ?? 3}" data-path="${p}.sec" data-type="num" style="width:70px"> s, potem stop`;
    case 'fn': {
      const fns = Array.from({ length: 29 }, (_, n) => [n, `F${n}${loco?.fnNames?.[n] ? ' – ' + loco.fnNames[n] : ''}`]);
      return `${sel('fn', fns, s.fn ?? 0, 'int')} ${sel('mode', [['pulse', 'włącz na chwilę'], ['on', 'włącz'], ['off', 'wyłącz']], s.mode || 'pulse')}${(s.mode || 'pulse') === 'pulse' ? ` <input type="number" min="0.5" step="0.5" value="${s.sec ?? 1.5}" data-path="${p}.sec" data-type="num" style="width:64px"> s` : ''}`;
    }
    case 'signal': {
      const sigs = L().accessories.filter((a) => a.type === 'signal');
      const a = accById(s.signal);
      const asp = a && Array.isArray(a.aspects) && a.aspects.length ? a.aspects.map((x, k) => [k, x.name]) : [[0, 'Stój'], [1, 'Wolna droga']];
      return `${sel('signal', sigs.map((x) => [x.id, x.name]), s.signal)} ${sel('aspect', asp, s.aspect ?? 1, 'int')}`;
    }
    case 'acc': {
      const tos = L().accessories.filter((a) => a.type === 'turnout');
      return `${sel('acc', tos.map((x) => [x.id, x.name]), s.acc)} ${sel('state', [[0, 'pozycja 1'], [1, 'pozycja 2']], s.state ?? 0, 'int')}`;
    }
    default: return '';
  }
}

function scenariosCard() {
  const list = L().scenarios || [];
  const run = S.st?.scen || {};
  if (!list.find((x) => x.id === S.selScen)) S.selScen = list[0]?.id;
  const side = masterList(list, S.selScen, 'scen-pick', (sc) => {
    const r = run[sc.id];
    return { on: r && r.running, err: r && r.error, sub: r && r.running ? `krok ${r.step + 1}: ${r.text || ''}` : `${locoName(sc.loco)} · ${(sc.steps || []).length} kroków` };
  });
  const cards = list.filter((sc) => sc.id === S.selScen).map((sc) => {
    const p = 'scenarios#' + sc.id;
    const r = run[sc.id];
    const on = r && r.running;
    const steps = (sc.steps || []).map((s, i) => `<tr class="${on && r.step === i ? 'curstep' : ''}">
      <td class="muted">${i + 1}</td>
      <td><select data-act-change="step-type" data-sc="${sc.id}" data-i="${i}">${Object.entries(STEP_TYPES).map(([k, t]) => `<option value="${k}" ${s.type === k ? 'selected' : ''}>${t.name}</option>`).join('')}</select></td>
      <td><div class="stepargs">${stepEditor(sc, s, i)}</div></td>
      <td class="nowrap stepbtns"><button class="wb" data-act="step-move" data-sc="${sc.id}" data-i="${i}" data-d="-1" title="W górę">${ic('chevup')}</button><button class="wb" data-act="step-move" data-sc="${sc.id}" data-i="${i}" data-d="1" title="W dół">${ic('chevdown')}</button><button class="wb" data-act="step-del" data-sc="${sc.id}" data-i="${i}" title="Usuń krok">${ic('x')}</button></td></tr>`).join('');
    return `<section class="card">
      <div class="card-h"><h2>${ic('list')}${esc(sc.name)} ${on ? '<span class="pill on">● działa</span>' : ''}</h2>
        <div class="row">${on ? `<button class="btn" data-act="scen-stop" data-id="${sc.id}">${ic('pause')}Zatrzymaj</button>` : `<button class="btn ok" data-act="scen-start" data-id="${sc.id}">${ic('play')}Start</button>`}
        <button class="btn sm danger" data-act="scen-del" data-id="${sc.id}">${ic('trash')}</button></div></div>
      ${r ? `<div class="note ${r.error ? 'warn' : ''} small" style="margin-bottom:12px">${r.error ? 'Błąd: ' + esc(r.error) : on ? `Krok ${r.step + 1}: ${esc(r.text || '')}${r.until ? ` – jeszcze ${Math.max(0, Math.ceil((r.until - nowSrv()) / 1000))} s` : ''}${r.loops ? ` · okrążenie ${r.loops + 1}` : ''}` : esc(r.text || '')}</div>` : ''}
      <div class="row">
        <label class="f">Nazwa<input type="text" value="${esc(sc.name)}" data-path="${p}.name" data-re></label>
        <label class="f">Lokomotywa<select data-path="${p}.loco" data-type="int">${locoOptions(sc.loco)}</select></label>
        <label class="chk" style="margin-bottom:8px"><input type="checkbox" ${sc.loop ? 'checked' : ''} data-path="${p}.loop"> powtarzaj w kółko</label>
      </div>
      <div class="tscroll" style="margin-top:12px"><table class="t steps"><thead><tr><th>#</th><th>Krok</th><th>Ustawienia</th><th></th></tr></thead><tbody>${steps || '<tr><td colspan="4" class="muted small">Brak kroków</td></tr>'}</tbody></table></div>
      <div class="row"><button class="btn sm" data-act="step-add" data-sc="${sc.id}">${ic('plus')}Dodaj krok</button></div>
    </section>`;
  }).join('');
  return autoSection('Scenariusze', 'Lista kroków dla jednej lokomotywy: trasa → jazda → zatrzymanie → postój → odjazd. Semafory, blokada i ograniczenia działają dalej – krok „Jedź” czeka na wolną drogę.',
    `<button class="btn pri" data-act="scen-add">${ic('plus')}Nowy scenariusz</button>`, list.length ? `<div class="md">${side}<div>${cards}</div></div>` : `<div class="card empty small">Brak scenariuszy. Kliknij „Nowy scenariusz” – dostaniesz przykład do przerobienia.</div>`);
}

function routesCard() {
  const list = L().routes || [];
  const rows = list.map((r) => {
    const p = 'routes#' + r.id;
    const sig = r.signal && accById(r.signal);
    const aspOpts = sig && Array.isArray(sig.aspects) && sig.aspects.length
      ? `<select data-path="${p}.aspect"><option value="auto" ${!r.aspect || r.aspect === 'auto' ? 'selected' : ''}>automatycznie (${r.diverging ? 'Hp2' : 'Hp1'})</option>${sig.aspects.map((x, i) => `<option value="${i}" ${String(r.aspect) === String(i) ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select>`
      : '<span class="muted small">—</span>';
    return `<tr>
      <td><input type="text" value="${esc(r.name)}" data-path="${p}.name"></td>
      <td><select data-path="${p}.signal" data-re><option value="">bez semafora</option>${L().accessories.filter((a) => a.type === 'signal').map((a) => `<option value="${a.id}" ${a.id === r.signal ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select></td>
      <td>${aspOpts}</td>
      <td>${(r.sets || []).map((s) => `${esc(accById(s.acc)?.name || '?')}: ${s.state ? 'poz. 2' : 'poz. 1'}`).join('<br>') || '<span class="muted">brak zwrotnic</span>'}</td>
      <td><label class="chk small" title="Po dojeździe pociągu na tor docelowy trasa się zwalnia, a semafor wraca na STOP"><input type="checkbox" ${r.autoRelease !== false ? 'checked' : ''} data-path="${p}.autoRelease"> auto</label></td>
      <td><label class="chk small" title="Gdy na drodze stoi inny pociąg, program poszuka wolnego objazdu z A do B"><input type="checkbox" ${r.noDetour ? '' : 'checked'} data-act-change="route-detour" data-id="${r.id}"> objazd</label></td>
      <td><button class="btn sm danger" data-act="route-del" data-id="${r.id}">${ic('trash')}</button></td></tr>`;
  }).join('');
  return autoSection('Trasy', 'Drogi przebiegu: ustawienie zwrotnic i semafora jednym kliknięciem. Nowe trasy tworzysz na pulpicie (okno „Trasy” → „Nowa trasa”, klik na tor początkowy i docelowy).',
    `<button class="btn" data-act="tab" data-tab="panel">${ic('dashboard')}Utwórz na pulpicie</button>`,
    list.length ? `<section class="card"><div class="tscroll"><table class="t"><thead><tr><th>Nazwa</th><th>Semafor</th><th>Obraz</th><th>Zwrotnice</th><th>Zwolnij po dojeździe</th><th>Szukaj objazdu</th><th></th></tr></thead><tbody>${rows}</tbody></table></div></section>` : '<div class="card empty small">Brak tras.</div>');
}

// ============================================================
//  POCIĄGI – kursy między przystankami, trasa wybierana automatycznie
// ============================================================
function trainsCard() {
  const list = L().trains || [];
  const st = S.st?.trains || {};
  if (!list.find((x) => x.id === S.selTrain)) S.selTrain = list[0]?.id;
  const bname = (id) => blockById(id)?.name || '?';
  const side = masterList(list, S.selTrain, 'train-pick', (tr) => {
    const r = st[tr.id] || {};
    const route = (tr.stops || []).filter((x) => x.block).map((x) => bname(x.block)).join(' → ');
    return { on: r.running, err: r.error, sub: r.running ? r.text || '' : `${locoName(tr.loco)} · ${route || 'brak przystanków'}` };
  });
  const blocks = L().blocks.map((b) => [b.id, b.name]);
  const opt = (arr, sel, empty) => (empty ? `<option value="">${empty}</option>` : '') + arr.map(([k, n]) => `<option value="${k}" ${String(k) === String(sel ?? '') ? 'selected' : ''}>${esc(n)}</option>`).join('');
  const cards = list.filter((tr) => tr.id === S.selTrain).map((tr) => {
    const p = 'trains#' + tr.id;
    const r = st[tr.id] || {};
    const loco = L().locos.find((l) => l.address === Number(tr.loco));
    const fns = Array.from({ length: 29 }, (_, n) => [n, `F${n}${loco?.fnNames?.[n] ? ' – ' + loco.fnNames[n] : ''}`]);
    const stops = (tr.stops || []).map((x, i) => {
      const acts = (x.actions || []).map((a, j) => `<div class="tact">
          ${x.via ? '<span class="muted small">przy wjeździe:</span>' : `<select data-path="${p}.stops.${i}.actions.${j}.when">${opt([['arrive', 'po przyjeździe'], ['depart', 'przed odjazdem']], a.when || 'arrive')}</select>`}
          <select data-path="${p}.stops.${i}.actions.${j}.fn" data-type="int">${opt(fns, a.fn ?? 2)}</select>
          <select data-path="${p}.stops.${i}.actions.${j}.mode" data-re>${opt([['pulse', 'na chwilę'], ['on', 'włącz'], ['off', 'wyłącz']], a.mode || 'pulse')}</select>
          ${(a.mode || 'pulse') === 'pulse' ? `<input type="number" min="0.5" step="0.5" value="${a.sec ?? 1.5}" data-path="${p}.stops.${i}.actions.${j}.sec" data-type="num" style="width:70px"><span class="muted small">s</span>` : ''}
          <button class="wb" data-act="tact-del" data-id="${tr.id}" data-i="${i}" data-j="${j}" title="Usuń akcję">${ic('x')}</button></div>`).join('');
      const cur = r.running && r.stop === i;
      return `<div class="tstop ${cur ? 'cur' : ''}">
        <div class="tstop-h">
          <span class="tnum">${i + 1}</span>
          <label class="f">Rodzaj<select data-path="${p}.stops.${i}.via" data-type="bool" data-re>${opt([['', 'zatrzymaj się'], ['1', 'przejedź bez zatrzymania']], x.via ? '1' : '')}</select></label>
          <label class="f">${x.via ? 'Odcinek' : 'Przystanek'}<select data-path="${p}.stops.${i}.block" data-re>${opt(blocks, x.block, '— wybierz odcinek —')}</select></label>
          <label class="f">albo, gdy zajęty<select data-path="${p}.stops.${i}.alt" data-re>${opt(blocks.filter(([k]) => k !== x.block), x.alt, '—')}</select></label>
          ${x.via ? '<span class="muted small" style="align-self:center">jedzie tędy bez zatrzymania</span>' : `<label class="f" title="Po zatrzymaniu pociąg odjeżdża po tylu sekundach. 0 = od razu (zatrzyma się tylko na czas hamowania, np. żeby zmienić kierunek)">Odjazd po [s]<input type="number" min="0" step="5" value="${x.dwell ?? 30}" data-path="${p}.stops.${i}.dwell" data-type="num" style="width:84px"></label>`}
          <div class="stepbtns" style="align-self:end"><button class="wb" data-act="tstop-move" data-id="${tr.id}" data-i="${i}" data-d="-1">${ic('chevup')}</button><button class="wb" data-act="tstop-move" data-id="${tr.id}" data-i="${i}" data-d="1">${ic('chevdown')}</button><button class="wb" data-act="tstop-del" data-id="${tr.id}" data-i="${i}">${ic('x')}</button></div>
        </div>
        ${acts}
        <button class="btn sm" data-act="tact-add" data-id="${tr.id}" data-i="${i}">${ic('plus')}${x.via ? 'Akcja przy przejeździe (np. syrena)' : 'Akcja na przystanku (np. syrena, światła)'}</button>
      </div>`;
    }).join('');
    const where = S.st?.locos?.[tr.loco]?.block;
    return `<section class="card">
      <div class="card-h"><h2>${ic('train')}${esc(tr.name)} ${r.running ? '<span class="pill on">● jedzie</span>' : ''}</h2>
        <div class="row">${r.running ? `<button class="btn" data-act="train-stop" data-id="${tr.id}">${ic('pause')}Zatrzymaj</button>` : `<button class="btn ok" data-act="train-start" data-id="${tr.id}">${ic('play')}Start</button>`}
        <button class="btn sm danger" data-act="train-del" data-id="${tr.id}">${ic('trash')}</button></div></div>
      ${r.running || r.error ? `<div class="note small ${r.error ? 'warn' : ''}" style="margin-bottom:12px">${r.error ? 'Błąd: ' + esc(r.error) : `${esc(r.text || '')}${r.until ? ` – jeszcze ${Math.max(0, Math.ceil((r.until - nowSrv()) / 1000))} s` : ''}${tr.rounds ? ` · okrążenie ${Math.min((r.round || 0) + 1, tr.rounds)}/${tr.rounds}` : r.round ? ` · okrążeń: ${r.round}` : ''}`}</div>` : ''}
      <div class="row">
        <label class="f">Nazwa<input type="text" value="${esc(tr.name)}" data-path="${p}.name" data-re></label>
        <label class="f">Lokomotywa<select data-path="${p}.loco" data-type="int" data-re>${opt(L().locos.map((l) => [l.address, `${l.name} (adr. ${l.address})`]), tr.loco)}</select></label>
        <label class="f">Prędkość [km/h]<input type="number" min="5" max="200" step="5" value="${tr.kmh ?? 40}" data-path="${p}.kmh" data-type="num" style="width:90px"></label>
        <label class="f">Ile okrążeń<input type="number" min="0" step="1" value="${tr.rounds ?? 0}" data-path="${p}.rounds" data-type="int" style="width:90px" title="0 = jeździ bez końca"></label>
        ${(loco?.consists || []).length ? `<label class="f" title="Skład opisany w Lokomotywach → Składy (wagony). Program sam liczy z niego długość, przesunięcie zatrzymania i sprawdzanie ogona.">Skład<select data-path="${p}.consist" data-re>${opt((loco.consists || []).map((c) => [c.id, `${c.name} (${fmt(consistInfo(loco, c).total, 1)} cm)`]), tr.consist || '', 'sama lokomotywa / ręcznie')}</select></label>` : ''}
        ${tr.consist && (loco?.consists || []).some((c) => c.id === tr.consist) ? '' : `        <label class="f" title="Długość lokomotywy z wagonami, od czoła do ostatniej osi. Gdy skład jest dłuższy niż odcinek, na którym stoi, program nie przestawi zwrotnic pod jego ogonem (groźba zwarcia) i zgłosi błąd. 0 = nie sprawdzaj.">Długość składu [cm]<input type="number" min="0" step="5" value="${tr.trainLen ?? 0}" data-path="${p}.trainLen" data-type="num" style="width:96px"></label>
        <label class="f" title="Z której strony lokomotywy są sprzęgnięte wagony – patrząc od lokomotywy: przód to strona, w którą jedzie ona po wciśnięciu „Naprzód” (tam świecą światła F0 białe). Dotyczy wagonów BEZ poboru prądu (detektor ich nie widzi): gdy lokomotywa je popycha, zatrzyma się wcześniej o ich długość. Gdy popychany wagon ma oświetlenie widoczne dla detektora albo lokomotywa jedzie z przodu, wybierz „bez przesunięcia”. Długość składu wpisz zawsze (lokomotywa + wszystkie wagony).">Wagony są<select data-path="${p}.wagonSide" data-re>${opt([['', 'bez przesunięcia (czoło składu wykrywa detektor)'], ['rear', 'z tyłu lokomotywy (ciągnie je jadąc naprzód)'], ['front', 'z przodu lokomotywy (popycha je jadąc naprzód)']], tr.wagonSide || '')}</select></label>
        ${tr.wagonSide ? `<span class="muted small" style="align-self:center">wagony: ${Math.max(0, (Number(tr.trainLen) || 0) - (Number(loco?.lengthCm) || 0))} cm${loco?.lengthCm ? '' : ' – uzupełnij „Długość lokomotywy” w Lokomotywach'}</span>` : ''}`}
        <label class="f" title="Z wagonami droga hamowania jest dłuższa niż skalibrowana na samej lokomotywie. Np. 150 = o połowę dłuższa. Program zwalnia przed krótkimi odcinkami i wcześniej zaczyna hamować.">Droga hamowania [%]<input type="number" min="100" max="400" step="10" value="${tr.brakeMul ?? 100}" data-path="${p}.brakeMul" data-type="num" style="width:96px"></label>
        <label class="chk small" style="margin-bottom:8px" title="Zaznacz, gdy pociąg nie może jechać tyłem (np. pchane wagony bez sterownicy)"><input type="checkbox" ${tr.noReverse ? 'checked' : ''} data-path="${p}.noReverse"> tylko do przodu</label>
        <span class="muted small" style="align-self:center">${Number(tr.rounds) ? '' : '0 = bez końca · '}teraz stoi: <b>${where ? esc(bname(where)) : 'nieznane'}</b></span>
      </div>
      <h3 style="margin:16px 0 8px">Przystanki <span class="muted small">– jeździ po kolei, po ostatnim wraca do pierwszego. Jeden przystanek = jazda w kółko po pętli. „Przejedź bez zatrzymania” wymusza drogę przez wybrany odcinek.</span></h3>
      <div class="tstops">${stops || '<div class="muted small">Brak przystanków.</div>'}</div>
      <button class="btn" data-act="tstop-add" data-id="${tr.id}" style="margin-top:8px">${ic('plus')}Dodaj przystanek</button>
    </section>`;
  }).join('');
  return autoSection('Pociągi', 'Wybierz lokomotywę i przystanki – program sam znajdzie najkrótszą wolną drogę, przestawi zwrotnice i semafory, zatrzyma pociąg na przystanku i pojedzie dalej. Kilka pociągów może jeździć naraz: każdy rezerwuje swoją drogę, inne czekają albo jadą objazdem.',
    `<button class="btn pri" data-act="train-add">${ic('plus')}Nowy pociąg</button>`,
    list.length ? `<div class="md">${side}<div>${cards}</div></div>` : `<div class="card empty small">Brak pociągów. Kliknij „Nowy pociąg”, wybierz lokomotywę i dodaj przystanki, np. Stacja tor 1 → Szlak górny.</div>`)
    + `<p class="hint">Warunki: lokomotywa stoi na odcinku z czujnikiem i program zna jej kierunek (na pulpicie kliknij odcinek z lokomotywą → kierunek). Przystanki muszą być odcinkami z czujnikiem i mieć wpisaną długość – pociąg zatrzymuje się przed ich końcem.</p>`;
}

// Lista po lewej (master) – wybór elementu do edycji po prawej
function masterList(list, sel, act, info) {
  return `<aside class="card mlist"><div class="list">${list.map((x) => {
    const i = info(x);
    return `<button class="${x.id === sel ? 'on' : ''}" data-act="${act}" data-id="${x.id}"><span class="dot ${i.on ? 'g' : i.err ? 'r' : ''}"></span><span class="nm"><b>${esc(x.name)}</b><small>${esc(i.sub || '')}</small></span></button>`;
  }).join('')}</div></aside>`;
}

function autoSection(title, desc, actions, body) {
  return `<div class="card-h asec"><div><h2>${title}</h2><p class="hint" style="margin:4px 0 0">${desc}</p></div><div class="row" style="align-items:center">${actions}</div></div>${body}`;
}

const AUTO_TABS = [
  ['trains', 'Pociągi', 'train'],
  ['sched', 'Harmonogram', 'auto'],
  ['scen', 'Scenariusze', 'list'],
  ['routes', 'Trasy', 'route'],
  ['shuttle', 'Wahadła', 'refresh'],
  ['settings', 'Ustawienia', 'sliders'],
  ['help', 'Jak to działa', 'search'],
];

function autoHelp() {
  const go = (k, t) => `<button class="btn sm" data-act="auto-tab" data-k="${k}">${t}</button>`;
  return autoSection('Jak to działa', 'Krótko o tym, co jest do czego i jak to się łączy.', '', `<div class="stack">
    <section class="card help">
      <h3>Zacznij od tego</h3>
      <p>Do prawie wszystkiego wystarczą <b>Pociągi</b>. Wybierasz lokomotywę i przystanki, a program sam szuka drogi, przestawia zwrotnice i semafory, zatrzymuje pociąg i jedzie dalej. Trasy, scenariusze i wahadła są dodatkiem.</p>
      <ol>
        <li>W <b>Odcinkach</b> przypisz czujniki i wpisz długości odcinków.</li>
        <li>Na <b>pulpicie</b> ustaw lokomotywę na odcinku i kliknij odcinek → <i>kierunek jazdy</i>.</li>
        <li>W <b>Pociągach</b> dodaj pociąg i przystanki, potem <i>Start</i>.</li>
        <li>Żeby ruszał sam: <b>Harmonogram</b> → dodaj pozycję „Pociąg”.</li>
      </ol>
      <div class="row">${go('trains', 'Pociągi')} ${go('sched', 'Harmonogram')}</div>
    </section>
    <section class="card help">
      <h3>Co do czego służy</h3>
      <div class="tscroll"><table class="t"><thead><tr><th>Narzędzie</th><th>Do czego</th><th>Drogę wybiera</th></tr></thead><tbody>
        <tr><td><b>Pociągi</b></td><td>Jazda między przystankami. Kilka pociągów naraz, czas oczekiwania na przystanku, akcje (syrena, światła), objazdy, przejazd przez wskazany odcinek bez zatrzymania.</td><td>program</td></tr>
        <tr><td><b>Trasy</b></td><td>Ustawienie zwrotnic i semafora jednym kliknięciem, gdy sam prowadzisz pociąg z pulpitu. Można ich też użyć w scenariuszu.</td><td>Ty (przy tworzeniu trasy)</td></tr>
        <tr><td><b>Scenariusze</b></td><td>Dokładnie rozpisana lista kroków dla jednej lokomotywy: jedź, zatrzymaj, postój, funkcja, trasa, semafor, jazda wstecz przez X s.</td><td>Ty, w krokach</td></tr>
        <tr><td><b>Wahadła</b></td><td>Jazda tam i z powrotem między dwoma odcinkami. Pociąg z dwoma przystankami robi to samo i lepiej.</td><td>nikt</td></tr>
        <tr><td><b>Harmonogram</b></td><td>Uruchamia pociągi i scenariusze po kolei: ręcznie, o godzinie albo co kilka minut.</td><td>–</td></tr>
      </tbody></table></div>
    </section>
    <section class="card help">
      <h3>Jak to się łączy</h3>
      <ul>
        <li><b>Pociągi</b> nie potrzebują tras ani scenariuszy. Omijają drogi zajęte przez ustawioną trasę, a trasa nie ustawi się na drodze zarezerwowanej przez pociąg.</li>
        <li><b>Scenariusz</b> może ustawić trasę (krok „Ustaw trasę”). To jedyne miejsce, gdzie trasy łączą się ze scenariuszem.</li>
        <li><b>Harmonogram</b> uruchamia pociągi i scenariusze. Pozycje wykonuje po kolei: następna rusza, gdy poprzednia się skończy (albo od razu, jeśli wybrano „tylko uruchom”).</li>
        <li><b>Jedna lokomotywa robi jedną rzecz naraz.</b> Jeśli jedzie jako pociąg, nie wystartuje w scenariuszu ani wahadle.</li>
        <li><b>Wspólne dla wszystkich:</b> blokada odcinków (nie wjeżdżaj na zajęty), semafory z ograniczeniem prędkości (np. Hp2) i czerwony <b>STOP</b>, który zatrzymuje wszystko i wstrzymuje harmonogram.</li>
      </ul>
    </section>
    <section class="card help">
      <h3>Przykłady</h3>
      <dl>
        <dt>Dwa pociągi jeżdżą na zmianę po stacji</dt>
        <dd>Pociąg 1: Stacja tor 1 → Szlak górny. Pociąg 2: Stacja tor 2 → Łuk prawy. Uruchom oba (albo w harmonogramie dwie pozycje „Pociąg” z opcją „tylko uruchom”). Pilnują się same.</dd>
        <dt>Lokomotywa jeździ w kółko i przy peronie trąbi</dt>
        <dd>Pociąg z jednym przystankiem „Peron”, odjazd po 30 s, akcja „po przyjeździe: syrena”, okrążeń: 0 (bez końca).</dd>
        <dt>Pociąg ma zajechać na boczny tor i wrócić</dt>
        <dd>Przystanki: Stacja (zatrzymaj się) → Boczny tor (<i>przejedź bez zatrzymania</i>) → Stacja (zatrzymaj się).</dd>
        <dt>Pociąg jeździ co 15 minut od 16:00 do 22:00</dt>
        <dd>Harmonogram: uruchamianie „co kilka minut”, co 15, od 16:00 do 22:00, pozycja „Pociąg”, „do końca okrążeń”, aktywny.</dd>
        <dt>Dokładnie rozpisany pokaz</dt>
        <dd>Scenariusz: ustaw trasę → jedź 40 km/h → zatrzymaj na torze 2 → postój 30 s → syrena → jedź wstecz 4 s.</dd>
      </dl>
    </section>
    <section class="card help">
      <h3>Gdy coś nie rusza</h3>
      <ul>
        <li>Pociąg pisze <i>„Nie znam kierunku”</i> → na pulpicie kliknij odcinek z lokomotywą i ustaw kierunek.</li>
        <li><i>„Czeka na wolną drogę”</i> → coś zajmuje odcinek lub drogę (tekst podaje co). Na torze bez mijanki dwa pociągi naprzeciw siebie będą czekać na siebie bez końca.</li>
        <li><i>„brak połączenia torów”</i> → między odcinkami nie ma ciągłego toru na planie albo przystanek jest na ślepym torze (jazda w kółko wymaga pętli).</li>
        <li>Pociąg staje za wcześnie lub za późno → skalibruj prędkość i hamowanie lokomotywy, sprawdź długość odcinka.</li>
        <li>Harmonogram nie startuje → sprawdź „harmonogram włączony” i „aktywny”. Czerwony STOP wstrzymuje go do ponownego włączenia.</li>
      </ul>
    </section>
  </div>`);
}

function renderAuto() {
  const s = L().settings;
  if (!S.autoTab) S.autoTab = lsGet('autoTab') || 'sched';
  const count = { trains: (L().trains || []).length, sched: (L().schedules || []).length, scen: (L().scenarios || []).length, routes: (L().routes || []).length, shuttle: L().automations.length };
  const running = {
    trains: Object.values(S.st?.trains || {}).some((r) => r.running),
    sched: Object.values(S.st?.sched || {}).some((r) => r.running),
    scen: Object.values(S.st?.scen || {}).some((r) => r.running),
    routes: Object.keys(S.st?.routes || {}).length > 0,
    shuttle: Object.values(S.st?.shuttles || {}).some((r) => r.running),
  };
  const tabs = `<div class="subtabs">${AUTO_TABS.map(([k, n, i]) => `<button class="${S.autoTab === k ? 'on' : ''}" data-act="auto-tab" data-k="${k}">${ic(i)}${n}${count[k] !== undefined ? `<span class="cnt">${count[k]}</span>` : ''}${running[k] ? '<span class="live"></span>' : ''}</button>`).join('')}</div>`;
  const cards = L().automations.map((a) => {
    const p = 'automations#' + a.id;
    const r = S.st?.shuttles?.[a.id];
    const running = r && r.running;
    return `<section class="card">
      <div class="card-h"><h2>${esc(a.name)} ${running ? '<span class="pill on">● działa</span>' : ''}</h2>
        <div class="row">${running ? `<button class="btn" data-act="sh-stop" data-id="${a.id}">Zatrzymaj</button>` : `<button class="btn ok" data-act="sh-start" data-id="${a.id}">Start</button>`}
        <button class="btn sm danger" data-act="sh-del" data-id="${a.id}">${ic("trash")}Usuń</button></div></div>
      <div class="row">
        <label class="f">Nazwa<input type="text" value="${esc(a.name)}" data-path="${p}.name" data-re></label>
        <label class="f">Lokomotywa<select data-path="${p}.loco" data-type="int">${locoOptions(a.loco)}</select></label>
        <label class="f">Odcinek A (krańcowy)<select data-path="${p}.blockA">${blockOptions(a.blockA)}</select></label>
        <label class="f">Odcinek B (krańcowy)<select data-path="${p}.blockB">${blockOptions(a.blockB)}</select></label>
      </div>
      <div class="row">
        <label class="f">Kierunek z A do B<select data-path="${p}.dirToB" data-type="bool"><option value="1" ${a.dirToB !== false ? 'selected' : ''}>do przodu ▶</option><option value="0" ${a.dirToB === false ? 'selected' : ''}>do tyłu ◀</option></select></label>
        <label class="f">Stopień prędkości<input type="number" min="1" max="126" value="${a.step ?? 40}" data-path="${p}.step" data-type="int"></label>
        <label class="f">Postój [s]<input type="number" min="0" value="${a.wait ?? 10}" data-path="${p}.wait" data-type="num"></label>
      </div>
      ${running && r.departAt ? `<p class="hint">Odjazd za ${Math.max(0, Math.ceil((r.departAt - nowSrv()) / 1000))} s</p>` : ''}
    </section>`;
  }).join('');
  let content = '';
  if (S.autoTab === 'help') content = autoHelp();
  else if (S.autoTab === 'trains') content = trainsCard();
  else if (S.autoTab === 'sched') content = schedulesCard();
  else if (S.autoTab === 'scen') content = scenariosCard();
  else if (S.autoTab === 'routes') content = routesCard();
  else if (S.autoTab === 'shuttle') {
    content = autoSection('Wahadła', 'Lokomotywa jeździ tam i z powrotem między dwoma odcinkami krańcowymi, z postojem na każdym z nich.', `<button class="btn pri" data-act="sh-add">${ic('plus')}Dodaj wahadło</button>`,
      cards || '<div class="card empty small">Brak wahadeł.</div>');
  } else {
    content = autoSection('Ustawienia', 'Wspólne ustawienia zatrzymywania i bezpieczeństwa dla całej automatyki.', '', `<div class="stack">
    <section class="card">
      <div class="card-h"><h2>Ustawienia zatrzymywania</h2></div>
      <div class="row">
        <label class="f" title="Czas od decyzji programu do reakcji dekodera (sieć, centralka, dekoder)">Opóźnienie reakcji [ms]<input type="number" min="0" max="2000" value="${s.latencyMs ?? 150}" data-path="settings.latencyMs" data-type="int"></label>
        <label class="f">Domyślny margines [cm]<input type="number" min="0" value="${s.stopMargin ?? 10}" data-path="settings.stopMargin" data-type="num"></label>
        <label class="chk" style="margin-bottom:8px" title="Pociąg zatrzyma się przed końcem odcinka, jeśli następny odcinek na jego drodze jest zajęty przez inny pociąg"><input type="checkbox" ${s.blockProtection !== false ? 'checked' : ''} data-path="settings.blockProtection"> Blokada odcinków (nie wjeżdżaj na zajęty odcinek)</label>
        <label class="chk" style="margin-bottom:8px" title="Scenariusz ani wahadło nie wyprowadzi lokomotywy z odcinka na tor zakończony kozłem lub końcem toru"><input type="checkbox" ${s.deadEndGuard === true ? 'checked' : ''} data-path="settings.deadEndGuard"> Automatyka: nie wyjeżdżaj na ślepy tor (eksperymentalne)</label>
      </div>
      <div class="note small" style="margin-top:12px">
        <b>Jak działa zatrzymanie przy długich odcinkach:</b> gdy lokomotywa wjeżdża na odcinek z sygnałem STOP, program zna moment wjazdu i jej prędkość w cm/s (z kalibracji).
        Liczy, ile jeszcze może przejechać: <span class="mono">długość − margines − droga hamowania</span>. Po tym czasie wysyła prędkość 0, a dekoder hamuje płynnie zgodnie z CV4.
        Jeśli w trakcie zmienisz prędkość, program przeliczy moment hamowania. Jeśli pociąg wjedzie na następny odcinek przed zatrzymaniem, dostanie natychmiastowy STOP.
      </div>
    </section>
    </div>`);
  }
  return `<div class="stack">${tabs}${content}</div>`;
}

// ============================================================
//  CENTRALKA
// ============================================================
function renderCentral() {
  const s = L().settings;
  const c = S.st?.conn || {};
  const sys = c.sys || {};
  const t = c.track || {};
  const sensors = Object.values(S.st?.sensors || {}).sort((a, b) => a.key.localeCompare(b.key, 'pl', { numeric: true }));
  const blockOf = (key) => L().blocks.find((b) => b.sensor === key || S.st?.simSensors?.[b.id] === key);
  const srows = sensors.map((x) => `<tr>
    <td><span class="dot ${x.occupied ? 'occ' : 'free'}"></span></td>
    <td>${esc(x.label || x.key)}<div class="mono muted">${esc(x.key)}</div></td>
    <td>${x.occupied ? 'zajęty' : 'wolny'}${x.overload ? ' · <b style="color:var(--err)">przeciążenie</b>' : ''}</td>
    <td>${x.railcom?.length ? x.railcom.map((a) => esc(locoName(a)) + ` (${a})`).join(', ') : '<span class="muted">—</span>'}</td>
    <td>${blockOf(x.key) ? esc(blockOf(x.key).name) : '<span class="muted">nieprzypisany</span>'}</td></tr>`).join('');
  return `<div class="stack">
    <section class="card">
      <div class="card-h"><h2>Połączenie</h2><span class="pill ${c.online ? 'on' : 'off'}">${c.online ? 'połączono' : 'brak połączenia'}</span></div>
      <div class="row">
        <label class="f">Tryb<select data-path="settings.mode" data-re><option value="sim" ${s.mode === 'sim' ? 'selected' : ''}>Symulator (bez makiety)</option><option value="z21" ${s.mode === 'z21' ? 'selected' : ''}>Centralka Z21 w sieci</option></select></label>
        ${s.mode === 'z21' ? `<label class="f">Adres IP Z21<input type="text" value="${esc(s.host)}" data-path="settings.host" placeholder="192.168.0.111"></label>
        <label class="f">Port<input type="number" value="${s.port || 21105}" data-path="settings.port" data-type="int"></label>` : ''}
        <button class="btn" data-act="reconnect">Połącz ponownie</button>
      </div>
      <div class="row">
        <label class="f" title="Jak długo wyjście dekodera akcesoriów jest włączone przy przełączaniu">Czas impulsu zwrotnic [ms]<input type="number" min="50" max="2000" step="10" value="${s.accPulseMs ?? 200}" data-path="settings.accPulseMs" data-type="int"></label>
        <label class="f" title="Przerwa między kolejnymi poleceniami akcesoriów">Przerwa między poleceniami [ms]<input type="number" min="0" max="2000" step="10" value="${s.accGapMs ?? 80}" data-path="settings.accGapMs" data-type="int"></label>
        <label class="chk small" style="margin-bottom:8px"><input type="checkbox" ${s.accQueue !== false ? 'checked' : ''} data-path="settings.accQueue"> kolejkuj polecenia w Z21 (flaga Q)</label>
      </div>
      <p class="hint">${s.mode === 'sim'
        ? 'Symulator udaje centralkę Z21 i dwa detektory 10808. Na pulpicie kliknij odcinek → „Wjazd – zajmij”, aby zasymulować pociąg.'
        : 'Fabryczny adres Z21 to 192.168.0.111. Komputer musi być w tej samej sieci co router Z21. Aplikacja Roco Z21 może działać równocześnie.'}</p>
    </section>
    <section class="card">
      <div class="card-h"><h2>${ic('download')}Aktualizacja aplikacji</h2><span class="pill">wersja ${APP_VERSION}</span></div>
      <div id="updBox" class="small">${updHTML()}</div>
    </section>
    <section class="card">
      <div class="card-h"><h2>${ic('layers')}Kopie zapasowe projektu</h2><button class="btn" data-act="bk-load">${ic('refresh')}${S.backups ? 'Odśwież listę' : 'Pokaż kopie'}</button></div>
      <p class="hint" style="margin-top:0">Program co kilka minut pracy zapisuje kopię całego projektu: plan, odcinki, lokomotywy, akcesoria, trasy, scenariusze i harmonogramy. Jeśli coś zniknęło, wybierz kopię sprzed tej chwili i kliknij „Przywróć”. Obecny stan też zostanie zachowany jako kopia.</p>
      ${S.backups ? backupsHTML() : ''}
    </section>
    <section class="card">
      <div class="card-h"><h2>Stan centralki</h2>
        <div class="row"><button class="btn ok" data-act="power-set" data-on="1">Włącz zasilanie toru</button><button class="btn" data-act="power-set" data-on="0">Wyłącz</button></div></div>
      <div class="stat">
        <div><span>Urządzenie</span><b>${esc(c.info?.hwName || '—')}</b></div>
        <div><span>Firmware</span><b>${esc(c.info?.fw || '—')}</b></div>
        <div><span>Numer seryjny</span><b>${c.info?.serial ?? '—'}</b></div>
        <div><span>Tor</span><b style="color:${t.short ? 'var(--err)' : t.power ? 'var(--ok)' : 'var(--muted)'}">${t.short ? 'ZWARCIE' : t.estop ? 'STOP' : t.prog ? 'programowanie' : t.power ? 'zasilony' : 'wyłączony'}</b></div>
        <div><span>Prąd toru głównego</span><b>${fmt(sys.mainCurrent, 0)} mA</b></div>
        <div><span>Prąd toru programowego</span><b>${fmt(sys.progCurrent, 0)} mA</b></div>
        <div><span>Napięcie toru</span><b>${sys.vccVoltage ? fmt(sys.vccVoltage / 1000) + ' V' : '—'}</b></div>
        <div><span>Zasilacz</span><b>${sys.supplyVoltage ? fmt(sys.supplyVoltage / 1000) + ' V' : '—'}</b></div>
        <div><span>Temperatura</span><b>${sys.temperature !== undefined ? sys.temperature + ' °C' : '—'}</b></div>
      </div>
    </section>
    <section class="card">
      <div class="card-h"><h2>Czujniki zajętości (detektory)</h2><button class="btn sm" data-act="query-det">${ic("refresh")}Odśwież</button></div>
      <div class="tscroll"><table class="t"><thead><tr><th></th><th>Wejście</th><th>Stan</th><th>RailCom</th><th>Odcinek</th></tr></thead>
      <tbody>${srows || '<tr><td colspan="5" class="empty">Brak danych z detektorów. Sprawdź połączenie CAN detektora 10808 z Z21.</td></tr>'}</tbody></table></div>
    </section>
    <section class="card">
      <div class="card-h"><h2>Dziennik zdarzeń</h2><button class="btn sm" data-act="log-clear">Wyczyść</button></div>
      <div class="mini-log" style="max-height:340px">${logHTML(150)}</div>
    </section>
  </div>`;
}

// ============================================================
//  Akcje (kliknięcia)
// ============================================================
const thrAddr = (el) => Number(el.closest('.thr').dataset.addr);
const lrOf = (addr) => S.st?.locos?.[addr] || { step: 0, fwd: true };

const ACT = {
  tab: (el) => { saveNow(); S.tab = el.dataset.tab; lsSet('tab', S.tab); closePop(); render(); window.scrollTo(0, 0); },
  power: () => { const t = S.st?.conn?.track || {}; cmd({ cmd: 'power', on: !t.power || t.estop || t.short }); },
  'power-set': (el) => cmd({ cmd: 'power', on: el.dataset.on === '1' }),
  estop: () => cmd({ cmd: 'estop' }),
  theme: () => {
    const light = document.documentElement.dataset.theme !== 'light';
    if (light) document.documentElement.dataset.theme = 'light'; else delete document.documentElement.dataset.theme;
    lsSet('theme', light ? 'light' : 'dark');
    themeIcon();
  },

  // pulpit
  dir: (el) => { const a = thrAddr(el); cmd({ cmd: 'drive', addr: a, step: lrOf(a).step, fwd: el.dataset.fwd === '1' }); },
  'thr-stop': (el) => { const a = thrAddr(el); cmd({ cmd: 'drive', addr: a, step: 0, fwd: lrOf(a).fwd }); },
  'thr-estop': (el) => cmd({ cmd: 'loco_estop', addr: thrAddr(el) }),
  'thr-inc': (el) => { const a = thrAddr(el); const l = locoByAddr(a); const s = Math.max(0, Math.min(maxStep(l), lrOf(a).step + Number(el.dataset.d))); cmd({ cmd: 'drive', addr: a, step: s, fwd: lrOf(a).fwd }); },
  fn: (el) => cmd({ cmd: 'fn', addr: thrAddr(el), fn: Number(el.dataset.fn) }),
  'pop-stop': () => { const rb = S.st.blocks[S.pop.block] || {}; cmd({ cmd: 'block_stop', block: S.pop.block, stop: !rb.stop }); },
  'pop-place': () => { cmd({ cmd: 'set_loco_block', addr: Number($('#popLoco').value), block: S.pop.block }); },
  'pop-sim': (el) => cmd({ cmd: 'sim_occupy', block: S.pop.block, occupied: el.dataset.occ === '1', loco: Number($('#popSimLoco').value) }),

  // edytor
  tool: (el) => setTool(el.dataset.tool),
  rot: (el) => { S.ed.rot = (S.ed.rot + Number(el.dataset.d) + 8) % 8; render(); },
  'tile-rot': (el) => { const t = selTile(); if (t) { rotateTile(t, Number(el.dataset.d)); changed(false); redrawPlan(); } },
  'tile-del': () => { const t = selTile(); if (t) { removeTile(t); changed(false); redrawPlan(); } },
  'ed-block-new': () => { const name = prompt('Nazwa nowego odcinka:', `Odcinek ${L().blocks.length + 1}`); if (!name) return; const b = newBlock(name); S.ed.block = b.id; changed(true); },
  'plan-clear': () => {
    if (!confirm('Usunąć wszystkie tory z planu? Odcinki, lokomotywy i akcesoria zostaną.')) return;
    L().tiles = [];
    L().accessories = L().accessories.filter((a) => a.type === 'other');
    S.ed.sel = null;
    changed(true);
  },
  'plan-demo': async () => {
    if (!confirm('Zastąpić cały projekt (plan, odcinki, lokomotywy, akcesoria) przykładem?')) return;
    const demo = await api('/api/demo');
    demo.settings = { ...demo.settings, mode: L().settings.mode, host: L().settings.host, port: L().settings.port };
    demo._rev = L()._rev;
    S.layout = demo;
    S.ed.sel = null;
    changed(true);
  },

  // odcinki
  'block-add': () => { newBlock(); changed(true); },
  'block-del': (el) => {
    const b = blockById(el.dataset.id);
    if (!b || !confirm(`Usunąć odcinek „${b.name}”?`)) return;
    L().blocks = L().blocks.filter((x) => x.id !== b.id);
    for (const t of L().tiles) if (t.block === b.id) delete t.block;
    for (const a of L().accessories) if (a.block === b.id) delete a.block;
    changed(true);
  },
  learn: (el) => cmd({ cmd: 'learn', block: el.dataset.id || null }),
  'sensor-clear': (el) => { const b = blockById(el.dataset.id); if (b) { delete b.sensor; changed(true); } },
  'block-stop': (el) => { const rb = S.st?.blocks?.[el.dataset.id] || {}; cmd({ cmd: 'block_stop', block: el.dataset.id, stop: !rb.stop }); },

  // lokomotywy
  'loco-sel': (el) => { S.loco = el.dataset.id; S.cv.result = null; render(); },
  'loco-add': () => {
    const used = new Set(L().locos.map((l) => l.address));
    let a = 3;
    while (used.has(a)) a++;
    const l = { id: uid('l'), name: `Lokomotywa ${L().locos.length + 1}`, address: a, steps: 128, vmaxCms: 40, cv4: 8, speedTable: [], brakeTable: [], fnNames: { 0: 'Światła' } };
    L().locos.push(l);
    S.loco = l.id;
    changed(true);
  },
  'preset-apply': (el) => {
    const l = L().locos.find((x) => x.id === el.dataset.id);
    const pr = LOCO_PRESETS.find((p) => p.id === (S.presetSel || l.preset));
    if (!l || !pr) return toast('Wybierz szablon z listy', 'err');
    if (Object.values(l.fnNames || {}).some(Boolean) && !confirm(`Zastąpić nazwy funkcji lokomotywy „${l.name}” nazwami z szablonu?`)) return;
    l.fnNames = { ...pr.fnNames };
    l.preset = pr.id;
    if (pr.steps) l.steps = pr.steps;
    if (pr.lengthCm && !l.lengthCm) l.lengthCm = pr.lengthCm;
    if (pr.cv && pr.cv[4] !== undefined) l.cv4 = pr.cv[4];
    if (pr.cv && pr.cv[3] !== undefined) l.cv3 = pr.cv[3];
    changed(true);
    toast(`Wczytano ${Object.keys(pr.fnNames).length} funkcji (${pr.steps} stopni prędkości)`, 'ok');
  },
  'upd-check': () => checkUpdates(false),
  'bk-load': async () => { await saveNow(); try { S.backups = await api('/api/backups'); } catch (e) { toast(e.message, 'err'); } render(); },
  'bk-all': () => { S.bkAll = true; render(); },
  'bk-restore': async (el) => {
    const b = (S.backups || []).find((x) => x.file === el.dataset.f);
    if (!b || !confirm(`Przywrócić projekt z kopii (${new Date(b.time).toLocaleString('pl-PL')})?\n\nZmiany zrobione po tej chwili zostaną zastąpione – ale obecny stan zostanie zapisany jako kopia, więc da się to cofnąć.`)) return;
    await saveNow();
    try {
      await api('/api/backups/restore', { file: b.file });
      S.layout = await api('/api/layout');
      S.dirty = false;
      S.backups = await api('/api/backups');
      toast('Przywrócono projekt z kopii', 'ok');
      render();
    } catch (e) { toast('Nie przywrócono: ' + e.message, 'err'); }
  },
  'upd-run': () => runUpdate(),
  'photo-del': async (el) => {
    const l = L().locos.find((x) => x.id === el.dataset.id);
    if (!l || !confirm('Usunąć zdjęcie?')) return;
    await fetch('/api/photo?loco=' + encodeURIComponent(l.id), { method: 'DELETE' });
    delete l.photo;
    changed(true);
  },
  'cons-add': (el) => { const l = L().locos.find((x) => x.id === el.dataset.id); l.consists = l.consists || []; l.consists.push({ id: uid('c'), name: `Skład ${l.consists.length + 1}`, side: 'rear', wagons: [{ name: 'wagon', lengthCm: 9, lit: false }] }); changed(true); },
  'cons-del': (el) => {
    const l = L().locos.find((x) => x.id === el.dataset.id);
    const c = l.consists[Number(el.dataset.i)];
    if (!c || !confirm(`Usunąć skład „${c.name}”?`)) return;
    l.consists.splice(Number(el.dataset.i), 1);
    for (const t of L().trains || []) if (t.consist === c.id) delete t.consist;
    changed(true);
  },
  'cons-wadd': (el) => { const l = L().locos.find((x) => x.id === el.dataset.id); const c = l.consists[Number(el.dataset.i)]; c.wagons = c.wagons || []; c.wagons.push({ name: 'wagon', lengthCm: 9, lit: false }); changed(true); },
  'cons-wdel': (el) => { const l = L().locos.find((x) => x.id === el.dataset.id); l.consists[Number(el.dataset.i)].wagons.splice(Number(el.dataset.j), 1); changed(true); },
  'cons-wmove': (el) => {
    const l = L().locos.find((x) => x.id === el.dataset.id);
    const ws = l.consists[Number(el.dataset.i)].wagons;
    const j = Number(el.dataset.j);
    const k = j + Number(el.dataset.d);
    if (k < 0 || k >= ws.length) return;
    [ws[j], ws[k]] = [ws[k], ws[j]];
    changed(true);
  },
  'loco-del': (el) => {
    const l = L().locos.find((x) => x.id === el.dataset.id);
    if (!l || !confirm(`Usunąć lokomotywę „${l.name}”?`)) return;
    L().locos = L().locos.filter((x) => x !== l);
    if (l.photo) fetch('/api/photo?loco=' + encodeURIComponent(l.id), { method: 'DELETE' });
    changed(true);
  },
  'sp-add': () => { const l = L().locos.find((x) => x.id === S.loco); l.speedTable.push({ step: 40, cms: 10 }); changed(true); },
  'sp-del': (el) => { const l = L().locos.find((x) => x.id === S.loco); l.speedTable.splice(Number(el.dataset.i), 1); changed(true); },
  'br-add': () => { const l = L().locos.find((x) => x.id === S.loco); l.brakeTable.push({ step: Math.min(10, maxStep(l)), cm: 15, cv4: Number(l.cv4) || 0 }); changed(true); },
  'br-del': (el) => { const l = L().locos.find((x) => x.id === S.loco); l.brakeTable.splice(Number(el.dataset.i), 1); changed(true); },
  'cal-start': async (el) => {
    const l = L().locos.find((x) => x.id === S.loco);
    await saveNow();
    await cmd({ cmd: 'calib_start', loco: l.address, block: S.cal.block, step: Math.min(S.cal.step, maxStep(l)), mode: el.dataset.mode });
  },
  'cal-stop': (el) => cmd({ cmd: 'calib_stop', halt: el.dataset.halt === '1' }),
  'cal-brake-save': () => { if (!(S.cal.cm >= 0)) return toast('Podaj odległość w cm', 'err'); cmd({ cmd: 'calib_brake', cm: S.cal.cm }, 'Zapisano drogę hamowania'); S.cal.cm = ''; },
  'cv-quick': (el) => { S.cv.cv = Number(el.dataset.cv); S.cv.result = null; render(); },
  'cv-read': () => cvOp('read'),
  'cv-write': () => cvOp('write'),

  // akcesoria
  'asp-tpl': (el) => {
    const a = accById(el.dataset.id);
    const t = SIGNAL_TEMPLATES[S.sigTpl || 'db_ausfahr'];
    if (!a || !t) return;
    if ((a.aspects || []).length && !confirm('Zastąpić obecne obrazy sygnałowe szablonem?')) return;
    a.aspects = t.aspects(Number(a.address) || 1);
    a.stopAspect = Math.max(0, a.aspects.findIndex((x) => x.look === 'stop'));
    const go = a.aspects.findIndex((x) => x.look === 'go');
    a.goAspect = go >= 0 ? go : 1;
    changed(true);
  },
  'sig-dir-plan': (el) => { const a = accById(el.dataset.id); if (a) { a.stopDir = el.dataset.side; changed(true); } },
  'asp-clear': (el) => { const a = accById(el.dataset.id); if (a && confirm('Usunąć obrazy i wrócić do zwykłego semafora?')) { delete a.aspects; delete a.stopAspect; delete a.goAspect; changed(true); } },
  'asp-add': (el) => { const a = accById(el.dataset.id); a.aspects.push({ name: 'Nowy obraz', cmds: [{ addr: a.address, out: 0 }] }); changed(true); },
  'asp-del': (el) => {
    const a = accById(el.dataset.id);
    const i = Number(el.dataset.i);
    a.aspects.splice(i, 1);
    if (Number(a.stopAspect) >= a.aspects.length) a.stopAspect = 0;
    if (Number(a.goAspect) >= a.aspects.length) a.goAspect = Math.min(1, a.aspects.length - 1);
    changed(true);
  },
  'asp-test': async (el) => { await saveNow(); cmd({ cmd: 'aspect', id: el.dataset.id, idx: Number(el.dataset.i) }); },
  'acc-test': (el) => cmd({ cmd: 'acc', id: el.dataset.id, state: Number(el.dataset.state) }),
  'acc-tab': (el) => { S.accTab = el.dataset.k; lsSet('accTab', S.accTab); render(); },
  'sig-pick': (el) => { S.selSig = el.dataset.id; render(); },
  'acc-add': () => {
    const type = S.accTab || 'turnout';
    const n = L().accessories.filter((x) => x.type === type).length + 1;
    const a = { id: uid('a'), name: `${type === 'turnout' ? 'Zwrotnica' : type === 'signal' ? 'Semafor' : 'Akcesorium'} ${n}`, type, address: nextAccAddr(), invert: false };
    L().accessories.push(a);
    if (type === 'signal') S.selSig = a.id;
    changed(true);
  },
  'acc-del': (el) => {
    const a = accById(el.dataset.id);
    if (!a || !confirm(`Usunąć „${a.name}”?`)) return;
    L().accessories = L().accessories.filter((x) => x !== a);
    for (const t of L().tiles) if (t.acc === a.id) delete t.acc;
    changed(true);
  },

  // automatyka
  'route-del': async (el) => {
    if (!confirm('Usunąć trasę?')) return;
    if (S.st?.routes?.[el.dataset.id]) await cmd({ cmd: 'route_release', id: el.dataset.id });
    L().routes = (L().routes || []).filter((r) => r.id !== el.dataset.id);
    changed(true);
  },
  'auto-tab': (el) => { S.autoTab = el.dataset.k; lsSet('autoTab', S.autoTab); render(); },
  'scen-pick': (el) => { S.selScen = el.dataset.id; render(); },
  'sched-pick': (el) => { S.selSched = el.dataset.id; render(); },
  'sched-add': () => {
    L().schedules = L().schedules || [];
    const scs = L().scenarios || [];
    S.selSched = 'h' + Date.now().toString(36);
    L().schedules.push({ id: S.selSched, name: `Harmonogram ${L().schedules.length + 1}`, enabled: false, repeat: false, trigger: { type: 'manual' }, items: scs.slice(0, 2).map((x) => ({ scen: x.id, pauseSec: 30 })) });
    changed(true);
  },
  'sched-del': async (el) => {
    if (!confirm('Usunąć harmonogram?')) return;
    if (S.st?.sched?.[el.dataset.id]?.running) await cmd({ cmd: 'sched_stop', id: el.dataset.id });
    L().schedules = L().schedules.filter((x) => x.id !== el.dataset.id);
    changed(true);
  },
  'sched-start': async (el) => { await saveNow(); cmd({ cmd: 'sched_start', id: el.dataset.id }); },
  'sched-stop': (el) => cmd({ cmd: 'sched_stop', id: el.dataset.id }),
  'sched-day': (el) => {
    const sc = L().schedules.find((x) => x.id === el.dataset.id);
    const t = (sc.trigger = sc.trigger || { type: 'time' });
    const days = new Set(t.days && t.days.length ? t.days : [1, 2, 3, 4, 5, 6, 7]);
    const d = Number(el.dataset.d);
    if (days.has(d)) days.delete(d); else days.add(d);
    t.days = [...days].sort();
    changed(true);
  },
  'sit-add': (el) => { const sc = L().schedules.find((x) => x.id === el.dataset.sc); sc.items.push({ scen: (L().scenarios || [])[0]?.id || '', pauseSec: 30 }); changed(true); },
  'sit-add-train': (el) => { const sc = L().schedules.find((x) => x.id === el.dataset.sc); sc.items.push({ kind: 'train', train: (L().trains || [])[0]?.id || '', until: '', minutes: 5, pauseSec: 30 }); changed(true); },
  'sit-del': (el) => { const sc = L().schedules.find((x) => x.id === el.dataset.sc); sc.items.splice(Number(el.dataset.i), 1); changed(true); },
  'sit-move': (el) => {
    const sc = L().schedules.find((x) => x.id === el.dataset.sc);
    const i = Number(el.dataset.i);
    const j = i + Number(el.dataset.d);
    if (j < 0 || j >= sc.items.length) return;
    [sc.items[i], sc.items[j]] = [sc.items[j], sc.items[i]];
    changed(true);
  },
  'train-pick': (el) => { S.selTrain = el.dataset.id; render(); },
  'train-add': () => {
    L().trains = L().trains || [];
    const b = L().blocks;
    S.selTrain = uid('t');
    L().trains.push({ id: S.selTrain, name: `Pociąg ${L().trains.length + 1}`, loco: L().locos[0]?.address, kmh: 40, rounds: 0,
      stops: [{ block: b[0]?.id || '', dwell: 30, actions: [] }, { block: b[1]?.id || '', dwell: 30, actions: [{ when: 'arrive', fn: 2, mode: 'pulse', sec: 1.5 }] }] });
    changed(true);
  },
  'train-del': (el) => {
    if (!confirm('Usunąć pociąg?')) return;
    if (S.st?.trains?.[el.dataset.id]?.running) cmd({ cmd: 'train_stop', id: el.dataset.id });
    L().trains = L().trains.filter((x) => x.id !== el.dataset.id);
    changed(true);
  },
  'train-start': async (el) => { await saveNow(); cmd({ cmd: 'train_start', id: el.dataset.id }); },
  'train-stop': (el) => cmd({ cmd: 'train_stop', id: el.dataset.id }),
  'tstop-add': (el) => { const t = L().trains.find((x) => x.id === el.dataset.id); t.stops = t.stops || []; t.stops.push({ block: '', dwell: 30, actions: [] }); changed(true); },
  'tstop-del': (el) => { const t = L().trains.find((x) => x.id === el.dataset.id); t.stops.splice(Number(el.dataset.i), 1); changed(true); },
  'tstop-move': (el) => {
    const t = L().trains.find((x) => x.id === el.dataset.id);
    const i = Number(el.dataset.i);
    const j = i + Number(el.dataset.d);
    if (j < 0 || j >= t.stops.length) return;
    [t.stops[i], t.stops[j]] = [t.stops[j], t.stops[i]];
    changed(true);
  },
  'tact-add': (el) => { const t = L().trains.find((x) => x.id === el.dataset.id); const s = t.stops[Number(el.dataset.i)]; s.actions = s.actions || []; s.actions.push({ when: 'arrive', fn: 2, mode: 'pulse', sec: 1.5 }); changed(true); },
  'tact-del': (el) => { const t = L().trains.find((x) => x.id === el.dataset.id); t.stops[Number(el.dataset.i)].actions.splice(Number(el.dataset.j), 1); changed(true); },
  'scen-add': () => {
    L().scenarios = L().scenarios || [];
    const b = L().blocks;
    S.selScen = 's' + Date.now().toString(36);
    L().scenarios.push({
      id: S.selScen, name: `Scenariusz ${L().scenarios.length + 1}`, loco: L().locos[0]?.address, loop: false,
      steps: [
        { type: 'drive', kmh: 40, dir: 'fwd' },
        { type: 'stopAt', block: b[0]?.id || '' },
        { type: 'dwell', sec: 30 },
        { type: 'fn', fn: 2, mode: 'pulse', sec: 1.5 },
        { type: 'driveFor', kmh: 20, dir: 'back', sec: 3 },
      ],
    });
    changed(true);
  },
  'scen-del': (el) => {
    if (!confirm('Usunąć scenariusz?')) return;
    if (S.st?.scen?.[el.dataset.id]?.running) cmd({ cmd: 'scen_stop', id: el.dataset.id });
    L().scenarios = L().scenarios.filter((x) => x.id !== el.dataset.id);
    changed(true);
  },
  'scen-start': async (el) => { await saveNow(); cmd({ cmd: 'scen_start', id: el.dataset.id }); },
  'scen-stop': (el) => cmd({ cmd: 'scen_stop', id: el.dataset.id }),
  'step-add': (el) => { const sc = L().scenarios.find((x) => x.id === el.dataset.sc); sc.steps.push({ type: 'wait', ...stepDefaults('wait') }); changed(true); },
  'step-del': (el) => { const sc = L().scenarios.find((x) => x.id === el.dataset.sc); sc.steps.splice(Number(el.dataset.i), 1); changed(true); },
  'step-move': (el) => {
    const sc = L().scenarios.find((x) => x.id === el.dataset.sc);
    const i = Number(el.dataset.i);
    const j = i + Number(el.dataset.d);
    if (j < 0 || j >= sc.steps.length) return;
    [sc.steps[i], sc.steps[j]] = [sc.steps[j], sc.steps[i]];
    changed(true);
  },
  'sh-add': () => {
    const b = L().blocks;
    L().automations.push({ id: uid('w'), type: 'shuttle', name: `Wahadło ${L().automations.length + 1}`, loco: L().locos[0]?.address, blockA: b[0]?.id || '', blockB: b[1]?.id || '', dirToB: true, step: 40, wait: 10 });
    changed(true);
  },
  'sh-del': (el) => { if (!confirm('Usunąć tę automatykę?')) return; L().automations = L().automations.filter((a) => a.id !== el.dataset.id); changed(true); },
  'sh-start': async (el) => { await saveNow(); cmd({ cmd: 'shuttle_start', id: el.dataset.id }); },
  'sh-stop': (el) => cmd({ cmd: 'shuttle_stop', id: el.dataset.id }),

  // centralka
  reconnect: async () => { await saveNow(); cmd({ cmd: 'reconnect' }, 'Łączenie…'); },
  'query-det': () => cmd({ cmd: 'query_detectors' }),
  'log-clear': () => cmd({ cmd: 'log_clear' }),
};

Object.assign(ACT, DASH_ACT);

// zmiany <select> z dedykowaną obsługą
const ACTC = {
  'tile-block': (el) => {
    const t = selTile();
    if (!t) return;
    let v = el.value;
    if (v === '__new') {
      const name = prompt('Nazwa nowego odcinka:', `Odcinek ${L().blocks.length + 1}`);
      if (!name) { redrawPlan(); return; }
      v = newBlock(name).id;
    }
    if (v) t.block = v; else delete t.block;
    linkSignal(t);
    changed(false);
    redrawPlan();
  },
  'ed-block': (el) => { S.ed.block = el.value; },
  'sched-master': (el) => cmd({ cmd: 'sched_master', on: el.checked }),
  'step-type': (el) => { const sc = L().scenarios.find((x) => x.id === el.dataset.sc); sc.steps[Number(el.dataset.i)] = { type: el.value, ...stepDefaults(el.value) }; changed(true); },
  'route-detour': (el) => { const r = (L().routes || []).find((x) => x.id === el.dataset.id); if (r) { if (el.checked) delete r.noDetour; else r.noDetour = true; changed(false); } },
  'asp-role-sel': (el) => { const a = accById(el.dataset.id); if (!a) return; if (el.value) a[el.value] = Number(el.dataset.i); changed(true); },
  'asp-role': (el) => { const a = accById(el.dataset.id); if (!a) return; a[el.dataset.role] = Number(el.dataset.i); changed(true); },
  'sensor-pick': (el) => {
    const b = blockById(el.dataset.id);
    if (!b) return;
    const key = el.value;
    if (key) {
      // jedno wejście = jeden odcinek: zdejmij je z innego odcinka
      for (const o of L().blocks) if (o.sensor === key && o.id !== b.id) { delete o.sensor; toast(`Wejście zabrano z odcinka „${o.name}”`); }
      b.sensor = key;
    } else delete b.sensor;
    changed(true);
  },
  bgcut: (el) => lsSet('bgcut', el.checked ? '1' : '0'),
  'grid-style': (el) => { S.ed.grid = el.value; lsSet('grid', el.value); redrawPlan(); },
  'dslip-two': (el) => {
    const t = selTile();
    if (!t) return;
    if (el.checked && !t.acc2) {
      const a1 = accById(t.acc);
      t.acc2 = newTurnoutAcc(a1 ? a1.name + ' B' : undefined).id;
    } else if (!el.checked && t.acc2) {
      const id = t.acc2;
      delete t.acc2;
      removeAccIfUnused(id);
    }
    changed(false);
    redrawPlan();
  },
  'cv-mode': (el) => { S.cv.mode = el.value; S.cv.result = null; },
};

async function cvOp(kind) {
  const l = L().locos.find((x) => x.id === S.loco);
  const c = S.cv;
  if (!(c.cv >= 1)) return toast('Podaj numer CV', 'err');
  if (kind === 'write' && !(c.value >= 0 && c.value <= 255)) return toast('Wartość CV musi być w zakresie 0–255', 'err');
  const name = c.mode === 'prog' ? (kind === 'read' ? 'cv_read' : 'cv_write') : kind === 'read' ? 'pom_read' : 'pom_write';
  c.busy = true;
  c.result = null;
  render();
  const r = await cmd({ cmd: name, cv: c.cv, value: c.value, addr: l.address });
  c.busy = false;
  if (r) {
    c.result = `CV${c.cv} = ${r.value}`;
    if (kind === 'read') c.value = r.value;
    if (c.cv === 4 && r.value !== undefined) { l.cv4 = r.value; changed(false); }
    if (c.cv === 3 && r.value !== undefined) { l.cv3 = r.value; changed(false); }
    toast(kind === 'read' ? `Odczytano CV${c.cv} = ${r.value}` : `Zapisano CV${c.cv} = ${r.value}`, 'ok');
  }
  if (S.tab === 'locos') render();
}

// ============================================================
//  Start
// ============================================================
function connectEvents() {
  const es = new EventSource('/api/events');
  es.addEventListener('state', (e) => {
    S.st = JSON.parse(e.data);
    S.clockOff = S.st.t - Date.now();
    onState();
  });
  es.addEventListener('layout', (e) => {
    const p = JSON.parse(e.data);
    if (p.by === CLIENT_ID || Number(p.rev) === Number(S.layout._rev)) return;
    reloadLayout();
  });
  es.addEventListener('patch', (e) => {
    const p = JSON.parse(e.data);
    if (p.kind === 'settings') S.layout.settings[p.field] = p.value;
    const o = Array.isArray(S.layout[p.kind]) ? S.layout[p.kind].find((x) => x.id === p.id) : null;
    if (o) { if (p.value === null) delete o[p.field]; else o[p.field] = p.value; }
    if (S.tab !== 'panel' && S.tab !== 'plan') softRender();
  });
  es.onerror = () => {
    const pill = $('#connPill');
    pill.className = 'pill off';
    pill.textContent = '○ Serwer niedostępny';
  };
}

(async function init() {
  try {
    S.layout = await api('/api/layout');
  } catch (e) {
    $('#main').innerHTML = `<div class="card empty">Nie można połączyć się z serwerem aplikacji: ${esc(e.message)}</div>`;
    return;
  }
  themeIcon();
  render();
  connectEvents();
  checkServerVersion();
  setTimeout(() => checkUpdates(true).then((u) => { if (u && u.behind) toast('Dostępna jest nowa wersja aplikacji – zakładka Centralka', 'ok'); }), 3000);
  setInterval(() => {
    if (S.tab === 'panel' && S.st) for (const el of $$('.thr')) updThr(el);
  }, 250);
  window.addEventListener('beforeunload', () => {
    if (S.dirty) fetch('/api/layout', { method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Client': CLIENT_ID }, body: JSON.stringify(S.layout), keepalive: true });
  });
})();

// ============================================================
//  Zdjęcia lokomotyw: zmniejszenie w przeglądarce i wysyłka na serwer
// ============================================================
async function uploadPhoto(locoId, file) {
  if (!file) return;
  const l = L().locos.find((x) => x.id === locoId);
  if (!l) return;
  try {
    const img = await new Promise((res, rej) => {
      const i = new Image();
      i.onload = () => res(i);
      i.onerror = () => rej(new Error('Nie można odczytać obrazu'));
      i.src = URL.createObjectURL(file);
    });
    const max = 900;
    const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * k);
    c.height = Math.round(img.naturalHeight * k);
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0, c.width, c.height);
    let cut = false;
    if (lsGet('bgcut') !== '0') cut = removeBackground(c);
    const png = cut || /png|webp|gif/.test(file.type); // zachowaj przezroczystość
    const blob = await new Promise((res) => c.toBlob(res, png ? 'image/png' : 'image/jpeg', 0.88));
    const r = await fetch('/api/photo?loco=' + encodeURIComponent(l.id), { method: 'POST', headers: { 'Content-Type': blob.type }, body: blob });
    const j = await r.json();
    if (r.status === 404) throw new Error('Serwer nie obsługuje zdjęć – uruchom go ponownie (Ctrl+C, potem node server/index.js).');
    if (!r.ok) throw new Error(j.error || 'Błąd wysyłania');
    l.photo = j.file;
    changed(true);
    toast('Zapisano zdjęcie', 'ok');
  } catch (e) {
    toast(e.message, 'err');
  }
}

// Ostrzeżenie, gdy pliki strony są nowsze niż działający serwer (np. po podmianie plików bez restartu).
async function checkServerVersion() {
  let v = null;
  try { v = (await api('/api/version')).version; } catch (_) { /* stary serwer nie zna tego adresu */ }
  if (v === APP_VERSION) return;
  const el = document.createElement('div');
  el.className = 'banner';
  el.innerHTML = `<b>Serwer działa w starej wersji${v ? ' (' + esc(v) + ')' : ''}.</b> Strona ma wersję ${APP_VERSION}.
    Zatrzymaj serwer w Terminalu (Ctrl+C) i uruchom go ponownie poleceniem <code>node server/index.js</code>, potem odśwież stronę.`;
  document.body.prepend(el);
}

// Usuwa jasne, jednolite tło stykające się z krawędziami zdjęcia (wypełnianie od brzegów)
// i przycina obraz do lokomotywy. Zwraca true, jeśli coś usunięto.
function removeBackground(canvas) {
  const w = canvas.width;
  const h = canvas.height;
  const ctx = canvas.getContext('2d');
  const im = ctx.getImageData(0, 0, w, h);
  const d = im.data;
  // kolor tła = średnia z narożników; musi być jasny i mało nasycony
  const corners = [[0, 0], [w - 1, 0], [0, h - 1], [w - 1, h - 1]].map(([x, y]) => (y * w + x) * 4);
  if (corners.some((i) => d[i + 3] < 200)) return false; // już ma przezroczystość
  const bg = [0, 1, 2].map((k) => corners.reduce((a, i) => a + d[i + k], 0) / 4);
  if (Math.min(...bg) < 170 || Math.max(...bg) - Math.min(...bg) > 40) return false;
  const tol = 38;
  const near = (i) => Math.abs(d[i] - bg[0]) < tol && Math.abs(d[i + 1] - bg[1]) < tol && Math.abs(d[i + 2] - bg[2]) < tol;
  const seen = new Uint8Array(w * h);
  const stack = [];
  for (let x = 0; x < w; x++) stack.push(x, (h - 1) * w + x);
  for (let y = 0; y < h; y++) stack.push(y * w, y * w + w - 1);
  let removed = 0;
  while (stack.length) {
    const p = stack.pop();
    if (seen[p]) continue;
    seen[p] = 1;
    const i = p * 4;
    if (!near(i)) continue;
    d[i + 3] = 0;
    removed++;
    const x = p % w;
    if (x > 0) stack.push(p - 1);
    if (x < w - 1) stack.push(p + 1);
    if (p >= w) stack.push(p - w);
    if (p < w * (h - 1)) stack.push(p + w);
  }
  if (removed < w * h * 0.05) return false;
  // 2) zamknięte „okienka” tła, np. wnętrze pantografu albo prześwit między wózkami:
  //    większe obszary w kolorze tła, które nie stykają się z krawędzią
  const tol2 = 26;
  const near2 = (i) => Math.abs(d[i] - bg[0]) < tol2 && Math.abs(d[i + 1] - bg[1]) < tol2 && Math.abs(d[i + 2] - bg[2]) < tol2;
  const minArea = Math.max(25, Math.round(w * h * 0.00025));
  for (let p0 = 0; p0 < w * h; p0++) {
    if (seen[p0] || !near2(p0 * 4)) continue;
    const comp = [];
    stack.push(p0);
    seen[p0] = 1;
    while (stack.length) {
      const p = stack.pop();
      comp.push(p);
      const x = p % w;
      for (const q of [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p >= w ? p - w : -1, p < w * (h - 1) ? p + w : -1]) {
        if (q >= 0 && !seen[q] && near2(q * 4)) { seen[q] = 1; stack.push(q); }
      }
    }
    if (comp.length >= minArea) for (const p of comp) d[p * 4 + 3] = 0;
  }
  // 3) wygładzenie krawędzi: jasna obwódka przy usuniętym tle staje się półprzezroczysta
  const alpha0 = new Uint8Array(w * h);
  for (let p = 0; p < w * h; p++) alpha0[p] = d[p * 4 + 3];
  for (let p = 0; p < w * h; p++) {
    if (!alpha0[p]) continue;
    const x = p % w;
    const edge = (x > 0 && !alpha0[p - 1]) || (x < w - 1 && !alpha0[p + 1]) || (p >= w && !alpha0[p - w]) || (p < w * (h - 1) && !alpha0[p + w]);
    if (!edge) continue;
    const i = p * 4;
    const dist = Math.max(Math.abs(d[i] - bg[0]), Math.abs(d[i + 1] - bg[1]), Math.abs(d[i + 2] - bg[2]));
    if (dist < 90) d[i + 3] = Math.round((dist / 90) * 255);
  }
  // przytnij do widocznej części
  let x0 = w; let y0 = h; let x1 = -1; let y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (d[(y * w + x) * 4 + 3] > 20) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  ctx.putImageData(im, 0, 0);
  if (x1 < x0) return true;
  const pad = 4;
  x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad); x1 = Math.min(w - 1, x1 + pad); y1 = Math.min(h - 1, y1 + pad);
  const part = ctx.getImageData(x0, y0, x1 - x0 + 1, y1 - y0 + 1);
  canvas.width = x1 - x0 + 1;
  canvas.height = y1 - y0 + 1;
  canvas.getContext('2d').putImageData(part, 0, 0);
  return true;
}

// ============================================================
//  Aktualizacje z GitHuba
// ============================================================
function updHTML() {
  const u = S.upd;
  if (!u) return `<button class="btn" data-act="upd-check">${ic('refresh')}Sprawdź aktualizacje</button>`;
  if (u.busy) return `<span class="muted">${esc(u.busy === true ? 'Sprawdzam…' : u.busy)}</span>`;
  if (u.error) return `<div class="note warn">${esc(u.error)}</div><div class="row"><button class="btn" data-act="upd-check">${ic('refresh')}Spróbuj ponownie</button></div>`;
  if (!u.git) return `<p class="muted">${esc(u.message)}</p>`;
  if (!u.behind) return `<p>Masz najnowszą wersję.</p><button class="btn sm" data-act="upd-check">${ic('refresh')}Sprawdź ponownie</button>`;
  return `<p><b>Dostępna aktualizacja (${u.behind} ${u.behind === 1 ? 'zmiana' : 'zmian'}):</b></p>
    <ul>${u.changes.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>
    <div class="row"><button class="btn pri" data-act="upd-run">${ic('download')}Aktualizuj teraz</button></div>
    ${(u.restart ?? u.launcher) ? '<p class="hint">Serwer uruchomi się ponownie, a strona odświeży się po wznowieniu połączenia.</p>' : '<p class="hint">Po tej aktualizacji uruchom serwer ponownie, aby włączyć automatyczny restart.</p>'}`;
}
function drawUpd() { const b = document.getElementById('updBox'); if (b) b.innerHTML = updHTML(); }
async function checkUpdates(silent) {
  S.upd = { busy: true };
  drawUpd();
  try { S.upd = await api('/api/update/check'); } catch (e) { S.upd = { error: e.message }; }
  drawUpd();
  if (!silent && S.upd.behind) toast('Dostępna jest nowa wersja aplikacji – zakładka Centralka', 'ok');
  return S.upd;
}
function backupsHTML() {
  const list = S.backups || [];
  if (!list.length) return '<div class="empty small">Brak kopii – powstają automatycznie podczas pracy.</div>';
  const cur = L();
  const curSig = cur.accessories.filter((a) => a.type === 'signal').length;
  const fmtT = (ms) => new Date(ms).toLocaleString('pl-PL', { weekday: 'short', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });
  const diff = (n, c) => n !== c ? ` <b style="color:var(--yellow)">(teraz ${c})</b>` : '';
  return `<div class="tscroll"><table class="t"><thead><tr><th>Kiedy</th><th>Tory</th><th>Lok.</th><th>Zwrotnice</th><th>Semafory</th><th>Trasy</th><th>Scenariusze</th><th>Harmonogramy</th><th></th></tr></thead><tbody>
    ${list.slice(0, S.bkAll ? 200 : 25).map((b) => { const x = b.sum; return `<tr>
      <td class="nowrap">${fmtT(b.time)}${b.file.includes('przed-przywroceniem') ? '<div class="muted small">przed przywróceniem</div>' : ''}</td>
      ${x ? `<td>${x.tiles}</td><td>${x.locos}</td><td>${x.turnouts}</td>
      <td title="${esc(x.signalNames.join(', '))}">${x.signals}${diff(x.signals, curSig)}</td>
      <td>${x.routes}</td><td>${x.scenarios}</td>
      <td title="${esc(x.scheduleNames.join(', '))}">${x.schedules}${diff(x.schedules, (cur.schedules || []).length)}</td>
      <td><button class="btn sm" data-act="bk-restore" data-f="${esc(b.file)}">${ic('download')}Przywróć</button></td>` : '<td colspan="8" class="muted">plik uszkodzony</td>'}</tr>`; }).join('')}
  </tbody></table></div>
  ${list.length > 25 && !S.bkAll ? `<button class="btn sm" data-act="bk-all">Pokaż wszystkie (${list.length})</button>` : ''}
  <p class="hint">Żółta liczba = inna niż teraz. Najedź na liczbę semaforów lub harmonogramów, żeby zobaczyć ich nazwy.</p>`;
}

async function runUpdate() {
  S.upd = { busy: 'Pobieram aktualizację…' };
  drawUpd();
  try {
    await saveNow();
    if (S.dirty) throw new Error('Zapisz zmiany w projekcie przed aktualizacją.');
    const r = await api('/api/update', {});
    if (r.restart) {
      S.upd = { busy: 'Serwer uruchamia się ponownie…' };
      drawUpd();
      await waitForRestart(r.instance);
      location.reload();
      return;
    } else {
      toast('Zaktualizowano. Uruchom serwer ponownie (Ctrl+C, potem node server/index.js).', 'ok');
    }
    S.upd = null;
  } catch (e) {
    S.upd = { error: e.message };
  }
  drawUpd();
}

async function waitForRestart(previous) {
  const until = Date.now() + 30000;
  while (Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 750));
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1500);
    try {
      const response = await fetch('/api/version', { cache: 'no-store', signal: controller.signal });
      if (!response.ok) continue;
      const { instance } = await response.json();
      if (instance && instance !== previous) return;
    } catch (_) { /* serwer wyłącza się na czas restartu */ }
    finally { clearTimeout(timeout); }
  }
  throw new Error('Serwer nie odpowiedział po aktualizacji. Sprawdź komunikat w Terminalu.');
}
