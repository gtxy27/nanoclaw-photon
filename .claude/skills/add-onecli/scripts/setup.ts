/**
 * Step: onecli — Install + configure the OneCLI gateway and CLI.
 *
 * Two modes:
 *   (default) start the pinned OneCLI gateway stack, install the pinned CLI,
 *             configure api-host, write .env. Nothing is piped into a shell:
 *             the images are pinned by digest and the CLI archive is checked
 *             against its pinned SHA-256.
 *   --reuse   skip the install; reuse the onecli instance already running
 *             on the host. Required for users who have other apps bound to
 *             an existing gateway, since reinstalling rebinds the listener
 *             and breaks those consumers.
 *
 * Emits ONECLI_URL and polls /health so downstream steps (auth, service)
 * get a ready gateway.
 */
import { execFileSync, execSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

import { log } from '../../../../src/log.js';
import { isWSL } from '../../../../setup/platform.js';
import { emitStatus } from '../../../../setup/status.js';
import { defaultPaths, envValue, REFUSED_HINT, rotateDefaultPassword, seedPassword } from './postgres-password.js';
import { login } from './secret-input.js';

const LOCAL_BIN = path.join(os.homedir(), '.local', 'bin');

function childEnv(): NodeJS.ProcessEnv {
  const parts = [LOCAL_BIN];
  if (process.env.PATH) parts.push(process.env.PATH);
  return { ...process.env, PATH: parts.join(path.delimiter) };
}

function onecliVersion(exec: typeof execFileSync = execFileSync): string | null {
  try {
    return exec('onecli', ['version'], {
      encoding: 'utf-8',
      env: childEnv(),
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

/**
 * Point a freshly installed CLI at `url`, then confirm it runs. The order
 * matters: until api-host is set, `onecli version` asks OneCLI's cloud API
 * (api.onecli.sh) for its server version.
 */
export function configureCli(url: string, exec: typeof execFileSync = execFileSync): boolean {
  try {
    exec('onecli', ['config', 'set', 'api-host', url], { stdio: 'ignore', env: childEnv() });
  } catch (err) {
    log.warn('onecli config set api-host failed', { err });
  }
  return !!onecliVersion(exec);
}

/**
 * Ask the installed onecli CLI for its configured api-host. Returns null if
 * onecli isn't on PATH, errors, or has no api-host configured.
 *
 * Tolerates both JSON output (onecli 1.3+) and older raw-text output.
 */
export function getOnecliApiHost(): string | null {
  try {
    const out = execFileSync('onecli', ['config', 'get', 'api-host'], {
      encoding: 'utf-8',
      env: childEnv(),
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    try {
      const parsed = JSON.parse(out) as { data?: unknown; value?: unknown };
      const val = parsed.data ?? parsed.value;
      if (typeof val === 'string' && val.trim()) return val.trim();
    } catch {
      // not JSON — fall through to URL extraction
    }
    return extractUrlFromOutput(out);
  } catch {
    return null;
  }
}

function extractUrlFromOutput(output: string): string | null {
  const match = output.match(/https?:\/\/[\w.\-]+(?::\d+)?/);
  return match ? match[0] : null;
}

function ensureShellProfilePath(): void {
  const home = os.homedir();
  const line = 'export PATH="$HOME/.local/bin:$PATH"';
  for (const profile of [path.join(home, '.bashrc'), path.join(home, '.zshrc')]) {
    try {
      const content = fs.existsSync(profile) ? fs.readFileSync(profile, 'utf-8') : '';
      if (!content.includes('.local/bin')) {
        fs.appendFileSync(profile, `\n${line}\n`);
        log.info('Added ~/.local/bin to PATH in shell profile', { profile });
      }
    } catch (err) {
      log.warn('Could not update shell profile', { profile, err });
    }
  }
}

export function withEnvVar(content: string, name: string, value: string): string {
  const re = new RegExp(`^${name}=.*$`, 'm');
  if (re.test(content)) {
    return content.replace(re, `${name}=${value}`);
  }
  return content.trimEnd() + (content ? '\n' : '') + `${name}=${value}\n`;
}

function writeEnvVar(name: string, value: string, envFile = path.join(process.cwd(), '.env')): void {
  const content = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf-8') : '';
  fs.writeFileSync(envFile, withEnvVar(content, name, value));
}

/**
 * True for hosts reachable without an outbound proxy: loopback, docker bridge
 * and RFC 1918 ranges, link-local, CGNAT (tailnets), single-label names and
 * .local names. IP ranges only match IPv4 literals, not hostnames.
 */
export function isLocalHost(host: string): boolean {
  if (net.isIPv4(host)) {
    return /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(
      host,
    );
  }
  return (
    host === 'localhost' ||
    host === 'host.docker.internal' ||
    host === '::1' ||
    host.endsWith('.local') ||
    (!host.includes('.') && !host.includes(':'))
  );
}

/**
 * Adds the gateway host to NO_PROXY in .env content when it is local or
 * private, so a host behind an outbound proxy still reaches a gateway bound
 * to the docker bridge. A remote gateway keeps going through the proxy.
 */
export function withGatewayNoProxy(content: string, gatewayUrl: string): string {
  let host: string;
  try {
    host = new URL(gatewayUrl).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return content;
  }
  if (!host || !isLocalHost(host)) return content;
  const rawCurrent = content.match(/^NO_PROXY=(.*)$/m)?.[1]?.trim() ?? '';
  const current = /^(['"])(.*)\1$/.exec(rawCurrent)?.[2] ?? rawCurrent;
  const entries = current
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.includes(host)) return content;
  return withEnvVar(content, 'NO_PROXY', [...entries, host].join(','));
}

function writeEnvOnecliUrl(url: string): void {
  writeEnvVar('ONECLI_URL', url);
  const envFile = path.join(process.cwd(), '.env');
  const content = fs.readFileSync(envFile, 'utf-8');
  const next = withGatewayNoProxy(content, url);
  if (next !== content) fs.writeFileSync(envFile, next);
}

// The SANCTIONED gateway version: fresh installs pin to it. Upgrading an
// existing gateway is NOT done here — the gateway is a separate out-of-band
// component, and the migrator is the user's coding agent following
// docs/onecli-upgrades.md during /update-nanoclaw. The pin lives in
// versions.json ("onecli-gateway") so that flow can diff it across updates and
// route the agent to the doc; bump it there deliberately on a new release.
const SKILL_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const pins = JSON.parse(fs.readFileSync(path.join(SKILL_DIR, 'versions.json'), 'utf8')) as Record<string, string>;
const ONECLI_GATEWAY_VERSION = pins['onecli-gateway'];
// The CLI binary follows the same convention: installed at its pin
// ("onecli-cli" in versions.json), never at whatever "latest" means today,
// and only when the download matches its pinned "onecli-cli-sha256-<os>-<arch>".
const ONECLI_CLI_VERSION = pins['onecli-cli'];
const ONECLI_CLI_REPO = 'onecli/onecli-cli';
// The gateway stack setup starts: both images pinned by digest, the onecli
// one at ONECLI_GATEWAY_VERSION.
const GATEWAY_COMPOSE = path.join(SKILL_DIR, 'assets', 'docker-compose.yml');

// Remove containers in the "onecli" compose project whose service name isn't
// in the v2 set. Pre-v2 OneCLI used service "app" (container onecli-app-1);
// v2 uses "onecli". Compose flags the old container as an orphan but won't
// stop it without --remove-orphans, leaving port 10254 bound and crashing
// the new bring-up. Filed upstream; this is the downstream workaround.
function removeLegacyOnecliContainers(): string {
  const out: string[] = [];
  let list = '';
  try {
    list = execSync(
      `docker ps -a --filter "label=com.docker.compose.project=onecli" --format '{{.Names}}|{{.Label "com.docker.compose.service"}}'`,
      { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
  } catch {
    return '';
  }
  if (!list) return '';
  const v2Services = new Set(['onecli', 'postgres']);
  for (const line of list.split('\n')) {
    const [name, service] = line.split('|');
    if (!name || !service || v2Services.has(service)) continue;
    out.push(`Removing legacy OneCLI container: ${name} (service=${service})`);
    try {
      execSync(`docker rm -f ${JSON.stringify(name)}`, {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      out.push(`  rm failed (continuing): ${(err as Error).message}`);
    }
  }
  return out.join('\n');
}

export function withLinuxHostGateway(compose: string, platform = process.platform): string {
  if (platform !== 'linux' || compose.includes('host.docker.internal:host-gateway')) {
    return compose;
  }
  const marker = '    container_name: onecli\n';
  if (!compose.includes(marker)) {
    throw new Error('OneCLI compose file has no onecli service marker');
  }
  return compose.replace(marker, `${marker}    extra_hosts:\n      - "host.docker.internal:host-gateway"\n`);
}

/**
 * The host address the gateway ports publish on, chosen as OneCLI's installer
 * chooses it: Docker Desktop and WSL route loopback into their VM, and
 * bare-metal Linux uses the docker0 bridge address, which agent containers
 * can reach. Never 0.0.0.0. Null when it cannot be told.
 */
function detectBindHost(): string | null {
  if (process.platform === 'darwin' || isWSL()) return '127.0.0.1';
  try {
    const out = execFileSync('ip', ['-4', 'addr', 'show', 'docker0'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return /inet (\d+\.\d+\.\d+\.\d+)\//.exec(out)?.[1] ?? null;
  } catch {
    return null;
  }
}

/**
 * Starts the pinned gateway stack and returns its URL. These are the steps
 * OneCLI's installer (onecli.sh/install) runs for a 1.x gateway, done here so
 * that setup downloads no script and runs only the images named in
 * assets/docker-compose.yml.
 */
function startGateway(): string {
  const { envFile, composeFile } = defaultPaths();
  const dir = path.dirname(composeFile);
  const saved = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';
  // What compose will use: the shell first, then ~/.onecli/.env.
  const setting = (name: string): string | undefined => process.env[name]?.trim() || envValue(saved, name);
  const bindHost = setting('ONECLI_BIND_HOST') || detectBindHost();
  if (!bindHost) {
    throw new Error(
      'Could not determine a bind address for OneCLI. Set ONECLI_BIND_HOST to the Docker bridge address and run setup again.',
    );
  }

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(composeFile, withLinuxHostGateway(fs.readFileSync(GATEWAY_COMPOSE, 'utf8')));
  // ~/.onecli/.env is the record: a later bare `docker compose up` must reproduce this install.
  writeEnvVar('ONECLI_VERSION', ONECLI_GATEWAY_VERSION, envFile);
  writeEnvVar('ONECLI_BIND_HOST', bindHost, envFile);
  for (const name of ['ONECLI_APP_PORT', 'ONECLI_GATEWAY_PORT']) {
    const exported = process.env[name]?.trim();
    if (exported && !envValue(saved, name)) writeEnvVar(name, exported, envFile);
  }
  fs.chmodSync(envFile, 0o600);

  const docker = (args: string[]): string =>
    execFileSync('docker', args, { cwd: dir, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
  const compose = ['compose', '-p', 'onecli', '-f', composeFile];
  // Containers from an earlier stack still hold the ports; retire them first.
  if (docker(['ps', '-aq', '--filter', 'label=com.docker.compose.project=onecli']).trim()) {
    docker([...compose, 'down', '--remove-orphans']);
  }
  docker([...compose, 'pull']);
  docker([...compose, 'up', '-d', '--wait']);
  return `http://${bindHost}:${setting('ONECLI_APP_PORT') || '10254'}`;
}

/** Installs the gateway and the CLI. Returns the gateway URL, or null once it has logged why it failed. */
function installOnecli(): string | null {
  const cleanup = removeLegacyOnecliContainers();
  if (cleanup) log.info(cleanup);
  // The compose calls below must use the password in ~/.onecli/.env; an exported one wins in compose.
  delete process.env.POSTGRES_PASSWORD;
  try {
    if (seedPassword()) log.info('Generated a OneCLI database password in ~/.onecli/.env');
  } catch (err) {
    log.error('Could not write the OneCLI database password', { err });
    return null;
  }

  let url: string;
  try {
    url = startGateway();
  } catch (err) {
    log.error('OneCLI gateway install failed', { err });
    return null;
  }

  const cli = installOnecliCliDirect();
  if (!cli.ok) {
    log.error('OneCLI CLI install failed', { output: cli.stdout });
    return null;
  }
  log.info('Installed the OneCLI CLI', { output: cli.stdout });
  return url;
}

/**
 * Moves a local OneCLI database off the compose default password. A refusal
 * changed nothing and comes back as a hint; a failure fails the step.
 */
function securePostgres(): { restarted?: boolean; hint?: string; error?: string } {
  try {
    const result = rotateDefaultPassword();
    if (result.status === 'rotated') {
      log.info('Moved the OneCLI database to its own password');
      return { restarted: true };
    }
    if (result.status === 'stopped') {
      return {
        hint: "OneCLI's database is stopped, so its password was not checked. Start OneCLI and run setup again.",
      };
    }
    if (result.status !== 'refused') return {};
    log.warn('OneCLI database still uses the compose default password', { reason: result.detail });
    return { hint: `OneCLI's database still uses the default password: ${result.detail}. ${REFUSED_HINT}` };
  } catch (err) {
    log.error('OneCLI database password change failed', { err });
    return { error: (err as Error).message };
  }
}

function postgresFailed(error: string): never {
  emitStatus('ONECLI', {
    INSTALLED: true,
    STATUS: 'failed',
    ERROR: 'postgres_password_failed',
    HINT: error,
    LOG: 'logs/setup.log',
  });
  process.exit(1);
}

/** Throws unless `file` is byte for byte the pinned download. */
export function verifySha256(file: string, expected: string): void {
  const actual = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (actual !== expected) {
    throw new Error(`SHA-256 mismatch for ${path.basename(file)}: expected ${expected}, got ${actual}`);
  }
}

/**
 * Install the OneCLI CLI at the sanctioned pin by downloading the release
 * archive straight from GitHub and checking it against the pinned SHA-256
 * before anything in it is unpacked. Deliberately no "latest" resolution —
 * the upstream installer script always chases the newest release, which would
 * drift from the pin. PATH setup is not lost by skipping it:
 * ensureShellProfilePath() in run() covers it.
 */
function installOnecliCliDirect(): { stdout: string; ok: boolean } {
  const lines: string[] = [];
  const append = (s: string): void => {
    lines.push(s);
  };

  const osName = process.platform === 'darwin' ? 'darwin' : process.platform === 'linux' ? 'linux' : null;
  if (!osName) {
    append(`Unsupported platform: ${process.platform}`);
    return { stdout: lines.join('\n'), ok: false };
  }
  const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : null;
  if (!arch) {
    append(`Unsupported arch: ${process.arch}`);
    return { stdout: lines.join('\n'), ok: false };
  }
  const sha256 = pins[`onecli-cli-sha256-${osName}-${arch}`];
  if (!sha256) {
    append(`No pinned SHA-256 for the ${osName}/${arch} CLI in versions.json`);
    return { stdout: lines.join('\n'), ok: false };
  }

  const version = ONECLI_CLI_VERSION;
  const archive = `onecli_${version}_${osName}_${arch}.tar.gz`;
  const url = `https://github.com/${ONECLI_CLI_REPO}/releases/download/v${version}/${archive}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecli-'));
  const archivePath = path.join(tmpDir, archive);

  try {
    append(`Downloading ${url}`);
    execSync(`curl -fsSL -o ${JSON.stringify(archivePath)} ${JSON.stringify(url)}`, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    verifySha256(archivePath, sha256);
    append(`SHA-256 matches the pinned ${sha256}.`);
    execSync(`tar -xzf ${JSON.stringify(archivePath)} -C ${JSON.stringify(tmpDir)}`, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let installDir = '/usr/local/bin';
    try {
      fs.accessSync(installDir, fs.constants.W_OK);
    } catch {
      installDir = LOCAL_BIN;
      fs.mkdirSync(installDir, { recursive: true });
    }
    const binSrc = path.join(tmpDir, 'onecli');
    const binDest = path.join(installDir, 'onecli');
    fs.copyFileSync(binSrc, binDest);
    fs.chmodSync(binDest, 0o755);
    append(`onecli ${version} installed to ${binDest}.`);
    return { stdout: lines.join('\n'), ok: true };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    append(`Direct install failed: ${e.stderr ?? e.message ?? String(err)}`);
    return { stdout: lines.join('\n'), ok: false };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * /v1 API compatibility check. @onecli-sh/sdk 2.x requires the server's /v1
 * API; servers older than the cutover answer 404 on every SDK call (permanent,
 * but presents as transient per-spawn failures). This is detect-only — setup
 * does not migrate the gateway. The upgrade is an out-of-band action on a
 * separate component that the agent runs via docs/onecli-upgrades.md during
 * /update-nanoclaw, so this step only surfaces the condition and points there.
 */
export async function verifyGatewayV1(url: string, deadline: number, fetchImpl: typeof fetch = fetch) {
  return pollGatewayHealth(`${url}/v1/health`, deadline, fetchImpl);
}

async function pollGatewayHealth(
  url: string,
  deadline: number,
  fetchImpl: typeof fetch,
): Promise<'ok' | 'incompatible' | 'unreachable'> {
  let result: 'incompatible' | 'unreachable' = 'unreachable';
  for (;;) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return result;
    try {
      const res = await fetchImpl(url, {
        signal: AbortSignal.timeout(Math.min(5000, remainingMs)),
      });
      // Probes need only the status; release the body before the next attempt.
      void res.body?.cancel().catch(() => {});
      if (res.ok) return 'ok';
      result = 'incompatible';
    } catch {
      // A failed retry must not discard an earlier HTTP response.
    }
    const delayMs = Math.min(1000, deadline - Date.now());
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}

/**
 * Detect-and-warn helper: returns a status HINT (and logs) when the gateway is
 * pre-/v1, else null. Never fails the step or auto-upgrades — the agent owns
 * the upgrade via docs/onecli-upgrades.md.
 */
function gatewayV1Hint(result: 'ok' | 'incompatible' | 'unreachable'): string | null {
  if (result !== 'incompatible') return null;
  log.warn('OneCLI gateway lacks the /v1 API @onecli-sh/sdk 2.x requires', {
    pin: ONECLI_GATEWAY_VERSION,
  });
  return 'OneCLI gateway lacks the /v1 API @onecli-sh/sdk 2.x requires — upgrade it: docs/onecli-upgrades.md';
}

export function gatewayReadinessError(result: 'ok' | 'incompatible' | 'unreachable'): string | null {
  if (result === 'ok') return null;
  return result === 'incompatible'
    ? 'OneCLI gateway lacks the /v1 API required by the installed SDK'
    : 'OneCLI gateway /v1 API is unreachable';
}

export async function pollHealth(url: string, deadline: number, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  // `/api/health` matches the path probe.sh uses — keep them aligned.
  return (await pollGatewayHealth(`${url}/api/health`, deadline, fetchImpl)) === 'ok';
}

export async function pollGatewayReadiness(url: string, timeoutMs: number, fetchImpl: typeof fetch = fetch) {
  const deadline = Date.now() + timeoutMs;
  // Run together: an auth-gated /api/health must not consume /v1's whole budget.
  const [healthy, v1Status] = await Promise.all([
    pollHealth(url, deadline, fetchImpl),
    verifyGatewayV1(url, deadline, fetchImpl),
  ]);
  return { healthy, v1Status };
}

export async function run(args: string[]): Promise<void> {
  const requestedRemote = process.env.NANOCLAW_ONECLI_API_HOST?.trim();
  if (requestedRemote && !args.includes('--remote-url')) args = [...args, '--remote-url', requestedRemote];
  const reuse = args.includes('--reuse') || (!requestedRemote && !!onecliVersion() && !!getOnecliApiHost());
  const remoteUrlIdx = args.indexOf('--remote-url');
  const remoteUrl = remoteUrlIdx !== -1 ? args[remoteUrlIdx + 1] : null;
  ensureShellProfilePath();

  if (remoteUrl) {
    // Remote-mode: install only the CLI, point it at the remote gateway, and
    // record the URL in .env. No local gateway is started.
    log.info('Installing OneCLI CLI for remote gateway', { remoteUrl });
    const res = installOnecliCliDirect();
    if (res.ok) log.info('Installed the OneCLI CLI', { output: res.stdout });
    else log.error('OneCLI CLI install failed', { output: res.stdout });
    if (!res.ok || !configureCli(remoteUrl)) {
      emitStatus('ONECLI', {
        INSTALLED: false,
        STATUS: 'failed',
        ERROR: 'cli_install_failed',
        HINT: 'CLI binary install failed. Make sure curl is installed and ~/.local/bin is writable; logs/setup.log has the reason.',
        LOG: 'logs/setup.log',
      });
      process.exit(1);
    }
    writeEnvOnecliUrl(remoteUrl);
    log.info('Wrote ONECLI_URL to .env', { url: remoteUrl });
    const remoteToken = process.env.NANOCLAW_ONECLI_API_TOKEN?.trim();
    if (remoteToken) {
      // Two auth surfaces: `onecli auth login` persists the key for CLI
      // calls during setup itself (e.g. detecting an existing Anthropic
      // secret via `onecli secrets list`), and ONECLI_API_KEY in .env is
      // read by the runtime SDK at request time. Both are needed.
      try {
        login(remoteToken, childEnv());
      } catch (err) {
        log.warn('onecli auth login failed', { err });
      }
      writeEnvVar('ONECLI_API_KEY', remoteToken);
      log.info('Wrote ONECLI_API_KEY to .env');
    }
    const { healthy, v1Status } = await pollGatewayReadiness(remoteUrl, 5000);
    const v1Hint = gatewayV1Hint(v1Status);
    const readinessError = gatewayReadinessError(v1Status);
    emitStatus('ONECLI', {
      INSTALLED: true,
      REMOTE: true,
      ONECLI_URL: remoteUrl,
      HEALTHY: healthy,
      STATUS: readinessError ? 'failed' : 'success',
      ...(readinessError ? { ERROR: 'gateway_not_ready', HINT: readinessError } : {}),
      ...(v1Hint ? { GATEWAY_HINT: v1Hint } : {}),
      LOG: 'logs/setup.log',
    });
    if (readinessError) throw new Error(readinessError);
    return;
  }

  if (reuse) {
    // Reuse-mode: don't reinstall or rebind the running gateway. Verify it
    // exists, read its api-host, write ONECLI_URL to .env, and move a local
    // database off the default password (a one-time restart).
    const version = onecliVersion();
    if (!version) {
      emitStatus('ONECLI', {
        INSTALLED: false,
        STATUS: 'failed',
        ERROR: 'onecli_not_found_for_reuse',
        HINT: 'onecli not on PATH. Re-run setup and choose "install fresh".',
        LOG: 'logs/setup.log',
      });
      process.exit(1);
    }
    const url = getOnecliApiHost();
    if (!url) {
      emitStatus('ONECLI', {
        INSTALLED: true,
        STATUS: 'failed',
        ERROR: 'onecli_api_host_not_configured',
        HINT: 'Existing onecli has no api-host set. Run `onecli config set api-host <url>` or re-run setup with install-fresh.',
        LOG: 'logs/setup.log',
      });
      process.exit(1);
    }
    writeEnvOnecliUrl(url);
    log.info('Reusing existing OneCLI', { url });
    const pg = securePostgres();
    if (pg.error) postgresFailed(pg.error);
    const { healthy, v1Status } = await pollGatewayReadiness(url, pg.restarted ? 60000 : 5000);
    const v1Hint = gatewayV1Hint(v1Status);
    const readinessError = gatewayReadinessError(v1Status);
    emitStatus('ONECLI', {
      INSTALLED: true,
      REUSED: true,
      ONECLI_URL: url,
      HEALTHY: healthy,
      STATUS: readinessError ? 'failed' : 'success',
      ...(readinessError ? { ERROR: 'gateway_not_ready', HINT: readinessError } : {}),
      ...(v1Hint ? { GATEWAY_HINT: v1Hint } : {}),
      ...(pg.hint ? { POSTGRES_HINT: pg.hint } : {}),
      LOG: 'logs/setup.log',
    });
    if (readinessError) throw new Error(readinessError);
    return;
  }

  log.info('Installing OneCLI gateway and CLI');
  const url = installOnecli();
  if (!url) {
    emitStatus('ONECLI', {
      INSTALLED: false,
      STATUS: 'failed',
      ERROR: 'install_failed',
      HINT: 'See logs/setup.log for the reason. The gateway needs Docker with Compose running.',
      LOG: 'logs/setup.log',
    });
    process.exit(1);
  }
  if (!configureCli(url)) {
    emitStatus('ONECLI', {
      INSTALLED: false,
      STATUS: 'failed',
      ERROR: 'onecli_not_on_path_after_install',
      HINT: 'Open a new shell or run `export PATH="$HOME/.local/bin:$PATH"` and retry.',
      LOG: 'logs/setup.log',
    });
    process.exit(1);
  }

  const pg = securePostgres();
  if (pg.error) postgresFailed(pg.error);

  writeEnvOnecliUrl(url);
  log.info('Wrote ONECLI_URL to .env', { url });

  const { healthy, v1Status } = await pollGatewayReadiness(url, pg.restarted ? 60000 : 15000);
  const v1Hint = gatewayV1Hint(v1Status);
  const readinessError = gatewayReadinessError(v1Status);

  emitStatus('ONECLI', {
    INSTALLED: true,
    ONECLI_URL: url,
    HEALTHY: healthy,
    STATUS: readinessError ? 'failed' : 'success',
    ...(readinessError ? { ERROR: 'gateway_not_ready', HINT: readinessError } : {}),
    ...(v1Hint ? { GATEWAY_HINT: v1Hint } : {}),
    ...(pg.hint ? { POSTGRES_HINT: pg.hint } : {}),
    ...(healthy
      ? {}
      : {
          HEALTH_HINT:
            'Health poll returned non-ok within 15s — likely auth-gated. Proceed to the auth step; it will surface a real outage.',
        }),
    LOG: 'logs/setup.log',
  });
  if (readinessError) throw new Error(readinessError);
}

if (
  process.argv[1] &&
  fs.existsSync(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href
) {
  void run(process.argv.slice(2)).catch((err) => {
    log.error('OneCLI setup failed', { err });
    // The shared logger handles unhandled rejections without failing the process.
    process.exitCode = 1;
  });
}
