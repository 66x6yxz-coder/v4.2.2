#!/usr/bin/env node
/*
 * nsl-solve.mjs — NSLSolver Cloudflare-challenge solve for ONE sticky exit.
 *
 * usage:
 *   node nsl-solve.mjs <sid>            e.g.  node nsl-solve.mjs bot1
 *   node nsl-solve.mjs <fullProxyUrl>   e.g.  node nsl-solve.mjs "http://user:pass@rst.geekproxy.net:8989"
 *
 * <sid> is the sticky-session WORD — the SAME word that sits between
 * "-session-" and "-time-" in your proxies.txt line. The clearance NSL
 * returns is bound to the exit IP that <sid> currently resolves to, so the
 * bot MUST dial through a line with the same word.
 *
 * Writes nsl-session.json NEXT TO THIS FILE (fully portable — no absolute
 * paths, works from any drive/dir on Windows and Linux).
 * Cost: $0.001 per successful solve; failures are not charged.
 */
import fs from 'node:fs';
import https from 'node:https';
import { fileURLToPath } from 'node:url';

// ---- your geekproxy package (edit here if your creds change) --------------
const PROXY_USER_PREFIX = 'gtp1b133687-package-standard-country-de-mode-fast-session-';
const PROXY_PASS = '8a6255b8';
const PROXY_HOST = 'rst.geekproxy.net';
const HTTP_PORT = 8989;                     // NSL needs the HTTP port — its solver chokes on SOCKS5
const TIME_WORD = 'time-120';
// ----------------------------------------------------------------------------
const NSL_KEY = process.env.NSL_KEY || 'nsl_rLcnO4h1Sw_0qHBdkIZl1OJgcZHYQoG8';
const TARGET_URL = 'https://gota.io/camlan/';
const SITE_KEY = '0x4AAAAAAADnPIDROrmt1Wwj'; // gota.io's real zone turnstile key (from the 2026-12-26 netlog)

const OUT = new URL('./nsl-session.json', import.meta.url);

const arg = process.argv[2];
if (!arg) {
  console.log('usage: node nsl-solve.mjs <sid>   (e.g. node nsl-solve.mjs bot1)');
  console.log('       node nsl-solve.mjs "<full http proxy url>"');
  process.exit(1);
}
const isFullUrl = arg.includes('://');
const sid = isFullUrl ? (arg.match(/-session-([^-]+)(?:-time-\d+)?[:@]/)?.[1] || 'custom') : arg;
const proxyUrl = isFullUrl ? arg
  : `http://${PROXY_USER_PREFIX}${arg}-${TIME_WORD}:${PROXY_PASS}@${PROXY_HOST}:${HTTP_PORT}`;

console.log(`[solve] sid=${sid}`);
console.log(`[solve] proxy=${proxyUrl.replace(/\/\/.*@/, '//<creds>@')}`);
console.log(`[solve] target=${TARGET_URL} (NSL docs: up to 120s, keep the timeout >= 120s)`);

const t0 = Date.now();
const body = JSON.stringify({ type: 'challenge', url: TARGET_URL, proxy: proxyUrl, site_key: SITE_KEY });

const req = https.request({
  hostname: 'api.nslsolver.com', port: 443, path: '/solve', method: 'POST',
  headers: { 'X-API-Key': NSL_KEY, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
  timeout: 130000,
}, (res) => {
  let b = '';
  res.on('data', (d) => (b += d));
  res.on('end', () => {
    const secs = Math.round((Date.now() - t0) / 1000);
    console.log(`[solve] HTTP ${res.statusCode} in ${secs}s`);
    let j = null;
    try { j = JSON.parse(b); } catch { console.log(b.slice(0, 600)); process.exit(1); }
    if (res.statusCode !== 200 || !j.success || !j.cookies || !j.cookies.cf_clearance) {
      console.log(`[solve] FAILED: ${JSON.stringify(j).slice(0, 400)}`);
      console.log('[solve] not charged (NSL bills only successful solves). Fix the error and retry.');
      process.exit(1);
    }
    const out = { ...j, sid, proxy: proxyUrl.replace(/\/\/.*@/, '//<redacted>@'), solvedAt: new Date().toISOString() };
    fs.writeFileSync(fileURLToPath(OUT), JSON.stringify(out, null, 2));
    console.log(`[solve] OK — cost $${j.cost}`);
    console.log(`[solve] UA (replay EXACTLY this): ${j.user_agent}`);
    console.log(`[solve] cf_clearance: ${j.cookies.cf_clearance.slice(0, 48)}… (${j.cookies.cf_clearance.length} chars)`);
    console.log(`[solve] saved → ${fileURLToPath(OUT)}`);
    console.log(`[solve] NEXT: keep the SAME sid in proxies.txt, wire it (nsl-wire.mjs), warm (tools/boot-warm.js), join.`);
    process.exit(0);
  });
});
req.on('error', (e) => { console.log(`[solve] network error: ${e.message}`); process.exit(1); });
req.on('timeout', () => { req.destroy(new Error('NSL api timeout after 130s (docs allow up to 120s)')); });
req.write(body);
req.end();
