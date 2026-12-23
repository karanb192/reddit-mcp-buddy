/**
 * Find the images that belong to a Reddit post (and optionally its comments)
 * and describe every size Reddit offers for each, so a caller can pick one
 * that fits a payload budget. Pure functions: no network, no state.
 */

/** The only hosts images are ever fetched from. */
export const IMAGE_HOSTS = ['i.redd.it', 'preview.redd.it', 'external-preview.redd.it'] as const;

export interface ImageRendition {
  url: string;
  /** 0 when Reddit did not say */
  width: number;
  height: number;
}

export interface ImageCandidate {
  /** Where the image was found */
  origin: 'post' | 'gallery' | 'selftext' | 'comment';
  /** Set for origin "comment" */
  comment_id?: string;
  comment_author?: string;
  caption?: string;
  /** Found only as a link typed into text. It may be another post's image, so no NSFW mark covers it. */
  linked?: true;
  /** Largest first */
  renditions: ImageRendition[];
}

export interface SkippedImage {
  url: string;
  reason: string;
}

export interface ExtractedImages {
  candidates: ImageCandidate[];
  skipped: SkippedImage[];
}

export function isAllowedImageUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && (IMAGE_HOSTS as readonly string[]).includes(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Reddit escapes "&" as "&amp;" in some fields unless raw_json=1 was sent. */
function unescapeUrl(url: string): string {
  return url.replace(/&amp;/g, '&');
}

/** Reddit's own image URLs are a few hundred characters; a longer run in text is not one, and it would bloat the result. */
const MAX_LINK_LENGTH = 512;

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)(?:$|\?)/i;
const REDDIT_IMAGE_URL_RE = /https:\/\/(?:i|preview|external-preview)\.redd\.it\/[^\s)\]>"']+/gi;

type Loose = Record<string, any>;

function sortLargestFirst(list: ImageRendition[]): ImageRendition[] {
  // Unknown widths (0) sort last: they are only tried when nothing else fits.
  return [...list].sort((a, b) => b.width - a.width);
}

function dedupeRenditions(list: ImageRendition[]): ImageRendition[] {
  const seen = new Set<string>();
  return list.filter(r => (seen.has(r.url) ? false : (seen.add(r.url), true)));
}

function renditionsFromMetadata(meta: Loose): ImageRendition[] {
  const out: ImageRendition[] = [];
  const s = meta.s;
  if (s && typeof s.u === 'string') out.push({ url: unescapeUrl(s.u), width: s.x ?? 0, height: s.y ?? 0 });
  if (Array.isArray(meta.p)) {
    for (const p of meta.p) {
      if (p && typeof p.u === 'string') out.push({ url: unescapeUrl(p.u), width: p.x ?? 0, height: p.y ?? 0 });
    }
  }
  return out;
}

function renditionsFromPreview(data: Loose, originalUrl?: string): ImageRendition[] {
  const out: ImageRendition[] = [];
  const first = data.preview?.images?.[0];
  if (originalUrl) {
    out.push({ url: originalUrl, width: first?.source?.width ?? 0, height: first?.source?.height ?? 0 });
  }
  if (first) {
    if (typeof first.source?.url === 'string') {
      out.push({ url: unescapeUrl(first.source.url), width: first.source.width ?? 0, height: first.source.height ?? 0 });
    }
    for (const r of first.resolutions ?? []) {
      if (typeof r?.url === 'string') out.push({ url: unescapeUrl(r.url), width: r.width ?? 0, height: r.height ?? 0 });
    }
  }
  return out;
}

/** Images attached through media_metadata (galleries and inline images). Order follows gallery_data when present. */
function fromMediaMetadata(
  data: Loose,
  origin: ImageCandidate['origin'],
  skipped: SkippedImage[],
  extra: Pick<ImageCandidate, 'comment_id' | 'comment_author'> = {},
): ImageCandidate[] {
  const metadata: Loose | undefined = data.media_metadata;
  if (!metadata || typeof metadata !== 'object') return [];
  const order: Array<{ id: string; caption?: string }> = Array.isArray(data.gallery_data?.items)
    ? data.gallery_data.items.map((i: Loose) => ({ id: String(i.media_id), caption: i.caption }))
    : Object.keys(metadata).map(id => ({ id }));
  const found: ImageCandidate[] = [];
  for (const { id, caption } of order) {
    const meta = metadata[id];
    if (!meta) continue;
    if (meta.status && meta.status !== 'valid') {
      skipped.push({ url: id, reason: `media status "${meta.status}"` });
      continue;
    }
    if (meta.e !== 'Image') {
      skipped.push({ url: id, reason: `media type "${meta.e ?? 'unknown'}" is not a still image` });
      continue;
    }
    const renditions = dedupeRenditions(renditionsFromMetadata(meta));
    if (renditions.length) {
      found.push({ origin, ...extra, ...(caption ? { caption } : {}), renditions: sortLargestFirst(renditions) });
    }
  }
  return found;
}

/** Bare i.redd.it / preview.redd.it links typed into a text body. */
function fromTextLinks(
  text: string,
  origin: ImageCandidate['origin'],
  extra: Pick<ImageCandidate, 'comment_id' | 'comment_author'> = {},
): ImageCandidate[] {
  const urls = new Set<string>();
  for (const m of text.matchAll(REDDIT_IMAGE_URL_RE)) {
    const url = unescapeUrl(m[0]).replace(/[.,;]+$/, '');
    if (url.length <= MAX_LINK_LENGTH && isAllowedImageUrl(url)) urls.add(url);
  }
  return [...urls].map(url => ({ origin, ...extra, linked: true as const, renditions: [{ url, width: 0, height: 0 }] }));
}

/** Every image URL already covered by a candidate, ignoring the query string (it only carries signing and size). */
function urlKey(url: string): string {
  try {
    const u = new URL(url);
    return u.hostname + u.pathname;
  } catch {
    return url;
  }
}

function coveredKeys(list: ImageCandidate[]): Set<string> {
  const keys = new Set<string>();
  for (const c of list) for (const r of c.renditions) keys.add(urlKey(r.url));
  return keys;
}

function withoutCovered(found: ImageCandidate[], list: ImageCandidate[]): ImageCandidate[] {
  const keys = coveredKeys(list);
  return found.filter(c => !c.renditions.some(r => keys.has(urlKey(r.url))));
}

/**
 * The posts a crosspost shares, nearest first, and whether the chain ends at a post Reddit named
 * but did not send. A post that is not a crosspost gives an empty chain.
 */
export function sharedPostChain(post: Loose): { chain: Loose[]; unresolved: boolean } {
  const chain: Loose[] = [];
  let current = post;
  for (let depth = 0; depth < 8; depth++) {
    const next = current.crosspost_parent_list?.[0];
    if (!next || typeof next !== 'object') return { chain, unresolved: Boolean(current.crosspost_parent) };
    chain.push(next);
    current = next;
  }
  return { chain, unresolved: true };
}

/** The post itself: its main image, gallery, inline images and links in its text. */
export function extractPostImages(post: Loose): ExtractedImages {
  const skipped: SkippedImage[] = [];
  // A crosspost's images are on the post it shares. Its own preview is a copy of the first image
  // only: it must not hide a shared gallery, but for a single image it carries the sizes to use.
  const shared: Loose | undefined = post.crosspost_parent_list?.[0];
  const hasOwnMedia = Boolean(post.media_metadata || post.gallery_data);
  const source: Loose = shared && !hasOwnMedia && (shared.media_metadata || shared.gallery_data || !post.preview) ? shared : post;
  let candidates: ImageCandidate[] = [];

  if (source.gallery_data || source.media_metadata) {
    const fromMeta = fromMediaMetadata(source, source.gallery_data ? 'gallery' : 'selftext', skipped);
    candidates.push(...fromMeta);
  }

  const url: string | undefined = typeof source.url === 'string' ? unescapeUrl(source.url) : undefined;
  if (url && !source.is_gallery) {
    let host = '';
    try { host = new URL(url).hostname.toLowerCase(); } catch { /* not a URL */ }
    const looksLikeImage = source.post_hint === 'image' || IMAGE_EXT_RE.test(url);
    if (host && looksLikeImage) {
      if (isAllowedImageUrl(url)) {
        candidates.push({
          origin: 'post',
          renditions: sortLargestFirst(dedupeRenditions(renditionsFromPreview(source, url))),
        });
      } else if (source.preview?.images?.length) {
        // Hosted elsewhere (e.g. imgur) but Reddit keeps its own resized copies.
        const own = renditionsFromPreview(source).filter(r => isAllowedImageUrl(r.url));
        if (own.length) {
          candidates.push({ origin: 'post', renditions: sortLargestFirst(dedupeRenditions(own)) });
        } else {
          skipped.push({ url, reason: `host ${host} is not a Reddit image host` });
        }
      } else {
        skipped.push({ url, reason: `host ${host} is not a Reddit image host` });
      }
    }
  }

  if (typeof source.selftext === 'string' && source.selftext) {
    candidates.push(...withoutCovered(fromTextLinks(source.selftext, 'selftext'), candidates));
  }
  return { candidates, skipped };
}

/** Images posted in comments, in the order the comments appear in the tree (depth first). */
export function extractCommentImages(listing: Loose | undefined | ''): ExtractedImages {
  const skipped: SkippedImage[] = [];
  const candidates: ImageCandidate[] = [];
  const visit = (node: Loose | undefined | '') => {
    const children: Loose[] = (node && typeof node === 'object' ? node.data?.children : undefined) ?? [];
    for (const child of children) {
      if (child.kind !== 't1' || !child.data) continue;
      const c = child.data;
      const extra = { comment_id: String(c.id), comment_author: String(c.author) };
      const here = fromMediaMetadata(c, 'comment', skipped, extra);
      const body = typeof c.body === 'string' ? c.body : '';
      here.push(...withoutCovered(fromTextLinks(body, 'comment', extra), here));
      candidates.push(...here);
      visit(c.replies);
    }
  };
  visit(listing);
  return { candidates, skipped };
}

/**
 * Renditions to try, best first: the largest at or under maxWidth, then
 * progressively smaller ones. When every size is wider than maxWidth the
 * smallest is tried first, because it is the closest to the limit.
 */
export function renditionsToTry(candidate: ImageCandidate, maxWidth: number): ImageRendition[] {
  const sorted = sortLargestFirst(candidate.renditions);
  const fitting = sorted.filter(r => r.width > 0 && r.width <= maxWidth);
  const tooWide = sorted.filter(r => r.width > maxWidth);
  const unknown = sorted.filter(r => r.width === 0);
  // fitting is already largest first; then the unknown-width ones; then the too-wide ones, smallest first.
  return [...fitting, ...unknown, ...tooWide.reverse()];
}
