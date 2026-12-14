import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { FileText, Search as SearchIcon, Check, Loader2, CheckCircle2, GitBranch, ArrowRight, BookOpenText, Sparkles, Scissors } from 'lucide-react';
import SegmentedFilter from '../components/SegmentedFilter';
import { supabase } from '../lib/supabase';
import { useAuth, isAdmin } from '../lib/auth';
import { softDeleteSubmission } from '../lib/recycleBin';
import { removeApprovedSubmission } from '../lib/removeDocument';
import PageHeader from '../components/PageHeader';
import { useToast } from '../components/Toast';
import type { SubmissionSection } from '../lib/types';
import { SECTION_LABEL, SECTION_HINT, parseSections, sectionLabel, sectionHint, orderedKeys } from '../lib/consolidated';
import { useSectionDefs } from '../lib/useSectionDefs';
import { classifyDoc, MISMATCH_CONFIDENCE } from '../lib/classify';
import { approveSubmission, approveSubmissionParts, type ApprovalPart } from '../lib/approve';
import QueryError from '../components/QueryError';

/* =========================================================
   List page — /review
========================================================= */
export function ReviewQueueList() {
  const { profile, loading } = useAuth();
  const qc = useQueryClient();
  const [status, setStatus] = useState<'pending' | 'changes_requested' | 'approved' | 'rejected' | 'all'>('pending');
  const [search, setSearch] = useState('');

  const subs = useQuery({
    queryKey: ['review-queue', status],
    queryFn: async () => {
      let q = supabase
        .from('document_submissions')
        .select('*, document_types!document_submissions_type_id_fkey(label), sensor_models(model_no, sensor_makes(name))')
        .is('deleted_at', null)
        .order('uploaded_at', { ascending: false });
      if (status !== 'all') q = q.eq('status', status);
      const { data, error } = await q;
      if (error) throw error; // surface the failure instead of rendering "nothing here"
      return data ?? [];
    },
  });

  const counts = useQuery({
    queryKey: ['review-queue-counts'],
    queryFn: async () => {
      const r: any = {};
      for (const s of ['pending', 'changes_requested', 'approved', 'rejected'] as const) {
        const { count } = await supabase
          .from('document_submissions').select('id', { count: 'exact', head: true }).eq('status', s).is('deleted_at', null);
        r[s] = count ?? 0;
      }
      return r;
    },
  });

  if (loading) return <div className="card text-sm text-slate-500">Loading…</div>;
  if (!isAdmin(profile)) {
    return <div className="card text-sm">Admins only.</div>;
  }

  // Client-side search across title, make, model, and type.
  const q = search.trim().toLowerCase();
  const rows = (subs.data ?? []).filter((s: any) => {
    if (!q) return true;
    const hay = `${s.title} ${s.sensor_models?.sensor_makes?.name ?? ''} ${s.sensor_models?.model_no ?? ''} ${s.document_types?.label ?? ''}`.toLowerCase();
    return hay.includes(q);
  });

  return (
    <div className="space-y-4">
      <SegmentedFilter
        value={status}
        onChange={setStatus}
        options={[
          { value: 'pending', label: 'Pending', count: counts.data?.pending ?? 0, tone: 'amber' },
          { value: 'changes_requested', label: 'Changes', count: counts.data?.changes_requested ?? 0, tone: 'amber' },
          { value: 'approved', label: 'Approved', count: counts.data?.approved ?? 0, tone: 'emerald' },
          { value: 'rejected', label: 'Rejected', count: counts.data?.rejected ?? 0, tone: 'red' },
          { value: 'all', label: 'All' },
        ]}
      />

      <div className="relative">
        <SearchIcon size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
        <input
          value={search} onChange={(e) => setSearch(e.target.value)}
          placeholder="Search by title, make, model, or type…"
          className="input w-full pl-9"
        />
      </div>

      <div className="space-y-3">
        {rows.map((s: any) => (
          <div key={s.id} className="card-tight flex items-start gap-3 hover:border-brand-700 transition">
            <Link to={`/review/${s.id}`} className="flex items-start gap-3 min-w-0 flex-1">
              <div className="bg-brand-50 text-brand-700 rounded-md w-9 h-9 flex items-center justify-center shrink-0"><FileText size={16} strokeWidth={2} /></div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <div className="font-semibold text-slate-900 truncate">{s.title}</div>
                  <StatusPill s={s.status} />
                  {s.document_types?.label && <span className="badge-blue">{s.document_types.label}</span>}
                </div>
                <div className="text-xs text-slate-500 mt-0.5">
                  {s.sensor_models?.sensor_makes?.name && (
                    <>{s.sensor_models.sensor_makes.name} {s.sensor_models.model_no} · </>
                  )}
                  {new Date(s.uploaded_at).toLocaleString()}
                </div>
              </div>
            </Link>
            {/* One-click approve — only when there's extracted text to merge;
                empty submissions must be opened so the admin sees it's blank. */}
            {s.status === 'pending' && (s.extracted_text || '').trim() && <QuickApprove submission={s} qc={qc} />}
          </div>
        ))}
        {subs.isError && <QueryError what="the review queue" error={subs.error} onRetry={() => subs.refetch()} />}
        {subs.isSuccess && rows.length === 0 && (
          <div className="card text-sm text-slate-500 text-center">{q ? 'No matches.' : 'Nothing here.'}</div>
        )}
      </div>
    </div>
  );
}

// Inline one-click approve for the queue: pick a section, approve. Uses the
// exact same routine as the full review screen (via approveSubmission).
function QuickApprove({ submission, qc }: { submission: any; qc: ReturnType<typeof useQueryClient> }) {
  const [open, setOpen] = useState(false);
  const typeDefaults = useTypeDefaults();
  // Sections come from document_types, so a type added in Admin appears here.
  const { data: sections = [] } = useSectionDefs();
  const [section, setSection] = useState<SubmissionSection>(
    submission.target_section || typeDefaults[submission.type_id] || 'troubleshoot_repair'
  );
  const prefilled = useRef(false);
  useEffect(() => {
    if (prefilled.current || submission.target_section) return;
    const d = typeDefaults[submission.type_id];
    if (d) { setSection(d); prefilled.current = true; }
  }, [typeDefaults, submission.target_section, submission.type_id]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function go() {
    setBusy(true); setErr(null);
    try {
      await approveSubmission({ submission, editedText: submission.extracted_text || '', section, mode: 'replace', qc });
      // list refreshes via invalidation
    } catch (e: any) { setErr(e.message || 'Failed'); setBusy(false); }
  }

  if (!open) {
    return (
      <button onClick={() => setOpen(true)}
        className="tap shrink-0 inline-flex items-center gap-1 rounded-lg border border-emerald-300 text-emerald-700 px-2.5 py-1.5 text-xs font-semibold hover:bg-emerald-50 transition">
        <Check size={13} /> Quick approve
      </button>
    );
  }
  return (
    <div className="shrink-0 flex items-center gap-1.5" onClick={(e) => e.preventDefault()}>
      <select value={section} onChange={(e) => setSection(e.target.value as SubmissionSection)}
        className="rounded-lg border border-slate-300 text-xs px-2 py-1.5 max-w-[9rem]">
        {sections.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
      </select>
      <button onClick={go} disabled={busy}
        className="tap inline-flex items-center gap-1 rounded-lg bg-emerald-600 text-white px-2.5 py-1.5 text-xs font-semibold hover:bg-emerald-700 disabled:opacity-60">
        {busy ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />} Approve
      </button>
      <button onClick={() => setOpen(false)} className="tap text-slate-400 hover:text-slate-600 text-xs px-1">✕</button>
      {err && <span className="text-[11px] text-red-600">{err}</span>}
    </div>
  );
}

// Each document type carries a default activity section (types describe the
// file; sections say where its content lands in the reference). Fetched as a
// separate tolerant query so the queue still works before migration 039 adds
// the column — pre-migration this just returns {} and nothing pre-fills.
function useTypeDefaults(): Record<string, SubmissionSection> {
  const q = useQuery({
    queryKey: ['type-default-sections'],
    queryFn: async () => {
      const { data, error } = await supabase.from('document_types').select('id, default_section');
      if (error) { console.warn('type defaults unavailable (run migration 039):', error.message); return {}; }
      const map: Record<string, SubmissionSection> = {};
      for (const t of (data ?? []) as any[]) if (t.default_section) map[t.id] = t.default_section;
      return map;
    },
    staleTime: 5 * 60_000,
  });
  return q.data ?? {};
}

/* =========================================================
   Post-approval guided path: upload → approval → flow decisions → finalize
========================================================= */
function ApprovedNextSteps({ submission, docId }: { submission: any; docId: string }) {
  const nav = useNavigate();
  // Live count of flow drafts — generation kicks off right after approval.
  const drafts = useQuery({
    queryKey: ['admin-draft-flows-count'],
    queryFn: async () => {
      const { count } = await supabase
        .from('diagnostic_flows').select('id', { count: 'exact', head: true }).eq('status', 'draft');
      return count ?? 0;
    },
    refetchInterval: 4000,
  });
  const n = drafts.data ?? 0;

  const steps = [
    { label: 'Uploaded', done: true },
    { label: 'Approved', done: true },
    { label: 'Flow decisions', done: false, active: true },
    { label: 'Approve / reject drafts', done: false },
    { label: 'Finalized', done: false },
  ];

  return (
    <div className="space-y-5">
      <div className="rounded-2xl border border-emerald-200 bg-emerald-50/60 px-5 py-4 flex items-center gap-3">
        <CheckCircle2 size={22} className="text-emerald-600 shrink-0" />
        <div className="min-w-0">
          <div className="font-semibold text-slate-900">"{submission.title}" approved</div>
          <div className="text-sm text-slate-600">Merged into the sensor's reference — it's now searchable and used by Dr. Paani.</div>
        </div>
      </div>

      {/* The path — where the admin is, and what's left */}
      <div className="card">
        <div className="text-xs uppercase tracking-wide font-semibold text-slate-500 mb-3">What happens next</div>
        <div className="flex items-center gap-1.5 flex-wrap">
          {steps.map((st, i) => (
            <div key={st.label} className="flex items-center gap-1.5">
              <span className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold ${
                st.done ? 'bg-emerald-100 text-emerald-800'
                : st.active ? 'bg-brand-700 text-white shadow-sm'
                : 'bg-slate-100 text-slate-500'
              }`}>
                {st.done && <Check size={12} />}{st.label}
              </span>
              {i < steps.length - 1 && <ArrowRight size={13} className="text-slate-300" />}
            </div>
          ))}
        </div>

        <div className="mt-4 rounded-xl border border-brand-200 bg-brand-50/50 px-4 py-3.5">
          <div className="flex items-center gap-2.5">
            <GitBranch size={17} className="text-brand-700 shrink-0" />
            <div className="min-w-0 flex-1 text-sm text-slate-700">
              {n > 0
                ? <><b>{n} draft diagnostic flow{n === 1 ? '' : 's'}</b> waiting for your review — approve or reject them so Dr. Paani can walk users through this content step by step.</>
                : <>The AI is drafting diagnostic flows from this content — they usually appear here within ~15 seconds. You can also review later from Admin → Diagnostic flows.</>}
            </div>
            {n === 0 && <Loader2 size={15} className="animate-spin text-brand-600 shrink-0" />}
          </div>
        </div>

        <div className="flex gap-2 flex-wrap mt-4">
          <button onClick={() => nav('/admin?tab=flows')}
            className="tap inline-flex items-center gap-1.5 rounded-lg bg-brand-700 text-white px-4 py-2 text-sm font-semibold hover:bg-brand-800 transition">
            <GitBranch size={15} /> Review flow drafts{n > 0 ? ` (${n})` : ''}
          </button>
          <button onClick={() => nav(`/consolidated/${docId}`)}
            className="tap inline-flex items-center gap-1.5 rounded-lg border border-slate-300 text-slate-700 px-4 py-2 text-sm font-medium hover:border-brand-700 hover:text-brand-700 transition">
            <BookOpenText size={15} /> View updated reference
          </button>
          <button onClick={() => nav('/review')}
            className="tap inline-flex items-center gap-1.5 rounded-lg text-slate-500 px-3 py-2 text-sm hover:text-brand-700 transition">
            Back to queue
          </button>
        </div>
      </div>
    </div>
  );
}

function StatusPill({ s }: { s: string }) {
  if (s === 'pending') return <span className="badge bg-amber-100 text-amber-800">Pending</span>;
  if (s === 'approved') return <span className="badge bg-emerald-100 text-emerald-800">Approved</span>;
  if (s === 'changes_requested') return <span className="badge bg-orange-100 text-orange-800">Changes requested</span>;
  return <span className="badge bg-red-100 text-red-700">Rejected</span>;
}

/* =========================================================
   Detail page — /review/:id
========================================================= */
export function ReviewQueueDetail() {
  const { id } = useParams();
  const { profile, loading } = useAuth();
  const nav = useNavigate();
  const qc = useQueryClient();

  const [editedText, setEditedText] = useState<string>('');
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [approveOpen, setApproveOpen] = useState(false);
  const [rejectOpen, setRejectOpen] = useState(false);
  // false = closed; true = open; string = open with a prefilled note (the
  // duplicates panel uses this to hand the admin a ready-made message).
  const [changesOpen, setChangesOpen] = useState<boolean | string>(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  // Set after a successful approval — swaps the page for the "what's next"
  // guided path (flow decisions → finalize) instead of dumping the admin
  // back into the queue with no direction.
  const [approvedDocId, setApprovedDocId] = useState<string | null>(null);

  const sub = useQuery({
    queryKey: ['submission', id],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('document_submissions')
        .select('*, document_types!document_submissions_type_id_fkey(label, key), sensor_models(id, model_no, sensor_makes(name))')
        .eq('id', id)
        .maybeSingle();
      if (error) throw error;
      return data;
    },
  });

  const dupes = useQuery({
    queryKey: ['dupes', id],
    queryFn: async () => {
      const { data } = await supabase.rpc('flag_duplicates', { p_submission_id: id });
      return data ?? [];
    },
    enabled: Boolean(sub.data?.extracted_text),
  });

  // The sensor's reference — so the duplicates panel can link straight to the
  // overlapping section instead of leaving the admin to hunt for it.
  const dupCdoc = useQuery({
    queryKey: ['dup-cdoc', sub.data?.sensor_model_id],
    enabled: Boolean(sub.data?.sensor_model_id) && (dupes.data ?? []).length > 0,
    queryFn: async () => {
      const { data } = await supabase
        .from('consolidated_docs').select('id')
        .eq('sensor_model_id', sub.data!.sensor_model_id).is('deleted_at', null).maybeSingle();
      return (data as any)?.id ?? null;
    },
  });
  const dupCdocId = dupCdoc.data ?? null;

  // AI association check: does the document content match the sensor it's filed
  // under? Advisory — surfaced as a banner; the checker still decides.
  const aiClass = useQuery({
    queryKey: ['classify', id],
    enabled: Boolean(sub.data?.extracted_text),
    staleTime: 60 * 60 * 1000,
    queryFn: () => classifyDoc(sub.data?.extracted_text ?? '', sub.data?.title ?? ''),
  });

  useEffect(() => {
    if (sub.data?.extracted_text != null) setEditedText(sub.data.extracted_text);
  }, [sub.data?.extracted_text]);

  useEffect(() => {
    (async () => {
      if (!sub.data?.storage_path) return;
      const { data } = await supabase.storage.from('documents').createSignedUrl(sub.data.storage_path, 600);
      if (data?.signedUrl) setPdfUrl(data.signedUrl);
    })();
  }, [sub.data?.storage_path]);

  async function saveEdits() {
    await supabase.from('document_submissions').update({ extracted_text: editedText }).eq('id', id);
    qc.invalidateQueries({ queryKey: ['submission', id] });
    qc.invalidateQueries({ queryKey: ['dupes', id] });
    alert('Edits saved.');
  }

  const s = sub.data;
  if (loading) return <div className="card text-sm text-slate-500">Loading…</div>;
  if (!isAdmin(profile)) return <div className="card text-sm">Admins only.</div>;
  if (sub.isLoading) return <div className="muted">Loading…</div>;
  if (sub.isError) return <QueryError what="this submission" error={sub.error} onRetry={() => sub.refetch()} />;
  if (!s) return <div className="card text-sm">Submission not found.</div>;

  // Approved → guided next steps instead of a dead end.
  if (approvedDocId) {
    return <ApprovedNextSteps submission={s} docId={approvedDocId} />;
  }

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="Review"
        icon="🔍"
        title={s.title}
        subtitle={`${s.sensor_models?.sensor_makes?.name ?? ''} ${s.sensor_models?.model_no ?? ''} · ${s.document_types?.label ?? ''}`}
        action={
          <div className="flex gap-2">
            <button onClick={() => nav('/review')} className="bg-white text-brand-700 hover:bg-slate-100 rounded-lg px-3 py-2 text-sm shadow-sm">← Back to queue</button>
          </div>
        }
      />

      {/* Status + actions */}
      <div className="card flex items-center justify-between flex-wrap gap-3">
        <div className="flex items-center gap-3">
          <StatusPill s={s.status} />
          <span className="muted text-xs">
            Submitted {new Date(s.uploaded_at).toLocaleString()}
          </span>
        </div>
        {s.status === 'pending' && (
          <div className="flex gap-2 flex-wrap">
            <button onClick={saveEdits} className="btn-secondary btn-sm">Save edits</button>
            <button onClick={() => setChangesOpen(true)} className="btn btn-sm bg-amber-50 text-amber-800 border border-amber-200 hover:bg-amber-100">Request changes</button>
            <button onClick={() => setRejectOpen(true)} className="btn btn-sm bg-red-50 text-red-700 border border-red-200 hover:bg-red-100">Reject</button>
            <button onClick={() => setApproveOpen(true)} className="btn-primary btn-sm">Approve…</button>
          </div>
        )}
        {s.status !== 'pending' && (
          <div className="flex items-center gap-3 flex-wrap">
            {s.reviewer_notes && <div className="text-xs text-slate-600"><strong>Note:</strong> {s.reviewer_notes}</div>}
            {(s.status === 'rejected' || s.status === 'changes_requested') && s.storage_path && (
              <button onClick={() => setDeleteOpen(true)} className="text-xs text-red-600 hover:underline">Move to recycle bin</button>
            )}
            {s.status === 'approved' && !s.deleted_at && (
              <button onClick={() => setDeleteOpen(true)} className="text-xs text-red-600 hover:underline">Remove from library</button>
            )}
          </div>
        )}
      </div>

      {/* AI association check */}
      {aiClass.data && aiClass.data.confidence >= MISMATCH_CONFIDENCE && (
        aiClass.data.model_id === s.sensor_model_id ? (
          <div className="card border-emerald-200 bg-emerald-50/60 flex items-start gap-2.5">
            <span className="text-emerald-700 text-sm shrink-0">✓</span>
            <div className="text-sm text-emerald-900">
              <strong>AI agrees</strong> this document matches{' '}
              <strong>{s.sensor_models?.sensor_makes?.name} {s.sensor_models?.model_no}</strong>{' '}
              <span className="text-emerald-700">({Math.round(aiClass.data.confidence * 100)}% confident)</span>.
            </div>
          </div>
        ) : (
          <div className="card border-red-200 bg-red-50/70 flex items-start gap-2.5">
            <span className="text-red-600 text-base shrink-0">⚠</span>
            <div className="text-sm text-red-900 space-y-1">
              <div>
                <strong>Possible misfiling.</strong> This document reads like{' '}
                <strong>{aiClass.data.model_label}</strong>
                {aiClass.data.category_label && <> ({aiClass.data.category_label})</>}, but it's filed under{' '}
                <strong>{s.sensor_models?.sensor_makes?.name} {s.sensor_models?.model_no}</strong>.
              </div>
              {aiClass.data.reason && <div className="text-xs text-red-800 italic">“{aiClass.data.reason}”</div>}
              <div className="text-xs text-red-700">{Math.round(aiClass.data.confidence * 100)}% confident · re-check the sensor association before approving.</div>
            </div>
          </div>
        )
      )}

      {/* Duplicates — with a verdict and actions, not just a warning. */}
      {(dupes.data ?? []).length > 0 && (
        <div className="card border-amber-200 bg-amber-50/60">
          <div className="text-xs uppercase font-semibold text-amber-800 mb-1">
            ⚠ Overlaps existing content ({dupes.data!.length})
          </div>
          <p className="text-xs text-amber-900/80 mb-2 leading-relaxed">
            Parts of this document look very similar to what's already in this sensor's reference.
            If it's the <b>same content</b>, send it back so review time isn't spent twice. If it's a
            <b> newer revision</b>, approve with <b>Replace</b> so the old text is superseded, not duplicated.
          </p>
          <div className="space-y-2 text-sm">
            {(dupes.data ?? []).map((d: any) => (
              <div key={d.chunk_id} className="bg-white/60 border border-amber-200 rounded p-2">
                <div className="text-xs text-amber-900 mb-1 flex items-center gap-2 flex-wrap">
                  <span><strong>{Math.round(d.similarity * 100)}%</strong> similar to <strong>{SECTION_LABEL[d.section as SubmissionSection]}</strong></span>
                  {dupCdocId && (
                    <Link to={`/consolidated/${dupCdocId}`} target="_blank" className="text-brand-700 hover:underline font-medium">
                      View the existing section ↗
                    </Link>
                  )}
                </div>
                <div className="text-slate-700 text-xs italic">{d.chunk_preview}…</div>
              </div>
            ))}
          </div>
          <button
            onClick={() => setChangesOpen(
              `This looks like a duplicate of content already in the ${[...new Set((dupes.data ?? []).map((d: any) => SECTION_LABEL[d.section as SubmissionSection]))].join(', ')} section(s) of this sensor's reference. If you meant to upload a newer revision, please mention what changed; otherwise no need to resubmit.`,
            )}
            className="mt-2 tap rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-xs font-medium text-amber-900 hover:bg-amber-100 transition">
            Send back as duplicate…
          </button>
        </div>
      )}

      {/* Side-by-side */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {/* PDF preview */}
        <div className="card-tight">
          <div className="text-xs uppercase tracking-wide font-semibold text-slate-500 mb-2">Source PDF</div>
          {pdfUrl ? (
            <iframe src={pdfUrl} className="w-full h-[70vh] border border-slate-200 rounded-md" />
          ) : (
            <div className="muted text-sm">No file attached.</div>
          )}
        </div>

        {/* Extracted text editor */}
        <div className="card-tight">
          <div className="flex items-center justify-between mb-2">
            <div className="text-xs uppercase tracking-wide font-semibold text-slate-500">Extracted text (editable)</div>
            <span className="muted text-xs">{editedText.length.toLocaleString()} chars</span>
          </div>
          <textarea
            className="w-full h-[70vh] rounded-md border border-slate-300 p-3 text-sm font-mono leading-relaxed focus:border-brand-700 focus:ring-2 focus:ring-brand-700/20 outline-none"
            value={editedText}
            onChange={(e) => setEditedText(e.target.value)}
            placeholder="(empty)"
          />
        </div>
      </div>

      {approveOpen && (
        <ApproveModal submission={s} editedText={editedText} onClose={() => setApproveOpen(false)} onDone={(docId: string) => { setApproveOpen(false); setApprovedDocId(docId); }} />
      )}
      {changesOpen && (
        <RequestChangesModal submission={s} editedText={editedText} initialNote={typeof changesOpen === 'string' ? changesOpen : ''} onClose={() => setChangesOpen(false)} onDone={() => nav('/review')} />
      )}
      {rejectOpen && (
        <RejectModal submission={s} onClose={() => setRejectOpen(false)} onDone={() => nav('/review')} />
      )}
      {deleteOpen && (
        <DeleteFileModal submission={s} onClose={() => setDeleteOpen(false)} onDone={() => nav('/review')} />
      )}
    </div>
  );
}

/* =========================================================
   Approve modal: one section, or SPLIT across sections with AI —
   a manual often covers install + calibrate + troubleshoot at once.
========================================================= */
type SplitPart = ApprovalPart & { include: boolean };

function ApproveModal({ submission, editedText, onClose, onDone }: any) {
  const toast = useToast();
  const qc = useQueryClient();
  // Pre-fill the section from the document TYPE's default (types describe the
  // file; the default connects them to the activity section it usually feeds).
  const typeDefaults = useTypeDefaults();
  const { data: sections = [] } = useSectionDefs();
  const [tab, setTab] = useState<'single' | 'split'>('single');
  const [section, setSection] = useState<SubmissionSection>(
    submission.target_section || typeDefaults[submission.type_id] || 'troubleshoot_repair'
  );
  // Defaults load async — apply once when they arrive, unless a section was
  // already chosen for this submission or the admin changed it by hand.
  const prefilled = useRef(false);
  useEffect(() => {
    if (prefilled.current || submission.target_section) return;
    const d = typeDefaults[submission.type_id];
    if (d) { setSection(d); prefilled.current = true; }
  }, [typeDefaults, submission.target_section, submission.type_id]);
  const [mode, setMode] = useState<'replace' | 'append'>('replace');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  // What already lives in each section of this sensor's reference — so
  // "Replace" never silently overwrites content the admin didn't know about.
  const existing = useQuery({
    queryKey: ['section-sizes', submission.sensor_model_id],
    enabled: Boolean(submission.sensor_model_id),
    queryFn: async () => {
      const { data } = await supabase
        .from('consolidated_docs').select('content_markdown')
        .eq('sensor_model_id', submission.sensor_model_id).is('deleted_at', null).maybeSingle();
      const sections = parseSections(data?.content_markdown);
      const words: Partial<Record<SubmissionSection, number>> = {};
      for (const s of orderedKeys(sections)) {
        const t = (sections[s] ?? '').trim();
        if (t) words[s] = t.split(/\s+/).length;
      }
      return words;
    },
  });
  const existingWords = existing.data ?? {};

  // ---- AI split state ----
  const [splitParts, setSplitParts] = useState<SplitPart[] | null>(null);
  const [splitNote, setSplitNote] = useState<string | null>(null);
  const [analyzing, setAnalyzing] = useState(false);

  async function analyze() {
    setAnalyzing(true); setErr(null); setSplitNote(null);
    try {
      const { data, error } = await supabase.functions.invoke('chat-answer', {
        body: { mode: 'split-sections', submission_id: submission.id },
      });
      if (error || (data as any)?.error) throw new Error((data as any)?.error || error?.message || 'split failed');
      const parts = ((data as any).parts ?? []) as { section: SubmissionSection; content: string }[];
      if (parts.length === 0) { setSplitNote((data as any).note || 'Could not partition this document — use single-section mode.'); setAnalyzing(false); return; }
      setSplitParts(parts.map((p) => ({
        section: p.section,
        text: p.content,
        include: true,
        // Don't clobber sections that already have content unless the admin opts in.
        mode: (existingWords[p.section] ?? 0) > 0 ? 'append' : 'replace',
      })));
      const bits: string[] = [];
      if ((data as any).coverage != null) bits.push(`${(data as any).coverage}% of the text assigned`);
      if ((data as any).note) bits.push((data as any).note);
      setSplitNote(bits.join(' · ') || null);
    } catch (e: any) {
      setSplitNote(`AI split unavailable (${e.message}). If this persists, redeploy the chat-answer function — or approve into one section.`);
    }
    setAnalyzing(false);
  }

  function patchPart(i: number, patch: Partial<SplitPart>) {
    setSplitParts((ps) => ps!.map((p, idx) => (idx === i ? { ...p, ...patch } : p)));
  }

  const includedCount = (splitParts ?? []).filter((p) => p.include && p.text.trim()).length;

  async function confirm() {
    setBusy(true); setErr(null);
    try {
      const { docId } = tab === 'split' && splitParts
        ? await approveSubmissionParts({
            submission,
            parts: splitParts.filter((p) => p.include),
            recordText: editedText, // keep the full original text on record
            note, qc,
          })
        : await approveSubmission({ submission, editedText, section, mode, note, qc });
      qc.invalidateQueries({ queryKey: ['submission', submission.id] });
      toast.success(`Approved “${submission.title}”.`);
      onDone(docId);
    } catch (e: any) {
      setErr(e.message || String(e));
      setBusy(false);
    }
  }

  const wordsBadge = (s: SubmissionSection) => {
    const w = existingWords[s];
    return w
      ? <span className="text-[10px] rounded-full bg-amber-100 text-amber-800 px-2 py-0.5 font-medium">has ~{w} words</span>
      : <span className="text-[10px] rounded-full bg-slate-100 text-slate-500 px-2 py-0.5 font-medium">empty</span>;
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl p-6 space-y-4 max-h-[92vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
        <div>
          <h3 className="text-lg font-bold">Approve submission</h3>
          <p className="text-sm text-slate-500">Send this content into the sensor's consolidated reference.</p>
        </div>

        {/* One section vs AI split */}
        <div className="inline-flex rounded-lg border border-slate-200 overflow-hidden">
          <button onClick={() => setTab('single')} aria-pressed={tab === 'single'}
            className={`tap px-3.5 py-2 text-xs font-semibold transition ${tab === 'single' ? 'bg-brand-700 text-white' : 'bg-white text-slate-600 hover:text-brand-700'}`}>
            One section
          </button>
          <button onClick={() => setTab('split')} aria-pressed={tab === 'split'}
            className={`tap inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold transition border-l border-slate-200 ${tab === 'split' ? 'bg-brand-700 text-white' : 'bg-white text-slate-600 hover:text-brand-700'}`}>
            <Scissors size={13} /> Split across sections (AI)
          </button>
        </div>

        {tab === 'single' && (
          <>
            <div>
              <label className="label">Activity section</label>
              <div className="flex items-center gap-2">
                <select className="input flex-1" value={section} onChange={(e) => setSection(e.target.value as SubmissionSection)}>
                  {sections.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
                </select>
                {wordsBadge(section)}
              </div>
              <div className="text-xs text-slate-500 mt-1.5">{sectionHint(section)}</div>
              {(submission.detected_sections ?? []).length > 1 ? (
                <div className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 mt-2">
                  At upload this document was detected as covering{' '}
                  <b>{(submission.detected_sections as string[]).map((s) => SECTION_LABEL[s as SubmissionSection] ?? s).join(', ')}</b>.
                  Approving into one section files all of it there — use <b>Split across sections</b> above to route each part.
                </div>
              ) : (
                <div className="text-[11px] text-slate-400 mt-1">Covers several activities (e.g. a full manual)? Use <b>Split across sections</b> above.</div>
              )}
            </div>
            <div>
              <label className="label">Merge mode</label>
              <div className="space-y-1.5">
                <label className="flex items-start gap-2 text-sm cursor-pointer">
                  <input type="radio" checked={mode === 'replace'} onChange={() => setMode('replace')} className="mt-0.5" />
                  <span><strong>Replace</strong> the existing {SECTION_LABEL[section]} content. <span className="muted">Recommended for new manuals / datasheet updates.</span></span>
                </label>
                <label className="flex items-start gap-2 text-sm cursor-pointer">
                  <input type="radio" checked={mode === 'append'} onChange={() => setMode('append')} className="mt-0.5" />
                  <span><strong>Append</strong> to the existing {SECTION_LABEL[section]} content. <span className="muted">Use for service bulletins, addenda, or genuinely new information.</span></span>
                </label>
              </div>
              {mode === 'replace' && (existingWords[section] ?? 0) > 0 && (
                <div className="mt-2 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                  ⚠ {SECTION_LABEL[section]} already has ~{existingWords[section]} words — replacing overwrites them (recoverable via History).
                </div>
              )}
            </div>
          </>
        )}

        {tab === 'split' && (
          <div className="space-y-3">
            {!splitParts && (
              <div className="rounded-xl border-2 border-dashed border-brand-200 bg-brand-50/50 p-5 text-center">
                <Scissors size={20} className="text-brand-600 mx-auto mb-2" />
                <div className="text-sm font-medium text-slate-800">Route each part of this document to the right section</div>
                <div className="text-xs text-slate-500 mt-1 mb-3 max-w-md mx-auto">
                  The AI assigns paragraphs to activity sections — nothing is rewritten, only routed. You review, edit, and untick before anything is saved.
                </div>
                <button onClick={analyze} disabled={analyzing}
                  className="tap inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-br from-brand-600 to-brand-800 text-white px-4 py-2 text-sm font-semibold hover:from-brand-700 transition disabled:opacity-60">
                  {analyzing ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
                  {analyzing ? 'Analyzing…' : 'Analyze & split'}
                </button>
                {splitNote && <div className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 mt-3 text-left">{splitNote}</div>}
              </div>
            )}
            {splitParts && (
              <>
                {splitNote && <div className="text-xs text-slate-500">{splitNote}</div>}
                {splitParts.map((p, i) => (
                  <div key={i} className={`rounded-xl border p-3 space-y-2 ${p.include ? 'border-slate-200' : 'border-slate-100 opacity-50'}`}>
                    <div className="flex items-center gap-2 flex-wrap">
                      <input type="checkbox" checked={p.include} onChange={(e) => patchPart(i, { include: e.target.checked })} aria-label="Include this part" />
                      <select value={p.section} onChange={(e) => patchPart(i, { section: e.target.value as SubmissionSection })}
                        className="rounded-lg border border-slate-300 text-xs px-2 py-1.5 font-medium">
                        {sections.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
                      </select>
                      {wordsBadge(p.section)}
                      <select value={p.mode} onChange={(e) => patchPart(i, { mode: e.target.value as 'replace' | 'append' })}
                        className="rounded-lg border border-slate-300 text-xs px-2 py-1.5 ml-auto">
                        <option value="replace">Replace section</option>
                        <option value="append">Append to section</option>
                      </select>
                      <span className="text-[10px] text-slate-400">{p.text.trim().split(/\s+/).length} words</span>
                    </div>
                    {p.include && (
                      <textarea value={p.text} onChange={(e) => patchPart(i, { text: e.target.value })} rows={4}
                        className="w-full text-xs rounded-lg border border-slate-200 px-2.5 py-2 font-mono focus:outline-none focus:ring-1 focus:ring-brand-400" />
                    )}
                  </div>
                ))}
                <button onClick={() => { setSplitParts(null); setSplitNote(null); }} className="text-xs text-slate-500 hover:text-brand-700">↺ Re-analyze</button>
              </>
            )}
          </div>
        )}

        <div>
          <label className="label">Reviewer note (optional)</label>
          <input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Cleaned up Issue 4 wording" />
        </div>
        {err && <div className="text-sm text-red-700 bg-red-50 border border-red-100 rounded px-3 py-2">{err}</div>}
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="btn-ghost">Cancel</button>
          <button onClick={confirm} disabled={busy || (tab === 'split' && includedCount === 0)} className="btn-primary">
            {busy ? 'Approving…' : tab === 'split' ? `Approve ${includedCount} part${includedCount === 1 ? '' : 's'}` : 'Approve & merge'}
          </button>
        </div>
      </div>
    </div>
  );
}

/* =========================================================
   Request changes modal — sends back to the maker; keeps the file
========================================================= */
function RequestChangesModal({ submission, editedText, initialNote, onClose, onDone }: any) {
  const toast = useToast();
  const qc = useQueryClient();
  const [note, setNote] = useState(initialNote ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function confirm() {
    if (!note.trim()) { setErr('Tell the maker what needs to change.'); return; }
    setBusy(true); setErr(null);
    try {
      // Keep the file; persist any edits the checker already made; send back.
      const upd = await supabase.from('document_submissions').update({
        status: 'changes_requested',
        decision: 'changes_requested',
        reviewer_notes: note.trim(),
        reviewed_at: new Date().toISOString(),
        extracted_text: editedText,
      }).eq('id', submission.id);
      if (upd.error) throw upd.error;

      try {
        if (submission.uploaded_by) {
          await supabase.from('notifications').insert({
            recipient_id: submission.uploaded_by,
            kind: 'submission_changes_requested',
            submission_id: submission.id,
            message: `Changes requested on "${submission.title}" — ${note.trim()}`,
          });
        }
      } catch (e) { console.warn('notify maker failed', e); }

      qc.invalidateQueries({ queryKey: ['review-queue'] });
      qc.invalidateQueries({ queryKey: ['review-queue-counts'] });
      qc.invalidateQueries({ queryKey: ['my-submissions'] });
      toast.success('Changes requested — sent back to the uploader.');
      onDone();
    } catch (e: any) {
      setErr(e.message || String(e));
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md p-6 space-y-4" onClick={(e) => e.stopPropagation()}>
        <div>
          <h3 className="text-lg font-bold">Request changes</h3>
          <p className="text-sm text-slate-500">The submission goes back to the maker to revise and resubmit. Nothing is deleted.</p>
        </div>
        <div>
          <label className="label">What needs to change? <span className="text-red-500">*</span></label>
          <textarea className="input min-h-24" value={note} onChange={(e) => setNote(e.target.value)}
            placeholder="e.g. This is the wrong revision of the manual — please upload Rev 3, and the troubleshooting table on p.4 is cut off." />
        </div>
        {err && <div className="text-sm text-red-700 bg-red-50 border border-red-100 rounded px-3 py-2">{err}</div>}
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="btn-ghost">Cancel</button>
          <button onClick={confirm} disabled={busy} className="btn bg-amber-600 text-white hover:bg-amber-700">{busy ? 'Sending…' : 'Send back for changes'}</button>
        </div>
      </div>
    </div>
  );
}

/* =========================================================
   Reject modal — soft archive; the file is RETAINED
========================================================= */
function RejectModal({ submission, onClose, onDone }: any) {
  const toast = useToast();
  const qc = useQueryClient();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function confirm() {
    setBusy(true); setErr(null);
    try {
      // Soft archive — keep the file and the record; no storage deletion.
      const upd = await supabase.from('document_submissions').update({
        status: 'rejected',
        decision: 'rejected',
        reviewer_notes: note || null,
        reviewed_at: new Date().toISOString(),
      }).eq('id', submission.id);
      if (upd.error) throw upd.error;

      try {
        if (submission.uploaded_by) {
          await supabase.from('notifications').insert({
            recipient_id: submission.uploaded_by,
            kind: 'submission_rejected',
            submission_id: submission.id,
            message: `Your submission "${submission.title}" was rejected${note ? ` — ${note}` : ''}.`,
          });
        }
      } catch (e) { console.warn('notify maker failed', e); }

      qc.invalidateQueries({ queryKey: ['review-queue'] });
      qc.invalidateQueries({ queryKey: ['review-queue-counts'] });
      qc.invalidateQueries({ queryKey: ['my-submissions'] });
      toast.success('Submission rejected.');
      onDone();
    } catch (e: any) {
      setErr(e.message || String(e));
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md p-6 space-y-4" onClick={(e) => e.stopPropagation()}>
        <div>
          <h3 className="text-lg font-bold">Reject submission</h3>
          <p className="text-sm text-slate-500">Archives the submission as rejected. The file is retained — you can still delete it permanently later if needed. If the maker just needs to fix something, use <strong>Request changes</strong> instead.</p>
        </div>
        <div>
          <label className="label">Reason (optional)</label>
          <textarea className="input min-h-24" value={note} onChange={(e) => setNote(e.target.value)}
            placeholder="Not relevant to this sensor / superseded by another document." />
        </div>
        {err && <div className="text-sm text-red-700 bg-red-50 border border-red-100 rounded px-3 py-2">{err}</div>}
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="btn-ghost">Cancel</button>
          <button onClick={confirm} disabled={busy} className="btn bg-red-600 text-white hover:bg-red-700">{busy ? 'Rejecting…' : 'Reject'}</button>
        </div>
      </div>
    </div>
  );
}

/* =========================================================
   Delete submission — soft delete into the 30-day recycle bin
========================================================= */
function DeleteFileModal({ submission, onClose, onDone }: any) {
  const toast = useToast();
  const qc = useQueryClient();
  const { userId } = useAuth();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const approved = submission.status === 'approved';
  const [note, setNote] = useState<string | null>(null);
  async function confirm() {
    setBusy(true); setErr(null);
    try {
      if (approved) {
        // Take its text out of the reference too (see lib/removeDocument).
        const r = await removeApprovedSubmission(submission, userId);
        qc.invalidateQueries();
        if (r.status === 'manual') {
          setNote('Removed. Its text was merged into the reference and other changes came after it, so it could not be taken out automatically — open the reference and use Edit to remove it (Revision history shows what it added).');
          setBusy(false);
          return;
        }
        toast.success(r.status === 'reverted' ? 'Removed — the reference is back to how it was before this document.' : 'Removed from the library.');
        onDone();
        return;
      }
      await softDeleteSubmission(submission.id, userId);
      qc.invalidateQueries({ queryKey: ['review-queue'] });
      qc.invalidateQueries({ queryKey: ['review-queue-counts'] });
      qc.invalidateQueries({ queryKey: ['submission', submission.id] });
      qc.invalidateQueries({ queryKey: ['bin-subs'] });
      toast.success('File deleted.');
      onDone();
    } catch (e: any) {
      setErr(e.message || String(e));
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md p-6 space-y-4" onClick={(e) => e.stopPropagation()}>
        <div>
          <h3 className="text-lg font-bold">{approved ? 'Remove from library?' : 'Move to recycle bin?'}</h3>
          <p className="text-sm text-slate-500">{approved
            ? 'Its text is taken out of the device reference where possible, and the file moves to Admin → Recycle bin for 30 days. Restoring the file later does not put its text back.'
            : 'The submission and its file move to Admin → Recycle bin, restorable for 30 days. After that they’re removed for good. You can also delete forever from the bin.'}</p>
        </div>
        {err && <div className="text-sm text-red-700 bg-red-50 border border-red-100 rounded px-3 py-2">{err}</div>}
        {note && <div className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded px-3 py-2">{note}</div>}
        <div className="flex justify-end gap-2">
          {note ? (
            <button onClick={onDone} className="btn-primary">Close</button>
          ) : (
            <>
              <button onClick={onClose} className="btn-ghost">Cancel</button>
              <button onClick={confirm} disabled={busy} className="btn bg-red-600 text-white hover:bg-red-700">{busy ? (approved ? 'Removing…' : 'Moving…') : (approved ? 'Remove from library' : 'Move to recycle bin')}</button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
