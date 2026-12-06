// scripts/verify-mcpb.mjs against small hand-made bundles: one that starts, and one per way a bundle can break.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

if (spawnSync('zip', ['-v']).status !== 0 || spawnSync('unzip', ['-v']).status !== 0) {
  console.log('VERIFY-MCPB: skipped (zip or unzip not installed)');
  process.exit(0);
}

const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
const verifier = resolve('scripts/verify-mcpb.mjs');
const work = mkdtempSync(join(tmpdir(), 'verify-mcpb-unit-'));

// A stdio server that answers initialize with the given version and lists one tool. Like a strict client
// would expect, it exits if the setting's default did not arrive or if tools/list comes before the
// initialized notification.
const server = (v) => `
if (process.env.MODE !== 'ask') process.exit(3);
let buf = '';
let initialized = false;
process.stdin.on('data', d => {
  buf += d;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const msg = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1);
    const reply = r => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: r }) + '\\n');
    if (msg.method === 'initialize') reply({ protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 't', version: '${v}' } });
    if (msg.method === 'notifications/initialized') initialized = true;
    if (msg.method === 'tools/list') {
      if (!initialized) process.exit(4);
      reply({ tools: [{ name: 'get_post_details', inputSchema: { type: 'object' } }] });
    }
  }
});`;

function bundle(name, { manifest = {}, index = server(version), cli = `console.log('Reddit MCP Buddy v${version}')` } = {}) {
  const dir = join(work, name);
  mkdirSync(join(dir, 'dist'), { recursive: true });
  const m = {
    version,
    server: { type: 'node', entry_point: 'dist/index.js', mcp_config: { command: 'node', args: ['${__dirname}/dist/index.js'], env: { MODE: '${user_config.mode}' } } },
    user_config: { mode: { type: 'string', default: 'ask' } },
    ...manifest,
  };
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(m));
  writeFileSync(join(dir, 'dist', 'index.js'), index);
  writeFileSync(join(dir, 'dist', 'cli.js'), cli);
  execFileSync('zip', ['-qr', join(work, `${name}.mcpb`), '.'], { cwd: dir });
  return join(work, `${name}.mcpb`);
}
const verify = file => spawnSync(process.execPath, [verifier, file], { encoding: 'utf8', env: { ...process.env, VERIFY_MCPB_TIMEOUT_MS: '2000' } });
const withEnv = env => ({ server: { type: 'node', entry_point: 'dist/index.js', mcp_config: { command: 'node', args: ['${__dirname}/dist/index.js'], env } } });

try {
  const good = verify(bundle('good'));
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /starts on its own/);

  const broken = [
    ['wrong manifest version', { manifest: { version: '0.0.0' } }, /manifest\.json says 0\.0\.0/],
    ['cli prints another version', { cli: "console.log('Reddit MCP Buddy v0.0.0')" }, /cli\.js --version printed/],
    ['cli prints a prerelease of the version', { cli: `console.log('Reddit MCP Buddy v${version}-beta.1')` }, /cli\.js --version printed/],
    ['cli prints another version with ours as build metadata', { cli: `console.log('Reddit MCP Buddy v2.0.0-rc.1+${version}')` }, /cli\.js --version printed/],
    ['cli hangs on --version', { cli: 'setInterval(() => {}, 1000);' }, /--version gave no answer in 2 s/],
    ['setting default missing', { manifest: { user_config: { mode: { type: 'string' } } } }, /exited|before answering/],
    ['missing dependency', { index: "import 'not-installed-anywhere';" }, /exited|before answering/],
    ['typo in launch args', { manifest: { server: { type: 'node', entry_point: 'dist/index.js', mcp_config: { command: 'node', args: ['${__dirname}/dist/indx.js'] } } } }, /exited|before answering/],
    ['misspelled setting', { manifest: withEnv({ MODE: '${user_config.mdoe}' }) }, /does not declare/],
    ['inherited name as a setting', { manifest: withEnv({ MODE: '${user_config.constructor}' }) }, /does not declare/],
    ['server reports another version', { index: server('0.0.0') }, /initialize reported/],
    ['server never answers', { index: 'setInterval(() => {}, 1000);' }, /no answer in 2 s/],
  ];
  for (const [name, parts, why] of broken) {
    const r = verify(bundle(name.replace(/\W+/g, '-'), parts));
    assert.equal(r.status, 1, `${name}: expected a failure`);
    assert.match(r.stderr, why, name);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
console.log('VERIFY-MCPB: pass');
