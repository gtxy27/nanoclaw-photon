import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { closeDb, initSqliteTestDb } from '../db/connection.js';
import { getMessagingGroupAgents, getMessagingGroupByPlatform } from '../db/messaging-groups.js';
import { runMigrations } from '../db/migrations/index.js';
import { isOwner } from '../modules/permissions/db/user-roles.js';
import { namespacedPlatformId } from '../platform-id.js';
import type { ChannelSetup, InboundMessage } from './adapter.js';
import {
  attachmentFilename,
  chunkText,
  createPhotonV2Adapter,
  ensureWildcardPhotonDmWiring,
  normalizePhotonHandle,
  parseAllowedUsers,
  parsePhotonInboundEvent,
  PHOTON_API_VERSION,
  PHOTON_SUPPORTED_PLATFORMS,
  photonReactionEmoji,
  photonReactionTargetId,
  stripHtmlToPlain,
  wirePhotonAllowedUsers,
  type PhotonApiModule,
  type PhotonRuntimeBundle,
  type PhotonSdkClient,
  type PhotonSocket,
  type PhotonSubscribeAck,
  type PhotonV2Config,
} from './photon.js';

// ---------------------------------------------------------------------------
// Fake Socket.IO + @photon-ai/api harness
// ---------------------------------------------------------------------------

class FakeSocket implements PhotonSocket {
  connected = false;
  private listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  subscribeCalls: Array<{
    payload: { startSeq: number; apiVersion: string };
    ack: (err: unknown, result?: PhotonSubscribeAck) => void;
  }> = [];
  engineClosedCount = 0;
  io = {
    engine: {
      close: () => {
        this.engineClosedCount += 1;
        this.connected = false;
        this.fire('disconnect', 'transport close');
      },
    },
  };

  on(event: string, listener: (...args: unknown[]) => void): this {
    const arr = this.listeners.get(event) ?? [];
    arr.push(listener);
    this.listeners.set(event, arr);
    return this;
  }

  removeAllListeners(): this {
    this.listeners.clear();
    return this;
  }

  timeout(_ms: number) {
    return {
      emit: (
        event: string,
        payload: { startSeq: number; apiVersion: string },
        ack: (err: unknown, result?: PhotonSubscribeAck) => void,
      ) => {
        if (event === 'subscribe') {
          this.subscribeCalls.push({ payload, ack });
        }
      },
    };
  }

  connect(): this {
    this.connected = true;
    this.fire('connect');
    return this;
  }

  disconnect(): this {
    this.connected = false;
    return this;
  }

  fire(event: string, ...args: unknown[]): void {
    for (const fn of this.listeners.get(event) ?? []) {
      fn(...args);
    }
  }
}

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-photon-v2-test-'));
}

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  try {
    await closeDb();
  } catch (_err) {
    // DB not open in pure unit tests
  }
});

function buildFakeRuntime() {
  const socket = new FakeSocket();
  let capturedApiOpts: { baseUrl?: string; headers?: Record<string, string> } | undefined;
  let capturedSocketOpts:
    | {
        uri: string;
        opts: { path: string; transports: string[]; extraHeaders: Record<string, string>; autoConnect: boolean };
      }
    | undefined;

  const client: PhotonSdkClient = {
    projects: {
      get: vi.fn().mockResolvedValue({ projectId: 'pho_prj_test', name: 'Test Project' }),
      sendMessage: vi.fn().mockImplementation(async () => ({
        id: `pho_msg_out_${Math.random().toString(36).slice(2, 7)}`,
        platform: 'imessage',
        status: 'dispatched',
      })),
      uploadAttachment: vi.fn().mockResolvedValue({
        id: 'pho_att_uploaded_1',
        contentType: 'image/png',
        filename: 'chart.png',
        sizeBytes: 4,
      }),
      getAttachment: vi.fn().mockResolvedValue({
        id: 'pho_att_in_1',
        contentType: 'image/png',
        filename: 'photo.png',
        sizeBytes: 5,
      }),
      downloadAttachment: vi.fn().mockResolvedValue(new Blob([Buffer.from('hello')], { type: 'image/png' })),
      setSpaceTyping: vi.fn().mockResolvedValue({}),
      markMessageRead: vi.fn().mockResolvedValue({}),
      createOrGetUser: vi.fn().mockImplementation(async ({ body }) => ({
        id: `pho_usr_${body.platform}_${body.handle.replace(/[^A-Za-z0-9]/g, '')}`,
        platform: body.platform,
        kind: body.handle === '+16285550199' ? 'agent' : 'human',
        handle: body.handle,
      })),
      createOrGetSpace: vi.fn().mockImplementation(async ({ body }) => ({
        id: `pho_spc_${body.platform}_cold`,
        platform: body.platform,
      })),
      listUsers: vi.fn().mockResolvedValue({ items: [] }),
      platforms: {
        listResources: vi.fn().mockResolvedValue({ resources: [] }),
        imessage: {
          assignments: {
            list: vi.fn().mockResolvedValue({
              assignments: [
                {
                  handle: '+14155550100',
                  assignedPhoneNumber: '+16285550199',
                  platform: 'imessage',
                  optIn: { state: 'received' },
                },
              ],
            }),
          },
        },
      },
    },
  };

  class FakeApiError extends Error {
    status: number;
    body?: unknown;
    requestId?: string;
    constructor(status: number, code: string, message = code) {
      super(message);
      this.status = status;
      this.body = { code };
    }
  }

  class FakeResponseValidationError extends Error {
    status: number;
    constructor(status: number) {
      super(`Validation error ${status}`);
      this.status = status;
    }
  }

  class FakePhoton {
    constructor(opts: { baseUrl?: string; headers?: Record<string, string> }) {
      capturedApiOpts = opts;
      return client;
    }
  }

  const bundle: PhotonRuntimeBundle = {
    api: {
      Photon: FakePhoton as unknown as PhotonApiModule['Photon'],
      ApiError: FakeApiError as unknown as PhotonApiModule['ApiError'],
      ResponseValidationError: FakeResponseValidationError as unknown as PhotonApiModule['ResponseValidationError'],
    },
    socketIo: {
      io: (uri, opts) => {
        capturedSocketOpts = { uri, opts };
        return socket;
      },
    },
  };

  return {
    bundle,
    socket,
    client,
    FakeApiError,
    FakeResponseValidationError,
    getApiOpts: () => capturedApiOpts,
    getSocketOpts: () => capturedSocketOpts,
  };
}

function defaultTestConfig(stateFile: string): PhotonV2Config {
  return {
    projectId: 'pho_prj_test',
    apiKey: 'pho_sk_test_secret',
    origin: 'https://api.photon.codes',
    platforms: new Set(PHOTON_SUPPORTED_PLATFORMS),
    allowedUsers: [],
    autoWire: false,
    maxInlineAttachmentBytes: 1024 * 1024,
    stateFile,
  };
}

// ---------------------------------------------------------------------------
// Unit tests: pure normalization & parsing across all 5 channels
// ---------------------------------------------------------------------------

describe('Photon 2.0 handle normalization & event parsing', () => {
  it('normalizes phone numbers, emails, Telegram handles, and allowlists consistently with namespacedPlatformId', () => {
    expect(normalizePhotonHandle('+1 (415) 555-0100')).toBe('+14155550100');
    expect(normalizePhotonHandle('photon:+14155550100')).toBe('+14155550100');
    expect(normalizePhotonHandle('Alice@Example.COM')).toBe('alice@example.com');
    expect(normalizePhotonHandle('123456789', 'telegram')).toBe('telegram:123456789');
    expect(normalizePhotonHandle('@alice_bot', 'telegram')).toBe('telegram:alice_bot');
    expect(parseAllowedUsers('+1 (415) 555-0100, Alice@Example.com, +14155550100, telegram:@bob')).toEqual([
      '+14155550100',
      'alice@example.com',
      'telegram:bob',
    ]);

    // Verify 100% agreement with NanoClaw's core namespacedPlatformId('photon', ...)
    expect(namespacedPlatformId('photon', '+14155550100')).toBe('+14155550100');
    expect(namespacedPlatformId('photon', 'alice@example.com')).toBe('alice@example.com');
    expect(namespacedPlatformId('photon', 'group:pho_spc_abc')).toBe('group:pho_spc_abc');
    expect(namespacedPlatformId('photon', 'telegram:123456789')).toBe('photon:telegram:123456789');
  });

  it.each([
    {
      platform: 'imessage',
      sentBy: { id: 'pho_usr_h1', handle: '+14155550100', kind: 'human', name: 'Claudia' },
      expectedPlatformId: '+14155550100',
      expectedSender: '+14155550100',
    },
    {
      platform: 'sms',
      sentBy: { id: 'pho_usr_h2', handle: '+14155550101', kind: 'human' },
      expectedPlatformId: '+14155550101',
      expectedSender: '+14155550101',
    },
    {
      platform: 'whatsapp_business',
      sentBy: { id: 'pho_usr_h3', handle: '+14155550102', kind: 'human' },
      expectedPlatformId: '+14155550102',
      expectedSender: '+14155550102',
    },
    {
      platform: 'telegram',
      sentBy: { id: 'pho_usr_h4', handle: '99887766', kind: 'human', name: 'TgUser' },
      expectedPlatformId: 'photon:telegram:99887766',
      expectedSender: 'telegram:99887766',
    },
    {
      platform: 'email',
      sentBy: { id: 'pho_usr_h5', handle: 'Founder@Photon.Codes', kind: 'human' },
      expectedPlatformId: 'founder@photon.codes',
      expectedSender: 'founder@photon.codes',
    },
  ] as const)(
    'parses direct inbound message on $platform',
    ({ platform, sentBy, expectedPlatformId, expectedSender }) => {
      const parsed = parsePhotonInboundEvent({
        id: 'evt_1',
        type: 'message.received',
        data: {
          object: {
            id: `pho_msg_${platform}`,
            platform,
            sentBy,
            receivedBy: { id: 'pho_usr_agent_1', handle: '+16285550199', kind: 'agent' },
            space: { id: `pho_spc_${platform}`, kind: 'direct' },
            content: { type: 'text', format: 'plain', text: 'Hello NanoClaw' },
            createdAt: '2026-12-06T07:00:00Z',
          },
        },
      });

      expect(parsed).not.toBeNull();
      expect(parsed?.platform).toBe(platform);
      expect(parsed?.platformId).toBe(expectedPlatformId);
      expect(parsed?.senderHandle).toBe(expectedSender);
      expect(parsed?.isGroup).toBe(false);
      expect(parsed?.text).toBe('Hello NanoClaw');
    },
  );

  it('parses group space messages, email multipart/alternative with subject, and filters echoes/signals', () => {
    // Group conversation uses group:<spaceId>
    const groupMsg = parsePhotonInboundEvent({
      type: 'message.received',
      data: {
        object: {
          id: 'pho_msg_grp',
          platform: 'imessage',
          sentBy: { id: 'pho_usr_1', handle: '+14155550100', kind: 'human' },
          receivedBy: { id: 'pho_usr_agent', kind: 'agent' },
          space: { id: 'pho_spc_group99', kind: 'group' },
          content: { type: 'text', text: '@NanoClaw status?' },
        },
      },
    });
    expect(groupMsg?.isGroup).toBe(true);
    expect(groupMsg?.platformId).toBe('group:pho_spc_group99');
    expect(groupMsg?.senderHandle).toBe('+14155550100');

    // Email multipart/alternative prefers plain text over HTML and prepends Subject
    const emailMsg = parsePhotonInboundEvent({
      type: 'message.received',
      data: {
        object: {
          id: 'pho_msg_email_1',
          platform: 'email',
          sentBy: { id: 'pho_usr_e1', handle: 'user@example.com', kind: 'human' },
          receivedBy: { id: 'pho_usr_agent_e', handle: 'agent@mail.example.com', kind: 'agent' },
          space: { id: 'pho_spc_email_1', kind: 'direct' },
          content: {
            type: 'group',
            metadata: { email: { subject: 'Q4 Summary' } },
            parts: [
              { type: 'text', format: 'plain', text: 'Plain body' },
              { type: 'text', format: 'html', text: '<p>HTML body</p>' },
            ],
          },
        },
      },
    });
    expect(emailMsg?.text).toBe('Subject: Q4 Summary\nPlain body');

    // HTML-only email strips tags cleanly
    expect(stripHtmlToPlain('<p>Hello <b>World</b><br/>Line 2 &amp; more</p>')).toBe('Hello World\nLine 2 & more');

    // Ignores agent echoes and signal-only read/typing frames
    expect(
      parsePhotonInboundEvent({
        type: 'message.received',
        data: {
          object: {
            id: 'pho_msg_echo',
            platform: 'imessage',
            sentBy: { id: 'pho_usr_agent', kind: 'agent' },
            receivedBy: { id: 'pho_usr_agent', kind: 'agent' },
            space: { id: 'pho_spc_1', kind: 'direct' },
            content: { type: 'text', text: 'echo' },
          },
        },
      }),
    ).toBeNull();

    expect(
      parsePhotonInboundEvent({
        type: 'message.received',
        data: {
          object: {
            id: 'pho_msg_typing',
            platform: 'imessage',
            sentBy: { id: 'pho_usr_h1', handle: '+14155550100', kind: 'human' },
            receivedBy: { id: 'pho_usr_agent', kind: 'agent' },
            space: { id: 'pho_spc_1', kind: 'direct' },
            content: { type: 'space.typing.update' },
          },
        },
      }),
    ).toBeNull();
  });

  it('sanitizes unsafe attachment names, maps reaction aliases, and chunks text cleanly', () => {
    expect(attachmentFilename('att_1', 'attachment', '../../etc/passwd', 'image/png')).toBe('attachment-att_1.png');
    expect(attachmentFilename('att_2', 'voice', undefined, 'audio/x-caf')).toBe('voice-att_2.caf');
    expect(attachmentFilename('att_3', 'attachment', 'report.pdf', 'application/pdf')).toBe('report.pdf');
    expect(photonReactionEmoji('thumbs_up')).toBe('👍');
    expect(photonReactionTargetId('pho_msg_123:ag-main')).toBe('pho_msg_123');
    expect(chunkText('a\nb\nc', 3)).toEqual(['a\nb', 'c']);
  });
});

// ---------------------------------------------------------------------------
// End-to-end mocked adapter stream & REST delivery tests
// ---------------------------------------------------------------------------

describe('Photon 2.0 ChannelAdapter lifecycle, checkpointing, and delivery', () => {
  it('subscribes with Photon-Version 2026-07-01, stages inbound media, persists cursor across reconnects, and replies', async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const stateFile = path.join(dir, 'photon-state.json');

    const { bundle, socket, client, getApiOpts, getSocketOpts } = buildFakeRuntime();
    const inboundReceived: Array<{ platformId: string; message: InboundMessage }> = [];
    const actionsReceived: Array<{ questionId: string; value: string; userId: string }> = [];

    const setupHooks: ChannelSetup = {
      onInbound: async (platformId, _threadId, message) => {
        inboundReceived.push({ platformId, message });
      },
      onInboundEvent: vi.fn(),
      onMetadata: vi.fn(),
      onAction: async (questionId, selectedOption, userId) => {
        actionsReceived.push({ questionId, value: selectedOption, userId });
        return 'accepted' as const;
      },
    };

    const adapter = createPhotonV2Adapter(defaultTestConfig(stateFile), async () => bundle);
    await adapter.setup(setupHooks);

    // Verify Photon-Version header on both HTTP client and Socket.IO handshake + subscribe
    expect(getApiOpts()?.headers).toEqual({
      Authorization: 'Bearer pho_sk_test_secret',
      'Photon-Version': PHOTON_API_VERSION,
    });
    expect(getSocketOpts()?.opts.path).toBe('/v1/projects/pho_prj_test/events/ws');
    expect(getSocketOpts()?.opts.extraHeaders['Photon-Version']).toBe(PHOTON_API_VERSION);
    expect(socket.subscribeCalls).toHaveLength(1);
    expect(socket.subscribeCalls[0]!.payload).toEqual({ startSeq: 0, apiVersion: PHOTON_API_VERSION });

    socket.subscribeCalls[0]!.ack(null, {
      ok: true,
      connectionId: 'conn_1',
      apiVersion: PHOTON_API_VERSION,
      startSeq: 0,
    });
    expect(adapter.isConnected()).toBe(true);

    // Emit inbound message with text + attachment at seq=42
    socket.fire(
      'delivery',
      {
        id: 'evt_42',
        type: 'message.received',
        data: {
          object: {
            id: 'pho_msg_in_42',
            platform: 'imessage',
            sentBy: { id: 'pho_usr_claudia', handle: '+14155550100', name: 'Claudia', kind: 'human' },
            receivedBy: { id: 'pho_usr_agent_line', handle: '+16285550199', kind: 'agent' },
            space: { id: 'pho_spc_dm_claudia', kind: 'direct' },
            content: {
              type: 'group',
              parts: [
                { type: 'text', format: 'plain', text: 'Check this screenshot' },
                { type: 'attachment', attachmentId: 'pho_att_in_1' },
              ],
            },
            createdAt: '2026-12-06T07:15:00Z',
          },
        },
      },
      { seq: 42 },
    );

    await vi.waitFor(() => expect(inboundReceived).toHaveLength(1));
    expect(inboundReceived[0]!.platformId).toBe('+14155550100');
    const content = inboundReceived[0]!.message.content as Record<string, unknown>;
    expect(content.senderId).toBe('photon:+14155550100');
    expect(content.text).toBe('Check this screenshot');
    expect(content.attachments).toEqual([
      {
        type: 'attachment',
        name: 'photo.png',
        mimeType: 'image/png',
        size: 5,
        data: Buffer.from('hello').toString('base64'),
      },
    ]);
    expect(client.projects.markMessageRead).toHaveBeenCalledWith({
      path: { id: 'pho_prj_test', messageId: 'pho_msg_in_42' },
      headers: { 'idempotency-key': 'nanoclaw-read:pho_msg_in_42' },
    });

    // Reconnect should subscribe from checkpoint 42, NEVER 0, and skip redelivered message id
    socket.fire('disconnect', 'transport close');
    socket.connect();
    expect(socket.subscribeCalls[1]!.payload).toEqual({ startSeq: 42, apiVersion: PHOTON_API_VERSION });
    socket.subscribeCalls[1]!.ack(null, { ok: true, apiVersion: PHOTON_API_VERSION, startSeq: 42 });

    socket.fire(
      'delivery',
      {
        type: 'message.received',
        data: {
          object: {
            id: 'pho_msg_in_42',
            platform: 'imessage',
            sentBy: { id: 'pho_usr_claudia', handle: '+14155550100', kind: 'human' },
            receivedBy: { id: 'pho_usr_agent_line', kind: 'agent' },
            space: { id: 'pho_spc_dm_claudia', kind: 'direct' },
            content: { type: 'text', text: 'Check this screenshot' },
          },
        },
      },
      { seq: 43 },
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(inboundReceived).toHaveLength(1);

    // Outbound reply reuses cached Space + agentUserId and passes deliveryId-scoped idempotency key
    const outId = await adapter.deliver('+14155550100', null, {
      kind: 'chat',
      deliveryId: 'outbox-row-99',
      content: { text: 'Looks sharp!' },
      files: [{ filename: 'chart.png', data: Buffer.from([1, 2, 3, 4]) }],
    });
    expect(outId).toMatch(/^pho_msg_out_/);
    expect(client.projects.uploadAttachment).toHaveBeenCalledTimes(1);
    expect(client.projects.sendMessage).toHaveBeenCalledWith({
      path: { id: 'pho_prj_test' },
      headers: { 'idempotency-key': 'nanoclaw-send:outbox-row-99:0' },
      body: {
        spaceId: 'pho_spc_dm_claudia',
        senderId: 'pho_usr_agent_line',
        content: { type: 'text', format: 'plain', text: 'Looks sharp!' },
      },
    });

    // ask_question + slash-command reply (/approve)
    await adapter.deliver('+14155550100', null, {
      kind: 'chat',
      deliveryId: 'q-1',
      content: {
        type: 'ask_question',
        questionId: 'qid-77',
        title: 'Deploy approval',
        question: 'Proceed with deploy?',
        options: [
          { label: 'Approve', value: 'yes' },
          { label: 'Reject', value: 'no' },
        ],
      },
    });

    socket.fire(
      'delivery',
      {
        type: 'message.received',
        data: {
          object: {
            id: 'pho_msg_in_44',
            platform: 'imessage',
            sentBy: { id: 'pho_usr_claudia', handle: '+14155550100', kind: 'human' },
            receivedBy: { id: 'pho_usr_agent_line', kind: 'agent' },
            space: { id: 'pho_spc_dm_claudia', kind: 'direct' },
            content: { type: 'text', text: '/approve' },
          },
        },
      },
      { seq: 44 },
    );

    await vi.waitFor(() => expect(actionsReceived).toHaveLength(1));
    expect(actionsReceived[0]).toEqual({
      questionId: 'qid-77',
      value: 'yes',
      userId: 'photon:+14155550100',
    });

    await adapter.teardown();
    expect(adapter.isConnected()).toBe(false);
  });

  it('threads email replies via parentMessageId, resolves cold DMs, and refreshes stale Spaces', async () => {
    const dir = makeTempDir();
    tempDirs.push(dir);
    const { bundle, socket, client, FakeApiError } = buildFakeRuntime();

    const adapter = createPhotonV2Adapter(defaultTestConfig(path.join(dir, 'state.json')), async () => bundle);
    await adapter.setup({
      onInbound: async () => undefined,
      onInboundEvent: vi.fn(),
      onMetadata: vi.fn(),
      onAction: async () => 'accepted' as const,
    });
    socket.subscribeCalls[0]!.ack(null, { ok: true, apiVersion: PHOTON_API_VERSION, startSeq: 0 });

    // Inbound email populates lastMessageId
    socket.fire(
      'delivery',
      {
        type: 'message.received',
        data: {
          object: {
            id: 'pho_msg_email_in_1',
            platform: 'email',
            sentBy: { id: 'pho_usr_e1', handle: 'bob@example.com', kind: 'human' },
            receivedBy: { id: 'pho_usr_agent_email', handle: 'bot@mail.example.com', kind: 'agent' },
            space: { id: 'pho_spc_email_bob', kind: 'direct' },
            content: { type: 'text', format: 'plain', text: 'Ping via email' },
          },
        },
      },
      { seq: 1 },
    );

    await vi.waitFor(() => expect(client.projects.markMessageRead).toHaveBeenCalled());

    await adapter.deliver('bob@example.com', null, {
      kind: 'chat',
      deliveryId: 'email-reply-1',
      content: { text: 'Pong via email' },
    });

    expect(client.projects.sendMessage).toHaveBeenLastCalledWith({
      path: { id: 'pho_prj_test' },
      headers: { 'idempotency-key': 'nanoclaw-send:email-reply-1:0' },
      body: {
        spaceId: 'pho_spc_email_bob',
        senderId: 'pho_usr_agent_email',
        parentMessageId: 'pho_msg_email_in_1',
        content: { type: 'text', format: 'plain', text: 'Pong via email' },
      },
    });

    // Cold outbound iMessage DM (no prior inbound) resolves via shared-line assignment
    // First send fails with SPACE_NOT_FOUND to exercise stale-cache eviction & re-resolution
    let firstAttempt = true;
    vi.mocked(client.projects.sendMessage).mockImplementation(async () => {
      if (firstAttempt) {
        firstAttempt = false;
        throw new FakeApiError(404, 'SPACE_NOT_FOUND', 'Space vanished');
      }
      return { id: 'pho_msg_recovered', platform: 'imessage', status: 'accepted' };
    });

    const recoveredId = await adapter.deliver('+14155550100', null, {
      kind: 'chat',
      deliveryId: 'cold-dm-1',
      content: { text: 'Hello after recovery' },
    });
    expect(recoveredId).toBe('pho_msg_recovered');
    expect(client.projects.createOrGetSpace).toHaveBeenCalledTimes(2);

    // Unsupported reaction (422 UNSUPPORTED_CONTENT) and typing (OPERATION_UNAVAILABLE) degrade cleanly
    vi.mocked(client.projects.sendMessage).mockRejectedValueOnce(
      new FakeApiError(422, 'UNSUPPORTED_CONTENT', 'Reactions unavailable'),
    );
    await expect(
      adapter.deliver('+14155550100', null, {
        kind: 'chat',
        content: { operation: 'reaction', messageId: 'pho_msg_1', emoji: 'thumbs_up' },
      }),
    ).resolves.toBeUndefined();

    vi.mocked(client.projects.setSpaceTyping).mockRejectedValueOnce(
      new FakeApiError(422, 'OPERATION_UNAVAILABLE', 'No typing on SMS'),
    );
    await expect(adapter.setTyping?.('+14155550100', null)).resolves.toBeUndefined();

    await adapter.teardown();
  });

  it('idempotently wires PHOTON_ALLOWED_USERS into NanoClaw central DB', async () => {
    const db = await initSqliteTestDb();
    await runMigrations(db);

    const allowed = parseAllowedUsers('+1 (415) 555-0100, alice@example.com, telegram:778899');
    const first = await wirePhotonAllowedUsers({
      allowedUsers: allowed,
      agentGroupFolder: 'photon-test-main',
      agentName: 'PhotonBot',
    });
    expect(first).not.toBeNull();
    expect(first!.wiredPlatformIds).toEqual(['+14155550100', 'alice@example.com', 'photon:telegram:778899']);

    // Re-running is completely idempotent
    const second = await wirePhotonAllowedUsers({
      allowedUsers: allowed,
      agentGroupFolder: 'photon-test-main',
      agentName: 'PhotonBot',
    });
    expect(second!.agentGroupId).toBe(first!.agentGroupId);

    expect(await isOwner('photon:+14155550100')).toBe(true);
    expect(await isOwner('photon:alice@example.com')).toBe(true);
    expect(await isOwner('photon:telegram:778899')).toBe(true);

    const mg = await getMessagingGroupByPlatform('photon', '+14155550100');
    expect(mg).toBeDefined();
    const wirings = await getMessagingGroupAgents(mg!.id);
    expect(wirings).toHaveLength(1);
    expect(wirings[0]!.agent_group_id).toBe(first!.agentGroupId);

    // Wildcard DM auto-wire creates a public DM wiring without granting owner privilege
    await ensureWildcardPhotonDmWiring('photon:telegram:555111');
    expect(await isOwner('photon:telegram:555111')).toBe(false);
    const pubMg = await getMessagingGroupByPlatform('photon', 'photon:telegram:555111');
    expect(pubMg?.unknown_sender_policy).toBe('public');
  });
});

// ---------------------------------------------------------------------------
// Real SDK contract smoke check (auto-skips when packages aren't installed yet)
// ---------------------------------------------------------------------------

describe('installed @photon-ai/api + socket.io-client contract', () => {
  it('exposes expected Photon 2.0 SDK methods and Socket.IO client factory', async () => {
    let apiMod: Record<string, unknown> | null = null;
    let socketMod: Record<string, unknown> | null = null;
    try {
      const apiSpec = '@photon-ai/api';
      const socketSpec = 'socket.io-client';
      apiMod = (await import(apiSpec)) as Record<string, unknown>;
      socketMod = (await import(socketSpec)) as Record<string, unknown>;
    } catch (_err) {
      return; // Not installed in bare trunk test runs
    }

    expect(typeof apiMod.Photon).toBe('function');
    expect(typeof socketMod.io).toBe('function');
    const Ctor = apiMod.Photon as new (opts: Record<string, unknown>) => PhotonSdkClient;
    const instance = new Ctor({
      headers: { Authorization: 'Bearer pho_sk_smoke', 'Photon-Version': PHOTON_API_VERSION },
    });
    expect(typeof instance.projects.sendMessage).toBe('function');
    expect(typeof instance.projects.uploadAttachment).toBe('function');
    expect(typeof instance.projects.downloadAttachment).toBe('function');
    expect(typeof instance.projects.markMessageRead).toBe('function');
    expect(typeof instance.projects.setSpaceTyping).toBe('function');
  });
});
