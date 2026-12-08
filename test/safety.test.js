'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { cp, mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const Track = require('../shared/track');
const { demoLayout } = require('../server/store');

const ROOT = join(__dirname, '..');

async function simulator(t, configure = () => {}) {
  const dir = await mkdtemp(join(tmpdir(), 'makieta-test-'));
  let child;
  let log;
  let port;
  async function stop() {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  }
  t.after(async () => {
    await stop();
    await rm(dir, { recursive: true, force: true });
  });
  const layout = demoLayout();
  configure(layout);
  await Promise.all(['server', 'shared'].map((name) => cp(join(ROOT, name), join(dir, name), { recursive: true })));
  await mkdir(join(dir, 'data'));
  await writeFile(join(dir, 'data', 'layout.json'), JSON.stringify(layout));
  async function until(check) {
    const limit = Date.now() + 10000;
    while (Date.now() < limit && child.exitCode === null) {
      const value = await check();
      if (value) return value;
      await delay(30);
    }
    assert.fail(`Symulator nie osiągnął oczekiwanego stanu.\n${log}`);
  }
  async function request(path, { method = 'GET', body, status = 200 } = {}) {
    const res = await fetch(`http://127.0.0.1:${port}/api/${path}`, {
      method,
      signal: AbortSignal.timeout(3000),
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json();
    assert.equal(res.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
    return data;
  }
  const state = () => request('state');
  const cmd = (cmd, args, status) => request('cmd', { method: 'POST', body: { cmd, ...args }, status });
  const waitState = (check) => until(async () => {
    const current = await state();
    return check(current) && current;
  });
  async function restart() {
    await stop();
    log = '';
    child = spawn(process.execPath, ['server/index.js'], {
      cwd: dir,
      env: { ...process.env, PORT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('data', (data) => { log += data; });
    }
    port = await until(() => /http:\/\/localhost:(\d+)/.exec(log)?.[1]);
    await waitState((s) => s.conn.online && s.conn.track.power && Object.keys(s.sensors).length === 16);
  }
  await restart();
  return { request, cmd, state, waitState, restart };
}

function addAutomation(layout) {
  layout.settings.simMove = false;
  layout.trains = [{ id: 't1', name: 'Kurs SM42', loco: 3, stops: [{ block: 'b1' }, { block: 'b2' }] }];
  layout.scenarios = [
    { id: 's1', name: 'Jazda SM42', loco: 3, steps: [{ type: 'driveFor', kmh: 30, dir: 'fwd', sec: 0.6 }] },
    { id: 's2', name: 'Światła EU07', loco: 7, steps: [{ type: 'fn', fn: 0, mode: 'on' }] },
  ];
  layout.schedules = [{ id: 'h1', name: 'Pokaz', trigger: { type: 'manual' }, items: [{ scen: 's1' }] }];
}

test('STOP kasuje wznowienie po semaforze i blokuje jazdę do potwierdzenia zasilania', async (t) => {
  const { cmd, state, waitState } = await simulator(t, addAutomation);
  await cmd('set_loco_block', { addr: 3, block: 'b3' });
  await cmd('acc', { id: 'a3', state: 1 });
  await cmd('drive', { addr: 3, step: 42, fwd: true });
  await cmd('acc', { id: 'a3', state: 0 });
  assert.equal((await state()).locos[3].stop.reason, 'signal');
  await cmd('estop');
  await cmd('acc', { id: 'a3', state: 1 });
  await delay(650);
  let current = await state();
  assert.equal(current.conn.track.estop, true);
  assert.equal(current.locos[3].step, 0);
  assert.equal(current.locos[3].eff, 0);
  assert.equal(current.locos[3].stop, null);
  assert.ok(!current.log.some((entry) => entry.msg.includes('odjazd po zwolnieniu sygnału')));
  assert.match((await cmd('drive', { addr: 3, step: 42, fwd: true }, 400)).error, /Zatrzymanie awaryjne/);
  assert.match((await cmd('sched_start', { id: 'h1' }, 400)).error, /Zatrzymanie awaryjne/);
  await cmd('power', { on: false });
  await waitState((s) => !s.conn.track.power);
  assert.equal((await state()).conn.track.estop, true);
  await cmd('power', { on: true });
  current = await waitState((s) => s.conn.track.power && !s.conn.track.estop);
  assert.equal(current.locos[3].step, 0);
  await cmd('drive', { addr: 3, step: 42, fwd: true });
  assert.equal((await state()).locos[3].step, 42);
});

test('zapis starego planu nie cofa wstrzymania harmonogramu przez STOP', async (t) => {
  const { request, cmd, state, waitState } = await simulator(t, (layout) => {
    addAutomation(layout);
    const later = new Date(Date.now() + 2 * 60 * 60 * 1000);
    const time = [later.getHours(), later.getMinutes()].map((part) => String(part).padStart(2, '0')).join(':');
    Object.assign(layout.schedules[0], { enabled: true, trigger: { type: 'time', time } });
  });
  const oldLayout = await request('layout');
  await cmd('estop');
  assert.equal((await state()).scheduleOn, false);
  await cmd('power', { on: true });
  await waitState((s) => !s.conn.track.estop);
  oldLayout.blocks[0].name = 'Edycja z innej karty';
  const conflict = await request('layout', { method: 'PUT', body: oldLayout, status: 409 });
  assert.equal(conflict.layout._rev, oldLayout._rev + 1);
  assert.equal(conflict.layout.settings.scheduleOn, false);
  assert.equal((await state()).scheduleOn, false);
  await cmd('sched_master', { on: true });
  assert.equal((await state()).scheduleOn, true);
});

test('pociąg, scenariusz, wahadło, kalibracja i pulpit respektują zajętą lokomotywę', async (t) => {
  const { cmd, state, waitState } = await simulator(t, addAutomation);
  await cmd('set_loco_block', { addr: 3, block: 'b1' });
  await cmd('train_start', { id: 't1' });
  assert.match((await cmd('scen_start', { id: 's1' }, 400)).error, /pociąg/);
  assert.match((await cmd('shuttle_start', { id: 'w1' }, 400)).error, /pociąg/);
  assert.match((await cmd('drive', { addr: 3, step: 20, fwd: true }, 400)).error, /pociąg/);
  assert.match((await cmd('calib_start', { loco: 3, block: 'b1', step: 20 }, 400)).error, /pociąg/);
  await cmd('scen_start', { id: 's2' });
  await waitState((s) => s.locos[7].fn[0] && s.trains.t1.running);
  await cmd('train_stop', { id: 't1' });

  await cmd('shuttle_start', { id: 'w1' });
  assert.match((await cmd('train_start', { id: 't1' }, 400)).error, /wahadło/);
  assert.match((await cmd('scen_start', { id: 's1' }, 400)).error, /wahadło/);
  await cmd('loco_estop', { addr: 3 });
  assert.equal((await state()).shuttles.w1.running, false);

  await cmd('scen_start', { id: 's1' });
  assert.match((await cmd('train_start', { id: 't1' }, 400)).error, /scenariusz/);
  assert.match((await cmd('shuttle_start', { id: 'w1' }, 400)).error, /scenariusz/);
  await cmd('drive', { addr: 3, step: 0, fwd: true });
  assert.equal((await state()).scen.s1.running, false);
  await cmd('drive', { addr: 3, step: 42, fwd: true });
  await delay(750);
  assert.equal((await state()).locos[3].step, 42, 'przerwana jazda czasowa nie zatrzymuje nowego maszynisty');

  await cmd('calib_start', { loco: 3, block: 'b1', step: 20 });
  assert.match((await cmd('scen_start', { id: 's1' }, 400)).error, /kalibracja/);
  await cmd('calib_stop', { halt: true });
  await cmd('scen_start', { id: 's1' });
  await cmd('estop');
  const stopped = await state();
  assert.equal(stopped.scen.s1.running, false);
  assert.equal(stopped.locos[3].step, 0);
});

function addLongTrain(layout) {
  layout.settings.simMove = false;
  layout.settings.accPulseMs = 50;
  layout.settings.accGapMs = 20;
  layout.blocks.find((block) => block.id === 'b3').length = 35;
  const loco = layout.locos[0];
  Object.assign(loco, { lengthCm: 15, vmaxCms: 80, cv4: 2 });
  loco.consists = [{ id: 'c1', side: 'rear', wagons: [{ lengthCm: 70, lit: true }] }];
  layout.accessories = layout.accessories.filter((acc) => acc.id !== 'a3');
  const signalTile = layout.tiles.find((tile) => tile.acc === 'a3');
  Object.assign(signalTile, { type: 'straight' });
  delete signalTile.acc;
  const from = { x: 21, y: 7 };
  const to = { x: 15, y: 9 };
  const path = Track.findPath(layout.tiles, Track.indexTiles(layout.tiles), from, to);
  layout.routes = [{ id: 'r1', name: 'Stacja tor 2', from, to, toBlock: 'b4', path }];
  layout.trains = [{ id: 't1', name: 'Długi skład', loco: 3, kmh: 55, consist: 'c1', rounds: 1,
    stops: [{ block: 'b2' }, { block: 'b3' }] }];
}

async function reachShortPlatform({ cmd, waitState }) {
  await cmd('sim_occupy', { block: 'b2', occupied: true, loco: 3 });
  await waitState((s) => s.locos[3].block === 'b2');
  await cmd('set_orient', { addr: 3, block: 'b2', towards: 'B' });
  await cmd('train_start', { id: 't1' });
  await waitState((s) => s.trains.t1.text.startsWith('Jedzie'));
  assert.match((await cmd('route_set', { id: 'r1' }, 400)).error, /zarezerwowana/);
  await cmd('sim_occupy', { block: 'b3', occupied: true, loco: 3 });
  await waitState((s) => s.locos[3].block === 'b3');
}

test('ogon długiego składu chroni zwrotnicę po zakończeniu kursu i po STOP', async (t) => {
  const sim = await simulator(t, addLongTrain);
  const { cmd, waitState, state, restart } = sim;
  await reachShortPlatform(sim);
  const arrived = await waitState((s) => s.trains.t1.text === 'zakończony');
  assert.ok(arrived.blocks.b2.occupied);
  assert.equal(arrived.locos[3].block, 'b3');
  assert.equal(arrived.locos[3].step, 0);
  await cmd('estop');
  assert.match((await cmd('route_set', { id: 'r1' }, 400)).error, /ogon składu/);
  assert.match((await cmd('acc', { id: 'a2', state: 1 }, 400)).error, /ogon składu/);
  assert.match((await cmd('acc_raw', { address: 2, out: 1 }, 400)).error, /ogon składu/);
  assert.equal((await state()).acc.a2, 0);
  await restart();
  assert.equal((await state()).conn.track.estop, true);
  assert.match((await cmd('route_set', { id: 'r1' }, 400)).error, /ogon składu/);
});

test('zwrotnica zwalnia się po odsunięciu całego składu i zwolnieniu detektora', async (t) => {
  const sim = await simulator(t, addLongTrain);
  const { cmd, waitState, state } = sim;
  await reachShortPlatform(sim);
  await waitState((s) => s.trains.t1.text === 'zakończony');
  await cmd('sim_occupy', { block: 'b2', occupied: false });
  await waitState((s) => !s.blocks.b2.occupied);
  assert.match((await cmd('route_set', { id: 'r1' }, 400)).error, /ogon składu/);
  await cmd('sim_occupy', { block: 'b2', occupied: true });
  await waitState((s) => s.blocks.b2.occupied);
  const loco = (await state()).locos[3];
  await cmd('drive', { addr: 3, step: 110, fwd: loco.fwd });
  await cmd('sim_occupy', { block: 'b1', occupied: true, loco: 3 });
  await waitState((s) => s.locos[3].block === 'b1' && s.locos[3].posCm > 90);
  assert.match((await cmd('route_set', { id: 'r1' }, 400)).error, /ogon składu/);
  await cmd('sim_occupy', { block: 'b2', occupied: false });
  await waitState((s) => !s.blocks.b2.occupied);
  // Czyszczenie rezerwacji działa w takcie silnika, po aktualizacji z czujnika.
  await delay(100);
  await cmd('route_set', { id: 'r1' });
  assert.equal((await state()).acc.a2, 1);
  await cmd('estop');
});

test('harmonogram nadal wykonuje normalny kurs i następny scenariusz', async (t) => {
  const { cmd, waitState } = await simulator(t, (layout) => {
    addAutomation(layout);
    layout.settings.simMove = true;
    layout.blocks[0].length = 35;
    layout.blocks[1].length = 60;
    layout.locos[0].cv4 = 3;
    Object.assign(layout.trains[0], { kmh: 65, rounds: 1 });
    layout.schedules[0].items = [{ kind: 'train', train: 't1', until: 'finish' }, { scen: 's2' }];
  });
  await cmd('sim_occupy', { block: 'b1', occupied: true, loco: 3 });
  await waitState((s) => s.locos[3].block === 'b1');
  await cmd('set_orient', { addr: 3, block: 'b1', towards: 'B' });
  await cmd('sim_occupy', { block: 'b2', occupied: true, loco: 7 });
  await waitState((s) => s.locos[7].block === 'b2');
  await cmd('sched_start', { id: 'h1' });
  await waitState((s) => s.trains.t1.text.startsWith('Czeka na wolną drogę'));
  await cmd('sim_occupy', { block: 'b2', occupied: false });
  const finished = await waitState((s) => s.sched.h1.text === 'zakończony');
  assert.equal(finished.locos[3].block, 'b2');
  assert.equal(finished.locos[3].step, 0);
  assert.equal(finished.trains.t1.round, 1);
  assert.ok(finished.locos[7].fn[0]);
});
