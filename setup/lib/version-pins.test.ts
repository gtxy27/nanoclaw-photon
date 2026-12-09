import { describe, expect, it } from 'vitest';

import { readVersionPin, readVersionPinValue } from './version-pins.js';

describe('readVersionPin', () => {
  it('throws for a component with no pin', () => {
    expect(() => readVersionPin('no-such-component')).toThrow(/no pin/);
  });

  // This template builds the agent image from container/Dockerfile. A pinned
  // pre-built image would make setup offer a NanoClaw sign-in to pull it.
  it('finds no agent-image pin in versions.json', () => {
    expect(readVersionPinValue('agent-image')).toBeUndefined();
  });
});
