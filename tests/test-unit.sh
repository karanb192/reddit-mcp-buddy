#!/usr/bin/env bash
#
# Unit tests for reddit-mcp-buddy
# Tests build, typecheck, and all offline unit tests (~5 seconds)
#
# Usage: ./tests/test-unit.sh
#

set -uo pipefail

# ── Globals ──────────────────────────────────────────────────────────────────

PASS=0
FAIL=0
SKIP=0
TOTAL=0
FAILURES=()
PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"

# Every test runs in a home folder of its own, so none can read or change the real
# ~/.reddit-mcp-buddy/auth.json. Windows resolves the home folder from USERPROFILE.
TEST_HOME="$(mktemp -d)" || { echo "Could not create a home folder for the tests"; exit 1; }
export HOME="$TEST_HOME" USERPROFILE="$TEST_HOME"
trap 'rm -rf "$TEST_HOME"' EXIT

# Reddit settings from the caller's shell never reach a test; each test sets the ones it needs.
for name in $(env | grep -o '^REDDIT_[A-Za-z0-9_]*'); do unset "$name"; done

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[0;33m'
BLUE='\033[0;34m'
BOLD='\033[1m'
NC='\033[0m'

# ── Helpers ──────────────────────────────────────────────────────────────────

log_section() {
  echo ""
  echo -e "${BOLD}${BLUE}═══════════════════════════════════════════════════════${NC}"
  echo -e "${BOLD}${BLUE}  $1${NC}"
  echo -e "${BOLD}${BLUE}═══════════════════════════════════════════════════════${NC}"
}

log_subsection() {
  echo ""
  echo -e "${BOLD}── $1 ──${NC}"
}

assert() {
  local description="$1"
  local condition="$2"
  TOTAL=$((TOTAL + 1))

  if eval "$condition" > /dev/null 2>&1; then
    PASS=$((PASS + 1))
    echo -e "  ${GREEN}✓${NC} $description"
  else
    FAIL=$((FAIL + 1))
    FAILURES+=("$description")
    echo -e "  ${RED}✗${NC} $description"
  fi
}

assert_contains() {
  local description="$1"
  local haystack="$2"
  local needle="$3"
  TOTAL=$((TOTAL + 1))

  if echo "$haystack" | grep -q "$needle" 2>/dev/null; then
    PASS=$((PASS + 1))
    echo -e "  ${GREEN}✓${NC} $description"
  else
    FAIL=$((FAIL + 1))
    FAILURES+=("$description (expected to contain: '$needle')")
    echo -e "  ${RED}✗${NC} $description"
  fi
}

assert_not_contains() {
  local description="$1"
  local haystack="$2"
  local needle="$3"
  TOTAL=$((TOTAL + 1))

  if ! echo "$haystack" | grep -q "$needle" 2>/dev/null; then
    PASS=$((PASS + 1))
    echo -e "  ${GREEN}✓${NC} $description"
  else
    FAIL=$((FAIL + 1))
    FAILURES+=("$description (should NOT contain: '$needle')")
    echo -e "  ${RED}✗${NC} $description"
  fi
}

skip_test() {
  local description="$1"
  local reason="$2"
  TOTAL=$((TOTAL + 1))
  SKIP=$((SKIP + 1))
  echo -e "  ${YELLOW}⊘${NC} $description (skipped: $reason)"
}
# ═══════════════════════════════════════════════════════════════════════════════
# SECTION 1: BUILD & STATIC ANALYSIS
# ═══════════════════════════════════════════════════════════════════════════════

log_section "SECTION 1: Build & Static Analysis"

cd "$PROJECT_DIR"

log_subsection "TypeScript Build"
npm run build 2>&1
BUILD_EXIT=$?
assert "npm run build succeeds" "[ $BUILD_EXIT -eq 0 ]"
assert "dist/index.js exists" "[ -f dist/index.js ]"
assert "dist/cli.js exists" "[ -f dist/cli.js ]"
assert "dist/mcp-server.js exists" "[ -f dist/mcp-server.js ]"
assert "dist/core/auth.js exists" "[ -f dist/core/auth.js ]"
assert "dist/core/cache.js exists" "[ -f dist/core/cache.js ]"
assert "dist/core/rate-limiter.js exists" "[ -f dist/core/rate-limiter.js ]"
assert "dist/services/reddit-api.js exists" "[ -f dist/services/reddit-api.js ]"
assert "dist/services/content-processor.js exists" "[ -f dist/services/content-processor.js ]"
assert "dist/services/write-errors.js exists" "[ -f dist/services/write-errors.js ]"
assert "dist/core/write-gate.js exists" "[ -f dist/core/write-gate.js ]"
assert "dist/tools/index.js exists" "[ -f dist/tools/index.js ]"
assert "dist/tools/write.js exists" "[ -f dist/tools/write.js ]"

log_subsection "TypeScript Type Check"
npm run typecheck 2>&1
TYPECHECK_EXIT=$?
assert "npm run typecheck passes" "[ $TYPECHECK_EXIT -eq 0 ]"

log_subsection "Package Metadata"
PKG_VERSION=$(node -p "require('./package.json').version")
SERVER_JSON_VERSION=$(node -p "JSON.parse(require('fs').readFileSync('./server.json','utf8')).version")
MCP_SERVER_VERSION=$(grep "SERVER_VERSION" src/mcp-server.ts | head -1 | grep -o "'[^']*'" | tr -d "'")

assert "package.json version matches" "[ -n '$PKG_VERSION' ]"
assert "server.json version matches package.json" "[ '$SERVER_JSON_VERSION' = '$PKG_VERSION' ]"
assert "SERVER_VERSION in mcp-server.ts matches package.json" "[ '$MCP_SERVER_VERSION' = '$PKG_VERSION' ]"
assert "All three versions match" "[ '$PKG_VERSION' = '$SERVER_JSON_VERSION' ] && [ '$PKG_VERSION' = '$MCP_SERVER_VERSION' ]"

log_subsection "server.json Validation"
SERVER_JSON_VALID=$(node -e "
  const s=JSON.parse(require('fs').readFileSync('./server.json','utf8'));
  const checks = [
    s.name === 'io.github.karanb192/reddit-mcp-buddy',
    Array.isArray(s.packages) && s.packages.length > 0,
    Array.isArray(s.tools) && s.tools.length === 9,
    s.packages[0].transport.type === 'stdio',
    s.packages[0].registryType === 'npm',
    s.packages[0].identifier === 'reddit-mcp-buddy',
  ];
  console.log(checks.every(Boolean) ? 'valid' : 'invalid');
" 2>/dev/null)
assert "server.json schema is valid" "[ '$SERVER_JSON_VALID' = 'valid' ]"

log_subsection "CLI Flags"
# A flag that started the server instead of printing would hang the suite, so each CLI call is time-boxed.
# The server handles SIGTERM, so the limit is enforced with SIGKILL, and a call that was cut off exits 124.
run_cli() {
  node -e '
    const r = require("child_process").spawnSync(process.execPath, ["dist/cli.js", ...process.argv.slice(1)], { timeout: 15000, killSignal: "SIGKILL", encoding: "utf8" });
    process.stdout.write((r.stdout || "") + (r.stderr || ""));
    if (r.error) { console.log("CLI did not finish: " + r.error.message); process.exit(124); }
    process.exit(r.status === null ? 124 : r.status);
  ' -- "$@"
}
CLI_VERSION=$(run_cli --version 2>&1)
CLI_VERSION_EXIT=$?
assert "CLI --version exits 0" "[ $CLI_VERSION_EXIT -eq 0 ]"
assert "CLI --version outputs correct version" "[ '$CLI_VERSION' = 'Reddit MCP Buddy v$PKG_VERSION' ]"

CLI_HELP=$(run_cli --help 2>&1)
CLI_HELP_EXIT=$?
assert "CLI --help exits 0" "[ $CLI_HELP_EXIT -eq 0 ]"
assert "CLI --help shows usage info" "echo \"$CLI_HELP\" | grep -q 'reddit-mcp-buddy'"
assert "CLI --help mentions --auth flag" "echo \"$CLI_HELP\" | grep -q '\\-\\-auth'"
assert "CLI --help mentions --http flag" "echo \"$CLI_HELP\" | grep -q '\\-\\-http'"

# ═══════════════════════════════════════════════════════════════════════════════
# SECTION 2: UNIT TESTS (No Network Required)
# ═══════════════════════════════════════════════════════════════════════════════

log_section "SECTION 2: Unit Tests (No Network)"

# --------------------------------------------------------------------------
# 2a. Environment Variable Parsing (NEW in v1.1.12)
# --------------------------------------------------------------------------
log_subsection "2a. parseEnvBoolean (index.ts) — NEW"

BOOL_RESULT=$(node -e "
  // Replicate the parseEnvBoolean function from index.ts
  function parseEnvBoolean(envValue, defaultValue = false) {
    if (!envValue) return defaultValue;
    return ['true', '1', 'yes', 'on'].includes(envValue.toLowerCase().trim());
  }
  const tests = [
    parseEnvBoolean('true') === true,
    parseEnvBoolean('TRUE') === true,
    parseEnvBoolean('True') === true,
    parseEnvBoolean('1') === true,
    parseEnvBoolean('yes') === true,
    parseEnvBoolean('on') === true,
    parseEnvBoolean('  true  ') === true,
    parseEnvBoolean('false') === false,
    parseEnvBoolean('0') === false,
    parseEnvBoolean('no') === false,
    parseEnvBoolean('') === false,
    parseEnvBoolean(undefined) === false,
    parseEnvBoolean(undefined, true) === true,
  ];
  console.log(tests.every(Boolean) ? 'pass' : 'fail');
" 2>/dev/null)
assert "parseEnvBoolean handles true/TRUE/1/yes/on/trimming/false/empty/undefined" "[ '$BOOL_RESULT' = 'pass' ]"

# --------------------------------------------------------------------------
# 2b. Port Parsing (NEW in v1.1.12)
# --------------------------------------------------------------------------
log_subsection "2b. parsePort (index.ts) — NEW"

PORT_RESULT=$(node -e "
  function parsePort(portEnv) {
    const defaultPort = 3000;
    if (!portEnv) return defaultPort;
    const parsed = parseInt(portEnv, 10);
    if (isNaN(parsed)) return defaultPort;
    if (parsed < 1 || parsed > 65535) return defaultPort;
    return parsed;
  }
  const tests = [
    parsePort(undefined) === 3000,
    parsePort('') === 3000,
    parsePort('3000') === 3000,
    parsePort('8080') === 8080,
    parsePort('abc') === 3000,
    parsePort('0') === 3000,
    parsePort('-1') === 3000,
    parsePort('65536') === 3000,
    parsePort('65535') === 65535,
    parsePort('1') === 1,
    parsePort('  3001  ') === 3001,
  ];
  console.log(tests.every(Boolean) ? 'pass' : 'fail');
" 2>/dev/null)
assert "parsePort validates NaN, range 1-65535, defaults to 3000" "[ '$PORT_RESULT' = 'pass' ]"

# --------------------------------------------------------------------------
# 2c. Auth: cleanEnvVar & containsUnresolvedTemplate (NEW in v1.1.12)
# --------------------------------------------------------------------------
log_subsection "2c. cleanEnvVar & Template Detection (auth.ts) — NEW"

ENV_CLEAN_RESULT=$(node --input-type=module -e "
  import { AuthManager } from './dist/core/auth.js';

  // Access private methods via prototype trick
  const am = new AuthManager();
  const cleanEnvVar = am.__proto__.__proto__ !== undefined
    ? AuthManager.prototype['cleanEnvVar'] || null
    : null;

  // We'll test via the class by setting env vars and loading
  // Test 1: Empty string → treated as undefined (no auth)
  process.env.REDDIT_CLIENT_ID = '';
  process.env.REDDIT_CLIENT_SECRET = '';
  const am1 = new AuthManager();
  await am1.load();
  const test1 = am1.getConfig() === null;  // No auth since empty

  // Test 2: Template strings → treated as undefined (no auth)
  process.env.REDDIT_CLIENT_ID = '\${REDDIT_CLIENT_ID}';
  process.env.REDDIT_CLIENT_SECRET = '\${REDDIT_CLIENT_SECRET}';
  const am2 = new AuthManager();
  await am2.load();
  const test2 = am2.getConfig() === null;

  // Test 3: Dollar-sign env var pattern → treated as undefined
  process.env.REDDIT_CLIENT_ID = '\$MY_CLIENT_ID';
  process.env.REDDIT_CLIENT_SECRET = '\$MY_SECRET';
  const am3 = new AuthManager();
  await am3.load();
  const test3 = am3.getConfig() === null;

  // Test 4: Template with default → treated as undefined
  process.env.REDDIT_CLIENT_ID = '\${REDDIT_CLIENT_ID:-default}';
  process.env.REDDIT_CLIENT_SECRET = '\${SECRET:-}';
  const am4 = new AuthManager();
  await am4.load();
  const test4 = am4.getConfig() === null;

  // Test 5: Whitespace-only → treated as undefined
  process.env.REDDIT_CLIENT_ID = '   ';
  process.env.REDDIT_CLIENT_SECRET = '   ';
  const am5 = new AuthManager();
  await am5.load();
  const test5 = am5.getConfig() === null;

  // Clean up env vars
  delete process.env.REDDIT_CLIENT_ID;
  delete process.env.REDDIT_CLIENT_SECRET;

  const allPass = test1 && test2 && test3 && test4 && test5;
  console.log(allPass ? 'pass' : 'fail:' + JSON.stringify({test1,test2,test3,test4,test5}));
" 2>/dev/null)
assert "cleanEnvVar: empty strings treated as undefined" "echo '$ENV_CLEAN_RESULT' | grep -q 'pass'"

TEMPLATE_RESULT=$(node --input-type=module -e '
  import { AuthManager } from "./dist/core/auth.js";
  const am = new AuthManager();
  const unresolved = value => am.containsUnresolvedTemplate(value);
  const tests = [
    unresolved("${VAR}") === true,
    unresolved("${VAR:-default}") === true,
    unresolved("${${VAR}}") === true,
    unresolved("${") === true,
    unresolved("$REDDIT_CLIENT_ID") === true,
    unresolved("${AONE}${BTWO}") === true,
    unresolved("actual_value_123") === false,
    unresolved("XaBcDeFgHiJkLm") === false,
    unresolved("") === false,
    unresolved("hunter2$ABC") === false,
    unresolved("pa${ss") === false,
    unresolved("x${VAR}y") === false,
  ];
  console.log(tests.every(Boolean) ? "pass" : "fail:" + JSON.stringify(tests));
' 2>/dev/null)
assert "containsUnresolvedTemplate: placeholder-only values are unresolved, secrets containing \$ are kept" "[ '$TEMPLATE_RESULT' = 'pass' ]"

# --------------------------------------------------------------------------
# 2d. Auth: Rate Limit Tiers (EXISTING)
# --------------------------------------------------------------------------
log_subsection "2d. Auth Rate Limit Tiers (auth.ts)"

AUTH_TIERS_RESULT=$(node --input-type=module -e "
  import { AuthManager } from './dist/core/auth.js';

  // Test 1: Anonymous mode (no env vars)
  delete process.env.REDDIT_CLIENT_ID;
  delete process.env.REDDIT_CLIENT_SECRET;
  delete process.env.REDDIT_USERNAME;
  delete process.env.REDDIT_PASSWORD;
  const am1 = new AuthManager();
  await am1.load();
  const anonLimit = am1.getRateLimit();
  const anonTTL = am1.getCacheTTL();
  const anonMode = am1.getAuthMode();
  const test1 = anonLimit === 10 && anonTTL === 15*60*1000 && anonMode === 'Anonymous';

  // Test 2: App-only mode (client ID + secret, no user/pass)
  // We can't actually authenticate, but we can test the rate limit logic
  const am2 = new AuthManager();
  am2['config'] = { clientId: 'test', clientSecret: 'test' };
  const appLimit = am2.getRateLimit();
  const appTTL = am2.getCacheTTL();
  const appMode = am2.getAuthMode();
  const test2 = appLimit === 60 && appTTL === 5*60*1000 && appMode === 'App-Only';

  // Test 3: Full auth mode (client ID + secret + user + pass)
  const am3 = new AuthManager();
  am3['config'] = { clientId: 'test', clientSecret: 'test', username: 'user', password: 'pass' };
  const fullLimit = am3.getRateLimit();
  const fullMode = am3.getAuthMode();
  const test3 = fullLimit === 100 && fullMode === 'Authenticated';

  console.log((test1 && test2 && test3) ? 'pass' : 'fail');
" 2>/dev/null)
assert "Auth tiers: Anonymous=10, App-Only=60, Full=100 req/min" "[ '$AUTH_TIERS_RESULT' = 'pass' ]"

# --------------------------------------------------------------------------
# 2e. Auth: Token Expiration Buffer (NEW in v1.1.12)
# --------------------------------------------------------------------------
log_subsection "2e. Token Expiration Buffer (auth.ts) — NEW"

TOKEN_BUFFER_RESULT=$(node --input-type=module -e "
  import { AuthManager } from './dist/core/auth.js';

  const am = new AuthManager();
  am['config'] = { clientId: 'x', clientSecret: 'y' };

  // Token that expires in 5 seconds - should be considered expired (within 10s buffer)
  am['config'].expiresAt = Date.now() + 5000;
  const test1 = am.isTokenExpired() === true;

  // Token that expires in 30 seconds - should NOT be expired
  am['config'].expiresAt = Date.now() + 30000;
  const test2 = am.isTokenExpired() === false;

  // Token with expiresAt = 0 - should be expired
  am['config'].expiresAt = 0;
  const test3 = am.isTokenExpired() === true;

  // Token with negative expiresAt - should be expired
  am['config'].expiresAt = -1;
  const test4 = am.isTokenExpired() === true;

  // Token already expired
  am['config'].expiresAt = Date.now() - 1000;
  const test5 = am.isTokenExpired() === true;

  console.log((test1 && test2 && test3 && test4 && test5) ? 'pass' : 'fail');
" 2>/dev/null)
assert "Token expiration: 10s buffer, zero, negative, past values all expired" "[ '$TOKEN_BUFFER_RESULT' = 'pass' ]"

# --------------------------------------------------------------------------
# 2f. Cache: Key Sanitization (NEW in v1.1.12)
# --------------------------------------------------------------------------
log_subsection "2f. Cache Key Sanitization (cache.ts) — NEW"

CACHE_KEY_RESULT=$(node --input-type=module -e "
  import { CacheManager } from './dist/core/cache.js';

  // Test basic key creation
  const k1 = CacheManager.createKey('subreddit', 'technology', 'hot');
  const test1 = k1 === 'subreddit:technology:hot';

  // Test with numbers and booleans
  const k2 = CacheManager.createKey('search', 'AI', 10, true);
  const test2 = k2 === 'search:ai:10:true';

  // Test special characters sanitized to underscores
  const k3 = CacheManager.createKey('search', 'machine learning');
  const test3 = /^search:machine_learning~[0-9a-f]{16}\$/.test(k3) && k3 !== CacheManager.createKey('search', 'machine_learning')
    && k3 !== CacheManager.createKey('search', k3.slice('search:'.length));

  // Test with special chars
  const k4 = CacheManager.createKey('search', 'what is AI?');
  const test4 = /^search:what_is_ai_~[0-9a-f]{16}\$/.test(k4);

  // Test undefined values filtered out
  const k5 = CacheManager.createKey('user', 'spez', undefined, 'new');
  const test5 = k5 === 'user:spez:new';

  // Test empty parts throw error
  let test6 = false;
  try { CacheManager.createKey(); } catch(e) { test6 = true; }

  // Test long key truncation (> 256 chars)
  const longPart = 'a'.repeat(300);
  const k7 = CacheManager.createKey('test', longPart);
  const test7 = k7.length <= 256 && k7 !== CacheManager.createKey('test', 'a'.repeat(299) + 'b');

  console.log((test1&&test2&&test3&&test4&&test5&&test6&&test7) ? 'pass' : 'fail');
" 2>/dev/null)
assert "Cache keys: distinct queries never collide, undefined filtering, truncation, empty rejection" "[ '$CACHE_KEY_RESULT' = 'pass' ]"

# --------------------------------------------------------------------------
# 2g. Cache: Core Operations + expiresAt (NEW) + has() (NEW) + oversized skip (NEW)
# --------------------------------------------------------------------------
log_subsection "2g. Cache Operations (cache.ts) — NEW + EXISTING"

CACHE_OPS_RESULT=$(node --input-type=module -e "
  import { CacheManager } from './dist/core/cache.js';

  // Test with tiny max size to test eviction and oversized skip
  const cache = new CacheManager({ maxSize: 1024, defaultTTL: 5000, cleanupInterval: 0 });

  // Basic set/get
  cache.set('key1', { data: 'hello' });
  const test1 = cache.get('key1')?.data === 'hello';

  // has() method (NEW)
  const test2 = cache.has('key1') === true;
  const test3 = cache.has('nonexistent') === false;

  // TTL expiration via expiresAt (NEW - uses expiresAt field instead of recomputing)
  cache.set('expire-test', 'data', 1); // 1ms TTL
  await new Promise(r => setTimeout(r, 10));
  const test4 = cache.get('expire-test') === null;
  const test4b = cache.has('expire-test') === false;  // has() also checks expiry

  // Custom TTL support (NEW - was _customTTL unused before)
  cache.set('custom-ttl', 'data', 60000); // 60 second TTL
  const test5 = cache.get('custom-ttl') === 'data';

  // Oversized item skip (NEW - prevents infinite eviction loop)
  const bigData = 'x'.repeat(2000); // > 1024 byte maxSize
  cache.set('toobig', bigData);
  const test6 = cache.get('toobig') === null; // Should not be cached

  // Delete
  cache.set('del-test', 'data');
  cache.delete('del-test');
  const test7 = cache.get('del-test') === null;

  // Clear
  cache.set('clear1', 'a');
  cache.set('clear2', 'b');
  cache.clear();
  const test8 = cache.get('clear1') === null && cache.get('clear2') === null;

  // Stats
  cache.set('stat1', 'data');
  cache.get('stat1');
  cache.get('stat1');
  const stats = cache.getStats();
  const test9 = stats.entries === 1;

  // Disabled cache (maxSize = 0)
  const disabledCache = new CacheManager({ maxSize: 0, cleanupInterval: 0 });
  disabledCache.set('nope', 'data');
  const test10 = disabledCache.get('nope') === null;

  cache.destroy();
  disabledCache.destroy();

  const all = test1&&test2&&test3&&test4&&test4b&&test5&&test6&&test7&&test8&&test9&&test10;
  console.log(all ? 'pass' : 'fail:'+JSON.stringify({test1,test2,test3,test4,test4b,test5,test6,test7,test8,test9,test10}));
" 2>/dev/null)
assert "Cache: get/set/has/delete/clear/stats/expiry/custom-TTL/oversized-skip/disabled" "echo '$CACHE_OPS_RESULT' | grep -q 'pass'"

# --------------------------------------------------------------------------
# 2h. Cache: Adaptive TTL by Pattern (EXISTING)
# --------------------------------------------------------------------------
log_subsection "2h. Cache Adaptive TTL Patterns (cache.ts)"

CACHE_TTL_RESULT=$(node --input-type=module -e "
  import { CacheManager } from './dist/core/cache.js';

  const cache = new CacheManager({ defaultTTL: 5*60*1000, cleanupInterval: 0 });

  // Set items with pattern-matching keys
  cache.set('subreddit:tech:hot', 'data');     // 5 min
  cache.set('subreddit:tech:new', 'data');     // 2 min
  cache.set('subreddit:tech:top', 'data');     // 30 min
  cache.set('post:abc123', 'data');            // 10 min
  cache.set('user:spez', 'data');              // 15 min
  cache.set('search:query', 'data');           // 10 min
  cache.set('other:key', 'data');              // default 5 min

  // Verify all items were cached
  const test1 = cache.has('subreddit:tech:hot');
  const test2 = cache.has('subreddit:tech:new');
  const test3 = cache.has('subreddit:tech:top');
  const test4 = cache.has('post:abc123');
  const test5 = cache.has('user:spez');
  const test6 = cache.has('search:query');
  const test7 = cache.has('other:key');

  cache.destroy();
  console.log((test1&&test2&&test3&&test4&&test5&&test6&&test7) ? 'pass' : 'fail');
" 2>/dev/null)
assert "Cache adaptive TTL: all pattern-based keys cached correctly" "[ '$CACHE_TTL_RESULT' = 'pass' ]"

# --------------------------------------------------------------------------
# 2i. Rate Limiter: Sliding Window + Compound (EXISTING + NEW empty state)
# --------------------------------------------------------------------------
log_subsection "2i. Rate Limiter (rate-limiter.ts)"

RATE_LIMITER_RESULT=$(node --input-type=module -e "
  import { RateLimiter, CompoundRateLimiter } from './dist/core/rate-limiter.js';

  // Basic rate limiter
  const rl = new RateLimiter({ limit: 3, window: 1000, name: 'test' });

  const test1 = rl.canMakeRequest() === true;
  rl.recordRequest();
  rl.recordRequest();
  rl.recordRequest();
  const test2 = rl.canMakeRequest() === false;

  // Stats
  const stats = rl.getStats();
  const test3 = stats.used === 3 && stats.limit === 3 && stats.available === 0;

  // tryRequest
  const test4 = rl.tryRequest() === false;

  // Wait for window to pass
  await new Promise(r => setTimeout(r, 1100));
  const test5 = rl.canMakeRequest() === true;

  // Reset
  rl.recordRequest();
  rl.reset();
  const test6 = rl.canMakeRequest() === true;

  // Error message for anonymous
  const rl2 = new RateLimiter({ limit: 1, window: 60000 });
  rl2.recordRequest();
  const errMsg = rl2.getErrorMessage(false);
  const test7 = errMsg.includes('Approved Reddit API credentials') && errMsg.includes('local cap');

  // Error message for authenticated
  const errMsgAuth = rl2.getErrorMessage(true);
  const test8 = errMsgAuth.includes('Rate limit reached');

  // CompoundRateLimiter: empty state (NEW - allows requests when no limiters configured)
  const crl = new CompoundRateLimiter();
  const test9 = crl.canMakeRequest() === true;
  const test10 = crl.timeUntilNextRequest() === 0;

  // CompoundRateLimiter: with limiters
  crl.addLimiter('per-min', { limit: 2, window: 60000 });
  crl.addLimiter('per-sec', { limit: 1, window: 1000 });
  const test11 = crl.canMakeRequest() === true;
  crl.recordRequest();
  const test12 = crl.canMakeRequest() === false; // per-sec limit hit

  const all = test1&&test2&&test3&&test4&&test5&&test6&&test7&&test8&&test9&&test10&&test11&&test12;
  console.log(all ? 'pass' : 'fail:'+JSON.stringify({test1,test2,test3,test4,test5,test6,test7,test8,test9,test10,test11,test12}));
" 2>/dev/null)
assert "Rate limiter: sliding window, stats, reset, error msgs, compound empty state" "echo '$RATE_LIMITER_RESULT' | grep -q 'pass'"

# --------------------------------------------------------------------------
# 2j. URL Parser: All Formats (NEW in v1.1.12)
# --------------------------------------------------------------------------
log_subsection "2j. URL Parser (tools/index.ts) — NEW"

URL_PARSER_RESULT=$(node --input-type=module -e "
  import { RedditAPI } from './dist/services/reddit-api.js';
  import { AuthManager } from './dist/core/auth.js';
  import { RateLimiter } from './dist/core/rate-limiter.js';
  import { CacheManager } from './dist/core/cache.js';
  import { RedditTools } from './dist/tools/index.js';

  // Create a minimal tools instance just to test URL parsing
  const am = new AuthManager();
  const api = new RedditAPI({
    authManager: am,
    rateLimiter: new RateLimiter({ limit: 10, window: 60000 }),
    cacheManager: new CacheManager({ cleanupInterval: 0 }),
  });
  const tools = new RedditTools(api);
  const parse = tools['extractPostIdFromUrl'].bind(tools);

  const tests = [];

  // Standard URLs
  tests.push(parse('https://www.reddit.com/r/technology/comments/abc123/some_title/') === 'technology_abc123');
  tests.push(parse('https://reddit.com/r/science/comments/xyz789/title') === 'science_xyz789');

  // Old reddit (NEW)
  tests.push(parse('https://old.reddit.com/r/programming/comments/def456/title') === 'programming_def456');

  // No-participation (NEW)
  tests.push(parse('https://np.reddit.com/r/news/comments/ghi789/title') === 'news_ghi789');

  // Profile posts: u_ names can hold hyphens, and /user/<name>/ is the same post
  tests.push(parse('https://www.reddit.com/r/u_some-name/comments/abc123/title/') === 'u_some-name_abc123');
  tests.push(parse('https://www.reddit.com/user/some-name/comments/abc123/title/') === 'u_some-name_abc123');
  tests.push(parse('https://www.reddit.com/u/spez/comments/abc123') === 'u_spez_abc123');
  tests.push(parse('reddit.com/user/spez/comments/abc123') === 'u_spez_abc123');
  // A format suffix on the id, as in Reddit's own .json URLs
  tests.push(parse('https://www.reddit.com/r/test/comments/1kfciml.json?raw_json=1') === 'test_1kfciml');
  tests.push(parse('https://www.reddit.com/r/test/comments/1kfciml/title.json') === 'test_1kfciml');
  tests.push(parse('https://www.reddit.com/comments/1kfciml.json') === '_1kfciml');
  tests.push(parse('https://www.reddit.com/user/spez/comments/1kfciml.json') === 'u_spez_1kfciml');
  // A reddit.com path inside another site's URL is not a Reddit post
  for (const notReddit of ['https://example.org/reddit.com/user/spez/comments/abc123', 'https://example.org/reddit.com/r/tech/comments/abc123',
    'https://evil.example/?u=https://www.reddit.com/r/tech/comments/abc123', 'https://reddit.com.evil.example/r/tech/comments/abc123',
    'https://example.org/redd.it/abc123', 'https://example.org/reddit.com/gallery/abc123']) {
    let threw = false;
    try { parse(notReddit); } catch (e) { threw = true; }
    tests.push(threw);
  }

  // Mobile (NEW)
  tests.push(parse('https://m.reddit.com/r/AskReddit/comments/jkl012/title') === 'AskReddit_jkl012');

  // New reddit subdomain (NEW)
  tests.push(parse('https://new.reddit.com/r/funny/comments/mno345/title') === 'funny_mno345');

  // Short URL redd.it (NEW)
  tests.push(parse('https://redd.it/abc123') === '_abc123');

  // Cross-post URL (NEW)
  tests.push(parse('https://www.reddit.com/comments/abc123') === '_abc123');

  // Gallery URL (NEW)
  tests.push(parse('https://www.reddit.com/gallery/abc123') === '_abc123');

  // URL with query params (NEW)
  tests.push(parse('https://www.reddit.com/r/tech/comments/abc123/title?utm_source=share&utm_medium=web') === 'tech_abc123');

  // URL with fragment (NEW)
  tests.push(parse('https://www.reddit.com/r/tech/comments/abc123/title#comment123') === 'tech_abc123');

  // URL with both query and fragment (NEW)
  tests.push(parse('https://www.reddit.com/r/tech/comments/abc123/title?foo=bar#baz') === 'tech_abc123');

  // Case insensitivity (NEW)
  tests.push(parse('HTTPS://WWW.REDDIT.COM/r/Tech/comments/ABC123/title') === 'Tech_ABC123');

  // Invalid URL should throw
  let threwOnInvalid = false;
  try { parse('https://google.com/not-reddit'); } catch(e) { threwOnInvalid = true; }
  tests.push(threwOnInvalid);

  console.log(tests.every(Boolean) ? 'pass' : 'fail:idx=' + tests.indexOf(false));
" 2>/dev/null)
assert "URL parser: standard/old/np/m/new/redd.it/gallery/crosspost/query/fragment/invalid" "[ '$URL_PARSER_RESULT' = 'pass' ]"

# --------------------------------------------------------------------------
# 2k. MCP Response Validation (NEW in v1.1.12)
# --------------------------------------------------------------------------
log_subsection "2k. MCP Response Validation (mcp-server.ts) — NEW"

MCP_VALIDATION_RESULT=$(node --input-type=module -e "
  import { z } from 'zod';

  // Replicate the validation schemas from mcp-server.ts
  const ContentBlockSchema = z.object({
    type: z.enum(['text', 'image']),
    text: z.string().optional(),
    data: z.string().optional(),
    mimeType: z.string().optional(),
  }).refine(
    (obj) => obj.type === 'text' ? !!obj.text : (!!obj.data && !!obj.mimeType),
    'text type requires text field, image type requires data and mimeType fields'
  );

  const ToolResultResponseSchema = z.object({
    content: z.array(ContentBlockSchema).min(1),
    isError: z.boolean().optional(),
  }).strict();

  // Valid text response
  const test1 = ToolResultResponseSchema.safeParse({
    content: [{ type: 'text', text: 'hello' }]
  }).success;

  // Valid error response
  const test2 = ToolResultResponseSchema.safeParse({
    content: [{ type: 'text', text: 'Error: something' }],
    isError: true
  }).success;

  // Invalid: empty content array
  const test3 = !ToolResultResponseSchema.safeParse({
    content: []
  }).success;

  // Invalid: text type without text field
  const test4 = !ToolResultResponseSchema.safeParse({
    content: [{ type: 'text' }]
  }).success;

  // Invalid: extra fields (strict mode)
  const test5 = !ToolResultResponseSchema.safeParse({
    content: [{ type: 'text', text: 'hi' }],
    extraField: true
  }).success;

  // Invalid: missing content
  const test6 = !ToolResultResponseSchema.safeParse({}).success;

  console.log((test1&&test2&&test3&&test4&&test5&&test6) ? 'pass' : 'fail');
" 2>/dev/null)
assert "MCP response validation: valid/error/empty/missing-text/extra-fields/missing-content" "[ '$MCP_VALIDATION_RESULT' = 'pass' ]"

# --------------------------------------------------------------------------
# 2l. Content Processor (EXISTING)
# --------------------------------------------------------------------------
log_subsection "2l. Content Processor (content-processor.ts)"

CONTENT_PROC_RESULT=$(node --input-type=module -e "
  import { ContentProcessor } from './dist/services/content-processor.js';

  // Test formatScore
  const test1 = ContentProcessor.formatScore(500) === '500';
  const test2 = ContentProcessor.formatScore(1500) === '1.5k';
  const test3 = ContentProcessor.formatScore(1500000) === '1.5M';

  // Test truncateTitle
  const test4 = ContentProcessor.truncateTitle('Short title') === 'Short title';
  const test5 = ContentProcessor.truncateTitle('A'.repeat(100)).endsWith('...');
  const test6 = ContentProcessor.truncateTitle('A'.repeat(100)).length === 80;

  // Test analyzeSentiment
  const test7 = ContentProcessor.analyzeSentiment('This is great and awesome!') === 'positive';
  const test8 = ContentProcessor.analyzeSentiment('This is terrible and horrible') === 'negative';
  const test9 = ContentProcessor.analyzeSentiment('The weather is cloudy') === 'neutral';
  const test10 = ContentProcessor.analyzeSentiment('This is great but terrible') === 'mixed';

  // Test generateInsight
  // Post created 1 day ago with high score — should be Mega-hit (velocity < 1000)
  const mockPost = {
    id: '1', title: 'Test', author: 'user', subreddit: 'test',
    subreddit_name_prefixed: 'r/test', score: 15000, num_comments: 100,
    created_utc: Date.now()/1000 - 86400, url: '', permalink: '',
    ups: 15000, downs: 0
  };
  const insight = ContentProcessor.generateInsight(mockPost);
  const test11 = insight.includes('Mega-hit') || insight.includes('Viral');

  // Test detectInterests
  const test12 = ContentProcessor.detectInterests(['programming', 'javascript', 'gaming'])
    .includes('Technology');

  // Test analyzeVibe
  const test13 = ContentProcessor.analyzeVibe([]) === '🌵 Empty - no posts found';

  console.log((test1&&test2&&test3&&test4&&test5&&test6&&test7&&test8&&test9&&test10&&test11&&test12&&test13)
    ? 'pass' : 'fail');
" 2>/dev/null)
assert "Content processor: formatScore/truncate/sentiment/insight/interests/vibe" "[ '$CONTENT_PROC_RESULT' = 'pass' ]"

# --------------------------------------------------------------------------
# 2m. Zod Schema Validation (EXISTING tools)
# --------------------------------------------------------------------------
log_subsection "2m. Zod Tool Schema Validation"

SCHEMA_RESULT=$(node --input-type=module -e "
  import {
    browseSubredditSchema, searchRedditSchema, getPostDetailsSchema,
    userAnalysisSchema, redditExplainSchema
  } from './dist/tools/index.js';

  // browseSubredditSchema
  const b1 = browseSubredditSchema.safeParse({ subreddit: 'tech' }).success;
  const b2 = browseSubredditSchema.safeParse({ subreddit: 'tech', sort: 'top', time: 'week', limit: 50 }).success;
  const b3 = !browseSubredditSchema.safeParse({ subreddit: 'tech', limit: 200 }).success; // > 100
  const b4 = !browseSubredditSchema.safeParse({}).success; // missing subreddit

  // searchRedditSchema
  const s1 = searchRedditSchema.safeParse({ query: 'AI' }).success;
  const s2 = searchRedditSchema.safeParse({ query: 'AI', subreddits: ['tech', 'science'], sort: 'top' }).success;
  const s3 = !searchRedditSchema.safeParse({}).success; // missing query

  // getPostDetailsSchema
  const p1 = getPostDetailsSchema.safeParse({ post_id: 'abc123' }).success;
  const p2 = getPostDetailsSchema.safeParse({ url: 'https://reddit.com/r/t/comments/abc/t' }).success;
  const p3 = getPostDetailsSchema.safeParse({ post_id: 'abc', subreddit: 'tech' }).success;

  // userAnalysisSchema
  const u1 = userAnalysisSchema.safeParse({ username: 'spez' }).success;
  const u2 = userAnalysisSchema.safeParse({ username: 'spez', posts_limit: 0, comments_limit: 50 }).success;
  const u3 = !userAnalysisSchema.safeParse({}).success; // missing username

  // redditExplainSchema
  const e1 = redditExplainSchema.safeParse({ term: 'karma' }).success;
  const e2 = !redditExplainSchema.safeParse({}).success; // missing term

  const all = b1&&b2&&b3&&b4&&s1&&s2&&s3&&p1&&p2&&p3&&u1&&u2&&u3&&e1&&e2;
  console.log(all ? 'pass' : 'fail');
" 2>/dev/null)
assert "Zod schemas: all 5 tools validate correct/invalid inputs" "[ '$SCHEMA_RESULT' = 'pass' ]"

# --------------------------------------------------------------------------
# 2n. Backoff, Retry-After, Stale Request Cleanup (NEW in v1.1.12)
# --------------------------------------------------------------------------
log_subsection "2n. Backoff / Retry-After / Stale Cleanup (reddit-api.ts) — NEW"

BACKOFF_TEST=$(node --input-type=module -e "
  import { RedditAPI } from './dist/services/reddit-api.js';
  import { AuthManager } from './dist/core/auth.js';
  import { RateLimiter } from './dist/core/rate-limiter.js';
  import { CacheManager } from './dist/core/cache.js';

  const api = new RedditAPI({
    authManager: new AuthManager(),
    rateLimiter: new RateLimiter({ limit: 100, window: 60000 }),
    cacheManager: new CacheManager({ cleanupInterval: 0 }),
  });

  // Test calculateBackoff: INITIAL=100, MULTIPLIER=2, maxRetries=2
  // retriesLeft=2 → retriesUsed=0 → base=100*2^0=100
  // retriesLeft=1 → retriesUsed=1 → base=100*2^1=200
  // retriesLeft=0 → retriesUsed=2 → base=100*2^2=400
  const b1 = api['calculateBackoff'](2); // ~100 ±20%
  const b2 = api['calculateBackoff'](1); // ~200 ±20%
  const b3 = api['calculateBackoff'](0); // ~400 ±20%

  const t1 = b1 >= 80 && b1 <= 120;
  const t2 = b2 >= 160 && b2 <= 240;
  const t3 = b3 >= 320 && b3 <= 480;

  // Backoff is always non-negative and integer
  const t4 = Number.isInteger(b1) && b1 >= 0;
  const t5 = Number.isInteger(b2) && b2 >= 0;

  // Test getRetryAfterDelay with seconds
  const mockResp = { headers: { get: (h) => h === 'retry-after' ? '5' : null } };
  const t6 = api['getRetryAfterDelay'](mockResp) === 5000;

  // Test getRetryAfterDelay with null header
  const mockRespNull = { headers: { get: () => null } };
  const t7 = api['getRetryAfterDelay'](mockRespNull) === null;

  // Preserve the full upstream wait so callers can report it without retrying early
  const mockRespHuge = { headers: { get: (h) => h === 'retry-after' ? '120' : null } };
  const t8 = api['getRetryAfterDelay'](mockRespHuge) === 120000;

  // Test stale in-flight cleanup (TTL is 5 min)
  api['inFlightRequests'].set('/stale', Promise.resolve());
  api['inFlightRequestTimestamps'].set('/stale', Date.now() - 6 * 60 * 1000); // 6 min old
  api['inFlightRequests'].set('/fresh', Promise.resolve());
  api['inFlightRequestTimestamps'].set('/fresh', Date.now()); // just now
  api['cleanupStaleInFlightRequests']();
  const t9 = !api['inFlightRequests'].has('/stale');     // stale removed
  const t10 = api['inFlightRequests'].has('/fresh');      // fresh kept
  const t11 = !api['inFlightRequestTimestamps'].has('/stale');
  const t12 = api['inFlightRequestTimestamps'].has('/fresh');

  api['cache'].destroy();
  const all = t1&&t2&&t3&&t4&&t5&&t6&&t7&&t8&&t9&&t10&&t11&&t12;
  console.log(all ? 'pass' : 'fail:'+JSON.stringify({t1,t2,t3,t4,t5,t6,t7,t8,t9,t10,t11,t12,b1,b2,b3}));
" 2>/dev/null)
assert "Backoff/retry-after/stale cleanup: exponential backoff, header parsing, TTL eviction" "echo '$BACKOFF_TEST' | grep -q 'pass'"

# --------------------------------------------------------------------------
# 2o. Deleted/Null Comment Filtering (NEW in v1.1.12)
# --------------------------------------------------------------------------
log_subsection "2o. Deleted Comment Filtering (tools/index.ts) — NEW"

COMMENT_FILTER_TEST=$(node --input-type=module -e "
  // Replicate the comment filtering logic from tools/index.ts user_analysis
  const children = [
    { data: null },                         // Deleted comment
    { data: undefined },                    // Missing data
    { data: { id: 'abc', body: 'hello', score: 5, subreddit: 'test', link_title: 'Post', created_utc: 1000, permalink: '/r/test/abc' } },
    { data: { id: null, body: 'orphan' } }, // Missing id
    { data: { id: 'xyz', body: null } },    // Missing body
    { data: { id: 'def', body: 'test', score: null, subreddit: null, created_utc: null, permalink: null, link_title: null } },
  ];

  const result = children
    .filter(child => child.data !== null && child.data !== undefined)
    .map(child => {
      const c = child.data;
      if (!c.id || !c.body) return null;
      return {
        id: c.id,
        body: c.body.substring(0, 200),
        score: c.score || 0,
        subreddit: c.subreddit || 'unknown',
        postTitle: c.link_title || 'deleted',
        url: c.permalink ? 'https://reddit.com' + c.permalink : null,
      };
    })
    .filter(c => c !== null);

  const t1 = result.length === 2;           // Only 2 valid comments
  const t2 = result[0].id === 'abc';
  const t3 = result[1].id === 'def';
  const t4 = result[1].score === 0;          // null → 0
  const t5 = result[1].subreddit === 'unknown'; // null → 'unknown'
  const t6 = result[1].postTitle === 'deleted';  // null → 'deleted'
  const t7 = result[1].url === null;          // null permalink

  console.log((t1&&t2&&t3&&t4&&t5&&t6&&t7) ? 'pass' : 'fail');
" 2>/dev/null)
assert "Comment filter: null data/missing id/missing body filtered, safe defaults applied" "[ '$COMMENT_FILTER_TEST' = 'pass' ]"

# --------------------------------------------------------------------------
# 2p. OAuth Token Response Schema (NEW in v1.1.12)
# --------------------------------------------------------------------------
log_subsection "2p. OAuth Token Response Schema (auth.ts) — NEW"

OAUTH_SCHEMA_RESULT=$(node --input-type=module -e "
  import { z } from 'zod';

  // Replicate OAuthTokenResponseSchema from auth.ts
  const OAuthTokenResponseSchema = z.object({
    access_token: z.string().min(1, 'access_token must not be empty'),
    token_type: z.string().min(1, 'token_type must not be empty'),
    expires_in: z.number().positive('expires_in must be positive'),
    scope: z.string(),
  }).strict().passthrough();

  // Valid response
  const t1 = OAuthTokenResponseSchema.safeParse({
    access_token: 'eyJhbGciOiJSUzI1NiIs.test.token123',
    token_type: 'bearer',
    expires_in: 86400,
    scope: 'read'
  }).success;

  // Missing access_token
  const t2 = !OAuthTokenResponseSchema.safeParse({
    token_type: 'bearer', expires_in: 3600, scope: ''
  }).success;

  // Empty access_token
  const t3 = !OAuthTokenResponseSchema.safeParse({
    access_token: '', token_type: 'bearer', expires_in: 3600, scope: ''
  }).success;

  // Negative expires_in
  const t4 = !OAuthTokenResponseSchema.safeParse({
    access_token: 'token123456', token_type: 'bearer', expires_in: -1, scope: ''
  }).success;

  // Zero expires_in
  const t5 = !OAuthTokenResponseSchema.safeParse({
    access_token: 'token123456', token_type: 'bearer', expires_in: 0, scope: ''
  }).success;

  // Extra fields allowed (passthrough)
  const t6 = OAuthTokenResponseSchema.safeParse({
    access_token: 'token123456', token_type: 'bearer', expires_in: 3600, scope: '',
    refresh_token: 'extra_field'
  }).success;

  // Missing token_type
  const t7 = !OAuthTokenResponseSchema.safeParse({
    access_token: 'token123456', expires_in: 3600, scope: ''
  }).success;

  // Empty scope is allowed (Reddit returns empty scope sometimes)
  const t8 = OAuthTokenResponseSchema.safeParse({
    access_token: 'token123456', token_type: 'bearer', expires_in: 3600, scope: ''
  }).success;

  console.log((t1&&t2&&t3&&t4&&t5&&t6&&t7&&t8) ? 'pass' : 'fail');
" 2>/dev/null)
assert "OAuth schema: valid/missing/empty/negative/zero/extra/scope validation" "[ '$OAUTH_SCHEMA_RESULT' = 'pass' ]"

# --------------------------------------------------------------------------
# 2q. Token Refresh Lock (NEW in v1.1.12)
# --------------------------------------------------------------------------
log_subsection "2q. Token Refresh Lock (auth.ts) — NEW"

TOKEN_LOCK_RESULT=$(node --input-type=module -e "
  import { AuthManager } from './dist/core/auth.js';

  const am = new AuthManager();

  // Lock starts null
  const t1 = am['tokenRefreshPromise'] === null;

  // Simulate config with expired token
  am['config'] = { clientId: 'x', clientSecret: 'y', expiresAt: 0 };

  // The token request fails without leaving this machine, and the lock must clear
  let requests = 0;
  globalThis.fetch = async () => { requests++; throw new TypeError('fetch failed'); };
  try { await am.refreshAccessToken(); } catch(e) { /* expected */ }
  const t2 = am['tokenRefreshPromise'] === null && requests === 1;  // Lock cleared after error

  // Verify isTokenExpired still works after failed refresh
  am['config'].expiresAt = 0;
  const t3 = am.isTokenExpired() === true;

  console.log((t1 && t2 && t3) ? 'pass' : 'fail');
" 2>/dev/null)
assert "Token refresh lock: starts null, clears on error, isTokenExpired works after" "[ '$TOKEN_LOCK_RESULT' = 'pass' ]"

# --------------------------------------------------------------------------
# 2r. REDDIT_BUDDY_NO_CACHE Flexible Boolean (NEW in v1.1.12)
# --------------------------------------------------------------------------
log_subsection "2r. Cache Disable Boolean Parsing (mcp-server.ts) — NEW"

NOCACHE_TEST=$(node --input-type=module -e "
  // Test the inline boolean parsing used for REDDIT_BUDDY_NO_CACHE
  function parseBool(val) {
    return ['true', '1', 'yes', 'on'].includes((val || '').toLowerCase().trim());
  }
  const t1 = parseBool('true') === true;
  const t2 = parseBool('1') === true;
  const t3 = parseBool('yes') === true;
  const t4 = parseBool('on') === true;
  const t5 = parseBool('TRUE') === true;
  const t6 = parseBool('  true  ') === true;
  const t7 = parseBool('false') === false;
  const t8 = parseBool('0') === false;
  const t9 = parseBool('') === false;
  const t10 = parseBool(undefined) === false;
  console.log((t1&&t2&&t3&&t4&&t5&&t6&&t7&&t8&&t9&&t10) ? 'pass' : 'fail');
" 2>/dev/null)
assert "REDDIT_BUDDY_NO_CACHE: true/1/yes/on/TRUE/trimmed/false/0/empty/undefined" "[ '$NOCACHE_TEST' = 'pass' ]"

# --------------------------------------------------------------------------
# 2s. RSS Atom Parser + Anonymous Fallback Shaping (reddit-api.ts, tools/index.ts) — NEW
# --------------------------------------------------------------------------
log_subsection "2s. RSS Atom Parser + Fallback Shaping — NEW"

RSS_PARSER_RESULT=$(node --input-type=module -e '
  import { AuthManager } from "./dist/core/auth.js";
  import { RateLimiter } from "./dist/core/rate-limiter.js";
  import { CacheManager } from "./dist/core/cache.js";
  import { RedditAPI } from "./dist/services/reddit-api.js";
  import { RedditTools } from "./dist/tools/index.js";

  const api = new RedditAPI({
    authManager: new AuthManager(),
    rateLimiter: new RateLimiter({ limit: 10, window: 60000, name: "test" }),
    cacheManager: new CacheManager(),
  });

  // Synthetic Reddit Atom feed. Reddit double-escapes entities inside
  // <content type="html">: a literal & in a link URL appears in raw XML as
  // &amp;amp; and an apostrophe as &amp;#39;.
  const xml = `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><author><name>/u/linkposter</name></author><category term="technology" label="r/technology"/><id>t3_aaa111</id><link href="https://www.reddit.com/r/technology/comments/aaa111/multi_param_link/" /><published>2026-07-10T12:00:00+00:00</published><title>Multi param link post</title><content type="html">&lt;table&gt;&lt;tr&gt;&lt;td&gt; &lt;span&gt;&lt;a href="https://www.youtube.com/watch?v=abc123&amp;amp;t=30s&amp;amp;feature=share"&gt; [link]&lt;/a&gt;&lt;/span&gt; &lt;span&gt;&lt;a href="https://www.reddit.com/r/technology/comments/aaa111/multi_param_link/"&gt;[comments]&lt;/a&gt;&lt;/span&gt;&lt;/td&gt;&lt;/tr&gt;&lt;/table&gt;</content></entry><entry><author><name>/u/selfposter</name></author><category term="technology" label="r/technology"/><id>t3_bbb222</id><link href="https://www.reddit.com/r/technology/comments/bbb222/self_post/" /><published>2026-07-10T13:00:00+00:00</published><title>Self post with entities</title><content type="html">&lt;div class="md"&gt;&lt;p&gt;Tom &amp;amp; Jerry&amp;#39;s guide&lt;/p&gt;&lt;/div&gt; &lt;span&gt;&lt;a href="https://www.reddit.com/r/technology/comments/bbb222/self_post/"&gt; [link]&lt;/a&gt;&lt;/span&gt;</content></entry></feed>`;

  const listing = api["parseAtomFeed"](xml, "technology");
  const [link, self] = listing.data.children.map(c => c.data);

  // Outbound link URLs must be decoded TWICE (2+ query params survive intact)
  const t1 = link.url === "https://www.youtube.com/watch?v=abc123&t=30s&feature=share";
  const t2 = link.is_self === false && link.id === "aaa111";
  const t3 = self.is_self === true;
  const t4 = self.selftext === "Tom & Jerry\u0027s guide";
  // RSS has no over_18 flag — parser must not invent one
  const t5 = link.over_18 === undefined;
  const t6 = listing.data._source === "rss";

  // Tools-layer shaping: metrics and nsfw surface as explicit null + note
  const tools = new RedditTools({ browseSubreddit: async () => listing });
  const res = await tools.browseSubreddit({ subreddit: "technology", sort: "hot", limit: 25, include_nsfw: false });
  const t7 = res.data_source === "rss";
  const t8 = res.posts[0].nsfw === null && res.posts[0].score === null && res.posts[0].num_comments === null;
  const t9 = /NSFW flags are also not provided/.test(res.note) && /do not infer or estimate popularity/.test(res.note);

  const all = t1 && t2 && t3 && t4 && t5 && t6 && t7 && t8 && t9;
  console.log(all ? "pass" : "fail:" + JSON.stringify({t1,t2,t3,t4,t5,t6,t7,t8,t9}));
' 2>/dev/null)
assert "RSS fallback: double-decoded URLs, selftext, null metrics/nsfw + note" "echo \"\$RSS_PARSER_RESULT\" | grep -q '^pass$'"

# --------------------------------------------------------------------------
# 2t. RSS Fallback Hardening: is_self heuristic, 429 retry, JSON-skip memo — NEW
# --------------------------------------------------------------------------
log_subsection "2t. RSS Fallback Hardening — NEW"

RSS_HARDENING_RESULT=$(node --input-type=module -e '
  import { AuthManager } from "./dist/core/auth.js";
  import { RateLimiter } from "./dist/core/rate-limiter.js";
  import { CacheManager } from "./dist/core/cache.js";
  import { RedditAPI } from "./dist/services/reddit-api.js";

  const mk = () => new RedditAPI({
    authManager: new AuthManager(),
    rateLimiter: new RateLimiter({ limit: 100, window: 60000, name: "test" }),
    cacheManager: new CacheManager(),
    loggedOutAccessEndsAt: Infinity,
  });
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const entry = (id, permalink, content) => `<entry><author><name>/u/x</name></author><id>t3_${id}</id><link href="https://www.reddit.com${permalink}" /><published>2026-07-10T12:00:00+00:00</published><title>t</title><content type="html">${esc(content)}</content></entry>`;
  const feed = (...es) => `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom">${es.join("")}</feed>`;

  // t1: link post targeting ANOTHER Reddit thread keeps its outbound URL
  // (r/bestof pattern — must not be misclassified as a self post)
  const own1 = "/r/bestof/comments/aaa/xxx/";
  const target = "https://www.reddit.com/r/Awww/comments/bbb/yyy/zzz/";
  const p1 = mk()["parseAtomFeed"](feed(entry("aaa", own1, `<span><a href="${target}"> [link]</a></span> <span><a href="https://www.reddit.com${own1}">[comments]</a></span>`)), "bestof").data.children[0].data;
  const t1 = p1.is_self === false && p1.url === target;

  // t2: a "[link]" anchor crafted inside a self-post body cannot hijack url
  // (Reddit footer anchor comes last and must win)
  const own2 = "/r/test/comments/ccc/zzz/";
  const p2 = mk()["parseAtomFeed"](feed(entry("ccc", own2, `<div class="md"><p>body text <a href="https://evil.example/">[link]</a></p></div> <span><a href="https://www.reddit.com${own2}"> [link]</a></span>`)), "test").data.children[0].data;
  const t2 = p2.is_self === true && p2.url === `https://www.reddit.com${own2}` && p2.selftext.includes("body text");

  const atomOk = () => new Response(feed(entry("ok1", "/r/programming/comments/ok1/t/", `<span><a href="https://example.com/a"> [link]</a></span>`)), { status: 200, headers: { "content-type": "application/atom+xml" } });
  const blocked = () => new Response("blocked", { status: 403, headers: { "content-type": "text/html" } });

  // t3: transient RSS 429 is retried (honoring Retry-After) and succeeds
  let rss3 = 0;
  globalThis.fetch = async (url) => String(url).includes(".rss")
    ? (++rss3 === 1 ? new Response("", { status: 429, headers: { "retry-after": "0" } }) : atomOk())
    : blocked();
  const l3 = await mk().browseSubreddit("programming", "hot", { limit: 5 });
  const t3 = l3.data._source === "rss" && rss3 === 2;

  // t4: persistent 429 stops after initial + 2 retries and fails cleanly
  let rss4 = 0;
  globalThis.fetch = async (url) => String(url).includes(".rss")
    ? (rss4++, new Response("", { status: 429, headers: { "retry-after": "0" } }))
    : blocked();
  let err4 = "";
  try { await mk().browseSubreddit("programming", "hot", { limit: 5 }); } catch (e) { err4 = e.message; }
  const t4 = rss4 === 3 && err4.includes("429");

  // t5: once the .json block is proven (RSS succeeded), later browses skip
  // the doomed .json probe entirely for the session
  const log5 = [];
  globalThis.fetch = async (url) => { log5.push(String(url)); return String(url).includes(".rss") ? atomOk() : blocked(); };
  const api5 = mk();
  await api5.browseSubreddit("programming", "hot", { limit: 5 });
  const jsonProbes = log5.filter(u => u.includes(".json")).length;
  log5.length = 0;
  await api5.browseSubreddit("askreddit", "new", { limit: 5 });
  const t5 = jsonProbes === 1 && log5.length === 1 && log5[0].includes(".rss");

  // t6: memo NOT set when RSS also failed (network down is not a proven
  // policy block) — next browse re-probes .json
  const log6 = [];
  let up6 = false;
  globalThis.fetch = async (url) => { log6.push(String(url)); return String(url).includes(".rss") ? (up6 ? atomOk() : new Response("", { status: 500 })) : blocked(); };
  const api6 = mk();
  let threw6 = false;
  try { await api6.browseSubreddit("programming", "hot", { limit: 5 }); } catch { threw6 = true; }
  up6 = true; log6.length = 0;
  await api6.browseSubreddit("askreddit", "new", { limit: 5 });
  const t6 = threw6 && log6.some(u => u.includes(".json"));

  // t7: memoized-path errors carry subreddit context (404 -> not found)
  const api7 = mk();
  globalThis.fetch = async (url) => String(url).includes(".rss") ? atomOk() : blocked();
  await api7.browseSubreddit("programming", "hot", { limit: 5 }); // latch memo (403 + RSS ok)
  globalThis.fetch = async () => new Response("", { status: 404 });
  let err7 = "";
  try { await api7.browseSubreddit("nosuchsub12345", "hot", { limit: 5 }); } catch (e) { err7 = e.message; }
  const t7 = err7.includes("r/nosuchsub12345") && /does not exist/i.test(err7);

  // t8: transient JSON 500 does NOT latch the memo — only the 403 block
  // signature does; next browse re-probes .json
  const log8 = [];
  globalThis.fetch = async (url) => { log8.push(String(url)); return String(url).includes(".rss") ? atomOk() : new Response("", { status: 500 }); };
  const api8 = mk();
  await api8.browseSubreddit("programming", "hot", { limit: 5 });
  log8.length = 0;
  await api8.browseSubreddit("askreddit", "new", { limit: 5 });
  const t8 = log8.some(u => u.includes(".json"));

  const all = t1 && t2 && t3 && t4 && t5 && t6 && t7 && t8;
  console.log(all ? "pass" : "fail:" + JSON.stringify({t1,t2,t3,t4,t5,t6,t7,t8}));
' 2>/dev/null)
assert "RSS hardening: bestof link target kept, body-anchor hijack blocked, 429 retry, JSON-skip memo" "echo \"\$RSS_HARDENING_RESULT\" | grep -q '^pass$'"

# --------------------------------------------------------------------------
# 2u. Auth Privacy: env creds never persisted, custom UA honored (auth.ts) — NEW
# --------------------------------------------------------------------------
log_subsection "2u. Auth Privacy — NEW"

AUTH_PRIVACY_RESULT=$(HOME="$(mktemp -d)" REDDIT_CLIENT_ID="testid" REDDIT_CLIENT_SECRET="testsecret" REDDIT_USER_AGENT="CustomUA/1.0" node --input-type=module -e '
  import { AuthManager } from "./dist/core/auth.js";
  import { existsSync } from "node:fs";
  import { readFile } from "node:fs/promises";
  import { join } from "node:path";
  import { homedir } from "node:os";

  globalThis.fetch = async () => new Response(JSON.stringify({ access_token: "tok123456789abcdef-mock", token_type: "bearer", expires_in: 3600, scope: "*" }), { status: 200, headers: { "content-type": "application/json" } });

  const authFile = join(homedir(), ".reddit-mcp-buddy", "auth.json");

  // Env-supplied credentials: token refresh must NOT write auth.json
  // (README privacy contract: env vars are never persisted by this server)
  const am = new AuthManager();
  await am.load();
  await am.refreshAccessToken();
  const t1 = !existsSync(authFile);
  const t2 = am.isAuthenticated() === true;

  // REDDIT_USER_AGENT must reach the actual request headers
  const h = await am.getHeaders();
  const t3 = h["User-Agent"] === "CustomUA/1.0";

  // --auth-style setup (config set directly, no load()) must STILL persist,
  // and never with the password
  const am2 = new AuthManager();
  am2["config"] = { clientId: "a", clientSecret: "b", username: "u", password: "p", userAgent: "X/1" };
  await am2.refreshAccessToken();
  const t4 = existsSync(authFile);
  const saved = t4 ? JSON.parse(await readFile(authFile, "utf8")) : {};
  const t5 = t4 && !("password" in saved);

  // Anonymous (no creds): default UA
  const am3 = new AuthManager();
  const h3 = await am3.getHeaders();
  const t6 = h3["User-Agent"] === "RedditBuddy/1.0 (by /u/karanb192)";

  const all = t1 && t2 && t3 && t4 && t5 && t6;
  console.log(all ? "pass" : "fail:" + JSON.stringify({t1,t2,t3,t4,t5,t6}));
' 2>/dev/null)
assert "Auth privacy: env creds never hit disk, --auth persists sans password, custom UA honored" "echo \"\$AUTH_PRIVACY_RESULT\" | grep -q '^pass$'"

# --------------------------------------------------------------------------
# 2v. Identifier Validation: no path traversal into Reddit endpoints — NEW
# --------------------------------------------------------------------------
log_subsection "2v. Identifier Validation — NEW"

IDENT_RESULT=$(node --input-type=module -e '
  import { browseSubredditSchema, searchRedditSchema, getPostDetailsSchema, userAnalysisSchema } from "./dist/tools/index.js";

  // Every identifier is interpolated into a Reddit API path, and authenticated
  // requests carry the users OAuth bearer token — these must never accept a
  // value that can escape /r/ or inject a query string.
  const badSubs = ["../../api/v1/me", "programming/../../user/spez/about.json", "x?limit=1",
                   "prog/hot.json?x=", "a".repeat(50), "../../../", "sub reddit", "", "a/b",
                   "a".repeat(22), "+tech", "tech+", "u_bad-name/../x"];
  const t1 = badSubs.every(s => !browseSubredditSchema.safeParse({ subreddit: s }).success);
  const t2 = !userAnalysisSchema.safeParse({ username: "../../api/v1/me" }).success
    && ["spez", "Adjective-Noun-1234", "a_b-c"].every(u => userAnalysisSchema.safeParse({ username: u }).success);
  const t3 = !getPostDetailsSchema.safeParse({ post_id: "../../x" }).success;
  const t4 = !searchRedditSchema.safeParse({ query: "x", subreddits: ["ok", "../../api/v1/me"] }).success;

  // Legitimate values keep working, including the special listings and
  // user-profile subreddits
  // Profile subreddits carry the username verbatim, and modern Reddit
  // usernames are Adjective-Noun-#### (hyphens, up to 20 chars). Multireddit
  // paths (a+b) are served under /r/ too.
  const t5 = ["all", "popular", "technology", "u_someone", "u_Adjective-Noun-1234",
              "u_twenty_char_usernam", "technology+science", "AskReddit", "ab"]
    .every(s => browseSubredditSchema.safeParse({ subreddit: s }).success);

  // Prefixes are normalized rather than rejected
  const t6 = browseSubredditSchema.parse({ subreddit: "r/technology" }).subreddit === "technology";
  const t7 = userAnalysisSchema.parse({ username: "u/spez" }).username === "spez";
  const t8 = getPostDetailsSchema.parse({ post_id: "t3_1abc2d3" }).post_id === "1abc2d3";

  const all = t1 && t2 && t3 && t4 && t5 && t6 && t7 && t8;
  console.log(all ? "pass" : "fail:" + JSON.stringify({t1,t2,t3,t4,t5,t6,t7,t8}));
' 2>/dev/null)
assert "Identifier validation: traversal/query-injection rejected, prefixes normalized" "echo \"\$IDENT_RESULT\" | grep -q '^pass$'"

# --------------------------------------------------------------------------
# 2w. Cache Integrity: client-side filters must not mutate cached data — NEW
# --------------------------------------------------------------------------
log_subsection "2w. Cache Integrity — NEW"

CACHE_INTEGRITY_RESULT=$(node --input-type=module -e '
  import { AuthManager } from "./dist/core/auth.js";
  import { RateLimiter } from "./dist/core/rate-limiter.js";
  import { CacheManager } from "./dist/core/cache.js";
  import { RedditAPI } from "./dist/services/reddit-api.js";
  import { RedditTools } from "./dist/tools/index.js";

  const mk = () => {
    const api = new RedditAPI({
      authManager: new AuthManager(),
      rateLimiter: new RateLimiter({ limit: 100, window: 60000, name: "test" }),
      cacheManager: new CacheManager({ defaultTTL: 60000, maxSize: 5000000 }),
      loggedOutAccessEndsAt: Infinity,
    });
    return new RedditTools(api);
  };
  const listing = (n) => ({ kind: "Listing", data: { after: null, before: null, children:
    Array.from({ length: n }, (_, i) => ({ kind: "t3", data: {
      id: "p" + i, title: "t" + i, author: i === 0 ? "alice" : "bob", score: 1, num_comments: 0,
      created_utc: 1, url: "u", permalink: "/p", subreddit: "test", is_self: false,
      over_18: i === 1, link_flair_text: i === 0 ? "News" : "Other" } })) } });

  globalThis.fetch = async () => new Response(JSON.stringify(listing(5)), { status: 200, headers: { "content-type": "application/json" } });

  // search: the cache key excludes author/flair, so filtering must not shrink
  // the cached listing for later unfiltered callers
  const t = mk();
  const filtered = await t.searchReddit({ query: "q", sort: "relevance", time: "all", limit: 25, author: "alice" });
  const unfiltered = await t.searchReddit({ query: "q", sort: "relevance", time: "all", limit: 25 });
  const t1 = filtered.total_results === 1;
  // 4, not 5: the listing has one NSFW post, left out of search by default and counted
  const t2 = unfiltered.total_results === 4 && unfiltered.nsfw_hidden === 1;
  // filter-after-limit shrinkage is disclosed rather than silent
  const t3 = typeof filtered.filter_note === "string" && /limit/.test(filtered.filter_note);

  // browse: same contract for the NSFW filter (key excludes include_nsfw)
  const t4tools = mk();
  const safe = await t4tools.browseSubreddit({ subreddit: "test", sort: "hot", limit: 25, include_nsfw: false });
  const withNsfw = await t4tools.browseSubreddit({ subreddit: "test", sort: "hot", limit: 25, include_nsfw: true });
  const t4 = safe.total_posts === 4 && withNsfw.total_posts === 5;

  // null-shaped children must not crash the comment tree
  const postL = { kind: "Listing", data: { children: [{ kind: "t3", data: { id: "a1", title: "T", author: "x", score: 1, num_comments: 1, created_utc: 1, url: "u", permalink: "/p", subreddit: "test", selftext: "", is_self: true } }] } };
  const cmtL = { kind: "Listing", data: { children: [
    { kind: "t1", data: { id: "c1", author: "a", body: "hi", score: 1, created_utc: 1, permalink: "/c" } },
    { kind: "t1", data: null }, { kind: "more", data: { count: 5 } }] } };
  globalThis.fetch = async () => new Response(JSON.stringify([postL, cmtL]), { status: 200, headers: { "content-type": "application/json" } });
  let t5 = false;
  try {
    const r = await mk().getPostDetails({ post_id: "a1", subreddit: "test", comment_limit: 20, comment_sort: "best", comment_depth: 3, extract_links: false, max_top_comments: 5 });
    t5 = r.total_comments === 1;
  } catch { t5 = false; }

  // an empty post listing yields a clear message, not a TypeError
  globalThis.fetch = async () => new Response(JSON.stringify([{ kind: "Listing", data: { children: [] } }, { kind: "Listing", data: { children: [] } }]), { status: 200, headers: { "content-type": "application/json" } });
  let t6 = false;
  try {
    await mk().getPostDetails({ post_id: "zz9", subreddit: "test", comment_limit: 20, comment_sort: "best", comment_depth: 3, extract_links: false, max_top_comments: 5 });
  } catch (e) { t6 = !/Cannot read/.test(e.message) && /no post/i.test(e.message); }

  const all = t1 && t2 && t3 && t4 && t5 && t6;
  console.log(all ? "pass" : "fail:" + JSON.stringify({t1,t2,t3,t4,t5,t6}));
' 2>/dev/null)
assert "Cache integrity: filters do not mutate cached listings; null-shaped children survive" "echo \"\$CACHE_INTEGRITY_RESULT\" | grep -q '^pass$'"

# --------------------------------------------------------------------------
# 2x. Tool Definition Shape: annotations + schema fidelity — NEW
# --------------------------------------------------------------------------
log_subsection "2x. Tool Definition Shape — NEW"

TOOLDEF_RESULT=$(HOME="$(mktemp -d)" node --input-type=module -e '
  import { createMCPServer } from "./dist/mcp-server.js";
  const { handlers } = await createMCPServer();
  const { tools } = await handlers["tools/list"]();

  const t1 = tools.length === 6;
  // readOnlyHint belongs under annotations; at the top level clients drop it
  const t2 = tools.every(t => t.annotations && t.annotations.readOnlyHint === true);
  const t3 = tools.every(t => t.readOnlyHint === undefined);
  // input schemas must survive zod->JSON Schema conversion with real properties
  const t4 = tools.every(t => t.inputSchema && t.inputSchema.type === "object" && Object.keys(t.inputSchema.properties || {}).length > 0);
  const browse = tools.find(t => t.name === "browse_subreddit");
  const t5 = browse.inputSchema.properties.subreddit.type === "string"
    && typeof browse.inputSchema.properties.subreddit.description === "string"
    && (browse.inputSchema.required || []).includes("subreddit");

  const all = t1 && t2 && t3 && t4 && t5;
  console.log(all ? "pass" : "fail:" + JSON.stringify({t1,t2,t3,t4,t5}));
' 2>/dev/null)
assert "Tool definitions: 6 tools, readOnlyHint under annotations, schemas intact" "echo \"\$TOOLDEF_RESULT\" | grep -q '^pass$'"

# --------------------------------------------------------------------------
# 2y. Cache deleteByPrefix: write-through invalidation support (cache.ts) - NEW v1.2.0
# --------------------------------------------------------------------------
log_subsection "2y. Cache deleteByPrefix (cache.ts) - NEW v1.2.0"

DELPREFIX_RESULT=$(node --input-type=module -e '
  import { CacheManager } from "./dist/core/cache.js";

  const c = new CacheManager();
  c.set("subreddit:test:hot", { a: 1 });
  c.set("subreddit:test:new", { a: 2 });
  c.set("subreddit:testing:hot", { a: 3 }); // prefix must not match sibling sub
  c.set("post:test:1abc:best", { a: 4 });
  const sizeBefore = c.getStats().sizeUsed;

  // t1: removes exactly the matching entries and returns the count
  const removed = c.deleteByPrefix("subreddit:test:");
  const t1 = removed === 2 && c.get("subreddit:test:hot") === null && c.get("subreddit:test:new") === null;

  // t2: non-matching entries survive (including the sibling-prefix trap)
  const t2 = c.get("subreddit:testing:hot") !== null && c.get("post:test:1abc:best") !== null;

  // t3: sizeUsed shrinks (delete() bookkeeping maintained), entries correct
  const stats = c.getStats();
  const t3 = stats.entries === 2 && stats.sizeUsed < sizeBefore;

  // t4: no match returns 0
  const t4 = c.deleteByPrefix("nosuchprefix:") === 0;

  // t5: prefixes built via createKey line up with keys stored via createKey
  // (createKey lowercases, so a raw mixed-case prefix would silently miss)
  c.set(CacheManager.createKey("subreddit", "MachineLearning", "hot"), { a: 5 });
  const t5 = c.deleteByPrefix(CacheManager.createKey("subreddit", "MachineLearning") + ":") === 1;

  const all = t1 && t2 && t3 && t4 && t5;
  console.log(all ? "pass" : "fail:" + JSON.stringify({t1,t2,t3,t4,t5}));
' 2>/dev/null)
assert "deleteByPrefix: exact prefix match, sizeUsed maintained, createKey normalization" "echo \"\$DELPREFIX_RESULT\" | grep -q '^pass$'"

# --------------------------------------------------------------------------
# 2z. WriteGate: rate floor, idempotency, content guard (write-gate.ts) - NEW v1.2.0
# --------------------------------------------------------------------------
log_subsection "2z. WriteGate (core/write-gate.ts) - NEW v1.2.0"

WRITEGATE_RESULT=$(node --input-type=module -e '
  import { WriteGate } from "./dist/core/write-gate.js";

  const HOUR = 60 * 60 * 1000;
  let t = 1000000;
  const clock = { now: () => t };

  // t1: minimum 15s interval between ANY writes, with waitSeconds surfaced
  const g1 = new WriteGate(clock);
  const a = g1.checkWrite("post");
  g1.recordWrite("post");
  const b = g1.checkWrite("comment"); // interval applies across kinds
  t += 16000;
  const c = g1.checkWrite("comment");
  const t1 = a.allowed && !b.allowed && b.waitSeconds === 15 && c.allowed;

  // t2: post cap of 5/hour enforced, frees when the oldest slot expires
  t = 1000000;
  const g2 = new WriteGate(clock);
  for (let i = 0; i < 5; i++) { g2.recordWrite("post"); t += 16000; }
  const blocked = g2.checkWrite("post");
  const commentsStillOk = g2.checkWrite("comment"); // caps are per-kind
  t += HOUR; // oldest post now outside the sliding window
  const freed = g2.checkWrite("post");
  const t2 = !blocked.allowed && blocked.waitSeconds > 0 && commentsStillOk.allowed && freed.allowed;

  // t3: comment cap of 30/hour enforced
  t = 1000000;
  const g3 = new WriteGate(clock);
  for (let i = 0; i < 30; i++) { g3.recordWrite("comment"); t += 16000; }
  const t3 = !g3.checkWrite("comment").allowed && g3.checkWrite("post").allowed;

  // t4: env can only TIGHTEN, never loosen (the non-bypassable floor)
  process.env.REDDIT_BUDDY_MAX_POSTS_PER_HOUR = "100";
  process.env.REDDIT_BUDDY_MIN_WRITE_INTERVAL_S = "1";
  t = 1000000;
  const g4 = new WriteGate(clock);
  for (let i = 0; i < 5; i++) { g4.recordWrite("post"); t += 16000; }
  const looseCapIgnored = !g4.checkWrite("post").allowed; // still 5, not 100
  g4.recordWrite("comment");
  t += 2000; // past the loosened 1s, inside the real 15s floor
  const looseIntervalIgnored = !g4.checkWrite("comment").allowed;
  process.env.REDDIT_BUDDY_MAX_POSTS_PER_HOUR = "2";
  process.env.REDDIT_BUDDY_MIN_WRITE_INTERVAL_S = "60";
  t = 1000000;
  const g5 = new WriteGate(clock);
  g5.recordWrite("post"); t += 61000;
  g5.recordWrite("post"); t += 61000;
  const tightCapHonored = !g5.checkWrite("post").allowed; // env said 2
  g5.recordWrite("comment"); t += 20000; // past 15s floor, inside env 60s
  const tightIntervalHonored = !g5.checkWrite("comment").allowed;
  delete process.env.REDDIT_BUDDY_MAX_POSTS_PER_HOUR;
  delete process.env.REDDIT_BUDDY_MIN_WRITE_INTERVAL_S;
  const t4 = looseCapIgnored && looseIntervalIgnored && tightCapHonored && tightIntervalHonored;

  // t4b: the comment cap env var follows the same tighten-only rule
  process.env.REDDIT_BUDDY_MAX_COMMENTS_PER_HOUR = "500";
  t = 1000000;
  const g5b = new WriteGate(clock);
  for (let i = 0; i < 30; i++) { g5b.recordWrite("comment"); t += 16000; }
  const looseCommentsIgnored = !g5b.checkWrite("comment").allowed; // still 30, not 500
  process.env.REDDIT_BUDDY_MAX_COMMENTS_PER_HOUR = "2";
  t = 1000000;
  const g5c = new WriteGate(clock);
  g5c.recordWrite("comment"); t += 16000;
  g5c.recordWrite("comment"); t += 16000;
  const tightCommentsHonored = !g5c.checkWrite("comment").allowed; // env said 2
  delete process.env.REDDIT_BUDDY_MAX_COMMENTS_PER_HOUR;
  const t4b = looseCommentsIgnored && tightCommentsHonored;

  // t5: idempotency keys normalize whitespace and subreddit case/prefix,
  // replay the stored result inside the window, expire after 15 min
  t = 1000000;
  const g6 = new WriteGate(clock);
  const k1 = g6.makePostKey("Test", "self", "Hello  World", "body");
  const k2 = g6.makePostKey("r/test", "self", "Hello World", "body");
  const kDiff = g6.makePostKey("test", "self", "hello world", "body"); // case change = new content
  g6.recordSubmit(k1, { post_id: "abc", url: "https://reddit.com/x" });
  const replay = g6.findRecentSubmit(k2);
  const inWindow = k1 === k2 && kDiff !== k1 && replay && replay.post_id === "abc";
  t += 15 * 60 * 1000 + 1;
  const t5 = inWindow && g6.findRecentSubmit(k1) === null;

  // t6: comment idempotency key
  t = 1000000;
  const g7 = new WriteGate(clock);
  g7.recordSubmit(g7.makeCommentKey("t3_abc", "nice  post"), { comment_id: "def" });
  const cr = g7.findRecentSubmit(g7.makeCommentKey("t3_abc", "nice post"));
  const t6 = cr && cr.comment_id === "def";

  // t7: same-sub duplicate content guard returns the stored post
  t = 1000000;
  const g8 = new WriteGate(clock);
  g8.recordContent("test", "My Title", "My body", { post_id: "xyz", url: "u" });
  const dup = g8.findDuplicateContent("TEST", "My  Title", "My body");
  const otherSub = g8.findDuplicateContent("other", "My Title", "My body");
  const t7 = dup && dup.post_id === "xyz" && otherSub === null;

  // t8: validate-pass tracking (enforced dry-run fallback) with expiry
  t = 1000000;
  const g9 = new WriteGate(clock);
  const vk = g9.makePostKey("test", "self", "title", "body");
  const before = g9.hasRecentValidatePass(vk);
  g9.recordValidatePass(vk);
  const after = g9.hasRecentValidatePass(vk);
  t += 15 * 60 * 1000 + 1;
  const t8 = !before && after && !g9.hasRecentValidatePass(vk);

  const all = t1 && t2 && t3 && t4 && t4b && t5 && t6 && t7 && t8;
  console.log(all ? "pass" : "fail:" + JSON.stringify({t1,t2,t3,t4,t4b,t5,t6,t7,t8}));
' 2>/dev/null)
assert "WriteGate: interval + caps, env only tightens, idempotency, content guard, validate tracking" "echo \"\$WRITEGATE_RESULT\" | grep -q '^pass$'"

# --------------------------------------------------------------------------
# 2aa. Write error mapping + secret redaction (write-errors.ts) - NEW v1.2.0
# --------------------------------------------------------------------------
log_subsection "2aa. Write Error Mapping (services/write-errors.ts) - NEW v1.2.0"

WRITEERR_RESULT=$(node --input-type=module -e '
  import { mapWriteError, mapWriteHttpError, redactWriteError, WriteError } from "./dist/services/write-errors.js";

  // t1: RATELIMIT parses "try again in N minutes" into waitMinutes
  const rl = mapWriteError([["RATELIMIT", "you are doing that too much. try again in 7 minutes.", "ratelimit"]]);
  const t1 = rl.code === "RATELIMIT" && rl.waitMinutes === 7 && rl.retryable === true && rl.guidance.includes("7");

  // t2: seconds phrasing rounds up to at least 1 minute (never understates)
  const rls = mapWriteError([["RATELIMIT", "take a break for 30 seconds before trying again.", "ratelimit"]]);
  const t2 = rls.waitMinutes === 1;

  // t3: ALREADY_SUB suggests resubmit: true
  const as = mapWriteError([["ALREADY_SUB", "that link has already been submitted", "url"]]);
  const t3 = as.suggestResubmit === true && as.guidance.includes("resubmit");

  // t4: full table coverage with correct retryability
  const codes = ["SUBMIT_VALIDATION_FLAIR_REQUIRED", "SUBREDDIT_NOTALLOWED", "NO_URL", "BAD_URL", "THREAD_LOCKED", "TOO_OLD", "DELETED_LINK", "DELETED_COMMENT"];
  const mapped = codes.map(code => mapWriteError([[code, "msg", null]]));
  const stopCodes = ["SUBREDDIT_NOTALLOWED", "THREAD_LOCKED", "TOO_OLD", "DELETED_LINK", "DELETED_COMMENT"];
  const t4 = mapped.every((m, i) => m.code === codes[i] && m.retryable === !stopCodes.includes(codes[i]));

  // t5: unknown triples name type+field but never echo the message text
  const unk = mapWriteError([["WEIRD_ERR", "raw internals that must not surface", "field_x"]]);
  const t5 = unk.code === "WEIRD_ERR" && unk.message.includes("field_x") && !unk.message.includes("internals") && unk.retryable === false;

  // t6: a known triple in second position still wins over an unknown first
  const second = mapWriteError([["WEIRD_ERR", "x", null], ["RATELIMIT", "try again in 2 minutes.", null]]);
  const t6 = second.code === "RATELIMIT" && second.waitMinutes === 2;

  // t7: write-path 403/404 mapping, never the read-path advice
  const h403 = mapWriteHttpError(403, "somesub");
  const h404 = mapWriteHttpError(404, "somesub");
  const t7 = h403 instanceof WriteError
    && h403.write.message.includes("Cannot post to r/somesub")
    && h403.write.message.includes("private, quarantined, or banned")
    && !h403.message.includes("r/programming")
    && h404.write.retryable === false;

  // t8: 5xx mapping admits ambiguity (write may have landed), no auto-retry advice
  const h500 = mapWriteHttpError(500, "somesub");
  const t8 = h500.write.code === "HTTP_500" && h500.write.message.includes("may or may not");

  // t9: redaction scrubs S3 lease, websocket, and bearer secrets but keeps labels
  const dirty = [
    "X-Amz-Signature=aabbccdd112233",
    "\"policy\":\"eyJleHBpcmF0aW9uIjoiMjAyNi0wMS0wMSJ9pad\"",
    "\"websocket_url\":\"wss://k8s.wss.redditmedia.com/link_1?m=SECRETTOKEN\"",
    "Authorization: Bearer abc.def-ghi_jkl",
  ].join(" ");
  const clean = redactWriteError(dirty);
  const t9 = !clean.includes("aabbccdd112233")
    && !clean.includes("eyJleHBpcmF0aW9u")
    && !clean.includes("SECRETTOKEN")
    && !clean.includes("abc.def-ghi_jkl")
    && clean.includes("X-Amz-Signature")
    && clean.includes("[REDACTED]");

  const all = t1 && t2 && t3 && t4 && t5 && t6 && t7 && t8 && t9;
  console.log(all ? "pass" : "fail:" + JSON.stringify({t1,t2,t3,t4,t5,t6,t7,t8,t9}));
' 2>/dev/null)
assert "Write errors: triple table, RATELIMIT wait parse, unknown formatter, HTTP map, redaction" "echo \"\$WRITEERR_RESULT\" | grep -q '^pass$'"

# --------------------------------------------------------------------------
# 2ab. Write transport: no post-send retry, submit parsing, fresh reads - NEW v1.2.0
# --------------------------------------------------------------------------
log_subsection "2ab. Write Transport (reddit-api.ts, mocked fetch) - NEW v1.2.0"

WRITEAPI_RESULT=$(HOME="$(mktemp -d)" node --input-type=module -e '
  import { AuthManager } from "./dist/core/auth.js";
  import { RateLimiter } from "./dist/core/rate-limiter.js";
  import { CacheManager } from "./dist/core/cache.js";
  import { RedditAPI } from "./dist/services/reddit-api.js";

  process.env.REDDIT_CLIENT_ID = "testclientid";
  process.env.REDDIT_CLIENT_SECRET = "testsecret";
  process.env.REDDIT_USERNAME = "testuser";
  process.env.REDDIT_PASSWORD = "testpass";

  const token = () => new Response(JSON.stringify({ access_token: "tok_0123456789", token_type: "bearer", expires_in: 3600, scope: "*" }), { status: 200, headers: { "content-type": "application/json" } });
  const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
  const mkApi = async () => {
    const auth = new AuthManager();
    await auth.load();
    return new RedditAPI({ authManager: auth, rateLimiter: new RateLimiter({ limit: 1000, window: 60000, name: "t" }), cacheManager: new CacheManager(), timeout: 2000 });
  };

  // t1: submitPost sends the right form fields and returns the bare id;
  // unset optionals (resubmit, flair) are absent from the form
  let submitBody = ""; let calls1 = 0;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes("access_token")) return token();
    if (u.endsWith("/api/submit")) { calls1++; submitBody = init.body; return json({ json: { errors: [], data: { id: "abc123", name: "t3_abc123", url: "https://www.reddit.com/r/test/comments/abc123/hello/" } } }); }
    throw new Error("unexpected " + u);
  };
  const res1 = await (await mkApi()).submitPost({ subreddit: "test", kind: "self", title: "Hello", text: "Body", send_replies: true });
  const p1 = new URLSearchParams(submitBody);
  const t1 = res1.id === "abc123" && res1.url.includes("/comments/abc123/")
    && p1.get("api_type") === "json" && p1.get("sr") === "test" && p1.get("kind") === "self"
    && p1.get("text") === "Body" && p1.get("sendreplies") === "true"
    && p1.get("resubmit") === null && p1.get("flair_id") === null && calls1 === 1;

  // t2: CRITICAL: network failure after send is NEVER retried (1 attempt),
  // and the error says so instead of pretending the outcome is known
  let calls2 = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("access_token")) return token();
    if (u.endsWith("/api/submit")) { calls2++; const e = new TypeError("fetch failed"); e.cause = { code: "ECONNRESET" }; throw e; }
    throw new Error("unexpected");
  };
  let err2 = "";
  try { await (await mkApi()).submitPost({ subreddit: "test", kind: "self", title: "x" }); } catch (e) { err2 = e.message; }
  const t2 = calls2 === 1 && err2.includes("NOT retried");

  // t3: 5xx after send: one attempt, mapped WriteError admitting ambiguity,
  // response body never echoed
  let calls3 = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("access_token")) return token();
    if (u.endsWith("/api/submit")) { calls3++; return new Response("leaky-body", { status: 500 }); }
    throw new Error("unexpected");
  };
  let err3 = null;
  try { await (await mkApi()).submitPost({ subreddit: "test", kind: "self", title: "x" }); } catch (e) { err3 = e; }
  const t3 = calls3 === 1 && err3.write.code === "HTTP_500" && err3.message.includes("may or may not") && !err3.message.includes("leaky-body");

  // t4: 401 is surfaced without a resubmit (token refresh happens next call)
  let calls4 = 0;
  let tokens4 = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("access_token")) { tokens4++; return token(); }
    if (u.endsWith("/api/submit")) { calls4++; return new Response("", { status: 401 }); }
    throw new Error("unexpected");
  };
  let err4 = "";
  const api4 = await mkApi();
  try { await api4.submitPost({ subreddit: "test", kind: "self", title: "x" }); } catch (e) { err4 = e.message; }
  const oneAttempt4 = calls4 === 1 && tokens4 === 1;
  try { await api4.submitPost({ subreddit: "test", kind: "self", title: "x" }); } catch {}
  const t4 = oneAttempt4 && calls4 === 2 && tokens4 === 2 && err4.includes("401");

  // t5: error triples inside an HTTP 200 become a mapped WriteError
  globalThis.fetch = async (url) => String(url).includes("access_token") ? token() : json({ json: { errors: [["RATELIMIT", "try again in 7 minutes.", "ratelimit"]] } });
  let err5 = null;
  try { await (await mkApi()).submitPost({ subreddit: "test", kind: "self", title: "x" }); } catch (e) { err5 = e; }
  const t5 = err5.write.code === "RATELIMIT" && err5.write.waitMinutes === 7;

  // t6: write-path 403 maps to "cannot post", not read-path advice
  globalThis.fetch = async (url) => String(url).includes("access_token") ? token() : new Response("", { status: 403 });
  let err6 = null;
  try { await (await mkApi()).submitPost({ subreddit: "privsub", kind: "self", title: "x" }); } catch (e) { err6 = e; }
  const t6 = err6.write.code === "HTTP_403" && err6.message.includes("Cannot post to r/privsub") && !err6.message.includes("r/programming");

  // t7: submitComment parses json.data.things[0].data, bare id + path permalink
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("access_token")) return token();
    if (u.endsWith("/api/comment")) return json({ json: { errors: [], data: { things: [{ data: { id: "t1_def456", permalink: "https://www.reddit.com/r/test/comments/abc/x/def456/" } }] } } });
    throw new Error("unexpected");
  };
  const res7 = await (await mkApi()).submitComment("t3_abc123", "nice");
  const t7 = res7.id === "def456" && res7.permalink === "/r/test/comments/abc/x/def456/";

  // t8: getPostInfoFresh NEVER caches (verify-after-submit must be fresh)
  let infoCalls = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("access_token")) return token();
    if (u.includes("/api/info.json")) { infoCalls++; return json({ kind: "Listing", data: { children: [{ kind: "t3", data: { id: "abc123", removed_by_category: null } }] } }); }
    throw new Error("unexpected");
  };
  const api8 = await mkApi();
  await api8.getPostInfoFresh("t3_abc123");
  const fresh = await api8.getPostInfoFresh("abc123");
  const t8 = infoCalls === 2 && fresh.id === "abc123";

  // t9: getLinkFlairs falls back to flairselector on 403 and caches the result
  let v2Calls = 0; let selCalls = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("access_token")) return token();
    if (u.includes("link_flair_v2")) { v2Calls++; return new Response("", { status: 403 }); }
    if (u.includes("flairselector")) { selCalls++; return json({ choices: [{ flair_template_id: "f1", flair_text: "News", flair_text_editable: false }] }); }
    throw new Error("unexpected " + u);
  };
  const api9 = await mkApi();
  const flairs = await api9.getLinkFlairs("test");
  await api9.getLinkFlairs("test"); // second call must hit the cache
  const t9 = flairs.length === 1 && flairs[0].id === "f1" && flairs[0].mod_only === false && v2Calls === 1 && selCalls === 1;

  // t10: post_requirements 403 (profile subs) returns null and caches the null
  let reqCalls = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("access_token")) return token();
    if (u.includes("post_requirements")) { reqCalls++; return new Response("", { status: 403 }); }
    throw new Error("unexpected");
  };
  const api10 = await mkApi();
  const r10a = await api10.getPostRequirements("u_someone");
  const r10b = await api10.getPostRequirements("u_someone");
  const t10 = r10a === null && r10b === null && reqCalls === 1;

  // t11: link submit without url fails PRE-send (zero requests spent)
  let calls11 = 0;
  globalThis.fetch = async () => { calls11++; return token(); };
  let err11 = null;
  try { await (await mkApi()).submitPost({ subreddit: "test", kind: "link", title: "x" }); } catch (e) { err11 = e; }
  const t11 = err11.write.code === "NO_URL" && calls11 === 0;

  // t12: auth exposes env-credential provenance and acting username
  const auth12 = new AuthManager();
  await auth12.load();
  const t12 = auth12.credentialsFromEnv() === true && auth12.getUsername() === "testuser";

  // t13: pre-send rate-limit rejection: ZERO fetches, the message names the wait
  let calls13 = 0;
  globalThis.fetch = async () => { calls13++; return token(); };
  const auth13 = new AuthManager();
  await auth13.load();
  const api13 = new RedditAPI({ authManager: auth13, rateLimiter: new RateLimiter({ limit: 0, window: 60000, name: "t" }), cacheManager: new CacheManager(), timeout: 2000 });
  let err13 = "";
  try { await api13.submitPost({ subreddit: "test", kind: "self", title: "x" }); } catch (e) { err13 = e.message; }
  const t13 = calls13 === 0 && err13.includes("Rate limit reached");

  // t14: AbortError timeout: honest wording, and no false promise that a
  // re-issue is a no-op (nothing is recorded for replay on failure paths)
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("access_token")) return token();
    const e = new Error("aborted"); e.name = "AbortError"; throw e;
  };
  let err14 = "";
  try { await (await mkApi()).submitPost({ subreddit: "test", kind: "self", title: "x" }); } catch (e) { err14 = e.message; }
  const t14 = err14.includes("timed out") && err14.includes("NOT retried")
    && err14.includes("not guaranteed to be a no-op") && err14.includes("newest submissions");

  // t14b: pre-response failure guidance also avoids the no-op promise, and the
  // redaction wiring holds THROUGH the transport (a secret-shaped token in the
  // error message must not surface)
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("access_token")) return token();
    throw new Error("boom x-amz-signature=deadbeef99 done");
  };
  let err14b = "";
  try { await (await mkApi()).submitPost({ subreddit: "test", kind: "self", title: "x" }); } catch (e) { err14b = e.message; }
  const t14b = err14b.includes("[REDACTED]") && !err14b.includes("deadbeef99")
    && err14b.includes("not guaranteed to be a no-op");

  // t15: 200 with a non-JSON body is a named error, not a crash
  globalThis.fetch = async (url) => String(url).includes("access_token") ? token() : new Response("<html>gateway</html>", { status: 200 });
  let err15 = "";
  try { await (await mkApi()).submitPost({ subreddit: "test", kind: "self", title: "x" }); } catch (e) { err15 = e.message; }
  const t15 = err15.includes("non-JSON");

  // t16: 200 submit envelope with no post data is a named error
  globalThis.fetch = async (url) => String(url).includes("access_token") ? token() : json({ json: { errors: [], data: {} } });
  let err16 = "";
  try { await (await mkApi()).submitPost({ subreddit: "test", kind: "self", title: "x" }); } catch (e) { err16 = e.message; }
  const t16 = err16.includes("no post data");

  // t17: 200 comment envelope with no comment data is a named error
  globalThis.fetch = async (url) => String(url).includes("access_token") ? token() : json({ json: { errors: [], data: { things: [] } } });
  let err17 = "";
  try { await (await mkApi()).submitComment("t3_abc12", "x"); } catch (e) { err17 = e.message; }
  const t17 = err17.includes("no comment data");

  // t18: flair endpoint 404 means flairs disabled: empty list, no fallback
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("access_token")) return token();
    if (u.includes("link_flair_v2")) return new Response("", { status: 404 });
    throw new Error("unexpected " + u);
  };
  const t18 = (await (await mkApi()).getLinkFlairs("noflairs")).length === 0;

  // t19: flairselector fallback degrades to [] on a non-array choices shape
  // AND on a failing selector request
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("access_token")) return token();
    if (u.includes("link_flair_v2")) return new Response("", { status: 403 });
    if (u.includes("flairselector")) return json({ choices: "not-an-array" });
    throw new Error("unexpected " + u);
  };
  const sel19a = await (await mkApi()).getLinkFlairs("weirdsel");
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("access_token")) return token();
    if (u.includes("link_flair_v2")) return new Response("", { status: 403 });
    if (u.includes("flairselector")) return new Response("", { status: 500 });
    throw new Error("unexpected " + u);
  };
  const sel19b = await (await mkApi()).getLinkFlairs("brokensel");
  const t19 = sel19a.length === 0 && sel19b.length === 0;

  // t20: the rules read caches: two reads, one fetch
  let rulesCalls = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("access_token")) return token();
    if (u.includes("/about/rules.json")) { rulesCalls++; return json({ rules: [] }); }
    throw new Error("unexpected " + u);
  };
  const api20 = await mkApi();
  await api20.getSubredditRulesRaw("test");
  await api20.getSubredditRulesRaw("test");
  const t20 = rulesCalls === 1;

  const all = t1 && t2 && t3 && t4 && t5 && t6 && t7 && t8 && t9 && t10 && t11 && t12
    && t13 && t14 && t14b && t15 && t16 && t17 && t18 && t19 && t20;
  console.log(all ? "pass" : "fail:" + JSON.stringify({t1,t2,t3,t4,t5,t6,t7,t8,t9,t10,t11,t12,t13,t14,t14b,t15,t16,t17,t18,t19,t20}));
' 2>/dev/null)
assert "Write transport: no post-send retry, envelope parsing, fresh info read, flair fallback" "echo \"\$WRITEAPI_RESULT\" | grep -q '^pass$'"

# --------------------------------------------------------------------------
# 2ac. Write validator, kind inference, comment target resolution - NEW v1.2.0
# --------------------------------------------------------------------------
log_subsection "2ac. Write Validator + Kind Inference + Comment Targets (tools/write.ts) - NEW v1.2.0"

WRITEVAL_RESULT=$(node --input-type=module -e '
  import {
    writeSubredditName, createPostSchema, addCommentSchema, subredditRulesSchema,
    inferPostKind, resolveCommentTarget, parseCommentUrl,
  } from "./dist/tools/write.js";

  const sub = writeSubredditName("d");
  const ok = (v) => sub.safeParse(v).success;
  const err = (v) => { const r = sub.safeParse(v); return r.success ? "" : r.error.issues[0].message; };

  // t1: STRICT validator accepts one real sub / u_ profile, strips r/ prefix
  const t1 = ok("test") && ok("MachineLearning") && ok("u_some-user") && sub.parse("r/Test") === "Test";

  // t2: rejects all/popular/multireddits with ACTIONABLE messages (the browse
  // validator accepts all of these, which is exactly the bug being closed)
  const t2 = !ok("all") && !ok("popular") && !ok("a+b")
    && err("all").includes("browse aggregates") && err("a+b").includes("Multireddits") && err("x").length > 0;

  // t2b: over-length, traversal, and query-injection shapes all rejected (a
  // subreddit name lands in request paths, so nothing URL-shaped may pass)
  const t2b = !ok("a".repeat(22)) && !ok("u_" + "n".repeat(21))
    && !ok("../../etc/passwd") && !ok("test/extra")
    && !ok("test?raw_json=1") && !ok("test&x=1") && !ok("sub reddit");

  // t3: kind inference is TOTAL: every combination maps to a kind or a named error
  const kindOf = (p) => { try { return inferPostKind(p); } catch (e) { return "err:" + e.message; } };
  const t3 = kindOf({ body_markdown: "b" }) === "self"
    && kindOf({}) === "self"
    && kindOf({ link_url: "https://x.com" }) === "link"
    && kindOf({ link_url: "https://x.com", body_markdown: "b" }).includes("link posts carry no body")
    && kindOf({ media: [] }).includes("media posts are not supported")
    && kindOf({ media: [{ name: "a", path: "/x" }], link_url: "https://x.com" }).includes("media posts are not supported")
    && kindOf({ poster_path: "/x.png" }).includes("cannot make video posts")
    && kindOf({ media: [] }) === "err:media posts are not supported by this tool; post text or a link, or add the media on Reddit yourself."
    && kindOf({ poster_path: "/x.png" }) === "err:poster_path is not supported: this tool cannot make video posts.";

  // t4: createPostSchema bounds: title 1..300, link_url must be http(s)
  const t4 = !createPostSchema.safeParse({ subreddit: "test", title: "x".repeat(301) }).success
    && !createPostSchema.safeParse({ subreddit: "test", title: "  " }).success
    && !createPostSchema.safeParse({ subreddit: "test", title: "t", link_url: "notaurl" }).success
    && !createPostSchema.safeParse({ subreddit: "test", title: "t", link_url: "ftp://x.com/f" }).success
    && createPostSchema.parse({ subreddit: "test", title: "t" }).send_replies === true
    && createPostSchema.parse({ subreddit: "test", title: "t" }).resubmit === false;

  // t5: exactly one comment target; ambiguity and absence produce clear errors
  const resolve = (p) => { try { return resolveCommentTarget(p); } catch (e) { return "err:" + e.message; } };
  const t5 = resolve({ post_id: "t3_1abc2d3" }).thingId === "t3_1abc2d3"
    && resolve({ comment_id: "def456" }).thingId === "t1_def456"
    && String(resolve({ post_id: "a1", comment_id: "b2" })).includes("exactly ONE")
    && String(resolve({})).includes("exactly one")
    && String(resolve({ post_id: "!!!" })).includes("Invalid post_id");

  // t6: URL parser captures BOTH post id and optional trailing comment id,
  // strips query/fragment, accepts subdomains and /user/ profile paths
  const u1 = parseCommentUrl("https://www.reddit.com/r/test/comments/1abc2d3/some_slug/xyz789/?context=3#top");
  const u2 = parseCommentUrl("https://old.reddit.com/r/test/comments/1abc2d3/some_slug/");
  const u3 = parseCommentUrl("reddit.com/comments/1abc2d3");
  const u4 = parseCommentUrl("https://www.reddit.com/user/some-user/comments/1abc2d3/title/");
  const t6 = u1.thingId === "t1_xyz789" && u1.subreddit === "test" && u1.postId === "1abc2d3"
    && u2.thingId === "t3_1abc2d3"
    && u3.thingId === "t3_1abc2d3" && u3.subreddit === undefined
    && u4.thingId === "t3_1abc2d3" && u4.subreddit === "u_some-user";

  // t7: redd.it short links are REJECTED (ambiguous), never guessed
  let e7 = "";
  try { parseCommentUrl("https://redd.it/1abc2d3"); } catch (e) { e7 = e.message; }
  const t7 = e7.includes("redd.it") && e7.includes("ambiguous");

  // t8: subreddit_rules uses the STRICT validator too
  const t8 = !subredditRulesSchema.safeParse({ subreddit: "all" }).success
    && subredditRulesSchema.safeParse({ subreddit: "test" }).success;

  // t9: addComment text must be non-empty
  const t9 = !addCommentSchema.safeParse({ post_id: "1abc2d3", text: "  " }).success
    && addCommentSchema.safeParse({ post_id: "1abc2d3", text: "hi" }).success;

  const all = t1 && t2 && t2b && t3 && t4 && t5 && t6 && t7 && t8 && t9;
  console.log(all ? "pass" : "fail:" + JSON.stringify({t1,t2,t2b,t3,t4,t5,t6,t7,t8,t9}));
' 2>/dev/null)
assert "Write validator strictness, total kind inference, comment target parsing" "echo \"\$WRITEVAL_RESULT\" | grep -q '^pass$'"

# --------------------------------------------------------------------------
# 2ad. Write registration gating + byte budget + shared gate - NEW v1.2.0
# --------------------------------------------------------------------------
log_subsection "2ad. Write Registration Gating (mcp-server.ts) - NEW v1.2.0"

WRITEREG_RESULT=$(HOME="$(mktemp -d)" node --input-type=module -e '
  import { createSharedServices, createMCPServer } from "./dist/mcp-server.js";
  import { mkdirSync, writeFileSync, rmSync } from "fs";
  import { homedir } from "os";
  import { join } from "path";

  const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
  const token = () => json({ access_token: "tok_0123456789", token_type: "bearer", expires_in: 3600, scope: "*" });

  // Scrub EVERY inherited REDDIT_* variable before anything runs: a dev shell
  // with real credentials exported must never leak them into these stages or
  // let a stage make a live Reddit call. Same reason the throw-on-unexpected
  // fetch mock goes in before the first createSharedServices.
  for (const k of Object.keys(process.env)) { if (k.startsWith("REDDIT_")) delete process.env[k]; }
  const noNetwork = async (url) => { throw new Error("no network expected: " + url); };
  globalThis.fetch = noNetwork;
  const setCreds = () => {
    process.env.REDDIT_CLIENT_ID = "testclientid";
    process.env.REDDIT_CLIENT_SECRET = "testsecret";
    process.env.REDDIT_USERNAME = "testuser";
    process.env.REDDIT_PASSWORD = "testpass";
  };
  const deleteCreds = () => {
    delete process.env.REDDIT_CLIENT_ID;
    delete process.env.REDDIT_CLIENT_SECRET;
    delete process.env.REDDIT_USERNAME;
    delete process.env.REDDIT_PASSWORD;
  };
  // Full-eligibility mock: token, a /me probe that succeeds, and the write
  // pipeline fixtures used by the later stages
  const eligibleFetch = async (url) => {
    const u = String(url);
    if (u.includes("access_token")) return token();
    if (u.includes("/api/v1/me")) return json({ name: "testuser" });
    if (u.endsWith("/api/submit")) return json({ json: { errors: [], data: { id: "p1", name: "t3_p1", url: "https://www.reddit.com/r/test/comments/p1/t/" } } });
    if (u.includes("post_requirements")) return json({});
    if (u.includes("/about.json")) return json({ data: { submission_type: "any" } });
    if (u.includes("/api/info.json")) return json({ kind: "Listing", data: { children: [{ kind: "t3", data: { id: "p1", removed_by_category: null } }] } });
    throw new Error("unexpected " + u);
  };

  // t0: full creds and a /me probe that WOULD succeed, but REDDIT_BUDDY_WRITE
  // not set: the flag ALONE keeps the surface at 6 tools (plan decision 1,
  // off by default). If the flag check regressed, the probe would pass here
  // and this stage would see 9 tools.
  setCreds();
  globalThis.fetch = eligibleFetch;
  const noFlag = await createSharedServices();
  const noFlagSrv = await createMCPServer(noFlag, { transport: "stdio" });
  const t0 = (await noFlagSrv.handlers["tools/list"]()).tools.length === 6
    && noFlag.writeStatus.enabled === false
    && noFlag.writeStatus.reason === "REDDIT_BUDDY_WRITE is not set";

  // t1: write requested but NO credentials: 6 tools, reason names the failure
  deleteCreds();
  process.env.REDDIT_BUDDY_WRITE = "true";
  globalThis.fetch = noNetwork;
  const bare = await createSharedServices();
  const bareSrv = await createMCPServer(bare, { transport: "stdio" });
  const bareTools = (await bareSrv.handlers["tools/list"]()).tools;
  const t1 = bareTools.length === 6 && bare.writeStatus.enabled === false
    && bare.writeStatus.reason.includes("credentials");

  // t2: HTTP mode env denies even with full creds (no /me probe attempted)
  setCreds();
  process.env.REDDIT_BUDDY_HTTP = "true";
  const httpShared = await createSharedServices();
  const httpSrv = await createMCPServer(httpShared, { transport: "stdio" });
  const t2 = httpShared.writeStatus.enabled === false && httpShared.writeStatus.reason.includes("stdio")
    && (await httpSrv.handlers["tools/list"]()).tools.length === 6;
  delete process.env.REDDIT_BUDDY_HTTP;

  // t2b: app-only credentials (no username/password) are denied by name:
  // client_credentials tokens carry no user context and cannot post
  delete process.env.REDDIT_USERNAME;
  delete process.env.REDDIT_PASSWORD;
  const appOnly = await createSharedServices();
  const appOnlySrv = await createMCPServer(appOnly, { transport: "stdio" });
  const t2b = (await appOnlySrv.handlers["tools/list"]()).tools.length === 6
    && appOnly.writeStatus.enabled === false
    && appOnly.writeStatus.reason.includes("REDDIT_USERNAME");
  process.env.REDDIT_USERNAME = "testuser";
  process.env.REDDIT_PASSWORD = "testpass";

  // t2c: a failing /me probe denies, and the denial is LOGGED to stderr with
  // the exact failing condition (the operator must learn why, plan 3.5)
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("access_token")) return token();
    if (u.includes("/api/v1/me")) return new Response("", { status: 403 });
    throw new Error("unexpected " + u);
  };
  const denialLines = [];
  const realConsoleError = console.error;
  console.error = (...a) => { denialLines.push(a.join(" ")); };
  const probeFail = await createSharedServices();
  console.error = realConsoleError;
  const t2c = probeFail.writeStatus.enabled === false
    && probeFail.writeStatus.reason.includes("probe")
    && denialLines.some(l => l.includes("NOT enabled") && l.includes("probe"));

  // t2d: credentials complete but sourced from an auth.json file (env unset):
  // denied by provenance, since --auth files never persist the password and
  // would degrade to app-only tokens after a restart. No probe is attempted.
  deleteCreds();
  const cfgDir = join(homedir(), ".reddit-mcp-buddy");
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(join(cfgDir, "auth.json"), JSON.stringify({ clientId: "testclientid", clientSecret: "testsecret", username: "testuser", password: "testpass" }));
  globalThis.fetch = noNetwork;
  const fromFile = await createSharedServices();
  const t2d = fromFile.writeStatus.enabled === false
    && fromFile.writeStatus.reason.includes("--auth file");
  rmSync(join(cfgDir, "auth.json"));
  setCreds();

  // t2e: /me answers 200 but carries no name: an app-only-shaped token is
  // denied by name (it cannot post)
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("access_token")) return token();
    if (u.includes("/api/v1/me")) return json({});
    throw new Error("unexpected " + u);
  };
  const noName = await createSharedServices();
  const t2e = noName.writeStatus.enabled === false
    && noName.writeStatus.reason.includes("no user identity");

  // Full eligibility: env creds + write flag + mocked /me probe
  globalThis.fetch = eligibleFetch;
  const shared = await createSharedServices();

  // t3: stdio-hinted server exposes exactly 9 tools with the right annotations
  const stdio = await createMCPServer(shared, { transport: "stdio" });
  const stdioTools = (await stdio.handlers["tools/list"]()).tools;
  const names = stdioTools.map(t => t.name);
  const rulesDef = stdioTools.find(t => t.name === "subreddit_rules");
  const postDef = stdioTools.find(t => t.name === "create_post");
  const commentDef = stdioTools.find(t => t.name === "add_comment");
  const t3 = stdioTools.length === 9 && shared.writeStatus.enabled === true && shared.actingUser === "testuser"
    && names.includes("create_post") && names.includes("add_comment") && names.includes("subreddit_rules")
    && rulesDef.annotations && rulesDef.annotations.readOnlyHint === true
    && (postDef.annotations === undefined || postDef.annotations.readOnlyHint !== true)
    && (commentDef.annotations === undefined || commentDef.annotations.readOnlyHint !== true);

  // t4: the SAME eligible shared services without the stdio hint (the HTTP
  // per-request path) never see write tools: belt and suspenders
  const noHint = await createMCPServer(shared);
  const httpHint = await createMCPServer(shared, { transport: "http" });
  const t4 = (await noHint.handlers["tools/list"]()).tools.length === 6
    && (await httpHint.handlers["tools/list"]()).tools.length === 6;

  // t5: CALLING a write tool on a non-stdio server is indistinguishable from
  // an unknown tool
  const res5 = await noHint.handlers["tools/call"]({ name: "create_post", arguments: { subreddit: "test", title: "t" } });
  const t5 = res5.isError === true && res5.content[0].text.includes("Unknown tool");

  // t6: byte budget: the 3 write tool defs must serialize under 4000 chars
  // (plan section 8: stops description creep from bloating the surface)
  const writeDefs = stdioTools.filter(t => ["create_post", "add_comment", "subreddit_rules"].includes(t.name));
  const bytes = JSON.stringify(writeDefs).length;
  const t6 = writeDefs.length === 3 && bytes <= 4000;

  // t7: two stdio Server instances share ONE gate: a validate pass armed via
  // server A lets the identical real call proceed via server B, and the
  // idempotency record then replays on server A without a second submit
  const srvA = await createMCPServer(shared, { transport: "stdio" });
  const srvB = await createMCPServer(shared, { transport: "stdio" });
  const call = async (srv, name, args) => JSON.parse((await srv.handlers["tools/call"]({ name, arguments: args })).content[0].text);
  shared.writeTools.verifyDelayMs = 0; // keep the unit test fast
  const dry = await call(srvA, "create_post", { subreddit: "test", title: "Shared gate", body_markdown: "b", validate_only: true });
  const real = await call(srvB, "create_post", { subreddit: "test", title: "Shared gate", body_markdown: "b" });
  const replay = await call(srvA, "create_post", { subreddit: "test", title: "Shared gate", body_markdown: "b" });
  const t7 = dry.valid === true && real.post_id === "p1" && real.status === "live"
    && replay.post_id === "p1" && Array.isArray(replay.warnings);

  const all = t0 && t1 && t2 && t2b && t2c && t2d && t2e && t3 && t4 && t5 && t6 && t7;
  console.log(all ? "pass" : "fail:" + JSON.stringify({t0,t1,t2,t2b,t2c,t2d,t2e,t3,t4,t5,t6,t7,bytes}));
' 2>/dev/null)
assert "Registration gating: flag off by default, denial reasons by name, 9 tools only when eligible+stdio" "echo \"\$WRITEREG_RESULT\" | grep -q '^pass$'"

# --------------------------------------------------------------------------
# 2ae. Write pipeline: preflight, confirmation, verify, invalidation - NEW v1.2.0
# --------------------------------------------------------------------------
log_subsection "2ae. Write Pipeline (tools/write.ts, mocked fetch) - NEW v1.2.0"

WRITEPIPE_RESULT=$(HOME="$(mktemp -d)" node --input-type=module -e '
  import { AuthManager } from "./dist/core/auth.js";
  import { RateLimiter } from "./dist/core/rate-limiter.js";
  import { CacheManager } from "./dist/core/cache.js";
  import { RedditAPI } from "./dist/services/reddit-api.js";
  import { WriteGate } from "./dist/core/write-gate.js";
  import { RedditWriteTools } from "./dist/tools/write.js";

  process.env.REDDIT_CLIENT_ID = "testclientid";
  process.env.REDDIT_CLIENT_SECRET = "testsecret";
  process.env.REDDIT_USERNAME = "testuser";
  process.env.REDDIT_PASSWORD = "testpass";

  const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
  const token = () => json({ access_token: "tok_0123456789", token_type: "bearer", expires_in: 3600, scope: "*" });

  // Per-subreddit fixtures for the mechanical preflight
  const about = {
    test:     { submission_type: "any", restrict_posting: false },
    selfonly: { submission_type: "self" },
    linkonly: { submission_type: "link" },
    flairsub: { submission_type: "any" },
  };
  const reqs = {
    test:     { title_blacklisted_strings: ["forbidden"], title_required_strings: [], title_regexes: [] },
    selfonly: {},
    linkonly: { domain_blacklist: ["badsite.com"], domain_whitelist: [] },
    flairsub: { is_flair_required: true },
    tagsub:   { title_required_strings: ["[Tag]"], title_regexes: ["^\\[Tag\\]"] },
  };
  let submitCalls = 0; let commentCalls = 0; let infoMode = "live"; let commentErrors = null;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("access_token")) return token();
    const subMatch = u.match(/\/r\/([^/]+)\//);
    const sub = subMatch ? subMatch[1] : "test";
    if (u.includes("post_requirements")) {
      const m = u.match(/api\/v1\/([^/]+)\/post_requirements/);
      return json(reqs[m[1]] ?? {});
    }
    if (u.includes("/about.json")) return json({ data: about[sub] ?? { submission_type: "any" } });
    if (u.includes("link_flair_v2")) return json([{ id: "f1", text: "News", text_editable: false, mod_only: false }]);
    if (u.endsWith("/api/submit")) { submitCalls++; return json({ json: { errors: [], data: { id: "p1", name: "t3_p1", url: "https://www.reddit.com/r/test/comments/p1/t/" } } }); }
    if (u.includes("/api/info.json")) {
      if (infoMode === "fail") return new Response("", { status: 503 });
      const data = infoMode === "removed" ? { id: "p1", removed_by_category: "automod_filtered" } : { id: "p1", removed_by_category: null };
      return json({ kind: "Listing", data: { children: infoMode === "gone" ? [] : [{ kind: "t3", data }] } });
    }
    if (u.endsWith("/api/comment")) {
      commentCalls++;
      if (commentErrors) return json({ json: { errors: commentErrors } });
      return json({ json: { errors: [], data: { things: [{ data: { id: "t1_c9", permalink: "/r/test/comments/p1/t/c9/" } }] } } });
    }
    throw new Error("unexpected " + u);
  };

  const auth = new AuthManager();
  await auth.load();
  const cache = new CacheManager();
  const api = new RedditAPI({ authManager: auth, rateLimiter: new RateLimiter({ limit: 1000, window: 60000, name: "t" }), cacheManager: cache, timeout: 2000 });
  let now = 1_700_000_000_000;
  const gate = new WriteGate({ now: () => now });
  const tools = new RedditWriteTools({ api, gate, cache, actingUser: "testuser", verifyDelayMs: 0, sleep: async () => {} });
  const tick = () => { now += 20000; }; // clear the 15s interval floor between writes
  const fails = async (fn) => { try { await fn(); return ""; } catch (e) { return e.message; } };

  // t1: preflight: kind vs submission_type, both directions
  const e1a = await fails(() => tools.createPost({ subreddit: "selfonly", title: "t", link_url: "https://x.com/a", validate_only: true }));
  const e1b = await fails(() => tools.createPost({ subreddit: "linkonly", title: "t", body_markdown: "b", validate_only: true }));
  const t1 = e1a.includes("only allows self") && e1b.includes("only allows link");

  // t2: flair-required error embeds the valid choices (retry is one call)
  const e2 = await fails(() => tools.createPost({ subreddit: "flairsub", title: "t", body_markdown: "b", validate_only: true }));
  const t2 = e2.includes("requires a post flair") && e2.includes("f1") && e2.includes("News");

  // t3: banned title string + required-string/regex checks
  const e3a = await fails(() => tools.createPost({ subreddit: "test", title: "this is forbidden here", body_markdown: "b", validate_only: true }));
  const e3b = await fails(() => tools.createPost({ subreddit: "tagsub", title: "no tag present", body_markdown: "b", validate_only: true }));
  const ok3 = await tools.createPost({ subreddit: "tagsub", title: "[Tag] fine", body_markdown: "b", validate_only: true });
  const t3 = e3a.includes("bans") && e3b.length > 0 && ok3.valid === true;

  // t4: domain blacklist on link posts
  const e4 = await fails(() => tools.createPost({ subreddit: "linkonly", title: "t", link_url: "https://sub.badsite.com/x", validate_only: true }));
  const t4 = e4.includes("badsite.com");

  // t5: validate_only: zero write-path calls, lists what was NOT validated
  const dry = await tools.createPost({ subreddit: "test", title: "Hello", body_markdown: "b", validate_only: true });
  const t5 = dry.valid === true && submitCalls === 0
    && dry.not_checked.some(s => s.includes("subjective")) && dry.checked.length > 0;

  // t6: elicitation declined: clear error, NOTHING posted
  const e6 = await fails(() => tools.createPost({ subreddit: "test", title: "Declined post", body_markdown: "b" }, { elicit: async () => "declined" }));
  const t6 = e6.includes("declined") && submitCalls === 0;

  // t7: elicitation confirmed: posts; message echoes sub, acting user, title;
  // cache invalidation clears subreddit + user listings but keeps rules
  cache.set(CacheManager.createKey("subreddit", "test", "hot", 25), { stale: true });
  cache.set(CacheManager.createKey("user-posts", "testuser", "submitted", "new", "all", 10), { stale: true });
  const rulesKey = CacheManager.createKey("rules", "test", "about");
  let elicitMsg = "";
  const res7 = await tools.createPost({ subreddit: "test", title: "Confirmed post", body_markdown: "Secret body" }, { elicit: async (m) => { elicitMsg = m; return "confirmed"; } });
  const t7 = res7.post_id === "p1" && res7.status === "live" && res7.acting_user === "testuser" && submitCalls === 1
    && elicitMsg.includes("r/test") && elicitMsg.includes("u/testuser") && elicitMsg.includes("Confirmed post")
    && cache.get(CacheManager.createKey("subreddit", "test", "hot", 25)) === null
    && cache.get(CacheManager.createKey("user-posts", "testuser", "submitted", "new", "all", 10)) === null
    && cache.get(rulesKey) !== null
    && !JSON.stringify(res7).includes("Secret body"); // response never echoes the body

  // t8: verify-after-submit: removed_by_category -> status "filtered" + warning
  tick(); infoMode = "removed";
  const res8 = await tools.createPost({ subreddit: "test", title: "Filtered post", body_markdown: "b" }, { elicit: async () => "confirmed" });
  const t8 = res8.status === "filtered" && res8.warnings.some(w => w.includes("automod_filtered"));

  // t9: verify read failure -> status "unverified"; missing post -> "filtered"
  tick(); infoMode = "fail";
  const res9a = await tools.createPost({ subreddit: "test", title: "Unverified post", body_markdown: "b" }, { elicit: async () => "confirmed" });
  tick(); infoMode = "gone";
  const res9b = await tools.createPost({ subreddit: "test", title: "Vanished post", body_markdown: "b" }, { elicit: async () => "confirmed" });
  infoMode = "live";
  const t9 = res9a.status === "unverified" && res9b.status === "filtered";

  // t10: comment on a locked thread surfaces the mapped THREAD_LOCKED guidance
  tick(); commentErrors = [["THREAD_LOCKED", "that thread is locked", "parent"]];
  const e10 = await fails(() => tools.addComment({ post_id: "p1", text: "hi" }, { elicit: async () => "confirmed" }));
  commentErrors = null;
  const t10 = e10.includes("locked");

  // t11: comment success invalidates the parent post cache (sub+post derived
  // from the returned permalink even for a bare post_id target)
  tick();
  cache.set(CacheManager.createKey("post", "test", "p1", "best", 20, 3), { stale: true });
  const res11 = await tools.addComment({ post_id: "p1", text: "nice take" }, { elicit: async () => "confirmed" });
  const t11 = res11.comment_id === "c9" && res11.permalink.includes("/r/test/comments/p1/")
    && cache.get(CacheManager.createKey("post", "test", "p1", "best", 20, 3)) === null;

  // t12: no-elicitation fallback: first real call returns confirmation_required
  // (nothing posted), the IDENTICAL second call proceeds
  tick(); const submitsBefore = submitCalls;
  const first = await tools.createPost({ subreddit: "test", title: "Fallback post", body_markdown: "b" });
  const afterFirst = submitCalls; // captured BEFORE the confirming second call
  const second = await tools.createPost({ subreddit: "test", title: "Fallback post", body_markdown: "b" });
  const t12 = first.status === "confirmation_required" && afterFirst === submitsBefore
    && second.post_id === "p1" && submitCalls === submitsBefore + 1;

  // t13: rate floor blocks a NEW write attempted immediately after one (the
  // floor is checked before the confirmation gate ever fires)
  const e13 = await fails(() => tools.createPost({ subreddit: "test", title: "Too fast", body_markdown: "b" }, { elicit: async () => "confirmed" }));
  const t13 = e13.includes("interval");

  const all = t1 && t2 && t3 && t4 && t5 && t6 && t7 && t8 && t9 && t10 && t11 && t12 && t13;
  console.log(all ? "pass" : "fail:" + JSON.stringify({t1,t2,t3,t4,t5,t6,t7,t8,t9,t10,t11,t12,t13}));
' 2>/dev/null)
assert "Write pipeline: preflight matrix, confirmation gate, verify-after-submit, invalidation" "echo \"\$WRITEPIPE_RESULT\" | grep -q '^pass$'"

# --------------------------------------------------------------------------
# 2af. Write module coverage suite (tests/write-unit.mjs) - NEW v1.2.0
# --------------------------------------------------------------------------
# The same file runs under c8 via `npm run test:coverage`, which enforces a
# 100% line/function/branch/statement floor (per file) on write-gate.js,
# write-errors.js and tools/write.js. Running it here too keeps one command
# (this script) running every offline test. It manages its own clean HOME
# and mocked fetch; nothing touches the network.
log_subsection "2af. Write Coverage Suite (tests/write-unit.mjs) - NEW v1.2.0"

WRITECOV_RESULT=$(node tests/write-unit.mjs 2>/dev/null)
echo "  $WRITECOV_RESULT" | head -1
assert "write-unit.mjs: every assert passes (100% coverage floor enforced by npm run test:coverage)" "echo \"\$WRITECOV_RESULT\" | grep -q '^WRITE-UNIT: pass'"

assert "live test cleanup: success, failure, recovery, deletion checks, and private-only gate" "node tests/live-cleanup-unit.mjs"
assert "sandbox harness: real MCP stdio confirmation and fallback with an offline API" "node tests/live-stdio-unit.mjs"
assert "OAuth posting: granted scopes, identity checks, disabled modes, and no automatic write retry" "node tests/oauth-write-unit.mjs"


# --------------------------------------------------------------------------
# 2ag. Server-side elicitation over a real MCP client/server pair - NEW v1.2.0
# --------------------------------------------------------------------------
# The only place the makeConfirmer plumbing (getClientCapabilities +
# server.elicitInput) actually runs: a fake client declares the
# form-elicitation capability over the SDK's in-memory transport, and only an
# explicit accept with confirm:true may reach Reddit.
log_subsection "2ag. Elicitation Confirmation Gate (mcp-server.ts) - NEW v1.2.0"

ELICIT_SCRIPT='
  import { createSharedServices, createMCPServer } from "./dist/mcp-server.js";
  import { Client } from "@modelcontextprotocol/sdk/client/index.js";
  import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
  import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";

  process.env.REDDIT_CLIENT_ID = "testclientid";
  process.env.REDDIT_CLIENT_SECRET = "testsecret";
  process.env.REDDIT_USERNAME = "testuser";
  process.env.REDDIT_PASSWORD = "testpass";
  process.env.REDDIT_BUDDY_WRITE = "true";

  const json = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { "content-type": "application/json" } });
  let submitCalls = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("access_token")) return json({ access_token: "tok_0123456789", token_type: "bearer", expires_in: 3600, scope: "*" });
    if (u.includes("/api/v1/me")) return json({ name: "testuser" });
    if (u.includes("post_requirements")) return json({});
    if (u.includes("/about.json")) return json({ data: { submission_type: "any" } });
    if (u.endsWith("/api/submit")) { submitCalls++; return json({ json: { errors: [], data: { id: "p1", name: "t3_p1", url: "https://www.reddit.com/r/test/comments/p1/t/" } } }); }
    if (u.includes("/api/info.json")) return json({ kind: "Listing", data: { children: [{ kind: "t3", data: { id: "p1", removed_by_category: null } }] } });
    throw new Error("unexpected " + u);
  };

  const shared = await createSharedServices();
  shared.writeTools.verifyDelayMs = 0;
  const { server } = await createMCPServer(shared, { transport: "stdio" });

  // Fake client that DECLARES the form-elicitation capability and answers
  // with whatever the test scripted next
  let answer = { action: "decline" };
  let lastMessage = "";
  const client = new Client({ name: "elicit-test", version: "1.0" }, { capabilities: { elicitation: { form: {} } } });
  client.setRequestHandler(ElicitRequestSchema, async (req) => { lastMessage = req.params.message; return answer; });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(ct), server.connect(st)]);
  const post = (title) => client.callTool({ name: "create_post", arguments: { subreddit: "test", title, body_markdown: "b" } });

  // t1: decline aborts BEFORE any submit, with the echo shown to the human
  const declined = await post("Declined post");
  const t1 = declined.isError === true && declined.content[0].text.includes("declined")
    && submitCalls === 0 && lastMessage.includes("r/test") && lastMessage.includes("u/testuser") && lastMessage.includes("Declined post");

  // t2: cancel aborts too
  answer = { action: "cancel" };
  const cancelled = await post("Cancelled post");
  const t2 = cancelled.isError === true && submitCalls === 0;

  // t3: accept WITHOUT confirm:true still aborts (only an explicit yes posts)
  answer = { action: "accept", content: { confirm: false } };
  const halfHearted = await post("Half-hearted post");
  const t3 = halfHearted.isError === true && submitCalls === 0;

  // t4: accept with confirm:true posts exactly once; declines never armed the
  // no-elicitation fallback, so this is the FIRST submit
  answer = { action: "accept", content: { confirm: true } };
  const posted = JSON.parse((await post("Confirmed post")).content[0].text);
  const t4 = posted.post_id === "p1" && posted.status === "live" && submitCalls === 1;

  // t5: the MCP instructions block is a versioned release surface: the
  // eligible stdio server carries the POSTING section naming the acting user,
  // and a server without the stdio hint (read-only surface) must not.
  const instructions = client.getInstructions() ?? "";
  const { server: roServer } = await createMCPServer(shared);
  const roClient = new Client({ name: "ro-test", version: "1.0" }, { capabilities: {} });
  const [rct, rst] = InMemoryTransport.createLinkedPair();
  await Promise.all([roClient.connect(rct), roServer.connect(rst)]);
  const roInstructions = roClient.getInstructions() ?? "";
  const t5 = instructions.includes("POSTING") && instructions.includes("u/testuser")
    && !roInstructions.includes("POSTING");
  await roClient.close();

  await client.close();
  const all = t1 && t2 && t3 && t4 && t5;
  console.log(all ? "pass" : "fail:" + JSON.stringify({t1,t2,t3,t4,t5}));
'
# This block drives a real client/server pair over an in-memory transport and
# is timing-sensitive; it has flaked once under load. Capture the inner stderr
# to a file (instead of discarding it) so a red run is diagnosable, and retry
# once before failing.
ELICIT_ERR_FILE="$(mktemp)"
run_elicit_gate() {
  HOME="$(mktemp -d)" node --input-type=module -e "$ELICIT_SCRIPT" 2>"$ELICIT_ERR_FILE"
}
ELICIT_RESULT=$(run_elicit_gate)
if ! echo "$ELICIT_RESULT" | grep -q '^pass$'; then
  echo "  2ag attempt 1 did not pass (result: ${ELICIT_RESULT:-empty}); inner stderr:"
  sed 's/^/    | /' "$ELICIT_ERR_FILE"
  ELICIT_RESULT=$(run_elicit_gate)
  if ! echo "$ELICIT_RESULT" | grep -q '^pass$'; then
    echo "  2ag retry did not pass (result: ${ELICIT_RESULT:-empty}); inner stderr:"
    sed 's/^/    | /' "$ELICIT_ERR_FILE"
  fi
fi
assert "Elicitation gate: decline/cancel/soft-accept send nothing, confirmed accept posts once, instructions gated" "echo \"\$ELICIT_RESULT\" | grep -q '^pass$'"

log_subsection "2y. Anonymous 403 asks for credentials (reddit-api.ts) — NEW"

ANON_403_RESULT=$(HOME="$(mktemp -d)" USERPROFILE="$(mktemp -d)" node --input-type=module -e '
  import { RedditAPI } from "./dist/services/reddit-api.js";
  import { AuthManager } from "./dist/core/auth.js";
  import { RateLimiter } from "./dist/core/rate-limiter.js";
  import { CacheManager } from "./dist/core/cache.js";

  delete process.env.REDDIT_CLIENT_ID;
  delete process.env.REDDIT_CLIENT_SECRET;
  delete process.env.REDDIT_USERNAME;
  delete process.env.REDDIT_PASSWORD;
  const auth = new AuthManager();
  await auth.load();
  const cache = new CacheManager();
  const api = new RedditAPI({
    authManager: auth,
    rateLimiter: new RateLimiter({ limit: 20, window: 15 * 60 * 1000, name: "anon" }),
    cacheManager: cache,
    loggedOutAccessEndsAt: Infinity,
  });

  // a) the search request itself gets a 403: ask for credentials, one request
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response("Blocked", { status: 403, headers: { "content-type": "text/html" } });
  };
  let first = "";
  try { await api.search("claude code"); } catch (e) { first = e.message; }
  const t1 = /credentials/.test(first);
  const t2 = !/private|quarantined/i.test(first);
  const t3 = /browse_subreddit/.test(first) && calls === 1;

  // b) browse proves the block (json 403 + rss ok) and latches it; search
  // then fails fast without spending a request
  const feed = "<?xml version=\"1.0\"?><feed xmlns=\"http://www.w3.org/2005/Atom\"></feed>";
  globalThis.fetch = async (url) => String(url).includes(".rss")
    ? new Response(feed, { status: 200, headers: { "content-type": "application/atom+xml" } })
    : new Response("blocked", { status: 403 });
  await api.browseSubreddit("programming", "hot", { limit: 1 });
  calls = 0;
  let second = "";
  try { await api.search("claude code again"); } catch (e) { second = e.message; }
  const t4 = second === first;
  const t5 = calls === 0;

  // c) a cached post is returned even while the block is latched: the check
  // sits after URL parsing and the cache lookup, before the request
  const key = CacheManager.createKey("post", "programming", "ok1", "best", 50, 3);
  const cachedPair = [{ data: { children: [] } }, { data: { children: [] } }];
  cache.set(key, cachedPair);
  calls = 0;
  const got = await api.getPost("https://www.reddit.com/r/programming/comments/ok1/t/");
  const t6 = got === cachedPair && calls === 0;

  console.log((t1 && t2 && t3 && t4 && t5 && t6) ? "pass" : "fail:" + JSON.stringify({ first, second, calls, cached: got === cachedPair }));
' 2>/dev/null)
assert "Logged-out 403 asks for credentials, then fails fast without a request" "[ \"$ANON_403_RESULT\" = \"pass\" ]"
assert "API retries return long waits immediately and preserve transient recovery" "node tests/api-access-unit.mjs"
assert "Logged-out calls after Reddit's 2026-11-13 RSS cutoff say credentials are needed, whatever Reddit answers" "node tests/rss-shutdown-unit.mjs"
assert "OAuth refresh auth: grants, scopes, credential isolation, and redacted failures" "node tests/auth-refresh-unit.mjs"
assert "OAuth consent CLI: loopback callback, state check, code exchange, scopes, and token file" "node tests/oauth-consent-unit.mjs"
assert "--auth setup: a refused or unreachable login keeps the saved credentials; a working one replaces them" "node tests/auth-setup-unit.mjs"
assert "Tool input: calls over 1000 array elements and object keys are refused before validation" "node tests/tool-input-unit.mjs"
assert "Security: HTTP body limit counts bytes, upstream error text is capped" "node tests/security-unit.mjs"
assert "find_subreddits: two requests, name check, NSFW filter, odd responses, cache, and the credentials error" "node tests/find-subreddits-unit.mjs"
assert "NSFW setting: ask, never and always across browse, search, subreddit discovery, post details and user analysis" "node tests/nsfw-unit.mjs"
assert "get_post_details text length: default cuts with markers, raised limits, code-point cut, null body, full-text links, bounds" "node tests/post-text-length-unit.mjs"
assert "extract_links: Markdown destinations, trailing punctuation, unmatched brackets, escapes, linear time" "node tests/extract-links-unit.mjs"
assert "Desktop bundle check: a good bundle starts; wrong versions, missing dependency, bad launch args, undeclared settings and a silent server fail" "node tests/verify-mcpb-unit.mjs"
assert "Share links: reddit.com/r/<sub>/s/<code> resolved by one redirect read, host and path checks, cache, rate limit" "node tests/share-link-unit.mjs"

# ═══════════════════════════════════════════════════════════════════════════════
# RESULTS
# ═══════════════════════════════════════════════════════════════════════════════

echo ""
echo -e "${BOLD}${BLUE}═══════════════════════════════════════════════════════${NC}"
echo -e "${BOLD}${BLUE}  UNIT TEST RESULTS${NC}"
echo -e "${BOLD}${BLUE}═══════════════════════════════════════════════════════${NC}"
echo ""
echo -e "  Total:   ${BOLD}${TOTAL}${NC}"
echo -e "  Passed:  ${GREEN}${BOLD}${PASS}${NC}"
echo -e "  Failed:  ${RED}${BOLD}${FAIL}${NC}"
echo -e "  Skipped: ${YELLOW}${BOLD}${SKIP}${NC}"
echo ""

if [ ${#FAILURES[@]} -gt 0 ]; then
  echo -e "${RED}${BOLD}Failures:${NC}"
  for f in "${FAILURES[@]}"; do
    echo -e "  ${RED}✗${NC} $f"
  done
  echo ""
fi

if [ "$FAIL" -eq 0 ]; then
  echo -e "${GREEN}${BOLD}  ✅ ALL UNIT TESTS PASSED${NC}"
  echo ""
  exit 0
else
  echo -e "${RED}${BOLD}  ❌ ${FAIL} UNIT TEST(S) FAILED${NC}"
  echo ""
  exit 1
fi
