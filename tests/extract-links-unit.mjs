import assert from 'node:assert/strict';
import { RedditTools, getPostDetailsSchema, extractUrls } from '../dist/tools/index.js';

// ── extractUrls: the link a reader would click on Reddit ─────────────────────
const LONG = 'https://d.example/' + 'x'.repeat(5000);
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
  // the text of a Markdown link is only what is shown: clicking goes to the destination
  ['[https://a.com](https://b.com/x)', ['https://b.com/x']],
  ['[see https://a.com here](https://b.com/x) and https://c.com', ['https://b.com/x', 'https://c.com']],
  // explicit links keep their own punctuation
  ['[docs](https://example.org/wow! "title")', ['https://example.org/wow!']],
  // the body arrives as typed (raw_json=1): an entity typed after a bare link is not part of it, as in GFM
  ['&lt;https://example.org/wow!&gt;', ['https://example.org/wow']],
  ['[t](<https://example.org/a.>)', ['https://example.org/a.']],
  ['[see [manual] https://shown.example](https://dest.example)', ['https://dest.example']],
  ['[https://shown.example](unfinished', ['https://shown.example']],
  ['[t](https://dest.example/a "see https://title.example")', ['https://dest.example/a']],
  ["[t](https://dest.example/a 'see https://title.example')", ['https://dest.example/a']],
  ['[t](https://dest.example/a (see https://title.example))', ['https://dest.example/a']],
  ['[t](https://dest.example/a! )', ['https://dest.example/a!']],
  ['[t](https://d.example/a! "say \\"hi\\"")', ['https://d.example/a!']],
  ['[r/foo](/r/foo) and https://x.example/', ['https://x.example/']],
  // a bare URL outside link text keeps its brackets, as in GFM
  ['https://a.example[t](https://b.example)', []], // one GFM autolink whose host is not valid
  ['https://shop.example/?q=[status](open)&page=2', ['https://shop.example/?q=[status](open)&page=2']],
  ['see https://a.example/x and [t](https://b.example)', ['https://a.example/x', 'https://b.example']],
  ['[a](https://a.example) [b](https://b.example)', ['https://a.example', 'https://b.example']],
  // a link cannot hold a link: the inner one wins, the outer brackets are text
  ['[outer [inside](https://inside.example)](https://outside.example)', ['https://inside.example', 'https://outside.example']],
  ['[a [b](https://b.example) c](https://c.example) [d](https://d.example)', ['https://b.example', 'https://c.example', 'https://d.example']],
  ['[outer [inner](https://in.example) see https://also.example ](/r/foo)', ['https://in.example', 'https://also.example']],
  ['[outer [i](https://in.example)](https://out.example/x!)', ['https://in.example', 'https://out.example/x']],
  ['[a [b](https://b.example)] [c](https://c.example)', ['https://b.example', 'https://c.example']],
  // escapes inside <destination>
  ['[site](<https://dest.example/a\\>b!>)', ['https://dest.example/a>b!']],
  // <url> is a link of its own: brackets inside it are text
  ['<https://e.example/a](b)>', ['https://e.example/a](b)']],
  ['<https://e.example/a[b](c)>', ['https://e.example/a[b](c)']],
  ['see <https://e.example/a!>.', ['https://e.example/a!']],
  // a blank line ends the paragraph, and brackets left open there
  ['ends with [https://shown.example\n\nnew paragraph](https://dest.example)', ['https://shown.example', 'https://dest.example']],
  ['[t](https://dest.example/a "title\n\nhttps://next.example")', ['https://dest.example/a', 'https://next.example']],
  ['[t](https://dest.example/a "two\nlines")', ['https://dest.example/a']],
  // Windows line endings are the same blank lines
  ['ends with [https://shown.example\r\n\r\nnew paragraph](https://dest.example)', ['https://shown.example', 'https://dest.example']],
  ['[t](https://dest.example/a "title\r\n\r\nhttps://next.example")', ['https://dest.example/a', 'https://next.example']],
  // a backslash before a line break escapes nothing, so the blank line still ends the paragraph; as in GFM, a
  // bare link keeps a backslash (it changes a query value)
  ['ends with [https://shown.example\\\n\nnew paragraph](https://dest.example)', ['https://shown.example\\', 'https://dest.example']],
  ['https://e.example/?q=abc\\', ['https://e.example/?q=abc\\']],
  // a URL in the text of a reference-style link stops before the label
  ['[https://shown.example/path][guide]', ['https://shown.example/path']],
  // inside <url> a backslash is part of the link
  ['<https://one.example/?pattern=\\*>', ['https://one.example/?pattern=\\*']],
  // '>' belongs to a bare link; only <url> ends at '>'
  ['https://shop.example/search?filter=price>50', ['https://shop.example/search?filter=price>50']],
  ['https://shop.example/search?filter=price&gt;50 ok', ['https://shop.example/search?filter=price&gt;50']],
  ['https://docs.example/search?q=&lt;error', ['https://docs.example/search?q=&lt;error']],
  ['https://e.example/?q=AT&amp;T', ['https://e.example/?q=AT&amp;T']],
  ['https://files.example/a>b', ['https://files.example/a>b']],
  // a bare link wins unless the brackets around it really form a link
  ['[edit: try https://api.example/search?q=[status](open) for the list]', ['https://api.example/search?q=[status](open)']],
  ['[ stray and https://api.example/?q=[a](b) here', ['https://api.example/?q=[a](b)']],
  // www. links, as GFM makes them
  ['See www.example.com/guide.', ['http://www.example.com/guide']],
  ['[w](https://a.example) and www.b.example', ['https://a.example', 'http://www.b.example']],
  // not a link inside a word
  ['git+https://github.com/example/lib.git', []],
  ['view-source:https://e.example/path', []],
  ['x(https://e.example/a) *https://e.example/b* "https://e.example/c"', ['https://e.example/a', 'https://e.example/b', 'https://e.example/c']],
  // a list item, quote, heading or table row ends brackets left open on the line before
  ['- [Guide: https://one.example\n- FAQ](/r/books)', ['https://one.example']],
  ['> [quote https://one.example\n# Heading](/r/books)', ['https://one.example']],
  ['[a link across\nlines](https://one.example)', ['https://one.example']],
  // www. starts only where GFM allows it
  ['Paste SITE=www.example.org into the config', []],
  ['bob!www.example.com', []],
  ['(www.example.com)', ['http://www.example.com']],
  // table cells
  ['|https://docs.example/guide|https://mirror.example/guide|', ['https://docs.example/guide', 'https://mirror.example/guide']],
  ['| https://docs.example/guide |', ['https://docs.example/guide']],
  ['|https://docs.example/guide|', ['https://docs.example/guide']],
  // a trailing quote is dropped whatever came before, as cmark-gfm does
  ["https://en.wikipedia.org/wiki/Don't_Stop_Believin'", ["https://en.wikipedia.org/wiki/Don't_Stop_Believin"]],
  ["https://e.example/?q='sale'", ["https://e.example/?q='sale"]],
  ['[t](https://d.example/a (a (b) c))', ['https://d.example/a']],
  ['https://e.example/a&amp;&lt;', ['https://e.example/a']],
  ['https://e.example/a&;', ['https://e.example/a&;']],
  // any escaped ASCII punctuation stands for itself
  ['[docs](https://e.example/search\\?q=x)', ['https://e.example/search?q=x']],
  ['[docs](<https://e.example/search\\?q=x\\&y=1>)', ['https://e.example/search?q=x&y=1']],
  ['https://e.example/a\\_b\\?c', ['https://e.example/a_b?c']],
  // a non-breaking space ends a bare link like any space
  ['https://e.example/a\u00a0more', ['https://e.example/a']],
  // long destinations and titles are read in full up to Reddit's 10000-character comment limit
  ['[https://shown.example](' + LONG + ')', [LONG]],
  ['[https://shown.example](<' + LONG + '>)', [LONG]],
  ['[https://label.example](https://dest.example/a! "' + 't'.repeat(4200) + '")', ['https://dest.example/a!']],
  // brackets a URL opens itself are part of it
  ['https://shop.example/search?filter[price][min]=5', ['https://shop.example/search?filter[price][min]=5']],
  ['https://shop.example/?filters[tags][]=books and more', ['https://shop.example/?filters[tags][]=books']],
  // incomplete inline links are text: no space before the title, or unbalanced parentheses
  ['[https://label.example](<https://dest.example>"title")', ['https://label.example', 'https://dest.example']],
  ['[https://label.example](https://dest.example/(a b)', ['https://label.example', 'https://dest.example/(a']],
  // more than 32 nested parentheses in a destination is text, as in cmark
  ['[https://label.example](https://d.example/' + '('.repeat(33) + ')'.repeat(33) + ')', ['https://label.example', 'https://d.example/' + '('.repeat(33) + ')'.repeat(33)]],
  ['[https://label.example](https://d.example/' + '('.repeat(32) + ')'.repeat(32) + ')', ['https://d.example/' + '('.repeat(32) + ')'.repeat(32)]],
  // character references in a destination
  ['[d](https://e.example/?q=\\&#65;)', ['https://e.example/?q=&#65;']],
  ['[d](https://e.example/?q=&#xD800;&#56320;)', ['https://e.example/?q=\uFFFD\uFFFD']],
  // lengths count characters, not UTF-16 units: a long emoji title still ends its link
  ['[https://label.example](https://dest.example/a! "' + '😀'.repeat(5100) + '")', ['https://dest.example/a!']],
  ['[docs](https://one.example/a&#x3F;q=7)', ['https://one.example/a?q=7']],
  ['[docs](https://one.example/?a=1&#38;b=2)', ['https://one.example/?a=1&b=2']],
  // an unclosed destination is plain text with a bare link in it
  ['[t](https://example.org/a.', ['https://example.org/a']],
  // URLs in code are still links the commenter shared
  ['`curl https://api.example.com/v1`', ['https://api.example.com/v1']],
  ['&lt;https://example.com/a&gt;', ['https://example.com/a']],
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
for (const [input, want] of cases) assert.deepEqual(extractUrls(input), want, JSON.stringify(input).slice(0, 120));

// long inputs stay fast (Reddit comments are at most 10000 characters)
{
  const t = Date.now();
  extractUrls('https://a.com/' + ')'.repeat(10000));
  extractUrls('[https://a.b](https://a.b)'.repeat(400));
  extractUrls('](https://a.com/' + '('.repeat(9990));
  extractUrls('[' + 'https://a.b '.repeat(800) + '](https://c.d)');
  extractUrls('[a '.repeat(3000));
  extractUrls('['.repeat(10000));
  extractUrls('[x](' .repeat(2500));
  extractUrls('[x](<'.repeat(2000));
  extractUrls('[x](' + ' '.repeat(9990));
  extractUrls('['.repeat(5000) + '[a](https://a.b)'.repeat(300));
  extractUrls('https://a.b]('.repeat(900));
  extractUrls('https://a.b[t](https://c.d)'.repeat(400));
  extractUrls('https://a.b' + 'x'.repeat(9000) + '[t](https://c.d)');
  extractUrls('<https://a.b'.repeat(800));
  extractUrls('[a\n\n'.repeat(2000));
  extractUrls('[t](https://a.b "' + '\n'.repeat(4000));
  extractUrls('[x]('.repeat(2499) + ')');
  extractUrls('[x](a ('.repeat(1400) + ')');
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
