import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { RedditAPI, ImageFetchError } from '../dist/services/reddit-api.js';
import {
  extractPostImages,
  extractCommentImages,
  renditionsToTry,
  isAllowedImageUrl,
  sharedPostChain,
} from '../dist/services/post-images.js';
import { RedditTools, getPostImagesSchema } from '../dist/tools/index.js';
import { CacheManager } from '../dist/core/cache.js';
import { createMCPServer } from '../dist/mcp-server.js';

// createMCPServer loads AuthManager: keep it away from a developer's saved --auth config.
const testHome = mkdtempSync(join(tmpdir(), 'reddit-post-images-'));
process.env.HOME = testHome;
process.env.USERPROFILE = testHome;
for (const key of Object.keys(process.env)) {
  if (key.startsWith('REDDIT_')) delete process.env[key];
}
const originalFetch = globalThis.fetch;

// ── allowlist ────────────────────────────────────────────────────────────────
assert.equal(isAllowedImageUrl('https://i.redd.it/a.png'), true);
assert.equal(isAllowedImageUrl('https://preview.redd.it/a.png?width=640&s=x'), true);
assert.equal(isAllowedImageUrl('https://external-preview.redd.it/a.jpg'), true);
assert.equal(isAllowedImageUrl('http://i.redd.it/a.png'), false, 'https only');
assert.equal(isAllowedImageUrl('https://i.redd.it.evil.com/a.png'), false, 'host must match exactly');
assert.equal(isAllowedImageUrl('https://evil.com/i.redd.it/a.png'), false);
assert.equal(isAllowedImageUrl('https://i.imgur.com/a.png'), false);
assert.equal(isAllowedImageUrl('not a url'), false);

// ── extraction ───────────────────────────────────────────────────────────────
const preview = (id, w) => `https://preview.redd.it/${id}.png?width=${w}&s=sig${w}`;

// single image post: the original plus Reddit's resized copies, largest first
{
  const { candidates, skipped } = extractPostImages({
    url: 'https://i.redd.it/abc.png',
    post_hint: 'image',
    preview: { images: [{ source: { url: preview('abc', 3000).replace(/&/g, '&amp;'), width: 3000, height: 2000 }, resolutions: [
      { url: preview('abc', 320), width: 320, height: 213 },
      { url: preview('abc', 1080), width: 1080, height: 720 },
    ] }] },
  });
  assert.equal(candidates.length, 1);
  assert.equal(skipped.length, 0);
  assert.deepEqual(candidates[0].renditions.map(r => r.width), [3000, 3000, 1080, 320]);
  assert.ok(!candidates[0].renditions.some(r => r.url.includes('&amp;')), 'escaped ampersands are undone');
}

// gallery: follows gallery_data order, captions kept, animations and failed uploads skipped
{
  const meta = (id, e = 'Image', status = 'valid') => ({
    status, e, s: { u: `https://preview.redd.it/${id}.jpg?x=1`, x: 2000, y: 1000 },
    p: [{ u: `https://preview.redd.it/${id}.jpg?width=640`, x: 640, y: 320 }],
  });
  const { candidates, skipped } = extractPostImages({
    is_gallery: true,
    url: 'https://www.reddit.com/gallery/zzz',
    gallery_data: { items: [{ media_id: 'b', caption: 'second' }, { media_id: 'a' }, { media_id: 'gif' }, { media_id: 'bad' }] },
    media_metadata: { a: meta('a'), b: meta('b'), gif: meta('gif', 'AnimatedImage'), bad: meta('bad', 'Image', 'failed') },
  });
  assert.deepEqual(candidates.map(c => c.renditions[0].url.match(/\/(\w+)\.jpg/)[1]), ['b', 'a']);
  assert.equal(candidates[0].caption, 'second');
  assert.equal(candidates[0].origin, 'gallery');
  assert.equal(skipped.length, 2);
}

// a link post to another host is skipped, unless Reddit keeps its own copy
{
  const external = extractPostImages({ url: 'https://i.imgur.com/x.png', post_hint: 'image' });
  assert.equal(external.candidates.length, 0);
  assert.match(external.skipped[0].reason, /i\.imgur\.com is not a Reddit image host/);
  const mirrored = extractPostImages({
    url: 'https://i.imgur.com/x.png', post_hint: 'image',
    preview: { images: [{ source: { url: preview('m', 900), width: 900, height: 600 }, resolutions: [] }] },
  });
  assert.equal(mirrored.candidates.length, 1);
  assert.equal(mirrored.candidates[0].renditions[0].url, preview('m', 900));
}

// non-image links and plain text posts yield nothing and no noise
assert.deepEqual(extractPostImages({ url: 'https://example.com/article', is_self: false }), { candidates: [], skipped: [] });
assert.deepEqual(extractPostImages({ url: 'https://www.reddit.com/r/x/comments/1/t/', is_self: true, selftext: 'no links' }), { candidates: [], skipped: [] });

// self text: inline media_metadata images, bare links, and no double counting
{
  const { candidates } = extractPostImages({
    is_self: true, url: 'https://www.reddit.com/r/x/comments/1/t/',
    selftext: 'see https://preview.redd.it/in1.png?width=500&s=a, and https://i.redd.it/bare.png and https://i.imgur.com/no.png',
    media_metadata: { in1: { status: 'valid', e: 'Image', s: { u: 'https://preview.redd.it/in1.png?width=900&s=b', x: 900, y: 500 } } },
  });
  assert.equal(candidates.length, 2, 'the linked preview of in1 is the same image as its metadata');
  assert.deepEqual(candidates.map(c => c.origin), ['selftext', 'selftext']);
}

// crosspost of an image post: the image is on the parent
{
  const { candidates } = extractPostImages({
    url: 'https://www.reddit.com/r/b/comments/2/t/',
    crosspost_parent_list: [{ url: 'https://i.redd.it/parent.png', post_hint: 'image' }],
  });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].renditions[0].url, 'https://i.redd.it/parent.png');
}

// a crosspost's own preview does not hide the gallery of the post it shares
{
  const { candidates } = extractPostImages({
    url: 'https://www.reddit.com/gallery/orig', post_hint: 'link',
    preview: { images: [{ source: { url: preview('thumb', 640), width: 640, height: 400 }, resolutions: [] }] },
    crosspost_parent_list: [{
      is_gallery: true, url: 'https://www.reddit.com/gallery/orig',
      gallery_data: { items: [{ media_id: 'a' }, { media_id: 'b' }] },
      media_metadata: Object.fromEntries(['a', 'b'].map(id => [id, { status: 'valid', e: 'Image', s: { u: `https://preview.redd.it/${id}.jpg?x=1`, x: 2000, y: 1000 } }])),
    }],
  });
  assert.deepEqual(candidates.map(c => c.origin), ['gallery', 'gallery']);
}

// a single-image crosspost keeps its own preview sizes when the shared post has only the original
{
  const { candidates } = extractPostImages({
    url: 'https://i.redd.it/shared.png', post_hint: 'image',
    preview: { images: [{ source: { url: preview('shared', 3000), width: 3000, height: 2000 }, resolutions: [{ url: preview('shared', 640), width: 640, height: 427 }] }] },
    crosspost_parent_list: [{ url: 'https://i.redd.it/shared.png', post_hint: 'image' }],
  });
  assert.equal(candidates.length, 1);
  assert.deepEqual(candidates[0].renditions.map(r => r.width), [3000, 3000, 640]);
}

// the chain of shared posts: nearest first, and unresolved when Reddit names a post it did not send
assert.deepEqual(sharedPostChain({ id: 'plain' }), { chain: [], unresolved: false });
assert.deepEqual(sharedPostChain({ crosspost_parent: 't3_x' }), { chain: [], unresolved: true });
assert.deepEqual(sharedPostChain({ crosspost_parent: 't3_x', crosspost_parent_list: [] }), { chain: [], unresolved: true });
{
  const root = { id: 'root' };
  const mid = { id: 'mid', crosspost_parent: 't3_root', crosspost_parent_list: [root] };
  assert.deepEqual(sharedPostChain({ crosspost_parent_list: [mid] }), { chain: [mid, root], unresolved: false });
  assert.equal(sharedPostChain({ crosspost_parent_list: [{ id: 'mid', crosspost_parent: 't3_gone' }] }).unresolved, true);
  const loop = { id: 'loop' }; loop.crosspost_parent_list = [loop];
  assert.equal(sharedPostChain(loop).unresolved, true, 'a chain that never ends is unresolved');
}

// a run of text far longer than any Reddit image URL is not taken as one
{
  const long = 'https://i.redd.it/' + 'a'.repeat(600) + '.png';
  const { candidates } = extractPostImages({ is_self: true, url: 'https://www.reddit.com/r/x/comments/1/t/', selftext: `${long} https://i.redd.it/ok.png` });
  assert.deepEqual(candidates.map(c => c.renditions[0].url), ['https://i.redd.it/ok.png']);
}

// comments: found depth first with their author, text links included, foreign links ignored
{
  const comment = (id, extra, replies = '') => ({ kind: 't1', data: { id, author: 'u_' + id, body: '', replies, ...extra } });
  const tree = { data: { children: [
    comment('c1', { body: 'plain' }, { data: { children: [
      comment('c2', { body: 'look https://preview.redd.it/cm.png?width=400&s=z https://giphy.com/x.gif' }),
    ] } }),
    comment('c3', { media_metadata: { m: { status: 'valid', e: 'Image', s: { u: 'https://preview.redd.it/m.png?width=700', x: 700, y: 300 } } } }),
    { kind: 'more', data: {} },
  ] } };
  const { candidates } = extractCommentImages(tree);
  assert.deepEqual(candidates.map(c => c.comment_id), ['c2', 'c3']);
  assert.equal(candidates[0].comment_author, 'u_c2');
  assert.deepEqual(extractCommentImages(undefined).candidates, []);
  assert.deepEqual(extractCommentImages('').candidates, []);
}

// size choice: largest at or under the limit, then smaller, then (only if all are wider) the least wide
{
  const c = { origin: 'post', renditions: [320, 640, 1080, 3000, 0].map(width => ({ url: 'https://i.redd.it/' + width + '.png', width, height: 1 })) };
  assert.deepEqual(renditionsToTry(c, 1600).map(r => r.width), [1080, 640, 320, 0, 3000]);
  assert.deepEqual(renditionsToTry(c, 500).map(r => r.width), [320, 0, 640, 1080, 3000]);
  const wide = { origin: 'post', renditions: [{ url: 'https://i.redd.it/w.png', width: 2000, height: 1 }, { url: 'https://i.redd.it/v.png', width: 3000, height: 1 }] };
  assert.deepEqual(renditionsToTry(wide, 256).map(r => r.width), [2000, 3000]);
}

// ── fetchImage ───────────────────────────────────────────────────────────────
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100, 1)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100, 2)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(20)]);
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(20)]);

let requests = [];
function mockFetch(route) {
  requests = [];
  globalThis.fetch = async (url, init = {}) => {
    requests.push({ url: String(url), init });
    return route(String(url), init);
  };
}
const body = (buf, status = 200, headers = {}) => new Response(buf, { status, headers });

let recorded = 0;
let allow = true;
function makeApi() {
  const cache = new CacheManager();
  const api = new RedditAPI({
    authManager: { isAuthenticated: () => true, getHeaders: async () => ({ Authorization: 'Bearer SECRET' }), getUserAgent: () => 'configured-agent/2.0 (by /u/tester)' },
    rateLimiter: { canMakeRequest: () => allow, recordRequest() { recorded++; }, getErrorMessage: () => 'rate limit reached' },
    cacheManager: cache,
  });
  return { api, cache };
}
const { api } = makeApi();

mockFetch(() => body(PNG));
const ok = await api.fetchImage('https://i.redd.it/a.png', 1000);
assert.equal(ok.mimeType, 'image/png');
assert.equal(ok.data.length, PNG.length);
assert.equal(recorded, 1, 'each download is counted against the rate limit');
assert.equal(requests[0].init.headers.Authorization, undefined, 'no Reddit credentials go to the image host');
assert.equal(requests[0].init.headers['User-Agent'], 'configured-agent/2.0 (by /u/tester)', 'the configured User-Agent (REDDIT_USER_AGENT) is sent to the image host');
assert.equal(requests[0].init.redirect, 'manual');

for (const [buf, mime] of [[JPEG, 'image/jpeg'], [WEBP, 'image/webp'], [GIF, 'image/gif']]) {
  mockFetch(() => body(buf, 200, { 'content-type': 'text/html' }));
  assert.equal((await api.fetchImage('https://i.redd.it/a', 1000)).mimeType, mime, 'type comes from the bytes, not the header');
}

mockFetch(() => body('<html>blocked</html>', 200, { 'content-type': 'image/png' }));
await assert.rejects(api.fetchImage('https://i.redd.it/a.png', 1000), /not a PNG, JPEG, GIF or WebP/);

mockFetch(() => body(PNG));
await assert.rejects(api.fetchImage('https://i.redd.it/a.png', 50),
  e => e instanceof ImageFetchError && e.reason === 'too_large' && e.bytes === undefined && /over the 50 byte limit/.test(e.message));
mockFetch(() => body(PNG, 200, { 'content-length': '999999' }));
await assert.rejects(api.fetchImage('https://i.redd.it/a.png', 1000),
  e => e instanceof ImageFetchError && e.reason === 'too_large' && e.bytes === 999999 && /999999 bytes, over the 1000/.test(e.message));

mockFetch(() => body('nope', 404));
await assert.rejects(api.fetchImage('https://i.redd.it/a.png', 1000), e => !(e instanceof ImageFetchError) && /HTTP 404/.test(e.message));
mockFetch(() => body('slow down', 429, { 'retry-after': '180' }));
await assert.rejects(api.fetchImage('https://i.redd.it/a.png', 1000),
  e => e instanceof ImageFetchError && e.reason === 'rate_limited' && e.message === 'The image host is rate limiting (HTTP 429). Retry after 180 seconds.');
mockFetch(() => body('slow down', 429));
await assert.rejects(api.fetchImage('https://i.redd.it/a.png', 1000),
  e => e instanceof ImageFetchError && e.message === 'The image host is rate limiting (HTTP 429).');
// a response that cannot be dropped cleanly still fails for its own reason
const undroppable = (status, headers = {}) => ({ status, ok: status >= 200 && status < 300, headers: new Headers(headers), body: { cancel: async () => { throw new Error('cancel failed'); }, getReader() { throw new Error('must not be read'); } } });
mockFetch(() => undroppable(429));
await assert.rejects(api.fetchImage('https://i.redd.it/a.png', 1000), e => e instanceof ImageFetchError && e.reason === 'rate_limited');
mockFetch(() => undroppable(200, { 'content-length': '5000' }));
await assert.rejects(api.fetchImage('https://i.redd.it/a.png', 1000), e => e instanceof ImageFetchError && e.reason === 'too_large' && e.bytes === 5000);
mockFetch(() => undroppable(302, { location: 'https://evil.example/x' }));
await assert.rejects(api.fetchImage('https://i.redd.it/a.png', 1000), /redirected away from the Reddit image hosts/);

mockFetch(() => { throw new Error('must not be called'); });
await assert.rejects(api.fetchImage('https://i.imgur.com/a.png', 1000), /not a Reddit image host/);
await assert.rejects(api.fetchImage('http://i.redd.it/a.png', 1000), /not a Reddit image host/);
assert.equal(requests.length, 0, 'a refused host is never contacted');

// redirects: followed inside the allowlist, refused outside it, bounded
let counted = recorded;
mockFetch(url => url.endsWith('/hop') ? body(PNG) : body('', 302, { location: 'https://preview.redd.it/hop' }));
assert.equal((await api.fetchImage('https://i.redd.it/start', 1000)).mimeType, 'image/png');
assert.equal(requests.length, 2);
assert.equal(recorded - counted, 2, 'a redirect is a request: both count against the rate limit');
mockFetch(() => body('', 301, { location: 'https://evil.example/steal' }));
await assert.rejects(api.fetchImage('https://i.redd.it/start', 1000), /redirected away from the Reddit image hosts/);
assert.equal(requests.length, 1, 'the off-list redirect target is never requested');
counted = recorded;
mockFetch(() => body('', 302, { location: 'https://i.redd.it/loop' }));
await assert.rejects(api.fetchImage('https://i.redd.it/loop', 1000), /too many redirects/);
assert.equal(requests.length, 4);
assert.equal(recorded - counted, 4);
// the limiter can refuse in the middle of a redirect chain
{
  let left = 1;
  const { api: tight } = makeApi();
  tight.rateLimiter = { canMakeRequest: () => left > 0, recordRequest() { left--; }, getErrorMessage: () => 'rate limit reached' };
  mockFetch(() => body('', 302, { location: 'https://i.redd.it/next' }));
  await assert.rejects(tight.fetchImage('https://i.redd.it/start', 1000), e => e instanceof ImageFetchError && e.reason === 'rate_limited');
  assert.equal(requests.length, 1, 'the redirect target is not requested once the limit is spent');
}

allow = false;
mockFetch(() => { throw new Error('must not be called'); });
await assert.rejects(api.fetchImage('https://i.redd.it/a.png', 1000), e => e instanceof ImageFetchError && e.reason === 'rate_limited' && /rate limit reached/.test(e.message));
allow = true;

// ── the tool: sizes, fallbacks, limits ───────────────────────────────────────
function listingFor(post, comments = []) {
  return [
    { kind: 'Listing', data: { children: [{ kind: 't3', data: post }] } },
    { kind: 'Listing', data: { children: comments } },
  ];
}
function toolFor(post, comments, fetchRoute) {
  const { api, cache } = makeApi();
  api.getPost = async () => listingFor(post, comments);
  const tools = new RedditTools(api);
  mockFetch(fetchRoute);
  return { tools, cache };
}
const baseGallery = (n, w = 800) => {
  const ids = Array.from({ length: n }, (_, i) => 'g' + i);
  return {
    id: 'p1', title: 'T', subreddit: 'sub', permalink: '/r/sub/comments/p1/t/', is_gallery: true, over_18: false,
    url: 'https://www.reddit.com/gallery/p1',
    gallery_data: { items: ids.map(media_id => ({ media_id })) },
    media_metadata: Object.fromEntries(ids.map(id => [id, { status: 'valid', e: 'Image',
      s: { u: `https://preview.redd.it/${id}.png?big`, x: 3000, y: 2000 },
      p: [{ u: `https://preview.redd.it/${id}.png?small`, x: 320, y: 213 }, { u: `https://preview.redd.it/${id}.png?mid`, x: w, y: 500 }] }])),
  };
};
const args = extra => getPostImagesSchema.parse({ post_id: 'p1', subreddit: 'sub', ...extra });

// picks the largest size at or under max_width
{
  const { tools, cache } = toolFor(baseGallery(2), [], () => body(PNG));
  const out = await tools.getPostImages(args({}));
  assert.equal(out.images.length, 2);
  assert.deepEqual(out.summary.images.map(i => i.width), [800, 800]);
  assert.ok(out.summary.images.every(i => i.mime_type === 'image/png' && i.bytes === PNG.length));
  assert.equal(Buffer.from(out.images[0].data, 'base64').equals(PNG), true);
  cache.destroy?.();
}

// max_images caps the count and says how many were left
{
  const { tools } = toolFor(baseGallery(6), [], () => body(PNG));
  const out = await tools.getPostImages(args({ max_images: 2 }));
  assert.equal(out.images.length, 2);
  assert.equal(out.summary.not_fetched, 4);
  assert.match(out.summary.note, /4 more image\(s\)/);
  assert.equal(requests.length, 2, 'unrequested images are not downloaded');
}

// an oversized rendition falls back to a smaller one; failures are reported, not thrown
{
  const { tools } = toolFor(baseGallery(2), [], url => url.includes('g0.png?mid') ? body(Buffer.alloc(4 * 1024 * 1024, 1), 200) : url.includes('g1') ? body('', 404) : body(PNG));
  const out = await tools.getPostImages(args({}));
  assert.equal(out.images.length, 1, 'g0 fell back to its 320px copy; g1 failed at every size');
  assert.equal(out.summary.images[0].width, 320);
  assert.equal(out.summary.skipped.length, 1);
  assert.match(out.summary.skipped[0].reason, /HTTP 404/);
}

// max_width is a preferred maximum: when every size under it fails, a wider one is returned, and each attempt is counted
{
  const before = recorded;
  const { tools } = toolFor(baseGallery(1), [], url => url.includes('?small') ? body('', 404) : body(PNG));
  const out = await tools.getPostImages(args({ max_width: 320 }));
  assert.equal(out.images.length, 1);
  assert.equal(out.summary.images[0].width, 800, 'the 320px copy failed, so the next size up was used');
  assert.deepEqual(requests.map(r => r.url.split('?')[1]), ['small', 'mid'], 'narrowest too-wide size is tried before the original');
  assert.equal(recorded - before, 2, 'both attempts count against the rate limit');
}

// A size refused as too big is never followed by a wider one: the original is not tried after the
// sizes under max_width were refused, and the candidate is skipped after two requests, not three.
{
  const huge = Buffer.alloc(3 * 1024 * 1024, 1);
  const { tools } = toolFor(baseGallery(1), [], () => body(huge, 200, { 'content-length': String(huge.length) }));
  const out = await tools.getPostImages(args({}));
  assert.equal(out.images.length, 0);
  assert.deepEqual(requests.map(r => r.url.split('?')[1]), ['mid', 'small']);
  assert.match(out.summary.skipped[0].reason, /over the \d+ byte limit/);
  assert.equal(out.summary.not_fetched, undefined);
}

// The call's total: the image that reaches it is tried smaller, the images after it get one request
// each at that size, and the first of those that does not fit ends the call. A large gallery never
// spends a request on every size of every image.
{
  const mib = n => Buffer.concat([PNG, Buffer.alloc(Math.round(n * 1024 * 1024) - PNG.length, 1)]);
  const sized = buf => body(buf, 200, { 'content-length': String(buf.length) });
  const asked = () => requests.map(r => r.url.match(/(g\d)\.png\?(\w+)/).slice(1).join(' '));

  let { tools } = toolFor(baseGallery(6), [], url => sized(url.includes('?mid') ? mib(1.2) : mib(0.05)));
  let out = await tools.getPostImages(args({ max_images: 10 }));
  assert.deepEqual(out.summary.images.map(i => i.width), [800, 800, 320, 320, 320, 320], 'from the third image on, the size that fit');
  assert.deepEqual(asked(), ['g0 mid', 'g1 mid', 'g2 mid', 'g2 small', 'g3 small', 'g4 small', 'g5 small']);
  assert.equal(out.summary.not_fetched, undefined);
  assert.equal(out.summary.skipped, undefined);

  const before = recorded;
  ({ tools } = toolFor(baseGallery(6), [], url => sized(url.includes('?mid') ? mib(1.2) : mib(0.2))));
  out = await tools.getPostImages(args({ max_images: 10 }));
  assert.deepEqual(out.summary.images.map(i => i.width), [800, 800, 320]);
  assert.deepEqual(asked(), ['g0 mid', 'g1 mid', 'g2 mid', 'g2 small', 'g3 small'], 'g3 did not fit at the size g2 fit at, so g4 and g5 were not requested');
  assert.equal(recorded - before, 5, 'five downloads counted against the rate limit');
  assert.deepEqual(out.summary.skipped.map(s => s.reason), ['total size limit reached']);
  assert.equal(out.summary.not_fetched, 2);
  assert.match(out.summary.note, /2 more image\(s\) found but not fetched: this call reached its size limit of 2\.75 MiB of images\. A smaller max_width/);
}

// After the total was reached an image gets one request, whatever the failure: a 404 is not retried smaller.
{
  const mib = n => Buffer.concat([PNG, Buffer.alloc(Math.round(n * 1024 * 1024) - PNG.length, 1)]);
  const sized = buf => body(buf, 200, { 'content-length': String(buf.length) });
  const g = baseGallery(5, 320);
  for (const m of Object.values(g.media_metadata)) m.p = [{ u: m.p[0].u.replace('?small', '?tiny'), x: 108, y: 72 }, { u: m.p[0].u, x: 320, y: 213 }, { u: m.s.u.replace('?big', '?mid'), x: 800, y: 500 }];
  const { tools } = toolFor(g, [], url => url.includes('g3.png') ? body('', 404) : sized(url.includes('?mid') ? mib(1.2) : mib(0.05)));
  const out = await tools.getPostImages(args({ max_images: 10 }));
  assert.deepEqual(requests.map(r => r.url.match(/(g\d)\.png\?(\w+)/).slice(1).join(' ')),
    ['g0 mid', 'g1 mid', 'g2 mid', 'g2 small', 'g3 small', 'g4 small'], 'g3 answered 404 at the size that fit and was not asked for its 108px copy');
  assert.deepEqual(out.summary.images.map(i => i.width), [800, 800, 320, 320]);
  assert.match(out.summary.skipped[0].reason, /HTTP 404/);
}

// Dead links do not spend the rate limit: a call makes at most max_images + 8 download attempts.
{
  const links = Array.from({ length: 100 }, (_, i) => `https://i.redd.it/dead${i}.png`).join(' ');
  const post = { id: 'p1', title: 'T', subreddit: 'sub', permalink: '/r/sub/comments/p1/t/', url: 'https://www.reddit.com/r/sub/comments/p1/t/', is_self: true, over_18: false, selftext: links };
  const before = recorded;
  const { tools } = toolFor(post, [], () => body('', 404));
  const out = await tools.getPostImages(args({ max_images: 1 }));
  assert.equal(requests.length, 9);
  assert.equal(recorded - before, 9);
  assert.equal(out.summary.images_returned, 0);
  assert.equal(out.summary.skipped.length, 9);
  assert.equal(out.summary.not_fetched, 91);
  assert.match(out.summary.note, /^91 more image\(s\) found but not fetched: this call reached its limit of 9 download attempts\.$/);
}

// The image host saying 429, or this server's own limiter refusing, ends the call at once.
{
  const { tools } = toolFor(baseGallery(5), [], url => url.includes('g1') ? body('', 429) : body(PNG));
  const out = await tools.getPostImages(args({ max_images: 5 }));
  assert.deepEqual(requests.map(r => r.url.match(/(g\d)\.png\?(\w+)/).slice(1).join(' ')), ['g0 mid', 'g1 mid'], 'no smaller size and no later image after a 429');
  assert.equal(out.summary.images_returned, 1);
  assert.match(out.summary.skipped[0].reason, /HTTP 429/);
  assert.equal(out.summary.not_fetched, 3);
  assert.equal(out.summary.note, '3 more image(s) found but not fetched: a rate limit stopped the call. The image host is rate limiting (HTTP 429).');

  let left = 2;
  const made = makeApi();
  made.api.rateLimiter = { canMakeRequest: () => left > 0, recordRequest() { left--; }, getErrorMessage: () => 'Rate limit reached (60/60). Wait 30 seconds.' };
  made.api.getPost = async () => listingFor(baseGallery(5));
  mockFetch(() => body(PNG));
  const limited = await new RedditTools(made.api).getPostImages(args({ max_images: 5 }));
  assert.equal(limited.summary.images_returned, 2);
  assert.equal(requests.length, 2);
  assert.deepEqual(limited.summary.skipped.map(s => s.reason), ['Rate limit reached (60/60). Wait 30 seconds.']);
  assert.equal(limited.summary.not_fetched, 2);
  assert.equal(limited.summary.note, '2 more image(s) found but not fetched: a rate limit stopped the call. Rate limit reached (60/60). Wait 30 seconds.');

  // A 429 on the smaller size of an image the total refused is reported as the rate limit, with the
  // host's own delay, not as the size limit. With nothing left to fetch the note still says why.
  const mib = n => Buffer.concat([PNG, Buffer.alloc(Math.round(n * 1024 * 1024) - PNG.length, 1)]);
  const sized = buf => body(buf, 200, { 'content-length': String(buf.length) });
  for (const [count, note] of [
    [5, '2 more image(s) found but not fetched: a rate limit stopped the call. The image host is rate limiting (HTTP 429). Retry after 180 seconds.'],
    [3, 'Stopped at the last image: a rate limit stopped the call. The image host is rate limiting (HTTP 429). Retry after 180 seconds.'],
  ]) {
    const { tools: t } = toolFor(baseGallery(count), [], url => url.includes('g2.png?small') ? body('', 429, { 'retry-after': '180' }) : sized(mib(1.2)));
    const o = await t.getPostImages(args({ max_images: 10 }));
    assert.deepEqual(requests.map(r => r.url.match(/(g\d)\.png\?(\w+)/).slice(1).join(' ')), ['g0 mid', 'g1 mid', 'g2 mid', 'g2 small']);
    assert.equal(o.summary.note, note);
    assert.match(o.summary.skipped[0].reason, /HTTP 429/);
  }
}

// The note about max_images does not tell the caller to raise it past its maximum.
{
  let { tools } = toolFor(baseGallery(12, 320), [], () => body(PNG));
  let out = await tools.getPostImages(args({ max_images: 10 }));
  assert.equal(out.summary.note, '2 more image(s) found but not fetched: max_images is 10, the most one call returns.');
  ({ tools } = toolFor(baseGallery(12, 320), [], () => body(PNG)));
  out = await tools.getPostImages(args({ max_images: 3 }));
  assert.equal(out.summary.note, '9 more image(s) found but not fetched: max_images is 3; raise it (max 10) to get them.');
}

// An image too big for any call is not the total's doing: it is tried smaller and the call goes on.
{
  const mib = n => Buffer.concat([PNG, Buffer.alloc(Math.round(n * 1024 * 1024) - PNG.length, 1)]);
  const sized = buf => body(buf, 200, { 'content-length': String(buf.length) });
  const { tools } = toolFor(baseGallery(3), [], url => sized(url.includes('g1.png?mid') ? mib(3) : mib(0.2)));
  const out = await tools.getPostImages(args({}));
  assert.deepEqual(out.summary.images.map(i => i.width), [800, 320, 800]);
  assert.equal(out.summary.not_fetched, undefined);
}

// comments only when asked
{
  const comment = { kind: 't1', data: { id: 'c1', author: 'someone', body: 'https://preview.redd.it/cc.png?width=300&s=q', replies: '' } };
  const post = { id: 'p1', title: 'T', subreddit: 'sub', permalink: '/r/sub/comments/p1/t/', url: 'https://www.reddit.com/r/sub/comments/p1/t/', is_self: true, over_18: false, selftext: '' };
  let { tools } = toolFor(post, [comment], () => body(PNG));
  let out = await tools.getPostImages(args({}));
  assert.equal(out.images.length, 0);
  assert.match(out.summary.note, /Try include_comments/);
  ({ tools } = toolFor(post, [comment], () => body(PNG)));
  out = await tools.getPostImages(args({ include_comments: true }));
  assert.equal(out.images.length, 1);
  assert.equal(out.summary.images[0].found_in, 'comment');
  assert.equal(out.summary.images[0].comment_id, 'c1');
}

// a link to another host says so
{
  const post = { id: 'p1', title: 'T', subreddit: 'sub', permalink: '/r/sub/comments/p1/t/', url: 'https://imgur.com/gallery/abc', is_self: false, over_18: false };
  const { tools } = toolFor(post, [], () => { throw new Error('must not be called'); });
  const out = await tools.getPostImages(args({}));
  assert.match(out.summary.note, /links to imgur\.com, which is not a Reddit image host/);
}

// input checks
assert.throws(() => getPostImagesSchema.parse({ post_id: 'p1', max_images: 11 }));
assert.throws(() => getPostImagesSchema.parse({ post_id: 'p1', max_width: 100 }));
await assert.rejects(new RedditTools(makeApi().api).getPostImages(getPostImagesSchema.parse({})), /Provide either url OR post_id/);

// the whole result stays under Claude Desktop's 4 MiB tool-result limit: at most 2.75 MiB of images per call
{
  const big = Buffer.concat([PNG, Buffer.alloc(Math.round(1.2 * 1024 * 1024) - PNG.length, 1)]);
  const { tools } = toolFor(baseGallery(4), [], () => body(big));
  const out = await tools.getPostImages(args({ max_images: 10 }));
  assert.equal(out.summary.images_returned, 2, 'two 1.2 MiB images fit, a third would pass 2.75 MiB');
  assert.equal(out.summary.skipped.length, 1, 'the third was refused at every size that could fit');
  assert.equal(out.summary.skipped[0].reason, 'total size limit reached');
  assert.equal(out.summary.not_fetched, 1, 'the fourth was not requested');
  const encoded = out.images.reduce((n, i) => n + i.data.length, 0);
  assert.ok(encoded + JSON.stringify(out.summary, null, 2).length < 4 * 1024 * 1024, 'base64 images plus manifest fit in 4 MiB');
}

// The skipped list is part of the result: it names at most 20 images however many the text links,
// and the result as the MCP layer sends it stays under 4 MiB with the image budget full.
{
  const full = Buffer.concat([PNG, Buffer.alloc(Math.round(2.75 * 1024 * 1024 / 2) - PNG.length, 1)]);
  const link = i => 'https://external-preview.redd.it/' + String(i).padStart(5, '0') + 'x'.repeat(470) + '.png';
  const comments = Array.from({ length: 100 }, (_, c) => ({ kind: 't1', data: { id: 'c' + c, author: 'someone', replies: '',
    body: Array.from({ length: 18 }, (_, i) => link(c * 18 + i)).join(' ') } }));
  const { api } = makeApi();
  api.getPost = async () => listingFor(baseGallery(2), comments);
  mockFetch(() => body(full));
  const out = await new RedditTools(api, 'never').getPostImages(args({ include_comments: true, max_images: 10 }));
  assert.equal(out.summary.images_returned, 2);
  assert.equal(out.summary.skipped.length, 20);
  assert.equal(out.summary.skipped_more, 1780);
  const sent = JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(out.summary, null, 2) }, ...out.images.map(i => ({ type: 'image', data: i.data, mimeType: i.mimeType }))] });
  assert.ok(sent.length < 4 * 1024 * 1024, `the serialized result is ${sent.length} bytes`);
}

// The NSFW lock (REDDIT_BUDDY_NSFW=never) is tested with the other tools' lock cases in nsfw-unit.mjs.

// ── over MCP: image blocks the client can see ────────────────────────────────
{
  globalThis.fetch = async () => { throw new Error('network is not allowed in this test'); };
  process.env.REDDIT_CLIENT_ID = 'test-client-id';
  process.env.REDDIT_CLIENT_SECRET = 'test-client-secret';
  const { server, tools, cacheManager } = await createMCPServer();
  tools.api.getPost = async () => listingFor(baseGallery(2));
  mockFetch(() => body(JPEG));
  const client = new Client({ name: 'post-images-unit', version: '1.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    const listed = (await client.listTools()).tools.find(t => t.name === 'get_post_images');
    assert.ok(listed, 'the tool is listed');
    assert.equal(listed.annotations.readOnlyHint, true);
    assert.equal(listed.inputSchema.additionalProperties, false);
    const result = await client.callTool({ name: 'get_post_images', arguments: { post_id: 'p1', subreddit: 'sub' } });
    assert.notEqual(result.isError, true);
    assert.deepEqual(result.content.map(b => b.type), ['text', 'image', 'image']);
    assert.equal(result.content[1].mimeType, 'image/jpeg');
    assert.equal(Buffer.from(result.content[1].data, 'base64').equals(JPEG), true);
    assert.equal(JSON.parse(result.content[0].text).images_returned, 2);
    const bad = await client.callTool({ name: 'get_post_images', arguments: { post_id: 'p1', max_images: 99 } });
    assert.equal(bad.isError, true);
  } finally {
    await client.close();
    cacheManager.destroy?.();
  }
}

globalThis.fetch = originalFetch;
rmSync(testHome, { recursive: true, force: true });
console.log('POST-IMAGES: pass');
process.exit(0);
