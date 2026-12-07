import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = resolve(import.meta.dirname, '..');
const python = existsSync(resolve(root, '.venv/Scripts/python.exe'))
  ? resolve(root, '.venv/Scripts/python.exe') : 'python';
const serviceUrl = 'http://127.0.0.1:8791';
const serviceEnv = { ...process.env, OBJECT_ENGINE_BIND: '127.0.0.1:8791', OBJECT_ENGINE_URL: serviceUrl };

function command(program, args, env = process.env) {
  return new Promise((resolveCommand, reject) => {
    console.log(`\n> ${program} ${args.join(' ')}`);
    const isNpm = program === 'npm';
    const executable = isNpm ? process.execPath : program;
    const actualArgs = isNpm ? [process.env.npm_execpath, ...args] : args;
    const child = spawn(executable, actualArgs, { cwd: root, env, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code) => code === 0 ? resolveCommand() : reject(new Error(`${program} exited with code ${code}`)));
  });
}

async function waitForService(child) {
  for (let attempt = 0; attempt < 60; attempt++) {
    if (child.exitCode !== null) throw new Error('Rust service exited before becoming ready');
    try {
      const response = await fetch(`${serviceUrl}/api/health`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch { /* Still starting. */ }
    await delay(500);
  }
  throw new Error('Rust service did not become ready in 30 seconds');
}

await command('cargo', ['test', '--workspace', '--locked']);
await command('npm', ['--prefix', 'web', 'run', 'test', '--', '--watch=false']);
await command('npm', ['--prefix', 'web', 'run', 'build']);
await command('node', ['scripts/core-mind-ledger.mjs', 'validate']);
await command('node', ['scripts/test-core-mind-ledger.mjs']);
await command(python, ['scripts/test_core_mind_bridge.py']);
await command(python, ['scripts/test_core_mind_materials.py']);
await command('node', ['scripts/test-core-mind-console.mjs']);

console.log('\n> Starting isolated Rust service on 127.0.0.1:8791');
try {
  const existing = await fetch(`${serviceUrl}/api/health`, { signal: AbortSignal.timeout(1000) });
  if (existing.ok) throw new Error('Port 8791 is already serving a project; stop it before running this check');
} catch (error) {
  if (error.message?.includes('already serving')) throw error;
}
const service = spawn('cargo', ['run', '-p', 'object-engine-service', '--locked'], {
  cwd: root, env: serviceEnv, stdio: 'inherit',
});
try {
  await waitForService(service);
  await command('node', ['scripts/smoke.mjs'], serviceEnv);
  await command(python, ['scripts/validate_quality_service_flow.py'], serviceEnv);
  console.log('\nPASS: Rust, Angular, records, and local API checks completed.');
} finally {
  if (service.exitCode === null) {
    if (process.platform === 'win32' && service.pid) {
      await command('taskkill', ['/PID', String(service.pid), '/T', '/F']).catch(() => {});
    } else service.kill('SIGTERM');
  }
}
