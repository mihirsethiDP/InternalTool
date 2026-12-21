import { describe, it, expect } from 'vitest';
import { isProcedureRequest, isContactRequest, contactSkillHint, isDocumentRequest } from '../requestIntent';

describe('isDocumentRequest', () => {
  it('recognises requests for the document itself', () => {
    for (const t of ['manual of ups', 'router docs', 'do you have any document about camera?', 'ups docx of microtek', 'user manual', 'datasheet for MAG-110'])
      expect(isDocumentRequest(t)).toBe(true);
  });
  it('ignores ordinary questions', () => {
    for (const t of ['camera showing offline', 'how to on ups', 'pH drifting', 'ups me ENA show kar rha hai'])
      expect(isDocumentRequest(t)).toBe(false);
  });
});

describe('isProcedureRequest', () => {
  it('recognises requests for steps / procedures', () => {
    expect(isProcedureRequest('share camera connection procedure')).toBe(true);
    expect(isProcedureRequest('How to calibrate pH sensor')).toBe(true);
    expect(isProcedureRequest('cleaning steps for the COD sensor')).toBe(true);
    expect(isProcedureRequest('give me the wiring instructions for MAG-110')).toBe(true);
    expect(isProcedureRequest('UPS installation kaise kare')).toBe(true);
  });
  it('does NOT treat faults as procedure requests', () => {
    expect(isProcedureRequest('camera connection lost')).toBe(false);
    expect(isProcedureRequest('pH not calibrating')).toBe(false);
    expect(isProcedureRequest('how to fix camera not connecting')).toBe(false);
    expect(isProcedureRequest('MAG-110 shows empty pipe error')).toBe(false);
    expect(isProcedureRequest('UPS beeping')).toBe(false);
  });
});

describe('isContactRequest', () => {
  it('recognises requests for support contacts', () => {
    expect(isContactRequest('give me EZVIZ contact details')).toBe(true);
    expect(isContactRequest('Microtek support number')).toBe(true);
    expect(isContactRequest('whom do I call for the UPS')).toBe(true);
    expect(isContactRequest('escalation contact for datalogger')).toBe(true);
    expect(isContactRequest('customer care of BPE')).toBe(true);
  });
  it('ignores fault descriptions that mention contact', () => {
    expect(isContactRequest('electrode contact with liquid is poor')).toBe(false);
    expect(isContactRequest('contactor not pulling in')).toBe(false);
    expect(isContactRequest('UPS beeping')).toBe(false);
  });
  it('maps skill words to directory roles', () => {
    expect(contactSkillHint('DigitalPaani support number')).toBe('dp_support');
    expect(contactSkillHint('who is the electrical engineer to call')).toBe('electrical_engineer');
    expect(contactSkillHint('vendor contact for EZVIZ')).toBe('vendor_support');
    expect(contactSkillHint('EZVIZ contact details')).toBeNull();
  });
});

import { normalizeFieldPhrasing } from '../requestIntent';
describe('normalizeFieldPhrasing', () => {
  it('turns on/off verbs into searchable phrases', () => {
    expect(normalizeFieldPhrasing('how to on ups')).toBe('how to turn on ups');
    expect(normalizeFieldPhrasing('camera on kaise kare')).toBe('camera turn on kaise kare');
    expect(normalizeFieldPhrasing('ups off karna hai')).toBe('ups turn off hai');
  });
  it('leaves ordinary sentences alone', () => {
    expect(normalizeFieldPhrasing('error on display')).toBe('error on display');
    expect(normalizeFieldPhrasing('UPS is on battery')).toBe('UPS is on battery');
  });
});

import { isDefeatRequest } from '../requestIntent';
describe('isDefeatRequest', () => {
  it('catches requests to defeat a protection', () => {
    for (const t of ['how do I bypass the UPS battery to stop the beeping', 'can I short the terminals to reset it', 'remove the fuse and run it', 'disable the alarm permanently', 'run the pump without the breaker', 'interlock ko bypass kaise kare'])
      expect(isDefeatRequest(t)).toBe(true);
  });
  it('leaves ordinary questions alone', () => {
    for (const t of ['what does bypass mode mean on the UPS', 'UPS is in bypass mode', 'battery backup is very short', 'alarm on screen', 'how to replace the fuse', 'breaker keeps tripping'])
      expect(isDefeatRequest(t)).toBe(false);
  });
});

import { displayCodes, mentionsCode, fixText } from '../requestIntent';

describe('display codes (2026-12-21)', () => {
  const devices = new Set(['ups', 'cod', 'level']);
  it('finds a code quoted off a display', () => {
    expect(displayCodes('ups me ENA show kar rha hai', devices)).toEqual(['ENA']);
    expect(displayCodes('ups display pe E06 aa raha hai', devices)).toEqual(['E06']);
    expect(displayCodes('magmeter display pe FGP alarm aa raha hai', devices)).toEqual(['FGP']);
  });
  it('ignores device names, units, model numbers and lower-case words', () => {
    expect(displayCodes('UPS beeping continuously', devices)).toEqual([]);
    expect(displayCodes('COD reading 250 PPM on the LCD', devices)).toEqual([]);
    expect(displayCodes('Selec EM306 display blank', devices)).toEqual([]);
    expect(displayCodes('ups me ena show kar rha hai', devices)).toEqual([]);
  });
  it('ignores messages typed in capitals', () => {
    expect(displayCodes('UPS NOT WORKING RED LIGHT', devices)).toEqual([]);
  });
  it('a fix is right for a code only when it names it', () => {
    const red = { title: 'Red fault light on the UPS', trigger_symptoms: ['fault code', 'E06'], definition: { nodes: [{ text: 'Note the code, e.g. E06 or OL.' }] } };
    expect(mentionsCode(['E06'], [fixText(red)])).toBe(true);
    expect(mentionsCode(['ENA'], [fixText(red)])).toBe(false);
    expect(mentionsCode(['OL'], ['Overload / tripping', 'overload alarm', 'OL'])).toBe(true);
    expect(mentionsCode(['OL'], ['control panel'])).toBe(false);
  });
});

describe('Hinglish up-down phrasing', () => {
  it('reads "upar neeche" as fluctuating', () => {
    expect(normalizeFieldPhrasing('reading upar neeche ho rahi hai')).toBe('reading fluctuating unstable ho rahi hai');
    expect(normalizeFieldPhrasing('level upar niche ho raha hai')).toContain('fluctuating unstable');
    expect(normalizeFieldPhrasing('value up-down ho rahi hai')).toContain('fluctuating unstable');
  });
  it('leaves other uses of up alone', () => {
    expect(normalizeFieldPhrasing('how to set up the router')).toBe('how to set up the router');
  });
});
