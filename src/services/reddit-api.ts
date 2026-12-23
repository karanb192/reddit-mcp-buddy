/**
 * Reddit API client with built-in error handling and retries
 */

import { 
  RedditPost, 
  RedditComment, 
  RedditUser, 
  RedditSubreddit, 
  RedditListing 
} from '../types/reddit.types.js';
import { AuthManager } from '../core/auth.js';
import { RateLimiter } from '../core/rate-limiter.js';
import { CacheManager } from '../core/cache.js';
import { isAllowedImageUrl } from './post-images.js';
import {
  WriteError,
  WriteErrorTriple,
  mapWriteError,
  mapWriteHttpError,
  redactWriteError,
} from './write-errors.js';

export interface RedditAPIOptions {
  authManager: AuthManager;
  rateLimiter: RateLimiter;
  cacheManager: CacheManager;
  timeout?: number;
}

export interface SubmitPostParams {
  subreddit: string;
  kind: 'self' | 'link';
  title: string;
  text?: string;
  url?: string;
  flair_id?: string;
  flair_text?: string;
  resubmit?: boolean;
  nsfw?: boolean;
  spoiler?: boolean;
  send_replies?: boolean;
}

export interface SubmitPostResult {
  /** Bare base36 post id (t3_ prefix stripped defensively) */
  id: string;
  /** Fullname (t3_<id>) */
  name: string;
  /** Full URL of the created post */
  url: string;
}

export interface SubmitCommentResult {
  /** Bare base36 comment id (t1_ prefix stripped defensively) */
  id: string;
  /** Absolute-path permalink (/r/sub/comments/...) */
  permalink: string;
}

export interface LinkFlair {
  id: string;
  text: string;
  text_editable: boolean;
  mod_only: boolean;
}

/** Shape of Reddit's { json: { errors, data } } write envelope */
interface WriteEnvelope<T> {
  json?: {
    errors?: WriteErrorTriple[];
    data?: T;
  };
}

const CREDENTIALS_NEEDED =
  'existing approved Reddit API credentials (REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET; see README -> Authentication). ' +
  'Reddit starts closing API access on 2027-01-12 for apps whose owners have not registered them at ' +
  'https://developers.reddit.com/app-registration.';

// Says the cause is access, not the subreddit, post or user, so the model stops retrying other names.
export const LOGGED_OUT_ENDED_MESSAGE =
  'Reddit ended logged-out RSS access on 2026-11-13 and stopped accepting new API access requests on ' +
  '2026-10-31, so this server needs ' + CREDENTIALS_NEEDED +
  ' This is not a problem with the subreddit, post, or user you asked for.';

/**
 * Thrown by every read when no credentials are configured, before any cache read or request. Reddit's
 * logged-out feeds are gone, so nothing can be read without them. Aggregating callers rethrow it unchanged,
 * so it is never reported as a failure of one subreddit.
 */
export class LoggedOutAccessEndedError extends Error {
  readonly status = 403;

  constructor() {
    super(LOGGED_OUT_ENDED_MESSAGE);
    this.name = 'LoggedOutAccessEndedError';
  }
}

/** A Reddit response together with the time it was fetched, so callers can say how fresh it is. */
export interface FetchedListing<T> {
  fetched_at: number;
  listing: RedditListing<T>;
}

/** A subreddit name in a reddit.com path. Profile subreddits (u_<username>) can contain hyphens, like usernames. */
const SUBREDDIT_IN_PATH = String.raw`u_[A-Za-z0-9_-]{3,20}|\w+`;
/** A username in a /user/<name>/ or /u/<name>/ path. */
const USERNAME_IN_PATH = String.raw`[A-Za-z0-9_-]{3,20}`;

const SHARE_LINK_RE = new RegExp(
  String.raw`^(?:https?:\/\/)?(?:(?:www|old|np|m|new)\.)?reddit\.com\/r\/(${SUBREDDIT_IN_PATH})\/s\/(\w+)\/?$`, 'i'
);
const POST_PATH_RE = new RegExp(
  String.raw`^\/(?:r\/(${SUBREDDIT_IN_PATH})|(?:user|u)\/(${USERNAME_IN_PATH}))\/comments\/([a-z0-9]+)(?:\.[a-z]+)?(?:\/|$)`, 'i'
);

/**
 * The subreddit and post id in a reddit.com post path: /r/<sub>/comments/<id>/... or, for a profile post,
 * /user/<name>/comments/<id>/... (the same post as /r/u_<name>/comments/<id>). The id may carry a format
 * suffix such as .json. Null for any other path.
 */
export function parsePostPath(pathname: string): { subreddit: string; id: string } | null {
  const m = pathname.match(POST_PATH_RE);
  return m ? { subreddit: m[1] ?? `u_${m[2]}`, id: m[3] } : null;
}

/** The URL when its host is reddit.com, a subdomain of it, or redd.it; a missing scheme means https. */
export function parseRedditUrl(url: string): URL | null {
  const text = url.trim();
  let parsed: URL;
  try {
    parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  const host = parsed.hostname.toLowerCase();
  return host === 'reddit.com' || host.endsWith('.reddit.com') || host === 'redd.it' ? parsed : null;
}

export function matchShareLink(url: string): RegExpMatchArray | null {
  const path = url.trim().split(/[?#]/, 1)[0];
  return path.match(SHARE_LINK_RE);
}

export class RedditAPI {
  private auth: AuthManager;
  private rateLimiter: RateLimiter;
  private cache: CacheManager;
  private timeout: number;
  private baseUrl = 'https://www.reddit.com';
  private oauthUrl = 'https://oauth.reddit.com';
  // Request deduplication: Map of in-flight requests keyed by endpoint
  private inFlightRequests: Map<string, Promise<any>> = new Map();
  // Track request start times for cleanup of stale in-flight requests
  private inFlightRequestTimestamps: Map<string, number> = new Map();
  // Max time to keep in-flight request tracked (5 minutes - longer than any normal request)
  private readonly IN_FLIGHT_REQUEST_TTL_MS = 5 * 60 * 1000;
  // Exponential backoff configuration
  private readonly MAX_BACKOFF_MS = 30000; // 30 second max backoff
  // Surface long upstream waits instead of consuming the client's request timeout.
  private readonly MAX_AUTO_RETRY_WAIT_MS = 5000;
  private readonly INITIAL_BACKOFF_MS = 100;
  private readonly BACKOFF_MULTIPLIER = 2;
  // Rules-family reads (rules, requirements, about, flairs) share one TTL so
  // invalidation and expiry behave uniformly across the aggregate rules tool.
  private readonly RULES_TTL_MS = 15 * 60 * 1000;

  constructor(options: RedditAPIOptions) {
    this.auth = options.authManager;
    this.rateLimiter = options.rateLimiter;
    this.cache = options.cacheManager;
    this.timeout = options.timeout ?? 10000; // Increased timeout to 10 seconds
  }

  // Runs before the cache as well as before the network, so a server without credentials never answers
  // from a cached response.
  private assertCredentials(): void {
    if (!this.auth.isAuthenticated()) {
      throw new LoggedOutAccessEndedError();
    }
  }

  /**
   * Browse a subreddit
   */
  async browseSubreddit(
    subreddit: string,
    sort: 'hot' | 'new' | 'top' | 'rising' | 'controversial' = 'hot',
    options: {
      limit?: number;
      time?: 'hour' | 'day' | 'week' | 'month' | 'year' | 'all';
      after?: string;
    } = {}
  ): Promise<RedditListing<RedditPost>> {
    this.assertCredentials();
    // Validate and clean subreddit name
    if (!subreddit || subreddit.trim() === '') {
      throw new Error('Subreddit name is required. Try "programming", "technology", "news", or "AskReddit"');
    }
    
    // Clean up subreddit name (remove r/ prefix if present, trim whitespace)
    subreddit = subreddit.replace(/^r\//, '').trim();
    
    const { limit = 10, time, after } = options;
    
    // Build cache key
    const cacheKey = CacheManager.createKey('subreddit', subreddit, sort, limit, time, after);
    
    // Check cache
    const cached = this.cache.get<RedditListing<RedditPost>>(cacheKey);
    if (cached) {
      return cached;
    }

    // Build URL
    const params = new URLSearchParams({
      limit: String(limit),
      raw_json: '1', // Avoid HTML entities
    });
    
    if (time && (sort === 'top' || sort === 'controversial')) {
      params.append('t', time);
    }
    
    if (after) {
      params.append('after', after);
    }

    // All subreddits use /r/ prefix
    const endpoint = `/r/${encodeURIComponent(subreddit)}/${sort}.json`;

    const data = await this.get<RedditListing<RedditPost>>(
      `${endpoint}?${params.toString()}`
    );

    // Cache result
    this.cache.set(cacheKey, data);

    return data;
  }

  /**
   * Get post details with comments
   */
  async getPost(
    postId: string,
    options: {
      limit?: number;
      sort?: 'best' | 'top' | 'new' | 'controversial' | 'qa';
      depth?: number;
    } = {}
  ): Promise<[RedditListing<RedditPost>, RedditListing<RedditComment>]> {
    this.assertCredentials();
    const { limit = 50, sort = 'best', depth = 3 } = options;

    // Extract subreddit and post ID from various formats
    let subreddit: string;
    let id: string;

    if (postId.includes('/comments/')) {
      // A full URL, or a path starting at /r/ or /user/
      const post = parsePostPath((postId.startsWith('/') ? postId.split(/[?#]/, 1)[0] : parseRedditUrl(postId)?.pathname) ?? '');
      if (!post) throw new Error('Invalid post URL format');
      ({ subreddit, id } = post);
    } else if (postId.includes('_')) {
      // Format: subreddit_postid (or _postid for short URLs like redd.it)
      // Use lastIndexOf to handle subreddits with underscores (e.g. world_news_1abc2d3)
      const lastUnderscore = postId.lastIndexOf('_');
      subreddit = postId.substring(0, lastUnderscore);
      id = postId.substring(lastUnderscore + 1);

      // Handle short URLs (redd.it) where subreddit is empty - fall through to lookup
      if (!subreddit) {
        const infoData = await this.get<RedditListing<RedditPost>>(
          `/api/info.json?id=t3_${encodeURIComponent(id)}`
        );
        if (!infoData.data.children.length) {
          throw new Error(`Post with ID ${id} not found`);
        }
        subreddit = infoData.data.children[0].data.subreddit;
      }
    } else {
      // Just the ID, need to fetch subreddit via /api/info
      id = postId;

      // Fetch post info to get subreddit
      const infoData = await this.get<RedditListing<RedditPost>>(
        `/api/info.json?id=t3_${encodeURIComponent(id)}`
      );

      if (!infoData.data.children.length) {
        throw new Error(`Post with ID ${id} not found`);
      }

      subreddit = infoData.data.children[0].data.subreddit;
    }

    const cacheKey = CacheManager.createKey('post', subreddit, id, sort, limit, depth);
    
    const cached = this.cache.get<[RedditListing<RedditPost>, RedditListing<RedditComment>]>(cacheKey);
    if (cached) {
      return cached;
    }

    const params = new URLSearchParams({
      limit: String(limit),
      sort,
      depth: String(depth),
      raw_json: '1',
    });

    const data = await this.get<[RedditListing<RedditPost>, RedditListing<RedditComment>]>(
      `/r/${encodeURIComponent(subreddit)}/comments/${encodeURIComponent(id)}.json?${params.toString()}`
    );

    this.cache.set(cacheKey, data);
    
    return data;
  }

  /** Mobile share codes omit the post ID; Reddit supplies it in a redirect. */
  async resolveShareLink(url: string): Promise<string> {
    this.assertCredentials();
    const match = matchShareLink(url);
    if (!match) {
      throw new Error('Not a Reddit share link');
    }
    const [, subreddit, code] = match;
    // The cache normalizes case. Hex preserves each byte of Reddit's opaque share code.
    const cacheKey = CacheManager.createKey('share', subreddit, Buffer.from(code, 'ascii').toString('hex'));
    const cached = this.cache.get<string>(cacheKey);
    if (cached) {
      return cached;
    }
    if (!this.rateLimiter.canMakeRequest()) {
      throw new Error(this.rateLimiter.getErrorMessage(true));
    }
    this.rateLimiter.recordRequest();

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);
    try {
      const shareUrl = `${this.baseUrl}/r/${subreddit}/s/${code}`;
      const response = await fetch(shareUrl, {
        headers: { 'User-Agent': this.auth.getUserAgent() },
        redirect: 'manual',
        signal: controller.signal,
      });
      await response.body?.cancel();
      if (response.status === 429 || response.status === 503) {
        const waitMs = this.getRetryAfterDelay(response)
          ?? (response.status === 429 ? this.getRateLimitResetDelay(response) : null)
          ?? this.INITIAL_BACKOFF_MS;
        throw this.retryWaitError(response.status, waitMs);
      }
      const location = response.headers.get('location');
      const fail = (why: string) => new Error(
        `Could not resolve the Reddit share link (${why}). Open it in a browser and pass the full reddit.com/r/<subreddit>/comments/<id> URL, or pass post_id.`
      );
      if (![301, 302, 303, 307, 308].includes(response.status) || !location) {
        throw fail(`HTTP ${response.status}, no redirect`);
      }
      let target: URL;
      try {
        target = new URL(location, shareUrl);
      } catch {
        throw fail('unreadable redirect');
      }
      const host = target.hostname.toLowerCase();
      if (target.protocol !== 'https:' || !(host === 'reddit.com' || host.endsWith('.reddit.com'))) {
        throw fail('redirected away from reddit.com');
      }
      if (!parsePostPath(target.pathname)) {
        throw fail('the link is expired or unknown');
      }
      const resolved = `${target.origin}${target.pathname}`;
      this.cache.set(cacheKey, resolved);
      return resolved;
    } catch (error) {
      if (controller.signal.aborted) {
        throw new Error('Reddit share link request timed out. Try again or pass the full post URL.');
      }
      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Download one image from a Reddit image host. Only i.redd.it, preview.redd.it and
   * external-preview.redd.it are fetched, including after redirects. No Reddit
   * credentials are sent to the image host. Each request, redirects included, counts against the rate limit.
   * Throws ImageFetchError when the body is over maxBytes or a rate limit refuses the request,
   * and an Error when the body is not a PNG, JPEG, GIF or WebP.
   */
  async fetchImage(url: string, maxBytes: number): Promise<{ data: Buffer; mimeType: string }> {
    this.assertCredentials();
    if (!isAllowedImageUrl(url)) {
      throw new Error('not a Reddit image host');
    }
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);
    try {
      let current = url;
      let response: Response | undefined;
      for (let hops = 0; hops <= 3; hops++) {
        if (!this.rateLimiter.canMakeRequest()) {
          throw new ImageFetchError(this.rateLimiter.getErrorMessage(this.auth.isAuthenticated()), 'rate_limited');
        }
        this.rateLimiter.recordRequest();
        response = await fetch(current, {
          headers: { 'User-Agent': this.auth.getUserAgent(), 'Accept': 'image/*' },
          redirect: 'manual',
          signal: controller.signal,
        });
        if (response.status >= 300 && response.status < 400) {
          await discard(response.body);
          const location = response.headers.get('location');
          if (!location) throw new Error(`redirect without a location (HTTP ${response.status})`);
          const next = new URL(location, current).toString();
          if (!isAllowedImageUrl(next)) throw new Error('redirected away from the Reddit image hosts');
          current = next;
          continue;
        }
        break;
      }
      if (!response || (response.status >= 300 && response.status < 400)) throw new Error('too many redirects');
      if (!response.ok) {
        await discard(response.body);
        if (response.status === 429) {
          const delay = this.getRetryAfterDelay(response);
          throw new ImageFetchError(`The image host is rate limiting (HTTP 429).${delay === null ? '' : ` Retry after ${Math.ceil(delay / 1000)} seconds.`}`, 'rate_limited');
        }
        throw new Error(`HTTP ${response.status}`);
      }

      const declared = Number(response.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > maxBytes) {
        await discard(response.body);
        throw new ImageFetchError(`image is ${declared} bytes, over the ${maxBytes} byte limit`, 'too_large', declared);
      }
      const chunks: Uint8Array[] = [];
      let total = 0;
      const reader = response.body?.getReader();
      if (!reader) throw new Error('empty response');
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await discard(reader);
          throw new ImageFetchError(`image is over the ${maxBytes} byte limit`, 'too_large');
        }
        chunks.push(value);
      }
      const data = Buffer.concat(chunks);
      const mimeType = sniffImageType(data);
      if (!mimeType) throw new Error('not a PNG, JPEG, GIF or WebP image');
      return { data, mimeType };
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Search Reddit
   */
  async search(
    query: string,
    options: {
      subreddit?: string;
      sort?: 'relevance' | 'hot' | 'top' | 'new' | 'comments';
      time?: 'hour' | 'day' | 'week' | 'month' | 'year' | 'all';
      limit?: number;
      after?: string;
      restrictSr?: boolean;
      includeNsfw?: boolean;
    } = {}
  ): Promise<RedditListing<RedditPost>> {
    this.assertCredentials();
    const { 
      subreddit, 
      sort = 'relevance', 
      time = 'all', 
      limit = 10,
      after,
      restrictSr = !!subreddit,
      includeNsfw = false
    } = options;

    const cacheKey = CacheManager.createKey('search', query, subreddit, sort, time, limit, after, includeNsfw ? 'nsfw' : 'sfw');
    
    const cached = this.cache.get<RedditListing<RedditPost>>(cacheKey);
    if (cached) {
      return cached;
    }

    const params = new URLSearchParams({
      q: query,
      sort,
      t: time,
      limit: String(limit),
      restrict_sr: String(restrictSr),
      raw_json: '1',
      // An app-only token gets no NSFW posts unless this is on (checked live, 2026-11-11). It is sent
      // either way so an account's own search preference cannot change the answer.
      include_over_18: includeNsfw ? 'on' : 'off',
    });

    if (after) {
      params.append('after', after);
    }

    const endpoint = subreddit 
      ? `/r/${encodeURIComponent(subreddit)}/search.json`
      : '/search.json';

    const data = await this.get<RedditListing<RedditPost>>(
      `${endpoint}?${params.toString()}`
    );

    this.cache.set(cacheKey, data);
    
    return data;
  }

  /**
   * Get user information
   */
  async getUser(username: string): Promise<RedditUser> {
    this.assertCredentials();
    const cacheKey = CacheManager.createKey('user', username);
    
    const cached = this.cache.get<RedditUser>(cacheKey);
    if (cached) {
      return cached;
    }

    const data = await this.get<{ data: RedditUser }>(
      `/user/${encodeURIComponent(username)}/about.json`
    );

    const user = data.data;
    this.cache.set(cacheKey, user);
    
    return user;
  }

  /**
   * Get user's recent posts
   */
  async getUserPosts(
    username: string,
    type: 'submitted' | 'comments' = 'submitted',
    options: {
      sort?: 'new' | 'top' | 'hot';
      time?: 'hour' | 'day' | 'week' | 'month' | 'year' | 'all';
      limit?: number;
    } = {}
  ): Promise<RedditListing<RedditPost | RedditComment>> {
    this.assertCredentials();
    const { sort = 'new', time = 'all', limit = 10 } = options;
    
    const cacheKey = CacheManager.createKey('user-posts', username, type, sort, time, limit);
    
    const cached = this.cache.get<RedditListing<RedditPost | RedditComment>>(cacheKey);
    if (cached) {
      return cached;
    }

    const params = new URLSearchParams({
      sort,
      t: time,
      limit: String(limit),
      raw_json: '1',
    });

    const data = await this.get<RedditListing<RedditPost | RedditComment>>(
      `/user/${encodeURIComponent(username)}/${type}.json?${params.toString()}`
    );

    this.cache.set(cacheKey, data);
    
    return data;
  }

  /**
   * Get subreddit information
   */
  async getSubreddit(name: string): Promise<RedditSubreddit> {
    this.assertCredentials();
    const cacheKey = CacheManager.createKey('subreddit-info', name);
    
    const cached = this.cache.get<RedditSubreddit>(cacheKey);
    if (cached) {
      return cached;
    }

    const data = await this.get<{ data: RedditSubreddit }>(
      `/r/${encodeURIComponent(name)}/about.json`
    );

    const subreddit = data.data;
    this.cache.set(cacheKey, subreddit);
    
    return subreddit;
  }

  /**
   * Reddit's own subreddit search (GET /subreddits/search). Credentials only.
   */
  async searchSubreddits(query: string, limit: number = 10, includeNsfw: boolean = false): Promise<FetchedListing<RedditSubreddit>> {
    this.assertCredentials();
    const cacheKey = CacheManager.createKey('subreddit-search', query, limit, includeNsfw ? 'nsfw' : 'sfw');
    const cached = this.cache.get<FetchedListing<RedditSubreddit>>(cacheKey);
    if (cached) {
      return cached;
    }

    const params = new URLSearchParams({
      q: query,
      limit: String(limit),
      raw_json: '1',
    });
    // Reddit leaves NSFW subreddits out of this search unless asked (checked live, 2026-11-11).
    if (includeNsfw) {
      params.set('include_over_18', 'on');
    }
    const listing = await this.get<RedditListing<RedditSubreddit>>(
      `/subreddits/search.json?${params.toString()}`
    );

    const result = { fetched_at: Date.now(), listing };
    this.cache.set(cacheKey, result);
    return result;
  }

  /**
   * Look up subreddits by exact name in one request (GET /api/info?sr_name=a,b,c, at most 100 names).
   * Names Reddit does not return are absent from the listing. Credentials only.
   */
  async getSubredditsByName(names: string[]): Promise<FetchedListing<RedditSubreddit>> {
    this.assertCredentials();
    if (names.length === 0 || names.length > 100) {
      throw new Error('Subreddit name lookup takes 1 to 100 names');
    }
    const cacheKey = CacheManager.createKey('subreddit-names', ...[...names].map(n => n.toLowerCase()).sort());
    const cached = this.cache.get<FetchedListing<RedditSubreddit>>(cacheKey);
    if (cached) {
      return cached;
    }

    const listing = await this.get<RedditListing<RedditSubreddit>>(
      `/api/info.json?sr_name=${names.map(n => encodeURIComponent(n)).join(',')}&raw_json=1`
    );

    const result = { fetched_at: Date.now(), listing };
    this.cache.set(cacheKey, result);
    return result;
  }

  /**
   * Get trending subreddits
   */
  async getTrending(): Promise<string[]> {
    this.assertCredentials();
    const cacheKey = CacheManager.createKey('trending');
    
    const cached = this.cache.get<string[]>(cacheKey);
    if (cached) {
      return cached;
    }

    // Reddit's trending API has been deprecated, so we'll use popular subreddits
    const popular = await this.browseSubreddit('popular', 'hot', { limit: 25 });
    
    // Extract unique subreddits from popular posts
    const subreddits = new Set<string>();
    popular.data.children.forEach(child => {
      subreddits.add(child.data.subreddit);
    });
    
    const trending = Array.from(subreddits).slice(0, 10);
    this.cache.set(cacheKey, trending);

    return trending;
  }

  // ── Write support (v1.2.0) ─────────────────────────────────────────────────
  // Writes require OAuth user context and share the read RateLimiter: every
  // POST consumes a Reddit quota slot exactly like a read does.

  /**
   * Private: POST transport for Reddit write endpoints.
   *
   * CRITICAL: this transport NEVER auto-retries after the request body has
   * been sent. Reddit offers no idempotency key, so a retry on timeout,
   * ECONNRESET, 5xx, or anything else post-send risks a duplicate post; the
   * read path's retry logic (getImpl) is deliberately not reused here. The
   * only safe rejection is the pre-send rate-limit check. Error text leaving
   * this transport is redacted (redactWriteError) and HTTP failures map via
   * mapWriteHttpError; raw response bodies are never echoed.
   */
  private async postForm<T>(
    endpoint: string,
    form: URLSearchParams,
    context: { subreddit?: string } = {}
  ): Promise<T> {
    // Pre-send rejection is safe: nothing has been transmitted yet.
    if (!this.rateLimiter.canMakeRequest()) {
      throw new Error(this.rateLimiter.getErrorMessage(this.auth.isAuthenticated()));
    }

    // getHeaders() may refresh the OAuth token; still pre-send.
    const headers = await this.auth.getHeaders();
    headers['Content-Type'] = 'application/x-www-form-urlencoded';

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);

    // Record before fetch: the quota slot is spent the moment the request is
    // transmitted, and a timeout after send still consumed it.
    this.rateLimiter.recordRequest();

    let response: Response;
    try {
      response = await fetch(`${this.oauthUrl}${endpoint}`, {
        method: 'POST',
        headers,
        body: form.toString(),
        signal: controller.signal,
      });
    } catch (error: any) {
      clearTimeout(timeoutId);
      // Post-send failure: whether Reddit accepted the write is unknowable
      // here. Surface that honestly instead of retrying. The WriteGate only
      // records SUCCESSFUL submits for idempotent replay, so nothing exists
      // to replay on this path and a blind re-issue can double-post; the
      // message tells the caller to check for the write first.
      if (error.name === 'AbortError') {
        throw new Error(
          `Write request timed out after ${this.timeout}ms. The submit may or may not have reached Reddit and was NOT retried automatically. A retry is not guaranteed to be a no-op (nothing was recorded for replay because the outcome is unknown): check the acting user's newest submissions for the write, and re-issue only if it is missing.`
        );
      }
      throw new Error(redactWriteError(
        `Write request failed before a response arrived: ${error?.message || String(error)}. It was NOT retried automatically, and a retry is not guaranteed to be a no-op: check the acting user's newest submissions for the write before re-issuing.`
      ));
    }
    clearTimeout(timeoutId);

    if (response.status === 401) {
      this.auth.invalidateAccessToken();
      // Do NOT refresh-and-resubmit: the body was already sent once and a
      // resubmit could double-post. The next call re-mints the token.
      throw new Error(
        'Reddit rejected the write with 401 (expired or invalid token). Not resubmitting automatically; the token refreshes on the next call, so try once more.'
      );
    }

    if (!response.ok) {
      throw mapWriteHttpError(response.status, context.subreddit);
    }

    try {
      return await response.json() as T;
    } catch {
      throw new Error('Reddit returned a non-JSON response to a write request.');
    }
  }

  /**
   * Submit a self or link post via POST /api/submit.
   * api_type=json is mandatory: without it Reddit answers with the legacy
   * jquery response instead of { json: { errors, data } }.
   */
  async submitPost(params: SubmitPostParams): Promise<SubmitPostResult> {
    // Pre-send guard: a link submit without a URL would reach Reddit and
    // burn a quota slot only to fail with NO_URL.
    if (params.kind === 'link' && !params.url) {
      throw new WriteError(mapWriteError([['NO_URL', 'a link post needs a url', 'url']]));
    }

    const form = new URLSearchParams({
      api_type: 'json',
      sr: params.subreddit,
      kind: params.kind,
      title: params.title,
    });
    // Only include params that are set: Reddit treats an absent field and an
    // explicit default differently for some settings (e.g. flair).
    if (params.kind === 'self') {
      if (params.text !== undefined) form.set('text', params.text);
    } else {
      form.set('url', params.url as string);
    }
    if (params.send_replies !== undefined) form.set('sendreplies', String(params.send_replies));
    if (params.resubmit !== undefined) form.set('resubmit', String(params.resubmit));
    if (params.nsfw !== undefined) form.set('nsfw', String(params.nsfw));
    if (params.spoiler !== undefined) form.set('spoiler', String(params.spoiler));
    if (params.flair_id !== undefined) form.set('flair_id', params.flair_id);
    if (params.flair_text !== undefined) form.set('flair_text', params.flair_text);

    const body = await this.postForm<WriteEnvelope<{ id?: string; name?: string; url?: string }>>(
      '/api/submit',
      form,
      { subreddit: params.subreddit }
    );

    const errors = body?.json?.errors ?? [];
    if (errors.length > 0) {
      throw new WriteError(mapWriteError(errors));
    }

    const data = body?.json?.data;
    if (!data?.url) {
      throw new Error('Reddit accepted the submit but returned no post data (unexpected response shape).');
    }
    // id is ALWAYS the bare base36 id: strip a t3_ prefix defensively in case
    // only the fullname is present (the gallery endpoint returns fullnames).
    const id = String(data.id ?? data.name ?? '').replace(/^t3_/, '');
    return { id, name: data.name ?? `t3_${id}`, url: data.url };
  }

  /**
   * Submit a comment or reply via POST /api/comment.
   * thingId is a fullname: t3_<post> for a top-level comment, t1_<comment>
   * for a reply. The success payload lives at json.data.things[0].data.
   */
  async submitComment(thingId: string, text: string): Promise<SubmitCommentResult> {
    const form = new URLSearchParams({
      api_type: 'json',
      thing_id: thingId,
      text,
    });

    const body = await this.postForm<WriteEnvelope<{ things?: Array<{ data?: { id?: string; permalink?: string } }> }>>(
      '/api/comment',
      form
    );

    const errors = body?.json?.errors ?? [];
    if (errors.length > 0) {
      throw new WriteError(mapWriteError(errors));
    }

    const thing = body?.json?.data?.things?.[0]?.data;
    if (!thing?.id) {
      throw new Error('Reddit accepted the comment but returned no comment data (unexpected response shape).');
    }
    const id = String(thing.id).replace(/^t1_/, '');
    // Absolute-path permalink: strip any scheme+host Reddit may prepend
    const permalink = String(thing.permalink ?? '').replace(/^https?:\/\/[^/]+/, '');
    return { id, permalink };
  }

  /**
   * Raw subreddit rules via GET /r/{sub}/about/rules.json. Read traffic:
   * normal retry behavior applies (only the POST transport forbids retry).
   */
  async getSubredditRulesRaw(subreddit: string): Promise<any> {
    const cacheKey = CacheManager.createKey('rules', subreddit, 'rules');
    const cached = this.cache.get<any>(cacheKey);
    if (cached) {
      return cached;
    }

    const data = await this.get<any>(`/r/${encodeURIComponent(subreddit)}/about/rules.json`);
    this.cache.set(cacheKey, data, this.RULES_TTL_MS);
    return data;
  }

  /**
   * Posting requirements via GET /api/v1/{sub}/post_requirements (needs
   * OAuth with the submit scope). Returns null instead of throwing on
   * 403/404: profile (u_) subreddits have no requirements endpoint, and the
   * tool layer reports "unavailable for profile subreddits". The null is
   * cached too, so repeat rules calls for a profile sub cost zero requests.
   */
  async getPostRequirements(subreddit: string): Promise<Record<string, unknown> | null> {
    const cacheKey = CacheManager.createKey('rules', subreddit, 'requirements');
    // Wrapper object so a cached "unavailable" (null) is distinguishable
    // from a cache miss (cache.get returns null for both otherwise).
    const cached = this.cache.get<{ requirements: Record<string, unknown> | null }>(cacheKey);
    if (cached) {
      return cached.requirements;
    }

    let requirements: Record<string, unknown> | null = null;
    try {
      requirements = await this.get<Record<string, unknown>>(
        `/api/v1/${encodeURIComponent(subreddit)}/post_requirements`
      );
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status !== 403 && status !== 404) {
        throw error;
      }
    }
    this.cache.set(cacheKey, { requirements }, this.RULES_TTL_MS);
    return requirements;
  }

  /**
   * Full about.json data for a subreddit, cached under the rules family so
   * the aggregate rules tool's reads expire and invalidate uniformly.
   * (getSubreddit() exists but caches under its own key/TTL; the rules tool
   * needs capability flags like submission_type on the rules TTL.)
   */
  async getSubredditAboutFull(subreddit: string): Promise<any> {
    const cacheKey = CacheManager.createKey('rules', subreddit, 'about');
    const cached = this.cache.get<any>(cacheKey);
    if (cached) {
      return cached;
    }

    const resp = await this.get<{ data: any }>(`/r/${encodeURIComponent(subreddit)}/about.json`);
    const about = resp.data;
    this.cache.set(cacheKey, about, this.RULES_TTL_MS);
    return about;
  }

  /**
   * Link flair choices via GET /r/{sub}/api/link_flair_v2.json. That endpoint
   * 403s for non-privileged users in some subreddits, so fall back to the
   * flairselector POST (which serves the selectable choices to anyone who can
   * post) and adapt to the same shape. Returns [] when flairs are disabled.
   */
  async getLinkFlairs(subreddit: string): Promise<LinkFlair[]> {
    const cacheKey = CacheManager.createKey('rules', subreddit, 'flairs');
    const cached = this.cache.get<LinkFlair[]>(cacheKey);
    if (cached) {
      return cached;
    }

    let flairs: LinkFlair[] = [];
    try {
      const raw = await this.get<any[]>(`/r/${encodeURIComponent(subreddit)}/api/link_flair_v2.json`);
      flairs = Array.isArray(raw)
        ? raw.map(f => ({
            id: String(f.id ?? ''),
            text: String(f.text ?? ''),
            text_editable: !!f.text_editable,
            mod_only: !!f.mod_only,
          }))
        : [];
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status === 403) {
        flairs = await this.getFlairsViaSelector(subreddit);
      } else if (status === 404) {
        flairs = []; // flairs disabled for this subreddit
      } else {
        throw error;
      }
    }

    this.cache.set(cacheKey, flairs, this.RULES_TTL_MS);
    return flairs;
  }

  /**
   * Private: flairselector fallback. A POST, but read-shaped (it creates
   * nothing), so routing it through the no-retry transport is safe. Any
   * failure means "no flair choices available", never a fatal error: the
   * rules tool degrades to an availability note instead.
   */
  private async getFlairsViaSelector(subreddit: string): Promise<LinkFlair[]> {
    try {
      // name omitted from the form: that selects flair choices for a new link
      const data = await this.postForm<{ choices?: any[] }>(
        `/r/${encodeURIComponent(subreddit)}/api/flairselector`,
        new URLSearchParams(),
        { subreddit }
      );
      const choices = data?.choices;
      if (!Array.isArray(choices)) {
        return [];
      }
      return choices.map(c => ({
        id: String(c.flair_template_id ?? ''),
        text: String(c.flair_text ?? ''),
        text_editable: !!c.flair_text_editable,
        // flairselector only serves choices the user may apply
        mod_only: false,
      }));
    } catch {
      return []; // flairs disabled (empty/non-JSON body) or inaccessible
    }
  }

  /**
   * Identity via GET /api/v1/me, deliberately uncached: this is the startup
   * probe proving the token carries real user context. App-only
   * (client_credentials) tokens have no user identity and cannot post.
   */
  async getMe(): Promise<any> {
    return this.get<any>('/api/v1/me');
  }

  /**
   * Fresh post lookup via GET /api/info.json, BYPASSING the cache entirely:
   * verify-after-submit must see Reddit's current state (removed_by_category
   * lands seconds after submit), never a pre-write cached listing.
   * Returns the first child's data, or null when the post is not found.
   */
  async getPostInfoFresh(fullnameOrId: string): Promise<RedditPost | null> {
    const id = fullnameOrId.replace(/^t3_/, '');
    const data = await this.get<RedditListing<RedditPost>>(
      `/api/info.json?id=t3_${encodeURIComponent(id)}`
    );
    return data?.data?.children?.[0]?.data ?? null;
  }

  /**
   * Private: Error carrying the HTTP status that caused it, so callers can
   * distinguish failure classes without parsing message text.
   */
  private retryWaitError(status: number, waitMs: number): Error {
    const reason = status === 429 ? 'Reddit rate limit' : 'Reddit is temporarily unavailable';
    return this.httpError(`${reason} (HTTP ${status}). Retry in ${Math.ceil(waitMs / 1000)}s.`, status);
  }

  private httpError(message: string, status: number): Error {
    const err: Error & { status?: number } = new Error(message);
    err.status = status;
    return err;
  }

  /**
   * Private: Calculate exponential backoff with jitter
   */
  private calculateBackoff(retriesLeft: number): number {
    const maxRetries = 2;
    const retriesUsed = maxRetries - retriesLeft;

    // Exponential backoff: INITIAL * MULTIPLIER^retriesUsed
    const baseBackoff = this.INITIAL_BACKOFF_MS * Math.pow(this.BACKOFF_MULTIPLIER, retriesUsed);

    // Cap at max backoff
    const cappedBackoff = Math.min(baseBackoff, this.MAX_BACKOFF_MS);

    // Add jitter (±20% of backoff) to prevent thundering herd
    const jitter = cappedBackoff * 0.2 * (Math.random() * 2 - 1);
    const backoff = Math.max(0, cappedBackoff + jitter);

    return Math.round(backoff);
  }

  /**
   * Private: Extract retry-after delay from response headers
   */
  private getRetryAfterDelay(response: Response): number | null {
    const retryAfter = response.headers.get('retry-after');
    if (!retryAfter) return null;

    // Retry-After can be seconds or HTTP date
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) {
      return seconds >= 0 ? seconds * 1000 : null;
    }

    // Try parsing as HTTP date
    try {
      const retryDate = new Date(retryAfter);
      const delay = retryDate.getTime() - Date.now();
      return Number.isFinite(delay) ? Math.max(0, delay) : null;
    } catch {
      return null;
    }
  }

  /**
   * Private: Delay until the rate-limit window resets, from Reddit's
   * x-ratelimit-reset header (seconds until reset), which Reddit can send
   * on a 429 that carries no Retry-After.
   */
  private getRateLimitResetDelay(response: Response): number | null {
    const reset = response.headers.get('x-ratelimit-reset');
    if (!reset) return null;
    const seconds = parseFloat(reset);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    // +1s cushion so the retry lands inside the next window
    return (seconds + 1) * 1000;
  }

  /**
   * Private: Clean up stale in-flight requests to prevent memory leaks
   */
  private cleanupStaleInFlightRequests(): void {
    const now = Date.now();
    for (const [endpoint, timestamp] of this.inFlightRequestTimestamps.entries()) {
      if (now - timestamp > this.IN_FLIGHT_REQUEST_TTL_MS) {
        this.inFlightRequests.delete(endpoint);
        this.inFlightRequestTimestamps.delete(endpoint);
      }
    }
  }

  /**
   * Private: Make GET request to Reddit API with retry logic and deduplication
   */
  private async get<T>(endpoint: string, retries: number = 2): Promise<T> {
    // Clean up stale requests periodically to prevent memory leaks
    this.cleanupStaleInFlightRequests();

    // Check for in-flight request (deduplication)
    const inFlightRequest = this.inFlightRequests.get(endpoint);
    if (inFlightRequest) {
      return inFlightRequest as Promise<T>;
    }

    // Create promise for this request
    const requestPromise = this.getImpl<T>(endpoint, retries);

    // Track the in-flight request with timestamp
    this.inFlightRequests.set(endpoint, requestPromise);
    this.inFlightRequestTimestamps.set(endpoint, Date.now());

    // Clean up when done (success or error)
    // The .catch(() => {}) prevents unhandled rejection warnings on the floating
    // .finally() chain — the caller handles the actual rejection via the returned promise.
    requestPromise.finally(() => {
      this.inFlightRequests.delete(endpoint);
      this.inFlightRequestTimestamps.delete(endpoint);
    }).catch(() => {});

    return requestPromise;
  }

  /**
   * Private: Implementation of GET request with retry logic
   */
  private async getImpl<T>(endpoint: string, retries: number = 2): Promise<T> {
    this.assertCredentials();
    // Check rate limit
    if (!this.rateLimiter.canMakeRequest()) {
      throw new Error(this.rateLimiter.getErrorMessage(true));
    }

    let headers = await this.auth.getHeaders();

    // Create abort controller for timeout
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);

    try {
      const response = await fetch(`${this.oauthUrl}${endpoint}`, {
        headers,
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      // Record successful request
      this.rateLimiter.recordRequest();

      // Handle auth token expiry
      if (response.status === 401 && retries > 0) {
        // Token might be expired, try refreshing
        try {
          await this.auth.refreshAccessToken();
          headers = await this.auth.getHeaders();
          // Retry with new token
          return this.getImpl<T>(endpoint, retries - 1);
        } catch (refreshError) {
          throw new Error(this.auth.usesRefreshToken()
            ? 'Authentication failed. Reauthorize your Reddit app and update REDDIT_REFRESH_TOKEN, or check the app credentials.'
            : 'Authentication failed. Please run: reddit-mcp-buddy --auth');
        }
      }

      // Handle errors
      if (!response.ok) {
        if (response.status === 503 || response.status === 429) {
          const waitMs = this.getRetryAfterDelay(response)
            ?? (response.status === 429 ? this.getRateLimitResetDelay(response) : null)
            ?? this.calculateBackoff(retries);
          if (retries > 0 && waitMs <= this.MAX_AUTO_RETRY_WAIT_MS) {
            await new Promise(resolve => setTimeout(resolve, waitMs));
            return this.getImpl<T>(endpoint, retries - 1);
          }
          throw this.retryWaitError(response.status, waitMs);
        }

        if (response.status === 404) {
          // Extract subreddit name from URL if possible
          const subredditMatch = endpoint.match(/\/r\/([^\/]+)/);
          const subredditName = subredditMatch ? subredditMatch[1] : 'resource';
          throw this.httpError(`Not found - r/${subredditName} does not exist or is inaccessible`, 404);
        }
        if (response.status === 403) {
          // For 403, try to determine if it's a non-existent subreddit or private
          const subredditMatch = endpoint.match(/\/r\/([^\/]+)/);
          const subredditName = subredditMatch ? subredditMatch[1] : null;

          if (subredditName) {
            // Common issue: Reddit returns 403 for both non-existent and private subreddits
            throw this.httpError(`Cannot access r/${subredditName} - it may be private, quarantined, or doesn't exist. Try a public subreddit like 'programming', 'technology', or 'news'`, 403);
          }
          throw this.httpError('Access forbidden - the requested content may be private or restricted', 403);
        }

        // The upstream body is untrusted and can be a whole HTML page, so only a short plain-text excerpt reaches the model.
        let errorText = '';
        try {
          errorText = (await response.text()).slice(0, 2000).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
        } catch {
          errorText = 'Unable to read error response';
        }

        throw this.httpError(`Reddit API error (${response.status}): ${errorText}`, response.status);
      }

      // Try to parse JSON
      const contentType = response.headers.get('content-type');

      // Check for HTML responses (handles case variations and charset parameters)
      // Examples: "text/html", "TEXT/HTML", "text/html; charset=utf-8", "application/xhtml+xml"
      if (contentType) {
        const normalizedType = contentType.toLowerCase().split(';')[0].trim();
        if (normalizedType === 'text/html' || normalizedType === 'application/xhtml+xml') {
          throw new Error('Reddit returned HTML instead of JSON - the subreddit may be inaccessible or there may be a Reddit issue');
        }
      }
      
      const data = await response.json();
      return data as T;
      
    } catch (error: any) {
      clearTimeout(timeoutId);

      // Log the actual error for debugging
      console.error('Reddit API Error:', error.message || error);

      if (error.name === 'AbortError') {
        // Retry on timeout if retries available
        if (retries > 0) {
          const backoffMs = this.calculateBackoff(retries);
          await new Promise(resolve => setTimeout(resolve, backoffMs));
          return this.getImpl<T>(endpoint, retries - 1);
        }
        throw new Error('Request timeout (10s exceeded) - Reddit may be slow or unreachable. Try again or check if Reddit is blocked on your network.');
      }

      // Common network errors - retry transient ones
      if (error.code === 'ECONNRESET' && retries > 0) {
        const backoffMs = this.calculateBackoff(retries);
        await new Promise(resolve => setTimeout(resolve, backoffMs));
        return this.getImpl<T>(endpoint, retries - 1);
      }

      if (error.code === 'ENOTFOUND') {
        throw new Error('Cannot resolve Reddit domain - check DNS settings or if Reddit is blocked by your ISP/firewall');
      }

      if (error.code === 'ECONNREFUSED') {
        throw new Error('Connection refused - Reddit may be blocked by firewall or network policy');
      }

      if (error.code === 'ETIMEDOUT') {
        // Retry on connection timeout with exponential backoff
        if (retries > 0) {
          const backoffMs = this.calculateBackoff(retries);
          await new Promise(resolve => setTimeout(resolve, backoffMs));
          return this.getImpl<T>(endpoint, retries - 1);
        }
        throw new Error('Connection timeout - Reddit may be blocked or network is unstable');
      }

      if (error.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE') {
        throw new Error('SSL certificate error - may be caused by proxy or firewall');
      }

      // Fetch-specific errors
      if (error.cause?.code === 'ENOTFOUND') {
        throw new Error(`Cannot reach Reddit servers - ${error.cause.hostname || 'reddit.com'} is not accessible. Check if Reddit is blocked in your region/network.`);
      }

      if (error.message?.includes('fetch failed')) {
        // Extract more details from the fetch error
        const details = error.cause ? ` (${error.cause.code || error.cause.message})` : '';
        throw new Error(`Failed to connect to Reddit${details}. Common causes: firewall blocking, geo-restriction, or ISP blocking Reddit.`);
      }

      if (error.message?.includes('fetch')) {
        throw new Error(`Network error accessing Reddit: ${error.message}. If Reddit works in your browser, try using a VPN.`);
      }

      // Pass through the original error if we don't have a specific handler
      throw error;
    }
  }
}

/**
 * A failed image download whose cause decides what a caller does next: another size can fix
 * too_large, nothing in the same call fixes rate_limited (this server's limiter, or HTTP 429
 * from the image host). `bytes` is the image's size when the host declared one.
 */
export class ImageFetchError extends Error {
  constructor(message: string, readonly reason: 'too_large' | 'rate_limited', readonly bytes?: number) {
    super(message);
    this.name = 'ImageFetchError';
  }
}

/** Drop a response nobody will read. A failure to drop it must not replace the reason it was dropped. */
async function discard(stream: { cancel(): Promise<void> } | null | undefined): Promise<void> {
  try { await stream?.cancel(); } catch { /* the caller's own error is the one that matters */ }
}

/** Identify an image by its first bytes, so an HTML error page is never returned as an image. */
function sniffImageType(b: Buffer): string | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && b.toString('latin1', 0, 4) === 'GIF8') return 'image/gif';
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}
