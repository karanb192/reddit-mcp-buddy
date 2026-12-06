#!/usr/bin/env node
// Starts the built Desktop Extension the way Claude Desktop does: unpacked in an empty folder,
// with nothing from the repo around it. A bundle missing its dependencies fails here, not on a
// user's machine. Usage: node scripts/verify-mcpb.mjs [path/to/reddit-mcp-buddy.mcpb]
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const bundle = resolve(process.argv[2] || 'reddit-mcp-buddy.mcpb');
const expected = JSON.parse(readFileSync('package.json', 'utf8')).version;
const dir = mkdtempSync(join(tmpdir(), 'mcpb-verify-'));
const home = mkdtempSync(join(tmpdir(), 'mcpb-home-'));
// No REDDIT_* variables and an empty HOME, so nothing from this machine's setup is read.
const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home };
const timeoutMs = Number(process.env.VERIFY_MCPB_TIMEOUT_MS) || 20000;

function fail(message) {
  console.error(`❌ ${message}`);
  process.exitCode = 1;
}

try {
  execFileSync('unzip', ['-q', bundle, '-d', dir]);
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  if (manifest.version !== expected) throw new Error(`manifest.json says ${manifest.version}, package.json says ${expected}`);

  let cli;
  try {
    cli = execFileSync(process.execPath, [join(dir, 'dist', 'cli.js'), '--version'], { cwd: home, env, encoding: 'utf8', timeout: timeoutMs });
  } catch (error) {
    if (error.code === 'ETIMEDOUT') throw new Error(`cli.js --version gave no answer in ${timeoutMs / 1000} s`);
    throw error;
  }
  if (cli.trim() !== `Reddit MCP Buddy v${expected}`) throw new Error(`cli.js --version printed "${cli.trim()}", expected "Reddit MCP Buddy v${expected}"`);

  // Launch it the way Claude Desktop does: the manifest's own command, arguments and environment.
  // A setting takes its declared default, or stays empty as when the user leaves it blank. A placeholder
  // naming a setting the manifest does not declare is a broken manifest.
  const config = manifest.server.mcp_config;
  const settings = manifest.user_config || {};
  const fill = value => value.replaceAll('${__dirname}', dir).replace(/\$\{user_config\.([^}]+)\}/g, (_, key) => {
    if (!Object.hasOwn(settings, key)) throw new Error(`manifest.json uses \${user_config.${key}}, which user_config does not declare`);
    return settings[key].default === undefined ? '' : String(settings[key].default);
  });
  const command = config.command === 'node' ? process.execPath : config.command;
  const args = (config.args || []).map(fill);
  const serverEnv = { ...env, ...Object.fromEntries(Object.entries(config.env || {}).map(([k, v]) => [k, fill(v)])) };

  const replies = await new Promise((done, reject) => {
    const child = spawn(command, args, { cwd: home, env: serverEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    const got = new Map();
    let buffer = '';
    let stderr = '';
    const send = m => child.stdin.write(JSON.stringify(m) + '\n');
    const stop = (error) => { clearTimeout(timer); child.kill(); error ? reject(error) : done(got); };
    const timer = setTimeout(() => stop(new Error(`no answer in ${timeoutMs / 1000} s. stderr:\n${stderr}`)), timeoutMs);
    child.stderr.on('data', d => { stderr += d; });
    child.stdout.on('data', d => {
      buffer += d;
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.id === undefined) continue;
        got.set(msg.id, msg);
        // The client speaks again only after the server has answered initialize.
        if (msg.id === 1) {
          if (!msg.result) return stop(new Error(`initialize failed: ${line}`));
          send({ jsonrpc: '2.0', method: 'notifications/initialized' });
          send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
        }
        if (msg.id === 2) stop();
      }
    });
    child.on('error', error => stop(new Error(`could not start ${command}: ${error.message}`)));
    child.on('exit', code => {
      if (!got.has(2)) stop(new Error(`server exited (${code}) before answering. stderr:\n${stderr}`));
    });
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'verify-mcpb', version: '0' } } });
  });

  const server = replies.get(1).result?.serverInfo;
  if (server?.version !== expected) throw new Error(`initialize reported ${JSON.stringify(server)}, expected version ${expected}`);
  const tools = (replies.get(2).result?.tools || []).map(t => t.name);
  if (!tools.includes('get_post_details')) throw new Error(`tools/list returned ${JSON.stringify(tools)}`);
  console.log(`✅ ${bundle} starts on its own: v${expected}, ${tools.length} tools`);
} catch (error) {
  fail(error.message);
} finally {
  rmSync(dir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
}
