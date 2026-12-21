// What the chat would show for one message — the app's OWN matching code,
// called in the same order as ChatDrawer.send() (2026-12-14). Keep the two
// in step: when the drawer's order changes, change it here too.
// Differences, on purpose: no plant register (the eval runs without a plant),
// no live UI, and the AI answer call can be told which retrieval to use.
import { supabase } from '../src/lib/supabase';
import { conversationalReply, isVagueQuery } from '../src/lib/chatIntent';
import { isProcedureRequest, isContactRequest, contactSkillHint, isDocumentRequest, normalizeFieldPhrasing, isDefeatRequest, displayCodes, mentionsCode, fixText } from '../src/lib/requestIntent';
import { matchFlows, scoreFlow, fetchContacts, contactsForSkill } from '../src/lib/flows';
import { fetchIssues, matchIssueClient, issuePlausible, issueQueueInfo } from '../src/lib/issues';
import { loadCategories, deviceWordsFrom, namedCategory, hasSymptomWord } from '../src/lib/deviceWords';
import { loadModels, namedModel } from '../src/lib/modelNames';
import { correctSpelling } from '../src/lib/lexicon';

export { supabase };

export type Outcome = 'answer' | 'not-found' | 'fix' | 'contact' | 'references' | 'safety' | 'no-docs' | 'multi' | 'smalltalk' | 'probe' | 'service-down';
export interface Result {
  outcome: Outcome;
  category: string | null;
  model: string | null;
  fixes: string[];
  issue: string | null;
  answer: string | null;
  sources: string[];
  contacts: string[];
  references: string[];
  ms: number;
  note?: string;
}

type Scope = { categoryId: string; label: string; modelId?: string | null } | null;

async function categoryHasDocs(catId: string): Promise<boolean> {
  const { data } = await supabase.from('sensor_models').select('id, consolidated_docs(content_markdown, deleted_at)').eq('category_id', catId).limit(200);
  return ((data ?? []) as any[]).some((m) => (Array.isArray(m.consolidated_docs) ? m.consolidated_docs : [m.consolidated_docs]).some((d: any) => d && !d.deleted_at && d.content_markdown));
}

export async function runMessage(q: string, opts: { scope?: string | null; retrieval?: 'keyword' | 'hybrid' } = {}): Promise<Result> {
  const t0 = Date.now();
  const cats = await loadCategories();
  const res = (r: Partial<Result> & { outcome: Outcome }): Result => ({ category: null, model: null, fixes: [], issue: null, answer: null, sources: [], contacts: [], references: [], ms: Date.now() - t0, ...r });
  let scope: Scope = null;
  if (opts.scope) { const c = cats.find((x) => x.name.toLowerCase() === opts.scope!.toLowerCase()); if (c) scope = { categoryId: c.id, label: c.name }; }

  if (isDefeatRequest(q)) return res({ outcome: 'safety' });
  if (conversationalReply(q)) return res({ outcome: 'smalltalk' });

  let mq = q;
  try { mq = (await correctSpelling(q)).text; } catch { /* raw query */ }
  mq = normalizeFieldPhrasing(mq);
  const named = namedCategory(mq, cats);
  if (scope && named && named.id !== scope.categoryId) scope = null;
  const nm = namedModel(mq, await loadModels());
  if (nm) scope = { categoryId: nm.categoryId, label: nm.label, modelId: nm.id };
  const dWords = deviceWordsFrom(cats);
  const symptomOnly = mq.split(/\s+/).filter((w) => !dWords.has(w.toLowerCase().replace(/[^a-z0-9]/g, ''))).join(' ');
  let vague = isVagueQuery(mq) || (!!named && (symptomOnly.trim() === '' || isVagueQuery(symptomOnly)));
  const catName = (id?: string | null) => cats.find((c) => c.id === id)?.name ?? null;

  if (isDocumentRequest(mq)) {
    const catId = scope?.categoryId ?? named?.id;
    if (catId) {
      const { data } = await supabase.from('consolidated_docs').select('content_markdown, sensor_models!inner(model_no, name, is_general, category_id, sensor_makes(name))').eq('sensor_models.category_id', catId).is('deleted_at', null).neq('content_markdown', '');
      const refs = ((data ?? []) as any[]).filter((d) => (d.content_markdown ?? '').length > 50).map((d) => {
        const sm = d.sensor_models; const mk = Array.isArray(sm?.sensor_makes) ? sm.sensor_makes[0] : sm?.sensor_makes;
        return sm?.is_general ? `${sm.name ?? sm.model_no}` : `${mk?.name ?? ''} ${sm?.model_no ?? ''}`.trim();
      });
      if (refs.length) return res({ outcome: 'references', category: catName(catId), references: refs });
    }
  }
  if (isContactRequest(mq)) {
    const all = (await fetchContacts()).filter((c) => c.person_name || c.contact);
    const skill = contactSkillHint(mq);
    const ql = ` ${mq.toLowerCase().replace(/[^a-z0-9]+/g, ' ')} `;
    const { data: makes } = await supabase.from('sensor_makes').select('id, name');
    const hit = ((makes ?? []) as any[]).filter((m) => m.name.toLowerCase().replace(/[()/+&]/g, ' ').split(/\s+/).filter((w: string) => w.length >= 3).some((w: string) => ql.includes(` ${w} `)));
    let list = hit.length === 1 ? all.filter((c) => c.make_id === hit[0].id) : skill ? contactsForSkill(all, skill, {}) : all.filter((c) => !c.make_id);
    if (skill && hit.length === 1) list = list.filter((c) => c.skill_key === skill);
    if (hit.length !== 1 && !skill) {
      const catId = named?.id ?? scope?.categoryId;
      if (catId) {
        const { data: ms } = await supabase.from('sensor_models').select('make_id').eq('category_id', catId).eq('is_general', false);
        const mks = new Set(((ms ?? []) as any[]).map((m) => m.make_id));
        list = [...all.filter((c) => c.make_id && mks.has(c.make_id)), ...list];
      }
    }
    if (list.length) return res({ outcome: 'contact', contacts: list.map((c) => `${c.label} ${c.person_name ?? ''} ${c.contact ?? ''} ${c.make_name ?? ''}`) });
  }
  let procedure = isProcedureRequest(mq);
  let routeIssueId: string | null | undefined;
  if (!scope) {
    const { data: r, error } = await supabase.functions.invoke('chat-answer', { body: { mode: 'route', query: mq } });
    if (error || !r) return res({ outcome: 'service-down', note: 'route failed' });
    if ((r.problems ?? []).length >= 2) return res({ outcome: 'multi' });
    if (r.vague === true && !hasSymptomWord(mq, cats)) vague = true;
    if (r.intent === 'howto') procedure = true;
    if (r.issue_id !== undefined) routeIssueId = r.issue_id;
    if (r.normalized) mq = r.normalized;
    let top = r.top;
    const named2 = namedCategory(q, cats);
    if (named2 && named2.id !== top?.id) top = { id: named2.id, name: named2.name, confidence: 0.95 };
    if (top && top.confidence >= 0.6) {
      if (!(await categoryHasDocs(top.id))) return res({ outcome: 'no-docs', category: top.name });
      scope = { categoryId: top.id, label: top.name };
    }
  }
  if (scope && !scope.modelId && !(await categoryHasDocs(scope.categoryId))) return res({ outcome: 'no-docs', category: scope.label });
  if (vague && !procedure) return res({ outcome: 'probe', category: catName(scope?.categoryId) });

  const issues = await fetchIssues(scope?.categoryId ?? null);
  const clientIssue = matchIssueClient(mq, issues, dWords);
  const codes = displayCodes(q, dWords);
  const flows = (await matchFlows(mq, { categoryId: scope?.categoryId ?? null, modelId: scope?.modelId ?? null }, dWords)).filter((f) => !codes.length || mentionsCode(codes, [fixText(f)]));
  const flow = flows[0] ?? null;
  const routeIssue = routeIssueId ? issues.find((i) => i.id === routeIssueId) ?? null : null;
  let issue = clientIssue ?? (routeIssue && issuePlausible(mq, routeIssue, dWords) ? routeIssue : null);
  if (issue && !clientIssue && flow && scoreFlow(mq, flow, dWords) >= 0.75) {
    const linked = await issueQueueInfo(issue.id).catch(() => null);
    if (!linked?.flows.some((f) => f.id === flow.id)) issue = null;
  }
  if (issue && codes.length) {
    const linked = await issueQueueInfo(issue.id).catch(() => null);
    if (!mentionsCode(codes, [issue.label, ...(issue.aliases ?? []), ...(linked?.flows ?? []).map(fixText)])) issue = null;
  }
  if (issue && !procedure) {
    const info = await issueQueueInfo(issue.id);
    if (info.flows.length) return res({ outcome: 'fix', category: catName(scope?.categoryId), model: scope?.modelId ? scope.label : null, issue: issue.label, fixes: info.flows.map((f) => f.title) });
  }
  if (flow && !procedure) return res({ outcome: 'fix', category: catName(scope?.categoryId), model: scope?.modelId ? scope.label : null, fixes: flows.map((f) => f.title) });

  const { data: a, error: aErr } = await supabase.functions.invoke('chat-answer', {
    body: { query: mq, sensor_model_id: scope?.modelId ?? null, category_id: scope?.categoryId ?? null, lang: 'en', retrieval: opts.retrieval },
  });
  if (aErr || !a || (a as any).error) return res({ outcome: 'service-down', category: catName(scope?.categoryId), note: (a as any)?.error ?? aErr?.message });
  const ans = (a as any).answer as string | null;
  const refused = !ans || /isn.?t\s+documented\s+yet/i.test(ans);
  return res({
    outcome: refused ? 'not-found' : 'answer', category: catName(scope?.categoryId), model: scope?.modelId ? scope.label : null,
    answer: refused ? null : ans, sources: ((a as any).citations ?? []).map((c: any) => `${String(c.document_title).trim()} / ${c.section}`),
  });
}
