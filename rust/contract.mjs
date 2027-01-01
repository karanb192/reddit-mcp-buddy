// Run from the checkout after npm ci. Only the TypeScript metadata is needed at build time here.
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strict as assert } from 'node:assert';

const home = mkdtempSync(join(tmpdir(), 'buddy-contract-'));
try {
  process.env.HOME = process.env.USERPROFILE = home;
  for (const key of Object.keys(process.env)) if (key.startsWith('REDDIT_')) delete process.env[key];
  globalThis.fetch = () => { throw new Error('Offline test'); };
  const { createMCPServer } = await import('../src/mcp-server.ts');
  const { RedditTools, extractUrls } = await import('../src/tools/index.ts');
  const { LOGGED_OUT_ENDED_MESSAGE } = await import('../src/services/reddit-api.ts');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const tools = new RedditTools({});
  for (const [input, expected] of JSON.parse(readFileSync(new URL('./links.json', import.meta.url)))) {
    assert.deepEqual(extractUrls(input), expected, input);
  }
  const metadata = { access: LOGGED_OUT_ENDED_MESSAGE, instructions: {}, terms: {} };
  for (const mode of ['ask', 'never', 'always', 'write']) {
    const write = mode === 'write';
    const { server, handlers } = await createMCPServer({
      tools, rateLimit: 60, cacheTTL: 300000, writeStatus: { enabled: write },
      writeTools: {}, actingUser: 'example_user', nsfwMode: write ? 'ask' : mode,
    }, { transport: 'stdio' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'contract', version: '1' });
    await server.connect(a);
    await client.connect(b);
    const instructions = client.getInstructions();
    if (write) {
      metadata.tools = (await handlers['tools/list']()).tools;
      metadata.posting = instructions.slice(instructions.indexOf('POSTING'));
    } else {
      metadata.instructions[mode] = instructions;
      const names = (await handlers['tools/list']()).tools.map(t => t.name);
      for (const name of ['create_post', 'add_comment', 'subreddit_rules']) assert(!names.includes(name));
      metadata.readOnly ??= names;
      assert.deepEqual(names, metadata.readOnly);
    }
    await client.close();
    await server.close();
  }
  for (const term of ['karma', 'cake day', 'ama', 'eli5', 'til', 'op', 'repost', 'brigading', '/s', 'banana for scale', 'unknown']) {
    metadata.terms[term] = await tools.redditExplain({ term });
  }
  if (process.argv.includes('--print')) console.log(JSON.stringify(metadata, null, 2));
  else assert.deepEqual(JSON.parse(readFileSync(new URL('./contract.json', import.meta.url))), metadata);
} finally {
  rmSync(home, { recursive: true, force: true });
}
