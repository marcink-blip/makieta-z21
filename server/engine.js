'use strict';
// Silnik makiety: stan odcinków, śledzenie pociągów, automatyczne zatrzymywanie,
// wahadła, kalibracja prędkości. Działa na serwerze – automatyka pracuje
// nawet wtedy, gdy żadna przeglądarka nie jest otwarta.

const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const Track = require('../shared/track');
const { Z21 } = require('./z21');
const { FakeZ21 } = require('./fake-z21');

const hex4 = (n) => n.toString(16).padStart(4, '0');

class Engine extends EventEmitter {
  constructor(store) {
    super();
    this.store = store;
    this.layout = store.load();
    this.z21 = new Z21();
    this.fake = null;
    this.rt = { blocks: {}, locos: {}, acc: {}, sensors: {}, shuttles: {}, tails: [], calib: null, learn: null };
    this.emergencyStopActive = false;
    this.resumeRequested = false;
    this.timers = {};
    this.logBuf = [];
    this.simSensors = {};
    this.graph = {};
    this.sensorIndex = {};
    setInterval(() => this._kinTick(), 50);
    setInterval(() => this._schedTick(), 5000);
    this.detMsgs = 0;
    this.lastDetAt = 0;
    this._loadRuntime();
    this._wireZ21();
    this._rebuild();
    this.applyConnection();
    // dopóki nie znamy stanu przypisanych wejść, co 5 s pytaj detektory o stan
    setInterval(() => {
      if (!this.z21.online) return;
      if (this._missingSensors().length) this.z21.queryDetectors(this._knownNids());
    }, 5000);
  }

  // ======================= konfiguracja =======================
  setLayout(newLayout, opts = {}) {
    // ochrona przed nadpisaniem: zapis musi bazować na aktualnej wersji projektu
    // (np. stara karta przeglądarki nie może skasować zmian zrobionych w innej)
    if (!opts.force && Number(newLayout._rev) !== Number(this.layout._rev)) {
      const e = new Error('Projekt został w międzyczasie zmieniony w innym oknie');
      e.code = 409;
      throw e;
    }
    newLayout._rev = (Number(this.layout._rev) || 1) + 1;
    const a = this.layout.settings;
    const b = newLayout.settings ||= {};
    if (this.emergencyStopActive) b.scheduleOn = false;
    const connChanged = a.mode !== b.mode || a.host !== b.host || Number(a.port) !== Number(b.port);
    this._stopChangedAutomations(newLayout);
    this.layout = this.store.normalize(newLayout);
    this.store.save(this.layout);
    this._rebuild();
    this._applyAccSettings();
    if (connChanged) this.applyConnection();
    else if (this.z21.online) this._subscribeAll();
    this.emit('layout', { rev: this.layout._rev, by: opts.by || null });
    this.emitState();
  }

  _patch(kind, id, field, value) {
    const obj = this.layout[kind].find((o) => o.id === id);
    if (!obj) return;
    if (value === null || value === undefined) delete obj[field];
    else obj[field] = value;
    this.store.save(this.layout);
    this._rebuild();
    this.emit('patch', { kind, id, field, value: value === undefined ? null : value });
  }

  _rebuild() {
    const L = this.layout;
    this.graph = Track.blockGraph(L.tiles);
    this.tileIdx = Track.indexTiles(L.tiles);
    this.ends = {};
    for (const b of L.blocks) this.ends[b.id] = Track.blockEnds(L.tiles, b.id, this.tileIdx);
    this.sensorIndex = {};
    const blocks = {};
    for (const b of L.blocks) {
      blocks[b.id] = this.rt.blocks[b.id] || { occupied: false, stop: false, since: 0 };
      if (b.sensor) this.sensorIndex[b.sensor] = b.id;
    }
    for (const [bid, key] of Object.entries(this.simSensors)) {
      if (!blocks[bid] || L.blocks.find((b) => b.id === bid && b.sensor)) delete this.simSensors[bid];
      else this.sensorIndex[key] = bid;
    }
    this.rt.blocks = blocks;
    const locos = {};
    for (const l of L.locos) {
      locos[l.address] = this.rt.locos[l.address] || { address: l.address, step: 0, fwd: true, fn: [], block: null, enteredAt: 0, stop: null, pos: null };
      if (locos[l.address].block && !blocks[locos[l.address].block]) locos[l.address].block = null;
    }
    for (const addr of Object.keys(this.rt.locos)) if (!locos[addr]) this._clearTimers(addr);
    this.rt.locos = locos;
    const acc = {};
    for (const a of L.accessories) acc[a.id] = this.rt.acc[a.id] ?? 0;
    this.rt.acc = acc;
    for (const id of Object.keys(this.rt.shuttles)) if (!L.automations.find((a) => a.id === id)) delete this.rt.shuttles[id];
    for (const id of Object.keys(this.rt.trains || {})) if (!(L.trains || []).find((t) => t.id === id)) { this.stopTrain(id, true); delete this.rt.trains[id]; }
    this._resync();
  }

  // Po zmianie przypisania czujników przelicz zajętość odcinków i położenie lokomotyw
  // z bieżącego stanu detektorów (bez czekania na kolejną zmianę na torze).
  _resync() {
    const now = Date.now();
    const moved = [];
    for (const b of this.layout.blocks) {
      const rb = this.rt.blocks[b.id];
      const key = b.sensor || this.simSensors[b.id];
      const s = key ? this.rt.sensors[key] : null;
      const occ = !!(s && s.occupied);
      if (rb.occupied !== occ) {
        rb.occupied = occ;
        rb.since = occ ? s.t || now : 0;
        if (!occ) rb.freedAt = now;
      }
      // RailCom mówi wprost, która lokomotywa stoi na tym wejściu
      for (const a of (s && s.occupied && s.railcom) || []) {
        const lr = this.rt.locos[a];
        if (lr && lr.block !== b.id) moved.push([lr, b.id, 'RailCom']);
      }
    }
    // bez RailCom: stojąca lokomotywa „wisi” na wolnym odcinku, a dokładnie jeden zajęty odcinek nie ma lokomotywy
    const locos = Object.values(this.rt.locos);
    const unknown = this._missingSensors().length > 0;
    const stranded = unknown ? [] : locos.filter((l) => l.block && this.rt.blocks[l.block] && !this.rt.blocks[l.block].occupied && l.step === 0 && !moved.some((m) => m[0] === l));
    const orphan = this.layout.blocks.filter((b) => this.rt.blocks[b.id].occupied && !locos.some((l) => l.block === b.id) && !moved.some((m) => m[1] === b.id));
    if (stranded.length === 1 && orphan.length === 1) moved.push([stranded[0], orphan[0].id, 'przypisanie czujnika']);
    for (const [lr, bid, src] of moved) {
      if (lr.stop && !lr.stop.done) { this._clearStopTimer(lr.address); lr.stop = null; }
      lr.prevBlock = lr.block;
      lr.block = bid;
      lr.lastBlock = null;
      lr.enteredAt = this.rt.blocks[bid].since || now;
      lr.enterSrc = src;
      const loco = this._loco(lr.address);
      lr.pos = { cm: 0, t: now, v: loco ? this.speedCms(loco, lr.step) : 0 };
      if (this.logBuf) this.log('info', `${this._locoName(lr.address)} → ${this._block(bid)?.name} (${src})`);
    }
  }

  _applyAccSettings() {
    const s = this.layout.settings;
    this.z21.accPulseMs = Number(s.accPulseMs) || 200;
    this.z21.accGapMs = Number(s.accGapMs ?? 80);
    this.z21.accQueue = s.accQueue !== false;
  }

  applyConnection() {
    this._applyAccSettings();
    const s = this.layout.settings;
    if (s.mode === 'sim') {
      if (!this.fake) {
        const fake = this.fake = new FakeZ21();
        fake.listen(0, '127.0.0.1').then((port) => {
          if (this.fake === fake) this.z21.connect('127.0.0.1', port);
        });
      } else if (this.fake.port) this.z21.connect('127.0.0.1', this.fake.port);
      this.log('info', 'Tryb symulacji – wirtualna centralka Z21');
    } else {
      if (this.fake) { this.fake.close(); this.fake = null; }
      if (s.host) {
        this.z21.connect(s.host, Number(s.port) || 21105);
        this.log('info', `Łączenie z Z21 pod adresem ${s.host}:${s.port || 21105}…`);
      } else this.z21.disconnect();
    }
  }

  // ======================= Z21 =======================
  _wireZ21() {
    const z = this.z21;
    z.on('online', (on) => {
      this.log(on ? 'ok' : 'error', on ? 'Połączono z centralką' : 'Brak połączenia z centralką');
      if (on) this._subscribeAll();
      this.emitState();
    });
    z.on('log', (lvl, msg) => this.log(lvl, msg));
    z.on('info', () => this.emitState());
    z.on('track', (t) => {
      if (t.estop && !this.emergencyStopActive) this._emergencyStop(false);
      if (this.resumeRequested && t.power && !t.estop && !t.short && !t.prog) {
        this.emergencyStopActive = false;
        this.resumeRequested = false;
        this._writeRuntime();
      }
      this.emitState();
    });
    z.on('sys', () => this.emitState());
    z.on('loco', (i) => this._onLocoInfo(i));
    z.on('turnout', (t) => this._onTurnout(t));
    z.on('detector', (d) => this._onDetector(d));
    z.on('rbus', (r) => this._onRbus(r));
  }

  _subscribeAll() {
    for (const l of this.layout.locos) this.z21.getLocoInfo(l.address);
    for (const a of this.layout.accessories) this.z21.getTurnoutInfo(a.address);
    this.z21.queryDetectors(this._knownNids());
    this.z21.queryRbus(0);
    this.z21.queryRbus(1);
  }

  _onLocoInfo(i) {
    const lr = this.rt.locos[i.addr];
    if (!lr) return;
    lr.fn = i.fn;
    const echo = Date.now() - (lr.lastTx || 0) < 600; // echo własnego polecenia
    if (!echo && (i.step !== lr.step || i.fwd !== lr.fwd)) {
      // zmiana z innego pulpitu (aplikacja Roco, multiMAUS…)
      if (!this.emergencyStopActive) this._stopLocoAutomation(i.addr, false);
      this._applySpeed(i.addr, i.step, i.fwd, 'external');
    }
    this.emitState();
  }

  _onTurnout({ addr, zz }) {
    if (!zz) return;
    const out = zz === 1 ? 0 : 1;
    for (const a of this.layout.accessories) {
      if (this._hasAspects(a)) {
        // zmiana z innego pulpitu: rozpoznaj obraz po adresie i wyjściu
        const idx = a.aspects.findIndex((asp) => (asp.cmds || []).some((c) => Number(c.addr) === addr && Number(c.out) === out));
        if (idx < 0) continue;
        if (!this.rt.aspect) this.rt.aspect = {};
        this.rt.aspect[a.id] = idx;
        const st = idx === Number(a.stopAspect ?? 0) ? 0 : 1;
        if (this.rt.acc[a.id] !== st) { this.rt.acc[a.id] = st; if (a.block) this._setBlockStop(a.block, st === 0, true); }
        if (a.block) this._recheckLimitsIn(a.block);
        continue;
      }
      if (a.address !== addr) continue;
      const state = out ^ (a.invert ? 1 : 0);
      if (this.rt.acc[a.id] === state) continue;
      this.rt.acc[a.id] = state;
      if (a.type === 'signal' && a.block) this._setBlockStop(a.block, state === 0, true);
    }
    this.emitState();
  }

  _knownNids() {
    const s = new Set();
    for (const b of this.layout.blocks) {
      const m = /^can:([0-9a-f]{4}):/.exec(b.sensor || '');
      if (m) s.add(parseInt(m[1], 16));
    }
    return [...s];
  }

  _missingSensors() {
    return this.layout.blocks.filter((b) => b.sensor && b.sensor.startsWith('can:') && !this.rt.sensors[b.sensor]).map((b) => b.sensor);
  }

  // Położenie lokomotyw, STOP i ochrona zwrotnic przetrwają restart serwera.
  _runtimeFile() { return path.join(__dirname, '..', 'data', 'runtime.json'); }
  _loadRuntime() {
    try {
      const r = JSON.parse(fs.readFileSync(this._runtimeFile(), 'utf8'));
      for (const [a, v] of Object.entries(r.locos || {})) {
        this.rt.locos[a] = { address: Number(a), step: 0, fwd: v.fwd !== false, fn: [], block: v.block || null, lastBlock: v.lastBlock || null, orient: v.orient || null, exitSide: v.exitSide || null, enteredAt: 0, stop: null, pos: null, enterSrc: 'zapamiętane' };
      }
      this.emergencyStopActive = r.emergencyStop === true;
      this.rt.tails = (r.tails || []).map((tail) => ({ ...tail, keys: new Set(tail.keys), blocks: new Set(tail.blocks) }));
    } catch (_) { /* brak pliku */ }
  }
  _saveRuntime() {
    if (this._rtSave) return; // zapis najwyżej raz na sekundę
    this._rtSave = setTimeout(() => {
      this._rtSave = null;
      this._writeRuntime();
    }, 1000);
  }

  _writeRuntime() {
    const locos = {};
    for (const [a, l] of Object.entries(this.rt.locos)) locos[a] = { block: l.block, lastBlock: l.lastBlock || null, fwd: l.fwd, orient: l.orient || null, exitSide: l.exitSide || null };
    const tails = this.rt.tails.map((tail) => ({ ...tail, keys: [...tail.keys], blocks: [...tail.blocks] }));
    const file = this._runtimeFile();
    try {
      fs.writeFileSync(file + '.tmp', JSON.stringify({ locos, tails, emergencyStop: this.emergencyStopActive }));
      fs.renameSync(file + '.tmp', file);
    } catch (e) {
      this.log('error', `Nie zapisano stanu makiety: ${e.message}`);
    }
  }

  shutdown() {
    this._writeRuntime();
    this.z21.disconnect();
    this.fake?.close();
  }

  _onDetector(d) {
    this.detMsgs++;
    this.lastDetAt = Date.now();
    const key = `can:${hex4(d.nid)}:${d.port}`;
    const meta = { label: `Detektor ${hex4(d.nid).toUpperCase()} (adr. ${d.addr}) wej. ${d.port + 1}`, bus: 'CAN' };
    if (d.type === 0x01) {
      const s = this._sensorObj(key, meta);
      s.voltage = !!(d.v1 & 0x0100);
      s.overload = (d.v1 & 0x0f00) === 0x1200 ? d.v1 & 0x0f : 0;
      this._sensor(key, (d.v1 & 0x1000) !== 0);
    } else if (d.type >= 0x11 && d.type <= 0x1f) {
      const s = this._sensorObj(key, meta);
      s.hasRailcom = true;
      const i = (d.type - 0x11) * 2;
      s.rc = s.rc || [];
      s.rc[i] = d.v1 & 0x3fff;
      s.rc[i + 1] = d.v2 & 0x3fff;
      s.railcom = s.rc.filter(Boolean);
      for (const a of s.railcom) this._railcomSeen(key, a);
      this.emitState();
    }
  }

  _onRbus({ group, bytes }) {
    for (let i = 0; i < 10; i++) {
      const module = group * 10 + i + 1;
      for (let bit = 0; bit < 8; bit++) {
        const key = `rbus:${module}:${bit + 1}`;
        const occ = !!((bytes[i] >> bit) & 1);
        if (!occ && !this.rt.sensors[key] && !this.sensorIndex[key]) continue;
        this._sensorObj(key, { label: `R-BUS moduł ${module} wej. ${bit + 1}`, bus: 'R-BUS' });
        this._sensor(key, occ);
      }
    }
  }

  // ======================= czujniki i odcinki =======================
  _sensorObj(key, meta) {
    if (!this.rt.sensors[key]) this.rt.sensors[key] = { key, occupied: false, railcom: [], t: 0, ...meta };
    return this.rt.sensors[key];
  }

  _sensor(key, occ) {
    const s = this.rt.sensors[key];
    const prev = s.occupied;
    s.occupancyKnown = true;
    s.occupied = occ;
    if (occ === prev) { this.emitState(); return; }
    s.t = Date.now();
    if (occ && this.rt.learn) {
      const bid = this.rt.learn.block;
      const b = this._block(bid);
      this.rt.learn = null;
      if (b) {
        for (const o of this.layout.blocks) if (o.sensor === key && o.id !== bid) this._patch('blocks', o.id, 'sensor', null);
        this._patch('blocks', bid, 'sensor', key);
        delete this.simSensors[bid];
        this._rebuild();
        this.log('ok', `Przypisano czujnik „${s.label}” do odcinka „${b.name}”`);
      }
    }
    const bid = this.sensorIndex[key];
    if (bid) this._blockOcc(bid, occ, s);
    this.emitState();
  }

  _blockOcc(bid, occ, sensor) {
    const rb = this.rt.blocks[bid];
    if (!rb || rb.occupied === occ) return;
    rb.occupied = occ;
    const block = this._block(bid);
    const now = Date.now();
    if (!occ) {
      rb.freedAt = now;
      this._calibOnFree(bid, now);
      // Odcinek się zwolnił. Jeśli lokomotywa nie wjechała w tym czasie na inny odcinek z czujnikiem,
      // to znaczy, że stoi lub jedzie po torze bez czujnika (albo została zdjęta z makiety).
      // Krótka zwłoka chroni przed chwilowym zanikiem styku (brudna szyna).
      setTimeout(() => {
        if (rb.occupied || rb.freedAt !== now) return;
        for (const lr of Object.values(this.rt.locos)) {
          if (lr.block !== bid) continue;
          const name = this._locoName(lr.address);
          if (lr.stop && !lr.stop.done && lr.stop.block === bid) {
            this._clearStopTimer(lr.address);
            lr.stop.done = true;
            this._applySpeed(lr.address, 0, lr.fwd, 'auto');
            this.log('error', `${name} opuściła „${block.name}” przed zatrzymaniem – STOP.`);
          }
          lr.exitSide = this._towards(lr);
          lr.lastBlock = bid;
          lr.block = null;
          lr.offAt = now;
          lr.enterSrc = 'poza czujnikiem';
          this.log('warn', `${name} opuściła „${block.name}” – jest na torze bez czujnika`);
        }
        this.emitState();
      }, 1200);
      return;
    }
    rb.since = now;
    for (const rid of Object.keys(this.rt.routes || {})) {
      const r = this._route(rid);
      if (r && r.toBlock === bid && r.autoRelease !== false) setTimeout(() => this.releaseRoute(rid, 'pociąg dojechał'), 1500);
    }
    // Przy RailCom czekamy chwilę na adres lokomotywy, potem zgadujemy z sąsiedztwa.
    const wait = sensor && sensor.hasRailcom ? 450 : 0;
    setTimeout(() => {
      if (!rb.occupied || rb.since !== now) return;
      if (Object.values(this.rt.locos).some((l) => l.block === bid && l.enteredAt >= now)) return;
      const lr = this._guessLoco(bid);
      if (lr) this._enter(lr.address, bid, now, 'śledzenie');
      else this.log('warn', `Zajęto „${block.name}”, ale nie wiadomo jaki pociąg (ustaw lokomotywę ręcznie)`);
      this.emitState();
    }, wait);
  }

  _isMoving(lr, now) {
    return lr.step > 0 || (lr.lastMoveAt && now - lr.lastMoveAt < 8000);
  }

  _guessLoco(bid) {
    const now = Date.now();
    const adj = new Set(this.graph[bid] || []);
    const moving = Object.values(this.rt.locos).filter((l) => l.block !== bid && this._isMoving(l, now));
    let c = moving.filter((l) => l.block && adj.has(l.block));
    if (c.length === 1) return c[0];
    c = moving.filter((l) => !l.block && l.lastBlock && (l.lastBlock === bid || adj.has(l.lastBlock)));
    if (c.length === 1) return c[0];
    c = moving.filter((l) => !l.block);
    if (c.length === 1 && moving.length === 1) return c[0];
    if (moving.length === 1) return moving[0];
    return null;
  }

  _railcomSeen(key, addr) {
    const bid = this.sensorIndex[key];
    const lr = this.rt.locos[addr];
    if (!bid || !lr || lr.block === bid) return;
    const rb = this.rt.blocks[bid];
    if (!rb.occupied) return;
    if ((lr.enteredAt || 0) >= (rb.since || 0)) return; // stara informacja z odcinka, który pociąg opuszcza
    this._enter(addr, bid, rb.since, 'RailCom');
  }

  // Lokomotywa wjechała (czołem) na odcinek.
  _enter(addr, bid, t, src) {
    const lr = this.rt.locos[addr];
    const loco = this._loco(addr);
    const block = this._block(bid);
    if (!lr || !loco || !block) return;
    if (src === 'RailCom') {
      for (const o of Object.values(this.rt.locos)) {
        if (o !== lr && o.block === bid && o.enterSrc === 'śledzenie' && o.enteredAt === t) {
          o.block = o.prevBlock || null;
          o.enterSrc = 'korekta';
          if (o.stop && o.stop.block === bid && !o.stop.done) { this._clearStopTimer(o.address); o.stop = null; }
          this.log('info', `Korekta RailCom: na „${block.name}” jest ${loco.name}, nie ${this._locoName(o.address)}`);
        }
      }
    }
    const prev = lr.block;
    const from = prev || lr.lastBlock;
    if (lr.stop && lr.stop.block === prev && prev !== bid) {
      if (!lr.stop.done) {
        this._clearStopTimer(addr);
        lr.stop.done = true;
        this._applySpeed(addr, 0, lr.fwd, 'auto');
        this.log('error', `${loco.name} opuściła „${this._block(prev)?.name}” przed zatrzymaniem – STOP. Zmniejsz prędkość albo sprawdź kalibrację.`);
      } else {
        this.log('warn', `${loco.name} przetoczyła się na „${block.name}” po hamowaniu – zwiększ margines lub drogę hamowania.`);
      }
    }
    lr.prevBlock = prev;
    lr.block = bid;
    lr.lastBlock = null;
    lr.enteredAt = t;
    lr.enterSrc = src;
    const now = Date.now();
    const v = this.speedCms(loco, lr.eff ?? lr.step);
    lr.pos = { cm: (v * (now - t)) / 1000, t: now, known: true };
    this._recordTailEntry(lr, bid);
    this.log('info', `${loco.name} → ${block.name} (${src})`);

    this._learnDirection(lr, bid, from);
    this._calibOnEnter(addr, bid, t);
    this._recheckLimit(addr);

    const sh = this._shuttleOf(addr);
    if (sh && (bid === sh.cfg.blockA || bid === sh.cfg.blockB) && bid !== sh.rt.from) {
      sh.rt.from = bid;
      this._scheduleStop(addr, bid, 'shuttle');
    } else if (this.rt.blocks[bid].stop && lr.step > 0) {
      if (this._stopApplies(lr, bid)) this._scheduleStop(addr, bid, 'signal');
      else this.log('info', `${loco.name}: sygnał na „${block.name}” dotyczy przeciwnego kierunku – przejazd`);
    }
    // scenariusz: „zatrzymaj na odcinku”
    if (lr.scenStop === bid && lr.step > 0 && !(lr.stop && !lr.stop.done)) this._scheduleStop(addr, bid, 'scenario');
    this.emitState();
  }

  // ======================= harmonogram =======================
  _sched(id) { return (this.layout.schedules || []).find((s) => s.id === id); }

  _hm(str) { const m = /^(\d{1,2}):(\d{2})$/.exec(String(str || '')); return m ? Number(m[1]) * 60 + Number(m[2]) : null; }

  // najbliższe automatyczne uruchomienie (ms) albo null
  _nextStart(sc, now = Date.now()) {
    const t = sc.trigger || {};
    const d = new Date(now);
    if (t.type === 'time') {
      const hm = this._hm(t.time);
      if (hm === null) return null;
      const days = Array.isArray(t.days) && t.days.length ? t.days : [1, 2, 3, 4, 5, 6, 7];
      for (let k = 0; k < 8; k++) {
        const c = new Date(d.getFullYear(), d.getMonth(), d.getDate() + k, Math.floor(hm / 60), hm % 60, 0, 0);
        const dow = c.getDay() === 0 ? 7 : c.getDay();
        if (c.getTime() > now - 60000 && days.includes(dow) && !(this.rt.schedLast?.[sc.id] >= c.getTime())) return c.getTime();
      }
      return null;
    }
    if (t.type === 'interval') {
      const every = Math.max(1, Number(t.everyMin) || 10) * 60000;
      const last = this.rt.schedLast?.[sc.id] || 0;
      let next = last ? last + every : now;
      const from = this._hm(t.from);
      const to = this._hm(t.to);
      if (from !== null && to !== null) {
        const nd = new Date(next);
        const mins = nd.getHours() * 60 + nd.getMinutes();
        if (mins < from) next = new Date(nd.getFullYear(), nd.getMonth(), nd.getDate(), Math.floor(from / 60), from % 60).getTime();
        else if (mins >= to) next = new Date(nd.getFullYear(), nd.getMonth(), nd.getDate() + 1, Math.floor(from / 60), from % 60).getTime();
      }
      return next;
    }
    return null;
  }

  _schedTick() {
    if (this.emergencyStopActive || this.layout.settings.scheduleOn === false) return;
    const now = Date.now();
    for (const sc of this.layout.schedules || []) {
      if (!sc.enabled || (sc.trigger || {}).type === 'manual' || !(sc.trigger || {}).type) continue;
      if (this.rt.sched?.[sc.id]?.running) continue;
      const next = this._nextStart(sc, now);
      if (next !== null && next <= now) {
        try { this.startSchedule(sc.id, 'harmonogram'); } catch (e) { this.log('warn', `Harmonogram „${sc.name}”: ${e.message}`); }
        this.rt.schedLast = this.rt.schedLast || {};
        this.rt.schedLast[sc.id] = now;
      }
    }
  }

  startSchedule(id, who) {
    this._checkEmergencyStop();
    const sc = this._sched(id);
    if (!sc) throw new Error('Nie ma takiego harmonogramu');
    if (!(sc.items || []).length) throw new Error('Harmonogram nie ma pozycji');
    this.rt.sched = this.rt.sched || {};
    if (this.rt.sched[id]?.running) throw new Error('Ten harmonogram już działa');
    if (who !== 'harmonogram') { this.rt.schedLast = this.rt.schedLast || {}; this.rt.schedLast[id] = Date.now(); }
    const run = { running: true, item: 0, text: 'start', token: Symbol('sched'), rounds: 0 };
    this.rt.sched[id] = run;
    this.log('ok', `Harmonogram „${sc.name}” – start${who === 'harmonogram' ? ' (automatycznie)' : ''}`);
    this._runSchedule(id, JSON.parse(JSON.stringify(sc)), run).catch((e) => {
      run.running = false;
      run.error = e.message;
      this.log('error', `Harmonogram „${sc.name}”: ${e.message}`);
      this.emitState();
    });
    this.emitState();
  }

  stopSchedule(id, alsoScenario = true) {
    const run = this.rt.sched && this.rt.sched[id];
    if (!run || !run.running) return;
    run.running = false;
    run.token = null;
    run.text = 'zatrzymany';
    if (alsoScenario && run.scen && this.rt.scen?.[run.scen]?.running) this.stopScenario(run.scen, true);
    if (alsoScenario && run.train && this.rt.trains?.[run.train]?.running) this.stopTrain(run.train, true);
    this.log('info', `Harmonogram „${this._sched(id)?.name || id}” – zatrzymany`);
    this.emitState();
  }

  async _runSchedule(id, sc, run) {
    const tok = run.token;
    const alive = () => run.running && run.token === tok;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    do {
      for (let i = 0; i < sc.items.length; i++) {
        if (!alive()) return;
        const it = sc.items[i];
        run.item = i;
        run.until = null;
        if (it.kind === 'train') {
          const ok = await this._schedTrainItem(sc, it, run, alive, sleep);
          if (!ok) return;
          const pause = (Number(it.pauseSec) || 0) * 1000;
          if (pause && (i < sc.items.length - 1 || sc.repeat)) {
            run.until = Date.now() + pause;
            run.text = `Przerwa ${it.pauseSec} s`;
            this.emitState();
            while (alive() && Date.now() < run.until) await sleep(300);
            run.until = null;
          }
          continue;
        }
        const scn = this._scen(it.scen);
        if (!scn) { this.log('warn', `Harmonogram „${sc.name}”: pozycja ${i + 1} – scenariusz nie istnieje, pomijam`); continue; }
        // lokomotywa zajęta innym scenariuszem → czekaj
        let started = false;
        while (alive() && !started) {
          try { this.startScenario(scn.id); started = true; } catch (e) {
            run.text = `Czeka: ${e.message}`;
            this.emitState();
            await sleep(3000);
          }
        }
        if (!alive()) return;
        run.scen = scn.id;
        run.text = `Scenariusz „${scn.name}”`;
        this.emitState();
        while (alive() && this.rt.scen?.[scn.id]?.running) await sleep(500);
        if (!alive()) return;
        const r = this.rt.scen?.[scn.id];
        if (r && r.error) { this.log('warn', `Harmonogram „${sc.name}”: scenariusz „${scn.name}” zakończył się błędem – przerywam`); run.running = false; run.error = r.error; this.emitState(); return; }
        const pause = (Number(it.pauseSec) || 0) * 1000;
        if (pause && (i < sc.items.length - 1 || sc.repeat)) {
          run.until = Date.now() + pause;
          run.text = `Przerwa ${it.pauseSec} s`;
          this.emitState();
          while (alive() && Date.now() < run.until) await sleep(300);
          run.until = null;
        }
      }
      run.rounds++;
    } while (sc.repeat && alive());
    if (alive()) { run.running = false; run.text = 'zakończony'; this.log('ok', `Harmonogram „${sc.name}” – zakończony`); this.emitState(); }
  }

  // Pozycja harmonogramu typu „pociąg”: uruchom pociąg i (zależnie od ustawienia) poczekaj do końca okrążeń,
  // przez zadany czas albo nie czekaj wcale (pociąg jedzie dalej, harmonogram idzie do następnej pozycji).
  // Zwraca false, gdy harmonogram przerwano / wystąpił błąd.
  async _schedTrainItem(sc, it, run, alive, sleep) {
    const tr = this._train(it.train);
    if (!tr) { this.log('warn', `Harmonogram „${sc.name}”: pozycja ${run.item + 1} – pociąg nie istnieje, pomijam`); return true; }
    let started = false;
    while (alive() && !started) {
      try { this.startTrain(tr.id); started = true; } catch (e) {
        if (this.rt.trains?.[tr.id]?.running) { started = true; break; }
        run.text = `Czeka: ${e.message}`;
        this.emitState();
        await sleep(3000);
      }
    }
    if (!alive()) return false;
    const mode = it.until || (Number(tr.rounds) > 0 ? 'finish' : 'minutes');
    run.train = tr.id;
    if (mode === 'none') { run.text = `Pociąg „${tr.name}” uruchomiony`; this.emitState(); return true; }
    const tRun = () => this.rt.trains?.[tr.id];
    if (mode === 'minutes') {
      const end = Date.now() + Math.max(0.2, Number(it.minutes) || 5) * 60000;
      run.until = end;
      run.text = `Pociąg „${tr.name}” jedzie`;
      this.emitState();
      while (alive() && Date.now() < end && tRun()?.running) await sleep(500);
      run.until = null;
      if (!alive()) return false;
      if (tRun()?.running) this.stopTrain(tr.id, true);
    } else {
      run.text = `Pociąg „${tr.name}” jedzie`;
      this.emitState();
      while (alive() && tRun()?.running) await sleep(500);
      if (!alive()) return false;
    }
    const r = tRun();
    if (r && r.error) { this.log('warn', `Harmonogram „${sc.name}”: pociąg „${tr.name}” zakończył się błędem – przerywam`); run.running = false; run.error = r.error; this.emitState(); return false; }
    return true;
  }

  // ======================= scenariusze =======================
  _scen(id) { return (this.layout.scenarios || []).find((s) => s.id === id); }

  // najwyższy stopień, przy którym prędkość w skali nie przekracza kmh
  _stepForKmh(loco, kmh) {
    kmh = Number(kmh) || 0;
    if (kmh <= 0) return 0;
    for (let s = this.maxStep(loco); s >= 1; s--) if (this.speedCms(loco, s) * 3.132 <= kmh) return s;
    return 1;
  }

  startScenario(id) {
    const sc = this._scen(id);
    if (!sc) throw new Error('Nie ma takiego scenariusza');
    if (!sc.steps || !sc.steps.length) throw new Error('Scenariusz nie ma kroków');
    if (!this._loco(sc.loco)) throw new Error('Wybierz lokomotywę scenariusza');
    if (this.rt.scen?.[id]?.running) throw new Error(`Scenariusz „${sc.name}” już działa`);
    this._checkAutomationStart(sc.loco);
    this.rt.scen = this.rt.scen || {};
    const run = { running: true, loco: Number(sc.loco), step: 0, text: 'start', loops: 0, token: Symbol('run') };
    this.rt.scen[id] = run;
    this.log('ok', `Scenariusz „${sc.name}” – start`);
    this._runScenario(id, JSON.parse(JSON.stringify(sc)), run).catch((e) => {
      if (!run.running) return;
      this.stopScenario(id, true);
      run.error = e.message;
      run.text = 'błąd';
      this.log('error', `Scenariusz „${sc.name}”: ${e.message}`);
      this.emitState();
    });
    this.emitState();
  }

  stopScenario(id, halt) {
    const run = this.rt.scen && this.rt.scen[id];
    const sc = this._scen(id);
    if (!run?.running) return;
    run.running = false;
    run.text = 'zatrzymany';
    run.token = null;
    const lr = this.rt.locos[run.loco];
    if (lr) {
      lr.scenStop = null;
      if (lr.stop && lr.stop.reason === 'scenario') { this._clearStopTimer(lr.address); lr.stop = null; }
      if (halt && lr.step > 0) this._applySpeed(lr.address, 0, lr.fwd, 'auto');
    }
    this._clearPulses(run);
    this.log('info', `Scenariusz „${sc?.name || id}” – zatrzymany`);
    this.emitState();
  }

  async _runScenario(id, sc, run) {
    const tok = run.token;
    const alive = () => run.running && run.token === tok;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitUntil = async (fn, text) => {
      if (text) { run.text = text; this.emitState(); }
      while (alive() && !fn()) await sleep(150);
      return alive();
    };
    do {
      for (let i = 0; i < sc.steps.length; i++) {
        if (!alive()) return;
        run.step = i;
        run.until = null;
        await this._scenStep(sc, sc.steps[i], run, { alive, sleep, waitUntil });
      }
      run.loops++;
    } while (sc.loop && alive());
    if (alive()) {
      run.running = false;
      run.text = 'zakończony';
      this.log('ok', `Scenariusz „${sc.name}” – zakończony`);
      this.emitState();
    }
  }

  async _scenStep(sc, s, run, { alive, sleep, waitUntil }) {
    const addr = Number(sc.loco);
    const loco = this._loco(addr);
    const lr = this.rt.locos[addr];
    if (!loco || !lr) throw new Error('Brak lokomotywy scenariusza');
    const bn = (b) => this._block(b)?.name || '?';
    switch (s.type) {
      case 'route': {
        const r = this._route(s.route);
        if (!r) throw new Error('Krok „trasa”: trasa nie istnieje');
        let warned = false;
        while (alive()) {
          try { this.setRoute(s.route); break; } catch (e) {
            run.text = `Czeka na wolną drogę: ${e.message}`;
            if (!warned) { this.log('warn', `Scenariusz „${sc.name}”: ${e.message} – czekam`); warned = true; }
            this.emitState();
            await sleep(2000);
          }
        }
        return;
      }
      case 'release': this.releaseRoute(s.route, 'scenariusz'); return;
      case 'drive': {
        const fwd = s.dir === 'fwd' ? true : s.dir === 'back' ? false : lr.fwd;
        const step = this._stepForKmh(loco, s.kmh);
        // stoi przed semaforem / zajętym odcinkiem w tym samym kierunku → czekaj na wolną drogę
        if (fwd === lr.fwd) {
          await waitUntil(() => !(lr.stop && lr.stop.done && ((lr.stop.reason === 'signal' && this.rt.blocks[lr.stop.block]?.stop) || lr.stop.reason === 'block')), 'Czeka na sygnał zezwalający / wolną drogę');
          if (!alive()) return;
        }
        if (lr.stop && lr.stop.done) lr.stop = null;
        run.text = `Jazda ${s.kmh} km/h ${fwd ? 'naprzód' : 'wstecz'}`;
        this._applySpeed(addr, step, fwd, 'auto');
        return;
      }
      case 'stop':
        this._applySpeed(addr, 0, lr.fwd, 'auto');
        await waitUntil(() => (lr.eff || 0) === 0, 'Hamowanie…');
        return;
      case 'stopAt': {
        lr.scenStop = s.block;
        if (lr.block === s.block && lr.step > 0 && !(lr.stop && !lr.stop.done)) this._scheduleStop(addr, s.block, 'scenario');
        if (!await waitUntil(() => lr.block === s.block && lr.step === 0 && (lr.eff || 0) === 0, `Jedzie na „${bn(s.block)}” i tam stanie`)) return;
        lr.scenStop = null;
        if (lr.stop && lr.stop.reason === 'scenario') lr.stop = null;
        return;
      }
      case 'waitBlock':
        await waitUntil(() => lr.block === s.block, `Czeka na wjazd na „${bn(s.block)}”`);
        return;
      case 'dwell': {
        this._applySpeed(addr, 0, lr.fwd, 'auto');
        await waitUntil(() => (lr.eff || 0) === 0, 'Hamowanie…');
        if (!alive()) return;
        const ms = (Number(s.sec) || 0) * 1000;
        run.until = Date.now() + ms;
        await waitUntil(() => Date.now() >= run.until, `Postój ${s.sec} s`);
        run.until = null;
        return;
      }
      case 'driveFor': {
        const fwd = s.dir === 'fwd' ? true : s.dir === 'back' ? false : lr.fwd;
        if (fwd === lr.fwd) {
          await waitUntil(() => !(lr.stop && lr.stop.done && ((lr.stop.reason === 'signal' && this.rt.blocks[lr.stop.block]?.stop) || lr.stop.reason === 'block')), 'Czeka na sygnał zezwalający / wolną drogę');
          if (!alive()) return;
        }
        if (lr.stop && lr.stop.done) lr.stop = null;
        this._applySpeed(addr, this._stepForKmh(loco, s.kmh), fwd, 'auto');
        const ms = (Number(s.sec) || 0) * 1000;
        run.until = Date.now() + ms;
        let early = null;
        await waitUntil(() => {
          if (!early && lr.step === 0) {
            const why = { deadend: 'ochrona przed ślepym torem', block: 'zajęty następny odcinek', signal: 'semafor STOP' }[lr.stop && lr.stop.reason] || 'zatrzymana z innego pulpitu lub STOP';
            early = why;
            this.log('warn', `Scenariusz „${sc.name}”: lokomotywa zatrzymana przed upływem ${s.sec} s – ${why}`);
          }
          return Date.now() >= run.until;
        }, `Jazda ${s.kmh} km/h ${fwd ? 'naprzód' : 'wstecz'} przez ${s.sec} s`);
        run.until = null;
        if (!alive()) return;
        this._applySpeed(addr, 0, lr.fwd, 'auto');
        await waitUntil(() => (lr.eff || 0) === 0, 'Hamowanie…');
        return;
      }
      case 'wait': {
        const ms = (Number(s.sec) || 0) * 1000;
        run.until = Date.now() + ms;
        await waitUntil(() => Date.now() >= run.until, `Czekam ${s.sec} s (lokomotywa ${lr.step ? 'jedzie dalej' : 'stoi'})`);
        run.until = null;
        return;
      }
      case 'fn': {
        const n = Number(s.fn) || 0;
        lr.fn = lr.fn || [];
        const set = (on) => { lr.fn[n] = on; this.z21.setFunction(addr, n, on); this.emitState(); };
        run.text = `Funkcja F${n}`;
        if (s.mode === 'off') set(false);
        else if (s.mode === 'on') set(true);
        else await this._pulse(run, set, (Number(s.sec) || 1.5) * 1000, sleep);
        return;
      }
      case 'signal': {
        const a = this.layout.accessories.find((x) => x.id === s.signal);
        if (!a) throw new Error('Krok „semafor”: semafor nie istnieje');
        if (this._hasAspects(a)) this.setAspect(a.id, Number(s.aspect) || 0);
        else this.setAcc(a.id, Number(s.aspect) ? 1 : 0);
        return;
      }
      case 'acc': this.setAcc(s.acc, Number(s.state) ? 1 : 0); await sleep(300); return;
      default: return;
    }
  }

  // ======================= pociągi: kursy między przystankami z automatycznym wyborem trasy =======================
  // Pociąg = lokomotywa + lista przystanków (odcinków). Program sam szuka najkrótszej wolnej drogi,
  // rezerwuje ją (żaden inny pociąg ani trasa jej nie użyje), przestawia zwrotnice, daje semafory na jazdę,
  // zatrzymuje pociąg na przystanku, wykonuje akcje (np. syrena), czeka i jedzie dalej.
  _train(id) { return (this.layout.trains || []).find((t) => t.id === id); }

  _trainRunOf(addr) {
    return Object.values(this.rt.trains || {}).find((run) => run.running && run.loco === Number(addr));
  }

  _resvOwner(key) { return (this.rt.resv || {})[key] || null; }

  _reserve(trainId, keys) {
    this.rt.resv = this.rt.resv || {};
    for (const k of keys) this.rt.resv[k] = trainId;
  }

  _releaseResv(trainId, keep) {
    const r = this.rt.resv || {};
    for (const k of Object.keys(r)) if (r[k] === trainId && !(keep && keep.has(k))) delete r[k];
  }

  _blockKeys(bid) { return this.layout.tiles.filter((t) => t.block === bid).map((t) => Track.key(t.x, t.y)); }

  _tailAt(key, exceptAddr) {
    return this.rt.tails.find((tail) => tail.addr !== exceptAddr && tail.keys.has(key));
  }

  // Ochrona wjazdu pozostaje także po zakończeniu rezerwacji i po STOP.
  _holdTail(lr, path, length, pending = false) {
    const keys = new Set(path.map((p) => Track.key(p.x, p.y)));
    const blocks = new Set([...keys].map((k) => this.tileIdx.get(k)?.block).filter((bid) => bid && bid !== lr.block));
    if (!keys.size) return;
    const backBlock = this.tileIdx.get(Track.key(path[0].x, path[0].y))?.block;
    this.rt.tails.push({ addr: lr.address, keys, blocks, backBlock, fwd: lr.fwd, length, remaining: length, pending });
    this._writeRuntime();
  }

  _recordTailEntry(lr, bid) {
    for (const tail of this.rt.tails) {
      if (tail.addr !== lr.address) continue;
      if (tail.pending || (tail.fwd !== lr.fwd && tail.backBlock === bid)) {
        // Po przerwaniu kursu lub powrocie na chroniony odcinek liczymy drogę od potwierdzonego wjazdu.
        tail.pending = false;
        tail.blocks.delete(bid);
        if (lr.prevBlock && lr.prevBlock !== bid) tail.blocks.add(lr.prevBlock);
        tail.backBlock = lr.prevBlock;
        tail.fwd = lr.fwd;
        tail.remaining = tail.length;
        this._writeRuntime();
      }
    }
    const run = this._trainRunOf(lr.address);
    if (!run?.path || !run.departed) return;
    const entry = run.path.findIndex((p, i) => i > run.pathIndex &&
      this.tileIdx.get(Track.key(p.x, p.y))?.block === bid &&
      this.tileIdx.get(Track.key(run.path[i - 1].x, run.path[i - 1].y))?.block !== bid);
    if (entry < 0) return;
    this._holdTail(lr, run.path.slice(run.pathIndex, entry + 1), run.length);
    run.pathIndex = entry;
  }

  _advanceTails(lr, distance) {
    const count = this.rt.tails.length;
    this.rt.tails = this.rt.tails.filter((tail) => {
      if (tail.addr !== lr.address || tail.pending) return true;
      tail.remaining -= tail.fwd === lr.fwd ? distance : -distance;
      return tail.remaining > 0 || [...tail.blocks].some((bid) => {
        const key = this._block(bid)?.sensor || this.simSensors[bid];
        return this.rt.blocks[bid]?.occupied || (key && !this.rt.sensors[key]?.occupancyKnown);
      });
    });
    if (this.rt.tails.length !== count) {
      this._writeRuntime();
      this.emitState();
    }
  }

  startTrain(id) {
    const tr = this._train(id);
    if (!tr) throw new Error('Nie ma takiego pociągu');
    const stops = (tr.stops || []).filter((x) => x.block);
    if (!stops.length) throw new Error(`Pociąg „${tr.name}” nie ma przystanków`);
    if (!this._loco(tr.loco)) throw new Error('Wybierz lokomotywę pociągu');
    if (this.rt.trains?.[id]?.running) throw new Error(`Pociąg „${tr.name}” już jedzie`);
    this._checkAutomationStart(tr.loco);
    this.rt.trains = this.rt.trains || {};
    const run = { running: true, loco: Number(tr.loco), text: 'start', round: 0, stop: null, target: null, path: null, sigs: [], token: Symbol('train') };
    this.rt.trains[id] = run;
    this.log('ok', `Pociąg „${tr.name}” – start`);
    this._runTrain(id, JSON.parse(JSON.stringify(tr)), run).catch((e) => {
      if (!run.running) return;
      run.running = false;
      run.error = e.message;
      run.text = 'błąd';
      this._trainCleanup(id, run, true);
      this.log('error', `Pociąg „${tr.name}”: ${e.message}`);
      this.emitState();
    });
    this.emitState();
  }

  stopTrain(id, halt) {
    const run = this.rt.trains && this.rt.trains[id];
    if (!run || !run.running) return;
    const tr = this._train(id);
    run.running = false;
    run.token = null;
    run.text = 'zatrzymany';
    this._trainCleanup(id, run, halt);
    this.log('info', `Pociąg „${tr ? tr.name : id}” – zatrzymany`);
    this.emitState();
  }

  _trainCleanup(id, run, halt) {
    const lr = this.rt.locos[run.loco];
    if (lr) {
      const length = Number(this._block(lr.block)?.length) || 0;
      const loco = this._loco(lr.address);
      const braking = lr.eff > 0 ? this.brakeCm(loco, lr.eff) : (lr.leadExtra || 0) + this.frontCm(loco);
      if (run.departed && run.path && (!lr.pos?.known || this._pos(lr) + braking >= length)) {
        this._holdTail(lr, run.path.slice(run.pathIndex), run.length, true);
      }
      lr.scenStop = null;
      delete lr.brakeMul;
      delete lr.leadExtra;
      if (lr.stop && lr.stop.reason === 'scenario') { this._clearStopTimer(lr.address); lr.stop = null; }
      if (halt && lr.step > 0) this._applySpeed(lr.address, 0, lr.fwd, 'auto');
    }
    this._clearPulses(run);
    this._trainSignalsBack(run);
    this._releaseResv(id);
    run.path = null;
  }

  _trainSignalsBack(run) {
    for (const sid of run.sigs || []) {
      const a = this.layout.accessories.find((x) => x.id === sid);
      if (!a) continue;
      if (this._hasAspects(a)) this.setAspect(a.id, Number(a.stopAspect ?? 0));
      else this.setAcc(a.id, 0);
    }
    run.sigs = [];
  }

  // Najlepsza wolna droga z odcinka, na którym stoi lokomotywa, do jednego z odcinków docelowych.
  _planTrip(trainId, lr, targets, noReverse) {
    const from = lr.block;
    const info = this.ends[from];
    if (!info) return { why: 'odcinek startowy nie ma torów na planie' };
    const tw = this._towards(lr);
    const routeTiles = new Set();
    for (const [rid, ro] of Object.entries(this.rt.routes || {})) for (const p of ro.path || this._route(rid)?.path || []) routeTiles.add(Track.key(p.x, p.y));
    const blockedBy = new Set();
    const avoid = (t) => {
      const k = Track.key(t.x, t.y);
      const owner = this._resvOwner(k);
      if (owner && owner !== trainId) { blockedBy.add(`pociąg „${this._train(owner)?.name || '?'}”`); return true; }
      const tail = this._tailAt(k, lr.address);
      if (tail) { blockedBy.add(`ogon składu „${this._locoName(tail.addr)}”`); return true; }
      if (routeTiles.has(k)) { blockedBy.add('ustawiona trasa'); return true; }
      if (t.block === from) return true; // nie zawracamy przez własny odcinek
      if (t.block && !targets.includes(t.block) && this._occupiedByOther(t.block, lr)) { blockedBy.add(`„${this._block(t.block)?.name}” zajęty`); return true; }
      return false;
    };
    let best = null;
    for (const target of targets) {
      if (this._occupiedByOther(target, lr)) { blockedBy.add(`„${this._block(target)?.name}” zajęty`); continue; }
      if (this._blockKeys(target).some((k) => this._tailAt(k, lr.address))) { blockedBy.add(`„${this._block(target)?.name}” chroniony przez ogon składu`); continue; }
      const towner = this._blockKeys(target).map((k) => this._resvOwner(k)).find((o) => o && o !== trainId);
      if (towner) { blockedBy.add(`pociąg „${this._train(towner)?.name || '?'}”`); continue; }
      for (const se of info.ends) {
        if (!se.n) continue;
        const reverse = tw ? tw !== se.side : false;
        if (reverse && noReverse) continue;
        for (const te of this.ends[target]?.ends || []) {
          if (!te.n) continue;
          if (target === from && te.x === se.x && te.y === se.y && te.d === se.d) continue; // pętla: wyjazd i powrót innym końcem
          const path = Track.findPath(this.layout.tiles, this.tileIdx, { x: se.x, y: se.y }, { x: te.x, y: te.y }, avoid, { startEnd: se.d, endEnd: te.d });
          if (!path) continue;
          const cost = path.length + (reverse ? 15 : 0);
          if (!best || cost < best.cost) best = { path, cost, target, side: se.side, entry: te.side, reverse };
        }
      }
    }
    if (!best) return { why: blockedBy.size ? [...blockedBy].join(', ') : 'brak połączenia torów' };
    return best;
  }

  async _runTrain(id, tr, run) {
    const tok = run.token;
    const alive = () => run.running && run.token === tok;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitUntil = async (fn, text) => {
      if (text) { run.text = text; this.emitState(); }
      while (alive() && !fn()) await sleep(150);
      return alive();
    };
    const addr = Number(tr.loco);
    const loco = this._loco(addr);
    const lr = this.rt.locos[addr];
    if (!loco || !lr) throw new Error('Brak lokomotywy');
    const bn = (b) => this._block(b)?.name || '?';
    const stops = tr.stops.filter((x) => x.block);
    const rounds = Math.max(0, Number(tr.rounds) || 0);
    const kmh = Number(tr.kmh) || 40;
    lr.brakeMul = Math.max(1, (Number(tr.brakeMul) || 100) / 100);
    // skład z karty lokomotywy (Lokomotywy → Składy) albo ręczne pola pociągu
    const cons = (loco.consists || []).find((c) => c.id === tr.consist);
    let trainLen = Number(tr.trainLen) || 0;
    let wagonSide = tr.wagonSide || '';
    let leadDist = Math.max(0, trainLen - (Number(loco.lengthCm) || 0));
    if (cons) {
      const ws = cons.wagons || [];
      trainLen = (Number(loco.lengthCm) || 0) + ws.reduce((a, w) => a + (Number(w.lengthCm) || 0), 0);
      wagonSide = cons.side === 'front' ? 'front' : 'rear';
      leadDist = 0; // odległość od czoła składu do pierwszej części widocznej dla detektora (wagony bez prądu z przodu)
      for (let k = ws.length - 1; k >= 0; k--) { if (ws[k].lit) break; leadDist += Number(ws[k].lengthCm) || 0; }
      if (!ws.length) wagonSide = '';
    }
    run.length = trainLen || Number(loco.lengthCm) || 25;
    // okrążenie kończy się na ostatnim przystanku z zatrzymaniem (przejazdy się nie liczą)
    let endIdx = -1;
    stops.forEach((x, k) => { if (!x.via) endIdx = k; });

    // położenie i kierunek lokomotywy muszą być znane
    await waitUntil(() => lr.block && !this._blockKeys(lr.block).some((k) => {
      const owner = this._resvOwner(k);
      return (owner && owner !== id) || this._tailAt(k, lr.address);
    }), `Czeka na położenie lokomotywy ${loco.name} i wolny odcinek startowy`);
    if (!alive()) return;
    this._reserve(id, this._blockKeys(lr.block));
    // pierwszy cel: przystanek, na którym stoi → następny; inaczej pierwszy przystanek („dojazd”)
    const at = stops.findIndex((x) => !x.via && (x.block === lr.block || x.alt === lr.block));
    let i = at >= 0 ? (at + 1) % stops.length : 0;
    if (at >= 0 && stops.length === 1) i = 0; // jeden przystanek: objazd pętli i powrót na ten sam odcinek

    while (alive()) {
      const st = stops[i];
      run.stop = i;
      const targets = [st.block, st.alt].filter(Boolean);
      run.target = targets.join('|');
      // 1) kierunek
      await waitUntil(() => this._towards(lr), `Nie znam kierunku ${loco.name} na „${bn(lr.block)}” – kliknij odcinek i wybierz kierunek`);
      if (!alive()) return;
      // 2) droga
      let plan = null;
      let warned = false;
      while (alive()) {
        const moving = lr.step > 0 || (lr.eff || 0) > 0; // w trakcie przejazdu przez odcinek – nie zawracamy
        plan = this._planTrip(id, lr, targets, !!tr.noReverse || moving);
        if (plan.path) break;
        // jedzie (przejazd przez odcinek), a dalej nie ma wolnej drogi → zatrzymaj przed końcem tego odcinka
        if (moving && lr.block && lr.scenStop !== lr.block) {
          lr.scenStop = lr.block;
          if (!(lr.stop && !lr.stop.done)) this._scheduleStop(addr, lr.block, 'scenario');
        }
        run.text = `Czeka na wolną drogę do „${targets.map(bn).join('” / „')}” (${plan.why})`;
        if (!warned) { this.log('warn', `Pociąg „${tr.name}”: ${run.text}`); warned = true; }
        this.emitState();
        await sleep(1500);
      }
      if (!alive()) return;
      const fromBlock = lr.block;
      const pathKeys = plan.path.map((p) => Track.key(p.x, p.y));
      const pathBlocks = new Set(plan.path.map((p) => this.tileIdx.get(Track.key(p.x, p.y))?.block).filter(Boolean));
      pathBlocks.add(plan.target);
      const { sets, diverging } = Track.pathSettings(this.tileIdx, plan.path);
      for (const x of sets) this._canSetTurnout(x.acc, x.state, id);
      this._reserve(id, [...pathKeys, ...this._blockKeys(plan.target)]);
      run.path = plan.path;
      run.pathIndex = 0;
      run.departed = false;
      run.target = plan.target;
      // 3) zwrotnice
      const changes = sets.filter((x) => (this.rt.acc[x.acc] || 0) !== x.state);
      run.text = changes.length ? `Przestawiam zwrotnice (${changes.length})` : 'Droga ustawiona';
      this._setRouteTurnouts(sets, id);
      this.emitState();
      const accMs = (Number(this.layout.settings.accPulseMs) || 200) + (Number(this.layout.settings.accGapMs) || 80);
      if (!(lr.step > 0)) await sleep(changes.length ? changes.length * accMs * 2 + 400 : 100);
      if (!alive()) return;
      // stare zatrzymanie (np. przed semaforem) kasujemy przed zmianą semaforów – inaczej semafor wznowiłby jazdę w starym kierunku
      if (lr.stop && (lr.stop.done || lr.stop.reason === 'scenario')) { this._clearStopTimer(addr); lr.stop = null; }
      // 4) semafory na drodze (i semafor odcinka startowego) na jazdę
      const sigs = this.layout.accessories.filter((a) => a.type === 'signal' && ((a.block && pathBlocks.has(a.block) && (a.block !== plan.target || st.via)) || a.block === fromBlock ||
        plan.path.some((p) => this.tileIdx.get(Track.key(p.x, p.y))?.acc === a.id)));
      const oldSigs = run.sigs || [];
      run.sigs = sigs.map((a) => a.id);
      for (const a of sigs) {
        if (this._hasAspects(a)) {
          const slow = a.aspects.findIndex((x) => x.look === 'slow' || /hp ?2|ogranicz/i.test(x.name || ''));
          this.setAspect(a.id, diverging && slow >= 0 ? slow : Number(a.goAspect ?? 1));
        } else this.setAcc(a.id, 1);
      }
      // semafory z poprzedniego odcinka drogi (przejazd bez zatrzymania), już za pociągiem → STOP
      this._trainSignalsBack({ sigs: oldSigs.filter((x) => !run.sigs.includes(x)) });
      // 5) jazda
      const fwd = plan.reverse ? !lr.fwd : lr.fwd;
      // wagony przed lokomotywą w tym kierunku jazdy → czoło składu wystaje przed lokomotywę o ich długość
      // wagonSide: 'front' = wagony sprzęgnięte z przodu lokomotywy (popychane przy jeździe naprzód), 'rear' = z tyłu (popychane przy jeździe wstecz)
      lr.leadExtra = trainLen > 0 && ((wagonSide === 'front' && fwd) || (wagonSide === 'rear' && !fwd)) ? leadDist : 0;
      lr.scenStop = st.via ? null : plan.target;
      this.log('info', `Pociąg „${tr.name}”: ${bn(fromBlock)} → ${bn(plan.target)}${plan.reverse ? ' (zmiana kierunku)' : ''}${diverging ? ', przez rozjazd w bok' : ''}`);
      let driveStep = this._stepForKmh(loco, kmh);
      if (!st.via) {
        // odcinek docelowy za krótki na zatrzymanie z tej prędkości → zwolnij (droga hamowania z kalibracji, z zapasem)
        const tb = this._block(plan.target);
        const tlen = Number(tb?.length) || 0;
        const tmg = tb?.stopMargin ?? this.layout.settings.stopMargin ?? 10;
        if (tlen > 0) {
          let sp = driveStep;
          while (sp > 1 && this.brakeCm(loco, sp) + tmg + 2 > tlen) sp--;
          if (sp < driveStep) {
            this.log('warn', `Pociąg „${tr.name}”: „${bn(plan.target)}” (${tlen} cm) jest za krótki na zatrzymanie z ${kmh} km/h – jadę wolniej (ok. ${Math.round(this.speedCms(loco, sp) * 3.132)} km/h)`);
            driveStep = sp;
          }
          if (this.brakeCm(loco, sp) + tmg + 2 > tlen) this.log('error', `Pociąg „${tr.name}”: „${bn(plan.target)}” (${tlen} cm) jest za krótki nawet przy najmniejszej prędkości – lokomotywa może wyjechać poza odcinek`);
        }
      }
      run.departed = true;
      this._applySpeed(addr, driveStep, fwd, 'auto');
      let wrong = null;
      let left = plan.target !== fromBlock;
      await waitUntil(() => {
        if (lr.block !== fromBlock) left = true;
        if (lr.block && !pathBlocks.has(lr.block) && lr.block !== fromBlock) { wrong = lr.block; return true; }
        if (st.via) return left && lr.block === plan.target;
        return left && lr.block === plan.target && lr.step === 0 && (lr.eff || 0) === 0;
      }, `Jedzie: ${bn(fromBlock)} → ${bn(plan.target)}${st.via ? ' (przejazd)' : ''}`);
      if (!alive()) return;
      if (wrong) {
        this._applySpeed(addr, 0, lr.fwd, 'auto');
        throw new Error(`wjechał na „${bn(wrong)}”, którego nie ma na drodze – sprawdź zwrotnice i ustawienie „Odwróć”`);
      }
      const stIdx = stops.indexOf(st);
      // Rezerwacje drogi i ochrona ogona są niezależne, również po zakończeniu kursu.
      if (run.pathIndex < plan.path.length - 1) this._recordTailEntry(lr, plan.target);
      this._releaseResv(id, new Set(this._blockKeys(plan.target)));
      run.path = null;
      if (st.via) {
        // przejazd przez odcinek: bez zatrzymania, od razu szukamy dalszej drogi
        if (endIdx < 0 && stIdx === stops.length - 1) run.round++;
        this.log('info', `Pociąg „${tr.name}”: przejazd przez „${bn(plan.target)}”`);
        this._trainActions(st, 'arrive', addr, run, sleep, alive);
        if (endIdx < 0 && rounds && run.round >= rounds && stIdx === stops.length - 1) {
          lr.scenStop = plan.target;
          this._scheduleStop(addr, plan.target, 'scenario');
          await waitUntil(() => lr.step === 0 && (lr.eff || 0) === 0, `Hamuje na „${bn(plan.target)}”`);
          break;
        }
        i = (i + 1) % stops.length;
        continue;
      }
      lr.scenStop = null;
      if (lr.stop && lr.stop.reason === 'scenario') lr.stop = null;
      // 6) na przystanku: semafory z powrotem na STOP
      this._trainSignalsBack(run);
      if (stIdx === endIdx) run.round++;
      this.log('ok', `Pociąg „${tr.name}”: przystanek „${bn(plan.target)}”${rounds ? ` (okrążenie ${run.round}/${rounds})` : ''}`);
      await this._trainActions(st, 'arrive', addr, run, sleep, alive);
      const last = rounds && run.round >= rounds && stIdx === endIdx;
      if (last) break;
      const dwell = Number(st.dwell ?? 30) * 1000;
      run.until = Date.now() + dwell;
      await waitUntil(() => Date.now() >= run.until, `Odjazd z „${bn(plan.target)}” za ${st.dwell ?? 30} s`);
      run.until = null;
      if (!alive()) return;
      await this._trainActions(st, 'depart', addr, run, sleep, alive);
      i = (i + 1) % stops.length;
    }
    if (alive()) {
      run.running = false;
      run.text = 'zakończony';
      this._trainCleanup(id, run, false);
      this.log('ok', `Pociąg „${tr.name}” – zakończył kursy`);
      this.emitState();
    }
  }

  async _trainActions(st, when, addr, run, sleep, alive) {
    const lr = this.rt.locos[addr];
    for (const a of st.actions || []) {
      if ((a.when || 'arrive') !== when || !alive()) continue;
      const n = Number(a.fn) || 0;
      lr.fn = lr.fn || [];
      const set = (on) => { lr.fn[n] = on; this.z21.setFunction(addr, n, on); this.emitState(); };
      run.text = `Funkcja F${n}`;
      this.emitState();
      if (a.mode === 'on') set(true);
      else if (a.mode === 'off') set(false);
      else await this._pulse(run, set, (Number(a.sec) || 1.5) * 1000, sleep);
      await sleep(200);
    }
  }

  async _pulse(run, set, ms, sleep) {
    const end = () => set(false);
    (run.pulses ||= new Set()).add(end);
    set(true);
    await sleep(ms);
    if (run.pulses.delete(end)) end();
  }

  _clearPulses(run) {
    for (const end of run.pulses || []) end();
    run.pulses?.clear();
  }

  // ---------- kierunek jazdy na planie ----------
  // lr.orient = { block, fwdTo: 'A'|'B' } – do którego końca odcinka jedzie lokomotywa, gdy ma kierunek „do przodu”.
  _other(side) { return side === 'A' ? 'B' : 'A'; }

  _towards(lr) {
    if (!lr.orient || !lr.block || lr.orient.block !== lr.block) return null;
    return lr.fwd ? lr.orient.fwdTo : this._other(lr.orient.fwdTo);
  }

  _learnDirection(lr, bid, from) {
    let entry = null;
    if (from && from === bid) entry = lr.exitSide || null; // wraca na ten sam odcinek od strony, którą wyjechała
    else if (from) {
      const info = this.ends[bid];
      const sides = new Set((info ? info.ends : []).filter((e) => Track.endReaches(e, from, this.tileIdx)).map((e) => e.side));
      if (sides.size === 1) entry = [...sides][0];
    }
    if (entry) {
      const towards = this._other(entry);
      lr.orient = { block: bid, fwdTo: lr.fwd ? towards : entry, src: 'auto' };
    } else if (!lr.orient || lr.orient.block !== bid) {
      lr.orient = null;
    }
  }

  setOrient(addr, bid, towards) {
    const lr = this.rt.locos[addr];
    if (!lr) throw new Error('Nie ma takiej lokomotywy');
    if (lr.block !== bid) throw new Error('Lokomotywa nie stoi na tym odcinku');
    lr.orient = { block: bid, fwdTo: lr.fwd ? towards : this._other(towards), src: 'ręcznie' };
    this.log('info', `${this._locoName(addr)}: kierunek na „${this._block(bid)?.name}” ustawiony ręcznie`);
    // od razu sprawdź, czy obowiązuje STOP
    if (this.rt.blocks[bid]?.stop && lr.step > 0 && !lr.stop && this._stopApplies(lr, bid)) this._scheduleStop(addr, bid, 'signal');
    this._recheckLimit(addr);
    this.emitState();
  }

  // STOP / ograniczenie z semafora dotyczy tylko jednego kierunku (stopDir: 'A' | 'B'), albo obu ('both')
  _stopDirFor(bid) {
    const sig = this.layout.accessories.find((a) => a.type === 'signal' && a.block === bid);
    const b = this._block(bid);
    return (sig && sig.stopDir) || (b && b.stopDir) || 'both';
  }

  _stopApplies(lr, bid) {
    const dir = this._stopDirFor(bid);
    if (dir === 'both') return true;
    const tw = this._towards(lr);
    if (!tw) {
      this.log('warn', `${this._locoName(lr.address)}: nie znam kierunku jazdy na „${this._block(bid)?.name}” – zatrzymuję dla bezpieczeństwa (kliknij odcinek, żeby ustawić kierunek)`);
      return true;
    }
    return tw === dir;
  }

  // ======================= fizyka =======================
  maxStep(loco) { return loco.steps === 14 ? 14 : loco.steps === 28 ? 28 : 126; }

  // Prędkość w cm/s dla stopnia (interpolacja tabeli kalibracji).
  speedCms(loco, step) {
    if (!step) return 0;
    const pts = (loco.speedTable || []).filter((p) => p.step > 0 && p.cms > 0).sort((a, b) => a.step - b.step);
    if (!pts.length) return ((loco.vmaxCms || 40) * step) / this.maxStep(loco);
    const all = [{ step: 0, cms: 0 }, ...pts];
    for (let i = 1; i < all.length; i++) {
      if (step <= all[i].step) {
        const a = all[i - 1];
        const b = all[i];
        return a.cms + ((b.cms - a.cms) * (step - a.step)) / (b.step - a.step);
      }
    }
    const last = all[all.length - 1];
    return (last.cms * step) / last.step;
  }

  // Droga hamowania w cm (od wysłania polecenia stop do zatrzymania).
  // Droga hamowania liczona dla czoła lokomotywy: + wysunięcie czoła przed pierwsze zasilane koło
  // + ręczna korekta (dodatnia = staje wcześniej).
  brakeCm(loco, step) {
    if (!step) return 0;
    const mul = this.rt.locos[loco.address]?.brakeMul || 1; // pociąg z wagonami hamuje dłużej (ustawienie pociągu)
    // wagony popychane przed lokomotywą wystają przed jej czoło – pociąg ma stanąć odpowiednio wcześniej
    const lead = this.rt.locos[loco.address]?.leadExtra || 0;
    return this._brakeRaw(loco, step) * mul + this.frontCm(loco) + (Number(loco.stopOffset) || 0) + lead;
  }

  frontCm(loco) {
    const len = Number(loco.lengthCm) || 0;
    const det = Number(loco.detLen) || 0;
    return len > det && det > 0 ? (len - det) / 2 : 0;
  }

  _brakeRaw(loco, step) {
    const v = this.speedCms(loco, step);
    const latency = (v * (this.layout.settings.latencyMs ?? 150)) / 1000;
    const pts = (loco.brakeTable || []).filter((p) => p.step > 0 && p.cm >= 0);
    if (pts.length) {
      const near = pts.reduce((best, p) => (Math.abs(p.step - step) < Math.abs(best.step - step) ? p : best));
      const vm = this.speedCms(loco, near.step) || 1;
      let d = near.cm * (v / vm) ** 2; // zmierzona droga zawiera już opóźnienie reakcji
      // pomiar zrobiony przy innym CV4: dolicz/odejmij różnicę drogi hamowania dekodera
      if (near.cv4 !== undefined && near.cv4 !== null && Number(near.cv4) !== Number(loco.cv4 || 0)) {
        const T = (cv) => ((Number(cv) || 0) * 0.896 * step) / this.maxStep(loco);
        d += (v * (T(loco.cv4) - T(near.cv4))) / 2;
      }
      return Math.max(0, d);
    }
    const t = ((loco.cv4 || 0) * 0.896 * step) / this.maxStep(loco); // NMRA: czas hamowania z CV4
    return (v * t) / 2 + latency;
  }

  // Położenie na odcinku (cm od wjazdu) – całkowane co 50 ms w _kinTick z prędkością,
  // która uwzględnia rozpędzanie (CV3) i hamowanie (CV4) dekodera.
  _pos(lr) {
    return lr.pos ? lr.pos.cm : 0;
  }

  // Szybkość zmiany stopnia prędkości przez dekoder (stopnie na sekundę) wg NMRA: pełny zakres w CV × 0,896 s.
  _rampRate(loco, cv) {
    const v = Number(cv) || 0;
    return v > 0 ? this.maxStep(loco) / (v * 0.896) : Infinity;
  }

  // ---------- blokada odcinków ----------
  // Następny odcinek przed pociągiem (wg kierunku jazdy i zwrotnic) – null, gdy nie wiadomo.
  _nextBlockFor(lr) {
    const tw = this._towards(lr);
    if (!lr.block || !tw) return null;
    const accState = (t) => [this.rt.acc[t.acc] || 0, t.acc2 ? this.rt.acc[t.acc2] || 0 : 0];
    return Track.nextBlock(this.layout.tiles, this.tileIdx, lr.block, tw, accState);
  }

  // Czy odcinek jest zajęty przez kogoś innego niż ta lokomotywa
  _occupiedByOther(bid, lr) {
    const rb = this.rt.blocks[bid];
    if (!rb || !rb.occupied) return false;
    const here = Object.values(this.rt.locos).filter((l) => l.block === bid);
    // przed chwilą zajęty, jeszcze bez rozpoznanej lokomotywy (czekamy na RailCom), a ta lokomotywa
    // właśnie tam wjeżdża – to najpewniej ona sama, nie obcy pociąg
    if (!here.length && lr.step > 0 && Date.now() - (rb.since || 0) < 1500 && lr.block && (this.graph[lr.block] || []).includes(bid)) return false;
    return !(here.length === 1 && here[0] === lr);
  }

  *_runningAutomations() {
    for (const [kind, runs, configs, stop] of [
      ['pociąg', this.rt.trains, 'trains', this.stopTrain],
      ['scenariusz', this.rt.scen, 'scenarios', this.stopScenario],
      ['wahadło', this.rt.shuttles, 'automations', this.stopShuttle],
    ]) {
      for (const [id, run] of Object.entries(runs || {})) {
        if (run.running) yield { id, addr: run.loco, label: `${kind} „${this.layout[configs].find((c) => c.id === id)?.name || id}”`, configs, stop };
      }
    }
    if (this.rt.calib) yield { addr: this.rt.calib.loco, label: 'kalibracja' };
  }

  _automationOf(addr) {
    for (const owner of this._runningAutomations()) if (owner.addr === Number(addr)) return owner;
    return null;
  }

  _checkAutomationStart(addr) {
    this._checkEmergencyStop();
    const owner = this._automationOf(addr);
    if (owner) throw new Error(`Tą lokomotywą steruje już ${owner.label}`);
  }

  _stopLocoAutomation(addr, halt) {
    const owner = this._automationOf(addr);
    if (owner?.stop) owner.stop.call(this, owner.id, halt);
    else if (owner) this.stopCalib(halt);
  }

  _stopChangedAutomations(layout) {
    for (const owner of this._runningAutomations()) {
      const hasLoco = (layout.locos || []).some((l) => Number(l.address) === owner.addr);
      if (owner.stop) {
        const cfg = (layout[owner.configs] || []).find((c) => c.id === owner.id);
        if (!hasLoco || Number(cfg?.loco) !== owner.addr) owner.stop.call(this, owner.id, true);
      } else if (!hasLoco) this.stopCalib(true);
    }
  }

  _blockGuard(lr, loco) {
    // automatyka nie wyprowadzi lokomotywy z odcinka na ślepy tor (kozioł / koniec toru) – stanie przed końcem odcinka
    if (this.layout.settings.deadEndGuard === true) { // domyślnie wyłączone
      const tw = this._towards(lr);
      // tylko gdy położenie na odcinku jest znane z prawdziwego wjazdu (nie po ręcznym ustawieniu / restarcie)
      const auto = lr.block && tw && lr.pos && lr.pos.known && (lr.step > 0 || (lr.stop && lr.stop.reason === 'deadend')) && this._automationOf(lr.address);
      const accState = (t) => [this.rt.acc[t.acc] || 0, t.acc2 ? this.rt.acc[t.acc2] || 0 : 0];
      const dead = auto && Track.traceExit(this.layout.tiles, this.tileIdx, lr.block, tw, accState).deadEnd;
      const st0 = lr.stop;
      if (dead && lr.step > 0 && !st0) {
        this._scheduleStop(lr.address, lr.block, 'deadend');
        this.log('warn', `${loco.name}: za „${this._block(lr.block)?.name}” tor się kończy – automatyka zatrzyma lokomotywę przed końcem odcinka (ok. ${Math.round(lr.pos.cm)} cm od wjazdu)`);
      } else if (st0 && st0.reason === 'deadend' && !dead) {
        this._clearStopTimer(lr.address);
        lr.stop = null;
      }
    }
    if (this.layout.settings.blockProtection === false) return;
    const next = lr.step > 0 || (lr.stop && lr.stop.reason === 'block') ? this._nextBlockFor(lr) : null;
    const blocked = next && this._occupiedByOther(next, lr);
    lr.nextBlock = next || null;
    const st = lr.stop;
    if (blocked && lr.step > 0 && !st) {
      this._scheduleStop(lr.address, lr.block, 'block');
      lr.stop.waitFor = next;
      this.log('warn', `${loco.name}: „${this._block(next)?.name}” zajęty – zatrzymanie przed końcem „${this._block(lr.block)?.name}”`);
    } else if (st && st.reason === 'block' && !blocked) {
      // droga wolna (odcinek zwolniony albo przestawiona zwrotnica)
      this._clearStopTimer(lr.address);
      lr.stop = null;
      if (st.done && st.resumeStep > 0) {
        this.log('info', `${loco.name}: droga wolna – odjazd`);
        this._applySpeed(lr.address, st.resumeStep, st.resumeFwd, 'auto');
      }
    }
  }

  _kinTick() {
    const now = Date.now();
    for (const lr of Object.values(this.rt.locos)) {
      const loco = this._loco(lr.address);
      if (!loco) continue;
      const dt = Math.min(1, (now - (lr.kt || now)) / 1000);
      lr.kt = now;
      if (lr.eff === undefined) lr.eff = lr.step;
      if (lr.eff < lr.step) lr.eff = Math.min(lr.step, lr.eff + this._rampRate(loco, loco.cv3) * dt);
      else if (lr.eff > lr.step) lr.eff = Math.max(lr.step, lr.eff - this._rampRate(loco, loco.cv4) * dt);
      let distance = 0;
      if (lr.block && lr.pos && lr.eff > 0) {
        const traveled = this.speedCms(loco, lr.eff) * dt;
        const length = Number(this._block(lr.block)?.length) || 0;
        if (lr.pos.known) distance = Math.min(traveled, Math.max(0, length - lr.pos.cm));
        lr.pos.cm += traveled;
      }
      if (this.rt.tails.length) this._advanceTails(lr, distance);
      this._simMove(lr, loco);
      this._blockGuard(lr, loco);
      // ciągłe sprawdzanie, czy już czas hamować
      const st = lr.stop;
      if (st && !st.done && lr.block === st.block && lr.step > 0) {
        const block = this._block(st.block);
        if (!block) { lr.stop = null; continue; }
        const margin = block.stopMargin ?? this.layout.settings.stopMargin ?? 10;
        const v = this.speedCms(loco, lr.eff);
        const room = (Number(block.length) || 0) - margin - lr.pos.cm - this.brakeCm(loco, lr.eff);
        st.at = now + (v > 0 ? Math.max(0, (room / v) * 1000) : 0);
        if (room <= 0) {
          st.done = true;
          st.doneAt = now;
          this._applySpeed(lr.address, 0, lr.fwd, 'auto');
          this.log('ok', `${loco.name}: hamowanie na „${block.name}” (ok. ${Math.round(lr.pos.cm)} cm od wjazdu)`);
          this._afterStop(lr.address);
        }
      }
    }
  }

  // Symulator: lokomotywa, która przejechała cały odcinek, wjeżdża na następny (wg zwrotnic) –
  // dzięki temu kursy i blokadę można wypróbować bez makiety.
  _simMove(lr, loco) {
    if (this.layout.settings.mode !== 'sim' || !this.fake || this.layout.settings.simMove === false) return;
    if (!lr.block || !lr.pos || !(lr.eff > 0) || lr.simJump) return;
    const len = Number(this._block(lr.block)?.length) || 100;
    if (lr.pos.cm < len) return;
    const next = this._nextBlockFor(lr);
    const prev = lr.block;
    if (next) {
      lr.simJump = true;
      try { this.simOccupy(next, true, lr.address); } catch (_) { /* brak wolnych wejść */ }
      setTimeout(() => {
        lr.simJump = false;
        const still = Object.values(this.rt.locos).some((o) => o !== lr && o.block === prev);
        if (!still) { try { this.simOccupy(prev, false); } catch (_) { /* */ } }
      }, 500);
    } else if (lr.pos.cm >= len + 15) {
      this._applySpeed(lr.address, 0, lr.fwd, 'auto');
      this.log('error', `Symulacja: ${loco.name} dojechała do końca toru za „${this._block(prev)?.name}”`);
    }
  }

  // ======================= jazda =======================
  drive(addr, step, fwd) {
    if (step > 0) this._checkAutomationStart(addr);
    else {
      this._stopLocoAutomation(addr, false);
      const lr = this.rt.locos[addr];
      if (lr) this._clearLocoResume(lr);
    }
    this._applySpeed(addr, step, fwd, 'manual');
  }

  _applySpeed(addr, step, fwd, src) {
    const lr = this.rt.locos[addr];
    const loco = this._loco(addr);
    if (!lr || !loco) return;
    step = Math.max(0, Math.min(this.maxStep(loco), Math.round(step || 0)));
    if (this.emergencyStopActive && step > 0) return;
    // ograniczenie prędkości z obrazu semafora (np. Hp2) na odcinku, na którym stoi lokomotywa
    const capStep = this._limitStep(lr, loco);
    if (capStep !== null && step > capStep) {
      if (!lr.limit || lr.limit.block !== lr.block) {
        this.log('info', `${loco.name}: ograniczenie do ${this._limitKmh(lr.block)} km/h (${this._limitName(lr.block)})`);
      }
      lr.limit = { block: lr.block, prev: Math.max(step, lr.limit && lr.limit.block === lr.block ? lr.limit.prev : 0), kmh: this._limitKmh(lr.block) };
      step = capStep;
    } else if (lr.limit && src === 'manual' && step > 0) {
      lr.limit = null; // maszynista sam ustawił prędkość w granicach ograniczenia
    }
    const now = Date.now();
    const dirChanged = fwd !== lr.fwd;
    if (lr.step > 0 && step === 0) lr.lastMoveAt = now;
    lr.step = step;
    lr.fwd = fwd;
    if (src !== 'external') { lr.lastTx = now; this.z21.drive(addr, step, fwd, loco.steps); }
    // zmiana kierunku na odcinku: odległość liczymy teraz od drugiego końca
    // (tylko gdy położenie jest znane z wjazdu – po ręcznym ustawieniu lokomotywy liczymy od miejsca postawienia)
    if (dirChanged && lr.pos && lr.block && lr.pos.known) {
      const len = Number(this._block(lr.block)?.length) || 0;
      lr.pos = { cm: Math.max(0, len - lr.pos.cm), t: now, known: true };
    }
    if (src === 'manual' || src === 'external') {
      const st = lr.stop;
      if (st) {
        if (st.done && step > 0) { lr.stop = null; this.log('info', `${loco.name}: ręczny odjazd (pominięto zatrzymanie)`); }
        else if (!st.done && dirChanged) { this._clearStopTimer(addr); lr.stop = null; }
        else if (!st.done) this._planStop(addr);
      }
      if (dirChanged && step > 0 && !lr.stop && lr.block && this.rt.blocks[lr.block]?.stop && this._stopDirFor(lr.block) !== 'both' && this._stopApplies(lr, lr.block)) {
        this._scheduleStop(addr, lr.block, 'signal');
      }
      if (dirChanged) this._recheckLimit(addr);
    }
    this.emitState();
  }

  _scheduleStop(addr, bid, reason) {
    const lr = this.rt.locos[addr];
    lr.stop = { block: bid, reason, resumeStep: lr.step, resumeFwd: lr.fwd, done: false, at: null };
    this._planStop(addr);
  }

  _planStop(addr) {
    const lr = this.rt.locos[addr];
    const loco = this._loco(addr);
    const st = lr && lr.stop;
    this._clearStopTimer(addr);
    if (!st || st.done) return;
    const block = this._block(st.block);
    if (!block) { lr.stop = null; return; }
    if (lr.step === 0) {
      st.done = true;
      st.doneAt = Date.now();
      this._afterStop(addr);
      return;
    }
    const now = Date.now();
    const eff = lr.eff ?? lr.step;
    const v = this.speedCms(loco, eff);
    const pos = this._pos(lr);
    const brake = this.brakeCm(loco, eff);
    const margin = block.stopMargin ?? this.layout.settings.stopMargin ?? 10;
    const remain = (Number(block.length) || 0) - margin - pos - brake;
    const delay = v > 0 ? Math.max(0, (remain / v) * 1000) : 0;
    st.at = now + delay;
    st.plan = { v: +v.toFixed(1), pos: Math.round(pos), brake: Math.round(brake), remain: Math.round(remain) };
    if (remain < 0) this.log('warn', `${loco.name}: „${block.name}” za krótki na zatrzymanie z tą prędkością (brakuje ${Math.round(-remain)} cm)`);
    else this.log('info', `${loco.name}: hamowanie za ok. ${(delay / 1000).toFixed(1)} s (v=${v.toFixed(1)} cm/s, ${Math.round(pos)} cm od wjazdu, droga ham. ${Math.round(brake)} cm)`);
    // samo zatrzymanie wykonuje _kinTick (sprawdza co 50 ms, uwzględnia zmiany prędkości)
  }

  _afterStop(addr) {
    const lr = this.rt.locos[addr];
    const st = lr.stop;
    if (!st || st.reason !== 'shuttle') return;
    const sh = this._shuttleOf(addr);
    if (!sh) { lr.stop = null; return; }
    const wait = (Number(sh.cfg.wait) || 0) * 1000;
    sh.rt.departAt = Date.now() + wait;
    if (this.timers['sh' + addr]) clearTimeout(this.timers['sh' + addr]);
    this.timers['sh' + addr] = setTimeout(() => {
      delete this.timers['sh' + addr];
      if (!sh.rt.running) return;
      lr.stop = null;
      sh.rt.departAt = null;
      this._applySpeed(addr, Number(sh.cfg.step) || 40, !lr.fwd, 'auto');
      this.log('info', `${this._locoName(addr)}: odjazd (wahadło)`);
    }, wait);
    this.emitState();
  }

  _clearStopTimer(addr) {
    if (this.timers[addr]) { clearTimeout(this.timers[addr]); delete this.timers[addr]; }
  }

  _clearTimers(addr) {
    this._clearStopTimer(addr);
    if (this.timers['sh' + addr]) { clearTimeout(this.timers['sh' + addr]); delete this.timers['sh' + addr]; }
  }

  // ======================= akcesoria i sygnały =======================
  // Semafor z wieloma obrazami (np. dekoder Z21 Signal): każdy obraz = lista poleceń adres + wyjście.
  _hasAspects(a) { return a.type === 'signal' && Array.isArray(a.aspects) && a.aspects.length > 0; }

  _sendAspect(a, idx) {
    const asp = a.aspects[idx];
    if (!asp) return;
    for (const c of asp.cmds || []) this.z21.setTurnout(Number(c.addr), Number(c.out) ? 1 : 0);
    if (!this.rt.aspect) this.rt.aspect = {};
    this.rt.aspect[a.id] = idx;
  }

  // wysyła polecenie dla stanu 0 (stój) / 1 (wolna droga) – zwykły semafor albo z obrazami
  _sendSignalState(a, state) {
    if (this._hasAspects(a)) this._sendAspect(a, state ? Number(a.goAspect ?? 1) : Number(a.stopAspect ?? 0));
    else this.z21.setTurnout(a.address, state ^ (a.invert ? 1 : 0));
  }

  // ---------- ograniczenia prędkości z semaforów ----------
  _limitSignal(bid) {
    if (!bid) return null;
    const a = this.layout.accessories.find((x) => x.block === bid && this._hasAspects(x));
    if (!a) return null;
    const idx = this.rt.aspect ? this.rt.aspect[a.id] : undefined;
    const asp = idx !== undefined ? a.aspects[idx] : null;
    return asp && Number(asp.limitKmh) > 0 ? { a, asp } : null;
  }
  _limitKmh(bid) { const s = this._limitSignal(bid); return s ? Number(s.asp.limitKmh) : 0; }
  _limitName(bid) { const s = this._limitSignal(bid); return s ? `${s.a.name}: ${s.asp.name}` : ''; }

  // najwyższy stopień, przy którym prędkość w skali nie przekracza ograniczenia (null = brak ograniczenia)
  _limitStep(lr, loco) {
    const kmh = this._limitKmh(lr.block);
    if (!kmh) return null;
    const dir = this._stopDirFor(lr.block);
    if (dir !== 'both' && this._towards(lr) && this._towards(lr) !== dir) return null; // ograniczenie dla drugiego kierunku
    for (let s = this.maxStep(loco); s >= 1; s--) if (this.speedCms(loco, s) * 3.132 <= kmh) return s;
    return 1;
  }

  // po wyjeździe z odcinka albo zmianie obrazu: przywróć prędkość sprzed ograniczenia, a nowe ograniczenie nałóż
  _recheckLimit(addr) {
    const lr = this.rt.locos[addr];
    const loco = this._loco(addr);
    if (!lr || !loco) return;
    if (lr.limit && (lr.limit.block !== lr.block || this._limitStep(lr, loco) === null)) {
      const prev = lr.limit.prev;
      lr.limit = null;
      if (lr.step > 0 && prev > lr.step) {
        this.log('info', `${loco.name}: koniec ograniczenia – powrót do stopnia ${prev}`);
        this._applySpeed(addr, prev, lr.fwd, 'auto');
        return;
      }
    }
    const cap = this._limitStep(lr, loco);
    if (cap !== null && lr.step > cap) this._applySpeed(addr, lr.step, lr.fwd, 'auto');
  }

  _recheckLimitsIn(bid) {
    for (const lr of Object.values(this.rt.locos)) if (lr.block === bid || (lr.limit && lr.limit.block === bid)) this._recheckLimit(lr.address);
  }

  // ---------- trasy ----------
  _route(id) { return (this.layout.routes || []).find((r) => r.id === id); }

  setRoute(id) {
    const r = this._route(id);
    if (!r) throw new Error('Nie ma takiej trasy');
    // trasa musi pasować do obecnego planu
    for (const p of r.path || []) {
      const t = this.tileIdx.get(Track.key(p.x, p.y));
      if (!t || !Track.tileRoutes(t)[p.r]) throw new Error(`Trasa „${r.name}” nie pasuje do obecnego planu – utwórz ją ponownie`);
    }
    // odcinki po drodze zajęte przez inny pociąg → szukamy objazdu z A do B
    let path = r.path;
    let detour = false;
    const fromBlock = this.tileIdx.get(Track.key(r.from.x, r.from.y))?.block || null;
    const busy = (t) => t.block && t.block !== fromBlock && t.block !== r.toBlock && this.rt.blocks[t.block]?.occupied;
    const busyOnPath = [...new Set(path.map((p) => this.tileIdx.get(Track.key(p.x, p.y))).filter((t) => t && busy(t)).map((t) => t.block))];
    if (busyOnPath.length) {
      const names = busyOnPath.map((b) => `„${this._block(b)?.name}”`).join(', ');
      const alt = r.noDetour ? null : Track.findPath(this.layout.tiles, this.tileIdx, r.from, r.to, busy, Track.pathEnds(this.tileIdx, r.path));
      if (!alt) throw new Error(`Droga trasy „${r.name}” jest zajęta (${names}) i nie ma wolnego objazdu`);
      path = alt;
      detour = true;
      const via = [...new Set(alt.map((p) => this.tileIdx.get(Track.key(p.x, p.y))?.block).filter((b) => b && b !== fromBlock && b !== r.toBlock))].map((b) => `„${this._block(b)?.name}”`).join(', ');
      this.log('warn', `Trasa „${r.name}”: ${names} zajęty – objazd${via ? ' przez ' + via : ''}`);
    }
    const keys = path.map((p) => Track.key(p.x, p.y));
    const tail = keys.map((k) => this._tailAt(k)).find(Boolean);
    if (tail) throw new Error(`Drogę trasy „${r.name}” chroni ogon składu „${this._locoName(tail.addr)}”`);
    const held = keys.map((k) => this._resvOwner(k)).find(Boolean);
    if (held) throw new Error(`Droga trasy „${r.name}” jest zarezerwowana przez pociąg „${this._train(held)?.name || '?'}”`);
    const { sets, diverging } = Track.pathSettings(this.tileIdx, path);
    for (const x of sets) this._canSetTurnout(x.acc, x.state);
    // konflikt z inną ustawioną trasą (ta sama zwrotnica w innym położeniu)
    for (const [oid, o] of Object.entries(this.rt.routes || {})) {
      if (oid === id || !o) continue;
      const other = this._route(oid);
      if (!other) continue;
      const os = Track.pathSettings(this.tileIdx, o.path || other.path).sets;
      const clash = sets.find((s) => os.some((x) => x.acc === s.acc && x.state !== s.state));
      if (clash) throw new Error(`Konflikt z ustawioną trasą „${other.name}” (${this.layout.accessories.find((a) => a.id === clash.acc)?.name}). Najpierw ją zwolnij.`);
    }
    if (r.toBlock && this.rt.blocks[r.toBlock]?.occupied && !r.allowOccupied) {
      throw new Error(`Tor docelowy „${this._block(r.toBlock)?.name}” jest zajęty`);
    }
    this.rt.routes = this.rt.routes || {};
    // semafor: wybrany w trasie, ale przy objeździe tylko jeśli stoi na nowej drodze (inaczej semafor z objazdu)
    const sigOnPath = path.map((p) => this.tileIdx.get(Track.key(p.x, p.y))).filter((t) => t && t.type === 'signal' && t.acc).map((t) => t.acc);
    let sigId = r.signal || null;
    if (detour && sigId) {
      const onOld = r.path.some((p) => { const t = this.tileIdx.get(Track.key(p.x, p.y)); return t && t.acc === sigId; });
      if (onOld && !sigOnPath.includes(sigId)) sigId = sigOnPath[0] || null;
    }
    this.rt.routes[id] = { active: true, setAt: Date.now(), diverging, detour, path, signal: sigId };
    this._setRouteTurnouts(sets);
    const sig = sigId && this.layout.accessories.find((a) => a.id === sigId);
    if (sig) {
      if (this._hasAspects(sig)) {
        let idx = sig.id === r.signal ? r.aspect : 'auto';
        if (idx === undefined || idx === null || idx === 'auto') {
          const slow = sig.aspects.findIndex((x) => x.look === 'slow' || /hp ?2|ogranicz/i.test(x.name || ''));
          idx = diverging && slow >= 0 ? slow : Number(sig.goAspect ?? 1);
        }
        this.setAspect(sig.id, Number(idx));
      } else this.setAcc(sig.id, 1);
    }
    this.log('ok', `Trasa „${r.name}” ustawiona${detour ? ' (objazd)' : ''}${sig ? ` – ${sig.name}: ${diverging ? 'jazda przez rozjazd w bok' : 'jazda'}` : ''}`);
    this.emitState();
  }

  releaseRoute(id, why) {
    const r = this._route(id);
    if (!this.rt.routes || !this.rt.routes[id]) return;
    const act = this.rt.routes[id];
    delete this.rt.routes[id];
    const sigId = act.signal !== undefined ? act.signal : r && r.signal;
    const sig = sigId && this.layout.accessories.find((a) => a.id === sigId);
    if (sig && r.signalBack !== false) {
      if (this._hasAspects(sig)) this.setAspect(sig.id, Number(sig.stopAspect ?? 0));
      else this.setAcc(sig.id, 0);
    }
    this.log('info', `Trasa „${r ? r.name : id}” zwolniona${why ? ' (' + why + ')' : ''}`);
    this.emitState();
  }

  // ręczne przestawienie zwrotnicy z ustawionej trasy zwalnia tę trasę
  _routeAccChanged(accId, state) {
    if (this._routeSetting || !this.rt.routes) return;
    for (const id of Object.keys(this.rt.routes)) {
      const r = this._route(id);
      if (!r) continue;
      const s = Track.pathSettings(this.tileIdx, this.rt.routes[id].path || r.path).sets.find((x) => x.acc === accId);
      if (s && s.state !== state) this.releaseRoute(id, 'przestawiono zwrotnicę');
    }
  }

  setAspect(id, idx) {
    const a = this.layout.accessories.find((x) => x.id === id);
    if (!a || !this._hasAspects(a)) throw new Error('Ten semafor nie ma zdefiniowanych obrazów');
    idx = Number(idx);
    this._sendAspect(a, idx);
    const state = idx === Number(a.stopAspect ?? 0) ? 0 : 1; // każdy obraz poza „stój” = jazda dozwolona
    this.rt.acc[id] = state;
    if (a.block) this._setBlockStop(a.block, state === 0, true);
    this.log('info', `${a.name}: ${a.aspects[idx]?.name || 'obraz ' + idx}`);
    if (a.block) this._recheckLimitsIn(a.block);
    this.emitState();
  }

  _canSetTurnout(id, state, trainId) {
    for (const t of this.layout.tiles) {
      if (t.acc !== id && t.acc2 !== id) continue;
      const key = Track.key(t.x, t.y);
      const tail = this._tailAt(key);
      const owner = this._resvOwner(key);
      if (tail || (owner && owner !== trainId)) {
        if (this.rt.acc[id] === state) return false; // wystarczy zachować położenie, bez wysyłania impulsu
        const reason = tail ? `ogon składu „${this._locoName(tail.addr)}”` : `pociąg „${this._train(owner)?.name || owner}”`;
        throw new Error(`Zwrotnicę chroni ${reason}`);
      }
    }
    return true;
  }

  _setRouteTurnouts(sets, trainId) {
    this._routeSetting = true;
    try { for (const s of sets) this.setAcc(s.acc, s.state, trainId); }
    finally { this._routeSetting = false; }
  }

  setAcc(id, state, trainId) {
    const a = this.layout.accessories.find((x) => x.id === id);
    if (!a) throw new Error('Nie ma takiego akcesorium');
    state = state ? 1 : 0;
    if (a.type === 'turnout' && !this._canSetTurnout(id, state, trainId)) return;
    this.rt.acc[id] = state;
    if (a.type === 'turnout') this._routeAccChanged(id, state);
    if (a.type === 'signal') this._sendSignalState(a, state);
    else this.z21.setTurnout(a.address, state ^ (a.invert ? 1 : 0));
    if (a.type === 'signal' && a.block) this._setBlockStop(a.block, state === 0, true);
    this.emitState();
  }

  setBlockStop(bid, stop) { this._setBlockStop(bid, stop, false); }

  _setBlockStop(bid, stop, fromSignal) {
    const rb = this.rt.blocks[bid];
    const block = this._block(bid);
    if (!rb || !block) return;
    if (rb.stop === stop) return;
    rb.stop = stop;
    if (!fromSignal) {
      const sig = this.layout.accessories.find((a) => a.type === 'signal' && a.block === bid);
      if (sig) {
        this.rt.acc[sig.id] = stop ? 0 : 1;
        this._sendSignalState(sig, stop ? 0 : 1);
      }
    }
    this.log('info', `${block.name}: ${stop ? 'STOP' : 'wolna droga'}`);
    for (const lr of Object.values(this.rt.locos)) {
      if (stop) {
        if (lr.block === bid && lr.step > 0 && !lr.stop && this._stopApplies(lr, bid)) this._scheduleStop(lr.address, bid, 'signal');
      } else if (lr.stop && lr.stop.block === bid && lr.stop.reason === 'signal') {
        this._clearStopTimer(lr.address);
        const st = lr.stop;
        lr.stop = null;
        if (st.done && block.autoResume !== false && st.resumeStep > 0) {
          this._applySpeed(lr.address, st.resumeStep, st.resumeFwd, 'auto');
          this.log('info', `${this._locoName(lr.address)}: odjazd po zwolnieniu sygnału`);
        }
      }
    }
    this.emitState();
  }

  // ======================= wahadło =======================
  _shuttleOf(addr) {
    for (const cfg of this.layout.automations) {
      const r = this.rt.shuttles[cfg.id];
      if (r && r.running && r.loco === Number(addr)) return { cfg, rt: r };
    }
    return null;
  }

  startShuttle(id) {
    const cfg = this.layout.automations.find((a) => a.id === id);
    if (!cfg) throw new Error('Nie ma takiej automatyki');
    const addr = Number(cfg.loco);
    const lr = this.rt.locos[addr];
    if (!lr) throw new Error('Wybierz lokomotywę');
    this._checkAutomationStart(addr);
    if (!cfg.blockA || !cfg.blockB) throw new Error('Wybierz odcinki A i B');
    if (lr.block !== cfg.blockA && lr.block !== cfg.blockB) {
      throw new Error(`Lokomotywa musi stać na odcinku A albo B (teraz: ${this._block(lr.block)?.name || 'nieznane położenie'}). Ustaw ją na pulpicie.`);
    }
    this._clearTimers(addr);
    lr.stop = null;
    this.rt.shuttles[id] = { running: true, loco: addr, from: lr.block, departAt: null };
    const toB = lr.block === cfg.blockA;
    const fwd = toB ? cfg.dirToB !== false : cfg.dirToB === false;
    this._applySpeed(addr, Number(cfg.step) || 40, fwd, 'auto');
    this.log('ok', `Start: ${cfg.name}`);
  }

  stopShuttle(id, halt = true) {
    const cfg = this.layout.automations.find((a) => a.id === id);
    const r = this.rt.shuttles[id];
    if (!r?.running) return;
    r.running = false;
    const addr = r.loco;
    this._clearTimers(addr);
    const lr = this.rt.locos[addr];
    if (lr) {
      if (lr.stop && lr.stop.reason === 'shuttle') lr.stop = null;
      if (halt && lr.step > 0) this._applySpeed(addr, 0, lr.fwd, 'auto');
    }
    this.log('info', `Stop: ${cfg?.name || id}`);
    this.emitState();
  }

  // ======================= kalibracja =======================
  startCalib({ loco, block, step, mode }) {
    const addr = Number(loco);
    const lo = this._loco(addr);
    const b = this._block(block);
    if (!lo || !b) throw new Error('Wybierz lokomotywę i odcinek pomiarowy');
    this._checkAutomationStart(addr);
    if (this.rt.calib) throw new Error('Kalibracja już trwa');
    if (mode !== 'brake' && !(Number(b.length) > 0)) throw new Error('Podaj długość odcinka pomiarowego');
    const st = Math.max(1, Math.min(this.maxStep(lo), Number(step) || Math.round(this.maxStep(lo) / 3)));
    this.rt.calib = { loco: addr, block, step: st, mode: mode || 'speed', phase: 'wait', results: [] };
    const lr = this.rt.locos[addr];
    this._applySpeed(addr, this.rt.calib.step, lr.fwd, 'auto');
    this.log('info', `Kalibracja ${lo.name}: stopień ${this.rt.calib.step}, odcinek „${b.name}”`);
    this.emitState();
  }

  stopCalib(halt) {
    const c = this.rt.calib;
    this.rt.calib = null;
    if (c && halt) this._applySpeed(c.loco, 0, this.rt.locos[c.loco].fwd, 'auto');
    this.emitState();
  }

  _calibOnEnter(addr, bid, t) {
    const c = this.rt.calib;
    if (!c || c.loco !== addr) return;
    const loco = this._loco(addr);
    if (c.mode === 'brake') {
      if (bid === c.block) {
        this._applySpeed(addr, 0, this.rt.locos[addr].fwd, 'auto');
        c.phase = 'measure';
        this.log('info', 'Test hamowania: zmierz odległość od początku odcinka do czoła lokomotywy');
      }
      return;
    }
    if (bid === c.block) {
      const lr = this.rt.locos[addr];
      // pomiar ma sens tylko przy stałej prędkości (dekoder mógł jeszcze przyspieszać – CV3)
      if ((lr.eff ?? lr.step) < c.step - 0.5 || lr.step !== c.step) {
        c.phase = 'wait';
        this.log('warn', `Pomiar ${loco.name}: lokomotywa jeszcze przyspiesza – ten przejazd pomijam. Ruszaj dalej od odcinka pomiarowego.`);
        return;
      }
      c.phase = 'timing';
      c.t0 = t;
    } else if (c.phase === 'timing') {
      // sposób 1: od wjazdu na odcinek pomiarowy do wjazdu na następny odcinek z czujnikiem
      this._calibRecord((t - c.t0) / 1000, Number(this._block(c.block).length), 'do następnego odcinka');
    }
  }

  // sposób 2: od wjazdu na odcinek do jego zwolnienia (gdy za odcinkiem nie ma czujnika).
  // Lokomotywa przejeżdża wtedy długość odcinka + swoją „długość wykrywaną” (od pierwszego do ostatniego zasilanego koła).
  _calibOnFree(bid, t) {
    const c = this.rt.calib;
    if (!c || c.mode !== 'speed' || c.phase !== 'timing' || bid !== c.block) return;
    const loco = this._loco(c.loco);
    const det = Number(loco.detLen) || 0;
    if (!det) {
      c.phase = 'wait';
      this.log('error', `Pomiar ${loco.name}: wpisz „długość wykrywaną” lokomotywy (zakładka Lokomotywy → Kalibracja) – bez niej nie da się policzyć prędkości przy wyjeździe z odcinka`);
      this.emitState();
      return;
    }
    const delay = Number(this.layout.settings.sensorOffDelayMs) || 0;
    this._calibRecord((t - c.t0 - delay) / 1000, Number(this._block(c.block).length) + det, 'wjazd → zwolnienie odcinka');
  }

  _calibRecord(dt, dist, how) {
    const c = this.rt.calib;
    const loco = this._loco(c.loco);
    c.phase = 'wait';
    if (!(dt > 0.2)) { this.log('warn', `Pomiar ${loco.name}: zbyt krótki czas – pomijam`); return; }
    const cms = dist / dt;
    c.results.push(+cms.toFixed(2));
    const avg = c.results.reduce((a, b) => a + b, 0) / c.results.length;
    const table = (loco.speedTable || []).filter((p) => p.step !== c.step);
    table.push({ step: c.step, cms: +avg.toFixed(2) });
    table.sort((a, b) => a.step - b.step);
    this._patch('locos', loco.id, 'speedTable', table);
    this.log('ok', `Pomiar ${loco.name}: stopień ${c.step} = ${cms.toFixed(1)} cm/s, ${dist} cm w ${dt.toFixed(2)} s (${how}); średnia ${avg.toFixed(1)} z ${c.results.length}`);
    this.emitState();
  }

  saveBrake(cm) {
    const c = this.rt.calib;
    if (!c || c.mode !== 'brake') throw new Error('Brak aktywnego testu hamowania');
    const loco = this._loco(c.loco);
    const table = (loco.brakeTable || []).filter((p) => p.step !== c.step);
    table.push({ step: c.step, cm: Number(cm), cv4: Number(loco.cv4) || 0 });
    table.sort((a, b) => a.step - b.step);
    this._patch('locos', loco.id, 'brakeTable', table);
    c.phase = 'wait';
    this.log('ok', `Droga hamowania ${loco.name}: stopień ${c.step} = ${cm} cm`);
    this.emitState();
  }

  // ======================= symulacja =======================
  simOccupy(bid, occ, locoAddr) {
    if (this.layout.settings.mode !== 'sim' || !this.fake) throw new Error('Dostępne tylko w trybie symulacji');
    const b = this._block(bid);
    if (!b) throw new Error('Nie ma takiego odcinka');
    let key = b.sensor || this.simSensors[bid];
    if (!key) {
      const used = new Set([...this.layout.blocks.map((x) => x.sensor), ...Object.values(this.simSensors)]);
      for (const d of FakeZ21.detectors()) {
        for (let p = 0; p < 8 && !key; p++) {
          const k = `can:${hex4(d.nid)}:${p}`;
          if (!used.has(k)) key = k;
        }
      }
      if (!key) throw new Error('Brak wolnych wejść w symulatorze');
      this.simSensors[bid] = key;
      this.sensorIndex[key] = bid;
    }
    const m = /^can:([0-9a-f]{4}):(\d+)$/.exec(key);
    if (m) this.fake.setOccupancy(parseInt(m[1], 16), Number(m[2]), occ, Number(locoAddr) || 0);
    else { this._sensorObj(key, { label: key }); this._sensor(key, occ); }
  }

  // ======================= polecenia z interfejsu =======================
  _checkEmergencyStop() {
    if (this.emergencyStopActive) throw new Error('Zatrzymanie awaryjne. Wznów zasilanie toru, aby jechać.');
  }

  _setScheduleOn(on) {
    if (on) this._checkEmergencyStop();
    if (on === (this.layout.settings.scheduleOn !== false)) return;
    this.layout.settings.scheduleOn = on;
    this.layout._rev++;
    this.store.save(this.layout);
    this.emit('layout', { rev: this.layout._rev });
    this.log('info', `Harmonogram ${on ? 'włączony' : 'wstrzymany'}`);
    this.emitState();
  }

  _clearLocoResume(lr) {
    this._clearTimers(lr.address);
    lr.stop = null;
    lr.scenStop = null;
    lr.limit = null;
  }

  _emergencyStop(send) {
    this.emergencyStopActive = true;
    this.resumeRequested = false;
    if (send) this.z21.emergencyStop();
    for (const id of Object.keys(this.rt.sched || {})) this.stopSchedule(id, false);
    for (const owner of this._runningAutomations()) {
      if (owner.stop) owner.stop.call(this, owner.id, false);
      else this.stopCalib(false);
    }
    for (const lr of Object.values(this.rt.locos)) {
      this._clearLocoResume(lr);
      if (lr.step > 0) lr.lastMoveAt = Date.now();
      if (lr.pos) lr.pos = { ...lr.pos, cm: this._pos(lr), t: Date.now(), v: 0 };
      lr.step = 0;
      lr.eff = 0;
    }
    this.log('warn', 'Zatrzymanie awaryjne');
    this._writeRuntime();
    this._setScheduleOn(false);
    this.emitState();
  }

  async command(c) {
    const addr = Number(c.addr);
    switch (c.cmd) {
      case 'power':
        this.resumeRequested = this.emergencyStopActive && !!c.on;
        this.z21.setPower(!!c.on);
        return {};
      case 'estop': this._emergencyStop(true); return {};
      case 'drive': this.drive(addr, Number(c.step), !!c.fwd); return {};
      case 'loco_estop': {
        const lr = this.rt.locos[addr];
        if (lr) {
          this.z21.locoEmergencyStop(addr, lr.fwd, this._loco(addr).steps);
          this._stopLocoAutomation(addr, false);
          this._clearLocoResume(lr);
          lr.eff = 0;
          this._applySpeed(addr, 0, lr.fwd, 'manual');
        }
        return {};
      }
      case 'fn': {
        const lr = this.rt.locos[addr];
        const on = c.on === undefined ? !(lr && lr.fn[c.fn]) : !!c.on;
        if (lr) lr.fn[c.fn] = on;
        this.z21.setFunction(addr, Number(c.fn), on);
        this.emitState();
        return {};
      }
      case 'acc': this.setAcc(c.id, c.state); return {};
      case 'aspect': this.setAspect(c.id, c.idx); return {};
      case 'route_set': this.setRoute(c.id); return {};
      case 'scen_start': this.startScenario(c.id); return {};
      case 'sched_start': this.startSchedule(c.id, 'ręcznie'); return {};
      case 'sched_stop': this.stopSchedule(c.id, true); return {};
      case 'sched_master': this._setScheduleOn(!!c.on); return {};
      case 'scen_stop': this.stopScenario(c.id, c.halt !== false); return {};
      case 'train_start': this.startTrain(c.id); return {};
      case 'train_stop': this.stopTrain(c.id, c.halt !== false); return {};
      case 'route_release': this.releaseRoute(c.id, 'ręcznie'); return {};
      case 'set_orient': this.setOrient(addr, c.block, c.towards === 'A' ? 'A' : 'B'); return {};
      case 'acc_raw': {
        const address = Number(c.address);
        for (const a of this.layout.accessories) {
          if (a.type === 'turnout' && Number(a.address) === address) this._canSetTurnout(a.id);
        }
        this.z21.setTurnout(address, Number(c.out) ? 1 : 0);
        return {};
      }
      case 'block_stop': this.setBlockStop(c.block, !!c.stop); return {};
      case 'set_loco_block': {
        const lr = this.rt.locos[addr];
        if (!lr) throw new Error('Nie ma takiej lokomotywy');
        this._clearStopTimer(addr);
        lr.stop = null;
        lr.prevBlock = lr.block;
        lr.block = c.block || null;
        lr.lastBlock = null;
        if (!lr.orient || lr.orient.block !== c.block) lr.orient = null;
        lr.enteredAt = Date.now();
        lr.enterSrc = 'ręcznie';
        lr.pos = { cm: Number(c.pos) || 0, t: Date.now(), v: this.speedCms(this._loco(addr), lr.step) };
        this.log('info', `${this._locoName(addr)} ustawiona na „${this._block(c.block)?.name || '—'}”`);
        this.emitState();
        return {};
      }
      case 'sim_occupy': this.simOccupy(c.block, !!c.occupied, c.loco); return {};
      case 'learn':
        this.rt.learn = c.block ? { block: c.block, t: Date.now() } : null;
        this.emitState();
        return {};
      case 'cv_read': return { value: await this.z21.cv('read', Number(c.cv)) };
      case 'cv_write': return { value: await this.z21.cv('write', Number(c.cv), Number(c.value)) };
      case 'pom_write': return { value: await this.z21.cv('pomWrite', Number(c.cv), Number(c.value), addr) };
      case 'pom_read': return { value: await this.z21.cv('pomRead', Number(c.cv), 0, addr) };
      case 'calib_start': this.startCalib(c); return {};
      case 'calib_stop': this.stopCalib(!!c.halt); return {};
      case 'calib_brake': this.saveBrake(c.cm); return {};
      case 'shuttle_start': this.startShuttle(c.id); return {};
      case 'shuttle_stop': this.stopShuttle(c.id, true); return {};
      case 'reconnect': this.applyConnection(); return {};
      case 'query_detectors': this.z21.queryDetectors(this._knownNids()); return {};
      case 'log_clear': this.logBuf = []; this.emitState(); return {};
      default: throw new Error('Nieznane polecenie: ' + c.cmd);
    }
  }

  // ======================= pomocnicze =======================
  _block(id) { return this.layout.blocks.find((b) => b.id === id); }
  _loco(addr) { return this.layout.locos.find((l) => l.address === Number(addr)); }
  _locoName(addr) { return this._loco(addr)?.name || `Lok ${addr}`; }

  log(level, msg) {
    const e = { t: Date.now(), level, msg };
    this.logBuf.push(e);
    if (this.logBuf.length > 300) this.logBuf.splice(0, this.logBuf.length - 300);
    const ts = new Date(e.t).toLocaleTimeString('pl-PL');
    console.log(`[${ts}] ${level.toUpperCase().padEnd(5)} ${msg}`);
    this.emitState();
  }

  emitState() {
    this._saveRuntime();
    if (this._stTimer) return;
    this._stTimer = setTimeout(() => {
      this._stTimer = null;
      this.emit('state', this.snapshot());
    }, 60);
  }

  snapshot() {
    const now = Date.now();
    const locos = {};
    for (const [a, lr] of Object.entries(this.rt.locos)) {
      const loco = this._loco(a);
      locos[a] = {
        ...lr,
        posCm: lr.block ? Math.round(Math.max(0, Math.min(Number(this._block(lr.block)?.length) || Infinity, this._pos(lr)))) : null,
        eff: lr.eff !== undefined ? +lr.eff.toFixed(1) : lr.step,
        towards: this._towards(lr),
        cms: loco ? +this.speedCms(loco, lr.eff ?? lr.step).toFixed(1) : 0,
      };
    }
    const shuttles = {};
    for (const [id, r] of Object.entries(this.rt.shuttles)) shuttles[id] = r;
    const s = this.layout.settings;
    return {
      t: now,
      conn: { mode: s.mode, host: s.host, online: this.z21.online, info: this.z21.info, track: { ...this.z21.track, estop: this.emergencyStopActive }, sys: this.z21.sys, detMsgs: this.detMsgs, lastDetAt: this.lastDetAt },
      missingSensors: this._missingSensors(),
      blockAxis: Object.fromEntries(Object.entries(this.ends || {}).map(([k, v]) => [k, v.axis])),
      blocks: this.rt.blocks,
      locos,
      acc: this.rt.acc,
      aspect: this.rt.aspect || {},
      routes: this.rt.routes || {},
      sched: Object.fromEntries((this.layout.schedules || []).map((s) => { const r = (this.rt.sched || {})[s.id] || {}; return [s.id, { running: !!r.running, item: r.item, text: r.text, until: r.until, error: r.error, rounds: r.rounds, next: s.enabled ? this._nextStart(s) : null }]; })),
      scheduleOn: this.layout.settings.scheduleOn !== false,
      trains: Object.fromEntries(Object.entries(this.rt.trains || {}).map(([k, v]) => [k, { running: v.running, text: v.text, stop: v.stop, round: v.round, target: v.target, until: v.until, error: v.error, path: v.path }])),
      scen: Object.fromEntries(Object.entries(this.rt.scen || {}).map(([k, v]) => [k, { running: v.running, step: v.step, text: v.text, until: v.until, loops: v.loops, error: v.error }])),
      sensors: this.rt.sensors,
      simSensors: this.simSensors,
      shuttles,
      calib: this.rt.calib,
      learn: this.rt.learn,
      graph: this.graph,
      log: this.logBuf.slice(-150),
    };
  }
}

module.exports = { Engine };
