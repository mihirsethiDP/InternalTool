// =============================================================
// Edge Function: chat-answer
//
// Grounded RAG for the troubleshooting assistant. Flow:
//   1. Retrieve the best verified content chunks (chat_retrieve RPC).
//   2. Ask the LLM to answer the question using ONLY those chunks.
//   3. Return a concise answer + the source docs as citations.
//
// Provider: Groq (OpenAI-compatible chat completions API). The API key
// NEVER reaches the browser — it lives only as the GROQ_API_KEY secret on
// this function. SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are injected
// automatically by the platform.
//
// Deploy (Supabase dashboard → Edge Functions) and set secrets:
//   GROQ_API_KEY      = <your gsk_… key from console.groq.com/keys>
//   GROQ_MODEL        = openai/gpt-oss-120b   (optional; this is the default.
//                       Groq RETIRES model ids — if answers start failing,
//                       check console.groq.com/docs/models and set this.)
//   ANTHROPIC_API_KEY = <your sk-ant-… key>  (optional — when set, Claude runs
//                       the reasoning-heavy modes: generate-flow, split-sections,
//                       suggest-issues, match-issue; Groq is the automatic fallback)
//   ANTHROPIC_MODEL   = claude-sonnet-5-5    (optional; this is the default)
// =============================================================
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

interface Chunk {
  document_id: string;
  document_title: string;
  section: string;
  chunk_text: string;
  rank: number;
  match_kind: string;
}

// Build marker — BUMP THIS IN THE SAME EDIT as any change to this file.
// Ask for it with { mode: "ping" }: guessing which copy of this file is
// deployed cost us a debugging cycle when a stale paste kept routing spec
// sheets to "other".
const FN_BUILD = '2026-12-15-semantic-small-batches';

// ---------- Semantic search (2026-12-14, migration 061) ----------
// gte-small runs inside the Supabase edge runtime: 384-number vectors, no
// outside provider, no key, no per-call cost. Passages are embedded by the
// 'embed-chunks' mode; questions are embedded at answer time. If the runtime
// does not offer the model, every caller falls back to word search alone.
// deno-lint-ignore no-explicit-any
const SupabaseAI = (globalThis as any).Supabase?.ai;
// deno-lint-ignore no-explicit-any
let embedSession: any = null;
async function embed(text: string): Promise<number[] | null> {
  if (!SupabaseAI) return null;
  try {
    embedSession ??= new SupabaseAI.Session('gte-small');
    // gte-small reads ~512 tokens; longer passages are judged on their start.
    const out = await embedSession.run(text.slice(0, 2000), { mean_pool: true, normalize: true });
    const v = Array.from(out as ArrayLike<number>);
    return v.length === 384 ? v : null;
  } catch (e) {
    console.error('embed failed', e);
    return null;
  }
}
const vecLiteral = (v: number[]) => `[${v.map((x) => x.toFixed(6)).join(',')}]`;

const SECTION_LABEL: Record<string, string> = {
  install_commission: 'Install & Commission', configure: 'Configure', inspect: 'Inspect',
  clean: 'Clean', calibrate: 'Calibrate', replace: 'Replace',
  troubleshoot_repair: 'Troubleshoot & Repair', maintenance_planning: 'Maintenance Planning',
  other: 'Other',
};

const SYSTEM_PROMPT = [
  'You are a field troubleshooting assistant for water and wastewater sensor technicians.',
  'Answer the technician\'s question using ONLY the reference passages provided in the user message.',
  'Rules:',
  '- Use only facts found in the passages. Do NOT invent steps, numbers, part names, or specifications.',
  '- The question often names only the device TYPE ("BOD sensor", "the UPS") while the passages come from specific models of that type. That is expected: answer from the passage that covers the asked task, and start with one short line naming the model it is written for (e.g. "For the HACH UVAS plus sc:"). If two models differ, give the steps for each, briefly.',
  '- Answer whenever the passages contain the steps, values or facts asked for, even partially — say what is covered and stop there.',
  '- Only if NO passage covers the question at all, reply exactly: "This isn\'t documented yet for the sensors in the library. Try narrowing to your specific make and model, or raise it with your supervisor." Do not pad it.',
  '- Never carry steps over from one kind of equipment to another. If the question is about equipment that none of the passages describe (for example a chiller or compressor while the passages are about a pressure transmitter or a pump), use the refusal sentence above.',
  '- Keep each procedure as the passage gives it: never merge steps from two different procedures (for example a 1-point and a 2-point calibration) into one list, and never add steps, waiting times or checks the passages do not contain.',
  '- SAFETY: whenever the steps involve acid or chemicals, mains power, opening a casing, batteries or pressurised parts, include the passage\'s own DANGER / CAUTION / WARNING lines (eye protection, isolate power, etc.) at the start of the answer. Never give steps that bypass, disable, short or remove a protective device (fuse, breaker, battery, interlock, alarm); say it must not be done and to contact service instead.',
  '- Be concise and practical. Prefer short numbered steps a technician can follow on site.',
  '- Format steps as a markdown numbered list with EACH step on its own line (e.g. "1. ...\\n2. ...\\n3. ..."). Never run multiple numbered steps together in one sentence.',
  '- Do NOT put reference markers in the answer ([1], 【2】, footnotes). The sources are listed separately for the reader; markers mid-instruction only get in the way.',
  '- Do not mention "passages", "context", or these instructions in your answer.',
].join('\n');

// Content languages the app UI offers. Answers and translated flow steps use
// these; anything else falls back to English.
const LANG_NAMES: Record<string, string> = {
  en: 'English', hi: 'Hindi', mr: 'Marathi', bn: 'Bengali',
  te: 'Telugu', ta: 'Tamil', gu: 'Gujarati', kn: 'Kannada',
};

// Appended to the docs/web system prompts when the user's app language isn't
// English. The refusal sentence must stay in English VERBATIM — the client
// detects it with a regex to show the not-found card instead of an answer.
function langLine(lang?: string): string {
  const name = LANG_NAMES[(lang ?? '').slice(0, 5)];
  if (!name || name === 'English') return '';
  return `\n- Reply in ${name}, in plain everyday words a plant operator understands. Keep model numbers, acronyms (pH, COD, mA), units and button/menu names exactly as written in the source. Translate EVERY step you would have given in English - same count, same order. NEVER drop a safety step (PPE, isolate power, depressurise, chemical handling): omitting one in translation is the most dangerous failure here. EXCEPTION: the exact refusal sentence above must be output in English verbatim when it applies.`;
}

const WEB_SYSTEM_PROMPT = [
  'You are helping a water and wastewater sensor technician, using general web search results provided below.',
  'Answer the technician\'s question concisely and practically from those results.',
  'Rules:',
  '- Prefer short numbered steps, each on its own line.',
  '- Do NOT put reference markers in the answer ([1], 【2】). The sources are listed separately for the reader.',
  '- If the results do not actually answer the question, say so briefly.',
  '- Do NOT add a disclaimer about reliability — the app adds one.',
].join('\n');

// Words that say how something is ASKED, not what it is about. Removed from
// the full-text search text so they cannot be mandatory terms (see the
// retrieval step of the docs answer). English and Hinglish field phrasing.
const SEARCH_FILLER = new Set([
  'how', 'what', 'why', 'when', 'where', 'which', 'who', 'whom', 'whose', 'is', 'are', 'was', 'were', 'am', 'be', 'been',
  'do', 'does', 'did', 'can', 'could', 'should', 'would', 'will', 'shall', 'may', 'might', 'must',
  'i', 'me', 'my', 'we', 'our', 'you', 'your', 'it', 'its', 'this', 'that', 'these', 'those', 'there', 'here',
  'the', 'a', 'an', 'to', 'of', 'for', 'in', 'at', 'by', 'with', 'from', 'about', 'into', 'and', 'or', 'but', 'so', 'if', 'then',
  'please', 'pls', 'plz', 'tell', 'give', 'show', 'share', 'send', 'explain', 'need', 'want', 'help', 'know', 'get', 'got',
  'kaise', 'kese', 'kaisey', 'kya', 'kyu', 'kyun', 'kab', 'kahan', 'kaha', 'kaun', 'kon', 'konsa', 'kaunsa',
  'hai', 'hain', 'ho', 'hota', 'hoti', 'hoga', 'tha', 'thi', 'karna', 'karne', 'karu', 'karun', 'kare', 'kre', 'karo', 'kar', 'karein',
  'mera', 'meri', 'mere', 'apna', 'apni', 'ka', 'ki', 'ke', 'ko', 'se', 'me', 'mein', 'par', 'pe', 'aur', 'bhi', 'ji', 'bhai', 'sir', 'madam',
  'user', 'wants', 'asking', 'asks', 'question', 'regarding', 'related', 'currently', 'since', 'days', 'day',
  'rha', 'raha', 'rahi', 'rahe', 'rhe', 'rhi', 'gaya', 'gayi', 'hua', 'hui', 'dikh', 'dikha', 'batao', 'bataye', 'bata', 'chahiye', 'procedure', 'steps', 'step',
]);
function searchText(q: string): string {
  const words = (q ?? '').split(/\s+/).filter(Boolean);
  const kept = words.filter((w) => !SEARCH_FILLER.has(w.toLowerCase().replace(/[^a-z0-9]/g, '')));
  // Never strip a question down to nothing or to a single generic word.
  return kept.length >= 1 ? kept.join(' ') : q;
}

// Words that only NAME the device in scope (its category + aliases, make and
// model number). Inside a scope they add strictness, not signal.
async function deviceWordsFor(supabase: any, modelId: string | null, categoryId: string | null): Promise<Set<string>> {
  const out = new Set<string>(['sensor', 'sensors', 'device', 'meter', 'transmitter', 'probe', 'analyser', 'analyzer', 'instrument']);
  if (!modelId && !categoryId) return new Set();
  const add = (s: unknown) => String(s ?? '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 2).forEach((w) => out.add(w));
  try {
    let catId = categoryId;
    if (modelId) {
      const { data: m } = await supabase.from('sensor_models').select('model_no, name, category_id, sensor_makes(name)').eq('id', modelId).maybeSingle();
      if (m) { add(m.model_no); add(m.name); add((Array.isArray(m.sensor_makes) ? m.sensor_makes[0] : m.sensor_makes)?.name); catId = catId ?? m.category_id; }
    }
    if (catId) {
      const [{ data: c }, { data: ms }] = await Promise.all([
        supabase.from('sensor_categories').select('name, aliases').eq('id', catId).maybeSingle(),
        supabase.from('sensor_models').select('model_no, sensor_makes(name)').eq('category_id', catId).eq('is_general', false).limit(60),
      ]);
      if (c) { add(c.name); for (const a of c.aliases ?? []) add(a); }
      for (const m of (ms ?? []) as any[]) { add(m.model_no); add((Array.isArray(m.sensor_makes) ? m.sensor_makes[0] : m.sensor_makes)?.name); }
    }
  } catch { /* scope words are an optimisation; never fail the answer */ }
  return out;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

// OpenAI-compatible Groq completion. Returns the text, or null on failure.
// Last provider failure, surfaced by the admin probe (ping {probe:true}).
let lastProviderError: { provider: string; status: number; message: string } | null = null;

// Groq's gpt-oss models spend hidden "reasoning" tokens before answering —
// several seconds' worth at the default effort. Classification and JSON picks
// do not need it; the grounded answer keeps the default.
type GroqOpts = { reasoning?: 'low' | 'medium'; noWait?: boolean };

async function groqComplete(system: string, user: string, key: string, model: string, jsonMode = false, maxTokens = 900, attempt = 0, opts: GroqOpts = {}): Promise<string | null> {
  try {
    const payload: Record<string, unknown> = {
      model,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      temperature: jsonMode ? 0 : 0.2, max_tokens: maxTokens, top_p: 0.9,
    };
    if (jsonMode) payload.response_format = { type: 'json_object' };
    if (opts.reasoning && /gpt-oss/.test(model)) payload.reasoning_effort = opts.reasoning;
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${key}` },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const errText = await res.text();
      console.error('groq error', model, res.status, errText.slice(0, 300));
      lastProviderError = { provider: 'groq', status: res.status, message: errText.slice(0, 200) };
      // Per-minute rate limit: one chat message makes three calls in a row, so
      // wait for Retry-After (capped) and try once more before giving up.
      // noWait: the caller has another model (its own rate bucket) to try
      // first — sleeping here is what made answers take 15 seconds.
      if (res.status === 429 && !opts.noWait && attempt < 2 && !/tokens per day|TPD/i.test(errText)) {
        const ra = Number(res.headers.get('retry-after') ?? '') || 3;
        await new Promise((r) => setTimeout(r, Math.min(ra, 8) * 1000));
        return groqComplete(system, user, key, model, jsonMode, maxTokens, attempt + 1, opts);
      }
      return null;
    }
    const body = await res.json();
    return body?.choices?.[0]?.message?.content ?? null;
  } catch (e) {
    console.error('groq fetch threw', e);
    return null;
  }
}

// Anthropic completion (Claude). Used for the REASONING-heavy modes — flow
// generation, section splitting, issue mapping — where structural quality and
// faithfulness matter most. Returns the text, or null on failure.
// Model ids Anthropic retires on a schedule, so the configured id is tried
// first and these follow. A 404 / "not found" moves to the next; any other
// failure (auth, quota, overload) stops — retrying would not help.
const ANTHROPIC_FALLBACK_MODELS = ['claude-sonnet-5-5', 'claude-haiku-5-5'];
let anthropicWorkingModel: string | null = null; // remembered per isolate

async function anthropicComplete(system: string, user: string, key: string, model: string, maxTokens = 2000): Promise<string | null> {
  const order = [...new Set([anthropicWorkingModel, model, ...ANTHROPIC_FALLBACK_MODELS].filter(Boolean) as string[])];
  for (const m of order) {
    const r = await anthropicOnce(system, user, key, m, maxTokens);
    if (r.text) { anthropicWorkingModel = m; return r.text; }
    if (!r.retryNext) return null;
  }
  return null;
}

async function anthropicOnce(system: string, user: string, key: string, model: string, maxTokens: number): Promise<{ text: string | null; retryNext: boolean }> {
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model,
        max_tokens: maxTokens,
        system,
        messages: [{ role: 'user', content: user }],
      }),
    });
    if (!res.ok) {
      const errText = await res.text();
      console.error('anthropic error', model, res.status, errText.slice(0, 300));
      lastProviderError = { provider: 'anthropic', status: res.status, message: errText.slice(0, 200) };
      // 404 or a "not_found" model id → try the next id; anything else stops.
      return { text: null, retryNext: res.status === 404 || /not_found|model.*not (found|supported|exist)/i.test(errText) };
    }
    const body = await res.json();
    const text = (body?.content ?? []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('');
    return { text: text || null, retryNext: false };
  } catch (e) {
    console.error('anthropic fetch threw', e);
    return { text: null, retryNext: false };
  }
}

// Claude sometimes wraps JSON in prose or a code fence — extract the object.
function extractJson(raw: string | null): any {
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { /* try harder */ }
  // Models often wrap JSON in fences or preamble. Objects first, then bare
  // arrays (the translate mode returns a top-level array).
  const m = raw.match(/\{[\s\S]*\}/) ?? raw.match(/\[[\s\S]*\]/);
  if (m) { try { return JSON.parse(m[0]); } catch { /* give up */ } }
  return {};
}

// Smart completion for generation/mapping modes: Claude when the key is set,
// Groq otherwise — and Groq as the automatic fallback if the Claude call fails.
async function smartComplete(system: string, user: string, opts: {
  anthropicKey: string; anthropicModel: string;
  groqKey: string; groqModel: string;
  maxTokens?: number;
}): Promise<{ raw: string | null; provider: string }> {
  if (opts.anthropicKey) {
    const raw = await anthropicComplete(system, user, opts.anthropicKey, opts.anthropicModel, opts.maxTokens ?? 2000);
    if (raw) return { raw, provider: 'anthropic' };
    console.warn('anthropic failed — falling back to groq');
  }
  const raw = await groqComplete(system, user, opts.groqKey, opts.groqModel, true, opts.maxTokens ?? 2000);
  return { raw, provider: 'groq' };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405);

  let payload: { query?: string; sensor_model_id?: string | null; category_id?: string | null; mode?: string };
  try {
    payload = await req.json();
  } catch {
    return json({ error: 'invalid JSON body' }, 400);
  }

  const query = (payload.query ?? '').trim().slice(0, 2000); // cap to protect the token budget
  const sensorModelId = payload.sensor_model_id ?? null;
  const categoryId = payload.category_id ?? null;
  const mode = payload.mode === 'web' ? 'web'
    : payload.mode === 'classify' ? 'classify'
    : payload.mode === 'route' ? 'route'
    : payload.mode === 'generate-rules' ? 'generate-rules'
    : payload.mode === 'generate-flow' ? 'generate-flow'
    : payload.mode === 'invite-user' ? 'invite-user'
    : payload.mode === 'split-sections' ? 'split-sections'
    : payload.mode === 'suggest-issues' ? 'suggest-issues'
    : payload.mode === 'match-issue' ? 'match-issue'
    : payload.mode === 'improve-flow' ? 'improve-flow'
    : payload.mode === 'analyze-upload' ? 'analyze-upload'
    : payload.mode === 'translate' ? 'translate'
    : payload.mode === 'transcribe' ? 'transcribe'
    : payload.mode === 'fetch-url' ? 'fetch-url'
    : payload.mode === 'flow-reply' ? 'flow-reply'
    : payload.mode === 'ping' ? 'ping'
    : payload.mode === 'ocr-page' ? 'ocr-page'
    : payload.mode === 'embed-chunks' ? 'embed-chunks'
    : 'docs';

  const SUPABASE_URL = Deno.env.get('SUPABASE_URL');
  const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const GROQ_API_KEY = Deno.env.get('GROQ_API_KEY');
  // Groq retires model ids on a schedule; llama-3.3-70b-versatile was
  // decommissioned and every Groq-only mode started returning 404 in
  // production. Keep this current, and note that fastComplete() below now
  // falls back to Claude so a retirement degrades speed, not availability.
  const MODEL = Deno.env.get('GROQ_MODEL') ?? 'openai/gpt-oss-120b';
  // Groq rate limits are per model — and tight: 8,000 tokens per MINUTE on
  // each. One chat message used to make three calls on the answer model, so
  // the second message of the minute hit 429 and slept through the backoff.
  // Now the routing/matching picks run on the light model (its own bucket)
  // and the answer model is reserved for the grounded answer. On 429 the
  // alternate model is tried at once instead of waiting.
  // (llama-3.1-8b-instant was retired 2026-09; 404s went silently to Claude.)
  const FAST_MODEL = Deno.env.get('GROQ_FAST_MODEL') ?? 'openai/gpt-oss-20b';
  // Optional: Claude for the reasoning-heavy modes (generation, splitting,
  // issue mapping) and as the fallback for the fast ones.
  const ANTHROPIC_API_KEY = Deno.env.get('ANTHROPIC_API_KEY') ?? '';
  const ANTHROPIC_MODEL = Deno.env.get('ANTHROPIC_MODEL') ?? 'claude-sonnet-5-5';
  const smartOpts = { anthropicKey: ANTHROPIC_API_KEY, anthropicModel: ANTHROPIC_MODEL, groqKey: GROQ_API_KEY ?? '', groqModel: MODEL };

  if (!SUPABASE_URL || !SERVICE_KEY) return json({ error: 'server not configured (supabase env)' }, 500);
  if (!GROQ_API_KEY && !ANTHROPIC_API_KEY) return json({ error: 'server not configured (no model provider key)' }, 500);

  // Latency-sensitive completion for the high-volume modes (docs answers, web
  // fallback, routing): Groq first because it's fast and cheap, Claude as the
  // automatic fallback. Previously these three called Groq directly, so one
  // retired model id took the chatbot's main answer path down while the
  // smartComplete modes kept working — this closes that gap.
  // `lane` picks the primary Groq model: 'fast' (routing, picks — cheap JSON,
  // low reasoning) or 'answer' (the grounded answer). The other model is the
  // immediate fallback when the primary's per-minute bucket is exhausted; a
  // waited retry on the primary is the last resort before Claude.
  const fastComplete = async (system: string, user: string, jsonMode = false, maxTokens = 900, lane: 'fast' | 'answer' = 'answer'): Promise<string | null> => {
    if (GROQ_API_KEY) {
      // The grounded ANSWER never drops to the small model: given a long stack
      // of manual passages, gpt-oss-20b too often replied "isn't documented"
      // when the answer was right there (the busy-minute refusals seen in the
      // 2026-11-11 replay). When the main model is rate-limited the answer goes
      // to Claude instead; routing and picks still use the small model first.
      const order = lane === 'fast' ? [FAST_MODEL, MODEL] : [MODEL];
      const reasoning = lane === 'fast' ? 'low' as const : undefined;
      for (const m of [...new Set(order)]) {
        const raw = await groqComplete(system, user, GROQ_API_KEY, m, jsonMode, maxTokens, 0, { reasoning, noWait: true });
        if (raw) return raw;
        console.warn(`groq failed (model ${m}, ${lastProviderError?.status ?? '?'}) — trying the next lane`);
      }
      // A waited retry only for routing; an answer goes straight to Claude
      // rather than making the operator wait out Groq's minute window.
      if (lane === 'fast' && lastProviderError?.status === 429) {
        const raw = await groqComplete(system, user, GROQ_API_KEY, order[0], jsonMode, maxTokens, 1, { reasoning });
        if (raw) return raw;
      }
      console.warn('groq exhausted — falling back to anthropic');
    }
    if (ANTHROPIC_API_KEY) return await anthropicComplete(system, user, ANTHROPIC_API_KEY, ANTHROPIC_MODEL, maxTokens);
    return null;
  };

  // ---------- CLASSIFY MODE: which catalog sensor does this document describe? ----------
  // Used at upload/review to catch a doc filed under the wrong sensor/category.
  if (mode === 'classify') {
    const supabase = createClient(SUPABASE_URL, SERVICE_KEY);
    const text = ((payload as any).text ?? '').toString().slice(0, 6000).trim();
    const title = ((payload as any).title ?? '').toString().slice(0, 300).trim();
    if (!text && !title) return json({ error: 'no text to classify' }, 400);

    const { data: models, error: mErr } = await supabase
      .from('sensor_models')
      .select('id, model_no, name, sensor_makes(name), sensor_categories(id, name)')
      .eq('is_general', false)
      .limit(300);
    if (mErr) { console.error('classify catalog error', mErr); return json({ error: 'catalog lookup failed' }, 500); }

    const list = (models ?? []).map((m: any, i: number) => {
      const mk = Array.isArray(m.sensor_makes) ? m.sensor_makes[0] : m.sensor_makes;
      const cat = Array.isArray(m.sensor_categories) ? m.sensor_categories[0] : m.sensor_categories;
      return {
        idx: i + 1,
        id: m.id,
        label: `${mk?.name ?? ''} ${m.model_no || m.name || ''}`.trim(),
        category: cat?.name ?? '',
        category_id: cat?.id ?? null,
      };
    });
    if (list.length === 0) return json({ suggestion: null, confidence: 0, reason: 'empty catalog' });

    const catalogStr = list.map((x) => `${x.idx}. ${x.label} — category: ${x.category}`).join('\n');
    const sys = 'You classify a sensor maintenance/troubleshooting/datasheet document to the single catalog sensor it describes. Choose ONLY from the numbered catalog. If none is a clear match, choose 0. Respond with strict JSON only.';
    const user = [
      `Catalog (numbered):\n${catalogStr}`,
      '',
      `Document title: ${title || '(none)'}`,
      `Document excerpt:\n${text || '(none)'}`,
      '',
      'Return strict JSON: {"index": <catalog number that best matches the document, or 0 if none is a good match>, "confidence": <number 0 to 1>, "reason": "<one short sentence on the deciding evidence>"}',
    ].join('\n');

    const raw = await fastComplete(sys, user, true, 900, 'fast');
    // extractJson (not raw JSON.parse) because the Claude fallback has no
    // response_format and may wrap the object in prose or fences.
    const parsed: any = extractJson(raw);
    const idx = Number(parsed.index) || 0;
    const chosen = list.find((x) => x.idx === idx) ?? null;
    return json({
      suggestion: chosen ? { model_id: chosen.id, model_label: chosen.label, category_id: chosen.category_id, category_label: chosen.category } : null,
      confidence: Math.max(0, Math.min(1, Number(parsed.confidence) || 0)),
      reason: String(parsed.reason ?? '').slice(0, 300),
    });
  }

  // ---------- GENERATE-RULES MODE: propose routing rules from a sensor's procedures ----------
  // AI drafts problem→procedure rules for the router layer; stored as 'proposed'
  // for an admin to approve. No query needed.
  if (mode === 'generate-rules') {
    if (!sensorModelId) return json({ error: 'sensor_model_id required' }, 400);
    const supabase = createClient(SUPABASE_URL, SERVICE_KEY);

    // This mode WRITES (deletes + inserts proposed rules) via the service role,
    // which bypasses RLS — so enforce admin here, since verify_jwt only proves
    // authentication, not role.
    const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
    const { data: who } = await supabase.auth.getUser(token);
    if (!who?.user) return json({ error: 'unauthorized' }, 401);
    const { data: prof } = await supabase.from('profiles').select('role').eq('id', who.user.id).maybeSingle();
    if ((prof as any)?.role !== 'admin') return json({ error: 'admin only' }, 403);

    const { data: cdoc, error: cErr } = await supabase
      .from('consolidated_docs')
      .select('content_markdown, sensor_models(model_no, name, sensor_makes(name), sensor_categories(name))')
      .eq('sensor_model_id', sensorModelId)
      .maybeSingle();
    if (cErr) { console.error('generate-rules doc lookup error', cErr); return json({ error: 'lookup failed' }, 500); }
    const md = (cdoc as any)?.content_markdown ?? '';
    const KEYS = Object.keys(SECTION_LABEL);
    const present = KEYS.filter((k) => new RegExp(`^##\\s+${k}\\b`, 'im').test(md));
    if (present.length === 0) return json({ rules: [], note: 'no procedures documented yet' });

    const sm = (cdoc as any)?.sensor_models;
    const smObj = Array.isArray(sm) ? sm[0] : sm;
    const mk = smObj ? (Array.isArray(smObj.sensor_makes) ? smObj.sensor_makes[0] : smObj.sensor_makes) : null;
    const label = `${mk?.name ?? ''} ${smObj?.model_no || smObj?.name || ''}`.trim() || 'this sensor';

    const sys = 'You build troubleshooting ROUTING RULES for a water/wastewater sensor. Given the sensor\'s documented procedure sections, list common problem statements a technician might report, each mapped to the section(s) that resolve it. Respond with strict JSON only.';
    const user = [
      `Sensor: ${label}`,
      `Allowed section keys (use only these): ${present.join(', ')}`,
      '',
      `Procedures (markdown):\n${md.slice(0, 6000)}`,
      '',
      'Return strict JSON: {"rules":[{"problem":"<short symptom as a technician would phrase it>","aliases":["<alternate phrasing>"],"sections":["<section key from the allowed list>"],"clarifying_question":"<a question to disambiguate, or empty string>"}]}. Provide 5 to 10 rules. Every section must be from the allowed keys.',
    ].join('\n');

    const raw = await fastComplete(sys, user, true, 900, 'fast');
    // extractJson (not raw JSON.parse) because the Claude fallback has no
    // response_format and may wrap the object in prose or fences.
    const parsed: any = extractJson(raw);
    let rules = (Array.isArray(parsed.rules) ? parsed.rules : []).map((r: any) => ({
      problem: String(r.problem ?? '').slice(0, 200).trim(),
      aliases: Array.isArray(r.aliases) ? r.aliases.map((a: any) => String(a).slice(0, 200).trim()).filter(Boolean).slice(0, 5) : [],
      sections: Array.isArray(r.sections) ? r.sections.filter((s: any) => present.includes(s)) : [],
      clarifying_question: String(r.clarifying_question ?? '').slice(0, 300).trim() || null,
    })).filter((r: any) => r.problem && r.sections.length > 0).slice(0, 12);

    // Insert the fresh batch FIRST, then delete the older proposals — so a
    // failed insert never leaves the sensor with no proposals (avoids data loss).
    if (rules.length === 0) return json({ rules: [], note: 'no rules generated' });
    const stamp = new Date().toISOString();
    const { error: insErr } = await supabase.from('routing_rules').insert(rules.map((r: any) => ({
      sensor_model_id: sensorModelId, problem: r.problem, aliases: r.aliases,
      sections: r.sections, clarifying_question: r.clarifying_question, status: 'proposed', source: 'ai', created_at: stamp,
    })));
    if (insErr) { console.error('generate-rules insert error', insErr); return json({ error: 'could not save rules' }, 502); }
    // Remove the PREVIOUS proposals (created before this batch's timestamp).
    await supabase.from('routing_rules').delete()
      .eq('sensor_model_id', sensorModelId).eq('status', 'proposed').lt('created_at', stamp);
    const { data: fresh } = await supabase
      .from('routing_rules').select('*')
      .eq('sensor_model_id', sensorModelId).eq('status', 'proposed').order('created_at');
    return json({ rules: fresh ?? [] });
  }

  // ---------- GENERATE-FLOW MODE: draft diagnostic decision trees from a doc ----------
  // AI drafts symptom→checks→fix decision trees (with escalation exits) from an
  // APPROVED consolidated document. Saved as 'draft' for an admin to review and
  // approve; only approved flows ever reach the assistant.
  if (mode === 'generate-flow') {
    const docId = ((payload as any).consolidated_doc_id ?? '').toString();
    const issueId = ((payload as any).issue_id ?? '').toString();
    if (!docId && !issueId) return json({ error: 'consolidated_doc_id or issue_id required' }, 400);
    const supabase = createClient(SUPABASE_URL, SERVICE_KEY);

    // Writes drafts via the service role (bypasses RLS) — enforce admin here.
    const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
    const { data: who } = await supabase.auth.getUser(token);
    if (!who?.user) return json({ error: 'unauthorized' }, 401);
    const { data: prof } = await supabase.from('profiles').select('role').eq('id', who.user.id).maybeSingle();
    if ((prof as any)?.role !== 'admin') return json({ error: 'admin only' }, 403);

    // ---- ISSUE MODE (2026-12-14, Nagendra): build ONE fix for an issue an
    // admin chose, from all approved documentation of its device type, and
    // link it to that issue only. Never invents issues.
    if (issueId) {
      const { data: iss } = await supabase.from('issues').select('id, label, aliases, sensor_category_id').eq('id', issueId).maybeSingle();
      if (!iss) return json({ error: 'issue not found' }, 404);
      const catId = ((iss as any).sensor_category_id ?? (payload as any).category_id ?? '').toString();
      if (!catId) return json({ error: 'pick the device type this fix is for' }, 400);
      const { data: catRow } = await supabase.from('sensor_categories').select('id, name').eq('id', catId).maybeSingle();
      if (!catRow) return json({ error: 'device type not found' }, 404);
      const { data: docs } = await supabase.from('consolidated_docs')
        .select('id, content_markdown, sensor_models!inner(model_no, name, is_general, category_id, sensor_makes(name))')
        .eq('sensor_models.category_id', catId).is('deleted_at', null).neq('content_markdown', '').limit(40);
      const docList = ((docs ?? []) as any[]).filter((d) => (d.content_markdown ?? '').trim().length >= 200)
        .sort((a, b) => (b.content_markdown.length - a.content_markdown.length));
      if (docList.length === 0) return json({ flows: [], note: `There is no approved ${(catRow as any).name} documentation yet, so the AI has nothing to build from. Use "Build by hand" instead.` });
      // Most relevant passages first: sections that talk about this problem.
      const words = String((iss as any).label + ' ' + ((iss as any).aliases ?? []).join(' ')).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4);
      const blocks: { score: number; text: string }[] = [];
      for (const d of docList) {
        const sm = Array.isArray(d.sensor_models) ? d.sensor_models[0] : d.sensor_models;
        const mkn = (Array.isArray(sm?.sensor_makes) ? sm.sensor_makes[0] : sm?.sensor_makes)?.name ?? '';
        const who2 = sm?.is_general ? `${(catRow as any).name} (general guidance)` : `${mkn} ${sm?.model_no || sm?.name || ''}`.trim();
        for (const part of String(d.content_markdown).split(new RegExp('\\n(?=## )'))) {
          const low = part.toLowerCase();
          const score = words.reduce((n, w) => n + (low.includes(w) ? 1 : 0), 0) + (/troubleshoot|fault|error/.test(part.slice(0, 40)) ? 1 : 0);
          blocks.push({ score, text: `### Source: ${who2}\n${part.slice(0, 4000)}` });
        }
      }
      blocks.sort((a, b) => b.score - a.score);
      let ctx = '';
      for (const b of blocks) { if (ctx.length + b.text.length > 11000) continue; ctx += b.text + '\n\n'; }
      const { data: skills2 } = await supabase.from('escalation_contacts').select('skill_key, label').eq('active', true).order('sort_order');
      const skillKeys2 = [...new Set(((skills2 ?? []) as any[]).map((s) => s.skill_key))];
      const skillStr2 = ((skills2 ?? []) as any[]).filter((s, i, a) => a.findIndex((x) => x.skill_key === s.skill_key) === i).map((s) => `${s.skill_key} (${s.label})`).join(', ') || 'vendor_support (Vendor support)';
      const sys2 = [
        'You design ONE diagnostic decision tree for a water/wastewater field technician, for ONE reported problem, strictly from the provided documentation.',
        '- Base every check and action ONLY on the documentation. Do NOT invent steps, values, part names, menu paths or wiring.',
        '- One short, concrete instruction per step: say WHERE and WHAT. Never point at another document. Expand abbreviations.',
        '- Put safety first: if the documentation has warnings for this work (power, chemicals, opening a casing), the first step says them.',
        '- When the documentation does not cover a branch, end it with an "escalate" node instead of guessing.',
        '- Every question node needs 2+ options; every path ends in "resolve" or "escalate". 5-14 nodes.',
        '- Do not ask which model the user has — that is already known before the fix starts. If steps differ by model, say which model each step is for.',
        'Respond with strict JSON only.',
      ].join('\n');
      const user2 = [
        `Device type: ${(catRow as any).name}`,
        `The problem (as users report it): "${(iss as any).label}"${((iss as any).aliases ?? []).length ? ` — also said as: ${((iss as any).aliases as string[]).join('; ')}` : ''}`,
        `Allowed escalation skill keys (use ONLY these): ${skillStr2}`,
        '',
        `Documentation:\n${ctx}`,
        '',
        'If the documentation has NOTHING about this problem, return {"flow":null,"reason":"<one sentence>"}.',
        'Otherwise return strict JSON:',
        '{"flow":{"title":"<the problem as a technician says it>","trigger_symptoms":["<3 to 6 other phrasings>"],',
        ' "visit_required":<true|false>,"skill_required":"<anyone|specialist>",',
        ' "definition":{"start":"n1","nodes":[',
        '   {"id":"n1","kind":"action","text":"...","visit":"no_visit","skill":"anyone","next":"n2"},',
        '   {"id":"n2","kind":"question","text":"...","options":[{"label":"Yes","next":"n3"},{"label":"No","next":"n4"}]},',
        '   {"id":"n3","kind":"resolve","text":"..."},',
        '   {"id":"n4","kind":"escalate","skill":"<allowed key>","text":"..."}]}}}',
      ].join('\n');
      const { raw: raw2 } = await smartComplete(sys2, user2, { ...smartOpts, maxTokens: 4000 });
      const p2: any = extractJson(raw2);
      const f2 = p2?.flow;
      if (!f2) return json({ flows: [], note: p2?.reason ? `The documentation does not cover this problem: ${p2.reason} Use "Build by hand" instead.` : 'The AI could not build a fix from the documentation. Try "Build by hand".' });
      const def2 = f2.definition;
      const okDef = (def: any): boolean => {
        if (!def || !Array.isArray(def.nodes) || def.nodes.length === 0 || def.nodes.length > 24) return false;
        const ids = new Set<string>(); for (const n of def.nodes) { if (!n?.id || ids.has(n.id)) return false; ids.add(n.id); }
        if (!def.start || !ids.has(def.start)) return false;
        for (const n of def.nodes) {
          if (!String(n.text ?? '').trim()) return false;
          if (n.kind === 'question') { if (!Array.isArray(n.options) || n.options.length < 2) return false; for (const o of n.options) if (!o?.label || !ids.has(o.next)) return false; }
          else if (n.kind === 'action') { if (!n.next || !ids.has(n.next)) return false; if (n.fail_next && !ids.has(n.fail_next)) return false; n.visit = n.visit === 'visit_required' ? 'visit_required' : 'no_visit'; n.skill = n.skill === 'specialist' ? 'specialist' : 'anyone'; }
          else if (n.kind === 'escalate') { if (!n.skill || !skillKeys2.includes(n.skill)) n.skill = skillKeys2[0] ?? 'vendor_support'; }
          else if (n.kind !== 'resolve') return false;
        }
        return true;
      };
      if (!okDef(def2)) return json({ flows: [], note: 'The AI produced a fix that does not hold together. Try again, or use "Build by hand".' });
      const { data: ins2, error: insErr2 } = await supabase.from('diagnostic_flows').insert({
        sensor_category_id: catId,
        sensor_model_id: null,
        title: String(f2.title ?? (iss as any).label).slice(0, 200).trim() || (iss as any).label,
        trigger_symptoms: (Array.isArray(f2.trigger_symptoms) ? f2.trigger_symptoms : []).map((s: any) => String(s).slice(0, 160).trim()).filter(Boolean).slice(0, 8),
        definition: { ...def2, proposed_classification: { visit_required: f2.visit_required === true, skill_required: f2.skill_required === 'specialist' ? 'specialist' : 'anyone' }, source_doc_ids: docList.slice(0, 10).map((d) => d.id) },
        status: 'draft',
        source_doc_id: null,
        created_by: who.user.id,
      }).select('*').single();
      if (insErr2 || !ins2) { console.error('generate-flow (issue) insert error', insErr2); return json({ error: 'could not save the fix' }, 502); }
      const { count } = await supabase.from('issue_flows').select('id', { count: 'exact', head: true }).eq('issue_id', issueId);
      await supabase.from('issue_flows').insert({ issue_id: issueId, flow_id: (ins2 as any).id, rank: (count ?? 0) + 1 });
      return json({ flows: [ins2] });
    }

    const { data: cdoc, error: cErr } = await supabase
      .from('consolidated_docs')
      .select('id, content_markdown, sensor_model_id, sensor_models(model_no, name, is_general, category_id, sensor_makes(name), sensor_categories(id, name))')
      .eq('id', docId)
      .maybeSingle();
    if (cErr || !cdoc) { console.error('generate-flow doc lookup error', cErr); return json({ error: 'doc not found' }, 404); }
    const md = ((cdoc as any).content_markdown ?? '').trim();
    if (md.length < 200) return json({ flows: [], note: 'not enough documented content to build flows' });

    const sm = (cdoc as any).sensor_models;
    const smObj = Array.isArray(sm) ? sm[0] : sm;
    const cat = smObj ? (Array.isArray(smObj.sensor_categories) ? smObj.sensor_categories[0] : smObj.sensor_categories) : null;
    if (!cat?.id) return json({ error: 'doc has no sensor category' }, 400);
    const mk = smObj ? (Array.isArray(smObj.sensor_makes) ? smObj.sensor_makes[0] : smObj.sensor_makes) : null;
    const isGeneral = Boolean(smObj?.is_general);
    const label = isGeneral
      ? `${cat.name} sensors (category-level)`
      : `${mk?.name ?? ''} ${smObj?.model_no || smObj?.name || ''}`.trim() || 'this sensor';

    // The generator may only reference escalation skills that exist in the directory.
    const { data: skills } = await supabase
      .from('escalation_contacts').select('skill_key, label').eq('active', true).order('sort_order');
    const skillList = (skills ?? []) as { skill_key: string; label: string }[];
    const skillKeys = skillList.map((s) => s.skill_key);
    const skillStr = skillList.map((s) => `${s.skill_key} (${s.label})`).join(', ') || 'vendor_support (Sensor vendor support)';

    const sys = [
      'You design DIAGNOSTIC DECISION TREES for water/wastewater sensor technicians, strictly from the provided documentation.',
      'Rules:',
      '- Base every check and action ONLY on the documentation. Do NOT invent steps, values, part names, or wiring details.',
      '- Technicians may be low-literacy: one short instruction per node, simple words.',
      'SELF-CONTAINED STEPS (critical — the technician has ONLY your text, not the manual):',
      '- Every action must be performable from your words alone. Never point at another document ("as per the manual", "refer to section 4", "follow the cleaning procedure").',
      '- NEVER use an interface word or abbreviation without saying what and where it is. Bad: "Initiate manual cleaning from the UI." Good: "On the transmitter display, press MENU, choose Maintenance, then choose Manual Clean."',
      '- Expand abbreviations the first time: UI/HMI → "the display screen on the transmitter"; PLC/SCADA/DCS → "the control room computer". Same for any acronym the doc uses.',
      '- If the documentation NAMES a procedure (cleaning cycle, calibration, zeroing), do not just name it — break its documented sub-steps into their own action nodes, in order.',
      '- If the documentation names a procedure but does NOT give its sub-steps, say plainly what is needed and route that branch to an "escalate" node instead of leaving a vague instruction.',
      '- Each action says WHERE (which part / which screen) and WHAT to do. Prefer 5-15 words of concrete instruction over a 3-word label.',
      '- When the documentation does not cover a branch, end it with an "escalate" node instead of guessing.',
      '- Every question node needs 2+ options. Every path must end in a "resolve" or "escalate" node.',
      '- The assistant ALREADY establishes which sensor the user has before a flow starts. NEVER ask whether the sensor is a particular model ("Is it a VizSens pH?").',
      '- If the documentation covers multiple VARIANTS and their steps genuinely differ, use ONE question node listing the variants as options ("Which type is it?" with one option per variant) — never a chain of yes/no identity questions. If the steps are the same for all variants, do not mention variants at all.',
      '- Questions should be about the SYMPTOM or the result of a check ("Is the display blank?", "Did the reading stabilise?"), not about what equipment the user owns.',
      'Respond with strict JSON only.',
    ].join('\n');
    // Existing issues for this category — the generator maps each flow to one
    // (or proposes a new issue) so the chat's issue → flow queue stays curated.
    const { data: existingIssues } = await supabase
      .from('issues').select('id, label, aliases')
      .or(`sensor_category_id.eq.${cat.id},sensor_category_id.is.null`);
    const issueList = (existingIssues ?? []) as { id: string; label: string; aliases: string[] }[];
    const issueStr = issueList.map((i) => `${i.id} = "${i.label}"`).join('; ') || '(none yet)';

    const user = [
      `Sensor: ${label}`,
      `Allowed escalation skill keys (use ONLY these): ${skillStr}`,
      `Existing user-issue list for this sensor type: ${issueStr}`,
      '',
      `Documentation (markdown):\n${md.slice(0, 9000)}`,
      '',
      'Return strict JSON:',
      '{"flows":[{"title":"<symptom as the technician would say it>",',
      ' "trigger_symptoms":["<3 to 6 alternate phrasings, including vague ones like \'not working\' variants>"],',
      ' "issue":{"existing_id":"<id from the issue list that this flow fixes, or null if none fits>"},',
      ' "visit_required":<true if ANY step needs someone to travel to the plant; false if plant staff can do everything>,',
      ' "skill_required":"<anyone|specialist — the highest skill any step needs>",',
      ' "definition":{"start":"<node id>","nodes":[',
      '   {"id":"n1","kind":"question","text":"...","options":[{"label":"Yes","next":"n2"},{"label":"No","next":"n3"}]},',
      '   {"id":"n2","kind":"action","text":"<one concrete step>","source_section":"<section key>","visit":"<no_visit|visit_required>","skill":"<anyone|specialist>","next":"n4"},',
      '   {"id":"n4","kind":"resolve","text":"<what should now be true>"},',
      '   {"id":"n5","kind":"escalate","skill":"<allowed skill key>","text":"<why this needs them>"}]}}]}',
      'Tag EVERY action node with visit + skill. "visit_required" only when the step physically cannot be done by staff already at the plant.',
      'Create 1 to 3 flows for the MOST COMMON problems the documentation actually covers. 5-14 nodes per flow.',
    ].join('\n');

    const { raw } = await smartComplete(sys, user, { ...smartOpts, maxTokens: 4000 });
    const parsed: any = extractJson(raw);

    // Server-side validation mirror: never store a definition the runner can't walk.
    function validateDef(def: any): boolean {
      if (!def || !Array.isArray(def.nodes) || def.nodes.length === 0 || def.nodes.length > 24) return false;
      const ids = new Set<string>();
      for (const n of def.nodes) { if (!n?.id || ids.has(n.id)) return false; ids.add(n.id); }
      if (!def.start || !ids.has(def.start)) return false;
      for (const n of def.nodes) {
        if (!String(n.text ?? '').trim()) return false;
        if (n.kind === 'question') {
          if (!Array.isArray(n.options) || n.options.length < 2) return false;
          for (const o of n.options) if (!o?.label || !ids.has(o.next)) return false;
        } else if (n.kind === 'action') {
          if (!n.next || !ids.has(n.next)) return false;
          if (n.fail_next && !ids.has(n.fail_next)) return false;
        } else if (n.kind === 'escalate') {
          if (!n.skill || !skillKeys.includes(n.skill)) return false;
        } else if (n.kind !== 'resolve') return false;
      }
      return true;
    }

    // Sanitize per-node tags — action nodes carry {visit, skill} proposals.
    function sanitizeTags(def: any) {
      for (const n of def.nodes ?? []) {
        if (n.kind !== 'action') { delete n.visit; delete n.skill_tag; continue; }
        n.visit = n.visit === 'visit_required' ? 'visit_required' : 'no_visit';
        n.skill = ['anyone', 'specialist'].includes(n.skill) ? n.skill : 'anyone';
      }
      return def;
    }

    const flows = (Array.isArray(parsed.flows) ? parsed.flows : [])
      .map((f: any) => ({
        title: String(f.title ?? '').slice(0, 200).trim(),
        trigger_symptoms: Array.isArray(f.trigger_symptoms)
          ? f.trigger_symptoms.map((s: any) => String(s).slice(0, 160).trim()).filter(Boolean).slice(0, 8)
          : [],
        definition: f.definition,
        issue: f.issue ?? null,
        // AI PROPOSAL for the flow-level 2×2 — stored inside the definition;
        // the confirmed values (columns) stay NULL until an admin approves.
        proposed: {
          visit_required: f.visit_required === true,
          skill_required: f.skill_required === 'specialist' ? 'specialist' : 'anyone',
        },
      }))
      .filter((f: any) => f.title && validateDef(f.definition))
      .slice(0, 3);
    if (flows.length === 0) return json({ flows: [], note: 'no valid flows generated' });

    // Insert the fresh drafts FIRST, then delete older drafts from the same
    // source doc — a failed insert never wipes existing drafts.
    const stamp = new Date().toISOString();
    const { data: inserted, error: insErr } = await supabase.from('diagnostic_flows').insert(flows.map((f: any) => ({
      sensor_category_id: cat.id,
      sensor_model_id: isGeneral ? null : (cdoc as any).sensor_model_id,
      title: f.title,
      trigger_symptoms: f.trigger_symptoms,
      definition: { ...sanitizeTags(f.definition), proposed_classification: f.proposed },
      status: 'draft',
      source_doc_id: docId,
      created_by: who.user.id,
      created_at: stamp,
    }))).select('id, title');
    if (insErr) { console.error('generate-flow insert error', insErr); return json({ error: 'could not save flows' }, 502); }
    await supabase.from('diagnostic_flows').delete()
      .eq('source_doc_id', docId).eq('status', 'draft').lt('created_at', stamp);

    // Link each draft to the existing issue the model matched. Issues are the
    // admins' list (Nagendra, 2026-12-14): this mode never creates one. A
    // draft that fits no issue stays unlinked, and after approval it shows in
    // "Live flows not linked to any issue" for an admin to map.
    for (let i = 0; i < flows.length; i++) {
      const f = flows[i];
      const row = (inserted ?? []).find((r: any) => r.title === f.title);
      if (!row) continue;
      let issueId: string | null = null;
      const ex = f.issue?.existing_id && issueList.find((x) => x.id === f.issue.existing_id);
      if (ex) issueId = ex.id;
      if (issueId) {
        const { count } = await supabase.from('issue_flows').select('id', { count: 'exact', head: true }).eq('issue_id', issueId);
        await supabase.from('issue_flows')
          .upsert({ issue_id: issueId, flow_id: row.id, rank: (count ?? 0) + 1 }, { onConflict: 'issue_id,flow_id', ignoreDuplicates: true });
      }
    }

    const { data: fresh } = await supabase
      .from('diagnostic_flows').select('*')
      .eq('source_doc_id', docId).eq('status', 'draft').order('created_at');
    return json({ flows: fresh ?? [] });
  }

  // ---------- PING: which build is actually deployed? ----------
  if (mode === 'ping') {
    const base = { build: FN_BUILD, model: MODEL, has_anthropic: Boolean(ANTHROPIC_API_KEY) };
    if ((payload as any).probe !== true) return json(base);
    // Provider health, admin only: one tiny call to each so a retired model id
    // or a dead key is visible from the app instead of as 'nothing found'.
    const supabase = createClient(SUPABASE_URL, SERVICE_KEY);
    const token = (req.headers.get('Authorization') ?? '').replace(new RegExp('^Bearer' + String.fromCharCode(92) + 's+', 'i'), '');
    const { data: who } = await supabase.auth.getUser(token);
    if (!who?.user) return json({ error: 'unauthorized' }, 401);
    const { data: prof } = await supabase.from('profiles').select('role').eq('id', who.user.id).maybeSingle();
    if ((prof as any)?.role !== 'admin') return json({ error: 'admin only' }, 403);
    const t0 = Date.now();
    lastProviderError = null;
    const a = ANTHROPIC_API_KEY ? await anthropicComplete('Reply with the single word OK.', 'ping', ANTHROPIC_API_KEY, ANTHROPIC_MODEL, 64) : null;
    const aErr = lastProviderError; lastProviderError = null;
    const t1 = Date.now();
    // gpt-oss spends tokens on reasoning before it writes; give it room.
    const g = GROQ_API_KEY ? await groqComplete('Reply with the single word OK.', 'ping', GROQ_API_KEY, MODEL, false, 64) : null;
    const gErr = lastProviderError;
    return json({ ...base, probe: {
      anthropic: { ok: Boolean(a), model: anthropicWorkingModel ?? ANTHROPIC_MODEL, ms: t1 - t0, error: a ? null : aErr },
      groq: { ok: Boolean(g), model: MODEL, ms: Date.now() - t1, error: g ? null : gErr },
    } });
  }

  // ---------- EMBED-CHUNKS MODE: give library passages their meaning vector ----------
  // Uploaders and admins (anyone whose approval or edit rewrites a reference).
  // Fills passages whose vector is missing, oldest first, within a time budget
  // so the worker never hits its CPU limit; the caller repeats until
  // `missing` is 0. { doc_id } limits it to one reference (after a write).
  if (mode === 'embed-chunks') {
    const supabase = createClient(SUPABASE_URL, SERVICE_KEY);
    const token = (req.headers.get('Authorization') ?? '').replace(new RegExp('^Bearer' + String.fromCharCode(92) + 's+', 'i'), '');
    const { data: who } = await supabase.auth.getUser(token);
    if (!who?.user) return json({ error: 'unauthorized' }, 401);
    const { data: prof } = await supabase.from('profiles').select('role').eq('id', who.user.id).maybeSingle();
    if (!['admin', 'uploader'].includes((prof as any)?.role)) return json({ error: 'admins and uploaders only' }, 403);
    if (!SupabaseAI) return json({ error: 'the embedding model is not available in this runtime' }, 501);
    const docId = (payload as any).doc_id ? String((payload as any).doc_id) : null;
    // The model's CPU counts against the worker's per-request limit: a batch
    // with an 8 s budget died with WORKER_RESOURCE_LIMIT after ~21 passages
    // (2026-12-15). Small batches; the caller can tune both without a redeploy.
    const limit = Math.max(1, Math.min(30, Number((payload as any).limit) || 6));
    const budgetMs = Math.max(300, Math.min(6000, Number((payload as any).budget_ms) || 1500));
    let q = supabase.from('consolidated_doc_chunks').select('id, chunk_text').is('embedding', null).order('created_at', { ascending: true }).limit(limit);
    if (docId) q = q.eq('consolidated_doc_id', docId);
    const { data: rows, error } = await q;
    if (error) return json({ error: `could not read passages: ${error.message}` }, 500);
    const t0 = Date.now();
    let done = 0, failed = 0;
    for (const r of (rows ?? []) as { id: string; chunk_text: string }[]) {
      if (Date.now() - t0 > budgetMs) break;
      const v = await embed(String(r.chunk_text ?? ''));
      if (!v) { failed++; continue; }
      const { error: uErr } = await supabase.from('consolidated_doc_chunks').update({ embedding: vecLiteral(v) }).eq('id', r.id);
      if (uErr) failed++; else done++;
    }
    let mq = supabase.from('consolidated_doc_chunks').select('id', { count: 'exact', head: true }).is('embedding', null);
    if (docId) mq = mq.eq('consolidated_doc_id', docId);
    const { count } = await mq;
    return json({ embedded: done, failed, missing: count ?? null, ms: Date.now() - t0 });
  }

  // ---------- TRANSCRIBE MODE: speech → text via Whisper ----------
  // The browser's SpeechRecognition cut off at the first breath and mangled
  // Indian-accented English (reported from the field). Whisper transcribes a
  // complete recording instead of streaming, so pauses and sighs are just
  // audio, and it is far stronger on accents and Hinglish code-switching.
  // The sensor catalogue is passed as a bias prompt so "MAG-110" and "OCEMS"
  // come back spelled correctly rather than phonetically.
  // ---------- OCR-PAGE MODE: read ONE scanned page (an image) with Claude ----------
  // Vendor manuals in India are very often scans: pdf.js finds 0 characters
  // and the submission reached the review queue empty (the Microtek 1 kVA
  // manual, 18 pages, 205 characters). Whole-PDF OCR in this worker failed
  // twice with WORKER_RESOURCE_LIMIT (base64 of 8 MB = CPU budget; one
  // two-minute transcription = wall-clock budget), so the BROWSER renders the
  // pages and sends them here one at a time (src/lib/ocr.ts). Uploaders/admins.
  if (mode === 'ocr-page') {
    if (!ANTHROPIC_API_KEY) return json({ error: 'OCR not configured (no Anthropic key)' }, 500);
    const supabase = createClient(SUPABASE_URL, SERVICE_KEY);
    const token = (req.headers.get('Authorization') ?? '').replace(new RegExp('^Bearer' + String.fromCharCode(92) + 's+', 'i'), '');
    const { data: who } = await supabase.auth.getUser(token);
    if (!who?.user) return json({ error: 'unauthorized' }, 401);
    const { data: prof } = await supabase.from('profiles').select('role').eq('id', who.user.id).maybeSingle();
    if (!['uploader', 'admin'].includes((prof as any)?.role)) return json({ error: 'uploaders and admins only' }, 403);
    const b64 = ((payload as any).image_b64 ?? '').toString();
    const mediaType = ((payload as any).media_type ?? 'image/jpeg').toString();
    if (!b64 || b64.length > 2_800_000) return json({ error: 'image_b64 required (under 2 MB)' }, 400);
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(mediaType)) return json({ error: 'unsupported image type' }, 400);
    const pageNo = Number((payload as any).page) || 0;
    const total = Number((payload as any).total) || 0;
    const sys = 'You transcribe one scanned page of an equipment manual for water-treatment technicians. Output clean Markdown that preserves the page\'s own headings (as ## / ###), numbered steps, bullet lists, tables (as Markdown tables), warnings and specifications. Keep model numbers, part names, units and values exactly as printed. Do not summarise, do not add commentary, do not invent text for unreadable areas — write [illegible] there. Skip page headers/footers, page numbers and decorative text. If the page is blank or only a picture, output a one-line description in square brackets.';
    const body = {
      model: anthropicWorkingModel ?? ANTHROPIC_MODEL,
      max_tokens: 3000,
      system: sys,
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: mediaType, data: b64 } },
        { type: 'text', text: `Transcribe this page${pageNo ? ` (page ${pageNo}${total ? ` of ${total}` : ''})` : ''} into Markdown.` },
      ] }],
    };
    const tryModels = [...new Set([anthropicWorkingModel, ANTHROPIC_MODEL, ...ANTHROPIC_FALLBACK_MODELS].filter(Boolean) as string[])];
    for (const m of tryModels) {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ ...body, model: m }),
      });
      if (!res.ok) {
        const errText = await res.text();
        console.error('ocr error', m, res.status, errText.slice(0, 300));
        lastProviderError = { provider: 'anthropic', status: res.status, message: errText.slice(0, 200) };
        if (res.status === 404 || /not_found/i.test(errText)) continue;
        return json({ error: 'OCR failed: ' + errText.slice(0, 160), status: res.status }, 502);
      }
      const out = await res.json();
      anthropicWorkingModel = m;
      const text = (out?.content ?? []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('').trim();
      return json({ text, page: pageNo, model: m, truncated: out?.stop_reason === 'max_tokens' });
    }
    return json({ error: 'no Anthropic model accepted the image' }, 502);
  }

  if (mode === 'transcribe') {
    const supabase = createClient(SUPABASE_URL, SERVICE_KEY);
    const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
    const { data: who } = await supabase.auth.getUser(token);
    if (!who?.user) return json({ error: 'unauthorized' }, 401);
    if (!GROQ_API_KEY) return json({ error: 'transcription unavailable (no GROQ_API_KEY)' }, 503);

    const b64 = ((payload as any).audio ?? '').toString();
    if (!b64) return json({ error: 'no audio' }, 400);
    // ~10 MB of base64 ≈ a few minutes of opus; beyond that, refuse rather
    // than time out.
    if (b64.length > 10_000_000) return json({ error: 'recording too long' }, 413);
    let bytes: Uint8Array;
    try {
      const bin = atob(b64);
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    } catch {
      return json({ error: 'audio not valid base64' }, 400);
    }

    // Domain vocabulary → Whisper's prompt, so technical terms survive.
    let bias = 'Water and wastewater sensor troubleshooting. Terms: pH, ORP, DO, COD, BOD, MLSS, TSS, turbidity, conductivity, EC, flow meter, transmitter, analyser, calibration, 4-20mA, Modbus.';
    try {
      const [{ data: makes }, { data: models }] = await Promise.all([
        supabase.from('sensor_makes').select('name').limit(50),
        supabase.from('sensor_models').select('model_no').eq('is_general', false).limit(100),
      ]);
      const names = [
        ...((makes ?? []) as any[]).map((m) => m.name),
        ...((models ?? []) as any[]).map((m) => m.model_no),
      ].filter(Boolean);
      if (names.length) bias += ' Equipment: ' + names.join(', ') + '.';
    } catch { /* bias is optional */ }

    const lang = String((payload as any).lang ?? '').slice(0, 2);
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: (payload as any).mime || 'audio/webm' }), 'speech.webm');
    form.append('model', 'whisper-large-v3');
    form.append('prompt', bias.slice(0, 800));
    form.append('temperature', '0');
    form.append('response_format', 'json');
    // Naming the language helps a lot; 'en' is left OFF deliberately so
    // Hinglish ("COD sensor kharab hai") isn't forced into one language.
    if (lang && lang !== 'en') form.append('language', lang);

    try {
      const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${GROQ_API_KEY}` },
        body: form,
      });
      if (!res.ok) {
        const detail = await res.text();
        console.error('whisper error', res.status, detail.slice(0, 300));
        return json({ error: 'transcription failed', status: res.status }, 502);
      }
      const body = await res.json();
      return json({ text: String(body?.text ?? '').trim() });
    } catch (e) {
      console.error('whisper fetch threw', e);
      return json({ error: 'transcription failed' }, 502);
    }
  }

  // ---------- TRANSLATE MODE: content strings into the user's app language ----------
  // Used by the chat to translate diagnostic flow steps (stored in English,
  // extracted from English manuals) the first time a flow runs in another
  // language. The client caches the result per flow+language, so this is a
  // once-per-flow cost, not a per-message one. Returns the ORIGINAL items
  // whenever anything is off — a failed translation must never break a flow.
  if (mode === 'translate') {
    const supabase = createClient(SUPABASE_URL, SERVICE_KEY);
    const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
    const { data: who } = await supabase.auth.getUser(token);
    if (!who?.user) return json({ error: 'unauthorized' }, 401);

    const items = (Array.isArray((payload as any).items) ? (payload as any).items : [])
      .map((s: unknown) => String(s ?? '').slice(0, 600)).slice(0, 80);
    const langName = LANG_NAMES[String((payload as any).lang ?? '').slice(0, 5)];
    if (!langName || langName === 'English' || items.length === 0) return json({ items });

    const sys = [
      `You translate field-technician instructions into ${langName} for water treatment plant operators.`,
      'Rules:',
      '- Plain, everyday words a plant operator understands — not formal/literary vocabulary.',
      '- Keep model numbers, acronyms (pH, COD, mA, HCl), units, and button/menu/display names exactly as written, in Latin script.',
      '- Translate meaning, not word-by-word. Keep each instruction as one clear sentence where possible.',
      '- Return strict JSON, nothing else: {"items": ["...", ...]} with the SAME length and order as the input.',
    ].join('\n');
    try {
      const { raw } = await smartComplete(sys, JSON.stringify(items), { ...smartOpts, maxTokens: 2500 });
      const parsed = extractJson(raw);
      const arr = Array.isArray(parsed) ? parsed : parsed?.items;
      if (Array.isArray(arr) && arr.length === items.length && arr.every((s: unknown) => typeof s === 'string' && (s as string).trim())) {
        return json({ items: arr });
      }
      console.warn('translate: unusable model output', (raw ?? '').slice(0, 200));
    } catch (e) {
      console.warn('translate failed', e);
    }
    return json({ items }); // graceful: originals
  }

  // ---------- ANALYZE-UPLOAD MODE: pre-fill the upload form from the file ----------
  // One call at file-pick time: which activity types the document covers (a
  // manual usually covers several) and which catalogued sensor it belongs to.
  // Returns catalog IDs so the form can select them directly. Everything it
  // returns is a SUGGESTION — the uploader can override every field.
  // ---------- FETCH-URL MODE: pull a vendor document in by link ----------
  // The browser cannot download a cross-origin PDF (CORS), so the function
  // fetches it server-side into the documents bucket and the upload form
  // carries on exactly as if the file had been dropped in. A web page comes
  // back as its readable text so the form can file it as a link-only source.
  // Uploaders and admins only — this writes to storage.
  if (mode === 'fetch-url') {
    const supabase = createClient(SUPABASE_URL, SERVICE_KEY);
    const token = (req.headers.get('Authorization') ?? '').replace(new RegExp('^Bearer' + String.fromCharCode(92) + 's+', 'i'), '');
    const { data: who } = await supabase.auth.getUser(token);
    if (!who?.user) return json({ error: 'unauthorized' }, 401);
    const { data: prof } = await supabase.from('profiles').select('role').eq('id', who.user.id).maybeSingle();
    if (!['uploader', 'admin'].includes((prof as any)?.role)) return json({ error: 'uploaders and admins only' }, 403);

    const raw = ((payload as any).url ?? '').toString().trim();
    let target: URL;
    try { target = new URL(raw); } catch { return json({ error: 'not a valid link' }, 400); }
    if (!/^https?:$/.test(target.protocol)) return json({ error: 'only http(s) links' }, 400);
    if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(target.hostname)) return json({ error: 'that address is not allowed' }, 400);

    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 40_000);
    let res: Response;
    try {
      res = await fetch(target.href, { redirect: 'follow', signal: ctl.signal, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; DigitalPaani-DocBot/1.0)', 'Accept': 'application/pdf,text/html;q=0.9,*/*;q=0.8' } });
    } catch (e) { clearTimeout(timer); return json({ error: (e as Error).name === 'AbortError' ? 'the site took too long to respond' : 'could not reach that link' }, 502); }
    clearTimeout(timer);
    if (!res.ok) return json({ error: 'the site answered ' + res.status + ' — open the link in a browser and upload the file instead' }, 502);
    const MAX = 30 * 1024 * 1024;
    const len = Number(res.headers.get('content-length') ?? 0);
    if (len > MAX) return json({ error: 'file is larger than 30 MB' }, 413);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > MAX) return json({ error: 'file is larger than 30 MB' }, 413);
    const ctype = (res.headers.get('content-type') ?? '').toLowerCase();
    const head = new TextDecoder().decode(bytes.subarray(0, 5));
    const isPdf = head === '%PDF-' || ctype.includes('application/pdf');
    const lastSeg = decodeURIComponent((res.url || target.href).split('?')[0].split('/').pop() || '');
    if (isPdf) {
      const safe = (lastSeg.replace(/\.pdf$/i, '') || 'document').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80);
      const storage_path = Date.now() + '_' + safe + '.pdf';
      const up = await supabase.storage.from('documents').upload(storage_path, bytes, { contentType: 'application/pdf', upsert: false });
      if (up.error) return json({ error: 'could not store the file: ' + up.error.message }, 500);
      return json({ kind: 'pdf', storage_path, size_bytes: bytes.byteLength, filename: safe + '.pdf', url: res.url || target.href });
    }
    if (ctype.includes('text/html') || /^\s*<(!doctype|html)/i.test(head)) {
      const html = new TextDecoder().decode(bytes);
      const title = (html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] ?? '').replace(/\s+/g, ' ').trim();
      const text = html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<(br|p|div|li|tr|h[1-6]|section|table)[^>]*>/gi, '\n').replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
        .split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter((l) => l.length >= 40).join('\n').slice(0, 40_000);
      return json({ kind: 'page', title, text, url: res.url || target.href });
    }
    return json({ error: 'that link is not a PDF or a web page (' + (ctype || 'unknown type') + ')' }, 415);
  }

  if (mode === 'analyze-upload') {
    const supabase = createClient(SUPABASE_URL, SERVICE_KEY);
    const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
    const { data: who } = await supabase.auth.getUser(token);
    if (!who?.user) return json({ error: 'unauthorized' }, 401);

    const text = ((payload as any).text ?? '').toString().slice(0, 12000).trim();
    const title = ((payload as any).title ?? '').toString().slice(0, 300).trim();
    if (text.length < 100 && !title) return json({ sections: [], make: null, model: null, note: 'not enough text to analyze' });

    // Catalogue the model can choose from (ids come back so the form can select).
    const [{ data: types }, { data: models }, { data: cats }, { data: makes }] = await Promise.all([
      supabase.from('document_types').select('key, label').eq('scope', 'general').order('sort_order'),
      supabase.from('sensor_models')
        .select('id, model_no, name, is_general, category_id, sensor_makes(id, name), sensor_categories(name)')
        .eq('is_general', false).limit(300),
      supabase.from('sensor_categories').select('id, name, aliases').order('name'),
      supabase.from('sensor_makes').select('id, name').order('name'),
    ]);
    const typeList = (types ?? []) as { key: string; label: string }[];
    const modelList = ((models ?? []) as any[]).map((m) => {
      const mk = Array.isArray(m.sensor_makes) ? m.sensor_makes[0] : m.sensor_makes;
      const ct = Array.isArray(m.sensor_categories) ? m.sensor_categories[0] : m.sensor_categories;
      return { id: m.id, make_id: mk?.id ?? null, label: `${mk?.name ?? ''} ${m.model_no || m.name}`.trim(), category: ct?.name ?? '' };
    });
    const catList = ((cats ?? []) as any[]).map((c) => ({ id: c.id, name: c.name, aliases: Array.isArray(c.aliases) ? c.aliases : [] }));
    const makeList = ((makes ?? []) as any[]).map((m) => ({ id: m.id, name: m.name }));

    const sys = [
      'You classify water/wastewater sensor documents for a maintenance library.',
      'Return (a) EVERY activity type the document genuinely covers, most prominent first, and (b) which catalogued sensor it is about.',
      'Only list an activity if the document actually contains instructions for it — do not guess from the title alone.',
      'Match to the catalogue when the document is clearly about a catalogued sensor.',
      'SEPARATELY, always report the manufacturer and model EXACTLY as printed in the document, even when they are not in the catalogue — that is how a new sensor gets added. Use null only when the document truly does not name one.',
      'Also say which sensor category it belongs to, chosen from the category list.',
      'Respond with strict JSON only.',
    ].join('\n');
    const userMsg = [
      `Document title: ${title || '(none)'}`,
      `Activity types (use ONLY these keys): ${typeList.map((t) => `${t.key} (${t.label})`).join('; ')}`,
      `Sensor catalogue (use ONLY these ids): ${modelList.map((m) => `${m.id} = ${m.label}${m.category ? ` [${m.category}]` : ''}`).join('; ') || '(catalogue empty)'}`,
      `Sensor categories (use ONLY these ids): ${catList.map((c) => `${c.id} = ${c.name}${c.aliases.length ? ` (also: ${c.aliases.slice(0, 5).join(', ')})` : ''}`).join('; ')}`,
      '',
      `Document text:\n${text}`,
      '',
      'Return strict JSON:',
      '{"sections":[{"key":"<type key>","confidence":<0 to 1>}],',
      ' "model_id":"<catalogue id or null>","model_confidence":<0 to 1>,',
      ' "printed_make":"<manufacturer exactly as printed, or null>",',
      ' "printed_model":"<model number exactly as printed, or null>",',
      ' "category_id":"<category id or null>"}',
    ].join('\n');

    const { raw } = await smartComplete(sys, userMsg, { ...smartOpts, maxTokens: 700 });
    const parsed: any = extractJson(raw);
    const validKeys = new Set(typeList.map((t) => t.key));
    const sections = (Array.isArray(parsed.sections) ? parsed.sections : [])
      .filter((s: any) => validKeys.has(s?.key))
      .map((s: any) => ({ key: s.key, confidence: typeof s.confidence === 'number' ? s.confidence : 0 }))
      .filter((s: any) => s.confidence >= 0.35)
      .sort((a: any, b: any) => b.confidence - a.confidence)
      .slice(0, 5);
    const hit = modelList.find((m) => m.id === parsed.model_id);
    const modelConfidence = typeof parsed.model_confidence === 'number' ? parsed.model_confidence : 0;

    // What the document actually says it is — reported even when the sensor is
    // not catalogued yet, so the upload form can offer to create it.
    const printedMake = (parsed.printed_make ?? "").toString().trim().slice(0, 80) || null;
    const printedModel = (parsed.printed_model ?? "").toString().trim().slice(0, 80) || null;
    // Loose compare: "MAG-110", "MAG110" and "mag 110" are the same sensor. This
    // is what stops the catalogue filling up with near-duplicates.
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
    const makeMatch = printedMake ? makeList.find((m) => norm(m.name) === norm(printedMake)) ?? null : null;
    let closeModel: { id: string; make_id: string | null; label: string } | null = null;
    if (printedModel) {
      const target = norm(printedModel);
      closeModel = modelList.find((m) => {
        // strip the make prefix by LENGTH, not regex — a make name is user data
        // and could contain regex metacharacters.
        const mkName = makeMatch?.name ?? '';
        const stripped = mkName && m.label.toLowerCase().startsWith(mkName.toLowerCase()) ? m.label.slice(mkName.length) : m.label;
        const modelPart = norm(stripped);
        return modelPart === target || norm(m.label) === norm(`${printedMake ?? ""} ${printedModel}`);
      }) ?? null;
    }
    const catHit = catList.find((c) => c.id === parsed.category_id) ?? null;

    return json({
      sections,
      model: hit && modelConfidence >= 0.5 ? { id: hit.id, make_id: hit.make_id, label: hit.label, confidence: modelConfidence } : null,
      // The sensor as printed. `existing_model_id` is set when it is already
      // catalogued under a different spelling; `make_id` when only the make is
      // known. Both null = genuinely new make AND model.
      detected: (printedMake || printedModel) ? {
        make: printedMake,
        model: printedModel,
        make_id: makeMatch?.id ?? null,
        existing_model_id: closeModel?.id ?? null,
        existing_model_label: closeModel?.label ?? null,
        category_id: catHit?.id ?? null,
        category_name: catHit?.name ?? null,
      } : null,
    });
  }

  // ---------- IMPROVE-FLOW MODE: make an existing flow's steps self-contained ----------
  // Rewrites only the TEXT of each node ("Initiate manual cleaning from the UI"
  // → "On the transmitter display, press MENU → Maintenance → Manual Clean").
  // Structure is immutable: we map rewritten text back onto the original nodes
  // by id, so ids, kinds, options and edges can never be broken by the model.
  if (mode === 'improve-flow') {
    const supabase = createClient(SUPABASE_URL, SERVICE_KEY);
    const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
    const { data: who } = await supabase.auth.getUser(token);
    if (!who?.user) return json({ error: 'unauthorized' }, 401);
    const { data: prof } = await supabase.from('profiles').select('role').eq('id', who.user.id).maybeSingle();
    if ((prof as any)?.role !== 'admin') return json({ error: 'admin only' }, 403);

    const flowId = ((payload as any).flow_id ?? '').toString();
    if (!flowId) return json({ error: 'flow_id required' }, 400);
    const { data: flow } = await supabase.from('diagnostic_flows')
      .select('id, title, definition, source_doc_id').eq('id', flowId).maybeSingle();
    if (!flow) return json({ error: 'flow not found' }, 404);

    // Source documentation grounds the rewrite (so we add real detail, not invented detail).
    let md = '';
    if ((flow as any).source_doc_id) {
      const { data: doc } = await supabase.from('consolidated_docs')
        .select('content_markdown').eq('id', (flow as any).source_doc_id).maybeSingle();
      md = ((doc as any)?.content_markdown ?? '').slice(0, 9000);
    } else {
      // Fixes built per issue or by hand have no single source document:
      // ground the rewrite in the documents the generator used, else in the
      // device type's references.
      const ids: string[] = Array.isArray((flow as any).definition?.source_doc_ids) ? (flow as any).definition.source_doc_ids : [];
      let q = supabase.from('consolidated_docs').select('content_markdown').is('deleted_at', null).limit(5);
      if (ids.length) q = q.in('id', ids);
      else {
        const { data: f2 } = await supabase.from('diagnostic_flows').select('sensor_category_id').eq('id', flowId).maybeSingle();
        const { data: ms } = await supabase.from('sensor_models').select('id').eq('category_id', (f2 as any)?.sensor_category_id ?? '').limit(100);
        q = q.in('sensor_model_id', ((ms ?? []) as any[]).map((m) => m.id));
      }
      const { data: docs } = await q;
      md = ((docs ?? []) as any[]).map((d) => d.content_markdown ?? '').join('\n\n').slice(0, 9000);
    }
    const nodes = ((flow as any).definition?.nodes ?? []) as any[];
    if (nodes.length === 0) return json({ error: 'flow has no steps' }, 400);

    const sys = [
      'You rewrite diagnostic step text so a low-literacy field technician can follow it with NOTHING but your words.',
      'Rules:',
      '- Keep the meaning and the order. Do NOT invent facts, values or part names beyond the documentation.',
      '- Never point at another document ("as per the manual", "refer to section 4").',
      '- Never use an abbreviation or interface term without saying what and where it is. "UI"/"HMI" → "the display screen on the transmitter"; "PLC"/"SCADA" → "the control room computer".',
      '- Where the documentation gives the sub-steps of a named procedure, fold them into the instruction ("press MENU → Maintenance → Manual Clean").',
      '- If the documentation does not say HOW, keep it honest and general rather than inventing a menu path.',
      '- 5-25 words per step. Say WHERE and WHAT.',
      'Respond with strict JSON only.',
    ].join('\n');
    const userMsg = [
      `Flow: ${(flow as any).title}`,
      md ? `Documentation (markdown):\n${md}` : '(no source documentation available — improve wording only)',
      '',
      'Steps to rewrite:',
      nodes.map((n) => `${n.id} [${n.kind}]: ${n.text}`).join('\n'),
      '',
      'Return strict JSON: {"steps":[{"id":"<same id>","text":"<rewritten>"}]}',
      'Include EVERY id exactly once. Do not add, remove or reorder ids.',
    ].join('\n');

    const { raw } = await smartComplete(sys, userMsg, { ...smartOpts, maxTokens: 2500 });
    const parsed: any = extractJson(raw);
    const byId = new Map<string, string>();
    for (const s of (Array.isArray(parsed.steps) ? parsed.steps : [])) {
      const id = String(s?.id ?? '');
      const text = String(s?.text ?? '').trim().slice(0, 400);
      if (id && text) byId.set(id, text);
    }
    if (byId.size === 0) return json({ error: 'could not improve this flow' }, 502);

    // Structure-preserving merge: only `text` can change, and only on ids that
    // already exist. Everything else (kind, options, next, skill, tags) is kept.
    let changed = 0;
    const newNodes = nodes.map((n) => {
      const t = byId.get(n.id);
      if (!t || t === n.text) return n;
      changed++;
      return { ...n, text: t };
    });
    const newDef = { ...(flow as any).definition, nodes: newNodes };
    const { error: upErr } = await supabase.from('diagnostic_flows')
      .update({ definition: newDef, updated_at: new Date().toISOString() }).eq('id', flowId);
    if (upErr) { console.error('improve-flow save error', upErr); return json({ error: 'could not save' }, 502); }
    return json({ changed, total: nodes.length });
  }

  // ---------- SUGGEST-ISSUES MODE: seed the issue taxonomy with AI ----------
  // Reads the category's approved flows + doc titles and proposes user-side
  // problem statements ("reading fluctuating") with aliases. Inserts only NEW
  // labels; existing issues are never modified. Admin curates in the panel.
  if (mode === 'suggest-issues') {
    const supabase = createClient(SUPABASE_URL, SERVICE_KEY);
    const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
    const { data: who } = await supabase.auth.getUser(token);
    if (!who?.user) return json({ error: 'unauthorized' }, 401);
    const { data: prof } = await supabase.from('profiles').select('role').eq('id', who.user.id).maybeSingle();
    if ((prof as any)?.role !== 'admin') return json({ error: 'admin only' }, 403);

    const categoryId = ((payload as any).category_id ?? '').toString();
    if (!categoryId) return json({ error: 'category_id required' }, 400);
    const { data: catRow } = await supabase.from('sensor_categories').select('id, name').eq('id', categoryId).maybeSingle();
    if (!catRow) return json({ error: 'category not found' }, 404);

    const { data: flowsRows } = await supabase.from('diagnostic_flows')
      .select('title, trigger_symptoms').eq('sensor_category_id', categoryId).neq('status', 'archived').limit(40);
    const { data: docsRows } = await supabase.from('consolidated_docs')
      .select('content_markdown, sensor_models!inner(category_id)')
      .eq('sensor_models.category_id', categoryId).is('deleted_at', null).limit(5);
    const { data: existing } = await supabase.from('issues')
      .select('label').or(`sensor_category_id.eq.${categoryId},sensor_category_id.is.null`);
    const existingLabels = new Set(((existing ?? []) as any[]).map((i) => i.label.toLowerCase()));

    const contentHints = [
      ...((flowsRows ?? []) as any[]).map((f) => `flow: ${f.title} (${(f.trigger_symptoms ?? []).join(', ')})`),
      ...((docsRows ?? []) as any[]).map((d) => `doc excerpt: ${(d.content_markdown ?? '').slice(0, 1200)}`),
    ].join('\n');

    const sys = [
      'You catalogue USER-SIDE problem statements for water/wastewater sensors — the words a field operator would actually say.',
      'Short, symptom-first labels ("Reading fluctuating", "No reading / shows zero", "Display is off"). Not procedures, not causes.',
      'Respond with strict JSON only.',
    ].join('\n');
    const userMsg = [
      `Sensor type: ${(catRow as any).name}`,
      `Existing issue labels (do NOT repeat): ${[...existingLabels].join('; ') || '(none)'}`,
      '',
      `Known content:\n${contentHints.slice(0, 8000)}`,
      '',
      'Return strict JSON: {"issues":[{"label":"<user-side problem>","aliases":["<2 to 5 phrasings incl. vague/Hinglish>"]}]}',
      'Propose 3 to 8 issues a field operator is LIKELY to report for this sensor type.',
    ].join('\n');

    const { raw } = await smartComplete(sys, userMsg, { ...smartOpts, maxTokens: 1500 });
    const parsed: any = extractJson(raw);
    const proposals = (Array.isArray(parsed.issues) ? parsed.issues : [])
      .map((i: any) => ({
        label: String(i.label ?? '').slice(0, 160).trim(),
        aliases: Array.isArray(i.aliases) ? i.aliases.map((a: any) => String(a).slice(0, 160).trim()).filter(Boolean).slice(0, 6) : [],
      }))
      .filter((i: any) => i.label && !existingLabels.has(i.label.toLowerCase()))
      .slice(0, 8);
    if (proposals.length === 0) return json({ created: [], note: 'no new issues proposed' });

    const { data: created, error: cErr } = await supabase.from('issues')
      .insert(proposals.map((p: any) => ({ sensor_category_id: categoryId, label: p.label, aliases: p.aliases, created_by: who.user.id })))
      .select('id, label');
    if (cErr) { console.error('suggest-issues insert error', cErr); return json({ error: 'could not save issues' }, 502); }
    return json({ created: created ?? [] });
  }

  // ---------- MATCH-ISSUE MODE: map a user's message to a curated issue ----------
  // The chat first tries cheap client-side alias matching; this mode is the
  // semantic backstop ("value looks weird" → "Reading fluctuating").
  if (mode === 'match-issue') {
    const supabase = createClient(SUPABASE_URL, SERVICE_KEY);
    // Sits BEFORE the shared signed-in gate below, so it needs its own.
    const miToken = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
    const { data: miUser } = await supabase.auth.getUser(miToken);
    if (!miUser?.user) return json({ error: 'unauthorized' }, 401);
    const q = ((payload as any).query ?? '').toString().slice(0, 500).trim();
    if (!q) return json({ error: 'query required' }, 400);
    const categoryId = ((payload as any).category_id ?? '').toString() || null;

    let issQ = supabase.from('issues').select('id, label, aliases, sensor_category_id');
    if (categoryId) issQ = issQ.or(`sensor_category_id.eq.${categoryId},sensor_category_id.is.null`);
    const { data: iss } = await issQ.limit(60);
    const list = (iss ?? []) as any[];
    if (list.length === 0) return json({ issue_id: null });

    const sys = 'You match a field operator\'s message to ONE issue from a list, or none. Respond with strict JSON only.';
    const userMsg = [
      `Operator message: "${q}"`,
      'Issues:',
      list.map((i) => `${i.id} = "${i.label}" (${(i.aliases ?? []).join(', ')})`).join('\n'),
      '',
      'Return strict JSON: {"issue_id":"<id or null>","confidence":<0 to 1>}',
      'Pick an issue ONLY if the message plausibly describes that problem. Vague messages with no symptom → null.',
    ].join('\n');
    // Fast lane (was Claude-first via smartComplete: 2–4 s per message).
    const raw = await fastComplete(sys, userMsg, true, 200, 'fast');
    const parsed: any = extractJson(raw);
    const hit = list.find((i) => i.id === parsed.issue_id);
    const confidence = typeof parsed.confidence === 'number' ? parsed.confidence : 0;
    if (!hit || confidence < 0.55) return json({ issue_id: null });
    return json({ issue_id: hit.id, label: hit.label, confidence });
  }

  // ---------- FLOW-REPLY MODE: what did a typed message mean, mid-flow? ----------
  // A diagnostic flow shows chips, but people type: "yes", "done", "haan ho
  // gaya", "which button?", "actually the pump is also off". The client
  // resolves the obvious ones itself (yes/no, done/didn't work, option
  // words); this is the backstop for everything else.
  if (mode === 'flow-reply') {
    const supabase = createClient(SUPABASE_URL, SERVICE_KEY);
    const frToken = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
    const { data: frUser } = await supabase.auth.getUser(frToken);
    if (!frUser?.user) return json({ error: 'unauthorized' }, 401);
    const text = ((payload as any).text ?? '').toString().slice(0, 500).trim();
    const node = (payload as any).node ?? {};
    const kind = String(node.kind ?? '');
    const nodeText = String(node.text ?? '').slice(0, 600);
    const options: string[] = Array.isArray(node.options) ? node.options.map((o: any) => String(o?.label ?? o)).slice(0, 8) : [];
    if (!text || !kind) return json({ error: 'text and node required' }, 400);
    const sys = 'You interpret a plant operator\'s typed reply to one step of a guided troubleshooting flow. The reply may be Hinglish or another Indian language. Respond with strict JSON only.';
    const userMsg = [
      `Current step (${kind}): ${nodeText}`,
      kind === 'question' && options.length ? `Options offered:\n${options.map((o, i) => `${i + 1}. ${o}`).join('\n')}` : (kind === 'action' ? 'Buttons offered: 1. Done  2. That didn\'t work' : ''),
      '',
      `Operator typed: "${text}"`,
      '',
      'Classify the reply as exactly one of:',
      '  "option"      - it answers the step: give the option number (for an action step, 1 = done / it worked, 2 = did not work / no change). A report of the OUTCOME of this step ("still offline", "same as before", "now it works") is an option, not a new problem, even if it names the device.',
      '  "question"    - they are asking something about this step or device (what/where/how/which/why, or "not sure how")',
      '  "new_problem" - they describe a different fault or a different device that this step does NOT mention. If the step itself is about that device ("Check the site router…" and they say "the router is also dead"), it is the outcome of this step: choose "option" (didn\'t work / No), not new_problem.',
      '  "leave"       - they want to stop or skip this guided fix',
      '  "unclear"     - none of the above',
      'Return strict JSON: {"action":"<option|question|new_problem|leave|unclear>","option":<number or 0>,"confidence":<0 to 1>}',
    ].join('\n');
    const raw = await fastComplete(sys, userMsg, true, 120, 'fast');
    const parsed: any = extractJson(raw);
    const VALID = ['option', 'question', 'new_problem', 'leave', 'unclear'];
    const action = VALID.includes(parsed.action) ? parsed.action : 'unclear';
    const optNum = Number(parsed.option) || 0;
    const maxOpt = kind === 'question' ? options.length : 2;
    return json({
      action: action === 'option' && (optNum < 1 || optNum > maxOpt) ? 'unclear' : action,
      option: optNum >= 1 && optNum <= maxOpt ? optNum : 0,
      confidence: Math.max(0, Math.min(1, Number(parsed.confidence) || 0)),
    });
  }

  // ---------- SPLIT-SECTIONS MODE: partition one document across activity sections ----------
  // A single upload (e.g. a full manual) often covers install + calibrate +
  // troubleshoot at once. The AI assigns PARAGRAPH RANGES of the original text
  // to sections; the server slices the original verbatim — content is never
  // rewritten, only routed. Admin reviews/edits every part before approving.
  if (mode === 'split-sections') {
    const supabase = createClient(SUPABASE_URL, SERVICE_KEY);
    const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
    const { data: who } = await supabase.auth.getUser(token);
    if (!who?.user) return json({ error: 'unauthorized' }, 401);
    const { data: prof } = await supabase.from('profiles').select('role').eq('id', who.user.id).maybeSingle();
    if ((prof as any)?.role !== 'admin') return json({ error: 'admin only' }, 403);

    const subId = ((payload as any).submission_id ?? '').toString();
    if (!subId) return json({ error: 'submission_id required' }, 400);
    const { data: sub, error: sErr } = await supabase
      .from('document_submissions').select('id, title, extracted_text').eq('id', subId).maybeSingle();
    if (sErr || !sub) return json({ error: 'submission not found' }, 404);
    const fullText = ((sub as any).extracted_text ?? '').trim();
    if (fullText.length < 200) return json({ parts: [], note: 'not enough text to split' });

    // Paragraphs: split on blank lines. A short fragment is almost always a
    // HEADING, so glue it FORWARD onto the block it introduces - gluing it
    // backwards ended each section with the NEXT heading.
    const rawParas = fullText.split(/\n\s*\n/).map((p: string) => p.trim()).filter(Boolean);
    const paras: string[] = [];
    let carry = '';
    for (const p of rawParas) {
      if (p.length < 60) { carry = carry ? carry + '\n\n' + p : p; continue; }
      paras.push(carry ? carry + '\n\n' + p : p);
      carry = '';
    }
    if (carry) { if (paras.length) paras[paras.length - 1] += '\n\n' + carry; else paras.push(carry); }
    // Cap what the model sees (~60k chars); everything beyond is truncated.
    let budget = 60_000, cut = paras.length;
    for (let i = 0, used = 0; i < paras.length; i++) {
      used += paras[i].length;
      if (used > budget) { cut = i; break; }
    }
    const visible = paras.slice(0, cut);
    const truncated = cut < paras.length;

    // Sections come from document_types — the one taxonomy (migration 040) — so
    // a type an admin adds ("Technical Data Sheet") is offered to the model here
    // instead of only existing on the upload form. Its hint (047) says what
    // belongs in it; without one the model has only a bare label to go on and
    // falls back to "other".
    const BUILTIN_HINTS: Record<string, string> = {
      install_commission: 'mounting, wiring, first start-up, commissioning',
      configure: 'settings, parameters, menus, communication setup',
      inspect: 'visual checks, routine inspection',
      clean: 'cleaning the sensor/probe',
      calibrate: 'calibration, zero/span, buffers, verification',
      replace: 'replacing the sensor or its parts/consumables',
      troubleshoot_repair: 'faults, error codes, symptoms and fixes, repair',
      maintenance_planning: 'maintenance schedules, intervals, planning',
      other: 'anything that genuinely fits no other section',
    };
    const { data: typeRows } = await supabase
      .from('document_types').select('key, label, hint, sort_order').eq('scope', 'general').order('sort_order');
    const sectionRows = (typeRows ?? []).length
      ? (typeRows as { key: string; label: string; hint?: string | null }[])
      : Object.keys(BUILTIN_HINTS).map((k) => ({ key: k, label: k, hint: null }));
    const SECTION_DEFS = sectionRows.map((r) =>
      `${r.key} — ${r.label}: ${r.hint || BUILTIN_HINTS[r.key] || r.label}`);
    const SECTION_KEYS = sectionRows.map((r) => r.key);

    const sys = [
      'You ROUTE paragraphs of a sensor document to activity sections. You never rewrite content.',
      'Assign CONTIGUOUS paragraph ranges to exactly one section each. Ranges must not overlap.',
      'Skip paragraphs that are pure noise (page headers, tables of contents, legal boilerplate) by not assigning them.',
      'Match content to the section whose description fits it best. Use "other" ONLY when no other section applies — a section named for the content (specifications, datasheet) beats "other" every time.',
      'Respond with strict JSON only.',
    ].join('\n');
    const user = [
      `Document title: ${(sub as any).title ?? ''}`,
      `Sections (use ONLY these keys): ${SECTION_DEFS.join('; ')}`,
      '',
      'Paragraphs (indexed):',
      visible.map((p: string, i: number) => `[${i}] ${p.slice(0, 700)}`).join('\n'),
      '',
      'Return strict JSON: {"assignments":[{"section":"<key>","from":<first paragraph index>,"to":<last paragraph index>}]}',
    ].join('\n');

    const { raw } = await smartComplete(sys, user, { ...smartOpts, maxTokens: 1200 });
    const parsed: any = extractJson(raw);
    const seen = new Set<number>();
    const bySection = new Map<string, string[]>();
    for (const a of (Array.isArray(parsed.assignments) ? parsed.assignments : [])) {
      if (!SECTION_KEYS.includes(a?.section)) continue;
      let from = Math.max(0, Math.floor(a.from ?? -1));
      let to = Math.min(visible.length - 1, Math.floor(a.to ?? -1));
      if (from > to) continue;
      const chunk: string[] = [];
      for (let i = from; i <= to; i++) { if (!seen.has(i)) { seen.add(i); chunk.push(visible[i]); } }
      if (!chunk.length) continue;
      if (!bySection.has(a.section)) bySection.set(a.section, []);
      bySection.get(a.section)!.push(chunk.join('\n\n'));
    }
    const parts = [...bySection.entries()].map(([section, chunks]) => ({ section, content: chunks.join('\n\n') }));
    if (parts.length === 0) return json({ parts: [], note: 'the AI could not partition this document — approve it into one section instead' });
    const coveredChars = [...seen].reduce((n, i) => n + visible[i].length, 0);
    const totalChars = visible.reduce((n, p) => n + p.length, 0);
    return json({
      parts,
      truncated,
      coverage: totalChars ? Math.round((coveredChars / totalChars) * 100) : 0,
      note: truncated ? 'long document — the split covers roughly the first 60,000 characters; review the tail manually' : null,
    });
  }

  // ---------- INVITE-USER MODE: admin invites a teammate by email ----------
  // Sends Supabase's invite email (the link lands on the app, where the
  // RecoveryGate has the invitee set a password) and pre-creates the profile
  // with the chosen role. Service-role write → admin enforced here.
  if (mode === 'invite-user') {
    const supabase = createClient(SUPABASE_URL, SERVICE_KEY);
    const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
    const { data: who } = await supabase.auth.getUser(token);
    if (!who?.user) return json({ error: 'unauthorized' }, 401);
    const { data: prof } = await supabase.from('profiles').select('role').eq('id', who.user.id).maybeSingle();
    if ((prof as any)?.role !== 'admin') return json({ error: 'admin only' }, 403);

    const email = ((payload as any).email ?? '').toString().trim().toLowerCase();
    const role = ['viewer', 'uploader', 'admin'].includes((payload as any).role) ? (payload as any).role : 'viewer';
    const fullName = ((payload as any).full_name ?? '').toString().slice(0, 120).trim() || null;
    if (!/^[^@\s]+@digitalpaani\.com$/.test(email)) return json({ error: 'use a @digitalpaani.com email' }, 400);

    const redirectTo = 'https://mihirsethidp.github.io/InternalTool/';
    const { data: invited, error: invErr } = await supabase.auth.admin.inviteUserByEmail(email, { redirectTo });
    if (invErr) {
      // Most common: the user already exists.
      const msg = /already/i.test(invErr.message) ? 'That email already has an account.' : invErr.message;
      return json({ error: msg }, 400);
    }
    const uid = invited?.user?.id;
    if (uid) {
      await supabase.from('profiles').upsert({ id: uid, email, role, full_name: fullName });
    }
    return json({ ok: true, email, role });
  }

  if (!query) return json({ error: 'empty query' }, 400);

  // Everything past this point (docs answers, web fallback, route matching,
  // match-issue) reads verified documentation and spends an LLM call, so it
  // requires a SIGNED-IN user. The anon key alone is not enough — it ships in
  // the browser bundle, which left the whole corpus on an open endpoint.
  {
    const supabaseAuth = createClient(SUPABASE_URL, SERVICE_KEY);
    const authToken = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
    const { data: caller } = await supabaseAuth.auth.getUser(authToken);
    if (!caller?.user) return json({ error: 'unauthorized' }, 401);
  }

  // ---------- ROUTE MODE: infer the sensor TYPE (category) from the symptom ----------
  // Powers the elicitation layer: rank which sensor categories the user's
  // free-text problem likely belongs to, so the chatbot can lead with the right
  // type instead of demanding a make/model.
  if (mode === 'route') {
    const supabase = createClient(SUPABASE_URL, SERVICE_KEY);
    // Only categories with APPROVED, INDEXED content are useful targets. The
    // old query filtered on sensor_models.is_general = false, i.e. catalogue
    // presence — so a sensor added ahead of its document being approved put
    // its category on the menu, and every answer scoped there could only be a
    // refusal. Route to what we can actually answer from.
    // One row per LIVE reference with content (34 today), not per search chunk:
    // PostgREST caps any response at 1,000 rows regardless of .limit(), and once
    // the chunk table passed 1,000 the categories whose chunks sorted last —
    // Datalogger, Turbidity, DO … — silently fell off the menu.
    // Select ids only: pulling every reference's content_markdown (1 MB) just
    // to apply the non-empty filter cost over a second per message.
    const [{ data: chunkRows, error: rErr }, { data: issueRows }] = await Promise.all([
      supabase
        .from('consolidated_docs')
        .select('id, sensor_models(category_id, sensor_categories(id, name, aliases))')
        .is('deleted_at', null)
        .neq('content_markdown', '')
        .limit(1000),
      // The curated issue list rides along in the same prompt, so the client
      // no longer needs a second round-trip (match-issue) to pick one.
      supabase.from('issues').select('id, label, aliases, sensor_category_id').limit(200),
    ]);
    if (rErr) { console.error('route catalog error', rErr); return json({ error: 'catalog lookup failed' }, 500); }
    const catMap = new Map<string, { name: string; aliases: string[] }>();
    for (const row of (chunkRows ?? []) as any[]) {
      const sm = Array.isArray(row.sensor_models) ? row.sensor_models[0] : row.sensor_models;
      const cat = sm ? (Array.isArray(sm.sensor_categories) ? sm.sensor_categories[0] : sm.sensor_categories) : null;
      if (cat?.id) catMap.set(cat.id, { name: cat.name, aliases: Array.isArray(cat.aliases) ? cat.aliases : [] });
    }
    // Sub-category terms from the master list go to the model as "also called",
    // so "MLSS probe" or "magmeter" routes without the formal category name.
    const cats = [...catMap.entries()].map(([id, v], i) => ({ idx: i + 1, id, name: v.name, aliases: v.aliases }));
    if (cats.length === 0) return json({ categories: [], top: null });

    // The user may be vague, non-technical, or misspell things ("presure senser
    // not workng") — the model normalizes that AND extracts intent + any
    // make/model actually mentioned, so the client can scope without re-asking.
    const sys = [
      'You interpret a water/wastewater technician\'s free-text message. The writer may be non-technical, vague, use Hinglish, or misspell words — interpret charitably.',
      'Map it to the most likely DEVICE TYPE (choosing only from the numbered list — it mixes sensors with site electronics such as the UPS, the camera and the datalogger), classify the INTENT, and extract any make/model the message itself mentions.',
      'The datalogger is the PLC-to-cloud bridge: a message that the plant, site or dashboard has stopped reporting, or that data is not coming or not updating, is about the Datalogger — not about a sensor.',
      'Respond with strict JSON only.',
    ].join('\n');
    const issues = ((issueRows ?? []) as any[]).map((i, k) => ({ idx: k + 1, id: i.id as string, label: String(i.label), aliases: Array.isArray(i.aliases) ? i.aliases as string[] : [] }));
    const user = [
      `Device types (numbered):\n${cats.map((c) => `${c.idx}. ${c.name}${c.aliases.length ? ` (also called: ${c.aliases.slice(0, 14).join(', ')})` : ''}`).join('\n')}`,
      '',
      issues.length ? `Known issues (lettered by number):\n${issues.map((i) => `I${i.idx}. ${i.label}${i.aliases.length ? ` (${i.aliases.slice(0, 8).join(', ')})` : ''}`).join('\n')}\n` : '',
      `Technician's message: ${query}`,
      '',
      'Return strict JSON: {"ranking": [<type numbers, most likely first, up to 4>], "confidence": <0 to 1 that the top type is correct>,',
      ' "intent": "<troubleshoot | howto | info | other>",',
      '   (howto = they want a PROCEDURE: how to connect, install, wire, configure, calibrate, clean, replace, pair, set up — even if phrased as "share/send/give me the steps"; troubleshoot = something is wrong and they want it fixed; info = a fact, a contact, a specification)',
      ' "issue": <the I-number of the known issue the message plausibly describes, or 0 if none — never guess for vague messages>,',
      ' "vague": <true if the message gives NO concrete symptom, parameter, or model — just "broken/not working"-style complaints — so the assistant should ask what the sensor is doing>,',
      ' "normalized": "<the message restated as one clear English problem statement>",',
      ' "problems": [{"text": "<one distinct problem, restated in plain English in the writer\'s own order>", "type": <its type number from the list, or 0 if unclear>}],',
      '   (split ONLY when the message describes different devices or unrelated faults; one device with related symptoms — "UPS beeping and red light" — is ONE problem; a single problem gives a one-element list)',
      ' "make": "<manufacturer name if the message mentions one, else empty string>",',
      ' "model": "<model number/name if the message mentions one, else empty string>"}',
    ].join('\n');
    // Deterministic pre-router for the site electronics. Operators describe
    // these by effect ("plant stopped sending data", "site offline"), and the
    // model keeps reading "plant" as process equipment however the prompt is
    // worded. A hit is forced to the top; the model still supplies intent,
    // vagueness and the normalized restatement.
    const qLower = query.toLowerCase();
    const RULES: { name: string; re: RegExp }[] = [
      { name: 'Datalogger', re: /(datalogger|data logger|raspberry|\brpi\b|\bgateway\b|telemetry|((plant|site|station)[^.]{0,20}offline)|offline since|((plant|site|station|dashboard|portal|cloud)[^.]{0,40}(not|no|stopped|stop|nahi|band)[^.]{0,30}(report|send|updat|data|value|reading|show))|((data|values|readings)[^.]{0,30}(not|no|nahi|stopped)[^.]{0,20}(coming|arriv|updat|show|aa rah|report|send)))/ },
      { name: 'UPS', re: /(\bups\b|battery backup|power backup|\binverter\b|backup time|beeping)/ },
      { name: 'Camera', re: /(\bcamera\b|\bcctv\b|ezviz|live view|live feed)/ },
      // The multi-parameter analyser goes by its regulatory name in the field.
      { name: 'Water Quality Analyser', re: /(\bocems\b|\bcems\b|water analy[sz]er|effluent monitoring|\bwqa\b|multi.?param)/ },
    ];
    const forced = RULES.map((r) => (r.re.test(qLower) ? [...catMap.entries()].find(([, v]) => v.name === r.name) : null)).find(Boolean) ?? null;

    const raw = await fastComplete(sys, user, true, 900, 'fast');
    // extractJson (not raw JSON.parse) because the Claude fallback has no
    // response_format and may wrap the object in prose or fences.
    const parsed: any = extractJson(raw);
    const ranking: number[] = Array.isArray(parsed.ranking) ? parsed.ranking : [];
    const pickedIssue = issues.find((i) => i.idx === Number(parsed.issue)) ?? null;
    let ordered = ranking.map((n) => cats.find((c) => c.idx === Number(n))).filter(Boolean) as { id: string; name: string }[];
    if (forced) ordered = [{ id: forced[0], name: forced[1].name }, ...ordered.filter((c) => c.id !== forced[0])];
    // Append any categories the model didn't rank, so the full set is still offered.
    for (const c of cats) if (!ordered.find((o) => o.id === c.id)) ordered.push({ id: c.id, name: c.name });
    const confidence = forced ? Math.max(0.9, Math.min(1, Number(parsed.confidence) || 0)) : Math.max(0, Math.min(1, Number(parsed.confidence) || 0));
    const VALID_INTENTS = ['troubleshoot', 'howto', 'info', 'other'];
    return json({
      categories: ordered.map((c) => ({ id: c.id, name: c.name })),
      top: ordered[0] ? { id: ordered[0].id, name: ordered[0].name, confidence } : null,
      intent: VALID_INTENTS.includes(parsed.intent) ? parsed.intent : 'other',
      vague: parsed.vague === true,
      // Curated issue matched in the same call (null when vague or none).
      issue_id: parsed.vague === true ? null : (pickedIssue?.id ?? null),
      normalized: String(parsed.normalized ?? '').slice(0, 300) || null,
      // Distinct problems in one message — the client queues them one at a time.
      problems: (Array.isArray(parsed.problems) ? parsed.problems : [])
        .map((p: any) => { const c = cats.find((x) => x.idx === Number(p?.type)); return { text: String(p?.text ?? '').slice(0, 300).trim(), category_id: c?.id ?? null, category_name: c?.name ?? null }; })
        .filter((p: any) => p.text)
        .slice(0, 10),
      slots: {
        make: String(parsed.make ?? '').slice(0, 80) || null,
        model: String(parsed.model ?? '').slice(0, 80) || null,
      },
    });
  }

  // ---------- WEB MODE: search the web (Tavily) → synthesize with Groq ----------
  // Used as an explicit fallback when the verified docs don't answer the
  // question. The result is clearly labelled as unverified web content client-side.
  if (mode === 'web') {
    const TAVILY_API_KEY = Deno.env.get('TAVILY_API_KEY');
    if (!TAVILY_API_KEY) return json({ error: 'server not configured (TAVILY_API_KEY missing)' }, 500);

    let results: { title: string; url: string; content: string }[] = [];
    try {
      const tRes = await fetch('https://api.tavily.com/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          api_key: TAVILY_API_KEY,
          query: `${query} water wastewater sensor troubleshooting`,
          search_depth: 'basic',
          max_results: 5,
          include_answer: false,
        }),
      });
      if (!tRes.ok) {
        console.error('tavily error', tRes.status, await tRes.text());
        return json({ error: 'web search failed', status: tRes.status }, 502);
      }
      const tBody = await tRes.json();
      results = (tBody.results ?? []).map((r: any) => ({ title: r.title, url: r.url, content: r.content ?? '' }));
    } catch (e) {
      console.error('tavily fetch threw', e);
      return json({ error: 'web search failed' }, 502);
    }

    const sources = results.map((r) => ({ title: (r.title ?? '').trim() || r.url, url: r.url }));
    if (results.length === 0) return json({ answer: null, source: 'web', sources: [] });

    const webContext = results.map((r, i) => `[${i + 1}] ${r.title} (${r.url})\n${r.content}`).join('\n\n');
    const webUser = ['Web results:', webContext, '', `Technician's question: ${query}`, '', 'Answer:'].join('\n');
    const webAnswer = await fastComplete(WEB_SYSTEM_PROMPT + langLine((payload as any).lang), webUser);
    return json({ answer: webAnswer?.trim() || null, source: 'web', sources });
  }

  // ---------- 1. Retrieve verified content ----------
  // chat_retrieve requires EVERY word of the search text, and only falls back
  // to any-word matching when that finds nothing. So "how to start ups"
  // matched two passages containing "how" (a "Before you start" note) and
  // never reached "Press and hold ON … to power on the UPS". Question and
  // filler words are dropped from the SEARCH text only; the model still sees
  // the full question.
  //
  // Hybrid retrieval (2026-11-11). Once search matched word stems (migration
  // 059) the all-words match found far more passages, and ts_rank — which
  // rewards a word repeating — promoted WPS pages for "configure wi-fi router"
  // and a single WPS passage for "Archer_MR200 ip address" (the login page
  // never names the model). So:
  //  1. In a scope, words that only name the device (category, aliases, make,
  //     model) are dropped — the scope already does that job.
  //  2. Candidates = the all-words match ∪ each content word on its own.
  //  3. Rank by how many DISTINCT question words a passage covers, then by
  //     whether it matched all words, then ts_rank; table-of-contents and
  //     page-marker fragments are skipped.
  const supabase = createClient(SUPABASE_URL, SERVICE_KEY);
  const scopeWords = await deviceWordsFor(supabase, sensorModelId, categoryId);
  const contentWords = [...new Set(searchText(query).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 2 && !SEARCH_FILLER.has(w) && !scopeWords.has(w)))];
  const allQ = contentWords.join(' ') || searchText(query) || query;
  const rpc = (q: string, limit: number) => supabase.rpc('chat_retrieve', { q, p_sensor_model_id: sensorModelId, p_category_id: categoryId, p_limit: limit });
  const [all, ...singles] = await Promise.all([
    rpc(allQ, 12),
    ...(contentWords.length > 1 ? contentWords.slice(0, 6).map((w) => rpc(w, 6)) : []),
  ]);
  if (all.error) {
    console.error('chat_retrieve error', all.error);
    return json({ error: 'retrieval failed' }, 500);
  }
  const TOC = /(\.\s?){8,}|(\s\.){8,}/;
  const cand = new Map<string, Chunk & { inAll: boolean; cover: number }>();
  const add = (rows: any[] | null, inAll: boolean) => {
    for (const c of (rows ?? []) as Chunk[]) {
      const text = String(c.chunk_text ?? '');
      if (TOC.test(text) || text.replace(/\[Page \d+\]/g, '').trim().length < 60) continue;
      const key = `${c.document_id}|${c.section}|${text.slice(0, 80)}`;
      const lower = text.toLowerCase();
      const cover = contentWords.filter((w) => lower.includes(w.length > 5 ? w.slice(0, w.length - 2) : w)).length;
      const prev = cand.get(key);
      if (prev) { prev.inAll = prev.inAll || inAll; continue; }
      cand.set(key, { ...c, inAll, cover });
    }
  };
  add(all.data, true);
  for (const s of singles) add((s as any).data, false);
  // "specifications" rarely appears inside a spec table ("Range 0-1000 mg/L",
  // "1080p"): for a spec question, also offer the device's data-sheet section.
  if (/\b(spec|specs|specification|specifications|datasheet|rating|ratings|range|capacity|dimension|dimensions|weight|accuracy|resolution)\b/i.test(query) && (sensorModelId || categoryId)) {
    let models: string[] = sensorModelId ? [sensorModelId] : [];
    if (!sensorModelId) { const { data: ms } = await supabase.from('sensor_models').select('id').eq('category_id', categoryId).limit(100); models = ((ms ?? []) as any[]).map((m) => m.id); }
    if (models.length) {
      const { data: tds } = await supabase.from('consolidated_doc_chunks').select('chunk_text, section, consolidated_doc_id, sensor_model_id, consolidated_docs(id, sensor_models(model_no, sensor_makes(name)))').in('sensor_model_id', models).eq('section', 'tds').limit(6);
      const rows = ((tds ?? []) as any[]).map((c) => { const sm = c.consolidated_docs?.sensor_models; const mk = Array.isArray(sm?.sensor_makes) ? sm.sensor_makes[0] : sm?.sensor_makes; return { document_id: c.consolidated_doc_id, document_title: `${mk?.name ?? ''} ${sm?.model_no ?? ''}`.trim(), section: 'tds', chunk_text: c.chunk_text, rank: 0, match_kind: 'section' }; });
      add(rows, false);
      for (const r of rows) { const k = `${r.document_id}|tds|${String(r.chunk_text).slice(0, 80)}`; const v = cand.get(k); if (v) v.cover += 1; }
    }
  }
  const wordRanked = [...cand.values()]
    .sort((a, b) => (b.cover - a.cover) || (Number(b.inAll) - Number(a.inAll)) || ((b as any).rank - (a as any).rank));

  // Semantic search (migration 061). The question's meaning vector finds the
  // closest passages in the same scope; the two lists are merged by
  // reciprocal rank (a passage high in either list rises, one high in both
  // rises most). { retrieval: 'keyword' } skips it — the test set uses that
  // to measure the difference. Any failure here = word search alone.
  let chunks = wordRanked.slice(0, 8) as Chunk[];
  const retrieval = (payload as any).retrieval === 'keyword' ? 'keyword' : 'hybrid';
  if (retrieval === 'hybrid') {
    const qv = await embed(query);
    const sem = qv ? await supabase.rpc('chat_retrieve_semantic', { q_embedding: vecLiteral(qv), p_sensor_model_id: sensorModelId, p_category_id: categoryId, p_limit: 10 }) : null;
    if (sem?.error) console.error('chat_retrieve_semantic error', sem.error);
    const semRows = ((sem?.data ?? []) as Chunk[]).filter((c) => {
      const text = String(c.chunk_text ?? '');
      // gte-small scores almost anything ≥0.7; below ~0.78 is noise for this library.
      return !TOC.test(text) && text.replace(/\[Page \d+\]/g, '').trim().length >= 60 && c.rank >= 0.78;
    });
    if (semRows.length) {
      const keyOf = (c: Chunk) => `${c.document_id}|${c.section}|${String(c.chunk_text).slice(0, 80)}`;
      const K = 8;
      const score = new Map<string, { c: Chunk; s: number }>();
      wordRanked.slice(0, 20).forEach((c, i) => score.set(keyOf(c), { c, s: 1 / (K + i + 1) }));
      semRows.forEach((c, i) => {
        const k = keyOf(c);
        const prev = score.get(k);
        if (prev) prev.s += 1 / (K + i + 1);
        else score.set(k, { c, s: 1 / (K + i + 1) });
      });
      chunks = [...score.values()].sort((a, b) => b.s - a.s).slice(0, 8).map((x) => x.c);
    }
  }

  if (chunks.length === 0) {
    // Nothing in the library — let the client show its "not documented" fallback.
    return json({ answer: null, grounded: false, citations: [] });
  }

  // Group chunks into passages by (document, section) so the bracket numbers in
  // the prompt line up exactly 1:1 with the citations the client renders.
  interface Passage { document_id: string; document_title: string; section: string; text: string }
  const passages: Passage[] = [];
  const byKey = new Map<string, Passage>();
  for (const c of chunks) {
    const key = `${c.document_id}|${c.section}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.text += '\n' + c.chunk_text.trim();
    } else {
      const p: Passage = {
        document_id: c.document_id,
        document_title: c.document_title.trim(),
        section: c.section,
        text: c.chunk_text.trim(),
      };
      byKey.set(key, p);
      passages.push(p);
    }
  }

  // Budget the context. Some sections are whole chapters (one camera query
  // pulled 46 KB ≈ 11,500 tokens), which blows the answer model's 8,000
  // tokens-per-minute bucket outright and lands on the slow fallback. Best
  // passages come first from chat_retrieve, so trim from the tail.
  const PASSAGE_CAP = 3200;
  const TOTAL_CAP = 13000;
  let budget = TOTAL_CAP;
  for (const p of passages) {
    const t = p.text.length > PASSAGE_CAP ? p.text.slice(0, PASSAGE_CAP) + ' …' : p.text;
    p.text = t.length > budget ? (budget > 400 ? t.slice(0, budget) + ' …' : '') : t;
    budget = Math.max(0, budget - p.text.length);
  }
  const kept = passages.filter((p) => p.text);
  passages.length = 0; passages.push(...kept);

  const citations = passages.map((p) => ({
    document_id: p.document_id,
    document_title: p.document_title,
    section: p.section,
  }));

  // ---------- 2. Build the grounded prompt ----------
  const context = passages
    .map((p, i) => {
      const label = SECTION_LABEL[p.section] ?? p.section;
      return `[${i + 1}] Source: ${p.document_title} — ${label}\n${p.text}`;
    })
    .join('\n\n');

  const userPrompt = [
    'Reference passages:',
    context,
    '',
    `Technician's question: ${query}`,
    '',
    'Answer:',
  ].join('\n');

  // ---------- 3. Answer (Groq, with Claude as the automatic fallback) ----------
  const answer = await fastComplete(SYSTEM_PROMPT + langLine((payload as any).lang), userPrompt, false, 900);
  if (answer === null) {
    console.error('docs answer: every provider failed');
    return json({ error: 'model call failed' }, 502);
  }

  if (!answer || !answer.trim()) {
    return json({ answer: null, grounded: false, citations });
  }

  // The model may return the refusal sentence verbatim. That is a not-found,
  // not a grounded answer — saying otherwise attaches sources to a non-answer.
  // (The pattern used to read `isn.?ts+documenteds+yet` — its \s escapes had
  // been lost, so it never matched and refusals were returned as answers
  // with sources attached. The client caught them; now the server does too.)
  if (/isn.?t\s+documented\s+yet/i.test(answer)) {
    return json({ answer: null, grounded: false, citations: [] });
  }
  return json({ answer: answer.trim(), grounded: true, citations });
});
