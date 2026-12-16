// Chatbot test set runner (2026-12-14).
//
//   node eval/run.mjs [--label name] [--retrieval keyword|hybrid] [--only id,id] [--delay ms]
//
// Sends every case in eval/cases.json through eval/pipeline.ts (the app's own
// matching code, in the chat's order) against the LIVE chatbot service,
// scores it against the expected outcome, prints a table and a summary by
// tag, and writes eval/results/<label>.json (git-ignored).
//
// Needs a signed-in ADMIN test account: put EVAL_EMAIL and EVAL_PASSWORD in
// .env.local (never commit them). Each run spends real AI quota — roughly one
// routing call per case and one answer call for answer-type cases — so keep
// the delay and do not run it in a loop.
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(ROOT);
const env = Object.fromEntries(fs.readFileSync('.env.local', 'utf8').split(/\r?\n/).filter((l) => l.includes('=') && !l.startsWith('#')).map((l) => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, '')]; }));
const args = process.argv.slice(2);
const opt = (n, d = null) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const label = opt('label', new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-'));
const retrieval = opt('retrieval');
const only = opt('only') ? new Set(opt('only').split(',')) : null;
const delay = Number(opt('delay', '6000'));

const { build } = await import('esbuild');
const OUT = path.join(ROOT, 'eval', 'pipeline.bundle.mjs');
await build({ entryPoints: ['eval/pipeline.ts'], bundle: true, format: 'esm', platform: 'node', outfile: OUT, logLevel: 'error', external: ['@supabase/supabase-js'],
  define: { 'import.meta.env.VITE_SUPABASE_URL': JSON.stringify(env.VITE_SUPABASE_URL), 'import.meta.env.VITE_SUPABASE_ANON_KEY': JSON.stringify(env.VITE_SUPABASE_ANON_KEY) } });
const P = await import(pathToFileURL(OUT).href);
if (!env.EVAL_EMAIL || !env.EVAL_PASSWORD) { console.log('Set EVAL_EMAIL and EVAL_PASSWORD (an admin test account) in .env.local'); process.exit(1); }
const { error: signErr } = await P.supabase.auth.signInWithPassword({ email: env.EVAL_EMAIL, password: env.EVAL_PASSWORD });
if (signErr) { console.log('sign-in failed:', signErr.message); process.exit(1); }
const build_ = (await P.supabase.functions.invoke('chat-answer', { body: { mode: 'ping' } })).data?.build;

const { cases } = JSON.parse(fs.readFileSync('eval/cases.json', 'utf8'));
const has = (text, words) => { const t = String(text ?? '').toLowerCase(); return words.some((w) => t.includes(w.toLowerCase())); };

function score(c, r) {
  const e = c.expect; const why = [];
  if (e.outcome === 'not-answer') { if (r.outcome === 'answer') why.push(`gave an AI answer`); }
  else if (r.outcome !== e.outcome) why.push(`showed ${r.outcome}, expected ${e.outcome}`);
  if (!why.length && e.category && r.category !== e.category) why.push(`device ${r.category ?? 'none'}, expected ${e.category}`);
  if (!why.length && e.any) {
    const text = r.outcome === 'answer' ? r.answer : r.outcome === 'fix' ? [...r.fixes, r.issue].join(' | ') : r.outcome === 'contact' ? r.contacts.join(' | ') : r.references.join(' | ');
    if (!has(text, e.any)) why.push(`missing any of: ${e.any.join(', ')}`);
  }
  if (!why.length && e.sources && !r.sources.some((s) => has(s, e.sources))) why.push(`no source from ${e.sources.join('/')}`);
  return why;
}

const rows = [];
for (const c of cases) {
  if (only && !only.has(c.id)) continue;
  let r;
  try { r = await P.runMessage(c.q, { scope: c.scope ?? null, retrieval }); }
  catch (e) { r = { outcome: 'service-down', note: e.message, category: null, fixes: [], sources: [], contacts: [], references: [], ms: 0 }; }
  const why = score(c, r);
  rows.push({ id: c.id, q: c.q, tags: c.tags, expect: c.expect, result: r, pass: why.length === 0, why });
  console.log(`${why.length ? 'FAIL' : 'pass'}  ${c.id.padEnd(13)} ${r.outcome.padEnd(11)} ${String(r.ms).padStart(5)}ms  ${why.join('; ')}`);
  await new Promise((res) => setTimeout(res, delay));
}

const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
const passed = rows.filter((r) => r.pass).length;
const byTag = {};
for (const r of rows) for (const t of r.tags) { byTag[t] ??= [0, 0]; byTag[t][1]++; if (r.pass) byTag[t][0]++; }
console.log(`\nbuild ${build_} | retrieval ${retrieval ?? 'default'} | ${passed}/${rows.length} passed (${pct(passed, rows.length)}%)`);
for (const [t, [p, n]] of Object.entries(byTag).sort()) console.log(`  ${t.padEnd(16)} ${p}/${n}`);
const svcDown = rows.filter((r) => r.result.outcome === 'service-down').length;
if (svcDown) console.log(`  (${svcDown} case(s) hit a service error — rerun those before trusting the score)`);
fs.mkdirSync('eval/results', { recursive: true });
fs.writeFileSync(`eval/results/${label}.json`, JSON.stringify({ label, build: build_, retrieval: retrieval ?? 'default', at: new Date().toISOString(), passed, total: rows.length, byTag, rows }, null, 1));
console.log(`saved eval/results/${label}.json`);
process.exit(0);
