import { supabase } from './supabase';
import { parseSections, renderSections } from './consolidated';
import { writeConsolidated } from './consolidatedWrite';

// "Remove from library" for an APPROVED document (Nagendra, 2026-12-14: an
// approved document could not be deleted or taken back anywhere).
//
// Approving merges a document's text into its device's reference without
// recording which lines came from where, so removal works from what IS
// recorded:
//  1. If this document's approval is the reference's latest change, the
//     reference goes back to the version before it — exact undo.
//  2. Otherwise, blocks the approval APPENDED (they carry an
//     `_Appended from "<title>"…_` header) are cut out.
//  3. If neither applies (the text replaced a section and later changes
//     followed), nothing is guessed: the caller is told to edit by hand.
// In every case the document itself goes to the 30-day recycle bin.

export type RemoveResult =
  | { status: 'reverted' }
  | { status: 'blocks_removed'; count: number }
  | { status: 'manual'; docId: string | null }
  | { status: 'no_reference' };

function escapeRe(s: string) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

// Remove `---`-separated blocks whose header names this document.
export function removeAppendedBlocks(markdown: string, title: string): { markdown: string; count: number } {
  const sections = parseSections(markdown) as Record<string, string>;
  const header = new RegExp(String.raw`^_(Appended|Backfilled) from "` + escapeRe(title.trim()) + String.raw`"`);
  let count = 0;
  for (const key of Object.keys(sections)) {
    const body = sections[key];
    if (!body) continue;
    const blocks = body.split(/\n\s*---\s*\n/);
    const kept = blocks.filter((b) => {
      if (header.test(b.trim())) { count++; return false; }
      return true;
    });
    if (kept.length !== blocks.length) sections[key] = kept.join('\n\n---\n\n').trim();
  }
  return { markdown: count ? renderSections(sections as any) : markdown, count };
}

export async function removeApprovedSubmission(sub: { id: string; title: string; sensor_model_id: string | null }, userId: string | null): Promise<RemoveResult> {
  let result: RemoveResult = { status: 'no_reference' };
  if (sub.sensor_model_id) {
    const { data: cdoc } = await supabase.from('consolidated_docs')
      .select('id, content_markdown').eq('sensor_model_id', sub.sensor_model_id).is('deleted_at', null).maybeSingle();
    if (cdoc) {
      const { data: revs } = await supabase.from('consolidated_doc_revisions')
        .select('id, content_markdown, note, changed_at').eq('consolidated_doc_id', cdoc.id)
        .order('changed_at', { ascending: false }).limit(200);
      const list = (revs ?? []) as { id: string; content_markdown: string; note: string | null }[];
      const mine = (n: string | null) => !!n && (n.startsWith(`Approved "${sub.title}"`) || n.startsWith(`Backfilled from "${sub.title}"`));
      const note = `Removed "${sub.title}" from the library`;
      if (list.length && mine(list[0].note)) {
        const previous = list[1]?.content_markdown ?? '';
        await writeConsolidated({ docId: cdoc.id, sensorModelId: sub.sensor_model_id, markdown: previous, changeKind: 'revert', note });
        result = { status: 'reverted' };
      } else {
        const cut = removeAppendedBlocks(cdoc.content_markdown ?? '', sub.title);
        if (cut.count > 0) {
          await writeConsolidated({ docId: cdoc.id, sensorModelId: sub.sensor_model_id, markdown: cut.markdown, changeKind: 'edit', note });
          result = { status: 'blocks_removed', count: cut.count };
        } else {
          result = { status: 'manual', docId: cdoc.id };
        }
      }
    }
  }
  const { error } = await supabase.from('document_submissions')
    .update({ deleted_at: new Date().toISOString(), deleted_by: userId }).eq('id', sub.id);
  if (error) throw error;
  return result;
}
