/**
 * The local template library: the templates under templates/ on this machine.
 * Shared by the setup wizard, `ncl templates list` and the create_agent
 * delivery action. This install never downloads templates: nothing here clones
 * or fetches, at setup or at agent runtime. A template is used only once
 * someone has copied it into templates/.
 */
import fs from 'fs';
import path from 'path';

import { TEMPLATES_DIR } from '../config.js';
import { isValidTemplateRef, resolveLocalTemplate } from './local-dir.js';
import { parsePluginManifest, PLUGIN_MANIFEST_FILE } from './manifest.js';

export interface TemplateEntry {
  ref: string;
  name: string;
}

// A directory is a template iff it is an Agent Plugins directory — the
// manifest is the discovery marker. The pre-plugin layout is detected only to
// point the operator at a replacement.
const LEGACY_MARKER = 'context/instructions.md';

export function listTemplatesFromDir(dir: string): TemplateEntry[] {
  if (!fs.existsSync(dir)) return [];
  const rootName = path.basename(path.resolve(dir));
  // Dot folders are never templates (.git, a leftover staging copy), and
  // nothing inside one counts toward the legacy-layout check either.
  const rels = (fs.readdirSync(dir, { recursive: true }) as string[])
    .map((entry) => entry.split(path.sep).join('/'))
    .filter((rel) => !rel.split('/').some((segment) => segment.startsWith('.')));

  const refs = new Set<string>();
  for (const rel of rels) {
    if (rel === PLUGIN_MANIFEST_FILE) refs.add('.');
    else if (rel.endsWith(`/${PLUGIN_MANIFEST_FILE}`)) refs.add(rel.slice(0, -(PLUGIN_MANIFEST_FILE.length + 1)));
  }

  // A context/instructions.md outside any plugin is the pre-plugin template
  // layout. Fail with a pointer instead of silently listing nothing. (The
  // same file INSIDE a plugin — e.g. ai.nanoco.nanoclaw/context/ — is fine.)
  const legacy = rels
    .filter((rel) => rel === LEGACY_MARKER || rel.endsWith(`/${LEGACY_MARKER}`))
    .map((rel) => (rel === LEGACY_MARKER ? '.' : rel.slice(0, -(LEGACY_MARKER.length + 1))))
    .filter((ref) => !isWithinTemplate(ref, refs));
  if (legacy.length > 0) {
    throw new Error(
      `Templates predate the plugin format (no ${PLUGIN_MANIFEST_FILE}): ${legacy.join(', ')}. ` +
        'Re-fetch the template library (and update NanoClaw if fetching does not help).',
    );
  }

  return [...refs]
    .map((ref) => ({ ref, name: ref === '.' ? rootName : (ref.split('/').pop() ?? ref) }))
    .sort((a, b) => a.ref.localeCompare(b.ref));
}

/** True when `ref` equals or sits anywhere below a discovered template ref. */
function isWithinTemplate(ref: string, templateRefs: Set<string>): boolean {
  if (templateRefs.has('.')) return true;
  for (let current = ref; ;) {
    if (templateRefs.has(current)) return true;
    const cut = current.lastIndexOf('/');
    if (cut === -1) return false;
    current = current.slice(0, cut);
  }
}

/** A local template's manifest description; undefined when it has none or the manifest is unreadable. */
export function templateDescription(ref: string, base: string = TEMPLATES_DIR): string | undefined {
  try {
    const manifest = path.join(resolveLocalTemplate(ref, base), PLUGIN_MANIFEST_FILE);
    // Never read through a symlink: it could point anywhere on the host.
    if (!fs.lstatSync(manifest).isFile()) return undefined;
    const raw: unknown = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    return parsePluginManifest(raw).description;
  } catch {
    return undefined;
  }
}

/** True when a well-formed ref already has a local copy. */
export function hasLocalTemplate(ref: string, base: string = TEMPLATES_DIR): boolean {
  return isValidTemplateRef(ref) && fs.existsSync(path.join(base, ref, PLUGIN_MANIFEST_FILE));
}

/**
 * The local copy of `ref` under the templates dir. Refuses when there is none:
 * this install never clones or downloads a template.
 */
export function ensureTemplateLocal(ref: string, opts: { base?: string } = {}): { dir: string } {
  if (!isValidTemplateRef(ref)) throw new Error(`Invalid template ref: "${ref}"`);
  const base = opts.base ?? TEMPLATES_DIR;
  const dest = path.join(base, ref);
  if (!fs.existsSync(dest)) {
    throw new Error(
      `template "${ref}" is not on this machine; copy it into templates/${ref} first (this install never downloads templates)`,
    );
  }
  // The same test the approval card uses (hasLocalTemplate).
  if (!fs.existsSync(path.join(dest, PLUGIN_MANIFEST_FILE))) {
    throw new Error(`templates/${ref} exists but is not a template (no ${PLUGIN_MANIFEST_FILE})`);
  }
  return { dir: dest };
}
