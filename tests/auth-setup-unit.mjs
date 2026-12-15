import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AuthManager } from '../dist/core/auth.js';

const SAVED = JSON.stringify({ clientId: 'saved-client-id', clientSecret: 'saved-client-secret-0001', userAgent: 'saved' }, null, 2);
const fixture = new URL('./fixtures/auth-token-api.mjs', import.meta.url).href;
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

/** Runs `cli.js --auth` in a home folder of its own, answering each prompt as it appears. */
function setup(home, mode) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('REDDIT_')));
  Object.assign(env, { HOME: home, USERPROFILE: home, AUTH_TOKEN_FIXTURE: mode, NODE_OPTIONS: '--import=' + fixture });
  const child = spawn(process.execPath, [cli, '--auth'], { env });
  const answers = [
    ['Enter your Client ID: ', 'new-client-id-0001'],
    ['Enter your Client Secret: ', 'new-client-secret-000001'],
    ['Reddit Username (optional): ', ''],
  ];
  let output = '';
  const read = chunk => {
    output += chunk;
    while (answers.length && output.includes(answers[0][0])) child.stdin.write(answers.shift()[1] + '\n');
  };
  child.stdout.on('data', read);
  child.stderr.on('data', read);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('cli.js --auth did not finish:\n' + output)); }, 20000);
    child.on('close', code => { clearTimeout(timer); resolve({ code, output }); });
  });
}

function home(withSaved) {
  const dir = mkdtempSync(join(tmpdir(), 'reddit-auth-setup-'));
  if (withSaved) {
    mkdirSync(join(dir, '.reddit-mcp-buddy'));
    writeFileSync(join(dir, '.reddit-mcp-buddy', 'auth.json'), SAVED, { mode: 0o600 });
  }
  return dir;
}
const authFile = dir => join(dir, '.reddit-mcp-buddy', 'auth.json');
const leftovers = dir => existsSync(join(dir, '.reddit-mcp-buddy'))
  ? readdirSync(join(dir, '.reddit-mcp-buddy')).filter(name => name !== 'auth.json') : [];

const dirs = [];
try {
  // A login that Reddit refuses, or that never reaches Reddit, leaves the saved credentials as they were.
  for (const mode of ['refuse', 'network']) {
    const dir = home(true); dirs.push(dir);
    const { code, output } = await setup(dir, mode);
    assert.equal(code, 1, output);
    assert.equal(existsSync(authFile(dir)), true, `${mode}: saved credentials deleted`);
    assert.equal(readFileSync(authFile(dir), 'utf8'), SAVED, `${mode}: saved credentials changed`);
    assert.match(output, /Failed to authenticate/);
    assert.match(output, /were left as they were/);
    assert.deepEqual(leftovers(dir), []);
  }

  // With nothing saved before, a failed login writes nothing.
  {
    const dir = home(false); dirs.push(dir);
    const { code, output } = await setup(dir, 'refuse');
    assert.equal(code, 1, output);
    assert.equal(existsSync(authFile(dir)), false);
    assert.deepEqual(leftovers(dir), []);
  }

  // A login that works replaces them, without the password, in a file only the owner can read.
  {
    const dir = home(true); dirs.push(dir);
    const { code, output } = await setup(dir, 'grant');
    assert.equal(code, 0, output);
    const saved = JSON.parse(readFileSync(authFile(dir), 'utf8'));
    assert.equal(saved.clientId, 'new-client-id-0001');
    assert.equal(saved.accessToken, 'offline-access-token');
    assert.equal('password' in saved, false);
    if (process.platform !== 'win32') assert.equal(statSync(authFile(dir)).mode & 0o777, 0o600);
    assert.deepEqual(leftovers(dir), []);
  }

  // save() itself: when the new file cannot be written, the one already there is untouched.
  {
    const dir = home(true); dirs.push(dir);
    const manager = new AuthManager();
    manager.configPath = join(dir, '.reddit-mcp-buddy');
    mkdirSync(`${authFile(dir)}.${process.pid}.tmp`);
    await assert.rejects(manager.save({ clientId: 'x', clientSecret: 'y' }), /Failed to save auth configuration/);
    assert.equal(readFileSync(authFile(dir), 'utf8'), SAVED);
  }

  console.log('AUTH-SETUP: pass (refused, unreachable and successful --auth logins; saved credentials kept on failure)');
} finally {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}
