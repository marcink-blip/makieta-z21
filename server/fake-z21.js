'use strict';
// Symulator centralki Z21 – mówi tym samym protokołem UDP co prawdziwa Z21.
// Pozwala testować aplikację bez makiety. Udaje 2 moduły Z21 Detector (10808) po 8 wejść.

const dgram = require('dgram');
const { locoAddrBytes, xorOf } = require('./z21');

const FLAG_DRIVE = 0x00000001;
const FLAG_CAN_DET = 0x00080000;
const SIM_DETECTORS = [{ nid: 0x5a01, addr: 1 }, { nid: 0x5a02, addr: 2 }];

class FakeZ21 {
  constructor() {
    this.sock = null;
    this.port = null;
    this.clients = new Map();
    this.power = true;
    this.estop = false;
    this.locos = new Map();     // addr -> { raw, code, fn: [] }
    this.turnouts = new Map();  // fAddr -> zz
    this.cvs = new Map([[1, 3], [2, 2], [3, 12], [4, 10], [5, 0], [6, 0], [7, 50], [8, 145], [29, 6]]);
    this.ports = new Map();     // `${nid}:${port}` -> { occ, loco }
    for (const d of SIM_DETECTORS) for (let p = 0; p < 8; p++) this.ports.set(`${d.nid}:${p}`, { occ: false, loco: 0 });
  }

  static detectors() { return SIM_DETECTORS; }

  listen(port, host) {
    return new Promise((resolve) => {
      const sock = this.sock = dgram.createSocket('udp4');
      sock.on('message', (m, r) => this._onMessage(m, r));
      sock.on('error', () => {});
      sock.bind(port, host, () => {
        if (this.sock !== sock) return;
        this.port = sock.address().port;
        resolve(this.port);
      });
    });
  }

  close() {
    if (this.sock) { try { this.sock.close(); } catch (_) { /* ignoruj */ } }
    this.sock = null;
    this.port = null;
  }

  _pkt(header, data = []) {
    const d = Buffer.from(data);
    const b = Buffer.alloc(4 + d.length);
    b.writeUInt16LE(4 + d.length, 0);
    b.writeUInt16LE(header, 2);
    d.copy(b, 4);
    return b;
  }

  _to(c, header, data) { if (this.sock) this.sock.send(this._pkt(header, data), c.port, c.address); }
  _bcast(mask, header, data) {
    for (const c of this.clients.values()) if (c.flags & mask) this._to(c, header, data);
  }
  _xTo(c, bytes) { this._to(c, 0x40, [...bytes, xorOf(bytes)]); }
  _xAll(bytes, mask = FLAG_DRIVE) { this._bcast(mask, 0x40, [...bytes, xorOf(bytes)]); }

  _status() { return (this.estop ? 0x01 : 0) | (this.power ? 0 : 0x02); }

  _locoInfoBytes(addr) {
    const l = this.locos.get(addr) || { raw: 0, code: 4, fn: [] };
    const f = (i) => (l.fn[i] ? 1 : 0);
    let db4 = f(0) << 4;
    for (let i = 0; i < 4; i++) db4 |= f(1 + i) << i;
    const grp = (base) => { let v = 0; for (let i = 0; i < 8; i++) v |= f(base + i) << i; return v; };
    return [0xef, ...locoAddrBytes(addr), l.code, l.raw, db4, grp(5), grp(13), grp(21)];
  }

  _detMsgs(nid, port) {
    const det = SIM_DETECTORS.find((d) => d.nid === nid);
    const s = this.ports.get(`${nid}:${port}`);
    const mk = (type, v1, v2) => {
      const b = Buffer.alloc(10);
      b.writeUInt16LE(nid, 0); b.writeUInt16LE(det ? det.addr : 0, 2);
      b[4] = port; b[5] = type; b.writeUInt16LE(v1, 6); b.writeUInt16LE(v2, 8);
      return [...b];
    };
    return [mk(0x01, s.occ ? 0x1100 : 0x0100, 0), mk(0x11, s.occ ? s.loco : 0, 0)];
  }

  // API symulacji: zajęcie wejścia detektora (z opcjonalnym adresem RailCom)
  setOccupancy(nid, port, occ, loco = 0) {
    const s = this.ports.get(`${nid}:${port}`);
    if (!s) return false;
    s.occ = !!occ;
    s.loco = occ ? loco || 0 : 0;
    const [m1, m2] = this._detMsgs(nid, port);
    this._bcast(FLAG_CAN_DET, 0xc4, m1);
    setTimeout(() => this._bcast(FLAG_CAN_DET, 0xc4, m2), 60);
    return true;
  }

  _onMessage(msg, rinfo) {
    const key = rinfo.address + ':' + rinfo.port;
    if (!this.clients.has(key)) this.clients.set(key, { address: rinfo.address, port: rinfo.port, flags: 0 });
    const c = this.clients.get(key);
    let off = 0;
    while (off + 4 <= msg.length) {
      const len = msg.readUInt16LE(off);
      if (len < 4) break;
      this._onPacket(c, key, msg.subarray(off, off + len));
      off += len;
    }
  }

  _onPacket(c, key, p) {
    const h = p.readUInt16LE(2);
    switch (h) {
      case 0x10: { const b = Buffer.alloc(4); b.writeUInt32LE(123456, 0); this._to(c, 0x10, [...b]); break; }
      case 0x1a: { const b = Buffer.alloc(8); b.writeUInt32LE(0x201, 0); b.writeUInt32LE(0x143, 4); this._to(c, 0x1a, [...b]); break; }
      case 0x30: this.clients.delete(key); break;
      case 0x50: c.flags = p.readUInt32LE(4); break;
      case 0x51: { const b = Buffer.alloc(4); b.writeUInt32LE(c.flags, 0); this._to(c, 0x51, [...b]); break; }
      case 0x85: {
        const b = Buffer.alloc(16);
        let current = 0;
        for (const l of this.locos.values()) if (l.raw & 0x7f) current += 60 + (l.raw & 0x7f) * 2;
        b.writeInt16LE(this.power ? 20 + current : 0, 0);
        b.writeInt16LE(0, 2);
        b.writeInt16LE(this.power ? 20 + current : 0, 4);
        b.writeInt16LE(31, 6);
        b.writeUInt16LE(18200, 8);
        b.writeUInt16LE(this.power ? 17900 : 0, 10);
        b[12] = this._status();
        b[13] = 0;
        this._to(c, 0x84, [...b]);
        break;
      }
      case 0x81: this._to(c, 0x80, [p[4], 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]); break;
      case 0xc4: {
        for (const d of SIM_DETECTORS) for (let port = 0; port < 8; port++) {
          for (const m of this._detMsgs(d.nid, port)) this._to(c, 0xc4, m);
        }
        break;
      }
      case 0x40: this._onX(c, p); break;
      default: break;
    }
  }

  _onX(c, p) {
    const x = p[4];
    const a = (msb, lsb) => ((msb & 0x3f) << 8) | lsb;
    if (x === 0x21 && p[5] === 0x24) this._xTo(c, [0x62, 0x22, this._status()]);
    else if (x === 0x21 && p[5] === 0x80) { this.power = false; this._xAll([0x61, 0x00]); }
    else if (x === 0x21 && p[5] === 0x81) { this.power = true; this.estop = false; this._xAll([0x61, 0x01]); }
    else if (x === 0x80) {
      this.estop = true;
      for (const l of this.locos.values()) l.raw &= 0x80;
      this._xAll([0x81, 0x00]);
    } else if (x === 0xf1 && p[5] === 0x0a) this._xTo(c, [0xf3, 0x0a, 0x01, 0x43]);
    else if (x === 0xe3 && p[5] === 0xf0) this._xTo(c, this._locoInfoBytes(a(p[6], p[7])));
    else if (x === 0xe4 && (p[5] & 0xf0) === 0x10) {
      const addr = a(p[6], p[7]);
      const l = this.locos.get(addr) || { raw: 0, code: 4, fn: [] };
      l.code = p[5] === 0x10 ? 0 : p[5] === 0x12 ? 2 : 4;
      l.raw = p[8];
      if ((l.raw & 0x7f) === 1) l.raw &= 0x80;
      this.locos.set(addr, l);
      this._xAll(this._locoInfoBytes(addr));
    } else if (x === 0xe4 && p[5] === 0xf8) {
      const addr = a(p[6], p[7]);
      const l = this.locos.get(addr) || { raw: 0, code: 4, fn: [] };
      const tt = p[8] >> 6;
      const n = p[8] & 0x3f;
      l.fn[n] = tt === 2 ? !l.fn[n] : tt === 1;
      this.locos.set(addr, l);
      this._xAll(this._locoInfoBytes(addr));
    } else if (x === 0x53) {
      if (p[7] & 0x08) {
        const f = (p[5] << 8) | p[6];
        this.turnouts.set(f, (p[7] & 1) ? 2 : 1);
        this._xAll([0x43, p[5], p[6], this.turnouts.get(f)]);
      }
    } else if (x === 0x43) {
      const f = (p[5] << 8) | p[6];
      this._xTo(c, [0x43, p[5], p[6], this.turnouts.get(f) || 0]);
    } else if (x === 0x23 && p[5] === 0x11) {
      const cv = ((p[6] << 8) | p[7]) + 1;
      setTimeout(() => this._xTo(c, [0x64, 0x14, p[6], p[7], this.cvs.get(cv) || 0]), 700);
    } else if (x === 0x24 && p[5] === 0x12) {
      const cv = ((p[6] << 8) | p[7]) + 1;
      this.cvs.set(cv, p[8]);
      setTimeout(() => this._xTo(c, [0x64, 0x14, p[6], p[7], p[8]]), 700);
    } else if (x === 0xe6 && p[5] === 0x30) {
      const cv = (((p[8] & 3) << 8) | p[9]) + 1;
      if ((p[8] & 0xfc) === 0xec) this.cvs.set(cv, p[10]);
      else if ((p[8] & 0xfc) === 0xe4) {
        setTimeout(() => this._xTo(c, [0x64, 0x14, (cv - 1) >> 8, (cv - 1) & 0xff, this.cvs.get(cv) || 0]), 300);
      }
    }
  }
}

module.exports = { FakeZ21 };
