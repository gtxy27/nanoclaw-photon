import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Setup never downloads a script and runs it: `curl … | sh` executes whatever
// the server sends that day, unpinned and unchecked. Docker, Node, Homebrew and
// Claude Code are prerequisites setup checks for; OneCLI runs from images
// pinned by digest and a CLI archive checked against its pinned SHA-256
// (.claude/skills/add-onecli/scripts/pinned-install.test.ts).
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scriptsIn = (dir: string): string[] =>
  readdirSync(path.join(root, dir))
    .filter((f) => (f.endsWith('.sh') || f.endsWith('.ts')) && !f.endsWith('.test.ts'))
    .map((f) => path.join(dir, f));
// Everything `bash nanoclaw.sh` can reach on a default install, plus the
// other gateway's scripts.
const files = [
  'nanoclaw.sh',
  'setup.sh',
  ...scriptsIn('setup'),
  ...scriptsIn('setup/lib'),
  ...scriptsIn('.claude/skills/add-onecli/scripts'),
  ...scriptsIn('.claude/skills/add-iron-proxy/scripts'),
];
// The images setup builds: the agent image and Iron Proxy's managed proxy.
const DOCKERFILES = ['container/Dockerfile', '.claude/skills/add-iron-proxy/assets/managed-proxy.Dockerfile'];

const SHELL = String.raw`(?:\S*/)?(?:ba|z|da)?sh\b`;
// `curl … | sh`, also behind sudo, and `sh -c "$(curl …)"`.
const PIPED = new RegExp(String.raw`\b(?:curl|wget)\b[^|\n]*\|\s*(?:sudo\s+(?:-\S+\s+)*)?${SHELL}`);
const SUBSTITUTED = new RegExp(String.raw`${SHELL}\s+-c\s+["']?\$\((?:curl|wget)\b`);

function remoteScripts(text: string, label: string): string[] {
  const found: string[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const start = i;
    let code = lines[i].trim();
    while (code.endsWith('\\') && i + 1 < lines.length) code = `${code.slice(0, -1)} ${lines[++i].trim()}`;
    if (code.startsWith('#') || code.startsWith('//') || code.startsWith('*')) continue;
    if (PIPED.test(code) || SUBSTITUTED.test(code)) found.push(`${label}:${start + 1}: ${code}`);
  }
  return found;
}

describe('setup installers', () => {
  it('recognizes a downloaded script being run', () => {
    const samples = [
      'curl -fsSL https://get.docker.com | /bin/sh',
      'curl -fsSL "https://deb.nodesource.com/setup_22.x" | sudo -E /bin/bash -',
      'curl -fsSL https://claude.ai/install.sh | bash',
      "export V=1 && curl --proto '=https' -fsSL https://onecli.sh/install | /bin/sh",
      'curl -fsSL https://example.com/install \\\n  | sh',
      '/bin/bash -c \\\n  "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)" \\\n  || true',
      'echo "  curl -fsSL https://claude.ai/install.sh | bash" >&2',
    ];
    for (const sample of samples) expect(remoteScripts(sample, 'sample'), sample).toHaveLength(1);
  });

  it('leaves downloads that are not run alone', () => {
    const samples = [
      'V=$(curl -fsS --max-time 10 "$GW/api/health" | jq -r .version)',
      'curl -fLsS -o "${TARBALL}" "${URL}"',
      'actual_sha=$(curl -fsSL "$URL" | sha256sum | cut -d" " -f1)',
      '# curl -fsSL https://example.com/install | sh',
    ];
    for (const sample of samples) expect(remoteScripts(sample, 'sample'), sample).toEqual([]);
  });

  it('never run a downloaded script, nor tell the user to', () => {
    const offenders = files.flatMap((file) => remoteScripts(readFileSync(path.join(root, file), 'utf-8'), file));
    expect(offenders).toEqual([]);
  });

  // A tag can be re-pushed; a digest cannot. Every image setup builds starts
  // from a base pinned by digest (`image:tag@sha256:…`); `FROM <stage>` reuses
  // an earlier stage of the same file and pulls nothing.
  it('build only from base images pinned by digest', () => {
    const offenders = DOCKERFILES.flatMap((file) => {
      const stages = new Set<string>();
      return readFileSync(path.join(root, file), 'utf-8')
        .split('\n')
        .flatMap((line, i) => {
          const m = /^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
          if (!m) return [];
          if (m[2]) stages.add(m[2].toLowerCase());
          return stages.has(m[1].toLowerCase()) || /@sha256:[0-9a-f]{64}$/.test(m[1]) ? [] : [`${file}:${i + 1}: ${line.trim()}`];
        });
    });
    expect(offenders).toEqual([]);
  });
});
