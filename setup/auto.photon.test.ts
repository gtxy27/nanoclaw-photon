import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

/**
 * This template ships the Photon 2.0 channel preinstalled. One wizard process
 * per case, from the channel step to the closing note.
 */
const fixture = vi.hoisted(() => ({
  note: vi.fn(),
  select: vi.fn(),
  offerPortalReminder: vi.fn(),
  warn: vi.fn(),
  done: () => {},
}));
vi.mock('../src/community-portal/slack-job.js', async (original) => ({
  ...(await original<typeof import('../src/community-portal/slack-job.js')>()),
  withSetupLock: (run: () => Promise<void>) => run(),
  launchSlackJob: async () => {},
  readSlackJob: async () => null,
}));
vi.mock('./portal.js', () => ({
  portalEnabled: () => true,
  offerPortalReminder: fixture.offerPortalReminder,
  runImagePortal: vi.fn(),
}));
vi.mock('./lib/bright-select.js', () => ({ brightSelect: fixture.select }));
vi.mock('./lib/setup-config-parse.js', async (original) => ({
  ...(await original<typeof import('./lib/setup-config-parse.js')>()),
  parseFlags: () => ({ help: false, errors: [], values: {} }),
}));
vi.mock('./logs.js', () => ({ reset: vi.fn(), userInput: vi.fn(), complete: vi.fn() }));
vi.mock('./lib/diagnostics.js', () => ({ emit: vi.fn() }));
vi.mock('./lib/theme.js', async (original) => ({
  ...(await original<typeof import('./lib/theme.js')>()),
  note: fixture.note,
}));
vi.mock('./lib/runner.js', async (original) => ({
  ...(await original<typeof import('./lib/runner.js')>()),
  runQuietStep: async () => ({ ok: true, terminal: { fields: { STATUS: 'success' } } }),
}));
vi.mock('@clack/prompts', () => ({
  intro: vi.fn(),
  cancel: vi.fn(),
  outro: () => fixture.done(),
  isCancel: (value: unknown) => typeof value === 'symbol',
  log: { message: vi.fn(), error: vi.fn(), warn: fixture.warn, info: vi.fn() },
}));

let root: string;
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wizard-photon-'));
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  vi.stubEnv('NANOCLAW_REEXEC_SG', '1');
  vi.stubEnv('NANOCLAW_BOOTSTRAPPED', '1');
  vi.stubEnv('NANOCLAW_AGENT_PROVIDER', 'claude');
  vi.stubEnv('NANOCLAW_TEMPLATE_PATH', '');
  vi.stubEnv('NANOCLAW_SKIP', 'environment,container,gateway,auth,mounts,service,cli-agent,timezone');
  // Only the checkout's .env decides, whatever the test host exports.
  vi.stubEnv('PHOTON_PROJECT_ID', '');
  vi.stubEnv('PHOTON_API_KEY', '');
  vi.stubEnv('SLACK_BOT_TOKEN', '');
  fixture.select.mockResolvedValue('skip');
  fixture.offerPortalReminder.mockResolvedValue(false);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

async function runWizardToOutro(): Promise<void> {
  const finished = new Promise<void>((resolve) => (fixture.done = resolve));
  // The wizard runs at module load, so each case imports it afresh.
  await import('./auto.js');
  await finished;
}

it('skips the channel chooser and the Slack perk offer when .env holds Photon 2.0 credentials', async () => {
  fs.writeFileSync(path.join(root, '.env'), 'PHOTON_PROJECT_ID=pho_prj_test\nPHOTON_API_KEY=pho_sk_test\n');
  await runWizardToOutro();
  expect(fixture.select).not.toHaveBeenCalled();
  expect(fixture.offerPortalReminder).not.toHaveBeenCalledWith('slack', expect.anything());
  expect(fixture.note).toHaveBeenCalledWith(expect.stringContaining('PHOTON_ALLOWED_USERS'), 'Go say hi');
});

// Upstream's chooser copies adapters from nanocoai's `channels` branch: this
// template says to fill in .env instead of offering it.
it('says to fill in .env, and offers no channel chooser or Slack perk, when Photon is not configured', async () => {
  await runWizardToOutro();
  expect(fixture.select).not.toHaveBeenCalled();
  expect(fixture.offerPortalReminder).not.toHaveBeenCalledWith('slack', expect.anything());
  expect(fixture.warn).toHaveBeenCalledWith(expect.stringContaining('docs/photon-setup.md'));
  expect(fixture.note).not.toHaveBeenCalledWith(expect.anything(), 'Go say hi');
});
