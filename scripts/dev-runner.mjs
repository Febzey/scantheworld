import { spawn } from 'node:child_process';
import process from 'node:process';

const children = new Set();
let shuttingDown = false;

function spawnProcess(name, command, args, options = {}) {
  const child = spawn(command, args, {
    stdio: ['ignore', 'inherit', 'inherit'],
    shell: false,
    ...options,
  });

  children.add(child);

  child.once('exit', (code, signal) => {
    children.delete(child);
    const exitStatus = typeof code === 'number' ? code : signal ? 1 : 0;
    if (name === 'controller') {
      shutdown(exitStatus);
    } else if (exitStatus !== 0) {
      console.error(`[dev] ${name} exited unexpectedly (${exitStatus}).`);
      shutdown(exitStatus);
    }
  });

  child.once('error', (error) => {
    console.error(`[dev] Failed to start ${name}:`, error);
    shutdown(1);
  });

  return child;
}

function shutdown(exitCode = 0) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  for (const child of children) {
    if (!child.killed) {
      child.kill();
    }
  }
  children.clear();
  process.exit(exitCode);
}

process.on('SIGINT', () => {
  console.log('\n[dev] Caught interrupt, shutting down...');
  shutdown(0);
});

process.on('SIGTERM', () => {
  console.log('\n[dev] Received termination signal, shutting down...');
  shutdown(0);
});

spawnProcess('server', 'npm', ['run', 'dev:server'], {
  stdio: ['ignore', 'inherit', 'inherit'],
});

spawnProcess('controller', 'npm', ['run', 'controller'], {
  stdio: 'inherit',
});
