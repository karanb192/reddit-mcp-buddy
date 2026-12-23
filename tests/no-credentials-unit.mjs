import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RedditAPI, LOGGED_OUT_ENDED_MESSAGE, LoggedOutAccessEndedError } from '../dist/services/reddit-api.js';
import { RedditTools } from '../dist/tools/index.js';
import { CacheManager } from '../dist/core/cache.js';
import { createMCPServer } from '../dist/mcp-server.js';

const originalEnv = { ...process.env };
const testHome = mkdtempSync(join(tmpdir(), 'reddit-no-credentials-'));
// Clearing env credentials alone still lets AuthManager load a developer's saved --auth config.
process.env.HOME = testHome;
process.env.USERPROFILE = testHome;
for (const name of Object.keys(process.env)) {
  if (name.startsWith('REDDIT_')) delete process.env[name];
}

const originalFetch = globalThis.fetch;
const caches = [];
let fetchCalls = 0;

function client({ authenticated = false } = {}) {
  const cache = new CacheManager();
  caches.push(cache);
  const api = new RedditAPI({
    authManager: { isAuthenticated: () => authenticated, getHeaders: async () => ({}), getUserAgent: () => 'test' },
    rateLimiter: { canMakeRequest: () => true, recordRequest() {} },
    cacheManager: cache,
  });
  return { api, cache };
}

const misleading = /does not exist|not found|private|quarantined|nsfw|inaccessible|rate.limit/i;
const needsCredentials = error =>
  error instanceof LoggedOutAccessEndedError && error.message === LOGGED_OUT_ENDED_MESSAGE && error.status === 403;
const emptyListing = { kind: 'Listing', data: { children: [], after: null, before: null } };

try {
  for (const fact of ['2026-11-13', '2026-10-31', 'existing approved Reddit API credentials', 'https://developers.reddit.com/app-registration', '2027-01-12']) {
    assert.ok(LOGGED_OUT_ENDED_MESSAGE.includes(fact), `the message must state ${fact}`);
  }
  assert.ok(!misleading.test(LOGGED_OUT_ENDED_MESSAGE));
  assert.ok(!/apply|request access/i.test(LOGGED_OUT_ENDED_MESSAGE), 'new users cannot apply any more');

  // Without credentials every read says so, and Reddit is never contacted.
  globalThis.fetch = async () => { fetchCalls++; return Response.json(emptyListing); };
  const { api, cache } = client();
  const reads = {
    browseSubreddit: () => api.browseSubreddit('programming', 'hot'),
    'browseSubreddit (r/all)': () => api.browseSubreddit('all', 'rising'),
    search: () => api.search('test'),
    'getPost (id)': () => api.getPost('abc123'),
    'getPost (URL)': () => api.getPost('https://www.reddit.com/r/programming/comments/abc123/t/'),
    resolveShareLink: () => api.resolveShareLink('https://www.reddit.com/r/programming/s/AbCdEf123'),
    getUser: () => api.getUser('spez'),
    getUserPosts: () => api.getUserPosts('spez'),
    getSubreddit: () => api.getSubreddit('programming'),
    searchSubreddits: () => api.searchSubreddits('python', 10, false),
    getSubredditsByName: () => api.getSubredditsByName(['programming']),
    getTrending: () => api.getTrending(),
    getPostInfoFresh: () => api.getPostInfoFresh('abc123'),
    fetchImage: () => api.fetchImage('https://i.redd.it/abc.png', 1000),
    get: () => api.get('/r/programming/about.json'),
  };
  for (const [name, read] of Object.entries(reads)) {
    await assert.rejects(read(), needsCredentials, name);
  }
  assert.equal(fetchCalls, 0, 'no request may reach Reddit without credentials');

  // A cached response is not served either.
  cache.set(CacheManager.createKey('subreddit', 'programming', 'hot', 10, undefined, undefined), emptyListing);
  cache.set(CacheManager.createKey('search', 'q', undefined, 'relevance', 'all', 10, undefined, 'sfw'), emptyListing);
  await assert.rejects(api.browseSubreddit('programming'), needsCredentials);
  await assert.rejects(api.search('q'), needsCredentials);
  const cachedReads = client({ authenticated: true });
  cachedReads.cache.set(CacheManager.createKey('subreddit', 'programming', 'hot', 10, undefined, undefined), emptyListing);
  cachedReads.cache.set(CacheManager.createKey('search', 'q', undefined, 'relevance', 'all', 10, undefined, 'sfw'), emptyListing);
  await cachedReads.api.browseSubreddit('programming');
  await cachedReads.api.search('q');
  assert.equal(fetchCalls, 0, 'those keys are the ones the reads use');

  // With credentials the same reads go to Reddit's OAuth host.
  const hosts = [];
  globalThis.fetch = async url => { fetchCalls++; hosts.push(new URL(String(url)).host); return Response.json(emptyListing); };
  const authed = client({ authenticated: true }).api;
  await authed.browseSubreddit('programming');
  await authed.search('test');
  assert.equal(fetchCalls, 2);
  const authedSearch = await new RedditTools(authed).searchReddit({
    query: 'test', subreddits: ['programming', 'javascript'], limit: 10,
  });
  assert.equal(authedSearch.total_results, 0);
  assert.equal(fetchCalls, 4);
  assert.deepEqual([...new Set(hosts)], ['oauth.reddit.com']);
  const browsed = await new RedditTools(authed).browseSubreddit({ subreddit: 'programming', sort: 'hot', limit: 10, include_nsfw: false, include_subreddit_info: false });
  assert.equal(browsed.data_source, 'api', 'browse_subreddit keeps its data_source field');

  // An ordinary failure of one subreddit still allows a partial result; missing credentials never do.
  for (const failure of [new Error('subreddit unavailable'), new LoggedOutAccessEndedError()]) {
    const partialTools = new RedditTools({
      search: async (_query, { subreddit }) => {
        if (subreddit === 'javascript') throw failure;
        return emptyListing;
      },
    });
    const search = partialTools.searchReddit({ query: 'test', subreddits: ['programming', 'javascript'], limit: 10 });
    if (failure instanceof LoggedOutAccessEndedError) {
      await assert.rejects(search, needsCredentials, 'missing credentials take precedence over a partial result');
    } else {
      assert.equal((await search).total_results, 0, 'ordinary subreddit failures still allow partial results');
    }
  }

  // Through the tools layer: reddit_explain is offline and keeps working; the Reddit tools give the message.
  const tools = new RedditTools(client().api);
  const explained = await tools.redditExplain({ term: 'karma' });
  assert.ok(explained.definition);
  await assert.rejects(tools.browseSubreddit({ subreddit: 'programming', sort: 'hot', limit: 5, include_nsfw: false, include_subreddit_info: true }), needsCredentials);
  // get_post_images with the post already in hand: missing credentials are the answer, not a list of skipped images.
  const inHand = client().api;
  inHand.getPost = async () => [
    { kind: 'Listing', data: { children: [{ kind: 't3', data: { id: 'p1', title: 'T', subreddit: 'sub', permalink: '/r/sub/comments/p1/t/', url: 'https://i.redd.it/a.png', post_hint: 'image', over_18: false } }] } },
    emptyListing,
  ];
  await assert.rejects(new RedditTools(inHand).getPostImages({ post_id: 'p1', include_comments: false, max_images: 4, max_width: 1600 }), needsCredentials);

  // Through the MCP handler, as a client sees it, with the startup message on stderr.
  fetchCalls = 0;
  globalThis.fetch = async () => { fetchCalls++; return new Response('', { status: 404 }); };
  const logged = [];
  const originalError = console.error;
  console.error = (...args) => logged.push(args.join(' '));
  let mcp;
  try {
    mcp = await createMCPServer();
  } finally {
    console.error = originalError;
  }
  caches.push(mcp.cacheManager);
  assert.ok(logged.some(line => line.includes(LOGGED_OUT_ENDED_MESSAGE)), 'startup must say that credentials are needed');
  for (const [name, args] of [
    ['browse_subreddit', { subreddit: 'notreal999xyz' }],
    ['search_reddit', { query: 'test' }],
    ['search_reddit', { query: 'test', subreddits: ['programming'] }],
    ['search_reddit', { query: 'test', subreddits: ['programming', 'javascript'] }],
    ['get_post_details', { post_id: 'abc123' }],
    ['get_post_images', { post_id: 'abc123' }],
    ['get_post_images', { post_id: 'abc123', subreddit: 'programming', include_comments: true }],
    ['user_analysis', { username: 'spez' }],
    ['find_subreddits', { query: 'test', candidates: ['programming'] }],
  ]) {
    const response = await mcp.handlers['tools/call']({ name, arguments: args });
    assert.equal(response.isError, true, name);
    assert.equal(response.content[0].text, `Error: ${LOGGED_OUT_ENDED_MESSAGE}`, name);
  }
  const offline = await mcp.handlers['tools/call']({ name: 'reddit_explain', arguments: { term: 'karma' } });
  assert.ok(!offline.isError && offline.content[0].text.includes('definition'));
  assert.equal(fetchCalls, 0);

  console.log('NO-CREDENTIALS: pass');
} finally {
  globalThis.fetch = originalFetch;
  for (const c of caches) c.destroy();
  process.env = originalEnv;
  rmSync(testHome, { recursive: true, force: true });
}
