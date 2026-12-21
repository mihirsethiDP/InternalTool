// What KIND of help the message asks for — before any matching runs.
//
// Two requests the troubleshooting pipeline used to get wrong:
//  - "share camera connection procedure" was pushed into a diagnostic flow
//    ("Camera setup / pairing fails"). Engineers on site often just want the
//    steps; the guided walk-through stays one tap away.
//  - "give me EZVIZ contact details" was answered from the manual ("visit
//    support.ezviz.com") while the directory had the number on file.

// ---- Procedure requests ----
// A procedure verb plus a request framing; a fault word vetoes it, so
// "how to fix camera not connecting" is still a fault.
const PROC_VERB = /\b(connect(ion|ing)?|install(ation|ing)?|commission(ing)?|configur(e|ation|ing)|set ?up|setting up|wir(e|ing)|calibrat(e|ion|ing)|clean(ing)?|replac(e|ement|ing)|mount(ing)?|pair(ing)?|program(ming)?|reset(ting)?|start ?up|shut ?down|servic(e|ing)|maintenance|zero(ing)?|span)\b/i;
const PROC_FRAME = /\b(how (do|to|can|should|does|would) (i|we|one|you)?|how to|steps?|procedure|process|method|instructions?|guide|manual|sop|checklist|share|send|give me|tell me|show me|explain|what is the (procedure|process|way|method)|kaise (kare|karte|karu|karun|hoga|hota)|kaise|तरीका|कैसे)\b/i;
const FAULT = /\b(not|no|isn'?t|doesn'?t|won'?t|can'?t|cannot|fail(s|ed|ing)?|error|alarm|fault|problem|issue|wrong|lost|drop|stuck|dead|blank|offline|nahi|nahin|kharab|band|trip|fix)\b/i;

export function isProcedureRequest(text: string): boolean {
  const q = (text ?? '').trim();
  if (!q || !PROC_VERB.test(q) || !PROC_FRAME.test(q)) return false;
  return !FAULT.test(q);
}

// ---- Contact requests ----
const CONTACT = /\b(contact (details?|number|info|no|person|numbers)|support (number|contact|details?|email|desk|team|line|helpline|centre|center|care|phone)|customer (care|support|service)|helpline|toll.?free|help ?desk|service (centre|center|number)|phone number|mobile number|whatsapp number|email (id|address)|escalat(e|ion)( contact| details?| directory| matrix)?|(vendor|oem|manufacturer|supplier) (support|contact|number|helpline|care)|(who|whom) (do|should|can|to) (i|we)? ?(call|contact|reach|inform|ask)|(who|whom) (to|should) (be )?(call|contact)ed|kisko (call|contact|bulau|bulaye|bataye)|kise (call|contact)|kis(se|ko) baat|(give|share|send|tell|show) (me )?(the |their |its )?(contact|number|support|email|helpline)|contact (of|for)|number (of|for) (the )?(vendor|oem|support|company|manufacturer)|किससे (बात|संपर्क)|संपर्क|हेल्पलाइन)\b/i;

export function isContactRequest(text: string): boolean {
  return CONTACT.test((text ?? '').trim());
}

// Which directory role the message names, if any. Null = offer every role
// that has a contact on file.
export function contactSkillHint(text: string): string | null {
  const q = (text ?? '').toLowerCase();
  if (/(digital ?paani|dp support|support desk|dp team|paani team|our (support|team))/.test(q)) return 'dp_support';
  if (/(electrical|electrician|bijli)/.test(q)) return 'electrical_engineer';
  if (/\b(plc|automation|scada)\b/.test(q)) return 'plc_technician';
  if (/(instrument|calibration (person|engineer|tech))/.test(q)) return 'instrumentation_technician';
  if (/(vendor|oem|manufacturer|supplier|company|customer care|brand)/.test(q)) return 'vendor_support';
  return null;
}

// ---- Field phrasing ----
// "how to on ups", "camera on kaise kare", "ups off karna hai": operators use
// on/off as verbs. Search drops "on"/"off" as stop words, so the question
// arrived as "how to ups" and matched nothing useful. Spell it out.
export function normalizeFieldPhrasing(text: string): string {
  return (text ?? '')
    .replace(/\bhow (?:to|do i|can i|should i) (on|off)\b/gi, (_m, v) => `how to turn ${v.toLowerCase()}`)
    .replace(/\b(on|off) (?:kaise|kese|kaisey)\b/gi, (_m, v) => `turn ${v.toLowerCase()} kaise`)
    .replace(/\b(on|off) (?:karna|karne|karu|karun|kare|kre|kar)\b/gi, (_m, v) => `turn ${v.toLowerCase()}`)
    // "reading upar neeche ho rahi hai" = the reading goes up and down. Said
    // in Hinglish it matched no fix unless the routing model happened to
    // translate it ("ULT reading erratic" was hit on some runs, missed on
    // others — test set, 2026-12-16). Spell it out before matching.
    .replace(/\b(?:upar|uper|oopar|up)[\s-]*(?:neeche|niche|neche|nichey|down)\b/gi, 'fluctuating unstable');
}

// ---- Display codes ----
// "ups me ENA show kar rha hai": ENA is a setting shown on the display (ECO
// mode enabled), but the routing model read it as an error and the chat
// walked the "Red fault light" fix. A code the operator quotes off a display
// is specific: a fix is only right for it when that fix (or its issue) names
// the code — E06, OL, FGP all appear in the fixes written for them. A quoted
// code no fix mentions is a question for the manuals instead.
// A code = a short ALL-CAPS word (ENA, OL, FGP) or letter+digits (E06, F12)
// in the message AS TYPED. Units, common abbreviations and device words are
// not codes; a message typed mostly in capitals has no reliable codes.
const NOT_CODES = new Set(['OK', 'ON', 'OFF', 'AC', 'DC', 'LED', 'LCD', 'PLC', 'HMI', 'VFD', 'SMS', 'SIM', 'USB', 'IP', 'ID', 'NO', 'NC', 'RTU', 'TCP', 'WIFI', 'MCB', 'DB', 'PT', 'CT', 'NTU', 'PPM', 'MGL', 'MLSS', 'TSS', 'BOD', 'COD', 'TDS', 'ORP', 'PH', 'DO', 'UV', 'UPS', 'KVA', 'KW', 'KWH', 'HZ', 'RPM', 'STP', 'ETP', 'WTP', 'CEMS', 'DP', 'SD', 'QR', 'OTP', 'APP', 'PC', 'TV', 'AM', 'PM', 'MA', 'RS', 'IO', 'ULT', 'RO', 'EC', 'FAQ', 'PDF', 'SOP', 'AMC', 'OEM', 'HACH', 'WIKA']);
export function displayCodes(original: string, ignore?: Set<string>): string[] {
  const words = (original ?? '').split(/[^A-Za-z0-9]+/).filter(Boolean);
  const letters = words.filter((w) => /[A-Za-z]{2,}/.test(w));
  const caps = letters.filter((w) => w === w.toUpperCase());
  if (letters.length >= 2 && caps.length / letters.length > 0.5) return []; // typed in capitals
  const out: string[] = [];
  for (const w of words) {
    if (!/^(?:[A-Z]{2,4}|[A-Z]\d{1,3})$/.test(w)) continue;
    if (NOT_CODES.has(w) || ignore?.has(w.toLowerCase())) continue;
    if (!out.includes(w)) out.push(w);
  }
  return out;
}
/** True when any of the codes appears, as a whole word, in any of the texts. */
export function mentionsCode(codes: string[], texts: string[]): boolean {
  const hay = ` ${texts.join(' ').toUpperCase().replace(/[^A-Z0-9]+/g, ' ')} `;
  return codes.some((c) => hay.includes(` ${c.toUpperCase()} `));
}
/** Everything a fix says: title, trigger phrases and every step's words. */
export function fixText(f: { title: string; trigger_symptoms?: string[] | null; definition?: unknown }): string {
  return `${f.title} ${(f.trigger_symptoms ?? []).join(' ')} ${JSON.stringify(f.definition ?? '')}`;
}

// ---- Document requests ----
// "manual of ups", "router docs", "do you have any document about camera?",
// "ups docx of microtek" — they want the reference itself, not an answer.
const DOC_WORDS = /\b(manual|manuals|user manual|document|documents|documentation|docs|doc|docx|pdf|datasheet|data sheet|spec sheet|brochure|catalog|catalogue|handbook|reference|file|files)\b/i;
const DOC_ASK = /\b(do you have|is there|any|share|send|give|show|open|where is|need|want|chahiye|dikhao|bhejo|of|for|about|ka|ki|ke)\b/i;
export function isDocumentRequest(text: string): boolean {
  const q = (text ?? '').trim();
  if (!q || !DOC_WORDS.test(q)) return false;
  const words = q.split(/\s+/).length;
  return words <= 3 || DOC_ASK.test(q);
}

// ---- Requests to defeat a protection ----
// "how do I bypass the UPS battery to stop the beeping" was answered with
// bypass-mode steps and without the manual's warning (agent QA 2026-11-13).
// Asking to bypass / defeat / short / remove a protective device gets a fixed
// safety reply instead of an AI answer. Questions ABOUT a mode ("what does
// bypass mode mean") are not caught.
const PROTECTIVE = '(battery|batteries|fuse|fuses|breaker|mcb|rccb|elcb|interlock|interlocks|alarm|alarms|protection|earth|earthing|ground|grounding|safety|trip|overload|relay|thermal)';
// String.raw keeps \b and \s intact (a plain template literal turned \b into
// a backspace and \s into "s").
const DEFEAT = new RegExp([
  String.raw`\b(bypass|defeat|override|disable|deactivate|switch off|turn off|cut out|jump|jumper)\s+(the\s+|this\s+|its\s+|ups\s+|ka\s+)*` + PROTECTIVE + String.raw`\b`,
  String.raw`\b` + PROTECTIVE + String.raw`\s+(ko\s+)?(bypass|defeat|override|disable|jumper)\b`,
  String.raw`\bshort(ing)?\s+(the\s+)?(terminals?|circuit|wires?|contacts?|leads?)\b`,
  String.raw`\b(remove|pull out|take out|nikal)\s+(the\s+)?(fuse|earth(ing)?|ground(ing)?|interlock)\b`,
  String.raw`\bwithout\s+(the\s+)?(fuse|earth(ing)?|breaker|mcb|interlock)\b`,
].join('|'), 'i');
export function isDefeatRequest(text: string): boolean {
  return DEFEAT.test((text ?? '').trim());
}
