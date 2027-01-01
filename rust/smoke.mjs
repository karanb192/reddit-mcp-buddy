import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const home = mkdtempSync(join(tmpdir(), 'buddy-smoke-'));
const env = { HOME: home, USERPROFILE: home, REDDIT_BUDDY_WRITE: 'true' };
const command = resolve(process.argv[2] ?? 'rust/target/debug/reddit-mcp-buddy');
const contract = JSON.parse(readFileSync(new URL('./contract.json', import.meta.url)));

async function check(transport) {
  const client = new Client({ name: 'smoke', version: '1' });
  try {
    await client.connect(transport);
    assert.deepEqual((await client.listTools()).tools, contract.tools.filter(t => contract.readOnly.includes(t.name)));
    const call = (name, args) => client.callTool({ name, arguments: args });
    const result = await call('reddit_explain', { term: 'AMA' });
    assert.deepEqual(JSON.parse(result.content[0].text), contract.terms.ama);
    const read = await call('browse_subreddit', { subreddit: 'news' });
    assert.equal(read.isError, true);
    assert.equal(read.content[0].text, 'Error: ' + contract.access);
    const hidden = await call('add_comment', {});
    assert.equal(hidden.content[0].text, 'Error: Unknown tool: add_comment');
    await assert.rejects(call('reddit_explain', { term: 'ama', extra: Array(1000).fill(1) }), /1000/);
  } finally {
    await client.close();
  }
}

let child;
try {
  await check(new StdioClientTransport({ command, env, stderr: 'pipe' }));
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  const url = new URL('http://127.0.0.1:' + port + '/mcp');
  child = spawn(command, ['--http'], {
    env: { ...env, REDDIT_BUDDY_PORT: String(port), REDDIT_BUDDY_ALLOWED_ORIGINS: 'https://example.org' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const started = once(child.stderr, 'data');
  await started;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error('Listener exited');
    if (await fetch(new URL('/health', url)).then(r => r.ok, () => false)) break;
    await delay(20);
  }
  const status = (headers, body = '{}') => new Promise((resolve, reject) => {
    request(url, { method: 'POST', headers }, res => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject).end(body);
  });
  for (const body of ['', 'invalid']) {
    assert.equal(await status({ 'Content-Type': 'application/json' }, body), 400);
  }
  assert.equal(await status({ 'Content-Type': 'application/json' }), 406);
  assert.equal(await status({ Host: 'untrusted.example' }), 403);
  assert.equal(await status({ Origin: 'https://untrusted.example' }), 403);
  assert.equal((await fetch(url)).status, 405);
  const cors = await fetch(url, { method: 'OPTIONS', headers: { Origin: 'https://example.org' } });
  assert.equal(cors.headers.get('access-control-allow-origin'), 'https://example.org');
  await Promise.all([check(new StreamableHTTPClientTransport(url)), check(new StreamableHTTPClientTransport(url))]);
  console.log('MCP SDK stdio and concurrent HTTP clients passed');
} finally {
  if (child && child.exitCode === null) {
    const exit = once(child, 'exit');
    child.kill();
    await exit;
  }
  rmSync(home, { recursive: true, force: true });
}
