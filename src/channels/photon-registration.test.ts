/**
 * Integration test for the photon channel's barrel reach-in: importing
 * src/channels/index.ts runs photon.ts's top-level registerChannelAdapter().
 *
 * Requires no external npm packages at module-load time because @photon-ai/api
 * and socket.io-client load via dynamic imports inside setup().
 */
import { describe, expect, it } from 'vitest';

import { getRegisteredChannelNames } from './channel-registry.js';
import './index.js';

describe('photon channel registration', () => {
  it('registers photon via the channel barrel', () => {
    expect(getRegisteredChannelNames()).toContain('photon');
  });
});
