import { describe, it, expect } from 'vitest';
import { removeAppendedBlocks } from '../removeDocument';
import { parseSections } from '../consolidated';

describe('removeAppendedBlocks', () => {
  const md = [
    '## troubleshoot_repair',
    '',
    'Original troubleshooting text.',
    '',
    '---',
    '',
    '_Appended from "Krohne-IFC100-Manual" on 12/7/2026_',
    '',
    'Krohne steps 1, 2, 3.',
    '',
    '---',
    '',
    '_Appended from "Other manual (v2)" on 12/8/2026_',
    '',
    'Other steps.',
    '',
    '## calibrate',
    '',
    '_Appended from "Krohne-IFC100-Manual" on 12/7/2026_',
    '',
    'Krohne calibration.',
  ].join('\n');

  it('removes only the named document\'s blocks, in every section', () => {
    const r = removeAppendedBlocks(md, 'Krohne-IFC100-Manual');
    expect(r.count).toBe(2);
    const s = parseSections(r.markdown) as Record<string, string>;
    expect(s.troubleshoot_repair).toContain('Original troubleshooting text.');
    expect(s.troubleshoot_repair).toContain('Other steps.');
    expect(s.troubleshoot_repair).not.toContain('Krohne');
    expect(s.calibrate ?? '').toBe('');
  });

  it('treats titles literally (brackets, dots) and leaves text alone when nothing matches', () => {
    expect(removeAppendedBlocks(md, 'Other manual (v2)').count).toBe(1);
    const none = removeAppendedBlocks(md, 'Not here');
    expect(none.count).toBe(0);
    expect(none.markdown).toBe(md);
  });
});
