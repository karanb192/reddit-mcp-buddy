import assert from 'node:assert/strict';
import { RedditTools, getPostDetailsSchema, extractUrls } from '../dist/tools/index.js';

// ── extractUrls: the link a reader would click on Reddit ─────────────────────
const cases = [
  // bare links lose trailing punctuation (GitHub Flavored Markdown autolink rules)
  ['see https://example.com/a.', ['https://example.com/a']],
  ['https://example.com/?q=wow!', ['https://example.com/?q=wow']],
  ['https://example.com/a, and more', ['https://example.com/a']],
  ['**https://example.com/a**', ['https://example.com/a']],
  ['~~https://example.com/a~~', ['https://example.com/a']],
  // a closing bracket or quote stays only when the link opened one
  ['(see https://example.com/a)', ['https://example.com/a']],
  ['https://en.wikipedia.org/wiki/Foo_(bar)', ['https://en.wikipedia.org/wiki/Foo_(bar)']],
  ['"https://example.com/a"', ['https://example.com/a']],
  // Markdown links give their destination whole
  ['[docs](https://example.com/a)', ['https://example.com/a']],
  ['[docs](https://example.com/a).', ['https://example.com/a']],
  ['[w](https://en.wikipedia.org/wiki/Foo_(bar))', ['https://en.wikipedia.org/wiki/Foo_(bar)']],
  ['[w](https://en.wikipedia.org/wiki/Foo_\\(bar\\))', ['https://en.wikipedia.org/wiki/Foo_(bar)']],
  ['[t](https://example.com/a "title")', ['https://example.com/a']],
  ['[https://a.com](https://b.com/x)', ['https://a.com', 'https://b.com/x']],
  // Reddit's HTML escapes and Markdown backslash escapes are undone
  ['&lt;https://example.com/a&gt;', ['https://example.com/a']],
  ['https://example.com/?a=1&amp;b=2', ['https://example.com/?a=1&b=2']],
  ['https://en.wikipedia.org/wiki/Foo\\_bar', ['https://en.wikipedia.org/wiki/Foo_bar']],
  // valid URLs are kept as they are
  ['http://x', ['http://x']],
  ['https://example.com/path?q=1#frag', ['https://example.com/path?q=1#frag']],
  ['https://example.com/a; next', ['https://example.com/a;']],
  // not URLs
  ['just https:// nothing', []],
  ['no links here', []],
  ['', []],
];
for (const [input, want] of cases) assert.deepEqual(extractUrls(input), want, JSON.stringify(input));

// long inputs stay fast (Reddit comments are at most 10000 characters)
{
  const t = Date.now();
  extractUrls('https://a.com/' + ')'.repeat(10000));
  extractUrls('[https://a.b](https://a.b)'.repeat(400));
  extractUrls('](https://a.com/' + '('.repeat(9990));
  assert.ok(Date.now() - t < 500, 'linear enough on 10000-character comments');
}

// ── get_post_details uses it, on each comment's full text ────────────────────
{
  const listing = [
    { kind: 'Listing', data: { children: [{ kind: 't3', data: { id: 'p1', title: 'T', author: 'a', subreddit: 'sub', score: 1, num_comments: 2, created_utc: 1, url: 'u', permalink: '/r/sub/comments/p1/t/', is_self: true, over_18: false, selftext: '' } }] } },
    { kind: 'Listing', data: { children: [
      { kind: 't1', data: { id: 'c1', author: 'u', body: 'Read [the docs](https://example.com/docs). Also https://example.com/b!', score: 1, created_utc: 1, depth: 0, permalink: '/c1', replies: '' } },
      { kind: 't1', data: { id: 'c2', author: 'u', body: 'w'.repeat(600) + ' (https://example.com/docs)', score: 1, created_utc: 1, depth: 0, permalink: '/c2', replies: '' } },
    ] } },
  ];
  const tools = new RedditTools({ getPost: async () => listing });
  const out = await tools.getPostDetails(getPostDetailsSchema.parse({ post_id: 'p1', subreddit: 'sub', extract_links: true }));
  assert.deepEqual(out.extracted_links, ['https://example.com/docs', 'https://example.com/b'], 'deduplicated, punctuation dropped');
}

console.log('EXTRACT-LINKS: pass');
