import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import i18n from '../i18n';
import { X, Send, ArrowRight, MapPin, Layers, Zap, ExternalLink, ChevronDown, Sparkles, Bot, Trash2, Wrench, Cpu, Globe, Compass, CheckCircle2, PhoneCall, GitBranch, Phone, Mic, Undo2, Volume2, VolumeX, Loader2 } from 'lucide-react';
import { speak, stopSpeaking, ttsSupported } from '../lib/tts';
import { translateFlowDefinition } from '../lib/translateFlow';
import { startRecording, recordingSupported, MAX_RECORDING_MS, type Recorder } from '../lib/speech';
import { supabase } from '../lib/supabase';
import { runSearch } from '../lib/search';
import { logUnanswered, logEvent } from '../lib/telemetry';
import { SECTION_LABEL, parseSections } from '../lib/consolidated';
import { renderMarkdown, normalizeAnswerSteps } from '../lib/markdown';
import { stripCitationMarkers } from '../lib/text';
import { conversationalReply, isVagueQuery } from '../lib/chatIntent';
import { isProcedureRequest, isContactRequest, contactSkillHint, isDocumentRequest, normalizeFieldPhrasing, isDefeatRequest, displayCodes, mentionsCode, fixText } from '../lib/requestIntent';
import { flowToSteps } from '../lib/flowSteps';
import { interpretFlowReplyLocal, flowReplyLabel, flowReplyNext, type FlowReply } from '../lib/flowReply';
import { matchRule, type RouteMatch } from '../lib/routing';
import { scoreFlow, matchFlows, getNode, failTarget, fetchContacts, contactsForSkill, type DiagnosticFlow, type FlowNode, type EscalationContact } from '../lib/flows';
import { fetchIssues, matchIssueClient, issuePlausible, issueQueueInfo, filterQueueForModel, type Issue, type IssueQueueInfo } from '../lib/issues';
import { loadCategories, deviceWordsFrom, namedCategory, hasSymptomWord } from '../lib/deviceWords';
import { loadModels, namedModel } from '../lib/modelNames';
import { usePlant, usePlantDevices, devicesInCategory, deviceLabel, deviceNoun } from '../lib/plant';
import PlantSwitcher from './PlantSwitcher';
import { correctSpelling } from '../lib/lexicon';
import { useAuth } from '../lib/auth';
import AnswerFeedback from './AnswerFeedback';
import TicketModal from './TicketModal';
import type { SubmissionSection } from '../lib/types';

interface Hit {
  document_id: string;
  document_title: string;
  section: SubmissionSection;
  snippet: string;
  rank: number;
  /** Full text of the matched work-type section, fetched lazily for inline display. */
  sectionBody?: string;
}
interface Citation {
  document_id: string;
  document_title: string;
  section: SubmissionSection;
}
type Turn =
  | { role: 'user'; text: string }
  | {
      role: 'bot';
      query: string;
      loading?: boolean;
      narrowedLabel?: string;
      // Plain conversational reply (greeting / thanks / "move on" etc.) — no
      // doc search, no answer card, no feedback/sources.
      note?: string;
      // The service could not be reached: the note explains, this re-sends.
      retry?: string;
      // AI mode (Gemini RAG via the chat-answer Edge Function):
      answer?: string | null;
      citations?: Citation[];
      // Retrieval-fallback mode (used when the Edge Function isn't available):
      hits?: Hit[];
      // Web fallback (Tavily + Groq), fetched on demand from the not-found card:
      webLoading?: boolean;
      webAnswer?: { answer: string; sources: { title: string; url: string }[] } | null;
      // Router layer: an approved problem→procedure rule matched this question.
      routed?: RouteMatch | null;
      // Probe turn: the message was too vague to answer ("sensor not working"),
      // so ask what it's doing instead of dumping a generic answer. Options are
      // tappable symptom chips sourced from approved flows/rules in scope.
      probe?: { text: string; options: string[] };
      // Several problems in one message: list them, ask which first.
      multi?: { items: Problem[] };
      // Elicitation before a flow queue starts: confirm the matched issue with
      // the user, or ask which make/model when the fix genuinely depends on it
      // (model-specific flows exist). The bot never jumps straight into a flow.
      elicit?: { text: string; chips: ElicitChip[] };
      // Directory answer: "whom do I call / EZVIZ contact details" — resolved
      // from the escalation directory, not the documentation.
      contactCard?: { title: string; contacts: EscalationContact[] };
      // A procedure answer for which a guided walk-through also exists —
      // offered as one chip under the steps instead of forced on the user.
      offerGuide?: GuideOffer;
      // Mid-flow aside: a question answered without leaving the flow (the
      // step is re-shown right after this turn).
      aside?: boolean;
      // The re-shown step after an aside or an unclear typed reply.
      flowResume?: boolean;
      // Mid-flow: the typed message looked like a different problem — confirm
      // before abandoning the fix in progress.
      leaveFlow?: { newQuery: string };
      // The device is known but the library has NO documentation for its
      // type yet — say so plainly (web answer / ticket), no device picker.
      noDocsFor?: string;
      // "Just give me the steps": one matched fix written out from its
      // approved definition; `flows` holds every matching fix in order.
      steps?: { flows: DiagnosticFlow[]; index: number; markdown: string; origQuery: string };
      // Diagnostic flow runner: this turn shows one node of an approved flow.
      flowNode?: FlowNode;
      flowTitle?: string; // set on the first node so the user sees which flow started
      flowTerminal?: boolean; // resolve/escalate — end of the run (feedback shows here)
      // An escalation whose contact depends on the make we do not know yet:
      // the makes that HAVE a contact for this skill, offered as chips.
      escalateMakeChoices?: { makeId: string; makeName: string; modelId: string | null; categoryName: string }[];
      queuePos?: { index: number; total: number; issueLabel: string }; // "Fix k of N" when an issue queue is running
      escalateContacts?: EscalationContact[]; // resolved directory entries (make/global/per-plant)
    };


// 'steps' = "just give me the procedure" — the RAG answer instead of the flow.
type ElicitChip = { label: string; act: 'start' | 'reject' | 'model' | 'unsure' | 'steps'; modelId?: string };

// A guided flow that matched a PROCEDURE request. Not started automatically:
// the steps come first, the walk-through is one tap away.
type GuideOffer =
  | { kind: 'flow'; flow: DiagnosticFlow; origQuery: string }
  | { kind: 'issue'; issue: Issue; info: IssueQueueInfo; origQuery: string };

// Result of one assistant turn: either a synthesized answer (+ citations) from
// the Edge Function, or — if that isn't deployed/available — retrieval hits.
interface AssistantResult {
  answer: string | null;
  citations: Citation[];
  hits: Hit[];
  serviceDown?: boolean;
}

// Fetch the full matched work-type section for each hit so the assistant can
// show the relevant verified passage inline, rather than only a teaser snippet
// that forces the operator into the whole document.
async function enrichHits(hits: Hit[]): Promise<Hit[]> {
  const ids = [...new Set(hits.map((h) => h.document_id))];
  if (ids.length === 0) return hits;
  const { data } = await supabase
    .from('consolidated_docs')
    .select('id, content_markdown')
    .in('id', ids);
  const sectionsById = new Map<string, ReturnType<typeof parseSections>>();
  for (const d of (data ?? []) as any[]) sectionsById.set(d.id, parseSections(d.content_markdown));
  return hits.map((h) => ({ ...h, sectionBody: sectionsById.get(h.document_id)?.[h.section] || '' }));
}

// Replace the most-recent loading bot turn with a finished one.
function fillLoadingTurn(turns: Turn[], replacement: Turn): Turn[] {
  const copy = [...turns];
  for (let i = copy.length - 1; i >= 0; i--) {
    const t = copy[i];
    if (t.role === 'bot' && t.loading) { copy[i] = replacement; break; }
  }
  return copy;
}

// Retrieval scoped to a specific model (+ its category's general guidance),
// deduped — used for the make/model scope, both for the retrieval fallback and
// the narrow-this-turn action.
async function scopedRetrieve(query: string, modelId: string, generalModelId: string | null): Promise<Hit[]> {
  const [spec, gen] = await Promise.all([
    runSearch(query, { sensor_model_id: modelId }),
    generalModelId ? runSearch(query, { sensor_model_id: generalModelId }) : Promise.resolve({ hits: [] }),
  ]);
  const seen = new Set<string>();
  const merged: Hit[] = [...spec.hits, ...gen.hits]
    .filter((h) => { const k = h.document_id; if (seen.has(k)) return false; seen.add(k); return true; })
    .map((h) => ({
      document_id: h.document_id,
      document_title: (h.document_title ?? '').trim(),
      section: (h.type_label as SubmissionSection) ?? 'other',
      snippet: h.snippet,
      rank: h.rank,
    }));
  return enrichHits(merged);
}

// Retrieval scoped to a whole sensor TYPE (category) — for type-level answers
// before a specific model is known.
async function categoryRetrieve(query: string, categoryId: string): Promise<Hit[]> {
  const res = await runSearch(query, { category_id: categoryId });
  const merged: Hit[] = res.hits.map((h) => ({
    document_id: h.document_id,
    document_title: (h.document_title ?? '').trim(),
    section: (h.type_label as SubmissionSection) ?? 'other',
    snippet: h.snippet,
    rank: h.rank,
  }));
  return enrichHits(merged);
}

// Interpret a free-text message (elicitation/router level 1): sensor TYPE(s)
// ranked most-likely-first, the user's intent, a normalized restatement of a
// vague/misspelled problem, and any make/model the message itself mentions.
// Opt-in diagnostics: localStorage.dpDebug = '1' prints what the drawer sends
// and receives (query as corrected, scope, function responses). Off by default.
function dlog(label: string, data: unknown) {
  try { if (localStorage.getItem('dpDebug') === '1') console.debug(`[dr.paani] ${label}`, data); } catch { /* private mode */ }
}

async function routeQuery(query: string): Promise<{
  categories: { id: string; name: string }[];
  top: { id: string; name: string; confidence: number } | null;
  intent?: 'troubleshoot' | 'howto' | 'info' | 'other';
  vague?: boolean;
  // Curated issue picked in the same call (saves the match-issue round-trip).
  issue_id?: string | null;
  normalized?: string | null;
  slots?: { make: string | null; model: string | null };
  // Distinct problems in one message (2+ → the drawer queues them one at a time).
  problems?: { text: string; category_id: string | null; category_name: string | null }[];
} | null> {
  try {
    const { data, error } = await supabase.functions.invoke('chat-answer', { body: { mode: 'route', query } });
    dlog('route', { query, status: (error as any)?.context?.status, error: error?.message, data });
    if (error || !data || (data as any).error) return null;
    return data as any;
  } catch {
    return null;
  }
}

// Ask the assistant. Prefers the Groq RAG Edge Function (a synthesized, cited
// answer); if that isn't deployed or errors, degrades to retrieval-only hits.
// `scopeArg` carries the active sensor-model or category scope.
async function askAssistant(
  query: string,
  scopeArg: { sensorModelId?: string | null; categoryId?: string | null },
  fallback: () => Promise<Hit[]>,
): Promise<AssistantResult> {
  // Never let the retrieval fallback throw — a thrown fallback during narrowTurn
  // (which has no outer guard) would hang that turn's spinner forever.
  const runFallback = async (): Promise<Hit[]> => {
    try { return await fallback(); } catch (e) { console.warn('chat retrieval fallback failed', e); return []; }
  };
  try {
    const { data, error } = await supabase.functions.invoke('chat-answer', {
      body: { query, sensor_model_id: scopeArg.sensorModelId ?? null, category_id: scopeArg.categoryId ?? null, lang: i18n.language },
    });
    dlog('answer', { query, scope: scopeArg, lang: i18n.language, status: (error as any)?.context?.status, error: error?.message, data });
    if (!error && data && !(data as any).error) {
      // The Edge Function responded — trust it; do NOT fall back to raw
      // retrieval (that's only for when the function is unreachable).
      const d = data as { answer: string | null; citations?: any[] };
      // If the model produced the "not documented" refusal, treat it as a
      // genuine not-found: no answer text, no (misleading) sources — the UI
      // then shows the web-search + log-a-ticket options instead.
      const refused = !!d.answer && /isn.?t\s+documented\s+yet/i.test(d.answer);
      if (d.answer && d.answer.trim() && !refused) {
        return {
          answer: d.answer.trim(),
          citations: (d.citations ?? []).map((c) => ({
            document_id: c.document_id,
            document_title: (c.document_title ?? '').trim(),
            section: (c.section as SubmissionSection) ?? 'other',
          })),
          hits: [],
        };
      }
      // null answer or refusal → not-found (no fallback, no sources).
      return { answer: null, citations: [], hits: [] };
    }
    // The function answered but could not produce an answer (model provider
    // down or rate-limited): that is a service problem, not an empty
    // knowledge base — say so, unless local retrieval can still help.
    const status = (error as any)?.context?.status as number | undefined;
    if ((status && status >= 500) || (data as any)?.error === 'model call failed') {
      const hits = await runFallback();
      return { answer: null, citations: [], hits, serviceDown: hits.length === 0 };
    }
  } catch {
    // Edge Function not deployed / network error → retrieval-only fallback.
    return { answer: null, citations: [], hits: await runFallback() };
  }
  // Non-throw error shape from invoke → retrieval fallback.
  return { answer: null, citations: [], hits: await runFallback() };
}

const SUGGESTIONS = [
  'UPCS-MAG-110 shows empty pipe error',
  'OCEMS pH reading is drifting',
  'How do I clean the EC probe?',
  'Flow meter shows zero despite flow',
];

// One tappable-chip style for every quick-reply in the drawer (probe symptoms,
// guided narrowing, flow options) — keep visuals in lockstep.
export const CHIP_CLS = 'tap text-left rounded-lg border border-slate-200 bg-white hover:border-brand-700 hover:text-brand-700 px-3 py-2 text-xs font-medium transition';

// A tel: link for a contact string that actually looks like a phone number
// (≥6 digits) — lets a field tech tap to dial mid-diagnosis. Returns null for
// emails / free-text so we don't render a broken call link.
function telHref(contact: string | null | undefined): string | null {
  if (!contact || contact.includes('@')) return null;
  const digits = contact.replace(/[^\d]/g, '');
  if (digits.length < 6) return null;
  return 'tel:' + contact.replace(/[^\d+]/g, '');
}

// Fallback symptom chips for the vague-query probe when no approved
// flows/rules exist in scope yet. Phrased the way an operator would tap.
const GENERIC_SYMPTOMS = [
  'No reading / shows zero',
  'Reading looks wrong or unstable',
  'Display is blank',
  'Error or alarm on screen',
  'Leaking or physical damage',
];

// Symptom chips for the probe, sourced from what we can actually diagnose in
// scope, topped up with the generic list. Flow titles are only offered when a
// CATEGORY is known (cross-category titles would advertise flows that
// matchFlow then refuses to run); model-specific flows for OTHER models are
// excluded for the same reason.
async function symptomOptions(scope: { categoryId?: string | null; modelId?: string | null; generalModelId?: string | null } | null): Promise<string[]> {
  const opts: string[] = [];
  try {
    let fq = null;
    if (scope?.categoryId) {
      let q = supabase.from('diagnostic_flows').select('title')
        .eq('status', 'approved').eq('sensor_category_id', scope.categoryId)
        .order('created_at', { ascending: false }).limit(6);
      if (scope.modelId) q = q.or(`sensor_model_id.is.null,sensor_model_id.eq.${scope.modelId}`);
      fq = q;
    }
    const ids = [scope?.modelId, scope?.generalModelId].filter(Boolean) as string[];
    const rq = ids.length
      ? supabase.from('routing_rules').select('problem').in('sensor_model_id', ids).eq('status', 'approved').limit(6)
      : null;
    // "No reading / shows zero" is a sensor symptom; under a UPS or camera the
    // generic top-up would only mislead, so electronics get their flows alone.
    const dq = scope?.categoryId ? supabase.from('sensor_categories').select('domain').eq('id', scope.categoryId).maybeSingle() : null;
    const [flows, rules, dom] = await Promise.all([fq, rq, dq]);
    opts.push(...(((flows as any)?.data ?? []) as any[]).map((f) => f.title));
    opts.push(...(((rules as any)?.data ?? []) as any[]).map((r) => r.problem));
    if ((dom as any)?.data?.domain === 'electronics') {
      return [...new Set(opts.map((x) => (x ?? '').trim()).filter(Boolean))].slice(0, 6);
    }
  } catch { /* fall through to generic */ }
  return [...new Set([...opts.map((s) => (s ?? '').trim()).filter(Boolean), ...GENERIC_SYMPTOMS])].slice(0, 6);
}

// The probe's phrasing, shared by send() and narrowTurn() so the copy never
// drifts — localized (falls back to English via i18n).
function probeText(scopeLabel?: string | null): string {
  return scopeLabel
    ? i18n.t('chat.probeScoped', { label: scopeLabel })
    : i18n.t('chat.probeVague');
}

// A scope handed in from outside (Home's plant chips, a plant register row):
// the drawer opens already narrowed to that device, on the symptom probe.
export interface SeedScope { modelId?: string | null; categoryId?: string | null; label: string; note?: string }
type ScopeT = { modelId?: string | null; generalModelId?: string | null; categoryId?: string | null; label: string };
// One of several problems typed in a single message.
type Problem = { text: string; categoryId: string | null; categoryName: string | null };
// Suggested order when several problems arrive together: what stops the
// plant reporting first, then power, then everything else.
const PROBLEM_PRIORITY: Record<string, number> = { Datalogger: 0, UPS: 1 };
function problemRank(p: Problem): number { return PROBLEM_PRIORITY[p.categoryName ?? ''] ?? 2; }

export default function ChatDrawer({ open, onClose, seed, seedScope, onSeedConsumed }: {
  open: boolean;
  onClose: () => void;
  seed?: string | null;
  seedScope?: SeedScope | null;
  onSeedConsumed?: () => void;
}) {
  const nav = useNavigate();
  const { t, i18n } = useTranslation();
  const t2 = t; // same function; a distinct name for use inside setTurns updaters whose `t` param shadows it
  const { email } = useAuth();
  // Where the operator is standing. The register for that plant answers the
  // "which make & model?" question before we ever ask it.
  const { plant } = usePlant();
  const plantDevices = usePlantDevices(plant?.id);
  // Loading for longer than usual: say so instead of leaving the dots blinking.
  const [slow, setSlow] = useState(false);
  const slowTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [input, setInput] = useState('');
  const [listening, setListening] = useState(false);
  const recogRef = useRef<any>(null);
  const voiceSupported = typeof window !== 'undefined' && !!((window as any).SpeechRecognition || (window as any).webkitSpeechRecognition);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [ticket, setTicket] = useState<{ query?: string; description?: string } | null>(null);
  // Active sensor scope: once the operator picks a make & model, all following
  // questions are scoped to it (and shown as a persistent chip) until cleared.
  const [scope, setScope] = useState<ScopeT | null>(null);
  // Problems still to be handled from a multi-problem message; shown as a
  // strip under the conversation whenever the operator is between problems.
  const [problemQueue, setProblemQueue] = useState<Problem[]>([]);
  // Categories we've already consulted the plant register for in this
  // conversation — so "not sure" isn't followed by the same question again.
  const plantAskedRef = useRef<Set<string>>(new Set());
  // Ordered sensor-type ids from the last AI route call, used to order the
  // guided picker's type chips (most-likely first).
  const [routeOrder, setRouteOrder] = useState<string[]>([]);
  // Active diagnostic flow run — while set, chips drive the conversation and
  // the doc-RAG path is bypassed. Typing a new message cancels the run.
  const [flowRun, setFlowRun] = useState<{ flow: DiagnosticFlow } | null>(null);
  // The flow persists here across terminal nodes so "Back" / "still didn't
  // work" can still reference it after the run's chips have stopped.
  const flowRef = useRef<DiagnosticFlow | null>(null);
  // Flow QUEUE: an issue can have several fixes, tried in order. queue holds
  // the ordered flows; queueIndex is the one currently running. When a flow
  // ends unresolved and more remain, the chat offers "Start next fix".
  const queueRef = useRef<{ issueLabel: string; flows: DiagnosticFlow[]; index: number } | null>(null);
  // Matched but not yet started — waiting on the user to confirm (or to tell
  // us the make/model when the fix depends on it). Either a curated issue with
  // its flow queue, or a single flow matched by phrasing; both confirm first.
  const pendingRef = useRef<
    | { kind: 'issue'; issue: Issue; info: IssueQueueInfo; origQuery: string }
    | { kind: 'flow'; flow: DiagnosticFlow; alts?: DiagnosticFlow[]; origQuery: string }
    | { kind: 'plantpick'; origQuery: string; categoryId: string; categoryName: string; generalModelId: string | null }
    | null
  >(null);
  // Makes on file, for "EZVIZ contact details"-style lookups (loaded once).
  const makesRef = useRef<{ id: string; name: string }[] | null>(null);
  // Voice replies: which turn is being read aloud, whether the current message
  // came in by voice (→ speak the answer back without an extra tap).
  const [speakingIdx, setSpeakingIdx] = useState<number | null>(null);
  const voiceAskedRef = useRef(false);
  const autoSpeakRef = useRef(false);
  // Push-to-talk recording state (Whisper path).
  const recorderRef = useRef<Recorder | null>(null);
  const [transcribing, setTranscribing] = useState(false);
  const [recSecs, setRecSecs] = useState(0);
  const [voiceNote, setVoiceNote] = useState<string | null>(null);
  const [queueTick, setQueueTick] = useState(0); // re-render trigger for queue chips
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const lastUserRef = useRef<HTMLDivElement>(null);
  const prevLen = useRef(0);
  const sendingRef = useRef(false);
  const focusInput = () => inputRef.current?.focus();

  // Voice input — speak the problem instead of typing (big for low-literacy
  // field techs).
  //
  // Preferred path: record until the USER taps stop, then transcribe with
  // Whisper. The browser's SpeechRecognition ended at the first breath and
  // misheard Indian-accented English; this keeps pauses harmless and is far
  // better on accents and Hinglish. SpeechRecognition stays as the fallback
  // where mic capture isn't available.
  async function toggleVoice() {
    if (transcribing) return;
    if (recorderRef.current) { // stop → transcribe
      const rec = recorderRef.current;
      recorderRef.current = null;
      setListening(false);
      setTranscribing(true);
      const text = await rec.stop();
      setTranscribing(false);
      if (text) {
        setInput(text);
        voiceAskedRef.current = true; // spoke the question → speak the answer back
        inputRef.current?.focus();
      } else {
        setVoiceNote(t('chat.voiceNothing'));
        setTimeout(() => setVoiceNote(null), 4000);
      }
      return;
    }
    if (recordingSupported) {
      try {
        stopSpeaking(); // don't record Dr. Paani talking back
        recorderRef.current = await startRecording(i18n.language);
        setListening(true);
        return;
      } catch (e) {
        console.warn('mic unavailable — falling back to speech recognition', e);
        recorderRef.current = null;
      }
    }
    legacyVoice();
  }

  // Fallback only: browsers without MediaRecorder / mic permission.
  function legacyVoice() {
    const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SR) { setVoiceNote(t('chat.voiceUnavailable')); setTimeout(() => setVoiceNote(null), 4000); return; }
    if (listening) { try { recogRef.current?.stop(); } catch { /* already stopped */ } return; }
    const r = new SR();
    const langMap: Record<string, string> = { en: 'en-IN', hi: 'hi-IN', bn: 'bn-IN', mr: 'mr-IN', te: 'te-IN', ta: 'ta-IN', gu: 'gu-IN', kn: 'kn-IN' };
    r.lang = langMap[i18n.language] || 'en-IN';
    r.interimResults = true;
    r.continuous = false;
    r.onresult = (e: any) => {
      let txt = '';
      for (let i = 0; i < e.results.length; i++) txt += e.results[i][0].transcript;
      setInput(txt);
      voiceAskedRef.current = true; // spoke the question → speak the answer back
    };
    r.onend = () => setListening(false);
    r.onerror = () => setListening(false);
    recogRef.current = r;
    setListening(true);
    try { r.start(); } catch { setListening(false); }
  }
  useEffect(() => () => {
    try { recogRef.current?.stop(); } catch { /* noop */ }
    recorderRef.current?.cancel(); // never leave the mic open on unmount
    stopSpeaking();
  }, []);

  // Elapsed seconds while recording — reassurance that it's still listening
  // (the old one silently gave up, so silence now needs to look intentional).
  useEffect(() => {
    if (!listening || !recorderRef.current) { setRecSecs(0); return; }
    const started = Date.now();
    const id = setInterval(() => setRecSecs(Math.floor((Date.now() - started) / 1000)), 250);
    return () => clearInterval(id);
  }, [listening]);

  // The text a bot turn would read aloud — mirrors what's rendered.
  function speakableTurnText(turn: Extract<Turn, { role: 'bot' }>): string | null {
    const s = turn.note || turn.probe?.text || turn.elicit?.text || turn.flowNode?.text || turn.answer || turn.webAnswer?.answer || '';
    return s ? s : null;
  }

  // Auto-speak: when the question came in by voice, read the finished answer
  // aloud without an extra tap (hands-free loop for field techs).
  useEffect(() => {
    if (!autoSpeakRef.current || !ttsSupported) return;
    const i = turns.length - 1;
    const turn = turns[i];
    if (!turn || turn.role !== 'bot' || turn.loading) return;
    const text = speakableTurnText(turn);
    if (!text) return;
    autoSpeakRef.current = false;
    setSpeakingIdx(i);
    speak(text, i18n.language, () => setSpeakingIdx(null));
  }, [turns]); // eslint-disable-line react-hooks/exhaustive-deps
  const isBusy = turns.some((tn) => tn.role === 'bot' && tn.loading);
  // Index of the most recent user message — anchored to the top on a new
  // exchange so the answer's beginning is visible (rather than scrolling past
  // it to the feedback row / sensor selector).
  let lastUserIndex = -1;
  for (let i = turns.length - 1; i >= 0; i--) { if (turns[i].role === 'user') { lastUserIndex = i; break; } }

  function openTicket(turn: Extract<Turn, { role: 'bot' }>) {
    // Full troubleshooting history rides along on the ticket — which fixes
    // were attempted, every step shown, and what the user answered — so no
    // context is lost when this reaches support (CustomerHub later).
    const lines: string[] = [];
    let currentFlow: string | null = null;
    for (const t of turns) {
      if (t.role === 'bot' && t.flowTitle) {
        currentFlow = t.flowTitle;
        lines.push(`\nFix attempted: ${t.flowTitle}${t.queuePos ? ` (fix ${t.queuePos.index}/${t.queuePos.total} for "${t.queuePos.issueLabel}")` : ''}`);
      }
      if (t.role === 'bot' && t.flowNode && currentFlow) lines.push(`  step shown: ${t.flowNode.text.slice(0, 140)}`);
      if (t.role === 'user' && currentFlow) lines.push(`  user: ${t.text.slice(0, 100)}`);
    }
    const history = lines.length ? `\n\n— Troubleshooting history —${lines.join('\n')}` : '';
    const scopeLine = (scope?.label ? `Device: ${scope.label}\n` : '') + (plant ? `Plant: ${plant.name}\n` : '');
    const desc =
      scopeLine +
      `Question: ${turn.query}\n\n` +
      (turn.answer ? `Assistant answer:\n${turn.answer}\n\n` : '') +
      `This didn't resolve my issue.` + history;
    setTicket({ query: turn.query, description: desc });
  }

  // Explicit web fallback: search the web (Tavily) + synthesize (Groq) for a
  // turn whose docs came up empty. Clearly labelled as unverified, and tracked.
  async function fetchWebAnswer(turnIndex: number, query: string) {
    logEvent({ event: 'web_answer', query, source: 'chat' });
    setTurns((t) => t.map((turn, i) => (i === turnIndex && turn.role === 'bot') ? { ...turn, webLoading: true } : turn));
    let result: { answer: string; sources: { title: string; url: string }[] } | null = null;
    try {
      const { data, error } = await supabase.functions.invoke('chat-answer', { body: { query, mode: 'web', lang: i18n.language } });
      const d = data as { answer?: string | null; sources?: { title: string; url: string }[] } | null;
      if (!error && d && d.answer && d.answer.trim()) {
        result = { answer: d.answer.trim(), sources: (d.sources ?? []).filter((s) => s?.url) };
      }
    } catch { /* leave result null → show a gentle failure note */ }
    setTurns((t) => t.map((turn, i) => (i === turnIndex && turn.role === 'bot')
      ? { ...turn, webLoading: false, webAnswer: result ?? { answer: 'I couldn’t find a clear answer on the web either. Consider logging a ticket.', sources: [] } }
      : turn));
  }

  useEffect(() => {
    // On a NEW exchange (turns grew), pin the latest question to the top so the
    // answer reads from its start. On in-place updates (loading → answer) leave
    // the scroll position alone so the beginning of the answer stays in view.
    if (turns.length > prevLen.current) {
      lastUserRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    prevLen.current = turns.length;
  }, [turns]);

  // Moving to another plant invalidates a scope the register chose for the
  // previous one — and lets the register be consulted again.
  const lastPlantRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const id = plant?.id ?? null;
    if (lastPlantRef.current !== undefined && lastPlantRef.current !== id) {
      setScope(null);
      plantAskedRef.current.clear();
    }
    lastPlantRef.current = id;
  }, [plant?.id]);

  // A seed SCOPE (Home's "at your plant" chips, a register row): narrow the
  // conversation and open straight on the symptom probe.
  useEffect(() => {
    if (!open || !seedScope) return;
    const ss = seedScope;
    (async () => {
      const { data: gm } = ss.categoryId
        ? await supabase.from('sensor_models').select('id').eq('is_general', true).eq('category_id', ss.categoryId).maybeSingle()
        : { data: null as any };
      const s: ScopeT = { modelId: ss.modelId ?? null, generalModelId: (gm as any)?.id ?? null, categoryId: ss.categoryId ?? null, label: ss.label };
      setScope(s);
      if (ss.categoryId) plantAskedRef.current.add(ss.categoryId);
      const options = await symptomOptions(s);
      setTurns((tt) => [
        ...tt,
        ...(ss.note ? [{ role: 'bot', query: '', loading: false, note: ss.note } as Turn] : []),
        { role: 'bot', query: '', loading: false, narrowedLabel: s.label, probe: { text: probeText(s.label), options } } as Turn,
      ]);
      onSeedConsumed?.();
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, seedScope]);

  // A seed question (from the homepage CTA etc.) fires once on open
  useEffect(() => {
    if (open && seed) {
      send(seed);
      onSeedConsumed?.();
    }
    // eslint-disable-next-line
  }, [open, seed]);

  // Close on Escape for keyboard users.
  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) { if (e.key === 'Escape') onClose(); }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  // Lock background scroll while the drawer is open so the page underneath
  // (and the fixed drawer) doesn't shift on mobile.
  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    // Move focus into the dialog (the close button, not the input — focusing the
    // input would pop the mobile keyboard and shove the header out of view).
    closeRef.current?.focus();
    return () => { document.body.style.overflow = prev; };
  }, [open]);

  // What to suggest on the empty screen: with a plant, its most-installed
  // sensor types plus its electronics, phrased the way an operator would say
  // it; otherwise the generic examples plus one electronics prompt.
  const introSuggestions = useMemo<string[]>(() => {
    const devs = plantDevices.data ?? [];
    if (!plant || devs.length === 0) return [...SUGGESTIONS, 'UPS is beeping continuously', 'Camera shows offline in the app'];
    const byCat = new Map<string, { name: string; domain: string; qty: number }>();
    for (const d of devs) { const e = byCat.get(d.category_name) ?? { name: d.category_name, domain: d.domain, qty: 0 }; e.qty += d.quantity; byCat.set(d.category_name, e); }
    const sensors = [...byCat.values()].filter((c) => c.domain === 'sensor').sort((a, b) => b.qty - a.qty).slice(0, 3).map((c) => t('chat.suggestTrouble', { device: deviceNoun(c.name) }));
    const electronics: string[] = [];
    if (byCat.has('UPS')) electronics.push('UPS is beeping continuously');
    if (byCat.has('Datalogger')) electronics.push('Plant has stopped reporting data');
    if (byCat.has('Camera')) electronics.push('Camera shows offline in the app');
    return [...sensors, ...electronics].slice(0, 6);
  }, [plant, plantDevices.data]);

  // Slip a short bot note in ABOVE the pending loading bubble — used when the
  // plant register answers a question we would otherwise have asked.
  function insertNote(text: string) {
    setTurns((tt) => {
      const i = tt.length - 1;
      const last = tt[i] as any;
      if (i < 0 || !last?.loading) return [...tt, { role: 'bot', query: '', loading: false, note: text } as Turn];
      return [...tt.slice(0, i), { role: 'bot', query: last.query, loading: false, note: text } as Turn, tt[i]];
    });
  }

  // Consult the plant register for one category. Returns the scope to use, or
  // null when it asked the operator to choose (the turn is already rendered).
  async function scopeFromPlant(categoryId: string, categoryName: string, q: string): Promise<ScopeT | null | 'asked'> {
    if (!plant || plantAskedRef.current.has(categoryId)) return null;
    plantAskedRef.current.add(categoryId);
    const devs = await devicesInCategory(plant.id, categoryId);
    const distinct = new Map(devs.map((d) => [d.sensor_model_id, d]));
    const { data: gm } = await supabase.from('sensor_models').select('id').eq('is_general', true).eq('category_id', categoryId).maybeSingle();
    if (distinct.size === 1) {
      const d = [...distinct.values()][0];
      insertNote(t(d.is_assumption ? 'chat.plantAssumed' : 'chat.plantResolved', { plant: plant.name, category: deviceNoun(categoryName), label: deviceLabel(d) }));
      return { modelId: d.sensor_model_id, generalModelId: (gm as any)?.id ?? null, categoryId, label: deviceLabel(d) };
    }
    if (distinct.size > 1) {
      pendingRef.current = { kind: 'plantpick', origQuery: q, categoryId, categoryName, generalModelId: (gm as any)?.id ?? null };
      const chips: { label: string; act: 'start' | 'reject' | 'model' | 'unsure'; modelId?: string }[] =
        [...distinct.values()].map((d) => ({ label: deviceLabel(d), act: 'model' as const, modelId: d.sensor_model_id }));
      chips.push({ label: t('chat.modelUnsure'), act: 'unsure' });
      setTurns((tt) => fillLoadingTurn(tt, { role: 'bot', query: q, loading: false, elicit: { text: t('chat.plantWhich', { plant: plant.name, category: deviceNoun(categoryName) }), chips } }));
      return 'asked';
    }
    insertNote(t('chat.plantNone', { plant: plant.name, category: deviceNoun(categoryName) }));
    return null;
  }

  async function send(query: string, opts?: { scope?: ScopeT | null; noEcho?: boolean }) {
    const q = query.trim();
    if (!q) return;
    if (sendingRef.current) return; // ignore concurrent sends (would swap answers under questions)

    // Mid-flow: a typed message answers the step, asks about it, or wants
    // out — it no longer silently abandons the fix. Runs BEFORE small-talk so
    // "ok" / "done" reach the step instead of "You're welcome!".
    if (flowRun && flowRef.current && opts?.scope === undefined && !opts?.noEcho) {
      if (await handleFlowText(q)) return;
    }

    // Asking how to bypass / defeat a protection: a fixed safety reply, never
    // an AI answer and never a "search the web" offer.
    if (isDefeatRequest(q)) {
      setInput('');
      setTurns((tt) => [...tt, { role: 'user', text: q }, { role: 'bot', query: q, loading: false, note: t2('chat.defeatRefusal') }]);
      return;
    }

    // Small-talk / meta → reply conversationally, skip the doc search entirely.
    const chat = conversationalReply(q);
    if (chat) {
      setInput('');
      setTurns((t) => [...t, { role: 'user', text: q }, { role: 'bot', query: q, loading: false, note: chat }]);
      return;
    }

    // No network at all: say so now rather than after a 30-second timeout.
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setInput('');
      setTurns((t) => [...t, { role: 'user', text: q }, { role: 'bot', query: q, loading: false, note: t2('chat.offline'), retry: q }]);
      return;
    }
    sendingRef.current = true;
    setInput('');
    setSlow(false);
    if (slowTimer.current) clearTimeout(slowTimer.current);
    slowTimer.current = setTimeout(() => setSlow(true), 9000);
    // Question asked by voice → answer comes back by voice too.
    if (voiceAskedRef.current) { autoSpeakRef.current = true; voiceAskedRef.current = false; }
    stopSpeaking();
    // Typing a fresh message abandons any in-progress diagnostic flow + queue.
    setFlowRun(null);
    flowRef.current = null;
    queueRef.current = null;
    pendingRef.current = null;
    let activeScope = opts?.scope !== undefined ? opts.scope : scope;

    // Echo the user's message + a loading placeholder IMMEDIATELY — before any
    // network work (routing/retrieval) — so the typed message never lags behind
    // the ~1s routing call. The label is filled in once routing resolves.
    setTurns((t) => [
      ...t,
      ...(opts?.noEcho ? [] : [{ role: 'user', text: q } as Turn]),
      { role: 'bot', query: q, loading: true, narrowedLabel: activeScope?.label },
    ]);
    try {
      // Spell-tolerance: the ECHO shows exactly what they typed, but matching
      // (flows, rules, routing, retrieval) runs on the corrected text.
      let mq = q;
      try { mq = (await correctSpelling(q)).text; } catch { /* raw query still works */ }
      mq = normalizeFieldPhrasing(mq);
      // Judge vagueness on what the USER actually said (corrected) — the
      // router's normalized restatement below is for retrieval and would make
      // "sensor not working" look specific ("not functioning correctly").
      // A message that NAMES a different device than the one in scope starts
      // over for that device. Without this, "ups not working" asked after a
      // camera question stayed "Answering for Camera" and was matched against
      // camera fixes only (2026-11-11). Messages that name no device keep the
      // scope ("still not working" is about the same camera).
      const catList = await loadCategories();
      const named = namedCategory(mq, catList);
      if (activeScope && opts?.scope === undefined && named && activeScope.categoryId && named.id !== activeScope.categoryId) {
        activeScope = null;
        setScope(null);
        plantAskedRef.current.delete(named.id);
        setTurns((tt) => tt.map((x, i) => (i === tt.length - 1 && x.role === 'bot' && x.loading) ? { ...x, narrowedLabel: undefined } : x));
      }
      // A model number in the message decides the device outright, across
      // categories ("HACH DPC1R1A" went to the analyser, "EM306" to Flow).
      if (opts?.scope === undefined) {
        const nm = namedModel(mq, await loadModels());
        if (nm && activeScope?.modelId !== nm.id) {
          activeScope = { modelId: nm.id, generalModelId: nm.generalModelId, categoryId: nm.categoryId, label: nm.label };
          setScope(activeScope);
          setTurns((tt) => tt.map((x, i) => (i === tt.length - 1 && x.role === 'bot' && x.loading) ? { ...x, narrowedLabel: nm.label } : x));
        }
      }
      // Device words say WHICH device, not what is wrong: "ups not working"
      // is as vague as "not working" once we know it is the UPS.
      const dWords = deviceWordsFrom(catList);
      const symptomOnly = mq.split(/\s+/).filter((w) => !dWords.has(w.toLowerCase().replace(/[^a-z0-9]/g, ''))).join(' ');
      let vague = isVagueQuery(mq) || (!!named && (symptomOnly.trim() === '' || isVagueQuery(symptomOnly)));
      // "Whom do I call / EZVIZ contact details": the directory answers this,
      // not the manuals. Only when something is actually on file — otherwise
      // the documentation may still name the vendor's helpline.
      // "manual of ups", "router docs": hand over the references themselves.
      if (isDocumentRequest(mq)) {
        const hits = await referencesFor(mq, activeScope);
        if (hits.length) {
          setTurns((tt) => fillLoadingTurn(tt, { role: 'bot', query: q, loading: false, narrowedLabel: activeScope?.label, hits }));
          return;
        }
      }
      if (isContactRequest(mq)) {
        const card = await contactCardFor(mq, activeScope);
        if (card) {
          setTurns((tt) => fillLoadingTurn(tt, { role: 'bot', query: q, loading: false, narrowedLabel: activeScope?.label, contactCard: card }));
          return;
        }
      }
      // "How do I calibrate / share the connection procedure": they want the
      // STEPS. The flow (if one matches) is offered under the answer, not
      // forced. The router's own intent reading backs up the regex.
      let procedure = isProcedureRequest(mq);
      // Curated issue picked by the router (undefined = router not called).
      let routeIssueId: string | null | undefined = undefined;

      // If we have no scope yet, interpret the message: sensor TYPE + intent +
      // any make/model actually mentioned (handles vague/misspelled phrasing).
      // Routing unavailable (service down, session expired): with no type in
      // scope, an unscoped word-overlap flow match is worse than none — it once
      // offered a camera flow for a MAG-110 question. Skip flow matching then.
      let routingFailed = false;
      if (!activeScope) {
        const r = await routeQuery(mq);
        routingFailed = r === null;
        if (r?.categories?.length) setRouteOrder(r.categories.map((c) => c.id));
        // Two or more distinct problems in one message: don't pick one and drop
        // the rest — list them, take them one at a time, keep the others queued.
        const problems: Problem[] = (r?.problems ?? []).map((p) => ({ text: p.text, categoryId: p.category_id, categoryName: p.category_name }));
        if (problems.length >= 2 && !opts?.scope) {
          const ordered = [...problems].map((p, i) => ({ p, i })).sort((a, b) => problemRank(a.p) - problemRank(b.p) || a.i - b.i).map((x) => x.p);
          setProblemQueue(ordered);
          setTurns((tt) => fillLoadingTurn(tt, { role: 'bot', query: q, loading: false, multi: { items: ordered } }));
          return;
        }
        // The LLM backs up the client word-list for vague phrasings it misses
        // ("sensor not working at all", "mera meter kharab hai").
        // …unless the message names a known symptom: the small routing model
        // called "camera is offline" vague (and "camera showing offline" not).
        if (r?.vague === true && !hasSymptomWord(mq, catList)) vague = true;
        if (r?.intent === 'howto') procedure = true;
        // undefined from an older edge build → the match-issue call still runs.
        if (r && r.issue_id !== undefined) routeIssueId = r.issue_id;
        // A normalized restatement beats our token-level correction for matching.
        if (r?.normalized) mq = r.normalized;
        // If the message itself names a model we have, scope straight to it —
        // no need to make the user tap through the picker.
        if (r?.slots?.model) {
          const { data: m } = await supabase
            .from('sensor_models')
            .select('id, model_no, name, category_id, sensor_makes(name)')
            .eq('is_general', false)
            .ilike('model_no', `%${r.slots.model}%`)
            .limit(2);
          if (m && m.length === 1) {
            const mk = Array.isArray((m[0] as any).sensor_makes) ? (m[0] as any).sensor_makes[0] : (m[0] as any).sensor_makes;
            const { data: gm } = await supabase.from('sensor_models').select('id').eq('is_general', true).eq('category_id', (m[0] as any).category_id).maybeSingle();
            activeScope = {
              modelId: (m[0] as any).id,
              generalModelId: (gm as any)?.id ?? null,
              categoryId: (m[0] as any).category_id,
              label: `${mk?.name ?? ''} ${(m[0] as any).model_no || (m[0] as any).name}`.trim(),
            };
            setScope(activeScope);
          }
        }
        // The device the message NAMES beats the router's guess. The router
        // only lists types that have documents, so "my tds sensor …" came
        // back as the water quality analyser; the operator said TDS.
        if (!activeScope && r) {
          const named = namedCategory(q, await loadCategories());
          if (named && named.id !== r.top?.id) {
            r.top = { id: named.id, name: named.name, confidence: 0.95 };
            setRouteOrder([named.id, ...(r.categories ?? []).map((c) => c.id).filter((id) => id !== named.id)]);
          }
        }
        if (!activeScope && r?.top && r.top.confidence >= 0.6) {
          // No documentation for this device type at all → say so now; the
          // register's make & model would not change that.
          if (!(await categoryHasDocs(r.top.id))) {
            const { data: gm } = await supabase.from('sensor_models').select('id').eq('is_general', true).eq('category_id', r.top.id).maybeSingle();
            activeScope = { categoryId: r.top.id, generalModelId: (gm as any)?.id ?? null, label: r.top.name };
            setScope(activeScope);
            logUnanswered({ query: q, source: 'chat', sensorModelId: null });
            setTurns((tt) => fillLoadingTurn(tt, { role: 'bot', query: q, loading: false, narrowedLabel: r.top!.name, noDocsFor: r.top!.name }));
            return;
          }
          // The plant register may already know the make & model.
          const fromPlant = await scopeFromPlant(r.top.id, r.top.name, q);
          if (fromPlant === 'asked') return;
          if (fromPlant) { activeScope = fromPlant; setScope(activeScope); }
        }
        if (!activeScope && r?.top && r.top.confidence >= 0.6) {
          // Resolve the category's general model so type-level routing rules apply.
          const { data: gm } = await supabase.from('sensor_models').select('id').eq('is_general', true).eq('category_id', r.top.id).maybeSingle();
          activeScope = { categoryId: r.top.id, generalModelId: (gm as any)?.id ?? null, label: `${r.top.name}` };
          setScope(activeScope);
        }
      } else if (activeScope && !opts?.scope && /(\band\b|\baur\b|\bও\b|\bआणि\b|\balso\b|\bplus\b|[,;&]|\bऔर\b)/i.test(mq)) {
        // Already scoped (a model or a plant answered the make/model question)
        // but the message reads as compound: still ask the router whether it is
        // several problems — a scoped conversation must not swallow the rest.
        const r = await routeQuery(mq);
        const problems: Problem[] = (r?.problems ?? []).map((p) => ({ text: p.text, categoryId: p.category_id, categoryName: p.category_name }));
        if (problems.length >= 2) {
          const ordered = [...problems].map((p, i) => ({ p, i })).sort((a, b) => problemRank(a.p) - problemRank(b.p) || a.i - b.i).map((x) => x.p);
          setProblemQueue(ordered);
          setTurns((tt) => fillLoadingTurn(tt, { role: 'bot', query: q, loading: false, multi: { items: ordered } }));
          return;
        }
      }
      if (activeScope && !activeScope.modelId && activeScope.categoryId && !plantAskedRef.current.has(activeScope.categoryId)) {
        // Category-only scope (a Home chip, or "not sure" earlier): the plant
        // register can still narrow it to the installed make & model.
        const fromPlant = await scopeFromPlant(activeScope.categoryId, activeScope.label, q);
        if (fromPlant === 'asked') return;
        if (fromPlant) { activeScope = fromPlant; setScope(activeScope); }
      }

      // ---- Priority 1: match the message to a curated ISSUE and run its
      // ordered flow queue. Client alias-match is instant; the LLM match-issue
      // mode runs in parallel with the flow/rule matchers as the semantic
      // backstop, so it adds no latency to the fallback path.
      // A device type with NO documentation: no flows, no issues, no
      // retrieval can help — say that, instead of a refusal plus a picker.
      if (activeScope?.categoryId && !activeScope.modelId && !(await categoryHasDocs(activeScope.categoryId))) {
        logUnanswered({ query: q, source: 'chat', sensorModelId: null });
        setTurns((tt) => fillLoadingTurn(tt, { role: 'bot', query: q, loading: false, narrowedLabel: activeScope?.label, noDocsFor: activeScope!.label }));
        return;
      }

      const [issues, deviceWords] = await Promise.all([fetchIssues(activeScope?.categoryId ?? null), loadCategories().then(deviceWordsFrom)]);
      const clientIssue = matchIssueClient(mq, issues, deviceWords);

      const candidateIds = [activeScope?.modelId, activeScope?.generalModelId].filter(Boolean) as string[];
      const [flowList, routed, llmIssueRaw] = await Promise.all([
        (routingFailed && !activeScope) ? Promise.resolve([] as DiagnosticFlow[]) : matchFlows(mq, { categoryId: activeScope?.categoryId ?? null, modelId: activeScope?.modelId ?? null }, deviceWords),
        candidateIds.length ? matchRule(mq, candidateIds) : Promise.resolve(null),
        // The router already picked (or declined) an issue in its own call;
        // the separate match-issue round-trip is only for the scoped path.
        routeIssueId !== undefined
          ? Promise.resolve(routeIssueId ? issues.find((i) => i.id === routeIssueId) ?? null : null)
          : (!clientIssue && issues.length > 0)
          ? supabase.functions.invoke('chat-answer', { body: { mode: 'match-issue', query: mq, category_id: activeScope?.categoryId ?? null } })
              .then(({ data }) => {
                const id = (data as any)?.issue_id;
                return id ? issues.find((i) => i.id === id) ?? null : null;
              }).catch(() => null)
          : Promise.resolve(null),
      ]);

      // ---- Priority 0: too vague to act on ("COD sensor kharab hai") — ASK
      // before doing anything. This has to run BEFORE the flow matchers: a
      // message with no symptom in it can still word-overlap a flow title
      // ("...not working" matched "Automatic cleaning not working" and dropped
      // the user into an unrelated fix), and a wrong fix is worse than a
      // question. If a rule still routed it, point at that procedure instead.
      // A procedure request is never "vague" — "how to on ups" wants the
      // start-up steps, not "what is the UPS doing?".
      if (vague && !procedure) {
        if (routed) {
          setTurns((t) => fillLoadingTurn(t, { role: 'bot', query: q, loading: false, narrowedLabel: activeScope?.label, answer: null, citations: [], hits: [], routed }));
          return;
        }
        logUnanswered({ query: q, source: 'chat', sensorModelId: activeScope?.modelId ?? null });
        const options = await symptomOptions(activeScope);
        // No device known (gibberish, "kuch problem hai", off-topic): ask for
        // the device first — "what exactly is it doing?" about nothing helps
        // no one. The device picker shows under this turn.
        const probeMsg = activeScope ? probeText(activeScope?.label) : t2('chat.whichDeviceFirst');
        setTurns((t) => fillLoadingTurn(t, { role: 'bot', query: q, loading: false, narrowedLabel: activeScope?.label, probe: { text: probeMsg, options: activeScope ? options : [] } }));
        return;
      }

      // Best matching fix first; the others become "try the next fix".
      // A display code the operator quoted ("ENA", "E06") must be named by the
      // fix; one that names a different code, or none, is not its fix.
      const codes = displayCodes(q, deviceWords);
      const usableFlows = codes.length ? flowList.filter((f) => mentionsCode(codes, [fixText(f)])) : flowList;
      const flow: DiagnosticFlow | null = usableFlows[0] ?? null;
      const flowAlts: DiagnosticFlow[] = usableFlows.slice(1);
      // A model's pick must share a symptom word with the message — the
      // light model guessed "Red fault light" for "blinking but overheating".
      const llmIssue = llmIssueRaw && issuePlausible(mq, llmIssueRaw, deviceWords) ? llmIssueRaw : null;
      let issue: Issue | null = clientIssue ?? llmIssue;
      // A fix whose trigger the message matches strongly beats a problem the
      // routing model GUESSED: "magmeter display pe FGP alarm" matched the
      // trigger "FGP showing" exactly, yet the guessed problem "display blank
      // / no power" (shared word: display) won (agent QA 2026-11-13).
      if (issue && !clientIssue && flow && scoreFlow(mq, flow, deviceWords) >= 0.75) {
        const linked = await issueQueueInfo(issue.id).catch(() => null);
        if (!linked?.flows.some((f) => f.id === flow.id)) issue = null;
      }
      // Same rule for a matched problem: its label, aliases or one of its
      // fixes must name the quoted code, or the question goes to the manuals.
      if (issue && codes.length) {
        const linked = await issueQueueInfo(issue.id).catch(() => null);
        if (!mentionsCode(codes, [issue.label, ...(issue.aliases ?? []), ...(linked?.flows ?? []).map(fixText)])) issue = null;
      }
      // A procedure request skips the confirm-and-walk-through; whichever
      // guided fix matched is remembered and offered under the steps.
      let guide: GuideOffer | undefined;
      if (procedure) {
        if (issue) {
          const info = await issueQueueInfo(issue.id);
          if (info.flows.length > 0) guide = { kind: 'issue', issue, info, origQuery: q };
        }
        if (!guide && flow) guide = { kind: 'flow', flow, origQuery: q };
      }
      if (issue && !procedure) {
        // Never jump straight into a flow. Confirm the issue first — and when
        // the linked fixes are model-specific, elicit the make/model before
        // starting (the wrong model's fix is worse than no fix). When every
        // flow is model-agnostic, skip the model question entirely.
        const info = await issueQueueInfo(issue.id);
        if (info.flows.length > 0) {
          pendingRef.current = { kind: 'issue', issue, info, origQuery: q };
          const elicit = buildElicit(issue, info, activeScope);
          if (elicit) {
            setTurns((t) => fillLoadingTurn(t, { role: 'bot', query: q, loading: false, narrowedLabel: activeScope?.label, elicit }));
            return;
          }
          pendingRef.current = null; // no runnable queue for this scope — fall through
        }
      }

      // ---- Priority 2: a single approved flow matched by phrasing. Confirm
      // it too — the issue path asks first, and this path landing straight in
      // a fix was exactly how a COD question became a cleaning procedure.
      if (flow && !procedure) {
        queueRef.current = null;
        pendingRef.current = { kind: 'flow', flow, alts: flowAlts, origQuery: q };
        // Built outside setTurns: the updater's `t` parameter shadows the
        // translation function.
        const flowElicit = {
          text: t('chat.issueConfirm', { issue: flow.title }) + (flowAlts.length ? ` ${t('chat.moreFixes', { count: flowAlts.length })}` : ''),
          chips: [
            { label: t('chat.startFix'), act: 'start' as const },
            { label: t('chat.justSteps'), act: 'steps' as const },
            { label: t('chat.notThis'), act: 'reject' as const },
          ],
        };
        setTurns((prev) => fillLoadingTurn(prev, {
          role: 'bot', query: q, loading: false, narrowedLabel: activeScope?.label, elicit: flowElicit,
        }));
        return;
      }

      const fallback = activeScope?.modelId
        ? () => scopedRetrieve(mq, activeScope!.modelId!, activeScope!.generalModelId ?? null)
        : activeScope?.categoryId
          ? () => categoryRetrieve(mq, activeScope!.categoryId!)
          : async () => {
              const { data } = await supabase.rpc('chat_search', { q: mq, p_limit: 5 });
              return enrichHits((data as Hit[]) ?? []);
            };
      // ---- Priority 3: grounded RAG answer (with a deadline — a hung function
      // must not leave the operator staring at three dots).
      const result = await Promise.race([
        askAssistant(mq, { sensorModelId: activeScope?.modelId ?? null, categoryId: activeScope?.categoryId ?? null }, fallback),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 40_000)),
      ]);
      if ((result as any).serviceDown) {
        setTurns((t) => fillLoadingTurn(t, { role: 'bot', query: q, loading: false, narrowedLabel: activeScope?.label, note: t2('chat.serviceDown'), retry: q }));
        return;
      }
      if (!result.answer && result.hits.length === 0) {
        logUnanswered({ query: q, source: 'chat', sensorModelId: activeScope?.modelId ?? null });
      }
      setTurns((t) => fillLoadingTurn(t, { role: 'bot', query: q, loading: false, narrowedLabel: activeScope?.label, answer: result.answer, citations: result.citations, hits: result.hits, routed, offerGuide: guide }));
    } catch (e) {
      // Never leave the chat frozen — say what happened and offer a retry.
      console.warn('chat send failed', e);
      setTurns((t) => fillLoadingTurn(t, { role: 'bot', query: q, loading: false, narrowedLabel: activeScope?.label, note: t2('chat.serviceDown'), retry: q }));
    } finally {
      sendingRef.current = false;
      if (slowTimer.current) { clearTimeout(slowTimer.current); slowTimer.current = null; }
      setSlow(false);
    }
  }

  // ---------- Procedure vs. guided fix ----------
  // The documentation answer for a question, with the guided flow (when one
  // matched) offered as a chip beneath it. Used by "Just give me the steps".
  async function answerSteps(origQuery: string, guide?: GuideOffer) {
    sendingRef.current = true;
    setSlow(false);
    if (slowTimer.current) clearTimeout(slowTimer.current);
    slowTimer.current = setTimeout(() => setSlow(true), 9000);
    setTurns((tt) => [...tt, { role: 'bot', query: origQuery, loading: true, narrowedLabel: scope?.label }]);
    try {
      let mq = origQuery;
      try { mq = (await correctSpelling(origQuery)).text; } catch { /* raw query still works */ }
      mq = normalizeFieldPhrasing(mq);
      const sc = scope;
      const fallback = sc?.modelId
        ? () => scopedRetrieve(mq, sc.modelId!, sc.generalModelId ?? null)
        : sc?.categoryId
          ? () => categoryRetrieve(mq, sc.categoryId!)
          : async () => { const { data } = await supabase.rpc('chat_search', { q: mq, p_limit: 5 }); return enrichHits((data as Hit[]) ?? []); };
      const result = await Promise.race([
        askAssistant(mq, { sensorModelId: sc?.modelId ?? null, categoryId: sc?.categoryId ?? null }, fallback),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 40_000)),
      ]);
      if ((result as any).serviceDown) {
        setTurns((tt) => fillLoadingTurn(tt, { role: 'bot', query: origQuery, loading: false, narrowedLabel: sc?.label, note: t2('chat.serviceDown'), retry: origQuery }));
        return;
      }
      if (!result.answer && result.hits.length === 0) logUnanswered({ query: origQuery, source: 'chat', sensorModelId: sc?.modelId ?? null });
      setTurns((tt) => fillLoadingTurn(tt, { role: 'bot', query: origQuery, loading: false, narrowedLabel: sc?.label, answer: result.answer, citations: result.citations, hits: result.hits, offerGuide: guide }));
    } catch (e) {
      console.warn('answerSteps failed', e);
      setTurns((tt) => fillLoadingTurn(tt, { role: 'bot', query: origQuery, loading: false, narrowedLabel: scope?.label, note: t2('chat.serviceDown'), retry: origQuery }));
    } finally {
      sendingRef.current = false;
      if (slowTimer.current) { clearTimeout(slowTimer.current); slowTimer.current = null; }
      setSlow(false);
    }
  }

  // The fixes an issue would run for this conversation's device: the model
  // in scope, else the only model the fixes are written for, else the
  // model-agnostic ones (never another model's fix).
  function queueForSteps(info: IssueQueueInfo): DiagnosticFlow[] {
    if (scope?.modelId) return filterQueueForModel(info.flows, scope.modelId);
    if (info.models.length === 1 && !info.hasGeneral) return filterQueueForModel(info.flows, info.models[0].id);
    return filterQueueForModel(info.flows, null);
  }

  // One fix written out as numbered steps; the turn keeps the whole list so
  // "Didn't help — next fix" can show the following one.
  async function showSteps(list: DiagnosticFlow[], index: number, origQuery: string) {
    const raw = list[index];
    if (!raw) return;
    const definition = await translateFlowDefinition(raw, i18n.language).catch(() => raw.definition);
    const markdown = flowToSteps(definition, {
      fixedLabel: t2('chat.stepsFixed'), helpLabel: t2('chat.stepsHelp'),
      ifLabel: (a) => t2('chat.stepsIf', { answer: a }), goTo: (n) => t2('chat.stepsGoTo', { n }), failLabel: t2('chat.stepsFail'),
    });
    setTurns((tt) => [...tt, { role: 'bot', query: origQuery, loading: false, narrowedLabel: scope?.label, steps: { flows: list, index, markdown, origQuery } }]);
  }

  async function nextSteps(turn: Extract<Turn, { role: 'bot' }>) {
    const st = turn.steps; if (!st || st.index + 1 >= st.flows.length) return;
    const nextT = st.flows[st.index + 1].title;
    const label = nextT.trim() === st.flows[st.index].title.trim() ? t2('chat.stepsNextSame', { n: st.index + 2, total: st.flows.length }) : t2('chat.stepsNext', { title: nextT });
    setTurns((tt) => [...tt, { role: 'user', text: label } as Turn]);
    await showSteps(st.flows, st.index + 1, st.origQuery);
  }

  // Switch from the written steps to the guided walk-through of the same fix,
  // with the remaining fixes queued behind it.
  async function walkSteps(turn: Extract<Turn, { role: 'bot' }>) {
    const st = turn.steps; if (!st || sendingRef.current) return;
    sendingRef.current = true;
    try {
      const rest = st.flows.slice(st.index);
      queueRef.current = rest.length > 1 ? { issueLabel: rest[0].title, flows: rest, index: 0 } : null;
      setQueueTick((x) => x + 1);
      setTurns((tt) => [...tt, { role: 'user', text: t2('chat.walkMe') } as Turn, { role: 'bot', query: st.origQuery, loading: true }]);
      await startFlow(rest[0], scope?.label);
    } finally { sendingRef.current = false; }
  }

  // "Walk me through it step by step" under a procedure answer: start the
  // guided fix that matched. An issue whose fixes differ by model still asks
  // which model first (the existing elicitation), otherwise it starts at once.
  async function startGuide(g: GuideOffer) {
    if (sendingRef.current) return;
    if (g.kind === 'issue') {
      pendingRef.current = { kind: 'issue', issue: g.issue, info: g.info, origQuery: g.origQuery };
      const elicit = buildElicit(g.issue, g.info, scope);
      if (!elicit) { pendingRef.current = null; return; }
      if (elicit.chips.some((c) => c.act === 'model' || c.act === 'unsure')) {
        setTurns((tt) => [...tt, { role: 'user', text: t2('chat.walkMe') } as Turn, { role: 'bot', query: g.origQuery, loading: false, narrowedLabel: scope?.label, elicit: { ...elicit, chips: elicit.chips.filter((c) => c.act !== 'steps') } }]);
        return;
      }
      // handleElicit echoes the chip label itself.
      await handleElicit({ label: t2('chat.walkMe'), act: 'start' });
      return;
    }
    setTurns((tt) => [...tt, { role: 'user', text: t2('chat.walkMe') } as Turn]);
    {
      pendingRef.current = { kind: 'flow', flow: g.flow, origQuery: g.origQuery };
      sendingRef.current = true;
      try {
        pendingRef.current = null;
        setTurns((tt) => [...tt, { role: 'bot', query: g.origQuery, loading: true }]);
        await startFlow(g.flow, scope?.label);
      } finally { sendingRef.current = false; }
    }
  }

  // Does the library hold ANY reference for this device type? (cached)
  const docsByCatRef = useRef<Map<string, boolean>>(new Map());
  async function categoryHasDocs(categoryId: string): Promise<boolean> {
    const cached = docsByCatRef.current.get(categoryId);
    if (cached !== undefined) return cached;
    try {
      const { data } = await supabase.from('sensor_models').select('id, consolidated_docs(id, content_markdown)').eq('category_id', categoryId).limit(200);
      const has = ((data ?? []) as any[]).some((m) => (Array.isArray(m.consolidated_docs) ? m.consolidated_docs : [m.consolidated_docs]).some((d: any) => d && d.content_markdown));
      docsByCatRef.current.set(categoryId, has);
      return has;
    } catch { return true; } // unsure → let the normal path try
  }

  // ---------- Document requests ----------
  // The references for the device in scope — or for the device the message
  // names ("manual of ups") — as open-able cards.
  async function referencesFor(mq: string, sc: ScopeT | null): Promise<Hit[]> {
    try {
      let categoryId = sc?.categoryId ?? null;
      let modelId = sc?.modelId ?? null;
      if (!categoryId) {
        const named = namedCategory(mq, await loadCategories());
        if (named) categoryId = named.id;
      }
      if (!categoryId && !modelId) return [];
      let q = supabase.from('consolidated_docs').select('id, content_markdown, sensor_models!inner(id, model_no, name, is_general, category_id, sensor_makes(name))').is('deleted_at', null).neq('content_markdown', '').limit(12);
      q = modelId ? q.eq('sensor_model_id', modelId) : q.eq('sensor_models.category_id', categoryId!);
      const { data } = await q;
      const rows = ((data ?? []) as any[]).filter((d) => (d.content_markdown ?? '').length > 50);
      // The user's own make first when they named one ("microtek ups manual").
      const ql = mq.toLowerCase();
      rows.sort((a, b) => Number(ql.includes(String(b.sensor_models?.sensor_makes?.name ?? '').toLowerCase().split(' ')[0])) - Number(ql.includes(String(a.sensor_models?.sensor_makes?.name ?? '').toLowerCase().split(' ')[0])));
      return rows.map((d) => {
        const sm = d.sensor_models; const mk = Array.isArray(sm?.sensor_makes) ? sm.sensor_makes[0] : sm?.sensor_makes;
        const title = sm?.is_general ? `${sm.name ?? sm.model_no}` : `${mk?.name ?? ''} ${sm?.model_no || sm?.name || ''}`.trim();
        const body = String(d.content_markdown).replace(/^#+ .*$/gm, '').replace(/\s+/g, ' ').trim();
        return { document_id: d.id, document_title: title, section: 'other' as SubmissionSection, snippet: body.slice(0, 220) + (body.length > 220 ? '…' : ''), rank: 0 };
      });
    } catch (e) { console.warn('referencesFor failed', e); return []; }
  }

  // ---------- Contact directory ----------
  // Resolve "EZVIZ contact details" / "whom do I call" from the escalation
  // directory: a make named in the message (or the make of the device in
  // scope) picks that vendor's line; a role word picks that role; otherwise
  // every contact on file is offered, most specific first.
  async function contactCardFor(mq: string, sc: ScopeT | null): Promise<{ title: string; contacts: EscalationContact[] } | null> {
    try {
      if (!makesRef.current) {
        const { data } = await supabase.from('sensor_makes').select('id, name').limit(500);
        makesRef.current = ((data ?? []) as { id: string; name: string }[]);
      }
      const q = ` ${mq.toLowerCase().replace(/[^a-z0-9ऀ-෿]+/g, ' ')} `;
      const named = makesRef.current.filter((m) => m.name.toLowerCase().replace(/[()/+&]/g, ' ').split(/\s+/).filter((w) => w.length >= 3).some((w) => q.includes(` ${w} `)));
      let makeId: string | null = named.length === 1 ? named[0].id : null;
      let makeName: string | null = named.length === 1 ? named[0].name : null;
      const modelId = sc?.modelId ?? null;
      if (!makeId && modelId) {
        const { data: m } = await supabase.from('sensor_models').select('make_id, sensor_makes(name)').eq('id', modelId).maybeSingle();
        makeId = (m as any)?.make_id ?? null;
        const mk = m ? (Array.isArray((m as any).sensor_makes) ? (m as any).sensor_makes[0] : (m as any).sensor_makes) : null;
        makeName = mk?.name ?? null;
      }
      const all = (await fetchContacts()).filter((c) => c.person_name || c.contact);
      const skill = contactSkillHint(mq);
      let list: EscalationContact[] = [];
      let title = t2('chat.contactsTitle');
      if (makeId) {
        list = all.filter((c) => c.make_id === makeId || (c.sensor_model_id && c.sensor_model_id === modelId));
        if (skill) list = list.filter((c) => c.skill_key === skill);
        title = t2('chat.contactFor', { name: makeName ?? '' });
      } else if (skill) {
        list = contactsForSkill(all, skill, { makeId: null, modelId: null });
        title = list[0]?.label ?? title;
      } else {
        // Everything on file, most specific first; other makes' vendor lines
        // are noise unless nothing else exists.
        const rank = (c: EscalationContact) => c.sensor_model_id ? 0 : c.make_id ? 3 : c.plant_id ? 2 : 1;
        list = [...all].sort((a, b) => rank(a) - rank(b));
        if (list.some((c) => !c.make_id)) list = list.filter((c) => !c.make_id);
        // "whom do I call for the UPS": the message names a DEVICE TYPE but no
        // make. The vendor helplines are filed per make, so they were left out
        // and only internal people showed (agent QA 2026-11-13). Lead with
        // the vendor lines of every make that has a model of that type.
        const catId = namedCategory(mq, await loadCategories())?.id ?? sc?.categoryId ?? null;
        if (catId) {
          const { data: ms } = await supabase.from('sensor_models').select('make_id').eq('category_id', catId).eq('is_general', false);
          const makesOfType = new Set(((ms ?? []) as any[]).map((m) => m.make_id).filter(Boolean));
          const vendors = all.filter((c) => c.make_id && makesOfType.has(c.make_id));
          if (vendors.length) list = [...vendors, ...list];
        }
      }
      if (list.length === 0) return null;
      return { title, contacts: list.slice(0, 8) };
    } catch (e) {
      console.warn('contact lookup failed', e);
      return null;
    }
  }

  // ---------- Typed replies inside a flow ----------
  // Returns true when the message was handled as part of the flow.
  async function handleFlowText(q: string): Promise<boolean> {
    const flow = flowRef.current;
    if (!flow) return false;
    const lastNode = [...turns].reverse().find((x) => x.role === 'bot' && (x as any).flowNode) as Extract<Turn, { role: 'bot' }> | undefined;
    const node = lastNode?.flowNode;
    if (!node || node.kind === 'resolve' || node.kind === 'escalate') return false;

    let reply: FlowReply | null = interpretFlowReplyLocal(q, node);
    setInput('');
    if (!reply) {
      // Not obvious locally — ask the model what the reply meant.
      sendingRef.current = true;
      setTurns((tt) => [...tt, { role: 'user', text: q }, { role: 'bot', query: flow.title, loading: true }]);
      try {
        const { data } = await supabase.functions.invoke('chat-answer', {
          body: { mode: 'flow-reply', text: q, node: { kind: node.kind, text: node.text, options: (node.options ?? []).map((o) => o.label) } },
        });
        dlog('flow-reply', { q, data });
        const a = (data as any)?.action;
        reply = a === 'option' ? { action: 'option', option: Number((data as any).option) || 0 }
          : a === 'question' || a === 'new_problem' || a === 'leave' ? { action: a } : { action: 'unclear' };
        if (reply.action === 'option' && reply.option < 1) reply = { action: 'unclear' };
      } catch {
        reply = { action: 'unclear' };
      } finally {
        sendingRef.current = false;
      }
      // Drop the placeholder; each branch below adds its own bot turn.
      setTurns((tt) => tt.filter((x, i) => !(i === tt.length - 1 && x.role === 'bot' && x.loading)));
    } else {
      setTurns((tt) => [...tt, { role: 'user', text: q }]);
    }

    const doneLabel = t2('chat.stepDone');
    const failLabel = t2('chat.stepFailed');
    if (reply.action === 'option') {
      const next = flowReplyNext(reply, node, failTarget(flow.definition, node));
      const label = flowReplyLabel(reply, node, doneLabel, failLabel) ?? q;
      await advanceFlow(label, next, { noEcho: true });
      return true;
    }
    // "talk to a human", "call someone", "kisi se baat karni hai": show this
    // fix's own escalation (who to call) instead of silently stopping.
    if (reply.action === 'leave' || /\b(human|person|someone|somebody|engineer|technician|support|helpline|call (someone|support|the vendor)|baat kar|kisi se|insaan|aadmi)\b/i.test(q)) {
      const esc = flow.definition.nodes.find((n) => n.kind === 'escalate');
      if (esc && /\b(human|person|someone|somebody|engineer|technician|support|helpline|call|baat kar|kisi se|insaan|aadmi)\b/i.test(q)) {
        const turn = await nodeTurn(flow, esc);
        setFlowRun(null);
        setTurns((tt) => [...tt, turn]);
        return true;
      }
    }
    if (reply.action === 'leave') {
      setFlowRun(null); flowRef.current = null; queueRef.current = null; pendingRef.current = null;
      setTurns((tt) => [...tt, { role: 'bot', query: q, loading: false, note: t2('chat.leftFlow') }]);
      return true;
    }
    if (reply.action === 'new_problem') {
      pendingRef.current = null;
      setTurns((tt) => [...tt, { role: 'bot', query: q, loading: false, leaveFlow: { newQuery: q } }]);
      return true;
    }
    if (reply.action === 'question') {
      // Answer from the documentation, scoped to the flow's device, then put
      // the step back on screen so the walk-through continues.
      sendingRef.current = true;
      setTurns((tt) => [...tt, { role: 'bot', query: q, loading: true, narrowedLabel: scope?.label }]);
      try {
        let mq = q;
        try { mq = (await correctSpelling(q)).text; } catch { /* fine */ }
        const modelId = flow.sensor_model_id ?? scope?.modelId ?? null;
        const categoryId = flow.sensor_category_id ?? scope?.categoryId ?? null;
        const result = await Promise.race([
          askAssistant(mq, { sensorModelId: modelId, categoryId }, async () => modelId ? scopedRetrieve(mq, modelId, scope?.generalModelId ?? null) : categoryId ? categoryRetrieve(mq, categoryId) : []),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 40_000)),
        ]);
        if (result.answer || result.hits.length) {
          setTurns((tt) => fillLoadingTurn(tt, { role: 'bot', query: q, loading: false, narrowedLabel: scope?.label, answer: result.answer, citations: result.citations, hits: result.hits, aside: true }));
        } else {
          setTurns((tt) => fillLoadingTurn(tt, { role: 'bot', query: q, loading: false, note: t2('chat.asideNothing'), aside: true }));
        }
      } catch {
        setTurns((tt) => fillLoadingTurn(tt, { role: 'bot', query: q, loading: false, note: t2('chat.serviceDown'), aside: true }));
      } finally {
        sendingRef.current = false;
      }
      await resumeNode(flow, node);
      return true;
    }
    // unclear
    setTurns((tt) => [...tt, { role: 'bot', query: q, loading: false, note: t2('chat.unclearReply'), aside: true }]);
    await resumeNode(flow, node);
    return true;
  }

  // Put the current step back at the bottom (chips active again).
  async function resumeNode(flow: DiagnosticFlow, node: FlowNode) {
    const turn = await nodeTurn(flow, node);
    setTurns((tt) => [...tt, { ...turn, flowResume: true }]);
  }

  // The typed message was a different problem: leave the fix, or keep going.
  async function resolveLeaveFlow(leave: boolean, newQuery: string) {
    const flow = flowRef.current;
    setTurns((tt) => [...tt, { role: 'user', text: leave ? t2('chat.leaveYes') : t2('chat.leaveNo') }]);
    if (leave) {
      setFlowRun(null); flowRef.current = null; queueRef.current = null; pendingRef.current = null;
      await send(newQuery, { scope: scope ?? null, noEcho: true });
      return;
    }
    const lastNode = [...turns].reverse().find((x) => x.role === 'bot' && (x as any).flowNode) as Extract<Turn, { role: 'bot' }> | undefined;
    if (flow && lastNode?.flowNode) await resumeNode(flow, lastNode.flowNode);
  }

  // A resolve node that hands off to another flow ("fix the offline problem
  // first"): start that flow, matched by title within the same category.
  async function startHandoff(title: string) {
    const flow = flowRef.current;
    if (sendingRef.current) return;
    sendingRef.current = true;
    try {
      let q = supabase.from('diagnostic_flows')
        .select('id, sensor_category_id, sensor_model_id, title, trigger_symptoms, definition, status, source_doc_id, created_at, approved_at')
        .eq('status', 'approved').ilike('title', title.replace(/[%_]/g, '')).limit(1);
      if (flow) q = q.eq('sensor_category_id', flow.sensor_category_id);
      const { data } = await q;
      const next = (data ?? [])[0] as DiagnosticFlow | undefined;
      setTurns((tt) => [...tt, { role: 'user', text: t2('chat.handoffStart', { title }) }, { role: 'bot', query: title, loading: true }]);
      if (!next) {
        setTurns((tt) => fillLoadingTurn(tt, { role: 'bot', query: title, loading: false, note: t2('chat.nothing') }));
        return;
      }
      queueRef.current = null;
      await startFlow(next, scope?.label);
    } finally {
      sendingRef.current = false;
    }
  }

  // ---------- Pre-flow elicitation ----------
  // Compose the question asked BEFORE a matched issue's queue starts. Returns
  // null when nothing is runnable for the current scope (e.g. scoped to model
  // X but every linked flow is written for other models).
  function buildElicit(
    issue: Issue,
    info: IssueQueueInfo,
    sc: { modelId?: string | null; categoryId?: string | null; label?: string } | null,
  ): NonNullable<Extract<Turn, { role: 'bot' }>['elicit']> | null {
    // Already scoped to a model → just confirm the issue.
    if (sc?.modelId) {
      if (filterQueueForModel(info.flows, sc.modelId).length === 0) return null;
      return {
        text: t('chat.issueConfirmScoped', { issue: issue.label, label: sc.label }),
        chips: [
          { label: t('chat.startFix'), act: 'start' },
          { label: t('chat.justSteps'), act: 'steps' },
          { label: t('chat.notThis'), act: 'reject' },
        ],
      };
    }
    // Every flow is model-agnostic → make/model is OPTIONAL, don't ask.
    if (info.models.length === 0) {
      return {
        text: t('chat.issueConfirm', { issue: issue.label }),
        chips: [
          { label: t('chat.startFix'), act: 'start' },
          { label: t('chat.justSteps'), act: 'steps' },
          { label: t('chat.notThis'), act: 'reject' },
        ],
      };
    }
    // Exactly one model covered → confirm it's theirs instead of asking open-ended.
    if (info.models.length === 1 && !info.hasGeneral) {
      return {
        text: sc?.categoryId && !sc.modelId
          ? t('chat.issueForDevice', { issue: issue.label, label: info.models[0].label, category: deviceNoun(sc.label) })
          : t('chat.issueForModel', { issue: issue.label, label: info.models[0].label }),
        chips: [
          { label: t('chat.yesStart'), act: 'model', modelId: info.models[0].id },
          { label: t('chat.justSteps'), act: 'steps' },
          { label: t('chat.notThis'), act: 'reject' },
        ],
      };
    }
    // Fixes differ by model → the model is NECESSARY, ask before starting.
    return {
      text: sc?.categoryId && !sc.modelId
        ? t('chat.whichDevice', { issue: issue.label, category: sc.label })
        : t('chat.whichModel', { issue: issue.label }),
      chips: [
        ...info.models.map((m) => ({ label: m.label, act: 'model' as const, modelId: m.id })),
        ...(info.hasGeneral
          ? [{ label: t('chat.modelUnsure'), act: 'unsure' as const }]
          : [{ label: t('chat.notThis'), act: 'reject' as const }]),
      ],
    };
  }

  async function handleElicit(chip: ElicitChip) {
    const p = pendingRef.current;
    if (!p || sendingRef.current) return;
    // "Just give me the steps": the documentation answer for the original
    // question, scoped as the conversation is — no walk-through.
    if (chip.act === 'steps' && p.kind !== 'plantpick') {
      pendingRef.current = null;
      setTurns((tt) => [...tt, { role: 'user', text: chip.label } as Turn]);
      // The matched fix's OWN steps, from the approved definition — never a
      // fresh documentation search. That search was unscoped or worded
      // differently and came back "nothing found", or with steps that did
      // not match the guided fix just offered (2026-11-13).
      const list = p.kind === 'flow' ? [p.flow, ...(p.alts ?? [])] : queueForSteps(p.info);
      if (list.length) { await showSteps(list, 0, p.origQuery); return; }
      await answerSteps(p.origQuery);
      return;
    }
    if (p.kind === 'plantpick') {
      // Their pick scopes the whole conversation; then the original question
      // runs again against that device — without echoing it a second time.
      pendingRef.current = null;
      setTurns((tt) => [...tt, { role: 'user', text: chip.label } as Turn]);
      let next: ScopeT | null = null;
      if (chip.act === 'model' && chip.modelId) {
        const { data: m } = await supabase.from('sensor_models').select('id, model_no, name, sensor_makes(name)').eq('id', chip.modelId).maybeSingle();
        const mk = m ? (Array.isArray((m as any).sensor_makes) ? (m as any).sensor_makes[0] : (m as any).sensor_makes) : null;
        if (m) next = { modelId: (m as any).id, generalModelId: p.generalModelId, categoryId: p.categoryId, label: `${mk?.name ?? ''} ${(m as any).model_no || (m as any).name}`.trim() };
      }
      if (!next) next = { categoryId: p.categoryId, generalModelId: p.generalModelId, label: p.categoryName };
      setScope(next);
      await send(p.origQuery, { scope: next, noEcho: true });
      return;
    }
    sendingRef.current = true;
    try {
      // Single matched flow: confirm, then run it (no queue, no model question
      // — the flow already names the sensor it belongs to).
      if (p.kind === 'flow') {
        if (chip.act === 'start') {
          pendingRef.current = null;
          // Other matching fixes queue behind this one: "Still not fixed —
          // try the next fix" appears at the end of the walk-through.
          queueRef.current = p.alts?.length ? { issueLabel: p.flow.title, flows: [p.flow, ...p.alts], index: 0 } : null;
          setQueueTick((x) => x + 1);
          setTurns((t) => [...t, { role: 'user', text: chip.label }, { role: 'bot', query: p.origQuery, loading: true }]);
          await startFlow(p.flow, scope?.label);
          return;
        }
        pendingRef.current = null;
        logUnanswered({ query: p.origQuery, source: 'chat', sensorModelId: scope?.modelId ?? null });
        setTurns((t) => [...t, { role: 'user', text: chip.label }, { role: 'bot', query: p.origQuery, loading: true }]);
        const opts = await symptomOptions(scope);
        setTurns((t) => fillLoadingTurn(t, { role: 'bot', query: p.origQuery, loading: false, narrowedLabel: scope?.label, probe: { text: probeText(scope?.label), options: opts } }));
        return;
      }
      if (chip.act === 'reject') {
        // Wrong guess — fall back to the symptom probe so they can tell us
        // what it's actually doing, and log the miss for the admins.
        pendingRef.current = null;
        logUnanswered({ query: p.origQuery, source: 'chat', sensorModelId: scope?.modelId ?? null });
        setTurns((t) => [...t, { role: 'user', text: chip.label }, { role: 'bot', query: p.origQuery, loading: true }]);
        const options = await symptomOptions(scope);
        setTurns((t) => fillLoadingTurn(t, { role: 'bot', query: p.origQuery, loading: false, narrowedLabel: scope?.label, probe: { text: probeText(scope?.label), options } }));
        return;
      }
      let runScope = scope;
      let queue: DiagnosticFlow[];
      if (chip.act === 'model' && chip.modelId) {
        // Their answer scopes the whole conversation, not just this queue.
        const { data: m } = await supabase
          .from('sensor_models')
          .select('id, model_no, name, category_id, sensor_makes(name)')
          .eq('id', chip.modelId).maybeSingle();
        if (m) {
          const mk = Array.isArray((m as any).sensor_makes) ? (m as any).sensor_makes[0] : (m as any).sensor_makes;
          const { data: gm } = await supabase.from('sensor_models').select('id').eq('is_general', true).eq('category_id', (m as any).category_id).maybeSingle();
          runScope = {
            modelId: (m as any).id,
            generalModelId: (gm as any)?.id ?? null,
            categoryId: (m as any).category_id,
            label: `${mk?.name ?? ''} ${(m as any).model_no || (m as any).name}`.trim(),
          };
          setScope(runScope);
        }
        queue = filterQueueForModel(p.info.flows, chip.modelId);
      } else if (chip.act === 'unsure') {
        queue = filterQueueForModel(p.info.flows, null); // general fixes only — never another model's
      } else {
        queue = filterQueueForModel(p.info.flows, runScope?.modelId ?? null);
      }
      pendingRef.current = null;
      // A silent return here left the user tapping a chip and getting NOTHING
      // back (reachable when the issue lists models whose flows do not survive
      // the model filter). Fall through to the symptom probe instead.
      if (queue.length === 0) {
        logUnanswered({ query: p.origQuery, source: 'chat', sensorModelId: runScope?.modelId ?? null });
        setTurns((t) => [...t, { role: 'user', text: chip.label }, { role: 'bot', query: p.origQuery, loading: true }]);
        const opts = await symptomOptions(runScope);
        setTurns((t) => fillLoadingTurn(t, { role: 'bot', query: p.origQuery, loading: false, narrowedLabel: runScope?.label, probe: { text: probeText(runScope?.label), options: opts } }));
        return;
      }
      queueRef.current = { issueLabel: p.issue.label, flows: queue, index: 0 };
      setQueueTick((t) => t + 1);
      setTurns((t) => [...t, { role: 'user', text: chip.label }, { role: 'bot', query: p.origQuery, loading: true }]);
      await startFlow(queue[0], runScope?.label);
    } finally {
      sendingRef.current = false;
    }
  }

  // ---------- Diagnostic flow runner ----------
  // Present one node per bot turn; option chips (or Done / Didn't work) drive
  // the walk. Terminal nodes (resolve/escalate) end the run and show feedback.

  async function nodeTurn(flow: DiagnosticFlow, node: FlowNode, opts?: { first?: boolean; scopeLabel?: string }): Promise<Extract<Turn, { role: 'bot' }>> {
    const terminal = node.kind === 'resolve' || node.kind === 'escalate';
    let contacts: EscalationContact[] = [];
    let makeChoices: NonNullable<Extract<Turn, { role: 'bot' }>['escalateMakeChoices']> = [];
    if (node.kind === 'escalate' && node.skill) {
      try {
        // The right person differs by plant and (for vendor support) by make
        // and even model — resolve model → make → global; plant rows all show.
        let makeId: string | null = null;
        const modelId = flow.sensor_model_id ?? scope?.modelId ?? null;
        if (modelId) {
          const { data: m } = await supabase.from('sensor_models').select('make_id').eq('id', modelId).maybeSingle();
          makeId = (m as any)?.make_id ?? null;
        }
        const all = await fetchContacts();
        contacts = contactsForSkill(all, node.skill, { makeId, modelId });
        // Category-level run (no plant, no model): a vendor number depends on
        // the make, so instead of "no contact on file" ask which make it is —
        // offering only the makes that actually have a contact for this skill
        // and a model in this category.
        if (!makeId && !contacts.some((c) => c.person_name || c.contact)) {
          const byMake = new Map<string, string>();
          for (const c of all) if (c.skill_key === node.skill && c.active !== false && c.make_id && (c.person_name || c.contact)) byMake.set(c.make_id, c.make_name ?? '');
          if (byMake.size > 0) {
            const [{ data: models }, { data: cat }] = await Promise.all([
              supabase.from('sensor_models').select('id, make_id').eq('category_id', flow.sensor_category_id).eq('is_general', false).in('make_id', [...byMake.keys()]),
              supabase.from('sensor_categories').select('name').eq('id', flow.sensor_category_id).maybeSingle(),
            ]);
            const perMake = new Map<string, string[]>();
            for (const m of (models ?? []) as any[]) (perMake.get(m.make_id) ?? perMake.set(m.make_id, []).get(m.make_id)!).push(m.id);
            makeChoices = [...byMake.entries()]
              .filter(([id]) => perMake.has(id))
              .map(([id, name]) => ({ makeId: id, makeName: name, modelId: perMake.get(id)!.length === 1 ? perMake.get(id)![0] : null, categoryName: (cat as any)?.name ?? '' }))
              .sort((a, b) => a.makeName.localeCompare(b.makeName));
          }
        }
      } catch { contacts = []; }
    }
    const q = queueRef.current;
    return {
      role: 'bot',
      query: flow.title,
      loading: false,
      narrowedLabel: opts?.scopeLabel,
      flowNode: node,
      flowTitle: opts?.first ? flow.title : undefined,
      flowTerminal: terminal,
      escalateContacts: contacts,
      escalateMakeChoices: makeChoices.length ? makeChoices : undefined,
      queuePos: opts?.first && q && q.flows.length > 1 ? { index: q.index + 1, total: q.flows.length, issueLabel: q.issueLabel } : undefined,
    };
  }

  // Multi-problem message: start one of the listed problems; it runs through
  // the normal pipeline as if typed alone, and leaves the drawer's queue.
  async function startProblem(p: Problem) {
    setProblemQueue((qq) => qq.filter((x) => x !== p));
    await send(p.text, { scope: null });
  }
  function dismissProblem(p: Problem) { setProblemQueue((qq) => qq.filter((x) => x !== p)); }

  // The operator told us the make at the escalation step: show that make's
  // contact in place, and scope the rest of the conversation to it.
  async function pickEscalationMake(turnIndex: number, choice: { makeId: string; makeName: string; modelId: string | null }) {
    const turn = turns[turnIndex] as Extract<Turn, { role: 'bot' }> | undefined;
    const skill = turn?.flowNode?.skill; if (!skill) return;
    const contacts = contactsForSkill(await fetchContacts(), skill, { makeId: choice.makeId, modelId: choice.modelId });
    let label = choice.makeName;
    if (choice.modelId) {
      const { data: m } = await supabase.from('sensor_models').select('id, model_no, name, category_id').eq('id', choice.modelId).maybeSingle();
      if (m) {
        label = `${choice.makeName} ${(m as any).model_no || (m as any).name}`.trim();
        const { data: gm } = await supabase.from('sensor_models').select('id').eq('is_general', true).eq('category_id', (m as any).category_id).maybeSingle();
        setScope({ modelId: (m as any).id, generalModelId: (gm as any)?.id ?? null, categoryId: (m as any).category_id, label });
      }
    }
    setTurns((tt) => tt.map((x, i) => (i === turnIndex && x.role === 'bot') ? { ...x, escalateContacts: contacts, escalateMakeChoices: undefined, narrowedLabel: label } : x));
  }

  async function startFlow(rawFlow: DiagnosticFlow, scopeLabel?: string) {
    // Steps are stored in English; translate the whole flow once (cached on
    // device) so a Hindi/Marathi/... user reads AND hears their language.
    const definition = await translateFlowDefinition(rawFlow, i18n.language);
    const flow: DiagnosticFlow = definition === rawFlow.definition ? rawFlow : { ...rawFlow, definition };
    const start = getNode(flow.definition, flow.definition.start);
    if (!start) return; // validator should prevent this; RAG path already skipped, show not-found
    flowRef.current = flow;
    setFlowRun({ flow });
    const turn = await nodeTurn(flow, start, { first: true, scopeLabel });
    const terminal = start.kind === 'resolve' || start.kind === 'escalate';
    if (terminal) setFlowRun(null);
    setTurns((t) => fillLoadingTurn(t, turn));
  }

  // Undo the last flow choice: drop the last choice + its node, re-activate the
  // previous node's chips. Only works while there's an earlier node to return to.
  function flowBack() {
    const flow = flowRef.current;
    if (!flow) return;
    setTurns((t) => {
      let lastBot = -1;
      for (let i = t.length - 1; i >= 0; i--) if (t[i].role === 'bot' && (t[i] as any).flowNode) { lastBot = i; break; }
      let prevBot = -1;
      for (let i = lastBot - 1; i >= 0; i--) if (t[i].role === 'bot' && (t[i] as any).flowNode) { prevBot = i; break; }
      if (prevBot < 0) return t; // already at the first node — nothing to undo
      return t.slice(0, prevBot + 1);
    });
    setFlowRun({ flow });
  }

  // Start the next fix in the issue's queue (after the current one ended
  // without resolving). Echoes the tap, advances the index, runs the flow.
  async function advanceQueue() {
    const q = queueRef.current;
    if (!q || q.index + 1 >= q.flows.length) return;
    q.index += 1;
    setQueueTick((t) => t + 1);
    const next = q.flows[q.index];
    const label = i18n.t('chat.nextFix');
    setTurns((prev) => [...prev, { role: 'user', text: label }, { role: 'bot', query: next.title, loading: true }]);
    flowRef.current = next;
    setFlowRun({ flow: next });
    const start = getNode(next.definition, next.definition.start);
    if (!start) { setFlowRun(null); return; }
    const turn = await nodeTurn(next, start, { first: true });
    if (start.kind === 'resolve' || start.kind === 'escalate') setFlowRun(null);
    setTurns((t) => fillLoadingTurn(t, turn));
  }

  const queueHasNext = () => {
    const q = queueRef.current;
    return !!q && q.index + 1 < q.flows.length;
  };

  // "It still didn't work" from a resolve node → next fix in the queue if one
  // remains; else the flow's escalation (who to call); else raise a ticket.
  async function flowStillStuck(onNoEscalate: () => void) {
    if (queueHasNext()) { await advanceQueue(); return; }
    const flow = flowRef.current;
    // Only auto-route to a contact when the flow has ONE escalation — with
    // multiple branches we can't know which applies, so raise a ticket instead
    // of pointing the technician at the wrong person.
    const escs = flow?.definition.nodes.filter((n) => n.kind === 'escalate') ?? [];
    if (!flow || escs.length !== 1) { onNoEscalate(); return; }
    const stuckLabel = i18n.t('chat.stillStuck');
    setTurns((prev) => [...prev, { role: 'user', text: stuckLabel }, { role: 'bot', query: flow.title, loading: true }]);
    const turn = await nodeTurn(flow, escs[0]);
    setFlowRun(null);
    setTurns((t) => fillLoadingTurn(t, turn));
  }

  // Advance from the node shown in the LAST bot turn via a chip tap (or a
  // typed reply that resolved to one — then the typed text is already echoed).
  async function advanceFlow(choiceLabel: string, nextId: string | null, opts?: { noEcho?: boolean }) {
    const flow = flowRun?.flow ?? flowRef.current;
    if (!flow) return;
    const next = nextId ? getNode(flow.definition, nextId) : null;
    if (!next) { setFlowRun(null); return; }
    const terminal = next.kind === 'resolve' || next.kind === 'escalate';
    // Echo the choice as a user bubble, then show the next node.
    setTurns((t) => [...t, ...(opts?.noEcho ? [] : [{ role: 'user', text: choiceLabel } as Turn]), { role: 'bot', query: flow.title, loading: true }]);
    const turn = await nodeTurn(flow, next);
    if (terminal) setFlowRun(null);
    setTurns((t) => fillLoadingTurn(t, turn));
  }

  // Re-scope a bot turn to a specific sensor (+ its category general guidance),
  // and remember the scope so following questions stay scoped too.
  async function narrowTurn(turnIndex: number, query: string, modelId: string, generalModelId: string | null, label: string, categoryId: string | null) {
    // The picker supplies the model's REAL category — never trust the render
    // closure's scope here (send() may have set a category concurrently).
    const newScope = { modelId, generalModelId, label, categoryId };
    setScope(newScope);
    setTurns((t) => t.map((turn, i) => (i === turnIndex && turn.role === 'bot') ? { ...turn, loading: true } : turn));
    try {
      // The original question may have been vague ("sensor not working") — now
      // that we know WHICH sensor, check the router first (a rule may handle
      // the generic phrasing), then ask what it's doing rather than re-running
      // a search that can only produce a generic dump.
      let vague = false;
      try { vague = isVagueQuery((await correctSpelling(query)).text); } catch { vague = isVagueQuery(query); }
      if (vague) {
        const routed = await matchRule(query, [modelId, generalModelId].filter(Boolean) as string[]);
        if (!routed) logUnanswered({ query, source: 'chat', sensorModelId: modelId });
        const options = routed ? [] : await symptomOptions(newScope);
        setTurns((t) => t.map((turn, i) => (i === turnIndex && turn.role === 'bot')
          ? { ...turn, loading: false, narrowedLabel: label, answer: null, citations: [], hits: [], routed: routed ?? null, probe: routed ? undefined : { text: probeText(label), options } }
          : turn));
        return;
      }
      const [result, routed] = await Promise.all([
        askAssistant(query, { sensorModelId: modelId }, () => scopedRetrieve(query, modelId, generalModelId)),
        matchRule(query, [modelId, generalModelId].filter(Boolean) as string[]),
      ]);
      setTurns((t) => t.map((turn, i) => (i === turnIndex && turn.role === 'bot')
        ? { ...turn, loading: false, narrowedLabel: label, answer: result.answer, citations: result.citations, hits: result.hits, routed }
        : turn));
    } catch (e) {
      console.warn('narrowTurn failed', e);
      setTurns((t) => t.map((turn, i) => (i === turnIndex && turn.role === 'bot')
        ? { ...turn, loading: false, narrowedLabel: label, answer: null, citations: [], hits: [] }
        : turn));
    }
  }

  function openSection(query: string, docId: string, section: string) {
    onClose();
    nav(`/consolidated/${docId}?q=${encodeURIComponent(query)}&section=${encodeURIComponent(section)}`);
  }

  function openHit(query: string, hit: Hit) {
    onClose();
    const sec = hit.sectionBody ? `&section=${encodeURIComponent(hit.section)}` : '';
    nav(`/consolidated/${hit.document_id}?q=${encodeURIComponent(query)}${sec}`);
  }

  function openCitation(query: string, c: Citation, answer?: string) {
    onClose();
    nav(
      `/consolidated/${c.document_id}?q=${encodeURIComponent(query)}&section=${encodeURIComponent(c.section)}`,
      { state: answer ? { answer } : undefined },
    );
  }

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div className="absolute inset-0 bg-slate-900/50 backdrop-blur-sm" onClick={onClose} />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('chat.title')}
        className="relative bg-slate-50 w-full max-w-md h-[100dvh] flex flex-col overflow-hidden shadow-2xl animate-[slideIn_180ms_ease-out]"
      >
        {/* Header */}
        <div className="relative overflow-hidden bg-gradient-to-br from-brand-600 via-brand-700 to-brand-900 text-white px-4 sm:px-5 py-4">
          <div aria-hidden className="pointer-events-none absolute -top-12 -right-6 w-40 h-40 rounded-full bg-white/10 blur-3xl" />
          <div className="relative flex items-center gap-3">
            <span className="relative shrink-0">
              <span className="w-10 h-10 rounded-2xl bg-white/15 ring-1 ring-white/20 flex items-center justify-center">
                <Bot size={20} strokeWidth={2} />
              </span>
              <span className="absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full bg-emerald-400 ring-2 ring-brand-800" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-base font-semibold tracking-tight leading-tight truncate">{t('chat.title')}</div>
              <div className="text-[11px] text-white/70 inline-flex items-center gap-1">
                <Sparkles size={11} /> {t('chat.assistant')}
              </div>
            </div>
            <button ref={closeRef} onClick={onClose} aria-label="Close assistant" className="tap rounded-lg hover:bg-white/15 w-9 h-9 flex items-center justify-center transition shrink-0">
              <X size={19} />
            </button>
          </div>
        </div>

        {/* Active sensor scope — persistent indicator + clear */}
        {scope && (
          <div className="bg-brand-50 border-b border-brand-100 px-4 py-2 flex items-center gap-2">
            <Cpu size={14} className="text-brand-700 shrink-0" />
            <span className="text-xs text-brand-800 min-w-0 truncate">
              Answering for <strong className="font-semibold">{scope.label}</strong>{plant && <span className="text-brand-700/70"> · {t('chat.plantChip', { plant: plant.code || plant.name })}</span>}
            </span>
            <button
              onClick={() => setScope(null)}
              className="ml-auto tap inline-flex items-center gap-1 text-xs text-slate-500 hover:text-red-600 transition shrink-0"
            >
              Clear <X size={12} />
            </button>
          </div>
        )}

        {/* Messages */}
        <div ref={scrollRef} role="log" aria-live="polite" aria-label="Conversation" className="flex-1 min-w-0 overflow-y-auto overflow-x-hidden p-4 space-y-4">
          {turns.length === 0 && (
            <div className="space-y-4">
              {/* Welcome bubble */}
              <div className="flex items-start gap-2.5">
                <span className="w-8 h-8 rounded-xl bg-gradient-to-br from-brand-600 to-brand-800 text-white flex items-center justify-center shrink-0 shadow-sm">
                  <Bot size={16} />
                </span>
                <div className="min-w-0 rounded-2xl rounded-tl-md bg-white border border-slate-200 shadow-sm px-3.5 py-3">
                  <div className="text-sm text-slate-700 leading-relaxed">{t('chat.intro')}</div>
                  <div className="text-xs text-slate-500 mt-1.5">{t('chat.note')}</div>
                </div>
              </div>
              {/* Where are you? — optional, and the single biggest shortcut */}
              <div className="pl-10 space-y-2">
                <div className="rounded-xl border border-brand-100 bg-brand-50/60 px-3 py-2.5">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="text-xs font-semibold text-brand-900">{t('chat.whereAreYou')}</div>
                    <PlantSwitcher variant="light" />
                  </div>
                  <div className="text-[11px] text-slate-600 mt-1.5">{t('chat.whereHint')}</div>
                </div>
                {/* How the assistant narrows down — plant → make → model, and electronics too */}
                <details className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs text-slate-600">
                  <summary className="cursor-pointer font-semibold text-slate-700">{t('chat.howTitle')}</summary>
                  <ul className="mt-2 space-y-1.5">
                    <li className="flex gap-2"><MapPin size={13} className="text-brand-700 shrink-0 mt-0.5" /><span>{t('chat.howPlant')}</span></li>
                    <li className="flex gap-2"><Layers size={13} className="text-brand-700 shrink-0 mt-0.5" /><span>{t('chat.howMake')}</span></li>
                    <li className="flex gap-2"><Cpu size={13} className="text-brand-700 shrink-0 mt-0.5" /><span>{t('chat.howModel')}</span></li>
                    <li className="flex gap-2"><Zap size={13} className="text-amber-600 shrink-0 mt-0.5" /><span>{t('chat.howElectronics')}</span></li>
                  </ul>
                </details>
              </div>
              {/* Suggestion chips — from the plant's own register when one is picked */}
              <div className="pl-10">
                <div className="text-[11px] uppercase tracking-wide font-semibold text-slate-400 mb-2">{plant ? `${t('chat.askAbout')} ${plant.name}` : t('chat.tryOne')}</div>
                <div className="flex flex-col gap-2">
                  {introSuggestions.map((s) => (
                    <button key={s} onClick={() => send(s)}
                      className="tap group text-left text-sm bg-white border border-slate-200 hover:border-brand-700 rounded-xl px-3 py-2.5 transition shadow-sm flex items-center gap-2.5">
                      <span className="w-7 h-7 rounded-lg bg-brand-50 text-brand-700 flex items-center justify-center shrink-0 group-hover:bg-brand-700 group-hover:text-white transition">
                        <Wrench size={14} />
                      </span>
                      <span className="flex-1 min-w-0 text-slate-700 group-hover:text-brand-800">{s}</span>
                      <ArrowRight size={14} className="text-slate-300 group-hover:text-brand-700 transition shrink-0" />
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {turns.map((turn, i) => turn.role === 'user' ? (
            <div key={i} ref={i === lastUserIndex ? lastUserRef : undefined} className="flex justify-end scroll-mt-3">
              <div className="max-w-[82%] bg-gradient-to-br from-brand-600 to-brand-800 text-white rounded-2xl rounded-tr-md px-4 py-2.5 text-sm shadow-sm">{turn.text}</div>
            </div>
          ) : (
            <div key={i} className="flex items-start gap-2.5">
              <span className="w-8 h-8 rounded-xl bg-gradient-to-br from-brand-600 to-brand-800 text-white flex items-center justify-center shrink-0 shadow-sm mt-0.5">
                <Bot size={16} />
              </span>
              <div className="min-w-0 flex-1 space-y-2">
              {/* Router: an approved rule matched — point at the exact procedure */}
              {!turn.loading && turn.routed && (
                <RoutedCard routed={turn.routed} onOpen={(docId, section) => openSection(turn.query, docId, section)} />
              )}

              {turn.loading ? (
                <div className="inline-flex items-center gap-2 rounded-2xl rounded-tl-md bg-white border border-slate-200 shadow-sm px-3.5 py-3">
                  <span className="dp-typing"><span></span><span></span><span></span></span>
                  <span className="text-xs text-slate-400">{slow ? t('chat.slow') : `${t('chat.title')} is thinking…`}</span>
                </div>
              ) : turn.note ? (
                <div className="rounded-2xl rounded-tl-md bg-white border border-slate-200 shadow-sm px-3.5 py-3 text-sm text-slate-700 leading-relaxed space-y-2.5">
                  <div>{turn.note}</div>
                  {turn.retry && i === turns.length - 1 && (
                    <div className="flex flex-col gap-1.5">
                      <button onClick={() => send(turn.retry!)} className={CHIP_CLS}>{t('chat.tryAgain')}</button>
                      <button onClick={() => { onClose(); nav('/browse'); }} className={CHIP_CLS}>{t('chat.searchInstead')}</button>
                    </div>
                  )}
                </div>
              ) : turn.multi ? (
                <div className="rounded-2xl rounded-tl-md bg-white border border-slate-200 shadow-sm px-3.5 py-3 space-y-2.5">
                  <div className="text-sm text-slate-700 leading-relaxed">{t('chat.multiIntro', { n: turn.multi.items.length })}</div>
                  <ol className="space-y-1.5">
                    {turn.multi.items.map((p, idx) => (
                      <li key={idx}>
                        <button onClick={() => startProblem(p)} disabled={i !== turns.length - 1 || !problemQueue.includes(p)}
                          className={`${CHIP_CLS} disabled:opacity-50 disabled:pointer-events-none flex items-center gap-2`}>
                          <span className="w-5 h-5 rounded-full bg-brand-700 text-white text-[11px] font-bold inline-flex items-center justify-center shrink-0">{idx + 1}</span>
                          <span className="flex-1 min-w-0 text-left">{p.text}</span>
                          {p.categoryName && <span className="text-[10px] text-slate-400 shrink-0">{p.categoryName}</span>}
                        </button>
                      </li>
                    ))}
                  </ol>
                  <div className="text-[11px] text-slate-400">{t('chat.multiSuggest')}</div>
                </div>
              ) : turn.probe ? (
                <div className="rounded-2xl rounded-tl-md bg-white border border-slate-200 shadow-sm px-3.5 py-3 space-y-2.5">
                  <div className="text-sm text-slate-700 leading-relaxed">{turn.probe.text}</div>
                  <div className="flex flex-col gap-1.5">
                    {turn.probe.options.map((o, idx) => (
                      <button key={idx} onClick={() => send(o)} className={CHIP_CLS}>{o}</button>
                    ))}
                  </div>
                  <div className="text-[11px] text-slate-400">{t('chat.ownWords')}</div>
                </div>
              ) : turn.elicit ? (
                <div className="rounded-2xl rounded-tl-md bg-white border border-slate-200 shadow-sm px-3.5 py-3 space-y-2.5">
                  <div className="text-sm text-slate-700 leading-relaxed">{turn.elicit.text}</div>
                  <div className="flex flex-col gap-1.5">
                    {turn.elicit.chips.map((c, idx) => (
                      <button key={idx} onClick={() => handleElicit(c)} disabled={i !== turns.length - 1}
                        className={`${CHIP_CLS} disabled:opacity-50 disabled:pointer-events-none`}>
                        {c.label}
                      </button>
                    ))}
                  </div>
                </div>
              ) : turn.leaveFlow ? (
                <div className="rounded-2xl rounded-tl-md bg-white border border-amber-200 shadow-sm px-3.5 py-3 space-y-2.5">
                  <div className="text-sm text-slate-700 leading-relaxed">{t('chat.leaveAsk')}</div>
                  <div className="flex flex-col gap-1.5">
                    <button onClick={() => resolveLeaveFlow(true, turn.leaveFlow!.newQuery)} disabled={i !== turns.length - 1} className={`${CHIP_CLS} disabled:opacity-50 disabled:pointer-events-none`}>{t('chat.leaveYes')}</button>
                    <button onClick={() => resolveLeaveFlow(false, turn.leaveFlow!.newQuery)} disabled={i !== turns.length - 1} className={`${CHIP_CLS} disabled:opacity-50 disabled:pointer-events-none`}>{t('chat.leaveNo')}</button>
                  </div>
                </div>
              ) : turn.steps ? (
                <StepsCard
                  title={turn.steps.flows[turn.steps.index].title}
                  markdown={turn.steps.markdown}
                  pos={turn.steps.flows.length > 1 ? { n: turn.steps.index + 1, total: turn.steps.flows.length } : null}
                  nextTitle={turn.steps.flows[turn.steps.index + 1]?.title ?? null}
                  active={i === turns.length - 1 && !flowRun}
                  onNext={() => nextSteps(turn)}
                  onWalk={() => walkSteps(turn)}
                />
              ) : turn.contactCard ? (
                <ContactCard title={turn.contactCard.title} contacts={turn.contactCard.contacts} />
              ) : turn.flowNode ? (
                <FlowNodeCard
                  turn={turn}
                  active={i === turns.length - 1 && !!flowRun}
                  isLast={i === turns.length - 1}
                  onChoose={advanceFlow}
                  failNext={flowRun ? failTarget(flowRun.flow.definition, turn.flowNode) : null}
                  onTicket={() => openTicket(turn)}
                  onBack={i === turns.length - 1 && flowRef.current && !turn.flowResume
                    && turns.filter((tn) => tn.role === 'bot' && (tn as any).flowNode).length >= 2
                    ? flowBack : undefined}
                  onStillStuck={() => flowStillStuck(() => openTicket(turn))}
                  hasEscalation={(flowRef.current?.definition.nodes.filter((n) => n.kind === 'escalate').length ?? 0) === 1}
                  hasNextFix={queueHasNext()}
                  onNextFix={queueHasNext() ? advanceQueue : undefined}
                  onPickMake={(choice) => pickEscalationMake(i, choice)}
                  onHandoff={i === turns.length - 1 ? startHandoff : undefined}
                />
              ) : turn.answer ? (
                <>
                  {turn.aside && <div className="text-[11px] text-slate-400 italic">{t('chat.asideNote')}</div>}
                  <AnswerCard
                    answer={turn.answer}
                    citations={turn.citations ?? []}
                    narrowedLabel={turn.narrowedLabel}
                    onOpenCitation={(c) => openCitation(turn.query, c, turn.answer ?? undefined)}
                  />
                  {turn.offerGuide && i === turns.length - 1 && !flowRun && (
                    <button onClick={() => startGuide(turn.offerGuide!)}
                      className="tap w-full inline-flex items-center justify-center gap-1.5 rounded-xl border border-brand-300 bg-brand-50/60 text-brand-800 px-3 py-2.5 text-xs font-semibold hover:bg-brand-100 transition">
                      <GitBranch size={13} /> {t('chat.walkMe')} · {turn.offerGuide.kind === 'flow' ? turn.offerGuide.flow.title : turn.offerGuide.issue.label}
                    </button>
                  )}
                </>
              ) : (turn.hits && turn.hits.length > 0) ? (
                <>
                  <div className="card-tight bg-white text-sm text-slate-700">
                    {turn.narrowedLabel
                      ? <>Showing results for <strong>{turn.narrowedLabel}</strong>.</>
                      : t('chat.found', { count: turn.hits.length })}
                  </div>
                  {turn.hits.map((h) => (
                    <ChatHit key={h.document_id} hit={h} query={turn.query} onOpen={() => openHit(turn.query, h)} openLabel={t('chat.open')} />
                  ))}
                </>
              ) : turn.webAnswer ? (
                <WebAnswerCard data={turn.webAnswer} />
              ) : turn.webLoading ? (
                <div className="inline-flex items-center gap-2 rounded-2xl rounded-tl-md bg-white border border-slate-200 shadow-sm px-3.5 py-3">
                  <span className="dp-typing"><span></span><span></span><span></span></span>
                  <span className="text-xs text-slate-400">Searching the web…</span>
                </div>
              ) : turn.routed ? null : (
                <div className="card-tight bg-white text-sm text-slate-600 space-y-2.5">
                  {/* Not scoped to a sensor yet? Then "nothing documented" is
                      usually FALSE — a broad search pulls whichever sensor's
                      manual shares the most words, and the model rightly
                      refuses to answer a COD question from a flow meter's
                      pages. Ask which sensor (the picker is right below)
                      instead of telling the user the library is empty. */}
                  <div>{turn.noDocsFor ? t('chat.noDocsFor', { category: turn.noDocsFor }) : scope?.modelId ? t('chat.nothing') : scope?.categoryId ? t('chat.nothingIn', { category: scope.label }) : t('chat.nothingNarrow')}</div>
                  <div className="flex flex-col gap-2">
                    <button
                      onClick={() => fetchWebAnswer(i, turn.query)}
                      className={`tap inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold transition ${
                        scope?.modelId
                          ? 'bg-gradient-to-br from-brand-600 to-brand-800 text-white hover:from-brand-700 hover:to-brand-900'
                          : 'border border-slate-200 text-slate-600 hover:border-brand-700 hover:text-brand-700'
                      }`}
                    >
                      <Globe size={13} /> Get an answer from the web
                    </button>
                    <a
                      href={`https://www.google.com/search?q=${encodeURIComponent(turn.query + ' sensor troubleshooting')}`}
                      target="_blank" rel="noreferrer"
                      onClick={() => logEvent({ event: 'web_search', query: turn.query, source: 'chat' })}
                      className="inline-flex items-center justify-center gap-1.5 text-xs font-medium text-slate-500 hover:text-brand-700 transition"
                    >
                      {t('chat.searchWeb')} <ExternalLink size={11} />
                    </a>
                  </div>
                </div>
              )}

              {/* Listen — read this reply aloud (hands-free / low-literacy use). */}
              {ttsSupported && !turn.loading && speakableTurnText(turn) && (
                <button
                  onClick={() => {
                    if (speakingIdx === i) { stopSpeaking(); setSpeakingIdx(null); }
                    else { setSpeakingIdx(i); speak(speakableTurnText(turn)!, i18n.language, () => setSpeakingIdx(null)); }
                  }}
                  className={`tap inline-flex items-center gap-1.5 text-[11px] font-medium transition ${speakingIdx === i ? 'text-brand-700' : 'text-slate-400 hover:text-brand-700'}`}
                  aria-label={speakingIdx === i ? t('chat.stopListen') : t('chat.listen')}
                >
                  {speakingIdx === i ? <><VolumeX size={13} /> {t('chat.stopListen')}</> : <><Volume2 size={13} /> {t('chat.listen')}</>}
                </button>
              )}

              {/* Did this help? — feedback + continue + log-a-ticket (tracked).
                  Shown on every real attempt, including no-result (they may have
                  resolved it via the web / a ticket). Mid-flow nodes skip it —
                  feedback belongs at the end of a diagnostic run. */}
              {!turn.loading && !turn.note && !turn.probe && !turn.elicit && !turn.multi && !turn.leaveFlow && !turn.aside && (!turn.flowNode || (turn.flowTerminal && !turn.flowNode.handoff)) && (
                <div className="rounded-xl border border-slate-200 bg-white px-3 py-2.5">
                  <AnswerFeedback
                    key={`${turn.narrowedLabel ?? ''}|${turn.answer ? turn.answer.slice(0, 24) : (turn.hits?.[0]?.document_id ?? '')}`}
                    source="chat"
                    compact
                    query={turn.query}
                    consolidatedDocId={turn.answer ? (turn.citations?.[0]?.document_id ?? null) : (turn.hits?.[0]?.document_id ?? null)}
                    onContinue={focusInput}
                    onLogTicket={() => openTicket(turn)}
                  />
                </div>
              )}

              {/* Guided sensor picker — shown until narrowed to a specific model.
                  When a TYPE is already inferred/scoped it jumps to the make step.
                  Hidden during a flow run — the flow's own chips drive the turn. */}
              {!turn.loading && !turn.note && !turn.elicit && !turn.multi && !turn.flowNode && !turn.contactCard && !turn.steps && !turn.leaveFlow && !turn.aside && !turn.noDocsFor && !flowRun && i === turns.length - 1 && !scope?.modelId && (
                <GuidedNarrow
                  key={`gn-${i}-${scope?.categoryId ?? 'none'}`}
                  initialCategoryId={scope?.categoryId ?? undefined}
                  orderedCategoryIds={routeOrder}
                  onPick={(modelId, generalModelId, label, categoryId) => narrowTurn(i, turn.query, modelId, generalModelId, label, categoryId)}
                />
              )}
              </div>
            </div>
          ))}
          {/* Still-to-do strip: the other problems from a multi-problem message,
              shown only between problems (never mid-flow, never on the list itself). */}
          {problemQueue.length > 0 && !flowRun && turns.length > 0 && !(turns[turns.length - 1] as any).multi && !(turns[turns.length - 1] as any).loading && !(turns[turns.length - 1] as any).elicit && !(turns[turns.length - 1] as any).probe && (
            <div className="pl-10">
              <div className="rounded-xl border border-amber-200 bg-amber-50/70 px-3 py-2.5 space-y-1.5">
                <div className="text-[11px] uppercase tracking-wide font-semibold text-amber-800">{t('chat.stillToDo')} · {problemQueue.length}</div>
                {problemQueue.map((p, idx) => (
                  <div key={idx} className="flex items-center gap-1.5">
                    <button onClick={() => startProblem(p)} className={`${CHIP_CLS} flex-1 text-left`}>{t('chat.nextProblem', { text: p.text })}</button>
                    <button onClick={() => dismissProblem(p)} title={t('chat.sorted')} aria-label={t('chat.sorted')} className="tap shrink-0 text-[11px] text-slate-500 hover:text-emerald-700 px-1.5 py-1">✓</button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Input */}
        <div className="border-t border-slate-200 p-3 bg-white">
          {turns.length > 0 && (
            <div className="flex justify-end mb-2">
              <button onClick={() => { setTurns([]); setScope(null); setFlowRun(null); flowRef.current = null; queueRef.current = null; setProblemQueue([]); }} className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-brand-700 transition">
                <Trash2 size={12} /> {t('chat.clearConversation')}
              </button>
            </div>
          )}
          {/* Voice status — the old input died silently at the first pause, so
              recording now says plainly that it's still listening and that the
              user is the one who ends it. */}
          {(listening || transcribing || voiceNote) && (
            <div role="status" className={`mb-2 rounded-xl px-3 py-2 text-xs flex items-center gap-2 ${
              listening ? 'bg-red-50 border border-red-200 text-red-800'
                : transcribing ? 'bg-brand-50 border border-brand-200 text-brand-900'
                : 'bg-amber-50 border border-amber-200 text-amber-900'
            }`}>
              {listening && (
                <>
                  <span className="relative flex h-2.5 w-2.5 shrink-0">
                    <span className="animate-ping absolute h-full w-full rounded-full bg-red-400 opacity-75" />
                    <span className="relative rounded-full h-2.5 w-2.5 bg-red-500" />
                  </span>
                  <span className="font-medium">{t('chat.voiceListening')}</span>
                  <span className="tabular-nums text-red-700/70">
                    {Math.floor(recSecs / 60)}:{String(recSecs % 60).padStart(2, '0')} / {MAX_RECORDING_MS / 60000}:00
                  </span>
                  <button type="button" onClick={toggleVoice} className="tap ml-auto rounded-lg bg-red-600 text-white px-2.5 py-1 font-semibold hover:bg-red-700 transition">
                    {t('chat.voiceDone')}
                  </button>
                </>
              )}
              {transcribing && <><Loader2 size={13} className="animate-spin shrink-0" /> <span className="font-medium">{t('chat.voiceTranscribing')}</span></>}
              {!listening && !transcribing && voiceNote && <span>{voiceNote}</span>}
            </div>
          )}
          <form onSubmit={(e) => { e.preventDefault(); send(input); }} className="flex items-center gap-2">
            <div className="relative flex-1 min-w-0">
              <input
                ref={inputRef}
                value={input}
                onChange={(e) => { setInput(e.target.value); voiceAskedRef.current = false; }}
                placeholder={flowRun ? t('chat.placeholderFlow') : t('chat.placeholder')}
                aria-label={flowRun ? t('chat.placeholderFlow') : t('chat.placeholder')}
                className="w-full rounded-2xl border border-slate-300 bg-slate-50 focus:bg-white pl-4 pr-3 py-3 text-sm focus:border-brand-700 focus:ring-2 focus:ring-brand-700/20 outline-none transition"
              />
            </div>
            {(voiceSupported || recordingSupported) && (
              <button type="button" onClick={toggleVoice} disabled={transcribing}
                aria-label={listening ? t('chat.voiceStop') : t('chat.voiceStart')}
                title={listening ? t('chat.voiceStop') : t('chat.voiceStart')}
                className={`tap rounded-2xl w-12 h-12 flex items-center justify-center shrink-0 transition ${
                  listening ? 'bg-red-500 text-white' : transcribing ? 'bg-brand-100 text-brand-700' : 'bg-slate-100 text-slate-500 hover:text-brand-700 hover:bg-slate-200'
                }`}>
                {transcribing ? <Loader2 size={18} className="animate-spin" /> : <Mic size={18} className={listening ? 'animate-pulse' : ''} />}
              </button>
            )}
            <button type="submit" disabled={!input.trim() || isBusy} aria-label="Send message"
                    className="tap rounded-2xl bg-gradient-to-br from-brand-600 to-brand-800 hover:from-brand-700 hover:to-brand-900 text-white w-12 h-12 flex items-center justify-center disabled:opacity-40 disabled:grayscale transition shadow-sm shrink-0">
              <Send size={17} />
            </button>
          </form>
        </div>
      </div>

      {ticket && (
        <TicketModal
          onClose={() => setTicket(null)}
          query={ticket.query}
          defaultDescription={ticket.description}
          userEmail={email}
        />
      )}

      <style>{`
        @keyframes slideIn { from { transform: translateX(20px); opacity: 0; } to { transform: translateX(0); opacity: 1; } }
        .dp-typing { display: inline-flex; gap: 3px; align-items: center; }
        .dp-typing span { width: 6px; height: 6px; border-radius: 50%; background: #94a3b8; animation: dpBounce 1.2s infinite ease-in-out; }
        .dp-typing span:nth-child(2) { animation-delay: 0.15s; }
        .dp-typing span:nth-child(3) { animation-delay: 0.3s; }
        @keyframes dpBounce { 0%, 60%, 100% { transform: translateY(0); opacity: 0.4; } 30% { transform: translateY(-4px); opacity: 1; } }
        .chat-prose { color: #334155; font-size: 0.8rem; line-height: 1.6; }
        .chat-prose > * + * { margin-top: 0.4rem; }
        .chat-prose h2 { font-size: 0.82rem; font-weight: 600; color: #193458; margin-top: 0.6rem; }
        .chat-prose h3 { font-size: 0.8rem; font-weight: 600; color: #2a4470; margin-top: 0.5rem; }
        .chat-prose ul { list-style: disc; padding-left: 1.1rem; }
        .chat-prose ol { list-style: decimal; padding-left: 1.1rem; }
        .chat-prose li { margin: 0.12rem 0; }
        .chat-prose li::marker { color: #193458; }
        .chat-prose blockquote { border-left: 3px solid #cbd5e1; padding-left: 0.6rem; color: #475569; }
        .chat-prose hr { border: none; border-top: 1px dashed #cbd5e1; margin: 0.6rem 0; }
        .chat-prose .doc-note { display: block; background: #eef2f7; color: #2a4470; border-left: 3px solid #193458; border-radius: 0 5px 5px 0; padding: 0.3rem 0.6rem; font-size: 0.74rem; font-style: italic; }
        .chat-prose strong { color: #0f2747; font-weight: 600; }
        .chat-prose mark { background: rgba(255, 213, 0, 0.45); padding: 0 1px; border-radius: 2px; }
      `}</style>
    </div>
  );
}

// Guided sensor picker — walks the user type → make → model with quick-reply
// chips, so they don't need to know (or type) the make/model. Picking a model
// re-runs their question scoped to that sensor (+ its category guidance).
function GuidedNarrow({ onPick, initialCategoryId, orderedCategoryIds }: {
  onPick: (modelId: string, generalModelId: string | null, label: string, categoryId: string | null) => void;
  initialCategoryId?: string;
  orderedCategoryIds?: string[];
}) {
  const [step, setStep] = useState<'category' | 'make' | 'model'>(initialCategoryId ? 'make' : 'category');
  const [catId, setCatId] = useState(initialCategoryId ?? '');
  const [makeId, setMakeId] = useState('');

  const cats = useQuery({ queryKey: ['cats'], queryFn: async () => (await supabase.from('sensor_categories').select('id,name').order('name')).data ?? [] });
  const makes = useQuery({ queryKey: ['makes'], queryFn: async () => (await supabase.from('sensor_makes').select('id,name').order('name')).data ?? [] });
  const models = useQuery({
    queryKey: ['models-all-guided'],
    queryFn: async () => (await supabase.from('sensor_models').select('id, model_no, name, category_id, make_id').eq('is_general', false).order('model_no')).data ?? [],
  });
  const generalModels = useQuery({
    queryKey: ['general-models'],
    queryFn: async () => (await supabase.from('sensor_models').select('id, category_id').eq('is_general', true)).data ?? [],
  });

  const allModels = (models.data ?? []) as any[];
  // Only show categories/makes that actually have models.
  const catsWithModels = (cats.data ?? [])
    .filter((c: any) => allModels.some((m) => m.category_id === c.id))
    .sort((a: any, b: any) => {
      // Order by the AI's type ranking when available, else by name.
      const ia = orderedCategoryIds?.indexOf(a.id) ?? -1;
      const ib = orderedCategoryIds?.indexOf(b.id) ?? -1;
      if (ia !== -1 || ib !== -1) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
      return 0;
    });
  const makesInCat = (makes.data ?? []).filter((mk: any) => allModels.some((m) => m.category_id === catId && m.make_id === mk.id));
  const modelsInCatMake = allModels.filter((m) => m.category_id === catId && m.make_id === makeId);

  const catName = (id: string) => (cats.data ?? []).find((c: any) => c.id === id)?.name ?? '';
  const makeName = (id: string) => (makes.data ?? []).find((mk: any) => mk.id === id)?.name ?? '';

  function pickModel(m: any) {
    const generalModelId = (generalModels.data ?? []).find((g: any) => g.category_id === m.category_id)?.id ?? null;
    // Pass the model's REAL category so downstream scoping never guesses.
    onPick(m.id, generalModelId, `${makeName(makeId)} ${m.model_no || m.name}`.trim(), m.category_id ?? null);
  }

  const chip = CHIP_CLS;

  return (
    <div className="bg-gradient-to-br from-brand-50 to-white border border-brand-100 rounded-xl px-3 py-3 space-y-2.5 shadow-sm">
      <div className="text-xs text-brand-800 font-semibold inline-flex items-center gap-1.5">
        <Cpu size={13} />
        {step === 'category' && 'Which kind of device is this?'}
        {step === 'make' && `Which make? (${catName(catId)})`}
        {step === 'model' && `Which model? (${makeName(makeId)})`}
      </div>

      {(step === 'make' || step === 'model') && (
        <button
          onClick={() => { if (step === 'model') { setStep('make'); setMakeId(''); } else { setStep('category'); setCatId(''); } }}
          className="inline-flex items-center gap-1 text-[11px] text-slate-500 hover:text-brand-700"
        >
          <ArrowRight size={11} className="rotate-180" /> Back
        </button>
      )}

      <div className="grid grid-cols-2 gap-1.5">
        {step === 'category' && catsWithModels.map((c: any) => (
          <button key={c.id} className={chip} onClick={() => { setCatId(c.id); setStep('make'); }}>{c.name}</button>
        ))}
        {step === 'make' && makesInCat.map((mk: any) => (
          <button key={mk.id} className={chip} onClick={() => { setMakeId(mk.id); setStep('model'); }}>{mk.name}</button>
        ))}
        {step === 'model' && modelsInCatMake.map((m: any) => (
          <button key={m.id} className={chip} onClick={() => pickModel(m)}>{m.model_no || m.name}</button>
        ))}
      </div>
      {step === 'make' && makesInCat.length === 0 && <div className="text-xs text-slate-500">No makes catalogued for that type yet.</div>}
      {step === 'model' && modelsInCatMake.length === 0 && <div className="text-xs text-slate-500">No models catalogued for that make yet.</div>}
    </div>
  );
}

// Synthesized answer (Gemini RAG): the model's grounded answer rendered as
// markdown, with the verified source documents listed as clickable citations.
function AnswerCard({ answer, citations, narrowedLabel, onOpenCitation }: {
  answer: string;
  citations: Citation[];
  narrowedLabel?: string;
  onOpenCitation: (c: Citation) => void;
}) {
  // Inline [1]/【2】 markers are noise mid-instruction; SOURCES below is built
  // from retrieval, so nothing is lost by dropping them.
  const html = useMemo(() => renderMarkdown(normalizeAnswerSteps(stripCitationMarkers(answer))), [answer]);
  return (
    <div className="rounded-2xl rounded-tl-md overflow-hidden border border-brand-200 shadow-sm bg-white">
      {/* Gradient header makes the synthesized answer stand out */}
      <div className="relative overflow-hidden bg-gradient-to-r from-brand-600 to-brand-800 px-3.5 py-2 flex items-center justify-between gap-2">
        <span aria-hidden className="pointer-events-none absolute -top-8 -right-4 w-24 h-24 rounded-full bg-white/10 blur-2xl" />
        <span className="relative inline-flex items-center gap-1.5 text-white text-[11px] font-semibold uppercase tracking-wide">
          <Sparkles size={12} /> Answer
        </span>
        {narrowedLabel && (
          <span className="relative text-[10px] text-white/85 truncate max-w-[55%]" title={narrowedLabel}>{narrowedLabel}</span>
        )}
      </div>

      <div className="p-3.5 space-y-2.5">
        <div className="chat-prose" dangerouslySetInnerHTML={{ __html: html }} />

        {citations.length > 0 && (
          <div className="pt-2 border-t border-slate-100">
            <div className="text-[11px] uppercase tracking-wide font-semibold text-slate-400 mb-1.5">Sources</div>
            <div className="flex flex-col gap-1">
              {citations.map((c, i) => (
                <button
                  key={`${c.document_id}-${c.section}-${i}`}
                  onClick={() => onOpenCitation(c)}
                  className="tap group flex items-center gap-2 text-left rounded-lg border border-slate-200 hover:border-brand-700 hover:bg-brand-50/40 px-2.5 py-1.5 transition"
                >
                  <span className="text-[10px] font-bold text-brand-700 bg-brand-50 rounded w-5 h-5 flex items-center justify-center shrink-0">{i + 1}</span>
                  <span className="min-w-0 flex-1 text-xs text-slate-700 truncate group-hover:text-brand-700">{c.document_title}</span>
                  <span className="badge-blue shrink-0">{SECTION_LABEL[c.section]}</span>
                  <ArrowRight size={12} className="text-slate-300 group-hover:text-brand-700 transition shrink-0" />
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="text-[10px] text-slate-400 inline-flex items-center gap-1">
          <Sparkles size={10} /> Generated from the sources below — verify before acting.
        </div>
      </div>
    </div>
  );
}

// Router result — an approved problem→procedure rule matched the question.
// Points the technician straight to the exact section(s), with the rule's
// clarifying question shown first when present.
function RoutedCard({ routed, onOpen }: { routed: RouteMatch; onOpen: (docId: string, section: string) => void }) {
  const { rule, docId } = routed;
  return (
    <div className="rounded-2xl rounded-tl-md overflow-hidden border border-emerald-200 shadow-sm bg-white">
      <div className="bg-gradient-to-r from-emerald-600 to-emerald-700 px-3.5 py-2 inline-flex items-center gap-1.5 w-full">
        <Compass size={13} className="text-white" />
        <span className="text-white text-[11px] font-semibold uppercase tracking-wide">Recommended procedure</span>
      </div>
      <div className="p-3.5 space-y-2.5">
        <div className="text-sm text-slate-700">For <strong>“{rule.problem}”</strong>, go to:</div>
        {rule.clarifying_question && (
          <div className="text-xs text-slate-600 bg-emerald-50 border border-emerald-100 rounded-md px-2.5 py-1.5">
            First check: <span className="italic">{rule.clarifying_question}</span>
          </div>
        )}
        <div className="flex flex-col gap-1.5">
          {rule.sections.map((s) => (
            docId ? (
              <button key={s} onClick={() => onOpen(docId, s)}
                className="tap group flex items-center gap-2 text-left rounded-lg border border-slate-200 hover:border-emerald-500 hover:bg-emerald-50/40 px-2.5 py-2 transition">
                <Compass size={14} className="text-emerald-700 shrink-0" />
                <span className="min-w-0 flex-1 text-sm font-medium text-slate-800 group-hover:text-emerald-700">{SECTION_LABEL[s] ?? s}</span>
                <ArrowRight size={13} className="text-slate-300 group-hover:text-emerald-600 shrink-0" />
              </button>
            ) : (
              <div key={s} className="flex items-center gap-2 rounded-lg border border-slate-200 px-2.5 py-2">
                <Compass size={14} className="text-slate-400 shrink-0" />
                <span className="min-w-0 flex-1 text-sm font-medium text-slate-600">{SECTION_LABEL[s] ?? s}</span>
                <span className="text-[10px] text-slate-400 shrink-0">not consolidated yet</span>
              </div>
            )
          ))}
        </div>
      </div>
    </div>
  );
}

// One node of a diagnostic flow run. Question nodes show tappable option
// chips, action nodes a step with Done / Didn't-work, resolve and escalate
// nodes are terminal (escalate resolves the contact from the directory).
// One directory entry — shared by the escalation step and the contact card.
function ContactRow({ c }: { c: EscalationContact }) {
  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 flex items-center gap-2">
      <div className="min-w-0 flex-1">
        {c.person_name && <div className="text-xs text-slate-700 font-medium">{c.person_name}</div>}
        {c.contact && (
          telHref(c.contact)
            ? <a href={telHref(c.contact)!} className="text-xs text-brand-700 font-semibold inline-flex items-center gap-1 hover:underline"><Phone size={11} /> {c.contact}</a>
            : <div className="text-xs text-brand-700 font-medium">{c.contact}</div>
        )}
      </div>
      <span className={`shrink-0 text-[10px] rounded-full px-2 py-0.5 font-medium ${
        c.make_name ? 'bg-violet-100 text-violet-700' : c.plant_name ? 'bg-sky-100 text-sky-700' : 'bg-slate-200 text-slate-600'
      }`}>
        {c.model_label ?? c.make_name ?? c.plant_name ?? 'Default'}
      </span>
    </div>
  );
}

// "Just give me the steps": one fix as a numbered checklist, written from the
// approved flow itself. Offers the walk-through, and the next fix when the
// problem has more than one.
function StepsCard({ title, markdown, pos, nextTitle, active, onNext, onWalk }: {
  title: string; markdown: string; pos: { n: number; total: number } | null; nextTitle: string | null;
  active: boolean; onNext: () => void; onWalk: () => void;
}) {
  const { t } = useTranslation();
  const html = useMemo(() => renderMarkdown(markdown), [markdown]);
  return (
    <div className="rounded-2xl rounded-tl-md overflow-hidden border border-brand-200 shadow-sm bg-white">
      <div className="bg-gradient-to-r from-brand-600 to-brand-800 px-3.5 py-2 flex items-center gap-1.5">
        <Wrench size={12} className="text-white shrink-0" />
        <span className="text-white text-[11px] font-semibold uppercase tracking-wide truncate">{t('chat.stepsTitle')}: {title}</span>
        {pos && <span className="ml-auto shrink-0 rounded-full bg-white/20 text-white text-[10px] px-1.5 py-px">{t('chat.fixOf', { n: pos.n, total: pos.total })}</span>}
      </div>
      <div className="px-3.5 py-3 chat-prose" dangerouslySetInnerHTML={{ __html: html }} />
      <div className="px-3.5 pb-3 text-[10px] text-slate-400">{t('chat.stepsSource')}</div>
      {active && (
        <div className="px-3.5 pb-3.5 flex flex-col gap-1.5">
          {nextTitle && (
            <button onClick={onNext} className="tap w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-brand-300 text-brand-700 px-3 py-2 text-xs font-semibold hover:bg-brand-50 transition">
              {nextTitle.trim() === title.trim() && pos ? t('chat.stepsNextSame', { n: pos.n + 1, total: pos.total }) : t('chat.stepsNext', { title: nextTitle })} →
            </button>
          )}
          <button onClick={onWalk} className="tap w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-gradient-to-br from-brand-600 to-brand-800 text-white px-3 py-2 text-xs font-semibold hover:from-brand-700 transition">
            <GitBranch size={13} /> {t('chat.walkMe')}
          </button>
        </div>
      )}
    </div>
  );
}

// "Whom do I call" answered from the escalation directory.
function ContactCard({ title, contacts }: { title: string; contacts: EscalationContact[] }) {
  const { t } = useTranslation();
  // Group by role so a general "support contacts" question reads as a directory.
  const groups = new Map<string, EscalationContact[]>();
  for (const c of contacts) (groups.get(c.label) ?? groups.set(c.label, []).get(c.label)!).push(c);
  return (
    <div className="rounded-2xl rounded-tl-md border border-brand-200 bg-white shadow-sm overflow-hidden">
      <div className="bg-gradient-to-r from-brand-600 to-brand-800 px-3.5 py-2 inline-flex items-center gap-1.5 w-full">
        <PhoneCall size={12} className="text-white" />
        <span className="text-white text-[11px] font-semibold uppercase tracking-wide">{title}</span>
      </div>
      <div className="p-3.5 space-y-2.5">
        {[...groups.entries()].map(([label, list]) => (
          <div key={label} className="space-y-1.5">
            {groups.size > 1 && <div className="text-xs font-semibold text-slate-800">{label}</div>}
            {list.map((c) => <ContactRow key={c.id} c={c} />)}
          </div>
        ))}
        <div className="text-[10px] text-slate-400">{t('chat.contactsFoot')}</div>
      </div>
    </div>
  );
}

function FlowNodeCard({ turn, active, isLast, failNext, onChoose, onTicket, onBack, onStillStuck, hasEscalation, hasNextFix, onNextFix, onPickMake, onHandoff }: {
  turn: Extract<Turn, { role: 'bot' }>;
  active: boolean;
  isLast: boolean;
  failNext: string | null;
  onChoose: (label: string, nextId: string | null) => void;
  onTicket: () => void;
  onBack?: () => void;
  onStillStuck: () => void;
  hasEscalation: boolean;
  hasNextFix: boolean;
  onNextFix?: () => void;
  onPickMake?: (choice: { makeId: string; makeName: string; modelId: string | null }) => void;
  onHandoff?: (title: string) => void;
}) {
  const { t } = useTranslation();
  const n = turn.flowNode!;
  const chip = CHIP_CLS;
  const backBtn = onBack && (
    <button onClick={onBack} className="tap inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-brand-700 transition">
      <Undo2 size={12} /> {t('chat.stepBack')}
    </button>
  );

  if (n.kind === 'resolve' && n.handoff) {
    // Not "fixed": this flow stops because ANOTHER flow is the real fix.
    return (
      <div className="rounded-2xl rounded-tl-md border border-amber-200 bg-amber-50/60 shadow-sm px-3.5 py-3 space-y-2">
        <div className="inline-flex items-center gap-1.5 text-amber-800 text-[11px] font-semibold uppercase tracking-wide">
          <GitBranch size={13} /> {t('chat.handoffTitle')}
        </div>
        <div className="text-sm text-slate-700 leading-relaxed">{n.text}</div>
        {isLast && onHandoff && (
          <button onClick={() => onHandoff(n.handoff!)} className={chip}>{t('chat.handoffStart', { title: n.handoff })} →</button>
        )}
        {isLast && backBtn}
      </div>
    );
  }

  if (n.kind === 'resolve') {
    return (
      <div className="rounded-2xl rounded-tl-md border border-emerald-200 bg-emerald-50/60 shadow-sm px-3.5 py-3 space-y-2">
        <div className="inline-flex items-center gap-1.5 text-emerald-800 text-[11px] font-semibold uppercase tracking-wide">
          <CheckCircle2 size={13} /> {t('chat.stepFixed')}
        </div>
        <div className="text-sm text-slate-700 leading-relaxed">{n.text}</div>
        {isLast && (
          <div className="flex items-center gap-3 pt-0.5">
            <button onClick={onStillStuck}
              className="tap inline-flex items-center gap-1.5 rounded-lg border border-slate-300 text-slate-700 px-3 py-1.5 text-xs font-semibold hover:border-red-400 hover:text-red-600 transition">
              ✗ {t('chat.stillStuck')}{hasNextFix ? ` — ${t('chat.nextFix')}` : hasEscalation ? ` — ${t('chat.getHelp')}` : ''}
            </button>
            {backBtn}
          </div>
        )}
      </div>
    );
  }

  if (n.kind === 'escalate') {
    const list = turn.escalateContacts ?? [];
    const withInfo = list.filter((c) => c.person_name || c.contact);
    return (
      <div className="rounded-2xl rounded-tl-md border border-red-200 bg-white shadow-sm overflow-hidden">
        <div className="bg-gradient-to-r from-red-500 to-red-600 px-3.5 py-2 inline-flex items-center gap-1.5 w-full">
          <PhoneCall size={12} className="text-white" />
          <span className="text-white text-[11px] font-semibold uppercase tracking-wide">{t('chat.needHelp')}</span>
        </div>
        <div className="p-3.5 space-y-2.5">
          <div className="text-sm text-slate-700 leading-relaxed">{n.text}</div>
          <div className="text-xs font-semibold text-slate-800">{list[0]?.label ?? n.skill}</div>
          {withInfo.length > 0 ? (
            <div className="space-y-1.5">
              {withInfo.slice(0, 5).map((c) => (
                <div key={c.id} className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    {c.person_name && <div className="text-xs text-slate-700 font-medium">{c.person_name}</div>}
                    {c.contact && (
                      telHref(c.contact)
                        ? <a href={telHref(c.contact)!} className="text-xs text-brand-700 font-semibold inline-flex items-center gap-1 hover:underline"><Phone size={11} /> {c.contact}</a>
                        : <div className="text-xs text-brand-700 font-medium">{c.contact}</div>
                    )}
                  </div>
                  <span className={`shrink-0 text-[10px] rounded-full px-2 py-0.5 font-medium ${
                    c.make_name ? 'bg-violet-100 text-violet-700' : c.plant_name ? 'bg-sky-100 text-sky-700' : 'bg-slate-200 text-slate-600'
                  }`}>
                    {c.make_name ?? c.plant_name ?? 'Default'}
                  </span>
                </div>
              ))}
              {withInfo.length > 5 && <div className="text-[11px] text-slate-400">+{withInfo.length - 5} more in the directory</div>}
              {withInfo.some((c) => c.plant_name) && (
                <div className="text-[10px] text-slate-400">Pick the person for your plant.</div>
              )}
            </div>
          ) : (turn.escalateMakeChoices?.length ?? 0) > 0 ? (
            <div className="rounded-lg border border-brand-100 bg-brand-50/60 px-3 py-2.5 space-y-2">
              <div className="text-xs text-slate-700">{t('chat.whichMake', { category: deviceNoun(turn.escalateMakeChoices![0].categoryName) })}</div>
              <div className="flex flex-col gap-1.5">
                {turn.escalateMakeChoices!.map((c) => (
                  <button key={c.makeId} onClick={() => onPickMake?.(c)} className={chip}>{c.makeName}</button>
                ))}
              </div>
            </div>
          ) : (
            <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] text-slate-400">
              No contact on file yet — an admin can add one in the escalation directory.
            </div>
          )}
          {isLast && onNextFix && (
            <button onClick={onNextFix}
              className="tap w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-brand-300 text-brand-700 px-3 py-2 text-xs font-semibold hover:bg-brand-50 transition">
              {t('chat.tryNextFix')} →
            </button>
          )}
          <button onClick={onTicket}
            className="tap w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-gradient-to-br from-brand-600 to-brand-800 text-white px-3 py-2 text-xs font-semibold hover:from-brand-700 transition">
            {t('chat.logTicket')}
          </button>
          {isLast && backBtn}
        </div>
      </div>
    );
  }

  // question / action
  return (
    <div className="rounded-2xl rounded-tl-md bg-white border border-slate-200 shadow-sm px-3.5 py-3 space-y-2.5">
      {turn.flowTitle && (
        <div className="inline-flex items-center gap-1.5 text-brand-700 text-[11px] font-semibold uppercase tracking-wide">
          <GitBranch size={12} />
          {turn.queuePos && <span className="rounded-full bg-brand-100 text-brand-800 px-1.5 py-px normal-case">{t('chat.fixOf', { n: turn.queuePos.index, total: turn.queuePos.total })}</span>}
          {t('chat.diagnosing')}: {turn.flowTitle}
        </div>
      )}
      <div className="text-sm text-slate-700 leading-relaxed">{n.text}</div>
      {n.kind === 'action' && n.source_section && (
        <div className="text-[10px] text-slate-400">From: {SECTION_LABEL[n.source_section as SubmissionSection] ?? n.source_section}</div>
      )}
      {active ? (
        <div className="flex flex-col gap-1.5">
          {n.kind === 'question' && (n.options ?? []).map((o, idx) => (
            <button key={idx} onClick={() => onChoose(o.label, o.next)} className={chip}>{o.label}</button>
          ))}
          {n.kind === 'action' && (
            <>
              <button onClick={() => onChoose(t('chat.stepDone'), n.next ?? null)} className={chip}>✓ {t('chat.stepDone')}</button>
              <button onClick={() => onChoose(t('chat.stepFailed'), failNext)} className={`${chip} hover:border-red-400 hover:text-red-600`}>✗ {t('chat.stepFailed')}</button>
            </>
          )}
          {backBtn && <div className="pt-0.5">{backBtn}</div>}
        </div>
      ) : (
        <div className="text-[11px] text-slate-400 italic">{t('chat.answeredAbove')} ↑</div>
      )}
    </div>
  );
}

// Web fallback answer — deliberately distinct from the verified-doc answer:
// amber framing, an "unverified" tag, web source links, and a disclaimer.
function WebAnswerCard({ data }: { data: { answer: string; sources: { title: string; url: string }[] } }) {
  const html = useMemo(() => renderMarkdown(normalizeAnswerSteps(stripCitationMarkers(data.answer))), [data.answer]);
  return (
    <div className="rounded-2xl rounded-tl-md overflow-hidden border border-amber-200 shadow-sm bg-white">
      <div className="bg-gradient-to-r from-amber-500 to-amber-600 px-3.5 py-2 inline-flex items-center gap-1.5 w-full">
        <Globe size={12} className="text-white" />
        <span className="text-white text-[11px] font-semibold uppercase tracking-wide">From the web · unverified</span>
      </div>
      <div className="p-3.5 space-y-2.5">
        <div className="chat-prose" dangerouslySetInnerHTML={{ __html: html }} />
        {data.sources.length > 0 && (
          <div className="pt-2 border-t border-slate-100">
            <div className="text-[11px] uppercase tracking-wide font-semibold text-slate-400 mb-1.5">Web sources</div>
            <div className="flex flex-col gap-1">
              {data.sources.map((s, i) => (
                <a key={i} href={s.url} target="_blank" rel="noreferrer"
                   className="tap group flex items-center gap-2 rounded-lg border border-slate-200 hover:border-amber-400 px-2.5 py-1.5 transition">
                  <span className="text-[10px] font-bold text-amber-700 bg-amber-50 rounded w-5 h-5 flex items-center justify-center shrink-0">{i + 1}</span>
                  <span className="min-w-0 flex-1 text-xs text-slate-700 truncate group-hover:text-amber-700">{s.title}</span>
                  <ExternalLink size={12} className="text-slate-300 group-hover:text-amber-600 shrink-0" />
                </a>
              ))}
            </div>
          </div>
        )}
        <div className="text-[10px] text-amber-800 bg-amber-50 rounded-md px-2 py-1.5 flex items-start gap-1.5">
          <Globe size={11} className="mt-0.5 shrink-0" />
          <span>General web information — <strong>not</strong> from your verified documentation. Confirm before acting.</span>
        </div>
      </div>
    </div>
  );
}

// A single answer card: shows the matched work-type section inline (the
// verified passage that actually answers the question), collapsed when long,
// with a deep-link straight to that section in the full document.
const COLLAPSE_CHARS = 360;

function ChatHit({ hit, query, onOpen, openLabel }: {
  hit: Hit;
  query: string;
  onOpen: () => void;
  openLabel: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const body = (hit.sectionBody || hit.snippet || '').trim();
  const long = body.length > COLLAPSE_CHARS;
  const html = useMemo(() => renderMarkdown(body, query), [body, query]);

  return (
    <div className="card-tight bg-white">
      <div className="flex items-center gap-2 flex-wrap mb-1.5">
        <span className="font-semibold text-slate-900 truncate text-sm">{hit.document_title.trim()}</span>
        <span className="badge-blue">{SECTION_LABEL[hit.section]}</span>
      </div>

      <div className="relative">
        <div
          className={`chat-prose ${long && !expanded ? 'max-h-32 overflow-hidden' : ''}`}
          dangerouslySetInnerHTML={{ __html: html }}
        />
        {long && !expanded && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-white to-transparent" />
        )}
      </div>

      {long && (
        <button
          onClick={() => setExpanded((v) => !v)}
          className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-brand-700 mt-1.5 font-medium"
        >
          <ChevronDown size={13} className={`transition ${expanded ? 'rotate-180' : ''}`} />
          {expanded ? 'Show less' : 'Show full section'}
        </button>
      )}

      <div className="mt-2 pt-2 border-t border-slate-100">
        <button onClick={onOpen} className="inline-flex items-center gap-1 text-xs text-brand-700 font-medium hover:gap-1.5 transition-all">
          {openLabel} <ArrowRight size={12} strokeWidth={2.25} />
        </button>
      </div>
    </div>
  );
}
