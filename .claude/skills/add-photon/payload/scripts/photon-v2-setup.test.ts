import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { PHOTON_API_VERSION, type PhotonApiModule, type PhotonSdkClient } from '../src/channels/photon.js';
import { requireAllowedUsers, validatePhotonV2Credentials, verifyPhotonProject } from './photon-v2-setup.js';

describe('photon-v2-setup', () => {
  it('flags legacy Photon 1.0 PHOTON_PROJECT_SECRET when PHOTON_API_KEY is missing', () => {
    expect(() =>
      validatePhotonV2Credentials({
        projectId: 'legacy-proj',
        legacySecret: 'sec_legacy_123',
      }),
    ).toThrow(/Photon 1\.0 PHOTON_PROJECT_SECRET/);
  });

  it('rejects non-2.0 project IDs and non-2.0 API keys', () => {
    expect(() =>
      validatePhotonV2Credentials({
        projectId: 'not_a_v2_project',
        apiKey: 'pho_sk_test123',
      }),
    ).toThrow(/pho_prj_/);

    expect(() =>
      validatePhotonV2Credentials({
        projectId: 'pho_prj_abc123',
        apiKey: 'bad_key',
      }),
    ).toThrow(/pho_sk_/);
  });

  it('requires PHOTON_ALLOWED_USERS and rejects the * wildcard', () => {
    expect(() => requireAllowedUsers(undefined)).toThrow(/PHOTON_ALLOWED_USERS is required but empty/);
    expect(() => requireAllowedUsers(' , ')).toThrow(/PHOTON_ALLOWED_USERS is required but empty/);
    expect(() => requireAllowedUsers('*')).toThrow(/no longer accepts "\*"/);
    expect(() => requireAllowedUsers('+14155550100,*')).toThrow(/no longer accepts "\*"/);
    expect(requireAllowedUsers('+1 (415) 555-0100, Owner@Example.com')).toEqual(['+14155550100', 'owner@example.com']);
  });

  // Same entry-point bug scripts/cli-entry-point.test.ts guards: a raw
  // `file://` + argv[1] comparison skipped main() and exited 0.
  it('runs the CLI when reached through a symlink in a path with a space', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'nanoclaw photon entry ')));
    try {
      const script = join(root, 'photon-v2-setup.ts');
      symlinkSync(resolve('scripts/photon-v2-setup.ts'), script);
      const run = spawnSync(resolve('node_modules/.bin/tsx'), [script, 'no-such-subcommand'], { encoding: 'utf8' });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain('Unknown subcommand "no-such-subcommand"');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it('verifies project with Photon-Version header and collects resources + shared-line opt-in', async () => {
    let capturedHeaders: Record<string, string> | undefined;
    let capturedBaseUrl: string | undefined;

    const fakeClient = {
      projects: {
        get: vi.fn().mockResolvedValue({ projectId: 'pho_prj_demo123', name: 'NanoClaw Demo' }),
        platforms: {
          listResources: vi.fn().mockResolvedValue({
            resources: [
              {
                id: 'pho_res_sms1',
                state: 'active',
                abilities: ['sms'],
                detail: { phoneNumber: '+14155550199' },
              },
            ],
          }),
          imessage: {
            assignments: {
              list: vi.fn().mockResolvedValue({
                assignments: [
                  {
                    handle: '+14155550100',
                    assignedPhoneNumber: '+16285550123',
                    platform: 'imessage',
                    optIn: { state: 'pending' },
                  },
                ],
              }),
            },
          },
        },
      },
    } as unknown as PhotonSdkClient;

    class FakePhoton {
      constructor(opts: { baseUrl?: string; headers?: Record<string, string> }) {
        capturedBaseUrl = opts.baseUrl;
        capturedHeaders = opts.headers;
        return fakeClient;
      }
    }

    const fakeApiMod = {
      Photon: FakePhoton,
      ApiError: Error,
      ResponseValidationError: Error,
    } as unknown as PhotonApiModule;

    const summary = await verifyPhotonProject({
      projectId: 'pho_prj_demo123',
      apiKey: 'pho_sk_secret456',
      origin: 'https://api.photon.codes/',
      loadApi: async () => fakeApiMod,
    });

    expect(capturedBaseUrl).toBe('https://api.photon.codes');
    expect(capturedHeaders).toEqual({
      Authorization: 'Bearer pho_sk_secret456',
      'Photon-Version': PHOTON_API_VERSION,
    });
    expect(summary.projectName).toBe('NanoClaw Demo');
    expect(summary.activeResources).toEqual([
      {
        id: 'pho_res_sms1',
        abilities: ['sms'],
        phoneNumber: '+14155550199',
        domain: undefined,
      },
    ]);
    expect(summary.imessageAssignments).toEqual([
      {
        handle: '+14155550100',
        assignedPhoneNumber: '+16285550123',
        optInState: 'pending',
      },
    ]);
  });
});
