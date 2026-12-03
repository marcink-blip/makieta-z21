'use strict';
// Klient protokołu Roco/Fleischmann "Z21 LAN Protocol" (UDP, port 21105).
// Pakiet: DataLen (2B LE) | Header (2B LE) | Data.

const dgram = require('dgram');
const EventEmitter = require('events');

const HW_TYPES = {
  0x200: 'Z21 (czarna, 2012)',
  0x201: 'Z21 (czarna, 2013+)',
  0x202: 'SmartRail',
  0x203: 'z21 (biała)',
  0x204: 'z21start',
  0x205: 'Z21 Single Booster',
  0x206: 'Z21 Dual Booster',
  0x211: 'Z21 XL Series',
  0x212: 'Z21 XL Booster',
  0x301: 'Z21 Switch Decoder',
  0x302: 'Z21 Signal Decoder',
};

// Subskrypcje: jazda i akcesoria | R-BUS | RailCom (subskr. loko) | stan systemu | detektory CAN
const BROADCAST_FLAGS = 0x00000001 | 0x00000002 | 0x00000004 | 0x00000100 | 0x00080000;

const xorOf = (bytes) => bytes.reduce((a, b) => a ^ b, 0);
const bcd = (n) => ((n >> 4) & 0xf) * 10 + (n & 0xf);

function locoAddrBytes(addr) {
  const msb = (addr >> 8) & 0x3f;
  return [addr >= 128 ? msb | 0xc0 : msb, addr & 0xff];
}

function encodeSpeed(step, steps) {
  if (!step) return 0;
  if (steps === 14) return Math.min(step, 14) + 1;
  if (steps === 28) {
    const s = Math.min(step, 28) + 3;
    return ((s & 1) << 4) | (s >> 1);
  }
  return Math.min(step, 126) + 1;
}

function decodeSpeed(raw, code) {
  raw &= 0x7f;
  if (code === 0) { const s = raw & 0x0f; return s <= 1 ? 0 : s - 1; }
  if (code === 2) { const s = ((raw & 0x0f) << 1) | ((raw >> 4) & 1); return s <= 3 ? 0 : s - 3; }
  return raw <= 1 ? 0 : raw - 1;
}

class Z21 extends EventEmitter {
  constructor() {
    super();
    this.sock = null;
    this.timer = null;
    this.host = null;
    this.port = 21105;
    this.online = false;
    this.lastRx = 0;
    this.lastHello = 0;
    this.info = {};
    this.track = { power: null, estop: false, short: false, prog: false };
    this.sys = null;
    this.cvQueue = Promise.resolve();
    this.cvWaiter = null;
  }

  // ---------- połączenie ----------
  connect(host, port = 21105) {
    this.disconnect();
    this.host = host;
    this.port = port;
    const sock = dgram.createSocket('udp4');
    this.sock = sock;
    sock.on('message', (msg) => this._onDatagram(msg));
    sock.on('error', (e) => this.emit('log', 'error', 'Błąd UDP: ' + e.message));
    sock.bind(0, () => this._hello());
    this.timer = setInterval(() => this._tick(), 2000);
  }

  disconnect() {
    clearInterval(this.timer);
    this.timer = null;
    if (this.sock) {
      const s = this.sock;
      try { this._sendOn(s, 0x30); } catch (_) { /* ignoruj */ }
      this.sock = null;
      setTimeout(() => { try { s.close(); } catch (_) { /* ignoruj */ } }, 100);
    }
    this._setOnline(false);
  }

  _hello() {
    if (!this.sock) return;
    this.lastHello = Date.now();
    this.setBroadcastFlags(BROADCAST_FLAGS);
    this._send(0x10);            // LAN_GET_SERIAL_NUMBER
    this._send(0x1a);            // LAN_GET_HWINFO
    this._x([0xf1, 0x0a]);       // LAN_X_GET_FIRMWARE_VERSION
    this._x([0x21, 0x24]);       // LAN_X_GET_STATUS
    this._send(0x85);            // LAN_SYSTEMSTATE_GETDATA
    this.queryDetectors();
  }

  _tick() {
    if (!this.sock) return;
    const now = Date.now();
    if (this.online && now - this.lastRx > 7000) this._setOnline(false);
    if (!this.online) {
      if (now - this.lastHello > 3500) this._hello();
      return;
    }
    this._send(0x85); // utrzymanie połączenia + prądy/napięcia
  }

  _setOnline(v) {
    if (this.online === v) return;
    this.online = v;
    this.emit('online', v);
  }

  // ---------- wysyłanie ----------
  _sendOn(sock, header, data = []) {
    const d = Buffer.from(data);
    const b = Buffer.alloc(4 + d.length);
    b.writeUInt16LE(4 + d.length, 0);
    b.writeUInt16LE(header, 2);
    d.copy(b, 4);
    sock.send(b, this.port, this.host);
  }

  _send(header, data) {
    if (!this.sock) return;
    this._sendOn(this.sock, header, data);
  }

  _x(bytes) {
    this._send(0x40, [...bytes, xorOf(bytes)]);
  }

  setBroadcastFlags(flags) {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(flags >>> 0, 0);
    this._send(0x50, [...b]);
  }

  // ---------- polecenia ----------
  setPower(on) { this._x(on ? [0x21, 0x81] : [0x21, 0x80]); }
  emergencyStop() { this._x([0x80]); }

  getLocoInfo(addr) { this._x([0xe3, 0xf0, ...locoAddrBytes(addr)]); }

  drive(addr, step, forward, steps = 128) {
    const code = steps === 14 ? 0x10 : steps === 28 ? 0x12 : 0x13;
    const raw = encodeSpeed(step, steps) | (forward ? 0x80 : 0);
    this._x([0xe4, code, ...locoAddrBytes(addr), raw]);
  }

  locoEmergencyStop(addr, forward, steps = 128) {
    const code = steps === 14 ? 0x10 : steps === 28 ? 0x12 : 0x13;
    this._x([0xe4, code, ...locoAddrBytes(addr), 0x01 | (forward ? 0x80 : 0)]);
  }

  setFunction(addr, fn, on) {
    const tt = on === 'toggle' ? 2 : on ? 1 : 0;
    this._x([0xe4, 0xf8, ...locoAddrBytes(addr), (tt << 6) | (fn & 0x3f)]);
  }

  // Adres akcesorium jak w aplikacji Z21 (od 1). out: 0 = wyjście 1, 1 = wyjście 2.
  // Polecenia zwrotnic idą po kolei: włącz wyjście → impuls → wyłącz → krótka przerwa.
  // Flaga Q=1 każe centralce kolejkować polecenia zamiast przerywać trwające przełączanie
  // (ważne przy rozjazdach z dwoma napędami, przełączanych jeden po drugim).
  setTurnout(addr, out, pulseMs) {
    const f = Math.max(0, addr - 1);
    const msb = (f >> 8) & 0xff;
    const lsb = f & 0xff;
    const pulse = Math.max(50, Number(pulseMs ?? this.accPulseMs ?? 200));
    const q = this.accQueue !== false ? 0x20 : 0;
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    this.accChain = (this.accChain || Promise.resolve()).then(async () => {
      this._x([0x53, msb, lsb, 0x80 | q | 0x08 | (out & 1)]);
      await wait(pulse);
      this._x([0x53, msb, lsb, 0x80 | q | (out & 1)]);
      await wait(this.accGapMs ?? 80);
    }).catch(() => {});
    return this.accChain;
  }

  getTurnoutInfo(addr) {
    const f = Math.max(0, addr - 1);
    this._x([0x43, (f >> 8) & 0xff, f & 0xff]);
  }

  // Zapytanie o stan detektorów CAN: wszystkie moduły (NId 0xD000) oraz – dla pewności – każdy znany moduł z osobna.
  queryDetectors(nids = []) {
    this._send(0xc4, [0x00, 0x00, 0xd0]);
    for (const n of nids) this._send(0xc4, [0x00, n & 0xff, (n >> 8) & 0xff]);
  }
  queryRbus(group) { this._send(0x81, [group & 1]); }

  // Programowanie CV. op: read | write (tor programowy), pomWrite | pomRead (tor główny)
  cv(op, cv, value, addr) {
    const run = () => new Promise((resolve, reject) => {
      const c = cv - 1;
      const msb = (c >> 8) & 0xff;
      const lsb = c & 0xff;
      if (op === 'pomWrite') {
        this._x([0xe6, 0x30, ...locoAddrBytes(addr), 0xec | ((c >> 8) & 3), lsb, value & 0xff]);
        return setTimeout(() => resolve(value), 200);
      }
      const timer = setTimeout(() => { this.cvWaiter = null; reject(new Error('Brak odpowiedzi z centralki/dekodera')); }, 15000);
      this.cvWaiter = {
        cv,
        resolve: (v) => { clearTimeout(timer); this.cvWaiter = null; resolve(v); },
        reject: (e) => { clearTimeout(timer); this.cvWaiter = null; reject(e); },
      };
      if (op === 'read') this._x([0x23, 0x11, msb, lsb]);
      else if (op === 'write') this._x([0x24, 0x12, msb, lsb, value & 0xff]);
      else if (op === 'pomRead') this._x([0xe6, 0x30, ...locoAddrBytes(addr), 0xe4 | ((c >> 8) & 3), lsb, 0]);
      else this.cvWaiter.reject(new Error('Nieznana operacja CV'));
    });
    const p = this.cvQueue.then(run);
    this.cvQueue = p.catch(() => {});
    return p;
  }

  // ---------- odbiór ----------
  _onDatagram(buf) {
    this.lastRx = Date.now();
    if (!this.online) this._setOnline(true);
    let off = 0;
    while (off + 4 <= buf.length) {
      const len = buf.readUInt16LE(off);
      if (len < 4 || off + len > buf.length) break;
      try { this._onPacket(buf.subarray(off, off + len)); }
      catch (e) { this.emit('log', 'error', 'Błąd dekodowania pakietu: ' + e.message); }
      off += len;
    }
  }

  _onPacket(p) {
    const header = p.readUInt16LE(2);
    switch (header) {
      case 0x10:
        this.info.serial = p.readUInt32LE(4);
        this.emit('info', this.info);
        break;
      case 0x1a: {
        const hw = p.readUInt32LE(4);
        const fw = p.readUInt32LE(8);
        this.info.hwType = hw;
        this.info.hwName = HW_TYPES[hw] || '0x' + hw.toString(16);
        this.info.fw = `${bcd((fw >> 8) & 0xff)}.${String(bcd(fw & 0xff)).padStart(2, '0')}`;
        this.emit('info', this.info);
        break;
      }
      case 0x84: {
        const st = p[16];
        this.sys = {
          mainCurrent: p.readInt16LE(4),
          progCurrent: p.readInt16LE(6),
          filteredMainCurrent: p.readInt16LE(8),
          temperature: p.readInt16LE(10),
          supplyVoltage: p.readUInt16LE(12),
          vccVoltage: p.readUInt16LE(14),
          centralState: st,
          centralStateEx: p[17],
        };
        this._applyCentralState(st);
        this.emit('sys', this.sys);
        break;
      }
      case 0x40:
        this._onX(p);
        break;
      case 0x80: // LAN_RMBUS_DATACHANGED
        this.emit('rbus', { group: p[4], bytes: [...p.subarray(5, 15)] });
        break;
      case 0xc4: // LAN_CAN_DETECTOR
        if (p.length >= 14) {
          this.emit('detector', {
            nid: p.readUInt16LE(4),
            addr: p.readUInt16LE(6),
            port: p[8],
            type: p[9],
            v1: p.readUInt16LE(10),
            v2: p.readUInt16LE(12),
          });
        }
        break;
      default:
        break;
    }
  }

  _applyCentralState(st) {
    const t = {
      power: !(st & 0x02),
      estop: !!(st & 0x01),
      short: !!(st & 0x04),
      prog: !!(st & 0x20),
    };
    const changed = Object.keys(t).some((k) => t[k] !== this.track[k]);
    this.track = t;
    if (changed) this.emit('track', this.track);
  }

  _setTrack(patch) {
    Object.assign(this.track, patch);
    this.emit('track', this.track);
  }

  _onX(p) {
    const xh = p[4];
    if (xh === 0x61) {
      const d = p[5];
      if (d === 0x00) this._setTrack({ power: false });
      else if (d === 0x01) this._setTrack({ power: true, estop: false, short: false, prog: false });
      else if (d === 0x02) this._setTrack({ prog: true });
      else if (d === 0x08) { this._setTrack({ short: true, power: false }); this.emit('log', 'error', 'ZWARCIE na torze!'); }
      else if (d === 0x12) this.cvWaiter && this.cvWaiter.reject(new Error('Zwarcie na torze programowym'));
      else if (d === 0x13) this.cvWaiter && this.cvWaiter.reject(new Error('Brak potwierdzenia od dekodera (sprawdź tor programowy)'));
      else if (d === 0x82) this.emit('log', 'warn', 'Centralka: nieznane polecenie');
    } else if (xh === 0x81 && p[5] === 0x00) {
      this._setTrack({ estop: true });
    } else if (xh === 0x62 && p[5] === 0x22) {
      this._applyCentralState(p[6]);
    } else if (xh === 0x64 && p[5] === 0x14) {
      const cv = ((p[6] << 8) | p[7]) + 1;
      const value = p[8];
      this.emit('cv', { cv, value });
      if (this.cvWaiter) this.cvWaiter.resolve(value);
    } else if (xh === 0xef) {
      const addr = ((p[5] & 0x3f) << 8) | p[6];
      const code = p[7] & 0x07;
      const db3 = p[8];
      const fn = new Array(32).fill(false);
      const db4 = p[9] || 0;
      fn[0] = !!(db4 & 0x10);
      for (let i = 0; i < 4; i++) fn[1 + i] = !!(db4 & (1 << i));
      const groups = [[10, 5], [11, 13], [12, 21]];
      for (const [idx, base] of groups) {
        if (p.length > idx + 1) for (let i = 0; i < 8; i++) fn[base + i] = !!(p[idx] & (1 << i));
      }
      if (p.length > 14) for (let i = 0; i < 3; i++) fn[29 + i] = !!(p[13] & (1 << i));
      this.emit('loco', {
        addr,
        busy: !!(p[7] & 0x08),
        steps: code === 0 ? 14 : code === 2 ? 28 : 128,
        step: decodeSpeed(db3, code),
        fwd: !!(db3 & 0x80),
        fn,
      });
    } else if (xh === 0x43) {
      this.emit('turnout', { addr: ((p[5] << 8) | p[6]) + 1, zz: p[7] & 0x03 });
    } else if (xh === 0xf3 && p[5] === 0x0a) {
      this.info.xfw = `${bcd(p[6])}.${String(bcd(p[7])).padStart(2, '0')}`;
      this.emit('info', this.info);
    }
  }
}

module.exports = { Z21, HW_TYPES, locoAddrBytes, encodeSpeed, decodeSpeed, xorOf };
