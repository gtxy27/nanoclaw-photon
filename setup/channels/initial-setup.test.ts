import { describe, expect, it } from 'vitest';

import { initialChannelOptions, photonConfigured } from './initial-setup.js';

describe('photonConfigured', () => {
  it.each<[string, Record<string, string>, boolean]>([
    ['Photon 2.0: a project ID with an API key', { PHOTON_PROJECT_ID: 'pho_prj_1', PHOTON_API_KEY: 'pho_sk_1' }, true],
    ['nothing', {}, false],
    ['a project ID alone', { PHOTON_PROJECT_ID: 'pho_prj_1' }, false],
    ['an API key alone', { PHOTON_API_KEY: 'pho_sk_1' }, false],
    ['blank values, as .env.example ships them', { PHOTON_PROJECT_ID: ' ', PHOTON_API_KEY: '' }, false],
    ['a Photon 1.0 project secret', { PHOTON_PROJECT_ID: 'p1', PHOTON_PROJECT_SECRET: 's1' }, false],
  ])('%s', (_name, values, configured) => {
    expect(photonConfigured((key) => values[key])).toBe(configured);
  });
});

describe('initialChannelOptions', () => {
  // /add-imessage's hosted backend is Photon 1.0; this template's Photon 2.0
  // channel is preinstalled and configured in .env instead.
  it('does not offer the legacy iMessage skill', () => {
    expect(initialChannelOptions().map((option) => option.value)).not.toContain('imessage');
  });
});
