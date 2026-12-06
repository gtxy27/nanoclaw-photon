#!/usr/bin/env tsx
/**
 * Photon 2.0 setup & wiring helper for NanoClaw (/add-photon).
 *
 * Subcommands:
 *   pnpm exec tsx scripts/photon-v2-setup.ts verify
 *     Validates PHOTON_PROJECT_ID and PHOTON_API_KEY against Photon 2.0
 *     (Photon-Version: 2026-07-01), prints active channels/lines and shared
 *     iMessage opt-in state, and warns on legacy 1.0 PHOTON_PROJECT_SECRET.
 *
 *   pnpm exec tsx scripts/photon-v2-setup.ts wire [--allow +14155550100,...] [--folder main] [--agent-name NanoClaw]
 *     Idempotently wires PHOTON_ALLOWED_USERS (or --allow handles) into
 *     NanoClaw's central DB (data/v2.db) as owner DM conversations.
 */
import '../src/channels/index.js';
import {
  normalizePhotonOrigin,
  parseAllowedUsers,
  PHOTON_API_VERSION,
  wirePhotonAllowedUsers,
  type PhotonApiModule,
  type PhotonAssignmentItem,
  type PhotonResourceItem,
} from '../src/channels/photon.js';
import { CENTRAL_DB_PATH } from '../src/config.js';
import { closeDb, initDb } from '../src/db/connection.js';
import { runMigrations } from '../src/db/migrations/index.js';
import { readEnvFile } from '../src/env.js';

export interface VerifyPhotonOptions {
  projectId: string;
  apiKey: string;
  origin?: string;
  legacySecret?: string;
  loadApi?: () => Promise<PhotonApiModule>;
}

export interface VerifyPhotonSummary {
  projectId: string;
  projectName: string;
  origin: string;
  activeResources: Array<{ id: string; abilities: string[]; phoneNumber?: string; domain?: string }>;
  imessageAssignments: Array<{ handle: string; assignedPhoneNumber: string; optInState: string }>;
}

const defaultLoadApi = async (): Promise<PhotonApiModule> => {
  const spec = '@photon-ai/api';
  return (await import(spec)) as unknown as PhotonApiModule;
};

export function validatePhotonV2Credentials(input: { projectId?: string; apiKey?: string; legacySecret?: string }): {
  projectId: string;
  apiKey: string;
} {
  const projectId = (input.projectId ?? '').trim();
  const apiKey = (input.apiKey ?? '').trim();
  const legacySecret = (input.legacySecret ?? '').trim();

  if (!apiKey && legacySecret) {
    throw new Error(
      'Detected Photon 1.0 PHOTON_PROJECT_SECRET without PHOTON_API_KEY. ' +
        'Photon 2.0 uses a project API key (pho_sk_...) and project ID (pho_prj_...) from https://app.beta.photon.codes.',
    );
  }
  if (!projectId) {
    throw new Error('Missing PHOTON_PROJECT_ID (expected pho_prj_...) in .env or environment.');
  }
  if (!projectId.startsWith('pho_prj_')) {
    throw new Error(`Invalid PHOTON_PROJECT_ID "${projectId}": Photon 2.0 project IDs start with "pho_prj_".`);
  }
  if (!apiKey) {
    throw new Error('Missing PHOTON_API_KEY (expected pho_sk_...) in .env or environment.');
  }
  if (!apiKey.startsWith('pho_sk_') && !apiKey.startsWith('pho_ask_')) {
    throw new Error('Invalid PHOTON_API_KEY: expected a Photon 2.0 project API key starting with "pho_sk_".');
  }
  return { projectId, apiKey };
}

export async function verifyPhotonProject(opts: VerifyPhotonOptions): Promise<VerifyPhotonSummary> {
  const { projectId, apiKey } = validatePhotonV2Credentials(opts);
  const origin = normalizePhotonOrigin(opts.origin);
  const apiMod = await (opts.loadApi ?? defaultLoadApi)();
  const photon = new apiMod.Photon({
    baseUrl: origin,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Photon-Version': PHOTON_API_VERSION,
    },
  });

  const project = await photon.projects.get({ path: { projectId } });

  const resources: PhotonResourceItem[] = [];
  let pageToken: string | undefined;
  try {
    do {
      const page = await photon.projects.platforms.listResources({
        path: { projectId },
        ...(pageToken ? { query: { pageToken } } : {}),
      });
      resources.push(...page.resources);
      pageToken = page.nextPageToken;
    } while (pageToken);
  } catch (_err) {
    // Key may have project:read without platforms:read; project.get already proved auth.
  }

  const assignments: PhotonAssignmentItem[] = [];
  pageToken = undefined;
  try {
    do {
      const page = await photon.projects.platforms.imessage.assignments.list({
        path: { projectId },
        ...(pageToken ? { query: { pageToken } } : {}),
      });
      assignments.push(...page.assignments.filter((a) => !a.releasedAt && a.platform === 'imessage'));
      pageToken = page.nextPageToken;
    } while (pageToken);
  } catch (_err) {
    // Ignore when iMessage shared-line assignments are not enabled or out of scope.
  }

  return {
    projectId: project.projectId,
    projectName: project.name,
    origin,
    activeResources: resources
      .filter((r) => r.state === 'active')
      .map((r) => ({
        id: r.id,
        abilities: r.abilities,
        phoneNumber: typeof r.detail?.phoneNumber === 'string' ? r.detail.phoneNumber : undefined,
        domain: typeof r.detail?.domain === 'string' ? r.detail.domain : undefined,
      })),
    imessageAssignments: assignments.map((a) => ({
      handle: a.handle,
      assignedPhoneNumber: a.assignedPhoneNumber,
      optInState: a.optIn?.state ?? 'unknown',
    })),
  };
}

function parseFlag(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const sub = argv[0] ?? 'verify';
  const env = readEnvFile([
    'PHOTON_PROJECT_ID',
    'PHOTON_API_KEY',
    'PHOTON_PROJECT_SECRET',
    'PHOTON_API_ORIGIN',
    'PHOTON_ALLOWED_USERS',
  ]);

  if (sub === 'verify') {
    const summary = await verifyPhotonProject({
      projectId: process.env.PHOTON_PROJECT_ID ?? env.PHOTON_PROJECT_ID ?? '',
      apiKey: process.env.PHOTON_API_KEY ?? env.PHOTON_API_KEY ?? '',
      origin: process.env.PHOTON_API_ORIGIN ?? env.PHOTON_API_ORIGIN,
      legacySecret: process.env.PHOTON_PROJECT_SECRET ?? env.PHOTON_PROJECT_SECRET,
    });

    console.log(`Photon 2.0 project verified: ${summary.projectName} (${summary.projectId})`);
    if (summary.activeResources.length > 0) {
      for (const r of summary.activeResources) {
        const label = r.phoneNumber ?? r.domain ?? r.id;
        console.log(`  Active resource: ${label} [${r.abilities.join(', ')}]`);
      }
    }
    if (summary.imessageAssignments.length > 0) {
      for (const a of summary.imessageAssignments) {
        console.log(`  iMessage shared line: ${a.handle} -> ${a.assignedPhoneNumber} (opt-in: ${a.optInState})`);
        if (a.optInState === 'pending') {
          console.log(
            `    Action needed: send one iMessage from ${a.handle} to ${a.assignedPhoneNumber} to complete opt-in.`,
          );
        }
      }
    }
    return;
  }

  if (sub === 'wire') {
    const rawAllow = parseFlag(argv, '--allow') ?? process.env.PHOTON_ALLOWED_USERS ?? env.PHOTON_ALLOWED_USERS ?? '';
    const allowedUsers = parseAllowedUsers(rawAllow);
    if (allowedUsers.length === 0) {
      console.log('No concrete handles in PHOTON_ALLOWED_USERS — skipping pre-wiring.');
      return;
    }
    const folder = parseFlag(argv, '--folder');
    const agentName = parseFlag(argv, '--agent-name');

    const db = await initDb(CENTRAL_DB_PATH);
    try {
      await runMigrations(db);
      const res = await wirePhotonAllowedUsers({ allowedUsers, agentGroupFolder: folder, agentName });
      if (res && res.wiredPlatformIds.length > 0) {
        console.log(
          `Wired ${res.wiredPlatformIds.length} Photon DM handle(s) to agent group ${res.agentGroupId}: ${res.wiredPlatformIds.join(', ')}`,
        );
      } else {
        console.log('Wildcard PHOTON_ALLOWED_USERS=* set — no static DM rows pre-created.');
      }
    } finally {
      await closeDb();
    }
    return;
  }

  throw new Error(`Unknown subcommand "${sub}" (expected "verify" or "wire")`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
