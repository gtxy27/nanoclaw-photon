import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { configureCli, verifySha256, withLinuxHostGateway } from './setup.js';

// Setup installs OneCLI without piping a script into a shell: the gateway
// runs from this skill's compose file, and the CLI archive is checked first.
const skill = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const pins = JSON.parse(fs.readFileSync(path.join(skill, 'versions.json'), 'utf8')) as Record<string, string>;
const compose = fs.readFileSync(path.join(skill, 'assets', 'docker-compose.yml'), 'utf8');
const images = [...compose.matchAll(/^\s+image:\s*(\S+)$/gm)].map((match) => match[1]);

describe('OneCLI gateway compose file', () => {
  it('pins every image by digest', () => {
    expect(images).toHaveLength(2);
    for (const image of images) expect(image).toMatch(/@sha256:[0-9a-f]{64}$/);
  });

  it('runs the gateway at the onecli-gateway pin', () => {
    const gateway = `ghcr.io/onecli/onecli:${pins['onecli-gateway']}@`;
    expect(images.filter((image) => image.startsWith(gateway))).toHaveLength(1);
  });

  it('reads no image tag from the environment, so nothing can fall back to latest', () => {
    expect(compose).not.toMatch(/image:.*\$\{/);
    expect(compose).not.toContain(':latest');
  });

  it('keeps the service marker the Linux host-gateway mapping needs', () => {
    expect(withLinuxHostGateway(compose, 'linux')).toContain('- "host.docker.internal:host-gateway"');
  });

  // Prisma calls checkpoint.prisma.io on every start unless this is set.
  it('turns off Prisma update checks', () => {
    expect(compose).toMatch(/^\s+CHECKPOINT_DISABLE: "1"$/m);
  });

  // Installed as ~/.onecli/docker-compose.yml, `../.env` would load $HOME/.env.
  it('loads only the .env beside it', () => {
    expect(compose).not.toMatch(/path:\s*\.\.\/\.env/);
  });
});

describe('OneCLI CLI download', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each(['darwin-amd64', 'darwin-arm64', 'linux-amd64', 'linux-arm64'])('has a pinned SHA-256 for %s', (target) => {
    expect(pins[`onecli-cli-sha256-${target}`]).toMatch(/^[0-9a-f]{64}$/);
  });

  it('accepts only the pinned bytes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecli-sha-'));
    dirs.push(dir);
    const file = path.join(dir, 'onecli.tar.gz');
    fs.writeFileSync(file, 'abc');
    const abc = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
    expect(() => verifySha256(file, abc)).not.toThrow();
    fs.writeFileSync(file, 'abd');
    expect(() => verifySha256(file, abc)).toThrow(/SHA-256 mismatch for onecli\.tar\.gz/);
  });
});

describe('OneCLI CLI configuration', () => {
  // An unconfigured CLI's `version` asks api.onecli.sh for the server version.
  it('points the CLI at the local gateway before running it', () => {
    const exec = vi.fn((_file: string, _args: readonly string[]) => '{"version":"2.11.0"}');
    expect(configureCli('http://172.17.0.1:10254', exec as never)).toBe(true);
    expect(exec.mock.calls.map((call) => call[1])).toEqual([
      ['config', 'set', 'api-host', 'http://172.17.0.1:10254'],
      ['version'],
    ]);
  });

  it('fails when the CLI does not run', () => {
    const exec = vi.fn(() => {
      throw new Error('spawnSync onecli ENOENT');
    });
    expect(configureCli('http://172.17.0.1:10254', exec as never)).toBe(false);
  });
});
