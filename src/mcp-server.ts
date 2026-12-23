/**
 * Proper MCP Server implementation with stdio and streamable HTTP transports
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  Tool
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { createServer, IncomingMessage, ServerResponse } from 'http';

import { AuthManager } from './core/auth.js';
import { CacheManager } from './core/cache.js';
import { RateLimiter } from './core/rate-limiter.js';
import { WriteGate } from './core/write-gate.js';
import { NsfwMode, NSFW_ENV, parseNsfwMode } from './core/nsfw.js';
import { RedditAPI, LOGGED_OUT_ENDED_MESSAGE } from './services/reddit-api.js';
import {
  RedditTools,
  browseSubredditSchema,
  searchRedditSchema,
  getPostDetailsSchema,
  getPostImagesSchema,
  userAnalysisSchema,
  redditExplainSchema,
  findSubredditsSchema,
} from './tools/index.js';
import {
  RedditWriteTools,
  WriteConfirmer,
  createPostSchema,
  addCommentSchema,
  subredditRulesSchema,
} from './tools/write.js';

// Server metadata
export const SERVER_NAME = 'reddit-mcp-buddy';
export const SERVER_VERSION = '1.5.0';

export const MAX_TOOL_INPUT_ELEMENTS = 1000;

// The low-level Server has no maxToolInputElements option, so oversized arguments are refused here before tool schema validation.
function exceedsElementLimit(value: unknown): boolean {
  let count = 0;
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === null || typeof node !== 'object') continue;
    if (Array.isArray(node)) {
      for (const child of node) {
        if (++count > MAX_TOOL_INPUT_ELEMENTS) return true;
        stack.push(child);
      }
      continue;
    }
    for (const key in node) {
      if (!Object.prototype.hasOwnProperty.call(node, key)) continue;
      if (++count > MAX_TOOL_INPUT_ELEMENTS) return true;
      stack.push((node as Record<string, unknown>)[key]);
    }
  }
  return false;
}

// MCP Response validation schemas (per MCP spec)
const ContentBlockSchema = z.object({
  type: z.enum(['text', 'image']),
  text: z.string().optional(),
  data: z.string().optional(), // For base64 encoded images
  mimeType: z.string().optional(), // For images
}).refine(
  (obj) => obj.type === 'text' ? !!obj.text : (!!obj.data && !!obj.mimeType),
  'text type requires text field, image type requires data and mimeType fields'
);

const ToolResultResponseSchema = z.object({
  content: z.array(ContentBlockSchema).min(1, 'content must have at least one block'),
  isError: z.boolean().optional(),
}).strict();

// Type for validated MCP responses
type ToolResultResponse = z.infer<typeof ToolResultResponseSchema>;

/**
 * Convert Zod schema to MCP-compatible JSON Schema with proper typing
 * Ensures the output is valid for MCP tool definitions
 */
function zodSchemaToMCPInputSchema(schema: z.ZodType, schemaName: string): Tool['inputSchema'] {
  try {
    // io: 'input' keeps fields with defaults optional; it leaves additionalProperties open, so close it as before.
    const { $schema: _ignored, ...jsonSchema } = z.toJSONSchema(schema, { target: 'draft-7', io: 'input' });
    return { ...jsonSchema, additionalProperties: false } as Tool['inputSchema'];
  } catch (error) {
    console.error(`Failed to convert schema ${schemaName}:`, error);
    // Return a minimal valid schema as fallback
    return {
      type: 'object',
      properties: {},
      additionalProperties: true,
    } as Tool['inputSchema'];
  }
}

/**
 * Helper function to create a validated MCP response
 */
function createValidatedResponse(text: string, isError: boolean = false): ToolResultResponse {
  const response = {
    content: [
      {
        type: 'text' as const,
        text,
      },
    ],
    ...(isError && { isError }),
  };

  // Validate against MCP spec
  try {
    return ToolResultResponseSchema.parse(response);
  } catch (error) {
    if (error instanceof z.ZodError) {
      // If validation fails, return a safe error response
      console.error('MCP response validation failed:', error.issues);
      return {
        content: [
          {
            type: 'text' as const,
            text: 'Internal error: Invalid response format',
          },
        ],
        isError: true,
      };
    }
    throw error;
  }
}

/**
 * Create a validated MCP response from text and image content blocks
 */
function createValidatedContentResponse(content: ToolResultResponse['content']): ToolResultResponse {
  return ToolResultResponseSchema.parse({ content });
}

/**
 * Create MCP server with proper protocol implementation
 */
export interface WriteAccessStatus {
  enabled: boolean;
  /** Verified via the /api/v1/me startup probe when enabled */
  actingUser?: string;
  /** Names EXACTLY which condition failed when write was requested but denied */
  reason?: string;
}

export interface SharedServices {
  cacheManager: CacheManager;
  tools: RedditTools;
  rateLimit: number;
  cacheTTL: number;
  /** Server-owned write bookkeeping; ONE per process, shared by every Server */
  writeGate: WriteGate;
  writeStatus: WriteAccessStatus;
  /** Present only when writeStatus.enabled */
  writeTools?: RedditWriteTools;
  actingUser?: string;
  /** Absent means 'ask' */
  nsfwMode?: NsfwMode;
}

const NSFW_INSTRUCTIONS: Record<NsfwMode, string> = {
  ask: 'NSFW: left out of browse_subreddit, search_reddit and find_subreddits unless the call sets include_nsfw true. Set it only when the user asks for NSFW content.',
  never: 'NSFW: this server never returns NSFW content. include_nsfw has no effect, NSFW posts cannot be opened, and NSFW items are left out of user_analysis. Tell the user if they ask for it; do not retry.',
  always: 'NSFW: included by default on this server (its owner chose that). Pass include_nsfw false to leave it out.',
};

/** Parse boolean env var (supports various truthy formats: true, 1, yes, on) */
function parseEnvBoolean(envValue: string | undefined): boolean {
  if (!envValue) return false;
  return ['true', '1', 'yes', 'on'].includes(envValue.toLowerCase().trim());
}

/**
 * Decide whether write tools may exist in this process (plan 3.1, 3.5).
 * ALL conditions must hold; the first failure is reported by name so the
 * operator learns why the tools stayed unregistered instead of watching
 * non-posting tools fail mid-submit:
 *   1. REDDIT_BUDDY_WRITE is truthy (off by default in the public package)
 *   2. not HTTP mode: the HTTP transport has no authentication, so write
 *      tools there would be an unauthenticated posting proxy on /mcp
 *   3. user credentials sourced from environment variables
 *   4. a live /api/v1/me probe verifies identity and granted write scopes
 */
async function evaluateWriteAccess(auth: AuthManager, api: RedditAPI): Promise<WriteAccessStatus> {
  if (!parseEnvBoolean(process.env.REDDIT_BUDDY_WRITE)) {
    return { enabled: false, reason: 'REDDIT_BUDDY_WRITE is not set' };
  }
  if (parseEnvBoolean(process.env.REDDIT_BUDDY_HTTP)) {
    return { enabled: false, reason: 'writes are stdio-only: REDDIT_BUDDY_HTTP is set, and the HTTP transport has no authentication' };
  }
  if (!auth.hasUserContext()) {
    return { enabled: false, reason: 'posting needs user credentials: set REDDIT_REFRESH_TOKEN or REDDIT_USERNAME and REDDIT_PASSWORD alongside REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET' };
  }
  if (!auth.credentialsFromEnv()) {
    return { enabled: false, reason: 'credentials came from the --auth file. Posting requires user credentials via environment variables instead' };
  }
  try {
    const me = await api.getMe();
    const name = typeof me?.name === 'string' && me.name.length > 0 ? me.name : undefined;
    if (!name) {
      return { enabled: false, reason: 'the /api/v1/me startup probe returned no user identity (an app-only token cannot post)' };
    }
    const expected = auth.getUsername();
    if (expected && expected.toLowerCase() !== name.toLowerCase()) {
      return { enabled: false, reason: 'the /api/v1/me identity does not match REDDIT_USERNAME' };
    }
    if (!auth.hasScopes(['identity', 'read', 'submit', 'flair'])) {
      return { enabled: false, reason: 'posting requires the granted OAuth scopes identity, read, submit, and flair. Reauthorize the app with these scopes' };
    }
    return { enabled: true, actingUser: name };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { enabled: false, reason: `the /api/v1/me startup probe failed: ${message}` };
  }
}

/**
 * Build the long-lived services (auth, cache, rate limiter, Reddit client).
 * These are created ONCE per process and shared by every MCP server instance,
 * so the stateless HTTP path can mint a fresh Server per request without
 * throwing away the cache or resetting the rate limiter.
 */
export async function createSharedServices(): Promise<SharedServices> {
  const authManager = new AuthManager();
  await authManager.load();

  const rateLimit = authManager.getRateLimit();
  const cacheTTL = authManager.getCacheTTL();
  // Parse boolean env var (supports various formats: true, 1, yes, on)
  const disableCache = ['true', '1', 'yes', 'on'].includes(
    (process.env.REDDIT_BUDDY_NO_CACHE || '').toLowerCase().trim()
  );

  console.error(`🚀 Reddit MCP Buddy Server v${SERVER_VERSION}`);
  console.error(`📊 Mode: ${authManager.getAuthMode()}`);
  console.error(`⏱️  Rate limit: ${rateLimit} requests/minute`);
  console.error(`💾 Cache: ${disableCache ? 'Disabled' : `TTL ${cacheTTL / 60000} minutes`}`);

  const nsfw = parseNsfwMode(process.env[NSFW_ENV]);
  if (nsfw.warning) {
    console.error(`⚠️  ${nsfw.warning}`);
  } else if (nsfw.mode !== 'ask') {
    console.error(`🔞 NSFW content: ${nsfw.mode === 'never' ? 'never returned' : 'included by default'} (${NSFW_ENV}=${nsfw.mode})`);
  }

  // Create cache manager with auth-based TTL
  const cacheManager = new CacheManager({
    defaultTTL: disableCache ? 0 : cacheTTL,
    maxSize: disableCache ? 0 : 50 * 1024 * 1024, // 50MB or 0 if disabled
  });

  // Create rate limiter
  const rateLimiter = new RateLimiter({
    limit: rateLimit,
    window: 60000, // 1 minute
    name: 'Reddit API',
  });

  // Create Reddit API client
  const redditAPI = new RedditAPI({
    authManager,
    rateLimiter,
    cacheManager,
  });

  if (!authManager.isAuthenticated()) {
    console.error(`⛔ No Reddit credentials configured. ${LOGGED_OUT_ENDED_MESSAGE}`);
  }

  // Server-owned write state. Created ONCE per process, NEVER per request:
  // the HTTP path mints a fresh Server per request, and per-request state
  // would reset the write caps and idempotency records on every call.
  const writeGate = new WriteGate();
  const writeStatus = await evaluateWriteAccess(authManager, redditAPI);

  let writeTools: RedditWriteTools | undefined;
  if (writeStatus.enabled && writeStatus.actingUser) {
    writeTools = new RedditWriteTools({
      api: redditAPI,
      gate: writeGate,
      cache: cacheManager,
      actingUser: writeStatus.actingUser,
    });
    console.error(`✍️  Write tools ENABLED (stdio only), acting as u/${writeStatus.actingUser}`);
  } else if (parseEnvBoolean(process.env.REDDIT_BUDDY_WRITE)) {
    // Write was requested but denied: say exactly which condition failed
    console.error(`⛔ Write tools requested (REDDIT_BUDDY_WRITE) but NOT enabled: ${writeStatus.reason}`);
  }

  return {
    cacheManager,
    tools: new RedditTools(redditAPI, nsfw.mode),
    rateLimit,
    cacheTTL,
    writeGate,
    writeStatus,
    writeTools,
    actingUser: writeStatus.actingUser,
    nsfwMode: nsfw.mode,
  };
}

export interface CreateMCPServerOptions {
  /**
   * Transport hint. ONLY the stdio startup path passes 'stdio'; write tools
   * never register without it, so the per-request Servers minted by
   * startHttpServer can never expose them even if REDDIT_BUDDY_WRITE is set
   * (belt and suspenders on top of the env check in evaluateWriteAccess).
   */
  transport?: 'stdio' | 'http';
}

export async function createMCPServer(shared?: SharedServices, options: CreateMCPServerOptions = {}) {
  const services = shared ?? await createSharedServices();
  const { cacheManager, tools, rateLimit, cacheTTL, writeTools } = services;
  const writeEnabled = options.transport === 'stdio' && services.writeStatus.enabled && writeTools !== undefined;

  // Create MCP server
  const server = new Server(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
      // Guidance the client shows the model. This must be `instructions` —
      // a `description` field on serverInfo is dropped by the protocol.
      instructions: `Reddit content browser and analyzer. Access posts, comments, and user data from Reddit.

KEY CONCEPTS:
- Subreddits: Communities like "technology", "science". Use without r/ prefix
- Special subreddits: "all" (entire Reddit), "popular" (trending/default)
- Sorting: "hot" (trending), "new" (recent), "top" (highest score), "rising" (gaining traction), "controversial" (disputed)
- Time ranges: For "top" sort - "hour", "day", "week", "month", "year", "all"
- Post IDs: Short codes like "abc123" from Reddit URLs
- Usernames: Without u/ prefix (use "spez" not "u/spez")

COMMON QUERIES:
- "What's trending on Reddit?" → browse_subreddit with subreddit="all" and sort="hot"
- "Top posts this week in technology" → browse_subreddit with subreddit="technology", sort="top", time="week"
- "Search for AI discussions" → search_reddit with query="artificial intelligence"
- "Get comments on a Reddit post" → get_post_details with URL or just post_id
- "Analyze a Reddit user" → user_analysis with username
- "Which subreddits cover X?" or a subreddit name you are unsure of → find_subreddits with query (2 to 4 keywords) and your candidate names, before browsing or searching

${NSFW_INSTRUCTIONS[services.nsfwMode ?? 'ask']}

Rate limits: ${rateLimit} requests/minute. Cache TTL: ${cacheTTL / 60000} minutes.${writeEnabled ? `

POSTING (write tools enabled, acting as u/${services.actingUser}):
- Safe workflow: subreddit_rules first, then create_post with validate_only:true, then the real create_post
- Ask the user before submitting. With MCP elicitation, the server requests confirmation directly. Otherwise, the preview-and-repeat flow relies on you and the client's tool approval; never repeat without the user's permission
- Per-process hourly write caps and a minimum interval apply; when told to wait, wait` : ''}`,
    }
  );


  // Generate tool definitions from Zod schemas with proper type conversion
  const toolDefinitions: Tool[] = [
    {
      name: 'browse_subreddit',
      description: 'Fetch posts from a subreddit sorted by your choice (hot/new/top/rising/controversial). Returns a post list with content, metadata, score, num_comments, and upvote_ratio. Needs Reddit API credentials.',
      inputSchema: zodSchemaToMCPInputSchema(browseSubredditSchema, 'browse_subreddit'),
      annotations: { readOnlyHint: true }
    },
    {
      name: 'search_reddit',
      description: 'Search for posts across Reddit or specific subreddits. Returns matching posts with content and metadata. NSFW posts are left out unless include_nsfw is true, and a search inside an NSFW subreddit returns nothing without it.',
      inputSchema: zodSchemaToMCPInputSchema(searchRedditSchema, 'search_reddit'),
      annotations: { readOnlyHint: true }
    },
    {
      name: 'get_post_details',
      description: 'Fetch a Reddit post with its comments. Requires EITHER url OR post_id. IMPORTANT: When using post_id alone, an extra API call is made to fetch the subreddit first (2 calls total). For better efficiency, always provide the subreddit parameter when known (1 call total). Post text is cut at max_content_chars (default 1000) and each comment at max_comment_chars (default 500); when content_truncated is true and you need more of the post text, call again with max_content_chars up to 40000 to read the whole post.',
      inputSchema: zodSchemaToMCPInputSchema(getPostDetailsSchema, 'get_post_details'),
      annotations: { readOnlyHint: true }
    },
    {
      name: 'get_post_images',
      description: 'Look at the images of a Reddit post: returns them as real images you can see (PNG, JPEG, GIF or WebP), plus a text list saying where each came from. Use it when get_post_details shows an image post (is_text_post false with an i.redd.it url) or a gallery, or when the answer is in a screenshot or table. Handles single images, galleries and inline images; set include_comments to also get images posted in comments. Only Reddit-hosted images (i.redd.it, preview.redd.it, external-preview.redd.it) are fetched. Each download attempt counts against the rate limit, including a retry at another size after a failed download, and a call makes at most max_images + 8 attempts. Requires EITHER url OR post_id; give subreddit with post_id to save a call.',
      inputSchema: zodSchemaToMCPInputSchema(getPostImagesSchema, 'get_post_images'),
      annotations: { readOnlyHint: true }
    },
    {
      name: 'user_analysis',
      description: 'Analyze a Reddit user\'s posting history, karma, and activity patterns. Returns posts, comments, and statistics.',
      inputSchema: zodSchemaToMCPInputSchema(userAnalysisSchema, 'user_analysis'),
      annotations: { readOnlyHint: true }
    },
    {
      name: 'find_subreddits',
      description: 'Find subreddits for a topic and check subreddit names before you use them. Call this before browse_subreddit or search_reddit with any subreddit you are not sure exists. Give query as 2 to 4 keywords (not a sentence) and up to 10 candidate names. results: your confirmed candidates first, then Reddit\'s own search suggestions, each with a url, subscribers with an as-of time, an nsfw flag, its type (restricted means most accounts cannot post there) and its source. not_found: candidates Reddit did not return, or that are not valid names. unavailable: names that exist but are private, quarantined or banned; do not browse those. If the name check itself fails, candidates come back with confirmed_exists false, meaning unchecked. NSFW subreddits and suggestions under min_subscribers are left out and counted. Needs Reddit API credentials.',
      inputSchema: zodSchemaToMCPInputSchema(findSubredditsSchema, 'find_subreddits'),
      annotations: { readOnlyHint: true }
    },
    {
      name: 'reddit_explain',
      description: 'Get explanations of Reddit terms, slang, and culture. Returns definition, origin, usage, and examples.',
      inputSchema: zodSchemaToMCPInputSchema(redditExplainSchema, 'reddit_explain'),
      annotations: { readOnlyHint: true }
    }
  ];

  // Write tools (v1.2.0): registered ONLY on the stdio path with write access
  // proven at startup. Read-only installs see only the tools above.
  // Descriptions stay tight: the 3 definitions together are held under a
  // 4000-char byte budget by a unit test (plan section 8).
  if (writeEnabled) {
    toolDefinitions.push(
      {
        name: 'create_post',
        description: 'Submit a text or link post to one subreddit. Mechanical rules run first; validate_only:true posts nothing. Ask the user before submitting; without elicitation, approval depends on the client.',
        inputSchema: zodSchemaToMCPInputSchema(createPostSchema, 'create_post'),
      },
      {
        name: 'add_comment',
        description: 'Comment on a post or reply to a comment. Give exactly one target: post_id, comment_id, or url. Ask the user before submitting; without elicitation, approval depends on the client.',
        inputSchema: zodSchemaToMCPInputSchema(addCommentSchema, 'add_comment'),
      },
      {
        name: 'subreddit_rules',
        description: 'Fetch a subreddit\'s rules, posting requirements, capability flags, and flair choices in one cached call. Check before drafting a post.',
        inputSchema: zodSchemaToMCPInputSchema(subredditRulesSchema, 'subreddit_rules'),
        annotations: { readOnlyHint: true }
      }
    );
  }

  /**
   * Build the per-call confirmer for the server-owned confirmation gate.
   * When the client declared the form-elicitation capability, the server asks
   * the human directly before every real submit; a decline or cancel aborts.
   * Without the capability, elicit stays undefined and the tools fall back to
   * the enforced dry-run two-call confirm tracked in the WriteGate.
   * Evaluated per call: capabilities only exist after initialize.
   */
  const makeConfirmer = (): WriteConfirmer => {
    if (!server.getClientCapabilities()?.elicitation?.form) {
      return {};
    }
    return {
      elicit: async (message: string) => {
        const result = await server.elicitInput({
          message,
          requestedSchema: {
            type: 'object',
            properties: {
              confirm: {
                type: 'boolean',
                title: 'Submit to Reddit?',
                description: 'true submits the full content, which may be longer than the preview, with the displayed options; false aborts.',
              },
            },
            required: ['confirm'],
          },
        }, { timeout: 300000 });
        // Only an explicit accept with confirm:true proceeds; decline,
        // cancel, and accept-without-confirm all abort.
        return result.action === 'accept' && result.content?.confirm === true
          ? 'confirmed'
          : 'declined';
      },
    };
  };

  // Store handlers for HTTP access
  const handlers = {
    'tools/list': async () => ({
      tools: toolDefinitions,
    }),
    'tools/call': async (params: any) => {
      const { name, arguments: args } = params;
    
    try {
      let result: any;
      
      // Validate and parse arguments based on tool
      switch (name) {
        case 'browse_subreddit':
          result = await tools.browseSubreddit(
            browseSubredditSchema.parse(args)
          );
          break;
        case 'search_reddit':
          result = await tools.searchReddit(
            searchRedditSchema.parse(args)
          );
          break;
        case 'get_post_details':
          result = await tools.getPostDetails(
            getPostDetailsSchema.parse(args)
          );
          break;
        case 'get_post_images': {
          const { summary, images } = await tools.getPostImages(getPostImagesSchema.parse(args));
          return createValidatedContentResponse([
            { type: 'text' as const, text: JSON.stringify(summary, null, 2) },
            ...images.map(i => ({ type: 'image' as const, data: i.data, mimeType: i.mimeType })),
          ]);
        }
        case 'user_analysis':
          result = await tools.userAnalysis(
            userAnalysisSchema.parse(args)
          );
          break;
        case 'find_subreddits':
          result = await tools.findSubreddits(
            findSubredditsSchema.parse(args)
          );
          break;
        case 'reddit_explain':
          result = await tools.redditExplain(
            redditExplainSchema.parse(args)
          );
          break;
        case 'create_post':
        case 'add_comment':
        case 'subreddit_rules': {
          // Unregistered tools must be indistinguishable from unknown ones:
          // an HTTP-mode or read-only caller probing a write tool by name
          // gets the same error as for any tool that does not exist.
          if (!writeEnabled || !writeTools) {
            throw new Error(`Unknown tool: ${name}`);
          }
          if (name === 'create_post') {
            result = await writeTools.createPost(createPostSchema.parse(args), makeConfirmer());
          } else if (name === 'add_comment') {
            result = await writeTools.addComment(addCommentSchema.parse(args), makeConfirmer());
          } else {
            result = await writeTools.subredditRules(subredditRulesSchema.parse(args));
          }
          break;
        }
        default:
          throw new Error(`Unknown tool: ${name}`);
      }
      
      return createValidatedResponse(JSON.stringify(result, null, 2), false);
    } catch (error: any) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      return createValidatedResponse(`Error: ${errorMessage}`, true);
    }
    }
  };
  
  // Register handlers with the MCP server
  server.setRequestHandler(ListToolsRequestSchema, handlers['tools/list']);
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (exceedsElementLimit(request.params.arguments)) {
      throw new McpError(ErrorCode.InvalidParams,
        `Invalid arguments for tool ${request.params.name}: more than ${MAX_TOOL_INPUT_ELEMENTS} array elements and object keys`);
    }
    return handlers['tools/call'](request.params);
  });
  
  return { server, cacheManager, tools, handlers };
}

/**
 * Start server with stdio transport (for Claude Desktop)
 */
export async function startStdioServer() {
  // The stdio path is the ONLY caller allowed to pass the 'stdio' transport
  // hint, which is what permits write-tool registration (when eligible).
  const { server, cacheManager } = await createMCPServer(undefined, { transport: 'stdio' });
  
  const transport = new StdioServerTransport();
  await server.connect(transport);
  
  console.error('✅ Reddit MCP Buddy Server running (stdio mode)');
  console.error('💡 Reading from stdin, writing to stdout');

  // Cleanup on exit with proper signal handler management
  let isExiting = false;

  const cleanup = () => {
    if (isExiting) return; // Prevent multiple cleanup calls
    isExiting = true;

    try {
      // Cleanup in proper order
      cacheManager.destroy();
      process.exit(0);
    } catch (error) {
      console.error('Error during cleanup:', error);
      process.exit(1);
    }
  };

  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
}

/**
 * Start server with streamable HTTP transport for Postman MCP
 */
export async function startHttpServer(port: number = 3000) {
  // Long-lived services (cache, rate limiter, Reddit client) are created once;
  // the MCP Server and transport are created PER REQUEST below.
  const shared = await createSharedServices();
  const { cacheManager } = shared;

  // Bind loopback by default. HTTP mode has no authentication, so exposing it
  // on other interfaces must be an explicit, deliberate choice (e.g. Docker).
  const host = (process.env.REDDIT_BUDDY_HOST || '127.0.0.1').trim();

  // IPv6 literals need brackets in a Host header or URL (::1 -> [::1]).
  const hostForUrl = host.includes(':') ? `[${host}]` : host;
  const isLoopbackBind = host === '127.0.0.1' || host === 'localhost' || host === '::1';

  // Host allow-list for DNS-rebinding protection. Loopback binds get a safe
  // built-in list. When the operator deliberately binds a routable interface
  // (e.g. the Docker image sets 0.0.0.0), clients legitimately arrive with a
  // container IP, service name or published port in the Host header, and
  // pinning it protects nothing that the bind choice did not already concede -
  // so honour REDDIT_BUDDY_ALLOWED_HOSTS if given, and otherwise skip the check
  // rather than rejecting every real client.
  const configuredHosts = (process.env.REDDIT_BUDDY_ALLOWED_HOSTS || '')
    .split(',')
    .map(h => h.trim())
    .filter(Boolean);
  const allowedHosts = configuredHosts.length > 0
    ? configuredHosts
    : (isLoopbackBind
      ? [`${hostForUrl}:${port}`, `localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]
      : []);
  const dnsRebindingProtection = allowedHosts.length > 0;

  // Browsers may only reach this server from origins the operator allow-lists.
  // Non-browser clients (Postman, curl, MCP clients) send no Origin header and
  // are unaffected.
  const allowedOrigins = (process.env.REDDIT_BUDDY_ALLOWED_ORIGINS || '')
    .split(',')
    .map(o => o.trim())
    .filter(Boolean);

  // Create HTTP server
  const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    // CORS: echo back only allow-listed origins, never a wildcard. Without
    // this, any website the user visits could drive their local MCP server.
    const origin = req.headers.origin;
    if (origin) {
      if (!allowedOrigins.includes(origin)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Origin not allowed\n');
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, MCP-Session-Id, MCP-Protocol-Version, Last-Event-ID');
    res.setHeader('Access-Control-Expose-Headers', 'MCP-Session-Id');

    // Handle OPTIONS for CORS preflight
    if (req.method === 'OPTIONS') {
      res.writeHead(200);
      res.end();
      return;
    }
    
    // Handle health check
    if (req.url === '/health' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'ok',
        server: SERVER_NAME,
        version: SERVER_VERSION,
        protocol: 'MCP',
        transport: 'streamable-http',
        features: {
          sessions: false,
          notifications: false,
          resumability: false
        }
      }));
      return;
    }
    
    // Handle root endpoint
    if (req.url === '/' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('Reddit MCP Buddy Server (Streamable HTTP)\n');
      return;
    }
    
    // Handle MCP endpoint - delegate to transport
    if (req.url === '/mcp') {
      // Parse body for POST requests
      if (req.method === 'POST') {
        const chunks: Buffer[] = [];
        let received = 0;
        const MAX_BODY_SIZE = 10 * 1024 * 1024; // 10MB limit
        const DATA_TIMEOUT_MS = 30000; // 30 second timeout for receiving data

        // Set timeout for data event to prevent hanging
        const dataTimeoutId = setTimeout(() => {
          res.writeHead(408, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            error: {
              code: -32603,
              message: 'Request timeout: no data received within 30 seconds'
            },
            id: null
          }));
          req.destroy();
        }, DATA_TIMEOUT_MS);

        req.on('data', chunk => {
          // Check size limit before appending
          received += chunk.length;
          if (received > MAX_BODY_SIZE) {
            clearTimeout(dataTimeoutId);
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              error: {
                code: -32603,
                message: 'Payload too large (max 10MB)'
              },
              id: null
            }));
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });

        req.on('end', async () => {
          clearTimeout(dataTimeoutId);
          try {
            const parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            // Fresh Server + transport per request. Sharing one stateless
            // transport across clients causes cross-client response
            // misrouting (GHSA-345p-7cg4-v4c7), and a client closing it
            // would otherwise disable the endpoint for everyone.
            const { server } = await createMCPServer(shared);
            const transport = new StreamableHTTPServerTransport({
              sessionIdGenerator: undefined, // Stateless mode - no session management
              enableJsonResponse: false, // Use SSE for notifications
              enableDnsRebindingProtection: dnsRebindingProtection,
              ...(dnsRebindingProtection && { allowedHosts }),
              ...(allowedOrigins.length > 0 && { allowedOrigins }),
            });
            res.on('close', () => {
              transport.close().catch(() => {});
              server.close().catch(() => {});
            });
            await server.connect(transport);
            await transport.handleRequest(req, res, parsedBody);
          } catch (error) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              error: {
                code: -32700,
                message: 'Parse error'
              },
              id: null
            }));
          }
        });

        req.on('error', () => {
          clearTimeout(dataTimeoutId);
        });
      } else {
        // Stateless mode has no session to resume or terminate, so GET (SSE)
        // and DELETE are not applicable. Reject them rather than handing them
        // to a transport that would tear itself down.
        res.writeHead(405, { 'Content-Type': 'application/json', 'Allow': 'POST, OPTIONS' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          error: {
            code: -32601,
            message: `Method ${req.method} not supported on /mcp (stateless mode accepts POST only)`
          },
          id: null
        }));
      }
      return;
    }
    
    // 404 for other endpoints
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found\n');
  });
  
  // Cleanup on exit with proper signal handler management
  let isExiting = false;

  const cleanup = () => {
    if (isExiting) return; // Prevent multiple cleanup calls
    isExiting = true;

    try {
      // Close HTTP server first (proper cleanup order)
      httpServer.close(() => {
        // Then destroy cache
        cacheManager.destroy();
        process.exit(0);
      });

      // Timeout: if close doesn't complete in 10 seconds, force exit
      const forceExitTimeout = setTimeout(() => {
        console.error('⚠️ Server close timeout, forcing exit');
        cacheManager.destroy();
        process.exit(1);
      }, 10000);

      // Clear timeout if close completes
      httpServer.on('close', () => clearTimeout(forceExitTimeout));
    } catch (error) {
      console.error('Error during cleanup:', error);
      process.exit(1);
    }
  };

  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);

  // Handle server errors
  httpServer.on('error', (error: any) => {
    if (error.code === 'EADDRINUSE') {
      console.error(`❌ Port ${port} is already in use`);
      console.error(`Try a different port: REDDIT_BUDDY_PORT=${port + 1} npm start`);
      console.error(`Or kill the process using port ${port}: lsof -ti:${port} | xargs kill -9`);
    } else if (error.code === 'EACCES') {
      console.error(`❌ Permission denied. Port ${port} requires elevated privileges`);
      console.error(`Try a higher port number (>1024): REDDIT_BUDDY_PORT=3001 npm start`);
    } else {
      console.error(`❌ Server error: ${error.message}`);
    }
    process.exit(1);
  });

  // Start listening
  httpServer.listen(port, host, () => {
    console.error(`✅ Reddit MCP Buddy Server running (Streamable HTTP)`);
    console.error(`🌐 Base URL: http://${hostForUrl}:${port}`);
    console.error(`📡 MCP endpoint: http://${hostForUrl}:${port}/mcp`);
    console.error(`🔌 Connect with Postman MCP client`);
    if (!isLoopbackBind) {
      console.error(`⚠️  Bound to ${host} - this server has NO authentication. Only do this on a trusted network.`);
      if (!dnsRebindingProtection) {
        console.error(`   Set REDDIT_BUDDY_ALLOWED_HOSTS (comma-separated host:port) to restrict which Host headers are accepted.`);
      }
    }
    console.error('Reddit tools need existing approved Reddit API credentials. See README Authentication.\n');
  });
}
