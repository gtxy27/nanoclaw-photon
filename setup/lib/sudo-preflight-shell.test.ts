import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * nanoclaw.sh's sudo pre-flight, run under bash with every command it calls
 * stubbed on an otherwise empty PATH. A real terminal can't be had under
 * vitest, so "interactive" cases replace the terminal check after sourcing.
 */
const LIB = path.join(process.cwd(), 'setup', 'lib', 'sudo-preflight.sh');

interface Machine {
  os?: string;
  uid?: number;
  jq?: boolean;
  /** The package manager on PATH that setup would install jq with. */
  pkg?: string;
  /** sudo's answers, or absent when sudo isn't installed. */
  sudo?: { cached: boolean; validates: boolean };
  interactive?: boolean;
  /** pacman-conf points at an empty sync folder: pacman has never synced. */
  pacmanNeverSynced?: boolean;
  /** What the user types at the terminal. */
  input?: string;
  env?: Record<string, string>;
}

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sudo-preflight-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function run(m: Machine): { rc: number; out: string; sudo: string[]; upgrade?: string; logged: string[] } {
  // A fresh machine per run, so stubs from an earlier run in the same test don't leak.
  const machine = fs.mkdtempSync(path.join(dir, 'machine-'));
  const bin = path.join(machine, 'bin');
  const sudoLog = path.join(machine, 'sudo.log');
  const progressLog = path.join(machine, 'progress.log');
  const stub = (name: string, body: string, where = bin): void => {
    fs.mkdirSync(where, { recursive: true });
    fs.writeFileSync(path.join(where, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  };
  stub('uname', `echo ${m.os ?? 'Linux'}`);
  stub('id', `echo ${m.uid ?? 1000}`);
  if (m.jq) stub('jq', 'exit 0');
  if (m.pkg) stub(m.pkg, 'exit 0');
  if (m.pacmanNeverSynced) {
    fs.mkdirSync(path.join(machine, 'pacman', 'sync'), { recursive: true });
    stub('pacman-conf', `[ "$1" = DBPath ] && echo '${machine}/pacman/'`);
  }
  if (m.sudo) {
    stub(
      'sudo',
      [
        `echo "$*" >> '${sudoLog}'`,
        `[ "$1" = "-n" ] && exit ${m.sudo.cached ? 0 : 1}`,
        `[ "$1" = "-v" ] && exit ${m.sudo.validates ? 0 : 1}`,
        'exit 2',
      ].join('\n'),
    );
  }

  // Same shell options as nanoclaw.sh, which sources the library.
  const script = [
    'set -euo pipefail',
    'dim() { printf "%s" "$1"; }',
    'red() { printf "%s" "$1"; }',
    'bold() { printf "%s" "$1"; }',
    `write_user_input() { echo "$1=$2" >> '${progressLog}'; }`,
    `source '${LIB}'`,
    m.interactive ? 'sudo_preflight_interactive() { return 0; }' : '',
    'pacman_upgrade_preflight',
    'if sudo_preflight; then rc=0; else rc=1; fi',
    'echo "rc=$rc upgrade=$NANOCLAW_PACMAN_UPGRADE"',
  ].join('\n');
  const res = spawnSync('/bin/bash', ['-c', script], {
    env: { PATH: bin, HOME: machine, ...m.env },
    input: m.input ?? '',
    encoding: 'utf8',
  });
  expect(res.stderr).toBe('');
  const out = res.stdout;
  const [, rc, upgrade] = /rc=(\d) upgrade=(\w+)\n$/.exec(out) ?? [];
  const sudo = fs.existsSync(sudoLog) ? fs.readFileSync(sudoLog, 'utf8').split('\n').filter(Boolean) : [];
  const logged = fs.existsSync(progressLog) ? fs.readFileSync(progressLog, 'utf8').split('\n').filter(Boolean) : [];
  return { rc: Number(rc), out: out.replace(/rc=\d upgrade=\w+\n$/, ''), sudo, upgrade, logged };
}

const needsPassword = { cached: false, validates: true };
/** The user said yes to installing jq at nanoclaw.sh's y/N question. */
const yes = { NANOCLAW_PREREQ_INSTALL_OK: '1' };

// Each case spawns bash, sometimes twice; the default 5 s is tight on a loaded runner.
describe('sudo pre-flight (nanoclaw.sh)', { timeout: 20_000 }, () => {
  // The bootstrap installs jq with sudo -n, so it needs the answer up front.
  it('asks for the password in the open after a yes to installing jq', () => {
    const r = run({ pkg: 'apt-get', sudo: needsPassword, interactive: true, env: yes });
    expect(r.rc).toBe(0);
    expect(r.out).toContain('Setup needs to install jq, so it will ask for your Linux password');
    expect(r.sudo).toEqual(['-n true', '-v -p   [sudo] password for %p: ']);
  });

  it('never asks without that yes', () => {
    const r = run({ pkg: 'apt-get', sudo: needsPassword, interactive: true });
    expect(r.rc).toBe(0);
    expect(r.out).toBe('');
    expect(r.sudo).toEqual([]);
  });

  // Node and Docker are prerequisites nanoclaw.sh checks first; setup:auto
  // asks before it starts Docker, right before its container step.
  it('never asks in order to install Node or Docker', () => {
    const r = run({ sudo: needsPassword, interactive: true, env: yes });
    expect(r.rc).toBe(0);
    expect(r.out).toBe('');
    expect(r.sudo).toEqual([]);
    expect(r.logged).toEqual([]);
  });

  it('does not ask when sudo works without a password', () => {
    const r = run({ pkg: 'apt-get', sudo: { cached: true, validates: false }, interactive: true, env: yes });
    expect(r.rc).toBe(0);
    expect(r.out).toBe('');
    expect(r.sudo).toEqual(['-n true']);
  });

  it.each<[string, Machine]>([
    ['root', { uid: 0 }],
    ['macOS', { os: 'Darwin' }],
    ['jq already there', { jq: true }],
  ])('does not touch sudo for %s', (_name, m) => {
    const r = run({ pkg: 'apt-get', sudo: needsPassword, interactive: true, env: yes, ...m });
    expect(r.rc).toBe(0);
    expect(r.out).toBe('');
    expect(r.sudo).toEqual([]);
  });

  it('asks for jq whichever package manager installs it', () => {
    expect(run({ pkg: 'dnf', sudo: needsPassword, interactive: true, env: yes }).out).toContain(
      'Setup needs to install jq,',
    );
  });

  // Only skills need jq, so a user without sudo can still install NanoClaw.
  it('goes on without jq when sudo is refused', () => {
    const r = run({ pkg: 'apt-get', sudo: { cached: false, validates: false }, interactive: true, env: yes });
    expect(r.rc).toBe(0);
    expect(r.out).toContain('Going on without jq for now.');
  });

  it('keeps the old behaviour without a terminal, never prompting', () => {
    const r = run({ pkg: 'apt-get', sudo: needsPassword, env: yes });
    expect(r.rc).toBe(0);
    expect(r.out).toBe('');
    expect(r.sudo).toEqual([]);
  });

  it('leaves a machine without sudo to the installers, as before', () => {
    const r = run({ pkg: 'apt-get', interactive: true });
    expect(r.rc).toBe(0);
    expect(r.out).toBe('');
  });

  it('runs in nanoclaw.sh before the bootstrap spinner starts', () => {
    const entrypoint = fs.readFileSync(path.join(process.cwd(), 'nanoclaw.sh'), 'utf8');
    const source = entrypoint.indexOf('source "$PROJECT_ROOT/setup/lib/sudo-preflight.sh"');
    const upgrade = entrypoint.indexOf('\npacman_upgrade_preflight\n', source);
    const call = entrypoint.indexOf('\nsudo_preflight\n', source);
    const spinner = entrypoint.indexOf('spinner_start "$BOOTSTRAP_LABEL"');
    expect(source).toBeGreaterThan(-1);
    expect(upgrade).toBeGreaterThan(source);
    expect(call).toBeGreaterThan(upgrade);
    expect(spinner).toBeGreaterThan(call);
  });
});

// pacman can install jq on a never-synced Arch only after a full system upgrade.
describe('full system upgrade question (nanoclaw.sh)', { timeout: 20_000 }, () => {
  const arch: Machine = { pkg: 'pacman', pacmanNeverSynced: true, sudo: needsPassword };
  const warning = 'To install jq, setup must first run a full system upgrade (pacman -Syu)';

  it('says what the upgrade does, and a yes lets setup ask sudo for jq', () => {
    const r = run({ ...arch, interactive: true, input: 'y\n' });
    expect(r.upgrade).toBe('1');
    expect(r.out).toContain("jq isn't installed, and this Arch system has never synced its package lists.");
    expect(r.out).toContain(`${warning}, which updates every package on this machine.`);
    expect(r.out).toContain('Setup needs to install jq, so it will ask for your Linux password');
    expect(r.sudo).toContain('-v -p   [sudo] password for %p: ');
    expect(r.logged).toEqual(['pacman_upgrade=yes']);
  });

  it.each(['Y', 'yes', 'YES'])('takes %s as a yes', (answer) => {
    expect(run({ ...arch, interactive: true, input: `${answer}\n` }).upgrade).toBe('1');
  });

  it.each([
    ['Enter', '\n'],
    ['n', 'n\n'],
    ['an answer that only starts with y', 'yikes, no\n'],
    ['no answer at all', ''],
  ])('takes %s as a no: no upgrade, and no sudo ask for jq', (_name, input) => {
    const r = run({ ...arch, interactive: true, input });
    expect(r.upgrade).toBe('0');
    expect(r.out).toContain(warning);
    expect(r.out).toContain('Skipped. Setup goes on without jq.');
    expect(r.out).not.toContain('Setup needs to install jq');
    expect(r.sudo).toEqual([]);
    expect(r.logged).toEqual(['pacman_upgrade=no']);
  });

  it.each<[string, Machine['sudo']]>([
    ['with sudo', needsPassword],
    ['without sudo', undefined],
  ])('asks root too (%s), who needs no sudo for the upgrade', (_name, sudo) => {
    const r = run({ ...arch, uid: 0, sudo, interactive: true, input: 'y\n' });
    expect(r.upgrade).toBe('1');
    expect(r.out).toContain(warning);
    expect(r.sudo).toEqual([]);
  });

  it('asks nothing and upgrades nothing without a terminal, even with a yes left in the environment', () => {
    const r = run({ ...arch, input: 'y\n', env: { NANOCLAW_PACMAN_UPGRADE: '1' } });
    expect(r.upgrade).toBe('0');
    expect(r.out).toBe('');
    expect(r.sudo).toEqual([]);
  });

  it.each<[string, Machine]>([
    ['a pacman that has synced (or has no pacman-conf to say)', { pkg: 'pacman' }],
    ['jq already there', { jq: true, pkg: 'pacman', pacmanNeverSynced: true }],
    ['apt-get', { pkg: 'apt-get' }],
    ['a user without sudo, where a yes could not run it', { pkg: 'pacman', pacmanNeverSynced: true, sudo: undefined }],
  ])('does not ask with %s', (_name, m) => {
    const r = run({ sudo: needsPassword, interactive: true, input: 'y\n', ...m });
    expect(r.upgrade).toBe('0');
    expect(r.out).not.toContain('full system upgrade');
    expect(r.logged).toEqual([]);
  });

  it("logs the answer in nanoclaw.sh's progression log, as setup:auto logs its own", () => {
    const entrypoint = fs.readFileSync(path.join(process.cwd(), 'nanoclaw.sh'), 'utf8');
    const writer = /^write_user_input\(\) \{\n[\s\S]*?\n\}\n/m.exec(entrypoint)?.[0] ?? '';
    expect(writer).not.toBe('');
    expect(entrypoint.indexOf(writer)).toBeLessThan(entrypoint.indexOf('\npacman_upgrade_preflight\n'));
    const log = path.join(dir, 'setup.log');
    const script = `set -euo pipefail\nts_utc() { echo 2026-11-17T13:46:34Z; }\nPROGRESS_LOG='${log}'\n${writer}write_user_input pacman_upgrade no`;
    const res = spawnSync('/bin/bash', ['-c', script], { encoding: 'utf8' });
    expect(res.stderr).toBe('');
    // The entry setup/logs.ts userInput() writes.
    expect(fs.readFileSync(log, 'utf8')).toBe(
      '=== [2026-11-17T13:46:34Z] user-input → pacman_upgrade ===\n  value: no\n\n',
    );
  });
});
