'use strict';
// Serwer aplikacji: HTTP (interfejs w przeglądarce) + API + zdarzenia na żywo (SSE).
// Uruchomienie:  node server/index.js   →  http://localhost:8080

const { RESTART_CODE, supervise } = require('./restart');
// Skrypt uruchomiony przed aktualizacją nadal sam obsługuje kod 75.
if (process.env.MAKIETA_LAUNCHER !== '1' && process.env.MAKIETA_SERVER_CHILD !== '1') {
  supervise(__filename);
  return;
}

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { randomUUID } = require('crypto');
const store = require('./store');
const { Engine } = require('./engine');

const PORT = process.env.PORT === '0' ? 0 : Number(process.env.PORT) || 8080;
const VERSION = '0.10.2'; // musi się zgadzać z APP_VERSION w public/app.js
const INSTANCE = randomUUID();
const ROOT = path.join(__dirname, '..');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon' };

const engine = new Engine(store);
const { execFile } = require('child_process');
let updating = false;
let shuttingDown = false;

// ---------- aktualizacje z GitHuba (git) ----------
function git(args) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd: ROOT, timeout: 60000 }, (err, stdout, stderr) => resolve({ ok: !err, out: (stdout + stderr).trim() }));
  });
}
async function updateCheck() {
  if (updating) return { git: true, version: VERSION, error: 'Aktualizacja jest już w toku.' };
  const inRepo = await git(['rev-parse', '--is-inside-work-tree']);
  if (!inRepo.ok) return { git: false, version: VERSION, message: 'Aplikacja nie jest pobrana przez git – aktualizacje ręczne.' };
  const f = await git(['fetch', '--quiet', 'origin']);
  if (!f.ok) return { git: true, version: VERSION, error: 'Nie można połączyć się z GitHubem: ' + f.out };
  const behind = await git(['rev-list', '--count', 'HEAD..@{u}']);
  const log = await git(['log', '--format=%s', 'HEAD..@{u}', '-n', '20']);
  return { git: true, version: VERSION, behind: Number(behind.out) || 0, changes: log.ok && log.out ? log.out.split('\n') : [],
    launcher: process.env.MAKIETA_LAUNCHER === '1', restart: true };
}
async function updateRun(res) {
  if (updating) return json(res, 409, { error: 'Aktualizacja jest już w toku.' });
  updating = true;
  const pull = await git(['pull', '--ff-only']);
  if (!pull.ok) {
    updating = false;
    return json(res, 400, { error: 'Aktualizacja nie powiodła się: ' + pull.out });
  }
  setTimeout(() => shutdown(RESTART_CODE), 500);
  return json(res, 200, { ok: true, out: pull.out, restart: true, instance: INSTANCE });
}
const PHOTO_DIR = path.join(ROOT, 'data', 'photos');

// Zdjęcia lokomotyw: POST (surowe bajty obrazu) / DELETE  /api/photo?loco=<id>
function handlePhoto(req, res, url) {
  const id = String(url.searchParams.get('loco') || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!id) return json(res, 400, { error: 'Brak identyfikatora lokomotywy' });
  const removeOld = () => {
    if (!fs.existsSync(PHOTO_DIR)) return;
    for (const f of fs.readdirSync(PHOTO_DIR)) if (f.startsWith(id + '-')) fs.unlinkSync(path.join(PHOTO_DIR, f));
  };
  if (req.method === 'DELETE') { removeOld(); return json(res, 200, { ok: true }); }
  if (req.method !== 'POST') return json(res, 405, { error: 'Niedozwolona metoda' });
  const type = String(req.headers['content-type'] || '');
  const ext = type.includes('png') ? '.png' : type.includes('webp') ? '.webp' : type.includes('jpeg') || type.includes('jpg') ? '.jpg' : null;
  if (!ext) return json(res, 400, { error: 'Obsługiwane formaty: JPG, PNG, WebP' });
  const chunks = [];
  let size = 0;
  req.on('data', (c) => {
    size += c.length;
    if (size > 8 * 1024 * 1024) { json(res, 413, { error: 'Zdjęcie jest za duże (maks. 8 MB)' }); req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', () => {
    if (res.writableEnded) return;
    fs.mkdirSync(PHOTO_DIR, { recursive: true });
    removeOld();
    const file = `${id}-${Date.now().toString(36)}${ext}`;
    fs.writeFileSync(path.join(PHOTO_DIR, file), Buffer.concat(chunks));
    json(res, 200, { file });
  });
}
const clients = new Set();

function sse(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(msg);
}
engine.on('state', (s) => sse('state', s));
engine.on('patch', (p) => sse('patch', p));
engine.on('layout', (p) => sse('layout', p));
setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 15000);

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 20 * 1024 * 1024) { reject(new Error('Za duże dane')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch (e) { reject(new Error('Niepoprawny JSON')); }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  let base = path.join(ROOT, 'public');
  let rel = pathname === '/' ? '/index.html' : pathname;
  if (rel.startsWith('/shared/')) { base = path.join(ROOT, 'shared'); rel = rel.slice(7); }
  const file = path.normalize(path.join(base, decodeURIComponent(rel)));
  if (!file.startsWith(base + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Nie znaleziono'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    if (p === '/api/layout' && req.method === 'GET') return json(res, 200, engine.layout);
    if (p === '/api/layout' && req.method === 'PUT') {
      const body = await readBody(req);
      if (!body || !Array.isArray(body.tiles) || !Array.isArray(body.blocks)) return json(res, 400, { error: 'Niepoprawny projekt' });
      try { engine.setLayout(body, { by: req.headers['x-client'] || null }); }
      catch (e) { if (e.code === 409) return json(res, 409, { error: e.message, layout: engine.layout }); throw e; }
      return json(res, 200, { ok: true, rev: engine.layout._rev });
    }
    if (p === '/api/demo' && req.method === 'GET') return json(res, 200, store.normalize(store.demoLayout()));
    if (p === '/api/state') return json(res, 200, engine.snapshot());
    if (p === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(`event: state\ndata: ${JSON.stringify(engine.snapshot())}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (p === '/api/cmd' && req.method === 'POST') {
      const body = await readBody(req);
      const out = await engine.command(body);
      return json(res, 200, out || {});
    }
    if (p === '/api/backups' && req.method === 'GET') return json(res, 200, store.listBackups());
    if (p === '/api/backups/restore' && req.method === 'POST') {
      const body = await readBody(req);
      const l = store.readBackup(body.file);
      store.backupNow('przed-przywroceniem');
      engine.setLayout(l, { force: true });
      return json(res, 200, { ok: true, rev: engine.layout._rev });
    }
    if (p === '/api/version') return json(res, 200, { version: VERSION, instance: INSTANCE });
    if (p === '/api/update/check') return json(res, 200, await updateCheck());
    if (p === '/api/update' && req.method === 'POST') return updateRun(res);
    if (p === '/api/photo') return handlePhoto(req, res, url);
    if (p.startsWith('/photos/')) {
      const f = path.basename(decodeURIComponent(p.slice(8)));
      return fs.readFile(path.join(PHOTO_DIR, f), (err, data) => {
        if (err) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'public, max-age=31536000, immutable' });
        res.end(data);
      });
    }
    if (p === '/api/export') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Disposition': 'attachment; filename="makieta.json"' });
      return res.end(JSON.stringify(engine.layout, null, 2));
    }
    if (p.startsWith('/api/')) return json(res, 404, { error: 'Nieznany adres API' });
    return serveStatic(req, res, p);
  } catch (e) {
    return json(res, 400, { error: e.message });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  const port = server.address().port;
  if (process.connected) process.send({ port });
  console.log(`\n  Makieta HO – sterowanie Z21 (wersja ${VERSION})`);
  console.log(`  Otwórz w przeglądarce:  http://localhost:${port}`);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) console.log(`  Z tabletu/telefonu:     http://${a.address}:${port}`);
  }
  console.log('');
});

function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close();
  for (const res of clients) res.end();
  engine.shutdown();
  setTimeout(() => process.exit(code), 200);
}

for (const event of ['SIGINT', 'SIGTERM', 'SIGHUP', 'disconnect']) {
  process.on(event, () => shutdown(0));
}
