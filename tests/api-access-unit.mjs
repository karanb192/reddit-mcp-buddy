import assert from 'node:assert/strict';
import { RedditAPI } from '../dist/services/reddit-api.js';
import { CacheManager } from '../dist/core/cache.js';

const originalFetch = globalThis.fetch;
const originalSetTimeout = globalThis.setTimeout;
const caches = [];
function client() {
  const cache = new CacheManager();
  caches.push(cache);
  return new RedditAPI({
    authManager: { isAuthenticated: () => true, getHeaders: async () => ({}) },
    rateLimiter: { canMakeRequest: () => true, recordRequest() {} },
    cacheManager: cache,
  });
}

try {
  const waits = [];
  globalThis.setTimeout = (callback, delay, ...args) => {
    waits.push(delay);
    return originalSetTimeout(callback, delay === 10000 ? delay : 0, ...args);
  };
  for (const status of [429, 503]) {
    for (const headers of [{ 'x-ratelimit-reset': '43' }, { 'retry-after': '120' }, { 'retry-after': '6' }]) {
      if (status === 503 && headers['x-ratelimit-reset']) continue;
      const expectedWait = headers['x-ratelimit-reset'] ? '44s' : headers['retry-after'] + 's';
      for (const read of [api => api.browseSubreddit('programming'), api => api.search('test')]) {
        let calls = 0;
        globalThis.fetch = async () => { calls++; return new Response('', { status, headers }); };
        await assert.rejects(read(client()), error => error.status === status && error.message.includes('Retry in ' + expectedWait));
        assert.equal(calls, 1, 'long waits must not trigger a retry');
      }
    }
  }
  assert.ok(waits.every(delay => delay === 10000), 'only fetch timeouts, never long retry timers, should be scheduled');
  {
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      if (calls === 1) return new Response('', { status: 503, headers: { 'x-ratelimit-reset': '300' } });
      return Response.json({ data: { children: [] } });
    };
    await client().search('test');
    assert.equal(calls, 2, 'quota reset on 503 must not suppress transient recovery');
  }
  // Every read goes to the OAuth host, and a 403 there is about the subreddit.
  {
    const urls = [];
    globalThis.fetch = async url => { urls.push(String(url)); return new Response('blocked', { status: 403 }); };
    await assert.rejects(client().browseSubreddit('programming', 'rising'),
      error => error.status === 403 && /private, quarantined, or doesn't exist/.test(error.message));
    assert.deepEqual(urls.map(url => new URL(url).host), ['oauth.reddit.com']);
  }
  const parsing = client();
  assert.equal(parsing.getRetryAfterDelay(new Response('', { headers: { 'retry-after': 'invalid' } })), null);
  assert.equal(parsing.getRetryAfterDelay(new Response('', { headers: { 'retry-after': '-1' } })), null);
  assert.equal(parsing.getRateLimitResetDelay(new Response('', { headers: { 'x-ratelimit-reset': 'Infinity' } })), null);
  const dateDelay = parsing.getRetryAfterDelay(new Response('', { headers: { 'retry-after': new Date(Date.now() + 60000).toUTCString() } }));
  assert.ok(dateDelay > 58000 && dateDelay <= 60000);
  console.log('API-ACCESS: pass');
} finally {
  globalThis.fetch = originalFetch;
  globalThis.setTimeout = originalSetTimeout;
  for (const cache of caches) cache.destroy();
}
