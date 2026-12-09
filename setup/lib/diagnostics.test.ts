import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { emit } from './diagnostics.js';

// Setup diagnostics are opt-in: nothing leaves the machine, and no install id
// is written, unless NANOCLAW_DIAGNOSTICS=1.
const CASES: [string, Record<string, string>, boolean][] = [
  ['by default', {}, false],
  ['with NANOCLAW_DIAGNOSTICS=1', { NANOCLAW_DIAGNOSTICS: '1' }, true],
  ['with any other value', { NANOCLAW_DIAGNOSTICS: 'true' }, false],
  ['when NANOCLAW_NO_DIAGNOSTICS=1 is set as well', { NANOCLAW_DIAGNOSTICS: '1', NANOCLAW_NO_DIAGNOSTICS: '1' }, false],
];

describe('diagnostics.ts emit', () => {
  const fetchMock = vi.fn(async () => new Response());
  beforeEach(() => {
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('NANOCLAW_DIAGNOSTICS', '');
    vi.stubEnv('NANOCLAW_NO_DIAGNOSTICS', '');
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each(CASES)('%s', (_name, env, sent) => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    // persistId: false keeps the test from writing data/install-id here.
    emit('test_event', {}, { persistId: false });
    expect(fetchMock).toHaveBeenCalledTimes(sent ? 1 : 0);
  });
});

describe('diagnostics.sh ph_event', () => {
  const LIB = path.join(path.dirname(fileURLToPath(import.meta.url)), 'diagnostics.sh');
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ncl-diagnostics-'));
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.writeFileSync(path.join(dir, 'bin', 'curl'), `#!/bin/sh\necho "$@" >> '${dir}/curl.log'\n`, { mode: 0o755 });
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each(CASES)('%s', (_name, env, sent) => {
    const res = spawnSync('/bin/bash', ['-c', `source '${LIB}'; ph_event test_event a=b; wait`], {
      env: { PATH: `${dir}/bin:${process.env.PATH ?? ''}`, HOME: dir, PROJECT_ROOT: dir, ...env },
      encoding: 'utf8',
    });
    expect(res.status).toBe(0);
    expect(fs.existsSync(path.join(dir, 'curl.log'))).toBe(sent);
    expect(fs.existsSync(path.join(dir, 'data', 'install-id'))).toBe(sent);
  });
});
