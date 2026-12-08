'use strict';

const { fork } = require('child_process');

const RESTART_CODE = 75;

function supervise(file) {
  let worker;
  let port;
  let stopping = false;

  function start() {
    const env = { ...process.env, MAKIETA_SERVER_CHILD: '1' };
    if (port) env.PORT = String(port);
    worker = fork(file, process.argv.slice(2), { env, stdio: 'inherit' });
    worker.on('message', (message) => { port = message.port; });
    worker.once('error', (e) => {
      console.error('Nie można uruchomić serwera:', e.message);
      process.exitCode = 1;
    });
    worker.once('exit', (code) => {
      if (code === RESTART_CODE && !stopping) start();
      else process.exitCode = stopping ? 0 : (code ?? 1);
    });
  }

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      stopping = true;
      worker?.kill(signal);
    });
  }
  start();
}

module.exports = { RESTART_CODE, supervise };
