import assert from 'node:assert/strict';
import { RedditTools, getPostDetailsSchema, extractUrls } from '../dist/tools/index.js';

// ── extractUrls: main's URLs, cut where Markdown or a sentence added characters ──
const cases = [
  // bare links drop what GFM leaves out of a link at its end
  ['see https://example.com/a.', ['https://example.com/a']],
  ['https://example.com/a, and more', ['https://example.com/a']],
  ['https://example.com/?q=wow!', ['https://example.com/?q=wow']],
  // '_' and '~' end real URLs, so they stay
  ['https://docs.example/x#operator.and_', ['https://docs.example/x#operator.and_']],
  ['see https://example.org/~', ['https://example.org/~']],
  ['**https://example.com/a**', ['https://example.com/a']],
  ['"https://example.com/a"', ['https://example.com/a']],
  // after another backtick on the line the URL may be code, so it is kept exactly as main finds it
  ['`curl https://api.example.com/v1`', ['https://api.example.com/v1`']],
  // inline code is literal: only its closing backticks are cut
  ['`curl https://example.org/~ -I`', ['https://example.org/~']],
  ['`https://docs.example/x#operator.and_`', ['https://docs.example/x#operator.and_']],
  ['``a ` b`` then https://e.example/?query=`level`', ['https://e.example/?query=`level`']],
  ['\\` then https://e.example/?query=`level`', ['https://e.example/?query=`level`']],
  ['The drive is `C:\\`. Run `curl https://example.org/~ -I`', ['https://example.org/~']],
  ['First https://logs.example/?q=a`b then https://docs.example/?q=`level` today', ['https://logs.example/?q=a`b', 'https://docs.example/?q=`level`']],
  // a backtick is formatting only when an earlier one on the line opens inline code; code is literal
  ['https://search.example/?q=` and https://search.example/?q=', ['https://search.example/?q=`', 'https://search.example/?q=']],
  ['`curl https://en.wikipedia.org/wiki/Help! -I`', ['https://en.wikipedia.org/wiki/Help!']],
  ['`ls https://cdn.example/?prefix=build* -l`', ['https://cdn.example/?prefix=build*']],
  ['`ls https://cdn.example/?prefix=build*`', ['https://cdn.example/?prefix=build*`']],
  ['Compare https://docs.example/?q= with <HTTPS://logs.example/a`b> then https://docs.example/?q=`level` here', ['https://docs.example/?q=', 'https://docs.example/?q=`level`']],
  ['See <https://docs.example/>:`curl https://en.wikipedia.org/wiki/Help! -I`', ['https://docs.example/', 'https://en.wikipedia.org/wiki/Help!']],
  ['\\\\`curl https://en.wikipedia.org/wiki/Help! -I`', ['https://en.wikipedia.org/wiki/Help!']],
  ['\\`https://e.example/a`', ['https://e.example/a`']],
  ['Open `https://docs.example/guide`.', ['https://docs.example/guide']],
  ['(see `https://docs.example/guide`)', ['https://docs.example/guide']],
  ['[t](https://e.example/?q=` "title")', ['https://e.example/?q=`']],
  ['[AND](\r\nhttps://docs.python.org/3/library/operator.html#operator.and_ "reference")', ['https://docs.python.org/3/library/operator.html#operator.and_']],
  ['[AND](\rhttps://docs.python.org/3/library/operator.html#operator.and_ "reference")', ['https://docs.python.org/3/library/operator.html#operator.and_']],
  ['[https://a.example](https://b.example) https://b.example/guide', ['https://a.example', 'https://b.example', 'https://b.example/guide']],
  // '<' must touch the URL to make it <url>
  ['Open < https://shop.example/?filter=price>50 >', ['https://shop.example/?filter=price>50']],
  // a destination may start after a line break, or after any number of spaces
  ['[AND](\nhttps://docs.python.org/3/library/operator.html#operator.and_ "reference")', ['https://docs.python.org/3/library/operator.html#operator.and_']],
  ['[a](' + ' '.repeat(70) + 'https://e.example/x_)', ['https://e.example/x_']],
  // a closing bracket stays only when the URL opened one
  ['(see https://example.com/a)', ['https://example.com/a']],
  ['https://en.wikipedia.org/wiki/Foo_(bar)', ['https://en.wikipedia.org/wiki/Foo_(bar)']],
  ['https://shop.example/search?filter[price][min]=5', ['https://shop.example/search?filter[price][min]=5']],
  ['https://shop.example/?q=[status](open)&page=2', ['https://shop.example/?q=[status](open)&page=2']],
  // Markdown links give their destination without the closing ')'
  ['[docs](https://example.com/a)', ['https://example.com/a']],
  ['[docs](https://example.com/a).', ['https://example.com/a']],
  ['[w](https://en.wikipedia.org/wiki/Foo_(bar))', ['https://en.wikipedia.org/wiki/Foo_(bar)']],
  ['[docs](https://example.com/a "title")', ['https://example.com/a']],
  ['[a](https://a.example) [b](https://b.example)', ['https://a.example', 'https://b.example']],
  // a URL in link text ends at its ']', and the destination after it is a URL of its own
  ['[https://a.com](https://b.com/x)', ['https://a.com', 'https://b.com/x']],
  ['[https://shown.example/path][guide]', ['https://shown.example/path']],
  ['[https://shown.example](/r/foo)', ['https://shown.example']],
  // <url> ends at '>'
  ['<https://example.com/a>', ['https://example.com/a']],
  ['[t](<https://example.com/a>)', ['https://example.com/a']],
  // everything else is kept as written
  ['http://x', ['http://x']],
  ['https://example.com/path?q=1#frag', ['https://example.com/path?q=1#frag']],
  ['https://shop.example/search?filter=price>50', ['https://shop.example/search?filter=price>50']],
  ['https://e.example/?q=AT&amp;T', ['https://e.example/?q=AT&amp;T']],
  ['https://example.com/a; next', ['https://example.com/a;']],
  // a destination ended by a space before its title keeps every character, and so does ']( url'
  ['[bitwise AND](https://docs.python.org/3/library/operator.html#operator.and_ "Python docs")', ['https://docs.python.org/3/library/operator.html#operator.and_']],
  ['[docs]( https://example.com/a_)', ['https://example.com/a_']],
  // escaped characters never end a link
  ['[manual](https://docs.example/part\\)2.pdf)', ['https://docs.example/part\\)2.pdf']],
  // a standalone <url> ignores escapes and ends at its first '>'; in [text](<url>) escapes count
  ['<https://docs.example/a\\>b>', ['https://docs.example/a\\']],
  ['<https://logs.example/?q=\\>>', ['https://logs.example/?q=\\']],
  ['[t](<https://docs.example/a\\>b>)', ['https://docs.example/a\\>b']],
  ['[t](' + ' '.repeat(70) + '<https://docs.example/a\\>b>)', ['https://docs.example/a\\>b']],
  // backticks with URL text after them are data, not a closing wrapper
  ['``GET `https://logs.example/?field=`body`&find=](warn)&page=2``', ['https://logs.example/?field=`body`&find=](warn)&page=2``']], // kept as main finds it
  ['Open “`https://docs.example/guide`”.', ['https://docs.example/guide']],
  ['见 `https://docs.example/guide`。', ['https://docs.example/guide']],
  // <url> that a space interrupts is kept as found
  ['[report](<https://files.example/Dr. Smith.pdf>)', ['https://files.example/Dr.']],
  ['[r](<https://files.example/Acme, Inc.pdf>)', ['https://files.example/Acme,']],
  // after a wrapper's closing run, only closing brackets, quotes and sentence ends count as wrapping
  ['GET `https://logs.example/?q=`/ HTTP/1.1', ['https://logs.example/?q=`/']],
  ['`https://logs.example/?q=`_', ['https://logs.example/?q=`_']],
  ['`https://logs.example/?q=`#x', ['https://logs.example/?q=`#x']],
  ['<https://shop.example/search?q=price<100&rating>4>', ['https://shop.example/search?q=price<100&rating>4>']],
  ['<https://docs.example/a>,<https://docs.example/b>', ['https://docs.example/a', 'https://docs.example/b']],
  ['देखें `https://docs.example/guide`।', ['https://docs.example/guide']],
  ['هل `https://docs.example/guide`؟', ['https://docs.example/guide']],
  ['<https://one.example/a>,\\<https://two.example/b>,<https://three.example/c>', ['https://one.example/a', 'https://three.example/c']],
  ['<https://one.example/a>,<https://two.example/b,<https://three.example/c>', ['https://one.example/a', 'https://three.example/c']],
  ['[slow requests](<https://logs.example/search?q=latency\\<100>)', ['https://logs.example/search?q=latency\\<100']],
  ['[range](<https://e.example/?q=1\\<x\\<10>)', ['https://e.example/?q=1\\<x\\<10']],
  // an unfinished <url fragment> survives as main finds it on its own, and adds nothing after a valid <url>
  ['<https://files.example/Release Notes.pdf>', ['https://files.example/Release']],
  ['<https://docs.example/guide>,<https://files.example/Release Notes.pdf>', ['https://docs.example/guide']],
  ['<https://docs.example/guide>,<https://', ['https://docs.example/guide']],
  ['<https://one.example/a>,<https://>,<https://three.example/c>', ['https://one.example/a', 'https://three.example/c']],
  ['<https://one.example/a>,<http://>.', ['https://one.example/a']],
  // an empty <url> first in the chain is one of main's runs, so it is kept as found, and the next <url> is still read
  ['<https://>,<https://b.example/p>', ['https://>,<https://b.example/p>', 'https://b.example/p']],
  // an escaped '<' is text, not the start of <url>
  ['\\<https://logs.example/?q=\\>500\\>', ['https://logs.example/?q=\\>500\\>']],
  ['``GET `https://logs.example/?q=`level`&limit=10 HTTP/1.1``', ['https://logs.example/?q=`level`&limit=10']],
  ['`https://api.example/${ids.join(`,`)}/items`', ['https://api.example/${ids.join(`,`)}/items`']],
  // a backtick is dropped only when it closes inline code
  ['https://e.example/?query=`level`', ['https://e.example/?query=`level`']],
  // main's scan is case-sensitive: an inner lowercase URL is its own run
  ['HTTPS://redirect.example/?next=https://docs.example/guide', ['https://docs.example/guide']],
  // odd runs come back as found
  ['https:///example.org/docs', ['https:///example.org/docs']],
  ['https://?q=abc', ['https://?q=abc']],
  ['https://.', ['https://.']],
  ['just https:// nothing', []],
  ['no links here', []],
  ['', []],
];
for (const [input, want] of cases) assert.deepEqual(extractUrls(input), want, JSON.stringify(input));

// ── never loses a URL: every run a plain scan finds comes back, at most shortened ──
const samples = [
  ...cases.map(c => c[0]),
  '| Search https://docs.example/?q=cat|dog today',
  '[FAQ](/r/help "Notes on one line and\n- See https://docs.example/guide for details")',
  '[Old link https://docs.example/faq\n---\nDetails](/r/books)',
  '> [Old address https://old.example and\n> moved here](https://new.example/)',
  '[edit: try https://api.example/search?q=[status](open) for the list]',
  '- [Guide: https://one.example\n- FAQ](/r/books)',
  '|https://docs.example/guide|https://mirror.example/guide|',
  '[![build](https://ci.example/badge.svg)](https://ci.example/run!)',
  "https://en.wikipedia.org/wiki/Don't_Stop_Believin'",
  'git+https://github.com/example/lib.git and view-source:https://e.example/path',
  '[outer [inner](https://in.example) see https://also.example ](/r/foo)',
  'ends with [https://shown.example\n\nnew paragraph](https://dest.example)',
  '&lt;https://example.org/wow!&gt;',
  'HTTPS://archive.example/web/https://orig.example/x and https:///example.org',
];
// main's exact scan, no exclusions
const mainRuns = text => text.match(/https?:\/\/[^\s]+/g) || [];
// Each run main finds is matched, in order, to its own result (a split adds the destination after it).
for (const text of [...samples, 'https://a.example https://a.example/guide']) {
  const got = extractUrls(text);
  assert.ok(got.length >= mainRuns(text).length, `${JSON.stringify(text)} returned fewer URLs than main`);
  let k = 0;
  for (const run of mainRuns(text)) {
    while (k < got.length && !run.startsWith(got[k])) k++;
    assert.ok(k < got.length, `${JSON.stringify(text)} lost ${run}`);
    k++;
  }
}

// long inputs stay fast (Reddit comments are at most 10000 characters)
{
  const t = Date.now();
  extractUrls('https://a.com/' + ')'.repeat(10000));
  extractUrls('[https://a.b](https://a.b)'.repeat(380));
  extractUrls('https://a.b/' + '['.repeat(5000) + '](https://c.d)'.repeat(300));
  extractUrls('https://a.b](' .repeat(900));
  const chain = Array.from({ length: 400 }, (_, n) => `<https://l${n}.example/p>`);
  assert.deepEqual(extractUrls(chain.join(',')), chain.map(c => c.slice(1, -1)), 'a long chain of <url> keeps order and count');
  assert.ok(Date.now() - t < 500, 'fast on 10000-character comments');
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
  listing[1].data.children[1].data.body = 'Empty search https://search.example/?q= and a backtick search https://search.example/?q=` today';
  const two = await tools.getPostDetails(getPostDetailsSchema.parse({ post_id: 'p1', subreddit: 'sub', extract_links: true }));
  assert.deepEqual(two.extracted_links.slice(-2), ['https://search.example/?q=', 'https://search.example/?q=`'], 'distinct URLs stay distinct');
}

console.log('EXTRACT-LINKS: pass');
