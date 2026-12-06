import { describe, expect, it, vi } from 'vitest';

import { PHOTON_API_VERSION, type PhotonApiModule, type PhotonSdkClient } from '../src/channels/photon.js';
import { validatePhotonV2Credentials, verifyPhotonProject } from './photon-v2-setup.js';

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
