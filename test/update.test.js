'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const { cp, mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { delimiter, dirname, join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');

const ROOT = join(__dirname, '..');

function git(cwd, ...args) {
  execFileSync('git', args, { cwd, stdio: 'pipe' });
}

async function fixture(t, launch) {
  const dir = await mkdtemp(join(tmpdir(), 'makieta-update-'));
  const source = join(dir, 'source');
  const app = join(dir, 'app');
  const bin = join(dir, 'bin');
  let child;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    await rm(dir, { recursive: true, force: true });
  });

  await Promise.all([mkdir(source), mkdir(bin)]);
  await Promise.all(['server', 'shared', 'Start Makieta.command', '.gitignore']
    .map((file) => cp(join(ROOT, file), join(source, file), { recursive: true })));
  await writeFile(join(bin, 'open'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  git(source, 'init', '-b', 'main');
  git(source, 'config', 'user.name', 'Makieta test');
  git(source, 'config', 'user.email', 'test@example.com');
  git(source, 'config', 'commit.gpgsign', 'false');
  const index = await readFile(join(source, 'server/index.js'), 'utf8');
  function withVersion(version) {
    return index.replace(/const VERSION = '[^']+';/, `const VERSION = '${version}';`);
  }
  async function publish(version) {
    await writeFile(join(source, 'server/index.js'), withVersion(version));
    git(source, 'add', '.');
    git(source, 'commit', '-m', version);
  }

  await publish('9.0.0');
  git(dir, 'clone', source, app);
  const env = { ...process.env, PORT: '0',
    PATH: [bin, dirname(process.execPath), process.env.PATH].join(delimiter) };
  delete env.MAKIETA_LAUNCHER;
  delete env.MAKIETA_SERVER_CHILD;
  if (launch === 'legacy') env.MAKIETA_LAUNCHER = '1';
  const [command, args] = launch === 'launcher'
    ? ['bash', ['Start Makieta.command']]
    : [process.execPath, ['server/index.js']];
  child = spawn(command, args, { cwd: app, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (data) => { log += data; });
  }

  async function until(check) {
    const limit = Date.now() + 10000;
    while (Date.now() < limit) {
      const result = await check();
      if (result) return result;
      await delay(50);
    }
    assert.fail(`Serwer nie osiągnął oczekiwanego stanu.\n${log}`);
  }
  const port = await until(() => /http:\/\/localhost:(\d+)/.exec(log)?.[1]);
  async function request(endpoint, method = 'GET', body) {
    const res = await fetch(`http://127.0.0.1:${port}/api/${endpoint}`, {
      method,
      signal: AbortSignal.timeout(3000),
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  }
  async function waitVersion(version) {
    return until(async () => {
      try {
        const { data } = await request('version');
        return data.version === version && data;
      } catch (e) {
        if (!(e instanceof TypeError)) throw e;
      }
    });
  }
  const first = await waitVersion('9.0.0');
  return { app, child, first, publish, request, waitVersion };
}

test('node sam wznawia pracę pod tym samym adresem po kolejnych aktualizacjach', async (t) => {
  const { app, child, first, publish, request, waitVersion } = await fixture(t, 'node');
  const { data: layout } = await request('layout');
  layout.blocks[0].name = 'Odcinek zapisany przed aktualizacją';
  assert.equal((await request('layout', 'PUT', layout)).status, 200);
  await publish('9.0.1');

  const indexPath = join(app, 'server/index.js');
  const originalIndex = await readFile(indexPath, 'utf8');
  await writeFile(indexPath, originalIndex.replace('9.0.0', '9.0.9'));
  const failed = await request('update', 'POST');
  assert.equal(failed.status, 400);
  assert.deepEqual((await request('version')).data, first);
  await writeFile(indexPath, originalIndex);

  const replies = await Promise.all([request('update', 'POST'), request('update', 'POST')]);
  assert.deepEqual(replies.map((r) => r.status).sort(), [200, 409]);
  const { data } = replies.find((r) => r.status === 200);
  assert.equal(data.restart, true);
  assert.equal(data.instance, first.instance);
  const next = await waitVersion('9.0.1');
  assert.notEqual(next.instance, first.instance);
  assert.equal((await request('layout')).data.blocks[0].name, layout.blocks[0].name);

  await publish('9.0.2');
  assert.equal((await request('update', 'POST')).status, 200);
  assert.notEqual((await waitVersion('9.0.2')).instance, next.instance);
  assert.equal(child.exitCode, null, 'polecenie w Terminalu nadal działa');
});

test('Start Makieta.command restartuje serwer po aktualizacji', { skip: process.platform === 'win32' }, async (t) => {
  const { first, publish, request, waitVersion } = await fixture(t, 'launcher');
  await publish('9.0.1');
  assert.equal((await request('update', 'POST')).data.restart, true);
  assert.notEqual((await waitVersion('9.0.1')).instance, first.instance);
});

test('uruchomiony starszy skrypt Start Makieta nadal otrzymuje kod restartu', async (t) => {
  const { child, publish, request } = await fixture(t, 'legacy');
  await publish('9.0.1');
  assert.equal((await request('update', 'POST')).data.restart, true);
  const [code] = await once(child, 'exit');
  assert.equal(code, 75);
});
