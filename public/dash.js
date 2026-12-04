'use strict';
/* global S, L, $, $$, esc, ic, cmd, Render, Track, lsGet, lsSet, locoByAddr, blockById, blockName, locoName, accById,
   tileAt, maxStep, fmt, nowSrv, locoOptions, logHTML, KMH */
// ============================================================
//  PULPIT STEROWANIA – plan makiety + konfigurowalne okna
// ============================================================

const WTYPES = {
  throttle: { title: 'Pulpit jazdy', icon: 'gauge', multi: true, desc: 'Prędkość, kierunek i funkcje lokomotywy' },
  locos: { title: 'Lokomotywy', icon: 'train', desc: 'Lista taboru i stan' },
  turnouts: { title: 'Zwrotnice', icon: 'div', desc: 'Przełączanie zwrotnic' },
  signals: { title: 'Sygnały', icon: 'signal', desc: 'Semafory i STOP na odcinkach' },
  blocks: { title: 'Odcinki', icon: 'blocks', desc: 'Zajętość odcinków' },
  log: { title: 'Zdarzenia', icon: 'list', desc: 'Dziennik zdarzeń' },
  auto: { title: 'Automatyka', icon: 'auto', desc: 'Wahadła: start i stop' },
  status: { title: 'Centralka', icon: 'router', desc: 'Prąd, napięcie, zasilanie toru' },
  schedule: { title: 'Harmonogram', icon: 'auto', desc: 'Kolejka scenariuszy, następne uruchomienie' },
  scenarios: { title: 'Scenariusze', icon: 'list', desc: 'Start i stop scenariuszy, aktualny krok' },
  routes: { title: 'Trasy', icon: 'route', desc: 'Drogi przebiegu: ustawianie jednym kliknięciem' },
};
const DOCKS = [['left', 'Lewa kolumna'], ['right', 'Prawa kolumna'], ['bottom', 'Dół']];

function defaultDash() {
  return {
    v: 1,
    wins: [
      { id: 'w1', type: 'throttle', dock: 'right', min: false, loco: null },
      { id: 'w2', type: 'locos', dock: 'right', min: false },
      { id: 'w3', type: 'turnouts', dock: 'right', min: true },
      { id: 'w4', type: 'signals', dock: 'right', min: true },
      { id: 'w5', type: 'routes', dock: 'right', min: false },
    ],
  };
}
function D() {
  if (!S.dash) {
    try { const d = JSON.parse(lsGet('dash')); if (d && Array.isArray(d.wins)) S.dash = d; } catch (_) { /* domyślny */ }
    if (!S.dash) S.dash = defaultDash();
  }
  return S.dash;
}
function saveDash() { lsSet('dash', JSON.stringify(D())); }
const winById = (id) => D().wins.find((w) => w.id === id);
function V() { if (!S.view) S.view = { z: 1, cx: null, cy: null }; return S.view; }

// ---------- zdjęcie / sylwetka lokomotywy ----------
function locoSilhouette(color, kind) {
  const panto = kind === 'e' ? '<path d="M78 6 92 -3 106 6M92 -3h16" stroke="#9aa6b8" stroke-width="2" fill="none"/>' : '<rect x="84" y="3" width="32" height="6" rx="2" fill="#3a4250"/>';
  const win = Array.from({ length: 5 }, (_, i) => `<rect x="${58 + i * 17}" y="16" width="11" height="8" rx="1.5" fill="#bcd2ee" opacity=".85"/>`).join('');
  return `<svg viewBox="0 -8 200 66" class="sil">${panto}<path d="M22 18Q24 9 34 9H166Q176 9 178 18L184 40H16Z" fill="${color}"/>
    <path d="M22 18Q24 9 34 9H166Q176 9 178 18L179 22H21Z" fill="#fff" opacity=".12"/>
    <rect x="27" y="15" width="15" height="10" rx="2" fill="#dbe8f8"/><rect x="158" y="15" width="15" height="10" rx="2" fill="#dbe8f8"/>${win}
    <rect x="16" y="31" width="168" height="3" fill="#fff" opacity=".75"/><rect x="18" y="40" width="164" height="6" rx="1" fill="#252b35"/>
    ${[40, 62, 138, 160].map((x) => `<circle cx="${x}" cy="49" r="7" fill="#161a21" stroke="#4a5363" stroke-width="2"/><circle cx="${x}" cy="49" r="2" fill="#6b7585"/>`).join('')}</svg>`;
}
function locoPic(l) {
  if (l && l.photo) return `<img src="/photos/${encodeURIComponent(l.photo)}" alt="" loading="lazy">`;
  return locoSilhouette((l && l.color) || '#2b62c9', (l && l.kind) || 'e');
}

// ikona funkcji na podstawie jej nazwy
function fnIcon(name) {
  const n = (name || '').toLowerCase();
  if (/głośność −|glosnosc -|głośność -/.test(n)) return 'minus';
  if (/głośność \+|glosnosc \+/.test(n)) return 'plus';
  if (/wycisz|mute/.test(n)) return 'x';
  if (/hamow|brems/.test(n)) return 'stop';
  if (/czuwak|usterk|kontrola jazdy/.test(n)) return 'bolt';
  if (/drzwi/.test(n)) return 'dock';
  if (/przejazd/.test(n)) return 'train';
  if (/pisk/.test(n)) return 'wave';
  if (/gwizd|syren|makrofon/.test(n)) return 'horn';
  if (/świat|swiat|oświetl|oswietl|lamp|reflekt/.test(n)) return 'bulb';
  if (/syren|gwizd|sygna|trąb|trab|horn/.test(n)) return 'horn';
  if (/dźwięk|dzwiek|silnik|sound|odgł/.test(n)) return 'wave';
  if (/went|kompres|fan/.test(n)) return 'fan';
  if (/sprzęg|sprzeg|rozprz/.test(n)) return 'link';
  if (/kabin|wnętrz|wnetrz/.test(n)) return 'cab';
  if (/manew|wolno|shunt/.test(n)) return 'gauge';
  return null;
}

// ============================================================
//  Szkielet pulpitu
// ============================================================
function renderPanel() {
  const d = D();
  const by = (k) => d.wins.filter((w) => w.dock === k);
  const cls = DOCKS.filter(([k]) => !by(k).length).map(([k]) => 'no-' + k).join(' ');
  return `<div class="dash ${cls}" id="dash">
    ${DOCKS.map(([k, n]) => `<div class="dock dock-${k}" data-dock="${k}">${by(k).map(winHTML).join('')}<div class="dock-hint">${ic('dock')}${n}<br><small>upuść okno tutaj</small></div></div>`).join('')}
    <section class="card plan-card">
      <div class="ch">
        <h2>Plan makiety</h2>
        <div class="legend"><span><i class="l-run"></i>jazda</span><span><i class="l-occ"></i>zajęty</span><span><i class="l-side"></i>rozjazd w bok</span><span><i class="l-free"></i>wolny</span><span><i class="l-train"></i>droga pociągu</span></div>
        <div class="tools">
          <button class="iconbtn" data-act="pz" data-z="out" title="Pomniejsz">${ic('minus')}</button>
          <button class="iconbtn" data-act="pz" data-z="in" title="Powiększ">${ic('plus')}</button>
          <button class="iconbtn" data-act="pz" data-z="fit" title="Dopasuj">${ic('expand')}</button>
          <button class="btn" data-act="win-menu">${ic('layers')}Okna</button>
        </div>
      </div>
      <div id="routeBar" class="routebar"></div>
      <div id="panelSvg" class="plan-host"></div>
    </section>
  </div>`;
}

function winTitle(w) {
  if (w.type === 'throttle') { const l = locoByAddr(w.loco); return l ? l.name : WTYPES.throttle.title; }
  return WTYPES[w.type].title;
}

function winHTML(w) {
  const t = WTYPES[w.type];
  return `<section class="win ${w.min ? 'min' : ''}" data-wid="${w.id}">
    <header class="win-h" draggable="true" title="Przeciągnij, aby przenieść okno">
      <span class="grip">${ic('grip')}</span><span class="win-t">${ic(t.icon)}<span>${esc(winTitle(w))}</span></span>
      <span class="win-btns">
        <button class="wb" data-act="win-move" title="Przenieś">${ic('move')}</button>
        <button class="wb" data-act="win-min" title="${w.min ? 'Rozwiń' : 'Zwiń'}">${ic(w.min ? 'chevdown' : 'chevup')}</button>
        <button class="wb" data-act="win-close" title="Zamknij okno">${ic('x')}</button>
      </span>
    </header>
    <div class="win-b" id="wb-${w.id}"></div>
  </section>`;
}

function mountPanel() {
  const host = $('#panelSvg');
  host.addEventListener('pointerdown', planDown);
  host.addEventListener('pointermove', planMove);
  host.addEventListener('pointerup', planUp);
  host.addEventListener('pointercancel', () => { S.pan = null; });
  host.addEventListener('wheel', planWheel, { passive: false });
  // treść okien budujemy raz, potem tylko aktualizujemy
  for (const w of D().wins) fillWin(w, true);
  livePanel();
}

function livePanel() {
  const host = $('#panelSvg');
  if (!host || !S.st) return;
  const active = Object.entries(S.st.routes || {}).map(([id, a]) => a.path || (L().routes || []).find((r) => r.id === id)?.path).filter(Boolean);
  host.innerHTML = Render.svg(L(), S.st, { mode: 'panel', C: 40, vb: planVB(), routes: active, trainPaths: Object.values(S.st?.trains || {}).map((r) => r.running && r.path).filter(Boolean), preview: S.routePick?.path, pickFrom: S.routePick?.from });
  drawRouteBar();
  for (const w of D().wins) fillWin(w, false);
  if (S.pop) drawPop();
}

// ---------- powiększanie i przesuwanie planu ----------
function planVB() {
  const b = Render.cropBox(L(), 40);
  const v = V();
  if (v.z <= 1) return b;
  const w = b.w / v.z;
  const h = b.h / v.z;
  const cx = Math.max(b.x + w / 2, Math.min(b.x + b.w - w / 2, v.cx ?? b.x + b.w / 2));
  const cy = Math.max(b.y + h / 2, Math.min(b.y + b.h - h / 2, v.cy ?? b.y + b.h / 2));
  v.cx = cx; v.cy = cy;
  return { x: cx - w / 2, y: cy - h / 2, w, h };
}
function svgPoint(svg, e) {
  const p = svg.createSVGPoint();
  p.x = e.clientX; p.y = e.clientY;
  return p.matrixTransform(svg.getScreenCTM().inverse());
}
function zoomAt(f, px, py) {
  const v = V();
  const vb = planVB();
  const z2 = Math.max(1, Math.min(8, v.z * f));
  if (z2 === v.z) return;
  if (px === undefined) { px = vb.x + vb.w / 2; py = vb.y + vb.h / 2; }
  const k = v.z / z2;
  v.cx = px - (px - (vb.x + vb.w / 2)) * k;
  v.cy = py - (py - (vb.y + vb.h / 2)) * k;
  v.z = z2;
  livePanel();
}
function planWheel(e) {
  const svg = e.currentTarget.querySelector('svg');
  if (!svg) return;
  e.preventDefault();
  const p = svgPoint(svg, e);
  zoomAt(e.deltaY < 0 ? 1.15 : 1 / 1.15, p.x, p.y);
}
function planDown(e) {
  if (e.button !== 0) return;
  const svg = e.currentTarget.querySelector('svg');
  S.pan = { x: e.clientX, y: e.clientY, moved: false, cx: V().cx, cy: V().cy, scale: svg ? svg.getScreenCTM().a : 1 };
  e.currentTarget.setPointerCapture(e.pointerId);
}
function planMove(e) {
  const p = S.pan;
  if (!p) return;
  const dx = e.clientX - p.x;
  const dy = e.clientY - p.y;
  if (!p.moved && Math.hypot(dx, dy) < 5) return;
  p.moved = true;
  if (V().z <= 1) return;
  V().cx = p.cx - dx / p.scale;
  V().cy = p.cy - dy / p.scale;
  livePanel();
}
function planUp(e) {
  const p = S.pan;
  S.pan = null;
  if (p && !p.moved) onPanelClick(e);
}

// ============================================================
//  Okna
// ============================================================
function fillWin(w, fresh) {
  const box = document.getElementById('wb-' + w.id);
  if (!box || w.min) return;
  if (w.type === 'throttle') {
    if (fresh || !box.firstElementChild || Number(box.firstElementChild.dataset.addr) !== Number(w.loco)) box.innerHTML = thrBody(w);
    const el = box.querySelector('.thr');
    if (el) updThr(el);
    return;
  }
  // nie przebudowuj okna, w którym użytkownik właśnie coś klika
  if (!fresh && box.matches(':hover') && S.pointerDown) return;
  const html = WBODY[w.type] ? WBODY[w.type](w) : '';
  if (box.__html !== html) { box.innerHTML = html; box.__html = html; }
}

// ---------- tworzenie trasy kliknięciem na planie ----------
function routePickClick(t) {
  const rp = S.routePick;
  if (!t || !Track.tileRoutes(t).some((r) => r.length === 2)) { toast('Kliknij tor (nie napis ani peron)', 'err'); return; }
  if (rp.step === 'from' || rp.path) {
    S.routePick = { step: 'to', from: { x: t.x, y: t.y }, editId: rp.editId };
  } else {
    const idx = Track.indexTiles(L().tiles);
    const path = Track.findPath(L().tiles, idx, rp.from, { x: t.x, y: t.y });
    if (!path) { toast('Między tymi torami nie ma połączenia', 'err'); return; }
    const { sets, diverging } = Track.pathSettings(idx, path);
    const toT = tileAt(t.x, t.y);
    const fromT = tileAt(rp.from.x, rp.from.y);
    // podpowiedź semafora: semafor stojący na drodze albo chroniący odcinek startowy
    const onPath = path.map((p) => tileAt(p.x, p.y)).filter((q) => q && q.type === 'signal' && q.acc).map((q) => q.acc);
    const sig = onPath[0] || (fromT.block && L().accessories.find((a) => a.type === 'signal' && a.block === fromT.block)?.id) || '';
    const name = `${fromT.block ? blockName(fromT.block) : 'Tor'} → ${toT.block ? blockName(toT.block) : 'tor ' + t.x + ',' + t.y}`;
    const old = rp.editId && (L().routes || []).find((x) => x.id === rp.editId);
    S.routePick = { step: 'done', editId: rp.editId, from: rp.from, to: { x: t.x, y: t.y }, path, sets, diverging, toBlock: toT.block || null, signal: old ? old.signal || '' : sig, name: old ? old.name : name };
  }
  livePanel();
}

function drawRouteBar() {
  const bar = $('#routeBar');
  if (!bar) return;
  const rp = S.routePick;
  if (!rp) { bar.innerHTML = ''; return; }
  if (rp.step === 'from') bar.innerHTML = `${ic('route')}<b>${rp.editId ? 'Nowa droga dla trasy' : 'Nowa trasa'}:</b> kliknij na planie tor, na którym trasa się zaczyna. <button class="btn sm" data-act="route-cancel">Anuluj</button>`;
  else if (rp.step === 'to') bar.innerHTML = `${ic('route')}<b>Nowa trasa:</b> teraz kliknij tor docelowy. <button class="btn sm" data-act="route-cancel">Anuluj</button>`;
  else {
    if (bar.contains(document.activeElement)) return;
    const sigs = L().accessories.filter((a) => a.type === 'signal');
    bar.innerHTML = `${ic('route')}<b>Trasa:</b> ${rp.sets.length} ${rp.sets.length === 1 ? 'napęd' : 'napędów'} · ${rp.diverging ? 'przez rozjazd w bok (Hp2)' : 'na wprost (Hp1)'}
      <input type="text" id="routeName" value="${esc(rp.name)}">
      <select id="routeSig"><option value="">bez semafora</option>${sigs.map((a) => `<option value="${a.id}" ${a.id === rp.signal ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select>
      <button class="btn pri sm" data-act="route-save">${ic('check')}${rp.editId ? 'Zapisz zmiany' : 'Zapisz trasę'}</button>
      <button class="btn sm" data-act="route-cancel">Anuluj</button>`;
  }
}

const WBODY = {
  schedule() {
    const list = L().schedules || [];
    const st = S.st?.sched || {};
    const on = S.st?.scheduleOn !== false;
    if (!list.length) return `<div class="empty small">Brak harmonogramów. <a href="#" data-act="tab" data-tab="auto">Utwórz w zakładce Automatyka</a></div>`;
    return `<div class="arow"><span class="nm">Harmonogram ${on ? 'włączony' : '<b style="color:var(--yellow)">wstrzymany</b>'}</span><button class="chip ${on ? '' : 'green'}" data-act="sched-toggle" data-on="${on ? 0 : 1}">${on ? 'Wstrzymaj' : 'Włącz'}</button></div>
      <div class="wlist">${list.map((sc) => {
      const r = st[sc.id] || {};
      const items = sc.items || [];
      const sub = r.running ? `${r.item + 1}/${items.length}: ${r.text || ''}${r.until ? ' – ' + Math.max(0, Math.ceil((r.until - nowSrv()) / 1000)) + ' s' : ''}`
        : r.error ? 'błąd: ' + r.error : `${schedTriggerText(sc)}${sc.enabled && r.next ? ' · następne ' + fmtNext(r.next) : ''}`;
      return `<div class="arow"><span class="dot ${r.running ? 'g' : r.error ? 'r' : ''}"></span><span class="nm">${esc(sc.name)}<small>${esc(sub)}</small></span>
        ${r.running ? `<button class="chip red" data-act="sched-stop" data-id="${sc.id}">Stop</button>` : `<button class="chip green" data-act="sched-start" data-id="${sc.id}">Start</button>`}</div>`;
    }).join('')}</div>`;
  },
  scenarios() {
    const list = L().scenarios || [];
    const run = S.st?.scen || {};
    if (!list.length) return `<div class="empty small">Brak scenariuszy. <a href="#" data-act="tab" data-tab="auto">Utwórz w zakładce Automatyka</a></div>`;
    return `<div class="wlist">${list.map((sc) => {
      const r = run[sc.id];
      const on = r && r.running;
      const sub = on ? `krok ${r.step + 1}/${(sc.steps || []).length}: ${r.text || ''}${r.until ? ' – ' + Math.max(0, Math.ceil((r.until - nowSrv()) / 1000)) + ' s' : ''}` : r && r.error ? 'błąd: ' + r.error : `${locoName(sc.loco)} · ${(sc.steps || []).length} kroków${sc.loop ? ' · w kółko' : ''}`;
      return `<div class="arow"><span class="dot ${on ? 'g' : r && r.error ? 'r' : ''}"></span><span class="nm">${esc(sc.name)}<small>${esc(sub)}</small></span>
        ${on ? `<button class="chip red" data-act="scen-stop" data-id="${sc.id}">Stop</button>` : `<button class="chip green" data-act="scen-start" data-id="${sc.id}">Start</button>`}</div>`;
    }).join('')}</div>`;
  },
  routes() {
    const list = L().routes || [];
    const act = S.st?.routes || {};
    return `<div class="wlist">${list.map((r) => `<div class="arow"><span class="dot ${act[r.id] ? 'g' : ''}"></span>
        <span class="nm">${esc(r.name)}<small>${act[r.id]?.detour ? '<b style="color:var(--yellow)">objazd</b> · ' : ''}${(r.sets || []).length} napędów${r.signal ? ' · ' + esc(accById(r.signal)?.name || '') : ''}${r.diverging ? ' · Hp2' : ''}</small></span>
        ${act[r.id] ? `<button class="chip red" data-act="route-release" data-id="${r.id}">Zwolnij</button>` : `<button class="chip green" data-act="route-set" data-id="${r.id}">Ustaw</button>`}
        <button class="wb" data-act="route-menu" data-id="${r.id}" title="Edytuj / usuń">${ic('more')}</button></div>`).join('') || '<div class="empty small">Brak tras.</div>'}</div>
      <div class="row2" style="grid-template-columns:1fr"><button class="btn" data-act="route-new">${ic('plus')}Nowa trasa (kliknij na planie)</button></div>`;
  },
  locos() {
    const st = S.st || {};
    const sel = D().wins.find((w) => w.type === 'throttle')?.loco;
    if (!L().locos.length) return `<div class="empty small">Brak lokomotyw. <a href="#" data-act="tab" data-tab="locos">Dodaj w zakładce Lokomotywy</a></div>`;
    return `<div class="wlist">${L().locos.map((l) => {
      const lr = st.locos?.[l.address] || {};
      const dot = lr.stop && !lr.stop.done ? 'y' : lr.step ? 'g' : lr.stop ? 'r' : '';
      const where = lr.block ? blockName(lr.block) : lr.lastBlock ? `za „${blockName(lr.lastBlock)}”` : 'położenie nieznane';
      const what = lr.step ? `${Math.round((lr.cms || 0) * KMH)} km/h` : 'postój';
      return `<button class="lrow ${Number(sel) === l.address ? 'on' : ''}" data-act="pick-loco" data-addr="${l.address}">
        <span class="lpic">${locoPic(l)}</span><span class="nm"><b>${esc(l.name)}</b><small>adr. ${l.address} · ${esc(where)} · ${what}</small></span><span class="dot ${dot}"></span></button>`;
    }).join('')}</div>`;
  },
  turnouts() {
    const slips = L().tiles.filter((t) => t.type === 'dslip' && t.acc && t.acc2);
    const inSlip = new Set(slips.flatMap((t) => [t.acc, t.acc2]));
    const list = L().accessories.filter((a) => a.type === 'turnout' && !inSlip.has(a.id));
    if (!list.length && !slips.length) return '<div class="empty small">Brak zwrotnic na planie.</div>';
    const slipRows = slips.map((t) => {
      const a1 = accById(t.acc);
      return `<div class="arow"><span class="id">${a1?.address}+${accById(t.acc2)?.address}</span><span class="nm">${esc(a1?.name || 'Rozjazd krzyżowy')}<small>rozjazd krzyżowy podwójny</small></span></div>
        <div class="slipgrid in">${slipRouteButtons(t)}</div>`;
    }).join('');
    return `<div class="wlist">${slipRows}${list.map((a) => {
      const s = S.st?.acc?.[a.id] || 0;
      return `<div class="arow"><span class="id">${a.address}</span><span class="nm">${esc(a.name)}</span>
        <span class="tg"><button class="${s === 0 ? 'on' : ''}" data-act="acc-test" data-id="${a.id}" data-state="0" title="Pozycja 1">${ic('str')}</button><button class="${s === 1 ? 'on' : ''}" data-act="acc-test" data-id="${a.id}" data-state="1" title="Pozycja 2">${ic('div')}</button></span></div>`;
    }).join('')}</div>`;
  },
  signals() {
    const sigs = L().accessories.filter((a) => a.type === 'signal');
    const rows = sigs.map((a) => {
      const go = (S.st?.acc?.[a.id] || 0) === 1;
      if (Array.isArray(a.aspects) && a.aspects.length) {
        const cur = S.st?.aspect?.[a.id];
        return `<div class="arow"><span class="sh"><i class="${go ? '' : 'r'}"></i><i class="${go ? 'g' : ''}"></i></span><span class="nm">${esc(a.name)}${a.block ? `<small>${esc(blockName(a.block))}</small>` : ''}</span></div>
          <div class="aspgrid">${a.aspects.map((x, i) => `<button class="chip ${cur === i ? (i === Number(a.stopAspect ?? 0) ? 'red' : 'green') : ''}" data-act="asp-test" data-id="${a.id}" data-i="${i}" title="${esc(x.name)}">${esc((x.name || '').split(' ')[0])}</button>`).join('')}</div>`;
      }
      return `<div class="arow"><span class="sh"><i class="${go ? '' : 'r'}"></i><i class="${go ? 'g' : ''}"></i></span><span class="nm">${esc(a.name)}${a.block ? `<small>${esc(blockName(a.block))}</small>` : ''}</span>
        <button class="chip ${go ? 'green' : 'red'}" data-act="acc-test" data-id="${a.id}" data-state="${go ? 0 : 1}">${go ? 'Wolna' : 'Stój'}</button></div>`;
    });
    // odcinki bez semafora też można zatrzymać
    for (const b of L().blocks) {
      if (sigs.some((a) => a.block === b.id)) continue;
      const stop = !!S.st?.blocks?.[b.id]?.stop;
      rows.push(`<div class="arow"><span class="sh virt"><i class="${stop ? 'r' : ''}"></i><i class="${stop ? '' : 'g'}"></i></span><span class="nm">${esc(b.name)}<small>STOP bez semafora</small></span>
        <button class="chip ${stop ? 'red' : 'green'}" data-act="block-stop" data-id="${b.id}">${stop ? 'Stój' : 'Wolna'}</button></div>`);
    }
    return rows.length ? `<div class="wlist">${rows.join('')}</div>` : '<div class="empty small">Brak sygnałów.</div>';
  },
  blocks() {
    const st = S.st || {};
    return `<div class="wlist">${L().blocks.map((b) => {
      const rb = st.blocks?.[b.id] || {};
      const locos = Object.values(st.locos || {}).filter((l) => l.block === b.id);
      const run = locos.some((l) => l.step > 0);
      return `<div class="arow"><span class="dot ${rb.occupied ? (run ? 'g' : 'r') : ''}"></span><span class="nm">${esc(b.name)}<small>${locos.length ? locos.map((l) => esc(locoName(l.address))).join(', ') : rb.occupied ? 'zajęty – nieznany pociąg' : 'wolny'} · ${b.length || '?'} cm</small></span>
        <button class="chip ${rb.stop ? 'red' : ''}" data-act="block-stop" data-id="${b.id}">${rb.stop ? 'STOP' : 'stop'}</button></div>`;
    }).join('') || '<div class="empty small">Brak odcinków.</div>'}</div>`;
  },
  log() { return `<div class="mini-log">${logHTML(40)}</div>`; },
  auto() {
    const list = L().automations;
    if (!list.length) return `<div class="empty small">Brak automatyk. <a href="#" data-act="tab" data-tab="auto">Dodaj wahadło</a></div>`;
    return `<div class="wlist">${list.map((a) => {
      const r = S.st?.shuttles?.[a.id];
      const on = r && r.running;
      const sub = on ? (r.departAt ? `odjazd za ${Math.max(0, Math.ceil((r.departAt - nowSrv()) / 1000))} s` : 'w drodze') : `${locoName(a.loco)} · ${blockName(a.blockA)} ↔ ${blockName(a.blockB)}`;
      return `<div class="arow"><span class="dot ${on ? 'g' : ''}"></span><span class="nm">${esc(a.name)}<small>${esc(sub)}</small></span>
        ${on ? `<button class="chip red" data-act="sh-stop" data-id="${a.id}">Zatrzymaj</button>` : `<button class="chip green" data-act="sh-start" data-id="${a.id}">Start</button>`}</div>`;
    }).join('')}</div>`;
  },
  status() {
    const c = S.st?.conn || {};
    const sys = c.sys || {};
    const t = c.track || {};
    return `<div class="mstat">
      <div><span>Tor</span><b class="${t.short ? 'tr' : t.power ? 'tg' : ''}">${t.short ? 'ZWARCIE' : t.estop ? 'STOP' : t.power ? 'zasilony' : 'wyłączony'}</b></div>
      <div><span>Prąd</span><b>${fmt(sys.mainCurrent, 0)} mA</b></div>
      <div><span>Napięcie</span><b>${sys.vccVoltage ? fmt(sys.vccVoltage / 1000) + ' V' : '—'}</b></div>
      <div><span>Temperatura</span><b>${sys.temperature !== undefined ? sys.temperature + ' °C' : '—'}</b></div></div>
      <div class="row2"><button class="btn green" data-act="power-set" data-on="1">${ic('power')}Włącz tor</button><button class="btn" data-act="power-set" data-on="0">Wyłącz</button></div>`;
  },
};

// ---------- pulpit jazdy ----------
function thrBody(w) {
  const l = locoByAddr(w.loco) || L().locos[0];
  if (!l) return `<div class="empty small">Brak lokomotyw. <a href="#" data-act="tab" data-tab="locos">Dodaj lokomotywę</a></div>`;
  if (Number(w.loco) !== l.address) { w.loco = l.address; saveDash(); }
  const n = w.allFn ? 29 : 8;
  const fns = Array.from({ length: n }, (_, i) => {
    const name = l.fnNames?.[i];
    const icn = fnIcon(name);
    return `<button data-act="fn" data-fn="${i}" title="F${i}${name ? ' – ' + esc(name) : ''}">${icn ? ic(icn) : `<b class="fx">F${i}</b>`}<span>${icn ? 'F' + i : esc(name || '')}</span></button>`;
  }).join('');
  return `<div class="thr" data-addr="${l.address}" data-wid="${w.id}">
    <div class="thr-sel"><button class="iconbtn" data-act="thr-cycle" data-d="-1" title="Poprzednia lokomotywa">${ic('left')}</button>
      <div class="thr-photo">${locoPic(l)}</div>
      <button class="iconbtn" data-act="thr-cycle" data-d="1" title="Następna lokomotywa">${ic('right')}</button></div>
    <div class="thr-name">${esc(l.name)}</div>
    <div class="thr-sub"></div>
    <div class="thr-status"></div>
    <div class="thr-gauge"><button class="sq" data-act="thr-inc" data-d="-5" title="Wolniej">${ic('minus')}</button><div class="gauge"></div><button class="sq" data-act="thr-inc" data-d="5" title="Szybciej">${ic('plus')}</button></div>
    <div class="thr-ctl"><input type="range" class="thr-range" min="0" max="${maxStep(l)}" value="0" aria-label="Prędkość"><span class="thr-step">0</span></div>
    <div class="thr-dir"><button data-act="dir" data-fwd="0">${ic('left')}Wstecz</button><button class="st" data-act="thr-stop">${ic('pause')}Stop</button><button data-act="dir" data-fwd="1">Naprzód${ic('right')}</button></div>
    <div class="fn">${fns}</div>
    <div class="thr-more"><button class="lnk" data-act="thr-allfn">${w.allFn ? 'Mniej funkcji' : 'Funkcje F8–F28'}</button><button class="lnk danger" data-act="thr-estop">${ic('stop')}Awaryjny stop</button></div>
  </div>`;
}

function gaugeSVG(kmh, frac) {
  const r = 70;
  const cx = 100;
  const cy = 92;
  const at = (deg) => [cx + r * Math.cos(((deg - 90) * Math.PI) / 180), cy + r * Math.sin(((deg - 90) * Math.PI) / 180)];
  const a0 = -135;
  const av = a0 + Math.max(0, Math.min(1, frac)) * 270;
  const [x0, y0] = at(a0);
  const [x1, y1] = at(135);
  const [xv, yv] = at(av);
  return `<svg viewBox="0 0 200 165"><defs><linearGradient id="ggr" x1="0" x2="1"><stop offset="0" style="stop-color:var(--blue)"/><stop offset="1" style="stop-color:var(--blue2)"/></linearGradient></defs>
    <path d="M${x0} ${y0}A${r} ${r} 0 1 1 ${x1} ${y1}" class="g-bg"/>
    ${frac > 0.003 ? `<path d="M${x0} ${y0}A${r} ${r} 0 ${av - a0 > 180 ? 1 : 0} 1 ${xv} ${yv}" class="g-val"/>` : ''}
    <text x="100" y="102" class="g-num">${kmh}</text><text x="100" y="126" class="g-unit">km/h</text></svg>`;
}

function shuttleFor(addr) {
  for (const a of L().automations) {
    const r = S.st?.shuttles?.[a.id];
    if (r && r.running && Number(a.loco) === Number(addr)) return { cfg: a, rt: r };
  }
  return null;
}

function statusOf(lr) {
  const c = S.st.calib;
  if (c && c.loco === lr.address) {
    const ph = { wait: 'czekam na wjazd na odcinek pomiarowy', timing: 'mierzę czas przejazdu…', measure: 'zmierz drogę hamowania' }[c.phase];
    return { cls: 'warn', text: `Kalibracja: ${ph}` };
  }
  const st = lr.stop;
  if (st && !st.done) {
    const eta = Math.max(0, (st.at - nowSrv()) / 1000);
    return { cls: 'warn', text: `Hamowanie za ${fmt(eta)} s → „${blockName(st.block)}”` };
  }
  const sh = shuttleFor(lr.address);
  if (sh) {
    if (sh.rt.departAt) return { cls: 'ok', text: `${sh.cfg.name}: odjazd za ${Math.max(0, Math.ceil((sh.rt.departAt - nowSrv()) / 1000))} s` };
    return { cls: 'ok', text: `${sh.cfg.name}: w drodze` };
  }
  if (st && st.reason === 'block') {
    return { cls: 'warn', text: st.done ? `Czeka – „${blockName(st.waitFor)}” zajęty` : `Zatrzymanie: „${blockName(st.waitFor)}” zajęty` };
  }
  if (lr.limit) return { cls: 'warn', text: `Ograniczenie prędkości: ${lr.limit.kmh} km/h` };
  if (st && st.done && st.reason === 'signal') return { cls: 'warn', text: `Stoi przed sygnałem („${blockName(st.block)}”) – ruszy po zwolnieniu` };
  return { cls: '', text: '' };
}

function updThr(el) {
  const addr = Number(el.dataset.addr);
  const lr = S.st?.locos?.[addr];
  const l = locoByAddr(addr);
  if (!lr || !l) return;
  const range = el.querySelector('.thr-range');
  if (S.dragging !== addr && !sendQ[addr]?.t) range.value = lr.step;
  el.querySelector('.thr-step').textContent = range.value;
  range.style.setProperty('--p', (range.value / range.max) * 100 + '%');
  const kmh = Math.round((lr.cms || 0) * KMH);
  const g = el.querySelector('.gauge');
  const key = kmh + ':' + range.value;
  if (g.__k !== key) { g.innerHTML = gaugeSVG(kmh, range.value / range.max); g.__k = key; }
  const where = lr.block ? `${blockName(lr.block)} ${lr.towards ? dirArrow(lr.block, lr.towards) + ' ' : ''}· ok. ${lr.posCm ?? 0} cm od wjazdu`
    : lr.lastBlock ? `poza czujnikami (ostatnio: ${blockName(lr.lastBlock)})` : 'położenie nieznane';
  el.querySelector('.thr-sub').textContent = `adres ${addr} · ${where}`;
  for (const b of $$('[data-act=dir]', el)) b.classList.toggle('on', (b.dataset.fwd === '1') === lr.fwd);
  const s = statusOf(lr);
  const se = el.querySelector('.thr-status');
  se.className = 'thr-status ' + s.cls;
  se.textContent = s.text;
  for (const b of $$('[data-act=fn]', el)) b.classList.toggle('on', !!lr.fn?.[Number(b.dataset.fn)]);
  el.classList.toggle('braking', !!(lr.stop && !lr.stop.done));
}

const sendQ = {};
function sendSpeed(addr, step) {
  const q = (sendQ[addr] = sendQ[addr] || {});
  q.v = step;
  if (q.t) return;
  q.t = setTimeout(async () => {
    const lr = S.st?.locos?.[addr];
    await cmd({ cmd: 'drive', addr, step: q.v, fwd: lr ? lr.fwd : true });
    q.t = null;
  }, 80);
}

// ============================================================
//  Kliknięcia na planie
// ============================================================
// Pole siatki pod kursorem (działa przy dowolnym powiększeniu i przycięciu widoku).
function cellAt(svg, e) {
  const p = svgPoint(svg, e);
  const C = svg.classList.contains('panel') ? 40 : S.ed.zoom;
  const x = Math.floor(p.x / C);
  const y = Math.floor(p.y / C);
  if (x < 0 || y < 0 || x >= L().settings.gridW || y >= L().settings.gridH) return null;
  return { x, y };
}

function onPanelClick(e) {
  const svg = $('#panelSvg svg');
  const c = svg && cellAt(svg, e);
  const t = c && tileAt(c.x, c.y);
  if (S.routePick) { routePickClick(t); return; }
  if (!t) { closePop(); return; }
  const def = Track.TYPES[t.type];
  if (t.type === 'dslip' && t.acc && t.acc2) {
    // dwa napędy: zamiast przełączania „w kółko” wybierasz konkretną trasę
    S.pop = { slip: { x: t.x, y: t.y }, x: e.clientX, y: e.clientY };
    drawPop(true);
    return;
  }
  const sacc = t.type === 'signal' && t.acc ? accById(t.acc) : null;
  if (sacc && Array.isArray(sacc.aspects) && sacc.aspects.length) {
    // semafor z obrazami: okienko z wyborem obrazu
    S.pop = { sig: t.acc, x: e.clientX, y: e.clientY };
    drawPop(true);
    return;
  }
  if (def.acc && t.acc) {
    const cur = S.st?.acc?.[t.acc] || 0;
    cmd({ cmd: 'acc', id: t.acc, state: cur ? 0 : 1 });
    return;
  }
  if (t.block) { S.pop = { block: t.block, x: e.clientX, y: e.clientY }; drawPop(true); }
}

function closePop() { S.pop = null; $('#pop').hidden = true; }

// ---------- wybór trasy rozjazdu krzyżowego podwójnego ----------
const SLIP_NAMES = ['na wprost', 'na wprost (drugi tor)', 'łuk', 'łuk (drugi)'];
function slipRouteButtons(t) {
  const s1 = S.st?.acc?.[t.acc] || 0;
  const s2 = S.st?.acc?.[t.acc2] || 0;
  const cur = Track.activeRoutes(t, s1, s2)[0];
  return [0, 1, 2, 3].map((r) => {
    const [a, b] = Track.dslipStates(t, r);
    const icon = `<svg viewBox="0 0 40 40" width="40" height="40" class="tracksvg icon" style="--tw:3.5px">${Render.tile({ x: 0, y: 0, type: 'dslip', rot: t.rot || 0, acc2: 'x', swap: t.swap }, 40, { accState: a, accState2: b, panel: true })}</svg>`;
    return `<button class="slipbtn ${r === cur ? 'on' : ''}" data-act="slip-set" data-x="${t.x}" data-y="${t.y}" data-r="${r}" title="${SLIP_NAMES[r]}">${icon}</button>`;
  }).join('');
}
async function setSlipRoute(t, r) {
  const [a, b] = Track.dslipStates(t, r);
  const s1 = S.st?.acc?.[t.acc] || 0;
  const s2 = S.st?.acc?.[t.acc2] || 0;
  // napędy przełączane po kolei (serwer i tak kolejkuje polecenia do centralki)
  if (a !== s1) await cmd({ cmd: 'acc', id: t.acc, state: a });
  if (b !== s2) await cmd({ cmd: 'acc', id: t.acc2, state: b });
}

function drawSlipPop() {
  const pop = $('#pop');
  const p = S.pop;
  const t = tileAt(p.slip.x, p.slip.y);
  if (!t || !t.acc2) return closePop();
  const a1 = accById(t.acc);
  const a2 = accById(t.acc2);
  pop.innerHTML = `<h4>Rozjazd krzyżowy</h4>
    <div class="muted small">${esc(a1?.name || '')} (adr. ${a1?.address}) · ${esc(a2?.name || '')} (adr. ${a2?.address})</div>
    <div class="slipgrid">${slipRouteButtons(t)}</div>
    <div class="muted small">Kliknij trasę, którą ma ustawić rozjazd. Jeśli rysunek nie zgadza się z makietą, zmień w projekcie toru „Zamień napędy” albo „odwróć” przy napędzie.</div>`;
  pop.hidden = false;
  const w = pop.offsetWidth;
  const h = pop.offsetHeight;
  pop.style.left = Math.max(8, Math.min(p.x + 10, window.innerWidth - w - 8)) + 'px';
  pop.style.top = Math.max(8, Math.min(p.y + 10, window.innerHeight - h - 8)) + 'px';
}

// mały rysunek głowicy semafora dla obrazu
function sigLampsSVG(kind) {
  const c = {
    stop: ['#ff3b3b', '#2a313c'], go: ['#2a313c', '#2fe06b'], slow: ['#2fe06b', '#f6c343'], shunt: ['#ff3b3b', '#f4f6fb'], idle: ['#2a313c', '#2a313c'],
  }[kind] || ['#2a313c', '#2a313c'];
  return `<svg viewBox="0 0 22 40"><rect x="1" y="1" width="20" height="38" rx="8" fill="#05080d" stroke="#3a4352"/><circle cx="11" cy="12" r="5.5" fill="${c[0]}"/><circle cx="11" cy="28" r="5.5" fill="${c[1]}"/></svg>`;
}

function drawSigPop() {
  const pop = $('#pop');
  const p = S.pop;
  const a = accById(p.sig);
  if (!a || !Array.isArray(a.aspects)) return closePop();
  const cur = S.st?.aspect?.[a.id];
  pop.innerHTML = `<h4>${esc(a.name)}</h4>
    <div class="muted small">adres ${a.address}${a.block ? ' · zatrzymuje na „' + esc(blockName(a.block)) + '”' : ''}</div>
    <div class="aspbtns">${a.aspects.map((x, i) => `<button class="aspbtn ${cur === i ? 'on' : ''}" data-act="asp-test" data-id="${a.id}" data-i="${i}">${sigLampsSVG(Render.aspectKind(a, i))}<span>${esc(x.name)}</span></button>`).join('')}</div>`;
  pop.hidden = false;
  const w = pop.offsetWidth;
  const h = pop.offsetHeight;
  pop.style.left = Math.max(8, Math.min(p.x + 10, window.innerWidth - w - 8)) + 'px';
  pop.style.top = Math.max(8, Math.min(p.y + 10, window.innerHeight - h - 8)) + 'px';
}

function drawPop(fresh) {
  const pop = $('#pop');
  const p = S.pop;
  if (p && p.slip) return drawSlipPop();
  if (p && p.sig) return drawSigPop();
  const b = p && blockById(p.block);
  if (!b || !S.st) return closePop();
  if (!fresh && pop.contains(document.activeElement) && document.activeElement.tagName === 'SELECT') return;
  const keep = { popLoco: $('#popLoco')?.value, popSimLoco: $('#popSimLoco')?.value };
  const rb = S.st.blocks[b.id] || {};
  const here = Object.values(S.st.locos).filter((l) => l.block === b.id).map((l) => esc(locoName(l.address)));
  const opts = locoOptions();
  const sim = S.st.conn.mode === 'sim';
  pop.innerHTML = `<h4>${esc(b.name)}</h4>
    <div class="muted small"><span class="dot ${rb.occupied ? 'r' : 'g'}"></span> ${rb.occupied ? 'zajęty' : 'wolny'} · ${b.length || '?'} cm${b.sensor ? '' : ' · brak przypisanego czujnika'}</div>
    ${here.length ? `<div class="small" style="margin-top:6px">Na odcinku: <b>${here.join(', ')}</b></div>` : ''}
    ${Object.values(S.st.locos).filter((l) => l.block === b.id).map((l) => `<div class="row dirrow"><span class="small">${esc(locoName(l.address))} jedzie:</span>
      <button class="btn sm ${l.towards === 'A' ? 'on' : ''}" data-act="set-orient" data-addr="${l.address}" data-side="A">${dirArrow(b.id, 'A')}</button>
      <button class="btn sm ${l.towards === 'B' ? 'on' : ''}" data-act="set-orient" data-addr="${l.address}" data-side="B">${dirArrow(b.id, 'B')}</button>
      ${l.towards ? '' : '<span class="small" style="color:var(--yellow)">kierunek nieznany</span>'}</div>`).join('')}
    <div class="sec"><button class="btn ${rb.stop ? 'green' : 'danger'} wide" data-act="pop-stop">${rb.stop ? ic('check') + 'Zwolnij – wolna droga' : ic('stop') + 'Zatrzymuj pociągi na tym odcinku'}</button></div>
    <div class="sec"><div class="small muted">Lokomotywa stoi na tym odcinku:</div><div class="row"><select id="popLoco">${opts}</select><button class="btn" data-act="pop-place">Ustaw</button></div></div>
    ${sim ? `<div class="sec"><div class="small muted">Symulacja czujnika (adres RailCom):</div><div class="row"><select id="popSimLoco"><option value="0">bez RailCom</option>${opts}</select></div><div class="row"><button class="btn" data-act="pop-sim" data-occ="1">Wjazd – zajmij</button><button class="btn" data-act="pop-sim" data-occ="0">Zwolnij</button></div></div>` : ''}`;
  if (keep.popLoco) $('#popLoco').value = keep.popLoco;
  if (keep.popSimLoco && $('#popSimLoco')) $('#popSimLoco').value = keep.popSimLoco;
  pop.hidden = false;
  const w = pop.offsetWidth;
  const h = pop.offsetHeight;
  pop.style.left = Math.max(8, Math.min(p.x + 10, window.innerWidth - w - 8)) + 'px';
  pop.style.top = Math.max(8, Math.min(p.y + 10, window.innerHeight - h - 8)) + 'px';
}

// ============================================================
//  Menu: okna i przenoszenie
// ============================================================
function openMenu(anchor, html) {
  const m = $('#menu');
  m.innerHTML = html;
  m.hidden = false;
  const r = anchor.getBoundingClientRect();
  const w = m.offsetWidth;
  m.style.left = Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8)) + 'px';
  m.style.top = Math.min(r.bottom + 6, window.innerHeight - m.offsetHeight - 8) + 'px';
  S.menuFor = anchor;
}
function closeMenu() { const m = $('#menu'); if (m) m.hidden = true; S.menuFor = null; }

function winsMenuHTML() {
  const d = D();
  const items = Object.entries(WTYPES).map(([k, t]) => {
    const count = d.wins.filter((w) => w.type === k).length;
    if (t.multi) {
      return `<button class="mi" data-act="win-add" data-type="${k}">${ic(t.icon)}<span>${t.title}<small>${t.desc}${count ? ` · otwarte: ${count}` : ''}</small></span>${ic('plus', 'mi-r')}</button>`;
    }
    return `<button class="mi" data-act="win-toggle" data-type="${k}">${ic(t.icon)}<span>${t.title}<small>${t.desc}</small></span><input type="checkbox" ${count ? 'checked' : ''} tabindex="-1"></button>`;
  }).join('');
  return `<div class="mh">Okna na pulpicie</div>${items}<div class="msep"></div>
    <button class="mi" data-act="win-allmin">${ic('chevup')}<span>Zwiń wszystkie</span></button>
    <button class="mi" data-act="win-reset">${ic('refresh')}<span>Przywróć układ domyślny</span></button>`;
}

function moveMenuHTML(w) {
  return `<div class="mh">Przenieś „${esc(winTitle(w))}”</div>
    ${DOCKS.map(([k, n]) => `<button class="mi ${w.dock === k ? 'cur' : ''}" data-act="win-to" data-dock="${k}">${ic(k === 'left' ? 'left' : k === 'right' ? 'right' : 'chevdown')}<span>${n}</span>${w.dock === k ? ic('check', 'mi-r') : ''}</button>`).join('')}
    <div class="msep"></div>
    <button class="mi" data-act="win-order" data-d="-1">${ic('chevup')}<span>${w.dock === 'bottom' ? 'W lewo' : 'Wyżej'}</span></button>
    <button class="mi" data-act="win-order" data-d="1">${ic('chevdown')}<span>${w.dock === 'bottom' ? 'W prawo' : 'Niżej'}</span></button>`;
}

function moveWin(id, dock, beforeId) {
  const d = D();
  const w = winById(id);
  if (!w) return;
  d.wins = d.wins.filter((x) => x !== w);
  w.dock = dock;
  let idx = beforeId ? d.wins.findIndex((x) => x.id === beforeId) : -1;
  if (idx < 0) {
    // na koniec tej kolumny
    let last = -1;
    d.wins.forEach((x, i) => { if (x.dock === dock) last = i; });
    idx = last + 1;
  }
  d.wins.splice(idx, 0, w);
  saveDash();
  render();
}

const DASH_ACT = {
  'win-menu': (el) => (S.menuFor === el ? closeMenu() : openMenu(el, winsMenuHTML())),
  'win-add': (el) => {
    const t = el.dataset.type;
    const used = new Set(D().wins.filter((w) => w.type === 'throttle').map((w) => Number(w.loco)));
    const free = L().locos.find((l) => !used.has(l.address));
    D().wins.push({ id: 'w' + Date.now().toString(36), type: t, dock: 'right', min: false, loco: free ? free.address : L().locos[0]?.address });
    saveDash(); closeMenu(); render();
  },
  'win-toggle': (el) => {
    const t = el.dataset.type;
    const d = D();
    if (d.wins.some((w) => w.type === t)) d.wins = d.wins.filter((w) => w.type !== t);
    else d.wins.push({ id: 'w' + Date.now().toString(36), type: t, dock: t === 'log' || t === 'blocks' ? 'bottom' : 'right', min: false });
    saveDash(); render(); openMenu($('[data-act=win-menu]'), winsMenuHTML());
  },
  'win-reset': () => { S.dash = defaultDash(); S.view = null; saveDash(); closeMenu(); render(); },
  'win-allmin': () => { for (const w of D().wins) w.min = true; saveDash(); closeMenu(); render(); },
  'win-min': (el) => { const w = winById(el.closest('.win').dataset.wid); w.min = !w.min; saveDash(); render(); },
  'win-close': (el) => { const id = el.closest('.win').dataset.wid; D().wins = D().wins.filter((w) => w.id !== id); saveDash(); render(); },
  'win-move': (el) => { const w = winById(el.closest('.win').dataset.wid); S.menuWin = w.id; openMenu(el, moveMenuHTML(w)); },
  'win-to': (el) => { closeMenu(); moveWin(S.menuWin, el.dataset.dock); },
  'win-order': (el) => {
    const d = D();
    const w = winById(S.menuWin);
    const same = d.wins.filter((x) => x.dock === w.dock);
    const i = same.indexOf(w);
    const j = i + Number(el.dataset.d);
    if (j < 0 || j >= same.length) return;
    const a = d.wins.indexOf(same[i]);
    const b = d.wins.indexOf(same[j]);
    [d.wins[a], d.wins[b]] = [d.wins[b], d.wins[a]];
    saveDash(); closeMenu(); render();
  },
  'thr-cycle': (el) => {
    const w = winById(el.closest('.win').dataset.wid);
    const ls = L().locos;
    if (!ls.length) return;
    const i = ls.findIndex((l) => l.address === Number(w.loco));
    w.loco = ls[(i + Number(el.dataset.d) + ls.length) % ls.length].address;
    saveDash(); render();
  },
  'thr-allfn': (el) => { const w = winById(el.closest('.win').dataset.wid); w.allFn = !w.allFn; saveDash(); render(); },
  'pick-loco': (el) => {
    let w = D().wins.find((x) => x.type === 'throttle');
    if (!w) { w = { id: 'w' + Date.now().toString(36), type: 'throttle', dock: 'right', min: false }; D().wins.unshift(w); }
    w.loco = Number(el.dataset.addr);
    w.min = false;
    saveDash(); render();
  },
  'slip-set': (el) => {
    const t = tileAt(Number(el.dataset.x), Number(el.dataset.y));
    if (t) setSlipRoute(t, Number(el.dataset.r));
  },
  'set-orient': (el) => cmd({ cmd: 'set_orient', addr: Number(el.dataset.addr), block: S.pop.block, towards: el.dataset.side }),
  'route-menu': (el) => {
    const r = (L().routes || []).find((x) => x.id === el.dataset.id);
    if (!r) return;
    if (S.menuFor === el) return closeMenu();
    S.menuRoute = r.id;
    const sigs = L().accessories.filter((a) => a.type === 'signal');
    openMenu(el, `<div class="mh">${esc(r.name)}</div>
      <button class="mi" data-act="route-rename">${ic('edit')}<span>Zmień nazwę</span></button>
      <button class="mi" data-act="route-repath">${ic('route')}<span>Wyznacz drogę od nowa<small>kliknij na planie tor początkowy i docelowy</small></span></button>
      <div class="msep"></div><div class="mh">Semafor trasy</div>
      <button class="mi ${!r.signal ? 'cur' : ''}" data-act="route-sig" data-sig="">${ic('x')}<span>bez semafora</span>${!r.signal ? ic('check', 'mi-r') : ''}</button>
      ${sigs.map((a) => `<button class="mi ${r.signal === a.id ? 'cur' : ''}" data-act="route-sig" data-sig="${a.id}">${ic('signal')}<span>${esc(a.name)}</span>${r.signal === a.id ? ic('check', 'mi-r') : ''}</button>`).join('')}
      <div class="msep"></div>
      <button class="mi" data-act="tab" data-tab="auto">${ic('sliders')}<span>Więcej ustawień<small>obraz semafora, auto-zwalnianie, objazd</small></span></button>
      <button class="mi danger" data-act="route-delete">${ic('trash')}<span>Usuń trasę</span></button>`);
  },
  'route-rename': () => {
    const r = (L().routes || []).find((x) => x.id === S.menuRoute);
    closeMenu();
    const n = r && prompt('Nazwa trasy:', r.name);
    if (n) { r.name = n; changed(false); render(); }
  },
  'route-sig': (el) => {
    const r = (L().routes || []).find((x) => x.id === S.menuRoute);
    closeMenu();
    if (!r) return;
    if (el.dataset.sig) r.signal = el.dataset.sig; else delete r.signal;
    r.aspect = 'auto';
    changed(false); render();
  },
  'route-repath': () => {
    const r = (L().routes || []).find((x) => x.id === S.menuRoute);
    closeMenu();
    if (!r) return;
    if (S.st?.routes?.[r.id]) cmd({ cmd: 'route_release', id: r.id });
    S.routePick = { step: 'from', editId: r.id };
    livePanel();
  },
  'route-delete': async () => {
    const r = (L().routes || []).find((x) => x.id === S.menuRoute);
    closeMenu();
    if (!r || !confirm(`Usunąć trasę „${r.name}”?`)) return;
    if (S.st?.routes?.[r.id]) await cmd({ cmd: 'route_release', id: r.id });
    L().routes = L().routes.filter((x) => x.id !== r.id);
    changed(false); render();
    toast('Usunięto trasę', 'ok');
  },
  'route-new': () => { S.routePick = { step: 'from' }; closePop(); livePanel(); },
  'route-cancel': () => { S.routePick = null; livePanel(); },
  'route-save': () => {
    const rp = S.routePick;
    if (!rp || !rp.path) return;
    L().routes = L().routes || [];
    const data = { name: $('#routeName').value || rp.name, from: rp.from, to: rp.to, path: rp.path, sets: rp.sets, diverging: rp.diverging, toBlock: rp.toBlock, signal: $('#routeSig').value || null };
    const old = rp.editId && L().routes.find((x) => x.id === rp.editId);
    if (old) Object.assign(old, data); // nowa droga dla istniejącej trasy – reszta ustawień zostaje
    else L().routes.push({ id: 'r' + Date.now().toString(36), ...data, aspect: 'auto', autoRelease: true });
    S.routePick = null;
    changed(false);
    if (!D().wins.some((w) => w.type === 'routes')) { D().wins.push({ id: 'w' + Date.now().toString(36), type: 'routes', dock: 'right', min: false }); saveDash(); }
    render();
    toast('Zapisano trasę', 'ok');
  },
  'route-set': async (el) => { await saveNow(); cmd({ cmd: 'route_set', id: el.dataset.id }); },
  'route-release': (el) => cmd({ cmd: 'route_release', id: el.dataset.id }),
  'sched-toggle': (el) => cmd({ cmd: 'sched_master', on: el.dataset.on === '1' }),
  pz: (el) => {
    const z = el.dataset.z;
    if (z === 'fit') { S.view = null; livePanel(); } else zoomAt(z === 'in' ? 1.3 : 1 / 1.3);
  },
};

// ---------- przeciąganie okien ----------
document.addEventListener('dragstart', (e) => {
  const h = e.target.closest && e.target.closest('.win-h');
  if (!h) return;
  const win = h.closest('.win');
  S.dragWin = win.dataset.wid;
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', S.dragWin);
  e.dataTransfer.setDragImage(win, 20, 20);
  setTimeout(() => { $('#dash')?.classList.add('dragging'); win.classList.add('dragged'); }, 0);
});
document.addEventListener('dragover', (e) => {
  if (!S.dragWin) return;
  const dock = e.target.closest && e.target.closest('.dock');
  $$('.drop-before').forEach((x) => x.classList.remove('drop-before'));
  $$('.dock.drop-in').forEach((x) => x.classList.remove('drop-in'));
  if (!dock) { S.dropAt = null; return; }
  e.preventDefault();
  const horiz = dock.dataset.dock === 'bottom';
  const wins = [...dock.querySelectorAll('.win')].filter((x) => x.dataset.wid !== S.dragWin);
  let before = null;
  for (const w of wins) {
    const r = w.getBoundingClientRect();
    if (horiz ? e.clientX < r.left + r.width / 2 : e.clientY < r.top + r.height / 2) { before = w; break; }
  }
  if (before) before.classList.add('drop-before'); else dock.classList.add('drop-in');
  S.dropAt = { dock: dock.dataset.dock, before: before ? before.dataset.wid : null };
});
document.addEventListener('drop', (e) => {
  if (!S.dragWin || !S.dropAt) return;
  e.preventDefault();
  const { dock, before } = S.dropAt;
  const id = S.dragWin;
  S.dragWin = null; S.dropAt = null;
  moveWin(id, dock, before);
});
document.addEventListener('dragend', () => {
  S.dragWin = null; S.dropAt = null;
  $('#dash')?.classList.remove('dragging');
  $$('.dragged, .drop-before, .drop-in').forEach((x) => x.classList.remove('dragged', 'drop-before', 'drop-in'));
});
document.addEventListener('pointerdown', () => { S.pointerDown = true; }, true);
document.addEventListener('pointerup', () => { S.pointerDown = false; }, true);
document.addEventListener('click', (e) => {
  const m = $('#menu');
  if (m && !m.hidden && !e.target.closest('#menu') && !e.target.closest('[data-act=win-menu]') && !e.target.closest('[data-act=win-move]')) closeMenu();
}, true);
