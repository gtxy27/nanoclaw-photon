/**
 * `ncl templates list`: the templates an agent can be created from — the ones
 * under templates/ on this machine. No network: this install never downloads
 * templates. Read-only, which is why group-scoped agents may run it.
 */
import { TEMPLATES_DIR } from '../../config.js';
import { listTemplatesFromDir, templateDescription } from '../../templates/library.js';
import { isValidTemplateRef } from '../../templates/local-dir.js';
import { registerResource } from '../crud.js';

interface TemplateRow {
  ref: string;
  name: string;
  description: string;
}

registerResource({
  name: 'template',
  plural: 'templates',
  // There is no templates table; with no generic operations nothing reads it.
  table: 'templates',
  description: 'Agent templates: what create_agent and `groups create --template` can build from.',
  idColumn: 'ref',
  columns: [],
  operations: {},
  customOperations: {
    list: {
      access: 'open',
      description: 'List agent templates: the ones under templates/ on this machine (no network).',
      args: [],
      examples: ['ncl templates list'],
      handler: async (): Promise<TemplateRow[]> =>
        // Only refs create_agent accepts, so an agent is never offered one it cannot use.
        listTemplatesFromDir(TEMPLATES_DIR)
          .filter((t) => isValidTemplateRef(t.ref))
          .map((t) => ({ ...t, description: templateDescription(t.ref) ?? '' })),
      formatHuman: (data) => {
        const rows = data as TemplateRow[];
        if (rows.length === 0) return 'No templates.';
        return rows.map((r) => `${r.ref} - ${r.description}`).join('\n');
      },
    },
  },
});
