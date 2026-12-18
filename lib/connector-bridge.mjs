#!/usr/bin/env node
// barnowl connector-bridge
// ------------------------------------------------------------------
// A stdio MCP server that transparently proxies ONE claude.ai connector
// (Gmail, Google Calendar, ...) to Anthropic's connector gateway, reusing
// the local Claude Code *interactive-login* OAuth token.
//
//   Codex (or any MCP client over stdio)
//        -> connector-bridge.mjs --server Gmail
//        -> https://mcp-proxy.anthropic.com/v1/mcp/<mcpsrv_id>   (Streamable HTTP)
//
// No Google OAuth client, no model inference: the gateway executes the
// connector, not an LLM. Contract mirrors github.com/domdomegg/call-mcp.
//
// AUTO-REFRESH: the stored access token is short-lived (hours). When it is
// spent (or the gateway answers 401) this bridge refreshes it the same way the
// Claude Code CLI does and writes the result back to the shared credential
// store, snapshotting the old store first (newest 5 kept under
// <config>/barnowl-connector-bridge/credentials-backup). The write-back is
// deliberate: the server rotates the refresh token, and a rotated token kept
// only in memory would break Claude Code's own next refresh. Race with Claude
// Code: last writer wins; the loser re-refreshes on next use.
//
// LIMITATIONS:
//   * Requires an INTERACTIVE Claude Code login token (scope user:mcp_servers).
//     A `claude setup-token` credential (CLAUDE_CODE_OAUTH_TOKEN) has no
//     connector scope and cannot be refreshed here — the gateway refuses it.
//   * Does not work from a cloud / sandbox Claude Code session.
//
// Usage:
//   node connector-bridge.mjs --list
//   node connector-bridge.mjs --test <Gmail|Google Calendar|mcpsrv_id>
//   node connector-bridge.mjs --server <Gmail|Google Calendar|mcpsrv_id>

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const API = process.env.TEST_ONLY_API_URL_OVERRIDE || 'https://api.anthropic.com';
const PROXY = process.env.TEST_ONLY_PROXY_URL_OVERRIDE || 'https://mcp-proxy.anthropic.com';
const DISCOVERY_BETA = 'mcp-servers-2025-12-04';
const CONNECTORS_SETTINGS_URL = 'https://claude.ai/customize/connectors';
const KC_SERVICE = 'Claude Code-credentials';
const TOKEN_URL = process.env.BARNOWL_CLAUDE_TOKEN_URL || 'https://platform.claude.com/v1/oauth/token';
const CLIENT_ID = process.env.BARNOWL_CLAUDE_CLIENT_ID || '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const SKEW_MS = 120_000;
const BACKUP_KEEP = 5;

function die(msg) { process.stderr.write(msg + '\n'); process.exit(1); }
function configDir() { return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'); }
function backupDir() { return path.join(configDir(), 'barnowl-connector-bridge', 'credentials-backup'); }

// --- credential store (keychain item under an account, or a file) -----------
function kcRead(account) {
  try {
    const args = ['find-generic-password', '-s', KC_SERVICE];
    if (account) args.push('-a', account);
    return execFileSync('security', [...args, '-w'], { encoding: 'utf8' });
  } catch { return null; }
}
function kcWrite(account, raw) {
  try {
    execFileSync('security',
      ['add-generic-password', '-U', '-s', KC_SERVICE, '-a', account, '-w', raw],
      { stdio: ['ignore', 'ignore', 'ignore'] });
    return true;
  } catch { return false; }
}

function parseBlob(raw) {
  try { const o = JSON.parse(raw).claudeAiOauth; return o?.accessToken ? o : null; } catch { return null; }
}

// Locate the store and return a credential descriptor. Prefers a non-expired
// item. Keychain can hold several items (e.g. a stale "unknown" account).
function locateCred() {
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) {
    return { source: 'env', accessToken: process.env.CLAUDE_CODE_OAUTH_TOKEN.trim() };
  }
  const now = Date.now();
  const candidates = [];
  if (process.platform === 'darwin') {
    const accts = [process.env.BARNOWL_CLAUDE_KEYCHAIN_ACCOUNT, os.userInfo().username, null].filter((a, i, arr) => arr.indexOf(a) === i);
    for (const a of accts) {
      const raw = kcRead(a);
      const o = raw && parseBlob(raw);
      if (o) candidates.push({ source: 'keychain', account: a ?? os.userInfo().username, raw, o });
    }
  }
  const file = path.join(configDir(), '.credentials.json');
  try { const raw = fs.readFileSync(file, 'utf8'); const o = parseBlob(raw); if (o) candidates.push({ source: 'file', file, raw, o }); } catch {}
  if (!candidates.length) die(`No Claude Code login (keychain "${KC_SERVICE}" / env CLAUDE_CODE_OAUTH_TOKEN / ${file}). Run: claude auth login`);
  // prefer a live one, else the one with the furthest expiry
  candidates.sort((x, y) => (Number(y.o?.expiresAt) || 0) - (Number(x.o?.expiresAt) || 0));
  const live = candidates.find(c => (Number(c.o?.expiresAt) || 0) - SKEW_MS > now);
  const c = live || candidates[0];
  return {
    source: c.source, account: c.account, file: c.file, raw: c.raw,
    accessToken: c.o.accessToken, refreshToken: c.o.refreshToken,
    expiresAt: Number(c.o.expiresAt) || 0,
    refreshTokenExpiresAt: Number(c.o.refreshTokenExpiresAt) || 0,
    scopes: c.o.scopes,
  };
}

function snapshot(raw) {
  if (!raw) return;
  try {
    const dir = backupDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const f = path.join(dir, `claude-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(f, raw, { mode: 0o600 });
    const kept = fs.readdirSync(dir).filter(n => n.startsWith('claude-') && n.endsWith('.json')).sort();
    for (const stale of kept.slice(0, Math.max(0, kept.length - BACKUP_KEEP))) {
      try { fs.unlinkSync(path.join(dir, stale)); } catch {}
    }
  } catch {}
}

async function refreshCred(cred) {
  if (cred.source === 'env') die('CLAUDE_CODE_OAUTH_TOKEN expired/invalid and has no refresh token — set a fresh one.');
  if (!cred.refreshToken) die('Claude Code login has no refresh token — run `claude auth login`.');
  if (cred.refreshTokenExpiresAt && cred.refreshTokenExpiresAt <= Date.now()) die('Claude Code refresh token expired — run `claude auth login`.');
  let res;
  try {
    res = await fetch(TOKEN_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token', refresh_token: cred.refreshToken, client_id: CLIENT_ID,
        ...(cred.scopes?.length ? { scope: cred.scopes.join(' ') } : {}),
      }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) { die(`token refresh unreachable: ${e.message}`); }
  if (res.status !== 200) { let d = ''; try { d = JSON.stringify(await res.json()).slice(0, 300); } catch {} die(`token refresh failed (${res.status}) ${d}`); }
  const data = await res.json().catch(() => null);
  if (!data?.access_token || !data?.expires_in) die('token refresh response missing access_token/expires_in');
  const next = {
    ...cred,
    accessToken: data.access_token,
    expiresAt: Date.now() + Number(data.expires_in) * 1000,
    refreshToken: data.refresh_token || cred.refreshToken,
    refreshTokenExpiresAt: data.refresh_token_expires_in ? Date.now() + Number(data.refresh_token_expires_in) * 1000 : cred.refreshTokenExpiresAt,
  };
  persist(next);
  process.stderr.write(`[bridge] refreshed Claude Code token${data.refresh_token && data.refresh_token !== cred.refreshToken ? ' (refresh token rotated)' : ''}\n`);
  return next;
}

// Merge refreshed fields back into the store, snapshotting the old contents.
function persist(next) {
  const readRaw = next.source === 'file' ? (() => { try { return fs.readFileSync(next.file, 'utf8'); } catch { return next.raw; } })()
    : kcRead(next.account) ?? next.raw;
  snapshot(readRaw);
  let blob = {}; try { blob = JSON.parse(readRaw); } catch {}
  if (!blob || typeof blob !== 'object' || Array.isArray(blob)) blob = {};
  blob.claudeAiOauth = {
    ...(blob.claudeAiOauth && typeof blob.claudeAiOauth === 'object' ? blob.claudeAiOauth : {}),
    accessToken: next.accessToken, expiresAt: next.expiresAt, refreshToken: next.refreshToken,
    ...(next.refreshTokenExpiresAt ? { refreshTokenExpiresAt: next.refreshTokenExpiresAt } : {}),
  };
  const raw = JSON.stringify(blob);
  const ok = next.source === 'file'
    ? (() => { try { fs.writeFileSync(next.file, raw, { mode: 0o600 }); return true; } catch { return false; } })()
    : kcWrite(next.account, raw);
  if (!ok) process.stderr.write('[bridge] WARNING: could not write refreshed token back to the store (it will be re-refreshed next run)\n');
}

// --- token provider (in-process cache + single-flight) ----------------------
let CRED = null, inflight = null;
async function getToken(force = false) {
  const now = Date.now();
  if (!force && CRED && CRED.expiresAt - SKEW_MS > now) return CRED.accessToken;
  // re-read the store: Claude Code may have refreshed it already
  const fresh = locateCred();
  if (!force && fresh.expiresAt - SKEW_MS > now) { CRED = fresh; return CRED.accessToken; }
  if (fresh.source === 'env') { CRED = fresh; return CRED.accessToken; } // can't refresh env token
  if (!inflight) inflight = (async () => { CRED = await refreshCred(fresh); return CRED; })().finally(() => { inflight = null; });
  await inflight;
  return CRED.accessToken;
}

// --- discovery: GET /v1/mcp_servers ----------------------------------------
async function listServers() {
  const token = await getToken();
  let res = await fetch(`${API}/v1/mcp_servers?limit=1000`, {
    headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': DISCOVERY_BETA, 'anthropic-version': '2023-06-01' },
  });
  if (res.status === 401) {
    const t = await getToken(true);
    res = await fetch(`${API}/v1/mcp_servers?limit=1000`, {
      headers: { Authorization: `Bearer ${t}`, 'anthropic-beta': DISCOVERY_BETA, 'anthropic-version': '2023-06-01' },
    });
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) die(`Failed to list MCP servers: ${body?.error?.message ?? `HTTP ${res.status}`}`);
  return (body?.data ?? []).map(s => ({ id: s.id, display_name: s.display_name || s.id }));
}

function resolveServer(servers, ref) {
  const byId = servers.find(s => s.id === ref); if (byId) return byId;
  const low = ref.toLowerCase();
  const exact = servers.filter(s => (s.display_name || '').toLowerCase() === low); if (exact.length === 1) return exact[0];
  const pfx = servers.filter(s => (s.display_name || '').toLowerCase().startsWith(low));
  if (pfx.length === 1) return pfx[0];
  if (pfx.length > 1) die(`"${ref}" is ambiguous: ${pfx.map(s => s.display_name).join(', ')}`);
  die(`No connector matches "${ref}". Available: ${servers.map(s => s.display_name).join(', ')}`);
}

// --- proxy transport: POST /v1/mcp/{id}, client-supplied session id ---------
function parseBody(ct, raw) {
  if ((ct || '').includes('event-stream')) {
    return raw.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).filter(Boolean)
      .map(s => { try { return JSON.parse(s); } catch { return null; } }).filter(Boolean);
  }
  try { return [JSON.parse(raw)]; } catch { return []; }
}

async function postOnce(url, sessionId, msg, token) {
  return fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'X-Mcp-Client-Session-Id': sessionId },
    body: JSON.stringify(msg),
  });
}

async function forward(url, sessionId, msg) {
  const isRequest = 'id' in msg && 'method' in msg;
  let res;
  try {
    res = await postOnce(url, sessionId, msg, await getToken());
    if (res.status === 401) res = await postOnce(url, sessionId, msg, await getToken(true));
  } catch (e) {
    if (isRequest) return [{ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: e.message } }];
    process.stderr.write(`[bridge] notif send failed: ${e.message}\n`); return [];
  }
  const ct = res.headers.get('content-type') || '';
  const raw = await res.text();
  if (!res.ok) {
    let code, m = raw;
    try { const b = JSON.parse(raw); code = b?.error?.details?.error_code; m = b?.error?.message ?? raw; } catch {}
    if (typeof code === 'string' && code.startsWith('mcp_unauthorized')) m = `connector needs re-authorization — open ${CONNECTORS_SETTINGS_URL} . (${m})`;
    if (isRequest) return [{ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: `gateway HTTP ${res.status}`, data: String(m).slice(0, 500) } }];
    process.stderr.write(`[bridge] notif HTTP ${res.status}: ${String(m).slice(0, 200)}\n`); return [];
  }
  if (!isRequest || raw.trim() === '') return [];
  return parseBody(ct, raw);
}

async function runTest(ref) {
  const chosen = resolveServer(await listServers(), ref);
  const url = `${PROXY}/v1/mcp/${chosen.id}`;
  const sessionId = randomUUID();
  const rpc = async (method, params, notif) => {
    const msg = { jsonrpc: '2.0', method }; if (!notif) msg.id = 1; if (params !== undefined) msg.params = params;
    return (await forward(url, sessionId, msg))[0];
  };
  console.log(`connector: ${chosen.display_name} (${chosen.id})`);
  const ini = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'barnowl-bridge-test', version: '0' } });
  console.log('INIT:', !!ini?.result, '| server:', JSON.stringify(ini?.result?.serverInfo), ini?.error ? '| error: ' + JSON.stringify(ini.error).slice(0, 160) : '');
  if (!ini?.result) return;
  await rpc('notifications/initialized', undefined, true);
  const tools = ((await rpc('tools/list', {}))?.result?.tools || []).map(t => t.name);
  console.log('TOOLS:', tools.join(', '));
  const st = tools.find(t => /search/i.test(t) && /thread|event/i.test(t)) || tools.find(t => /search|list/i.test(t));
  if (!st) { console.log('(no search/list tool to exercise)'); return; }
  console.log('calling:', st);
  for (const a of [{ query: 'newer_than:14d', pageSize: 3 }, { pageSize: 3 }, { maxResults: 3 }, {}]) {
    const res = await rpc('tools/call', { name: st, arguments: a });
    if (!res) continue;
    if (res.error) { console.log('  args', JSON.stringify(a), '-> rpc error', JSON.stringify(res.error).slice(0, 140)); continue; }
    const r = res.result || {};
    const txt = (r.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
    if (r.isError) { console.log('  args', JSON.stringify(a), '-> tool error:', txt.slice(0, 140)); continue; }
    let p; try { p = JSON.parse(txt); } catch {}
    const items = p?.threads || p?.events || p?.items || p?.data || [];
    console.log('  CALL OK (zero inference). items returned:', Array.isArray(items) ? items.length : `(non-array, bytes ${txt.length})`);
    break;
  }
}

async function runServer(ref) {
  const chosen = resolveServer(await listServers(), ref);
  const url = `${PROXY}/v1/mcp/${chosen.id}`;
  const sessionId = randomUUID();
  process.stderr.write(`[bridge] ${chosen.display_name} (${chosen.id}) -> ${url}\n`);
  const out = (m) => process.stdout.write(JSON.stringify(m) + '\n');
  const rl = readline.createInterface({ input: process.stdin });
  for await (const line of rl) {
    const t = line.trim(); if (!t) continue;
    let msg; try { msg = JSON.parse(t); } catch { continue; }
    for (const rep of await forward(url, sessionId, msg)) out(rep);
  }
}

const args = process.argv.slice(2);
const valOf = (name) => { const i = args.indexOf(name); return i >= 0 ? (args[i + 1] ?? true) : null; };
if (args.includes('--list')) {
  process.stdout.write(JSON.stringify(await listServers(), null, 2) + '\n');
} else if (args.includes('--test')) {
  const ref = valOf('--test'); if (ref === true || !ref) die('usage: --test <Gmail|Google Calendar|mcpsrv_id>');
  await runTest(ref);
} else {
  const i = args.indexOf('--server');
  const ref = i >= 0 ? args[i + 1] : (args[0] && !args[0].startsWith('--') ? args[0] : null);
  if (!ref) die('usage: connector-bridge.mjs --server <Gmail|Google Calendar|mcpsrv_id> | --list | --test <server>');
  await runServer(ref);
}
