// One-time (and safe to repeat) fill of the meaning vectors for every library
// passage — migration 061 + the edge 'embed-chunks' mode must be live.
//   node eval/backfill-embeddings.mjs
// Uses the EVAL_EMAIL admin test account from .env.local.
//
// The embedding model's CPU counts against the edge worker's per-request
// limit (WORKER_RESOURCE_LIMIT, HTTP 546). So: start with small batches,
// grow while calls succeed, halve on a limit hit, and repeat until nothing
// is missing. Raw fetch, not functions.invoke, so a 546 is readable.
import fs from 'fs';
import { createClient } from '@supabase/supabase-js';
const env = Object.fromEntries(fs.readFileSync('.env.local', 'utf8').split(/\r?\n/).filter((l) => l.includes('=') && !l.startsWith('#')).map((l) => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, '')]; }));
const sb = createClient(env.VITE_SUPABASE_URL, env.VITE_SUPABASE_ANON_KEY, { auth: { persistSession: false } });
const { data: auth, error: e0 } = await sb.auth.signInWithPassword({ email: env.EVAL_EMAIL, password: env.EVAL_PASSWORD });
if (e0) { console.log('sign-in failed:', e0.message); process.exit(1); }
let token = auth.session.access_token;

let limit = 4, budget = 1200, stalls = 0, hits = 0, total = 0;
const t0 = Date.now();
for (let i = 0; i < 2000; i++) {
  if (i % 200 === 199) token = (await sb.auth.refreshSession()).data.session?.access_token ?? token;
  const res = await fetch(`${env.VITE_SUPABASE_URL}/functions/v1/chat-answer`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: env.VITE_SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` },
    body: JSON.stringify({ mode: 'embed-chunks', limit, budget_ms: budget }),
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 546 || body.code === 'WORKER_RESOURCE_LIMIT') {
    hits++;
    limit = Math.max(1, Math.floor(limit / 2)); budget = Math.max(400, Math.floor(budget * 0.6));
    console.log(`  compute limit hit -> batch ${limit}, budget ${budget} ms`);
    if (hits > 30) { console.log('too many compute-limit hits — stopping'); process.exit(1); }
    continue;
  }
  if ([500, 502, 503, 504].includes(res.status) && !body.error) {
    // Temporary platform error: wait and try again.
    if (++hits > 30) { console.log('too many temporary errors — stopping'); process.exit(1); }
    console.log(`  temporary ${res.status} -> waiting 8 s`);
    await new Promise((r) => setTimeout(r, 8000));
    continue;
  }
  if (!res.ok || body.error) { console.log('stopped:', res.status, body.error ?? body.message ?? ''); process.exit(1); }
  total += body.embedded;
  if (i % 10 === 0 || !body.missing) console.log(`round ${i + 1}: +${body.embedded} (batch ${limit}, ${body.ms} ms) — ${body.missing} left, ${total} done in ${Math.round((Date.now() - t0) / 1000)} s`);
  if (!body.missing) break;
  stalls = body.embedded ? 0 : stalls + 1;
  if (stalls >= 3) { console.log('no progress in 3 rounds — stopping'); process.exit(1); }
  // Grow slowly while it stays well inside the budget.
  if (body.embedded === limit && body.ms < budget * 0.6 && limit < 20) limit++;
}
const { data: st } = await sb.rpc('semantic_index_status');
console.log('index status:', JSON.stringify(st?.[0]));
process.exit(0);
