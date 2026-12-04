'use strict';
// Zapis/odczyt projektu makiety (data/layout.json) z kopiami zapasowymi.

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'layout.json');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');

function demoLayout() {
  const tiles = [];
  const t = (x, y, type, rot, extra = {}) => tiles.push({ x, y, type, rot, ...extra });
  // Owal
  t(2, 2, 'curve90', 2); t(21, 2, 'curve90', 4); t(21, 8, 'curve90', 6); t(2, 8, 'curve90', 0);
  for (let x = 3; x <= 20; x++) t(x, 2, 'straight', 2, { block: 'b1' });
  for (let y = 3; y <= 7; y++) t(21, y, 'straight', 0, { block: 'b2' });
  for (let y = 3; y <= 7; y++) t(2, y, 'straight', 0);
  for (let x = 3; x <= 5; x++) t(x, 8, 'straight', 2);
  // Mijanka
  t(6, 8, 'turnoutR', 6, { acc: 'a1' });
  for (let x = 7; x <= 16; x++) {
    if (x === 15) t(x, 8, 'signal', 2, { block: 'b3', acc: 'a3' });
    else t(x, 8, 'straight', 2, { block: 'b3' });
  }
  t(17, 8, 'turnoutL', 2, { acc: 'a2' });
  for (let x = 18; x <= 20; x++) t(x, 8, 'straight', 2);
  t(7, 9, 'curve', 7);
  for (let x = 8; x <= 15; x++) t(x, 9, 'straight', 2, { block: 'b4' });
  t(16, 9, 'curve', 6);
  t(9, 11, 'label', 0, { text: 'Stacja Dolna' });

  return {
    version: 1,
    settings: { mode: 'sim', host: '192.168.0.111', port: 21105, gridW: 26, gridH: 14, stopMargin: 10, latencyMs: 150 },
    tiles,
    blocks: [
      { id: 'b1', name: 'Szlak górny', length: 180, color: '#4e9af1', stopMargin: 10, autoResume: true },
      { id: 'b2', name: 'Łuk prawy', length: 70, color: '#f1a14e', stopMargin: 10, autoResume: true },
      { id: 'b3', name: 'Stacja tor 1', length: 110, color: '#5cc98a', stopMargin: 10, autoResume: true },
      { id: 'b4', name: 'Stacja tor 2', length: 95, color: '#c77dde', stopMargin: 10, autoResume: true },
    ],
    locos: [
      { id: 'l1', name: 'SM42', address: 3, steps: 128, kind: 'd', color: '#c8372d', vmaxCms: 35, cv4: 8, speedTable: [], brakeTable: [], fnNames: { 0: 'Światła', 1: 'Dźwięk', 2: 'Syrena' } },
      { id: 'l2', name: 'EU07', address: 7, steps: 128, kind: 'e', color: '#2b62c9', vmaxCms: 45, cv4: 12, speedTable: [], brakeTable: [], fnNames: { 0: 'Światła' } },
    ],
    accessories: [
      { id: 'a1', name: 'Zwrotnica 1', type: 'turnout', address: 1, invert: false },
      { id: 'a2', name: 'Zwrotnica 2', type: 'turnout', address: 2, invert: false },
      { id: 'a3', name: 'Semafor S1', type: 'signal', address: 10, invert: false, block: 'b3' },
    ],
    automations: [
      { id: 'w1', type: 'shuttle', name: 'Wahadło szlak ↔ stacja', loco: 3, blockA: 'b3', blockB: 'b1', dirToB: true, step: 50, wait: 10 },
    ],
  };
}

function normalize(l) {
  l.version = 1;
  l._rev = Number(l._rev) || 1;
  l.settings = Object.assign({ mode: 'sim', host: '', port: 21105, gridW: 30, gridH: 18, stopMargin: 10, latencyMs: 150 }, l.settings || {});
  for (const k of ['tiles', 'blocks', 'locos', 'accessories', 'automations', 'routes', 'scenarios', 'schedules', 'trains']) if (!Array.isArray(l[k])) l[k] = [];
  for (const lo of l.locos) {
    lo.address = parseInt(lo.address, 10) || 3;
    lo.steps = lo.steps || 128;
    lo.speedTable = lo.speedTable || [];
    lo.brakeTable = lo.brakeTable || [];
    lo.fnNames = lo.fnNames || {};
  }
  return l;
}

function load() {
  try {
    return normalize(JSON.parse(fs.readFileSync(FILE, 'utf8')));
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('Nie można wczytać layout.json:', e.message);
    const l = normalize(demoLayout());
    save(l);
    return l;
  }
}

let lastBackup = 0;
function backupNow(tag) {
  if (!fs.existsSync(FILE)) return;
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  fs.copyFileSync(FILE, path.join(BACKUP_DIR, `layout-${stamp}${tag ? '-' + tag : ''}.json`));
  lastBackup = Date.now();
  const files = fs.readdirSync(BACKUP_DIR).filter((f) => f.endsWith('.json')).sort();
  for (const f of files.slice(0, Math.max(0, files.length - 200))) fs.unlinkSync(path.join(BACKUP_DIR, f));
}

// Lista kopii zapasowych z krótkim opisem zawartości (żeby łatwo znaleźć właściwą)
function listBackups() {
  if (!fs.existsSync(BACKUP_DIR)) return [];
  return fs.readdirSync(BACKUP_DIR).filter((f) => /^layout-.*\.json$/.test(f)).sort().reverse().map((f) => {
    const full = path.join(BACKUP_DIR, f);
    const st = fs.statSync(full);
    let sum = null;
    try {
      const l = JSON.parse(fs.readFileSync(full, 'utf8'));
      const acc = l.accessories || [];
      sum = { tiles: (l.tiles || []).length, blocks: (l.blocks || []).length, locos: (l.locos || []).length, turnouts: acc.filter((a) => a.type === 'turnout').length,
        signals: acc.filter((a) => a.type === 'signal').length, routes: (l.routes || []).length, scenarios: (l.scenarios || []).length, schedules: (l.schedules || []).length,
        signalNames: acc.filter((a) => a.type === 'signal').map((a) => a.name), scheduleNames: (l.schedules || []).map((x) => x.name) };
    } catch (_) { /* uszkodzony plik */ }
    return { file: f, time: st.mtimeMs, size: st.size, sum };
  });
}
function readBackup(file) {
  const f = path.basename(String(file || ''));
  if (!/^layout-.*\.json$/.test(f)) throw new Error('Niepoprawna nazwa kopii');
  return normalize(JSON.parse(fs.readFileSync(path.join(BACKUP_DIR, f), 'utf8')));
}

function save(layout) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(FILE) && Date.now() - lastBackup > 5 * 60 * 1000) backupNow();
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(layout, null, 2));
  fs.renameSync(tmp, FILE);
}

module.exports = { load, save, normalize, demoLayout, backupNow, listBackups, readBackup };
