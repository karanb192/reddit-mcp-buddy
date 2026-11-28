import assert from 'node:assert/strict';
import { RedditAPI } from '../dist/services/reddit-api.js';
import { RedditTools, isShareLink } from '../dist/tools/index.js';
import { CacheManager } from '../dist/core/cache.js';

for (const key of Object.keys(process.env)) {
  if (key.startsWith('REDDIT_')) delete process.env[key];
}
const originalFetch = globalThis.fetch;

// ── which links count as share links ─────────────────────────────────────────
for (const yes of [
  'https://www.reddit.com/r/sideloaded/s/diiXM8Hv6p',
  'https://reddit.com/r/sideloaded/s/diiXM8Hv6p/',
  'https://old.reddit.com/r/a_b/s/Abc123?utm_source=share#x',
  'http://m.reddit.com/r/ClaudeAI/s/xyz',
  'reddit.com/r/test/s/code1',
]) assert.equal(isShareLink(yes), true, yes);
for (const no of [
  'https://www.reddit.com/r/sideloaded/comments/1xui0fr/title/',
  'https://redd.it/1xui0fr',
  'https://www.reddit.com/s/diiXM8Hv6p',
  'https://www.reddit.com/r/sideloaded/s/',
  'https://www.reddit.com/r/sideloaded/s/abc/extra',
  'https://evil.example/r/sideloaded/s/abc',
  'https://www.reddit.com.evil.example/r/sideloaded/s/abc',
]) assert.equal(isShareLink(no), false, no);

// ── resolveShareLink ─────────────────────────────────────────────────────────
let requests = [];
function mockFetch(route) {
  requests = [];
  globalThis.fetch = async (url, init = {}) => {
    requests.push({ url: String(url), init });
    return route(String(url), init);
  };
}
const redirect = (location, status = 301) => new Response(null, { status, headers: location ? { location } : {} });
const FULL = 'https://www.reddit.com/r/sideloaded/comments/1xui0fr/i_found_a_way/';

let allow = true;
let recorded = 0;
function makeApi() {
  const cache = new CacheManager();
  const api = new RedditAPI({
    authManager: { isAuthenticated: () => true, getHeaders: async () => ({ Authorization: 'Bearer SECRET' }) },
    rateLimiter: { canMakeRequest: () => allow, recordRequest() { recorded++; }, getErrorMessage: () => 'rate limit reached' },
    cacheManager: cache,
  });
  return { api, cache };
}
const { api, cache } = makeApi();
const LINK = 'https://www.reddit.com/r/sideloaded/s/diiXM8Hv6p';

mockFetch(() => redirect(`${FULL}?share_id=abc&utm_source=share`));
assert.equal(await api.resolveShareLink(LINK + '?utm_source=share'), FULL, 'tracking query is dropped');
assert.equal(requests.length, 1);
assert.equal(requests[0].url, LINK, 'only the canonical share URL is requested');
assert.equal(requests[0].init.redirect, 'manual');
assert.equal(requests[0].init.headers.Authorization, undefined, 'no credentials are sent');
assert.equal(recorded, 1, 'counts as one request');

// second call is served from the cache
mockFetch(() => { throw new Error('must not be called'); });
assert.equal(await api.resolveShareLink(LINK), FULL);
assert.equal(requests.length, 0);
assert.equal(recorded, 1);

// a relative redirect is read against reddit.com
{
  const { api: a } = makeApi();
  mockFetch(() => redirect('/r/sideloaded/comments/1xui0fr/t/', 307));
  assert.equal(await a.resolveShareLink(LINK), 'https://www.reddit.com/r/sideloaded/comments/1xui0fr/t/');
}

const failures = [
  ['an unknown code redirects to the subreddit page', () => redirect('https://www.reddit.com/r/sideloaded/', 307), /expired or unknown/],
  ['a redirect to another host is refused', () => redirect('https://evil.example/r/x/comments/1/t/'), /redirected away from reddit\.com/],
  ['a look-alike host is refused', () => redirect('https://reddit.com.evil.example/r/x/comments/1/t/'), /redirected away from reddit\.com/],
  ['http is refused', () => redirect('http://www.reddit.com/r/x/comments/1/t/'), /redirected away from reddit\.com/],
  ['a 403 block says there was no redirect', () => new Response('blocked', { status: 403 }), /HTTP 403, no redirect/],
  ['a 200 with no redirect', () => new Response('<html>', { status: 200 }), /HTTP 200, no redirect/],
  ['a redirect without a location', () => redirect(null), /no redirect/],
];
for (const [name, route, pattern] of failures) {
  const { api: a } = makeApi();
  mockFetch(route);
  await assert.rejects(a.resolveShareLink(LINK), pattern, name);
  await assert.rejects(a.resolveShareLink(LINK), pattern, name + ' (not cached as a success)');
  assert.equal(requests.length, 2);
}
{
  const { api: a } = makeApi();
  mockFetch(() => redirect('https://evil.example/r/x/comments/1/t/'));
  await assert.rejects(a.resolveShareLink(LINK), /Open it in a browser and pass the full/, 'the error tells the caller what to do');
}

await assert.rejects(api.resolveShareLink('https://www.reddit.com/r/sideloaded/comments/1/t/'), /Not a Reddit share link/);

allow = false;
{
  const { api: a } = makeApi();
  mockFetch(() => { throw new Error('must not be called'); });
  await assert.rejects(a.resolveShareLink(LINK), /rate limit reached/);
  assert.equal(requests.length, 0);
}
allow = true;

// ── get_post_details accepts a share link ────────────────────────────────────
{
  const { api: a } = makeApi();
  const asked = [];
  a.getPost = async (id, opts) => {
    asked.push(id);
    return [
      { kind: 'Listing', data: { children: [{ kind: 't3', data: { id: '1xui0fr', title: 'T', author: 'a', subreddit: 'sideloaded', score: 1, num_comments: 0, created_utc: 1, url: 'u', permalink: '/r/sideloaded/comments/1xui0fr/t/', is_self: true, over_18: false, selftext: 'hello' } }] } },
      { kind: 'Listing', data: { children: [] } },
    ];
  };
  mockFetch(() => redirect(`${FULL}?share_id=1`));
  const tools = new RedditTools(a);
  const out = await tools.getPostDetails({ url: LINK, comment_limit: 20, comment_sort: 'best', comment_depth: 3, extract_links: false, max_top_comments: 5 });
  assert.deepEqual(asked, ['sideloaded_1xui0fr']);
  assert.equal(out.post.id, '1xui0fr');
  assert.equal(requests.length, 1);

  // an ordinary post URL makes no extra request
  mockFetch(() => { throw new Error('must not be called'); });
  await tools.getPostDetails({ url: FULL, comment_limit: 20, comment_sort: 'best', comment_depth: 3, extract_links: false, max_top_comments: 5 });
  assert.equal(requests.length, 0);
  assert.deepEqual(asked, ['sideloaded_1xui0fr', 'sideloaded_1xui0fr']);

  // a share link that cannot be resolved fails with the tool's error, not "Invalid Reddit URL"
  mockFetch(() => redirect('https://www.reddit.com/r/sideloaded/', 307));
  await assert.rejects(
    tools.getPostDetails({ url: 'https://www.reddit.com/r/sideloaded/s/neverseen', comment_limit: 20, comment_sort: 'best', comment_depth: 3, extract_links: false, max_top_comments: 5 }),
    /Could not resolve the Reddit share link/,
  );
}

cache.destroy?.();
globalThis.fetch = originalFetch;
console.log('SHARE-LINK: pass');
process.exit(0);
