import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { RedditTools, getPostDetailsSchema, cutText, charCount } from '../dist/tools/index.js';
import { createMCPServer } from '../dist/mcp-server.js';

for (const key of Object.keys(process.env)) {
  if (key.startsWith('REDDIT_')) delete process.env[key];
}
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('network is not allowed in this test'); };

// ── cutText ──────────────────────────────────────────────────────────────────
assert.equal(cutText('short', 100), 'short');
assert.equal(cutText('abcdef', 3), 'abc');
assert.equal(cutText('ab😀cd', 2), 'ab');
assert.equal(cutText('ab😀cd', 3), 'ab😀', 'an emoji is one code point and a cut never splits a code point');
assert.equal(cutText('ab😀cd', 4), 'ab😀c');
assert.equal(cutText('😀😀😀', 2), '😀😀');
assert.equal(charCount('ab😀cd'), 5);
assert.equal(charCount(''), 0);

// ── get_post_details ─────────────────────────────────────────────────────────
const BODY = 'x'.repeat(2500) + 'THE-END';
const LONG_COMMENT = 'c'.repeat(800) + 'COMMENT-END';
const listing = (body = BODY) => [
  { kind: 'Listing', data: { children: [{ kind: 't3', data: {
    id: 'p1', title: 'T', author: 'a', subreddit: 'sub', score: 1, num_comments: 2, created_utc: 1,
    url: 'https://www.reddit.com/r/sub/comments/p1/t/', permalink: '/r/sub/comments/p1/t/', is_self: true, over_18: false, selftext: body,
  } }] } },
  { kind: 'Listing', data: { children: [
    { kind: 't1', data: { id: 'c1', author: 'u', body: LONG_COMMENT, score: 1, created_utc: 1, depth: 0, permalink: '/c1', replies: '' } },
    { kind: 't1', data: { id: 'c2', author: 'u', body: 'short one', score: 1, created_utc: 1, depth: 0, permalink: '/c2', replies: '' } },
  ] } },
];
function tools(body) {
  const api = { getPost: async () => listing(body) };
  return new RedditTools(api);
}
const parse = extra => getPostDetailsSchema.parse({ post_id: 'p1', subreddit: 'sub', ...extra });

// defaults are unchanged: 1000 and 500, now with markers
{
  const out = await tools().getPostDetails(parse({}));
  assert.equal(out.post.content.length, 1000);
  assert.equal(out.post.content_truncated, true);
  assert.equal(out.post.content_length, BODY.length);
  const [c1, c2] = out.top_comments;
  assert.equal(c1.body.length, 500);
  assert.equal(c1.body_truncated, true);
  assert.equal(c2.body, 'short one');
  assert.equal('body_truncated' in c2, false, 'no marker on comments that fit');
}

// raised limits return everything and drop the markers
{
  const out = await tools().getPostDetails(parse({ max_content_chars: 40000, max_comment_chars: 10000 }));
  assert.equal(out.post.content, BODY);
  assert.ok(out.post.content.endsWith('THE-END'));
  assert.equal('content_truncated' in out.post, false);
  assert.equal('content_length' in out.post, false);
  assert.ok(out.top_comments[0].body.endsWith('COMMENT-END'));
  assert.equal('body_truncated' in out.top_comments[0], false);
}

// a post that fits has no marker; a link post with no text stays as it was
{
  let out = await tools('short body').getPostDetails(parse({}));
  assert.equal(out.post.content, 'short body');
  assert.equal('content_truncated' in out.post, false);
  out = await tools('').getPostDetails(parse({}));
  assert.equal(out.post.content, '');
  assert.equal('content_truncated' in out.post, false);
}

// a null post body returns the post, as it did before this option existed
{
  const out = await tools(null).getPostDetails(parse({}));
  assert.equal(out.post.content, undefined);
  assert.equal('content_truncated' in out.post, false);
  assert.equal(out.top_comments.length, 2);
}

// at the 40000 maximum, a post of 40000 characters ending in an emoji comes back whole
{
  const edge = 'x'.repeat(39999) + '😀';
  const out = await tools(edge).getPostDetails(parse({ max_content_chars: 40000 }));
  assert.equal(out.post.content, edge);
  assert.equal('content_truncated' in out.post, false);
  const cut = await tools(edge).getPostDetails(parse({ max_content_chars: 39999 }));
  assert.equal(cut.post.content, 'x'.repeat(39999));
  assert.equal(cut.post.content_truncated, true);
  assert.equal(cut.post.content_length, 40000, 'length counts characters, not UTF-16 units');
}

// callers that skip the schema get the old limits
{
  const out = await tools().getPostDetails({ post_id: 'p1', subreddit: 'sub', comment_limit: 20, comment_sort: 'best', comment_depth: 3, extract_links: false, max_top_comments: 5 });
  assert.equal(out.post.content.length, 1000);
  assert.equal(out.top_comments[0].body.length, 500);
}

// extract_links reads each comment's full text, whatever max_comment_chars cuts from the body
{
  const linked = 'w'.repeat(600) + ' https://example.com/late-link';
  const midCut = 'v'.repeat(90) + ' https://example.com/a/long/path?q=1';
  const api = { getPost: async () => {
    const l = listing();
    l[1].data.children[0].data.body = linked;
    l[1].data.children[1].data.body = midCut;
    return l;
  } };
  const t = new RedditTools(api);
  const want = ['https://example.com/late-link', 'https://example.com/a/long/path?q=1'];
  assert.deepEqual((await t.getPostDetails(parse({ extract_links: true }))).extracted_links, want);
  const short = await t.getPostDetails(parse({ extract_links: true, max_comment_chars: 100 }));
  assert.deepEqual(short.extracted_links, want, 'a URL cut in the body is still whole in extracted_links');
  assert.equal(short.top_comments[1].body_truncated, true);
}

// input bounds
assert.throws(() => parse({ max_content_chars: 99 }));
assert.throws(() => parse({ max_content_chars: 40001 }));
assert.throws(() => parse({ max_comment_chars: 10001 }));
assert.throws(() => parse({ max_content_chars: 1500.5 }));

// the tool definition lists both fields and explains the marker
{
  const { server, cacheManager } = await createMCPServer();
  const client = new Client({ name: 'post-text-length-unit', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(b), client.connect(a)]);
    const def = (await client.listTools()).tools.find(t => t.name === 'get_post_details');
    assert.equal(def.inputSchema.properties.max_content_chars.maximum, 40000);
    assert.equal(def.inputSchema.properties.max_comment_chars.maximum, 10000);
    assert.match(def.description, /content_truncated/);
  } finally {
    await client.close();
    cacheManager.destroy?.();
  }
}

globalThis.fetch = originalFetch;
console.log('POST-TEXT-LENGTH: pass');
process.exit(0);
