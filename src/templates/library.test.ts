import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { execFileSync } from 'child_process';

import { ensureTemplateLocal, hasLocalTemplate, listTemplatesFromDir, templateDescription } from './library.js';

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tpl-registry-'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function writeTemplate(base: string, ref: string, manifest: Record<string, unknown> = {}): void {
  fs.mkdirSync(path.join(base, ref), { recursive: true });
  fs.writeFileSync(
    path.join(base, ref, 'plugin.json'),
    JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
      name: ref.split('/').pop(),
      ...manifest,
    }),
  );
}

describe('listTemplatesFromDir', () => {
  it('finds nested templates by plugin.json, skipping dot folders', () => {
    const source = path.join(root, 'source');
    fs.mkdirSync(path.join(source, 'sales', 'sdr'), { recursive: true });
    fs.writeFileSync(path.join(source, 'sales', 'sdr', 'plugin.json'), '{"name":"sdr"}');
    // A context/instructions.md INSIDE a plugin (the NanoClaw extension dir)
    // must not trip the legacy detection.
    fs.mkdirSync(path.join(source, 'sales', 'sdr', 'ai.nanoco.nanoclaw', 'context'), { recursive: true });
    fs.writeFileSync(
      path.join(source, 'sales', 'sdr', 'ai.nanoco.nanoclaw', 'context', 'instructions.md'),
      'Sell well.',
    );
    // A leftover staging copy is never offered as a template.
    fs.mkdirSync(path.join(source, 'sales', '.sdr.fetch-abc123'), { recursive: true });
    fs.writeFileSync(path.join(source, 'sales', '.sdr.fetch-abc123', 'plugin.json'), '{"name":"sdr"}');
    fs.mkdirSync(path.join(source, 'sales', '.sdr.fetch-abc123', 'ai.nanoco.nanoclaw', 'context'), { recursive: true });
    fs.writeFileSync(
      path.join(source, 'sales', '.sdr.fetch-abc123', 'ai.nanoco.nanoclaw', 'context', 'instructions.md'),
      'Leftover.',
    );

    expect(listTemplatesFromDir(source)).toEqual([{ ref: 'sales/sdr', name: 'sdr' }]);
  });

  it('keeps local templates out of git, but not the README', () => {
    const ignored = (p: string): boolean => {
      try {
        execFileSync('git', ['check-ignore', '-q', p]);
        return true;
      } catch {
        return false;
      }
    };
    expect(ignored('templates/sales/sdr/plugin.json')).toBe(true);
    expect(ignored('templates/README.md')).toBe(false);
  });

  it('emits the migration error for a pre-plugin template layout', () => {
    const source = path.join(root, 'source');
    fs.mkdirSync(path.join(source, 'sales', 'sdr', 'context'), { recursive: true });
    fs.writeFileSync(path.join(source, 'sales', 'sdr', 'context', 'instructions.md'), 'Sell well.');

    expect(() => listTemplatesFromDir(source)).toThrow(/predate the plugin format.*sales\/sdr.*Re-fetch/s);
  });
});

describe('templateDescription', () => {
  it("reads the manifest's description, and is undefined without one", () => {
    const base = path.join(root, 'templates');
    writeTemplate(base, 'sales/sdr', { description: 'Books meetings' });
    writeTemplate(base, 'ops/bare');

    expect(templateDescription('sales/sdr', base)).toBe('Books meetings');
    expect(templateDescription('ops/bare', base)).toBeUndefined();
    expect(templateDescription('missing/one', base)).toBeUndefined();
  });

  it('does not read a manifest through a symlink', () => {
    const base = path.join(root, 'templates');
    writeTemplate(path.join(root, 'outside'), 'x/real', { description: 'Outside the templates dir' });
    fs.mkdirSync(path.join(base, 'sales', 'sdr'), { recursive: true });
    fs.symlinkSync(
      path.join(root, 'outside', 'x', 'real', 'plugin.json'),
      path.join(base, 'sales', 'sdr', 'plugin.json'),
    );

    expect(templateDescription('sales/sdr', base)).toBeUndefined();
  });
});

describe('ensureTemplateLocal', () => {
  it('returns the local copy when one exists', () => {
    const base = path.join(root, 'templates');
    writeTemplate(base, 'sales/sdr', { description: 'Edited locally' });

    expect(ensureTemplateLocal('sales/sdr', { base })).toEqual({ dir: path.join(base, 'sales', 'sdr') });
    expect(templateDescription('sales/sdr', base)).toBe('Edited locally');
  });

  // The registry forbids cloning at setup or agent runtime: no local copy, no template.
  it('refuses a template that is not on this machine, and writes nothing', () => {
    const base = path.join(root, 'templates');

    expect(() => ensureTemplateLocal('sales/sdr', { base })).toThrow(
      'template "sales/sdr" is not on this machine; copy it into templates/sales/sdr first',
    );
    expect(fs.existsSync(base)).toBe(false);
  });

  it('refuses a local folder that is not a template', () => {
    const base = path.join(root, 'templates');
    fs.mkdirSync(path.join(base, 'sales', 'sdr', 'context'), { recursive: true });

    expect(() => ensureTemplateLocal('sales/sdr', { base })).toThrow('is not a template');
    expect(hasLocalTemplate('sales/sdr', base)).toBe(false);
  });

  it('rejects a malformed ref', () => {
    expect(() => ensureTemplateLocal('../etc', { base: root })).toThrow('Invalid template ref');
  });
});
