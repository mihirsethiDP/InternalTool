import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Plus, Trash2, HelpCircle, Wrench, CheckCircle2, PhoneCall, ArrowUp, ArrowDown } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { validateFlowDefinition, type FlowDefinition, type FlowNode, type FlowNodeKind } from '../lib/flows';

// Build or change a diagnostic fix step by step (Nagendra, 2026-12-14: fixes
// could only be AI-generated, and editing only changed a step's wording).
// Every step is one of four kinds; links between steps are picked from the
// list, so a fix can be written without knowing node ids. The existing
// validator decides whether it can be saved.

const KIND: Record<FlowNodeKind, { label: string; hint: string; icon: any; cls: string }> = {
  question: { label: 'Ask', hint: 'A question with answer buttons', icon: HelpCircle, cls: 'bg-sky-100 text-sky-800' },
  action: { label: 'Do', hint: 'One thing to do, with “Done” / “That didn’t work”', icon: Wrench, cls: 'bg-slate-100 text-slate-700' },
  resolve: { label: 'Fixed', hint: 'The problem is solved — say what should now be true', icon: CheckCircle2, cls: 'bg-emerald-100 text-emerald-800' },
  escalate: { label: 'Get help', hint: 'Needs someone else — shows their contact', icon: PhoneCall, cls: 'bg-red-100 text-red-700' },
};

export function scaffoldFlow(defaultSkill = 'vendor_support'): FlowDefinition {
  return {
    start: 'n1',
    nodes: [
      { id: 'n1', kind: 'action', text: '', next: 'n2' },
      { id: 'n2', kind: 'question', text: 'Is the problem fixed now?', options: [{ label: 'Yes', next: 'n3' }, { label: 'No', next: 'n4' }] },
      { id: 'n3', kind: 'resolve', text: 'Fixed.' },
      { id: 'n4', kind: 'escalate', text: '', skill: defaultSkill },
    ],
  };
}

function nextId(def: FlowDefinition): string {
  const used = new Set(def.nodes.map((n) => n.id));
  let k = def.nodes.length + 1;
  while (used.has(`n${k}`)) k++;
  return `n${k}`;
}

// Steps in walk order from the start, then any the walk never reaches.
function ordered(def: FlowDefinition): { nodes: FlowNode[]; unreachable: Set<string> } {
  const seen: string[] = [];
  const visit = (id?: string) => {
    if (!id || seen.includes(id)) return;
    const n = def.nodes.find((x) => x.id === id);
    if (!n) return;
    seen.push(id);
    if (n.kind === 'action') { visit(n.next); visit(n.fail_next); }
    if (n.kind === 'question') for (const o of n.options ?? []) visit(o.next);
  };
  visit(def.start);
  const rest = def.nodes.filter((n) => !seen.includes(n.id));
  return { nodes: [...seen.map((id) => def.nodes.find((n) => n.id === id)!), ...rest], unreachable: new Set(rest.map((n) => n.id)) };
}

export default function FlowBuilder({ def, onChange }: { def: FlowDefinition; onChange: (d: FlowDefinition) => void }) {
  const skills = useQuery({
    queryKey: ['escalation-skills'],
    queryFn: async () => {
      const { data } = await supabase.from('escalation_contacts').select('skill_key, label').eq('active', true).order('sort_order');
      const m = new Map<string, string>();
      for (const r of (data ?? []) as any[]) if (!m.has(r.skill_key)) m.set(r.skill_key, r.label);
      return [...m.entries()].map(([key, label]) => ({ key, label }));
    },
  });
  const { nodes, unreachable } = useMemo(() => ordered(def), [def]);
  const validation = useMemo(() => validateFlowDefinition(def), [def]);
  const number = new Map(nodes.map((n, i) => [n.id, i + 1] as const));
  const describe = (n: FlowNode) => `${number.get(n.id)}. ${KIND[n.kind].label}: ${(n.text || '(no text yet)').slice(0, 48)}`;

  const update = (id: string, patch: Partial<FlowNode>) =>
    onChange({ ...def, nodes: def.nodes.map((n) => (n.id === id ? ({ ...n, ...patch } as FlowNode) : n)) });

  function setKind(n: FlowNode, kind: FlowNodeKind) {
    const base: FlowNode = { id: n.id, kind, text: n.text };
    if (kind === 'question') base.options = n.options?.length ? n.options : [{ label: 'Yes', next: '' }, { label: 'No', next: '' }];
    if (kind === 'action') base.next = n.next ?? '';
    if (kind === 'escalate') base.skill = n.skill && skills.data?.some((s) => s.key === n.skill) ? n.skill : (skills.data?.[0]?.key ?? 'vendor_support');
    onChange({ ...def, nodes: def.nodes.map((x) => (x.id === n.id ? base : x)) });
  }

  function blankStep(kind: FlowNodeKind, id: string): FlowNode {
    const n: FlowNode = { id, kind, text: '' };
    if (kind === 'question') n.options = [{ label: 'Yes', next: '' }, { label: 'No', next: '' }];
    if (kind === 'action') n.next = '';
    if (kind === 'escalate') n.skill = skills.data?.[0]?.key ?? 'vendor_support';
    if (kind === 'resolve') n.text = 'Fixed.';
    return n;
  }
  // A fix whose every step was deleted has no start; the first step added becomes it.
  const startOr = (fallback: string) => (def.nodes.some((n) => n.id === def.start) ? def.start : fallback);

  function addStep(kind: FlowNodeKind) {
    const id = nextId(def);
    onChange({ ...def, start: startOr(id), nodes: [...def.nodes, blankStep(kind, id)] });
  }

  function removeStep(id: string) {
    const rest = def.nodes.filter((n) => n.id !== id).map((n) => {
      const c = { ...n } as FlowNode;
      if (c.next === id) c.next = '';
      if (c.fail_next === id) delete c.fail_next;
      if (c.options) c.options = c.options.map((o) => (o.next === id ? { ...o, next: '' } : o));
      return c;
    });
    onChange({ ...def, nodes: rest, start: def.start === id ? (rest[0]?.id ?? '') : def.start });
  }

  function moveOption(n: FlowNode, i: number, dir: -1 | 1) {
    const opts = [...(n.options ?? [])]; const j = i + dir;
    if (j < 0 || j >= opts.length) return;
    [opts[i], opts[j]] = [opts[j], opts[i]];
    update(n.id, { options: opts });
  }

  // "goes to…" picker. Besides the existing steps it offers "New step" entries
  // (Mihir, 2026-12-21: with two steps there was nothing to point "When done"
  // at — you had to add a step at the bottom, then come back and link it).
  // Picking one creates the step AND links to it in a single change.
  const target = (value: string | undefined, patchFor: (v: string) => Partial<FlowNode>, self: string, placeholder: string, required = true) => (
    <select value={value ?? ''} aria-label="Goes to"
      onChange={(e) => {
        const v = e.target.value;
        if (!v.startsWith('new:')) { update(self, patchFor(v)); return; }
        const id = nextId(def);
        const made = blankStep(v.slice(4) as FlowNodeKind, id);
        onChange({ ...def, start: startOr(self), nodes: [...def.nodes.map((x) => (x.id === self ? ({ ...x, ...patchFor(id) } as FlowNode) : x)), made] });
      }}
      className={`rounded-md border text-xs px-2 py-1 min-w-0 max-w-full ${value || !required ? 'border-slate-300' : 'border-red-300 bg-red-50'}`}>
      <option value="">{placeholder}</option>
      {nodes.some((x) => x.id !== self) && (
        <optgroup label="An existing step">
          {nodes.filter((x) => x.id !== self).map((x) => <option key={x.id} value={x.id}>{describe(x)}</option>)}
        </optgroup>
      )}
      <optgroup label="A new step">
        <option value="new:action">+ New “Do” step (something to do next)</option>
        <option value="new:question">+ New “Ask” step (a question)</option>
        <option value="new:resolve">+ New “Fixed” step (problem solved, ends here)</option>
        <option value="new:escalate">+ New “Get help” step (call someone, ends here)</option>
      </optgroup>
    </select>
  );

  return (
    <div className="space-y-2.5">
      <div className="flex items-center gap-2 flex-wrap text-xs">
        <span className="text-slate-600">Starts at</span>
        <select value={nodes.some((n) => n.id === def.start) ? def.start : ''} onChange={(e) => onChange({ ...def, start: e.target.value })}
          className={`rounded-md border text-xs px-2 py-1 ${nodes.some((n) => n.id === def.start) ? 'border-slate-300' : 'border-red-300 bg-red-50'}`}>
          {!nodes.some((n) => n.id === def.start) && <option value="">choose the first step…</option>}
          {nodes.map((n) => <option key={n.id} value={n.id}>{describe(n)}</option>)}
        </select>
      </div>

      {nodes.map((n) => {
        const meta = KIND[n.kind];
        const Icon = meta.icon;
        return (
          <div key={n.id} className={`rounded-lg border bg-white px-3 py-2.5 space-y-2 ${unreachable.has(n.id) ? 'border-amber-300' : 'border-slate-200'}`}>
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-mono text-slate-400 w-5 text-right">{number.get(n.id)}</span>
              <span className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${meta.cls}`}><Icon size={10} /> {meta.label}</span>
              <select value={n.kind} onChange={(e) => setKind(n, e.target.value as FlowNodeKind)} aria-label="Step type" className="rounded-md border border-slate-300 text-[11px] px-1.5 py-0.5">
                {(Object.keys(KIND) as FlowNodeKind[]).map((k) => <option key={k} value={k}>{KIND[k].label} — {KIND[k].hint}</option>)}
              </select>
              {n.id === def.start && <span className="text-[10px] text-emerald-700">starts here</span>}
              {unreachable.has(n.id) && <span className="text-[10px] text-amber-700">no step leads here yet</span>}
              <button onClick={() => removeStep(n.id)} aria-label="Delete step" className="tap ml-auto text-slate-400 hover:text-red-600"><Trash2 size={13} /></button>
            </div>
            <textarea value={n.text} onChange={(e) => update(n.id, { text: e.target.value })} rows={2}
              placeholder={n.kind === 'question' ? 'The question, e.g. “Is the display blank?”' : n.kind === 'action' ? 'What to do and where, e.g. “On the transmitter, press MENU and choose Calibrate.”' : n.kind === 'resolve' ? 'What should now be true' : 'Why they need help, e.g. “The sensor needs replacing.”'}
              className={`w-full text-xs rounded-md border px-2 py-1.5 focus:outline-none focus:ring-1 focus:ring-brand-400 ${n.text.trim() ? 'border-slate-300' : 'border-red-300'}`} />

            {n.kind === 'question' && (
              <div className="space-y-1.5 pl-1">
                {(n.options ?? []).map((o, i) => (
                  <div key={i} className="flex items-center gap-1.5 flex-wrap">
                    <input value={o.label} onChange={(e) => update(n.id, { options: n.options!.map((x, k) => (k === i ? { ...x, label: e.target.value } : x)) })}
                      placeholder="Answer button" className="input text-xs py-1 w-40" />
                    <span className="text-[11px] text-slate-400">→</span>
                    {target(o.next, (v) => ({ options: n.options!.map((x, k) => (k === i ? { ...x, next: v } : x)) }), n.id, 'goes to…')}
                    <button onClick={() => moveOption(n, i, -1)} disabled={i === 0} aria-label="Move up" className="tap text-slate-400 hover:text-brand-700 disabled:opacity-30"><ArrowUp size={12} /></button>
                    <button onClick={() => moveOption(n, i, 1)} disabled={i === (n.options?.length ?? 0) - 1} aria-label="Move down" className="tap text-slate-400 hover:text-brand-700 disabled:opacity-30"><ArrowDown size={12} /></button>
                    <button onClick={() => update(n.id, { options: n.options!.filter((_, k) => k !== i) })} disabled={(n.options?.length ?? 0) <= 2}
                      aria-label="Remove answer" className="tap text-slate-400 hover:text-red-600 disabled:opacity-30"><Trash2 size={12} /></button>
                  </div>
                ))}
                <button onClick={() => update(n.id, { options: [...(n.options ?? []), { label: '', next: '' }] })}
                  className="tap inline-flex items-center gap-1 text-[11px] text-brand-700 hover:underline"><Plus size={11} /> Add answer</button>
              </div>
            )}

            {n.kind === 'action' && (
              <div className="flex flex-col gap-1.5 pl-1 text-[11px] text-slate-600">
                <div className="flex items-center gap-1.5 flex-wrap"><span className="w-28">When done →</span>{target(n.next, (v) => ({ next: v }), n.id, 'goes to…')}</div>
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="w-28">If it didn’t work →</span>
                  {target(n.fail_next, (v) => ({ fail_next: v || undefined }), n.id, 'the fix’s “Get help” step', false)}
                </div>
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="w-28">Who can do it</span>
                  <select value={(n as any).skill === 'specialist' ? 'specialist' : 'anyone'} onChange={(e) => update(n.id, { skill: e.target.value } as any)} className="rounded-md border border-slate-300 text-xs px-2 py-1">
                    <option value="anyone">Anyone at the plant</option>
                    <option value="specialist">A specialist</option>
                  </select>
                  <select value={n.visit === 'visit_required' ? 'visit_required' : 'no_visit'} onChange={(e) => update(n.id, { visit: e.target.value as any })} className="rounded-md border border-slate-300 text-xs px-2 py-1">
                    <option value="no_visit">No site visit</option>
                    <option value="visit_required">Needs a site visit</option>
                  </select>
                </div>
              </div>
            )}

            {n.kind === 'escalate' && (
              <div className="flex items-center gap-1.5 flex-wrap pl-1 text-[11px] text-slate-600">
                <span>Who to call</span>
                <select value={n.skill ?? ''} onChange={(e) => update(n.id, { skill: e.target.value })} className="rounded-md border border-slate-300 text-xs px-2 py-1">
                  {(skills.data ?? []).map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
                  {n.skill && !(skills.data ?? []).some((s) => s.key === n.skill) && <option value={n.skill}>{n.skill}</option>}
                </select>
              </div>
            )}
          </div>
        );
      })}

      <div className="flex items-center gap-1.5 flex-wrap">
        <span className="text-[11px] text-slate-500">Add step:</span>
        {(Object.keys(KIND) as FlowNodeKind[]).map((k) => {
          const Icon = KIND[k].icon;
          return (
            <button key={k} onClick={() => addStep(k)} title={KIND[k].hint}
              className="tap inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-1 text-[11px] text-slate-700 hover:border-brand-400 hover:text-brand-700">
              <Plus size={10} /><Icon size={11} /> {KIND[k].label}
            </button>
          );
        })}
      </div>

      {!validation.ok && (
        <div className="text-[11px] text-red-700 rounded-lg bg-red-50 border border-red-200 px-2.5 py-1.5 space-y-0.5">
          <div className="font-semibold">Not ready to save yet:</div>
          {validation.errors.slice(0, 5).map((e, i) => (
            <div key={i}>• {e.replace(/(?:node|question|action|escalate) "([^"]+)"/g, (_m, id) => `step ${number.get(id) ?? id}`).replace(/node "([^"]*)"/g, (_m, id) => (id ? `step ${number.get(id) ?? id}` : 'a step that is not chosen yet'))}</div>
          ))}
        </div>
      )}
      {validation.ok && unreachable.size > 0 && (
        <div className="text-[11px] text-amber-800 rounded-lg bg-amber-50 border border-amber-200 px-2.5 py-1.5">
          {unreachable.size} step{unreachable.size === 1 ? '' : 's'} can’t be reached from the start — link to {unreachable.size === 1 ? 'it' : 'them'} or delete {unreachable.size === 1 ? 'it' : 'them'}.
        </div>
      )}
    </div>
  );
}
