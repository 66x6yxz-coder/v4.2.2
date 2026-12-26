#!/usr/bin/env node
'use strict';
/*
 * tools/auto-warm.js — v4.2.0: warm EVERY exit in the pool automatically.
 * v4.2.2: exit-CLASS gate before the NSL spend (see the class note below).
 *
 * What the user asked for: "does it take all proxies and do the warming thing
 * dynamically for each proxy, automatically, when I run node server.js?"
 *
 * This is the orchestrator server.js calls before the bots dial. Per exit
 * (pool = config.json `proxies` + proxies.txt, session-aware dedup, same
 * order the BotManager uses):
 *
 *   1. cookie jar check — a FRESH cf_clearance record for this exit?
 *   1b. v4.2.2 exit-CLASS gate (solvable, no fresh cookie): resolve the exit's
 *      real IP + org/asn via ip-api (through the SOCKS port) BEFORE paying
 *      NSL. BUSINESS-CARRIER / HOSTING / proxy-flagged exits get their solve
 *      + warm SKIPPED — the 2026-12-26 A/B proved the game server silently
 *      drops their joins and blocklists the IP, so a solve on them is $0.001
 *      burned. NOT a pool cap: bots still dial every proxies.txt line; the
 *      gate only refuses to SPEND on a class that cannot join. --class-off
 *      disables it.
 *   2. no fresh record + geekproxy-shaped line → NSL solve (~$0.001, billed
 *      only on success) through the gateway's HTTP port 8989, resolve the
 *      real exit IP (ip-api through the SOCKS port), wire the clearance
 *      into the jar (scripts/nsl-wire.mjs).
 *   3. boot-warm through the exit (tools/boot-warm.js — page + assets +
 *      servers list + RTDB socket, ~150KB): this is the replay that earns
 *      the exit its trust mark.
 *   4. remember the warm in tools/.auto-warm.json — exits warmed <45 min
 *      ago WITH a still-fresh cookie are skipped on the next boot (no
 *      re-solve, no re-replay). --force overrides.
 *
 * Usage:
 *   node tools/auto-warm.js                # whole pool
 *   node tools/auto-warm.js --only 0,3,5   # specific pool indices
 *   node tools/auto-warm.js --force        # re-warm even fresh exits
 *   node tools/auto-warm.js --at-once 4    # parallel boot-warms (default 3)
 *   node tools/auto-warm.js --solve-off    # never call NSL (jar-only mode)
 *
 * Exit code 0 = every exit is either warm, skipped-fresh, or degraded-but-
 * alive; 1 = at least one exit could not be warmed (no cookie and no solve).
 */
require('../lib/impers-cache');

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const readline = require('readline');

const ROOT = path.join(__dirname, '..');
const { parseProxy } = require('../lib/manager');
const { keyOf, shortKey } = require('../lib/exits');
const cookies = require('../lib/cookies');

const STATE_FILE = path.join(__dirname, '.auto-warm.json');
const WARM_FRESH_MS = 45 * 60 * 1000; // matches the measured warm duration (>=47 min)
const GEE_HTTP_PORT = 8989;           // geekproxy: NSL needs the HTTP port, not SOCKS
const { classBad, verdict: classVerdict } = require('./ip-quality'); // v4.2.2 gate

const t0 = Date.now();
const say = (s) => console.log(`[auto-warm +${((Date.now() - t0) / 1000).toFixed(1)}s] ${s}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randInt = ([lo, hi]) => lo + Math.floor(Math.random() * (hi - lo + 1));

// randomized pacing (v4.2.1, user request: "connect each one by one or
// randomly, still fast, but not obviously rhythmic"). Defaults: 1.5–6 s
// between NSL solves, 0–5 s before each boot-warm replay. Override in
// config.json: { "warmSolveGapMs": [1500,6000], "warmJitterMs": [0,5000] }
function warmCfg() {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')) || {}; } catch { return {}; }
}
const SOLVE_GAP = warmCfg().warmSolveGapMs || [1500, 6000];
const WARM_JITTER = warmCfg().warmJitterMs || [0, 5000];

function flag(name, dflt) {
  const a = process.argv.find((x) => x.startsWith(`--${name}`));
  if (!a) return dflt;
  const eq = a.indexOf('=');
  if (eq > 0) return a.slice(eq + 1);
  const nxt = process.argv[process.argv.indexOf(a) + 1];
  return (nxt && !nxt.startsWith('--')) ? nxt : dflt;
}
const has = (name) => process.argv.some((x) => x === `--${name}` || x.startsWith(`--${name}=`));

function loadState() { try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {}; } catch { return {}; } }
function saveState(s) { try { fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2)); } catch { /* best effort */ } }

// ---- pool: config.json `proxies` + proxies.txt, session-aware (keyOf) ------
function loadPool() {
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')) || {}; } catch { /* no config.json */ }
  const raws = [];
  const push = (line) => { line = String(line || '').trim(); if (line && !line.startsWith('#') && !line.startsWith('//')) raws.push(line); };
  (Array.isArray(cfg.proxies) ? cfg.proxies : []).forEach(push);
  const file = cfg.proxiesFile === '' ? '' : (cfg.proxiesFile != null ? String(cfg.proxiesFile) : 'proxies.txt');
  if (file) {
    const abs = path.isAbsolute(file) ? file : path.join(ROOT, file);
    try { String(fs.readFileSync(abs, 'utf8')).split(/\r?\n/).forEach(push); } catch { /* no file */ }
  }
  const pool = [];
  const seen = new Set();
  for (const raw of raws) {
    const p = parseProxy(raw);
    if (!p || !p.host || !p.port) continue;
    const k = keyOf(p);
    if (seen.has(k)) continue; // config.json wins over a txt duplicate
    seen.add(k);
    pool.push({ raw, parsed: p, key: k });
  }
  return pool;
}

// ---- one child process, output lines prefixed with the exit's short key ----
function run(script, args, tag, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const pump = (stream, isErr) => {
      readline.createInterface({ input: stream }).on('line', (line) => {
        out += line + '\n';
        console.log(`${isErr ? '!' : ''}${tag} ${line}`);
      });
    };
    pump(child.stdout, false);
    pump(child.stderr, true);
    const killer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } }, timeoutMs);
    child.on('exit', (code, sig) => { clearTimeout(killer); resolve({ code: sig ? 1 : code, out }); });
    child.on('error', (e) => { clearTimeout(killer); resolve({ code: 1, out: out + String(e.message) }); });
  });
}

// ---- real exit IP + org/asn behind this sticky session (ip-api via the
// SOCKS port). Returns the full geo record (status,query,countryCode,city,
// isp,org,as,mobile,proxy,hosting) or null when the tunnel is silent. ----
const GEO_FIELDS = 'status,query,countryCode,city,isp,org,as,mobile,proxy,hosting';
function exitGeoVia(p) {
  const { spawnSync } = require('child_process');
  const kinds = p.protocol === 'http' ? ['http'] : ['socks5h', 'http'];
  for (const kind of kinds) {
    const args = ['-s', '-S', '--max-time', '12', '--proxy', `${kind}://${p.host}:${p.port}`];
    if (p.username) args.splice(2, 0, '--proxy-user', `${p.username}:${p.password || ''}`);
    args.push(`http://ip-api.com/json/?fields=${GEO_FIELDS}`);
    let out = '';
    try {
      const r = spawnSync('curl', args, { encoding: 'utf8', timeout: 16000 });
      out = (r.stdout || '') + (r.stderr || '');
      if (r.error) continue;
    } catch { continue; }
    const i = out.indexOf('{');
    if (i < 0) continue;
    try {
      const g = JSON.parse(out.slice(i));
      if (g && g.status === 'success' && g.query) return g;
    } catch { /* next kind */ }
  }
  return null;
}

// ---- can NSL solve this line? (geekproxy shape: session word in the user) --
function sidOf(p) {
  const m = /-session-([^-]+?)(?:-time-\d+)?$/.exec(String(p.username || ''));
  return m ? m[1] : null;
}
function solvable(p) {
  return Boolean(sidOf(p) && (/geekproxy/i.test(String(p.host)) || /-session-/.test(String(p.username || ''))));
}

async function main() {
  const pool = loadPool();
  if (!pool.length) { console.log('[auto-warm] proxy pool is EMPTY — nothing to warm (fill config.json proxies and/or proxies.txt)'); process.exit(0); }

  const only = flag('only', null);
  let chosen = pool;
  if (only) {
    const idx = new Set(String(only).split(',').map((s) => parseInt(s.trim(), 10)).filter(Number.isFinite));
    chosen = pool.filter((_, i) => idx.has(i));
  }
  const force = has('force');
  const solveOff = has('solve-off');
  const classOff = has('class-off'); // v4.2.2: spend-gate bypass (pool is NEVER capped)
  const atOnce = Math.max(1, parseInt(String(flag('at-once', 3)), 10) || 3);
  const state = loadState();

  console.log(`[auto-warm] pool: ${pool.length} exit(s)${only ? ` — only [${only}]` : ''} · fresh window ${Math.round(WARM_FRESH_MS / 60000)} min · boot-warm concurrency ${atOnce}${solveOff ? ' · NSL solving OFF' : ''}`);
  for (let i = 0; i < pool.length; i++) {
    const p = pool[i].parsed;
    console.log(`  [${i}] ${shortKey(pool[i].key)}  ${p.protocol}://${p.host}:${p.port}  ${solvable(p) ? 'solvable' : 'NOT geekproxy-shaped (no auto-solve)'}`);
  }
  // v4.2.1: say what this boot will COST before it spends it — a cold 29-exit
  // pool is 29 solves (~$0.03) and the user's balance ran dry mid-boot once
  const willSolve = solveOff ? 0 : chosen.filter((e) => !cookies.forProxy(e.parsed)).length;
  if (willSolve) {
    console.log(`[auto-warm] this boot needs ~${willSolve} NSL solve(s) ≈ $${(willSolve * 0.001).toFixed(3)} (billed only on success; top up at nslsolver.com when the balance runs low) — pacing: random ${SOLVE_GAP[0] / 1000}-${SOLVE_GAP[1] / 1000}s between solves, ${WARM_JITTER[0] / 1000}-${WARM_JITTER[1] / 1000}s warm-start jitter`);
  } else if (chosen.length) {
    console.log(`[auto-warm] no solves needed this boot — every chosen exit has a fresh cf_clearance (state + jar carry over)`);
  }

  const results = [];
  let solvesDone = 0;
  // ---- phase 1: NSL solve + wire, SEQUENTIAL (one nsl-session.json),
  // with a random gap between solves so the solve stream has no rhythm ----
  for (const entry of chosen) {
    const tag = shortKey(entry.key);
    const jar = cookies.forProxy(entry.parsed);
    const st = state[entry.key];
    const warmFresh = st && st.ok && (Date.now() - (st.at || 0)) < WARM_FRESH_MS;
    if (jar && warmFresh && !force) {
      say(`${tag} SKIP — boot-warmed ${Math.round((Date.now() - st.at) / 60000)} min ago and cf_clearance still fresh`);
      results.push({ ...entry, verdict: 'skipped-fresh', exitIp: st.exitIp || (jar.exitIp || null) });
      continue;
    }
    if (jar) {
      say(`${tag} cookie jar has a fresh cf_clearance (${Math.round(jar.ageMs / 1000)}s old) — no solve needed`);
      results.push({ ...entry, verdict: 'jar', exitIp: jar.exitIp || null });
      continue;
    }
    if (solveOff) {
      say(`${tag} NO fresh cf_clearance and solving is OFF — this exit will dial cold`);
      results.push({ ...entry, verdict: 'no-cookie' });
      continue;
    }
    if (!solvable(entry.parsed)) {
      say(`${tag} NO fresh cf_clearance and the line has no -session-<word> (NSL cannot solve it) — warm it manually: node tools/warm.js --proxy <i>`);
      results.push({ ...entry, verdict: 'no-cookie' });
      continue;
    }
    const p = entry.parsed;
    // ---- v4.2.2 exit-CLASS gate: know the exit BEFORE paying NSL. The
    // 2026-12-26 09:39/09:55 A/B (same code, same server, same minute):
    // BUSINESS-CARRIER exit → join silently dropped + IP blocklisted;
    // clean residential exit → "alive" 315ms after the join. Class is the
    // wall; don't spend $0.001 + a burn on a class that cannot join.
    const geo = await exitGeoVia(p);
    if (geo) {
      say(`${tag} exit ${geo.query} — ${String(geo.isp || '?').slice(0, 40)} · ${classVerdict(geo)}`);
      if (!classOff && classBad(geo)) {
        say(`${tag} CLASS GATE: solve + warm SKIPPED (no NSL money spent — the join from this class gets silently dropped, then the IP is blocklisted). This is NOT a pool cap: bots still dial this line; drop it from proxies.txt or wait out the sticky rotation if you want clean joins. (--class-off disables the gate)`);
        results.push({ ...entry, verdict: 'class-rejected', exitIp: geo.query });
        continue;
      }
    } else {
      say(`${tag} exit IP: unknown (ip-api silent through the tunnel — continuing, no class verdict)`);
    }
    const httpUrl = `http://${encodeURIComponent(p.username)}:${encodeURIComponent(p.password || '')}@${p.host}:${p.protocol === 'http' ? p.port : GEE_HTTP_PORT}`;
    say(`${tag} solving cf_clearance through ${httpUrl.replace(/\/\/.*@/, '//<creds>@')} (NSL, up to 130s, $0.001 on success) …`);
    const solve = await run(path.join(ROOT, 'scripts', 'nsl-solve.mjs'), [httpUrl], tag, 150000);
    if (solve.code !== 0 || !/cf_clearance/.test(solve.out)) {
      say(`${tag} solve FAILED (not charged) — exit dials cold this boot`);
      results.push({ ...entry, verdict: 'solve-failed' });
      continue;
    }
    const ip = geo ? geo.query : null;
    say(`${tag} exit IP: ${ip || 'unknown (wiring without it)'}`);
    const wire = await run(path.join(ROOT, 'scripts', 'nsl-wire.mjs'), [entry.raw, ip || 'unknown', '280'], tag, 30000);
    if (wire.code !== 0) {
      say(`${tag} WIRE failed — exit dials cold this boot`);
      results.push({ ...entry, verdict: 'solve-failed' });
      continue;
    }
    results.push({ ...entry, verdict: 'solved', exitIp: ip });
    solvesDone++;
    // random human-ish gap before the NEXT solve (not after the last one)
    if (solvesDone < chosen.filter((e) => !cookies.forProxy(e.parsed) && solvable(e.parsed)).length) {
      const gap = randInt(SOLVE_GAP);
      say(`${tag} solved — waiting ${gap}ms before the next solve (random pacing)`);
      await sleep(gap);
    }
  }

  // ---- phase 2: boot-warm replay, small parallel batches --------------------
  const toWarm = results.filter((r) => r.verdict === 'jar' || r.verdict === 'solved');
  let cursor = 0;
  async function warmOne(r) {
    // v4.2.1: random start offset per replay — 3 lanes no longer fire their
    // page GETs in the same millisecond window
    const jitter = randInt(WARM_JITTER);
    if (jitter) { await sleep(jitter); }
    const tag = shortKey(r.key);
    say(`${tag} boot-warm through the exit (page + assets + servers + RTDB, ~150KB) …`);
    const w = await run(path.join(ROOT, 'tools', 'boot-warm.js'), ['--proxy', r.raw], tag, 240000);
    const degraded = /DEGRADED|NEVER CLEARED/.test(w.out);
    const ok = w.code === 0;
    say(`${tag} boot-warm ${ok ? (degraded ? 'DEGRADED (page challenged; servers+RTDB still replayed)' : 'OK — exit is warm, bots may dial') : 'FAILED'}`);
    r.verdict = ok ? (degraded ? 'degraded' : 'warm') : 'warm-failed';
    return ok;
  }
  async function batch() {
    while (cursor < toWarm.length) {
      const r = toWarm[cursor++];
      await warmOne(r);
    }
  }
  const lanes = Math.min(atOnce, toWarm.length);
  if (toWarm.length) await Promise.all(Array.from({ length: lanes }, () => batch()));

  // ---- persist + report ------------------------------------------------------
  for (const r of results) {
    if (r.verdict === 'warm' || r.verdict === 'degraded' || r.verdict === 'skipped-fresh') {
      state[r.key] = { at: Date.now(), ok: r.verdict !== 'degraded', exitIp: r.exitIp || null };
    } else {
      delete state[r.key];
    }
  }
  saveState(state);

  const tally = {};
  for (const r of results) tally[r.verdict] = (tally[r.verdict] || 0) + 1;
  console.log('');
  console.log(`[auto-warm] verdict: ${results.map((r) => `${shortKey(r.key)}=${r.verdict}`).join(' · ')}`);
  console.log(`[auto-warm] tally: ${Object.entries(tally).map(([k, v]) => `${v} ${k}`).join(' · ')} — done in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  const failed = results.some((r) => r.verdict === 'no-cookie' || r.verdict === 'solve-failed' || r.verdict === 'warm-failed');
  const rejected = results.filter((r) => r.verdict === 'class-rejected');
  if (rejected.length) {
    console.log(`[auto-warm] ${rejected.length} exit(s) class-rejected (business/hosting/proxy-flagged — joins from that class get dropped). Replace their proxies.txt lines or wait for the sticky rotation. The bot pool itself is unchanged.`);
  }
  if (failed) {
    console.log('[auto-warm] at least one exit is NOT warm — bots on it will likely ghost after 7c. Re-run: node tools/auto-warm.js --force');
    process.exit(1);
  }
  process.exit(0);
}

main().catch((e) => { console.error(`[auto-warm] error: ${e.message}`); process.exit(1); });
