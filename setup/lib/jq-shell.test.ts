import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * setup/lib/jq.sh's install, run under bash with every command it calls
 * stubbed on an otherwise empty PATH. The bootstrap runs behind a spinner, so
 * it must never prompt: sudo -n only, reusing nanoclaw.sh's pre-flight answer.
 */
const LIB = path.join(process.cwd(), 'setup', 'lib', 'jq.sh');

interface Machine {
  os?: string;
  uid?: number;
  /** The package manager on PATH. */
  pkg?: string;
  jq?: boolean;
  /** Whether sudo -n works (a cached or passwordless sudo), or no sudo at all. */
  sudo?: 'cached' | 'password';
  /** The manager can't find jq until it refreshes its lists (`apt-get update`, `pacman -Sy…`). */
  staleLists?: boolean;
  /** pacman's sync databases exist, i.e. it has synced before. */
  pacmanSynced?: boolean;
  /** pacman-conf is missing, so nothing says where pacman keeps its lists. */
  noPacmanConf?: boolean;
  /** This user can't list pacman's lists: the sync folder, or the DBPath above it, is root-only. */
  pacmanLocked?: 'sync' | 'dbpath';
  /** The user said yes to the full system upgrade (nanoclaw.sh exports NANOCLAW_PACMAN_UPGRADE=1). */
  upgradeOk?: boolean;
  /** pacman's lists are gone after its first run, as if something cleared them meanwhile. */
  pacmanForgetsLists?: boolean;
  /** The user said yes to the install command (nanoclaw.sh exports NANOCLAW_PREREQ_INSTALL_OK=1). */
  installOk?: boolean;
}

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jq-install-'));
});
afterEach(() => {
  for (const locked of [path.join(dir, 'pacman'), path.join(dir, 'pacman', 'sync')]) {
    if (fs.existsSync(locked)) fs.chmodSync(locked, 0o755);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

function stubs(m: Machine): { bin: string; log: string } {
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'calls.log');
  const stub = (name: string, body: string): void => {
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  };
  stub('uname', `echo ${m.os ?? 'Linux'}`);
  stub('id', `echo ${m.uid ?? 1000}`);
  stub('env', 'exec /usr/bin/env "$@"');
  if (m.jq) stub('jq', 'exit 0');
  if (m.pkg) {
    stub(
      m.pkg,
      [
        `echo "${m.pkg} $*" >> '${log}'`,
        `case "$*" in *update*) : > '${dir}/updated'; exit 0 ;; -Sy*) : > '${dir}/updated' ;; esac`,
        m.pacmanForgetsLists ? `/bin/rm -f '${dir}/pacman/sync/core.db'` : '',
        m.staleLists ? `[ -e '${dir}/updated' ] || exit 100` : '',
        `printf '#!/bin/sh\\n' > '${bin}/jq' && /bin/chmod +x '${bin}/jq'`,
      ].join('\n'),
    );
  }
  if (m.pkg === 'pacman') {
    fs.mkdirSync(path.join(dir, 'pacman', 'sync'), { recursive: true });
    if (m.pacmanSynced) fs.writeFileSync(path.join(dir, 'pacman', 'sync', 'core.db'), '');
    if (!m.noPacmanConf) stub('pacman-conf', `[ "$1" = DBPath ] && echo '${dir}/pacman/'`);
    if (m.pacmanLocked) fs.chmodSync(path.join(dir, 'pacman', ...(m.pacmanLocked === 'sync' ? ['sync'] : [])), 0);
  }
  if (m.sudo) {
    stub(
      'sudo',
      [
        `echo "sudo $*" >> '${log}'`,
        `[ "$1" = "-n" ] || exit 2`,
        m.sudo === 'cached' ? 'shift; exec "$@"' : 'exit 1',
      ].join('\n'),
    );
  }
  return { bin, log };
}

function calls(log: string): string[] {
  return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
}

function run(m: Machine): { rc: number; log: string[] } {
  const { bin, log } = stubs(m);
  const res = spawnSync(
    '/bin/bash',
    ['-c', `set -euo pipefail; source '${LIB}'; if ensure_jq; then echo rc=0; else echo rc=1; fi`],
    {
      env: {
        PATH: bin,
        HOME: dir,
        ...(m.upgradeOk ? { NANOCLAW_PACMAN_UPGRADE: '1' } : {}),
        ...(m.installOk ? { NANOCLAW_PREREQ_INSTALL_OK: '1' } : {}),
      },
      encoding: 'utf8',
    },
  );
  expect(res.stderr).toBe('');
  const rc = Number(/rc=(\d)/.exec(res.stdout)?.[1]);
  return { rc, log: calls(log) };
}

describe('jq install (setup/lib/jq.sh)', { timeout: 20_000 }, () => {
  it('installs jq with apt-get through sudo -n, never a prompt', () => {
    const r = run({ pkg: 'apt-get', sudo: 'cached', installOk: true });
    expect(r.rc).toBe(0);
    expect(r.log).toHaveLength(2);
    expect(r.log[0]).toMatch(/^sudo -n env .*apt-get install -y -qq jq$/);
    expect(r.log[1]).toBe('apt-get install -y -qq jq');
  });

  it('refreshes empty package lists once, then retries', () => {
    const r = run({ pkg: 'apt-get', sudo: 'cached', staleLists: true, installOk: true });
    expect(r.rc).toBe(0);
    expect(r.log.filter((l) => l.startsWith('apt-get'))).toEqual([
      'apt-get install -y -qq jq',
      'apt-get update -qq',
      'apt-get install -y -qq jq',
    ]);
  });

  // A never-synced pacman has no lists, and -Sy alone would be an Arch partial upgrade.
  it('after a yes, syncs a never-synced pacman with a full -Syu, then installs jq', () => {
    const r = run({ pkg: 'pacman', sudo: 'cached', staleLists: true, upgradeOk: true });
    expect(r.rc).toBe(0);
    expect(r.log.filter((l) => l.startsWith('pacman'))).toEqual([
      'pacman -S --noconfirm --needed jq',
      'pacman -Syu --noconfirm --needed jq',
    ]);
    expect(r.log).toContain('sudo -n pacman -Syu --noconfirm --needed jq');
  });

  it('without a yes, runs nothing on a never-synced pacman', () => {
    expect(run({ pkg: 'pacman', sudo: 'cached', staleLists: true })).toEqual({ rc: 1, log: [] });
  });

  it('without a yes, never upgrades, even when the lists go before the retry', () => {
    const r = run({
      pkg: 'pacman',
      sudo: 'cached',
      staleLists: true,
      pacmanSynced: true,
      pacmanForgetsLists: true,
      installOk: true,
    });
    expect(r.rc).toBe(1);
    expect(r.log.filter((l) => l.startsWith('pacman'))).toEqual(['pacman -S --noconfirm --needed jq']);
  });

  it.each<[string, Machine]>([
    ['has synced before', { pacmanSynced: true }],
    ['has no pacman-conf to say where its lists are', { noPacmanConf: true }],
    ['synced into a sync folder this user cannot list', { pacmanSynced: true, pacmanLocked: 'sync' }],
    ['synced under a DBPath this user cannot enter', { pacmanSynced: true, pacmanLocked: 'dbpath' }],
  ])('never upgrades a pacman system that %s, even after a yes', (_name, m) => {
    const r = run({ pkg: 'pacman', sudo: 'cached', staleLists: true, upgradeOk: true, installOk: true, ...m });
    expect(r.rc).toBe(1);
    expect(r.log.filter((l) => l.startsWith('pacman'))).toEqual(['pacman -S --noconfirm --needed jq']);
  });

  // A stub can't check a manager's flags, only that setup finds it and runs it with sudo -n.
  it.each(['dnf', 'yum', 'zypper', 'pacman', 'apk'])('installs jq with %s on distros without apt', (pkg) => {
    const r = run({ pkg, sudo: 'cached', pacmanSynced: true, installOk: true });
    expect(r.rc).toBe(0);
    expect(r.log[0]).toMatch(new RegExp(`^sudo -n env .* ${pkg} .*jq$`));
  });

  it('runs the package manager directly as root', () => {
    const r = run({ uid: 0, pkg: 'apt-get', sudo: 'password', installOk: true });
    expect(r.rc).toBe(0);
    expect(r.log).toEqual(['apt-get install -y -qq jq']);
  });

  it('uses Homebrew on a Mac without jq, with no sudo, once the user said yes', () => {
    const r = run({ os: 'Darwin', pkg: 'brew', sudo: 'password', installOk: true });
    expect(r.rc).toBe(0);
    expect(r.log).toEqual(['brew install jq']);
  });

  it('runs no brew on a Mac without that yes', () => {
    const r = run({ os: 'Darwin', pkg: 'brew', sudo: 'password' });
    expect(r.rc).toBe(1);
    expect(r.log).toEqual([]);
  });

  // Linux installs need the same yes as Homebrew, even where sudo would not ask.
  it.each<[string, Machine]>([
    ['passwordless sudo', { pkg: 'apt-get', sudo: 'cached' }],
    ['root', { uid: 0, pkg: 'apt-get' }],
    ['dnf', { pkg: 'dnf', sudo: 'cached' }],
    ['a pacman that has synced', { pkg: 'pacman', sudo: 'cached', pacmanSynced: true }],
  ])('runs no package manager on Linux without that yes (%s)', (_name, m) => {
    expect(run(m)).toEqual({ rc: 1, log: [] });
  });

  it('does nothing when jq is already there', () => {
    expect(run({ jq: true, pkg: 'apt-get', sudo: 'cached' })).toEqual({ rc: 0, log: [] });
  });

  it.each<[string, Machine]>([
    ['no package manager it knows', { sudo: 'cached' }],
    ['no sudo', { pkg: 'apt-get' }],
  ])('reports jq missing with %s, running nothing', (_name, m) => {
    expect(run({ installOk: true, ...m })).toEqual({ rc: 1, log: [] });
  });

  it('gives up without prompting when sudo needs a password', () => {
    const r = run({ pkg: 'apt-get', sudo: 'password', installOk: true });
    expect(r.rc).toBe(1);
    expect(r.log.length).toBeGreaterThan(0);
    expect(r.log.every((l) => l.startsWith('sudo -n '))).toBe(true);
  });
});

// The real nanoclaw.sh and setup.sh in a copy of the repo, with Node, pnpm and Docker stubbed.
const COPIED = ['nanoclaw.sh', 'setup.sh', 'assets/setup-splash.txt'].concat(
  ['diagnostics', 'jq', 'node-version', 'sudo-preflight'].map((lib) => `setup/lib/${lib}.sh`),
);
const TOOLS = ['bash', 'cat', 'date', 'dirname', 'grep', 'head', 'mkdir', 'mktemp', 'rm', 'sed', 'sleep', 'tail'];

function bootstrap(
  m: Machine,
  host: { node?: string; docker?: boolean; brew?: boolean; photon?: boolean } = {},
): { rc: number | null; out: string; started: boolean; jqOk?: string; log: string[] } {
  const { bin, log } = stubs(m);
  for (const tool of [...TOOLS, 'tr', 'whoami']) {
    const at = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
    fs.symlinkSync(at, path.join(bin, tool));
  }
  const node = host.node ?? 'v22.23.4';
  fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh\n[ "$1" = --version ] && echo ${node}\nexit 0\n`, {
    mode: 0o755,
  });
  fs.writeFileSync(path.join(bin, 'pnpm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  if (host.docker !== false) fs.writeFileSync(path.join(bin, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  if (host.brew) fs.writeFileSync(path.join(bin, 'brew'), `#!/bin/sh\necho "brew $*" >> '${log}'\n`, { mode: 0o755 });
  // nanoclaw.sh reads the RAM size with awk from /proc/meminfo, which a Mac lacks.
  fs.writeFileSync(path.join(bin, 'awk'), '#!/bin/sh\necho 8192\n', { mode: 0o755 });
  const repo = path.join(dir, 'repo');
  for (const f of COPIED) {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.copyFileSync(path.join(process.cwd(), f), path.join(repo, f));
  }
  const res = spawnSync('/bin/bash', [path.join(repo, 'nanoclaw.sh')], {
    // An empty system dir, so the host's own Node never stands in for the stub.
    env: {
      PATH: bin,
      HOME: dir,
      NODE_SYSTEM_DIRS: path.join(dir, 'sys'),
      NANOCLAW_NO_DIAGNOSTICS: '1',
      ...(host.photon === false ? {} : { PHOTON_PROJECT_ID: 'pho_prj_test', PHOTON_API_KEY: 'pho_sk_test' }),
    },
    encoding: 'utf8',
  });
  const rawLog = path.join(repo, 'logs', 'setup-steps', '01-bootstrap.log');
  const started = fs.existsSync(rawLog);
  const raw = started ? fs.readFileSync(rawLog, 'utf8') : '';
  return { rc: res.status, out: res.stdout, started, jqOk: /^JQ_OK: (\w+)$/m.exec(raw)?.[1], log: calls(log) };
}

// On a Google Cloud VM nanoclaw.sh asks at /dev/tty, which a test can't answer.
const onGce = ['product_name', 'sys_vendor'].some((f) => {
  try {
    return /google/i.test(fs.readFileSync(`/sys/class/dmi/id/${f}`, 'utf8'));
  } catch {
    return false;
  }
});

describe.skipIf(onGce)('bootstrap (nanoclaw.sh + setup.sh)', { timeout: 30_000 }, () => {
  // Linux asks the same y/N as Homebrew, showing the exact command; without a
  // terminal to answer on that is a no, even with passwordless sudo.
  it('shows the exact apt-get command and installs nothing without a yes', () => {
    const r = bootstrap({ pkg: 'apt-get', sudo: 'cached' });
    expect(r.rc).toBe(0);
    expect(r.out).toContain('Setup can install jq with your package manager, by running:');
    expect(r.out).toContain('sudo apt-get install -y -qq jq');
    expect(r.out).toContain('Skipped. Setup goes on without jq.');
    expect(r.jqOk).toBe('false');
    expect(r.log).toEqual([]);
    expect(r.out).toMatch(/Basics ready.*\n.*Couldn't install jq\./);
  });

  it('goes on with a note after "Basics ready" when it cannot install jq', () => {
    const r = bootstrap({});
    expect(r.rc).toBe(0);
    expect(r.jqOk).toBe('false');
    expect(r.out).toMatch(/Basics ready.*\n.*Couldn't install jq\./);
  });

  // The question needs a terminal; without one, setup keeps going without jq.
  it('asks nothing and upgrades nothing on a never-synced Arch without a terminal', () => {
    const r = bootstrap({ pkg: 'pacman', sudo: 'cached', staleLists: true });
    expect(r.rc).toBe(0);
    expect(r.jqOk).toBe('false');
    expect(r.log.filter((l) => /pacman/.test(l))).toEqual([]);
    expect(r.out).not.toContain('full system upgrade');
    expect(r.out).toMatch(/Basics ready.*\n.*Couldn't install jq\./);
  });

  // Node and Docker are prerequisites: setup never downloads and runs an
  // installer script, so it stops before the bootstrap and says where to get them.
  it('stops with where to get Docker when it is missing', () => {
    const r = bootstrap({ pkg: 'apt-get', sudo: 'cached' }, { docker: false });
    expect(r.rc).toBe(1);
    expect(r.started).toBe(false);
    expect(r.out).toContain('Setup needs these installed first:');
    expect(r.out).toContain('https://docs.docker.com/get-docker/');
    expect(r.out).not.toContain('Node.js');
    expect(r.log).toEqual([]);
  });

  it('stops with where to get Node when the only one is below the minimum', () => {
    const r = bootstrap({ pkg: 'apt-get', sudo: 'cached' }, { node: 'v22.20.0' });
    expect(r.rc).toBe(1);
    expect(r.started).toBe(false);
    expect(r.out).toContain('Node.js (minimum 22.23.4 / 24.22.1 / 26.12.1): https://nodejs.org/en/download');
    expect(r.out).not.toContain('docs.docker.com');
    expect(r.log).toEqual([]);
  });

  // This template's channel is Photon, configured in .env: without it there is nothing to set up.
  it('stops before anything runs when Photon is not configured', () => {
    const r = bootstrap({ pkg: 'apt-get', sudo: 'cached' }, { photon: false });
    expect(r.rc).toBe(1);
    expect(r.started).toBe(false);
    expect(r.out).toContain('Fill in .env first');
    expect(r.out).toContain('docs/photon-setup.md');
    expect(r.log).toEqual([]);
  });

  // Homebrew installs only after an explicit yes at a terminal; without one it is a no.
  it('shows the brew command and installs nothing without a yes', () => {
    const r = bootstrap({ os: 'Darwin' }, { docker: false, brew: true });
    expect(r.rc).toBe(1);
    expect(r.started).toBe(false);
    expect(r.out).toContain('brew install --cask docker');
    expect(r.out).toContain('brew install jq');
    expect(r.out).toContain('Setup needs these installed first:');
    expect(r.log.filter((l) => l.startsWith('brew install'))).toEqual([]);
  });

  // jq is optional: declining it alone lets setup go on, and brew still never runs.
  it('asks about jq in the same brew question and goes on without it on a no', () => {
    const r = bootstrap({ os: 'Darwin' }, { brew: true });
    expect(r.out).toContain('brew install jq');
    expect(r.out).toContain('Skipped. Setup goes on without jq.');
    expect(r.out).not.toContain('Setup needs these installed first:');
    expect(r.log.filter((l) => l.startsWith('brew install'))).toEqual([]);
  });

  it('names skills in the note only as examples when more skills run jq', () => {
    const note = /Couldn't install jq\..*/.exec(bootstrap({}).out)?.[0] ?? '';
    const users = skillsRunningJq();
    const named = users.filter((skill) => new RegExp(`\\b${skill.replace(/^add-/, '')}\\b`, 'i').test(note));
    expect(named.length).toBeGreaterThan(0);
    expect(named.length === users.length || /\bincluding\b/.test(note), `${note}\njq skills: ${users}`).toBe(true);
  });
});

/** Skills whose host-side steps or scripts call jq; the container's own skills and payload code don't count. */
function skillsRunningJq(): string[] {
  const root = path.join(process.cwd(), '.claude', 'skills');
  // jq at a line or pipe start, before a flag, a quote or a bare filter like `length`.
  const callsJq = /(^\s*|[|;&(]\s*)jq\s+[-'".\w$]/m;
  return fs
    .readdirSync(root)
    .filter((skill) => fs.statSync(path.join(root, skill)).isDirectory())
    .filter((skill) =>
      (fs.readdirSync(path.join(root, skill), { recursive: true }) as string[]).some((file) => {
        const full = path.join(root, skill, file);
        if (!/\.(md|sh)$/.test(file) || /^(container-skills|payload)\//.test(file)) return false;
        return fs.statSync(full).isFile() && callsJq.test(fs.readFileSync(full, 'utf8'));
      }),
    );
}
