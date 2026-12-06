/**
 * Photon 2.0 multi-channel adapter (skill-installed via /add-photon).
 *
 * Connects NanoClaw to Photon 2.0 messaging channels — iMessage, SMS,
 * WhatsApp Business, Telegram, and Email — over one outbound Socket.IO event
 * stream (/v1/projects/{projectId}/events/ws) and the @photon-ai/api REST SDK.
 * No public webhook URL, tunnel, or macOS relay is required.
 *
 * Neither @photon-ai/api nor socket.io-client is imported at module evaluation
 * time: both load via dynamic imports inside setup(), so the channel barrel and
 * offline CLI tools (setup/register.ts, scripts/init-first-agent.ts) evaluate
 * cleanly before /add-photon installs the runtime packages.
 */
import { File } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { isSafeAttachmentName } from '../attachment-safety.js';
import { CENTRAL_DB_PATH, DATA_DIR, GROUPS_DIR } from '../config.js';
import { createAgentGroup, getAgentGroupByFolder, getAllAgentGroups } from '../db/agent-groups.js';
import { getDb } from '../db/connection.js';
import { ensureContainerConfig, updateContainerConfigScalars } from '../db/container-configs.js';
import {
  createMessagingGroup,
  createMessagingGroupAgent,
  getMessagingGroupAgentByPair,
  getMessagingGroupAgents,
  getMessagingGroupByPlatform,
} from '../db/messaging-groups.js';
import { readEnvFile } from '../env.js';
import { stageGroupPersona } from '../group-persona.js';
import { log } from '../log.js';
import { addMember } from '../modules/permissions/db/agent-group-members.js';
import { getUserRoles, grantRole } from '../modules/permissions/db/user-roles.js';
import { upsertUser } from '../modules/permissions/db/users.js';
import { namespacedPlatformId } from '../platform-id.js';
import type { AgentGroup, MessagingGroup } from '../types.js';
import type {
  ChannelAdapter,
  ChannelDefaults,
  ChannelSetup,
  InboundMessage,
  OutboundFile,
  OutboundMessage,
} from './adapter.js';
import { normalizeOptions, type NormalizedOption } from './ask-question.js';
import { resolveUnknownSenderPolicy, resolveWiringDefaults } from './channel-defaults.js';
import { hasDeclaredChannelDefaults, registerChannelAdapter } from './channel-registry.js';

// ---------------------------------------------------------------------------
// Constants & supported Photon 2.0 platforms
// ---------------------------------------------------------------------------

export const PHOTON_API_VERSION = '2026-07-01';
export const DEFAULT_PHOTON_API_ORIGIN = 'https://api.photon.codes';
export const PHOTON_SUPPORTED_PLATFORMS = ['imessage', 'sms', 'whatsapp_business', 'telegram', 'email'] as const;

export type PhotonPlatform = (typeof PHOTON_SUPPORTED_PLATFORMS)[number];

const SUPPORTED_PLATFORM_SET: ReadonlySet<string> = new Set(PHOTON_SUPPORTED_PLATFORMS);
const SIGNAL_CONTENT_TYPES: ReadonlySet<string> = new Set(['message.read', 'space.typing.update']);
const STALE_CONVERSATION_CODES: ReadonlySet<string> = new Set([
  'SPACE_NOT_FOUND',
  'SENDER_NOT_FOUND',
  'SPACE_NOT_SENDABLE',
  'SENDER_NOT_SENDABLE',
]);
const NON_FATAL_SIGNAL_CODES: ReadonlySet<string> = new Set(['OPERATION_UNAVAILABLE', 'UNSUPPORTED_CONTENT']);

const DEFAULT_MAX_INLINE_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const SUBSCRIBE_TIMEOUT_MS = 10_000;
const MAX_QUEUED_DELIVERIES = 128;
const HANDLED_MESSAGE_IDS_MAX = 512;
const CONVERSATIONS_MAX = 2048;
const PENDING_QUESTIONS_MAX = 64;
const OUTBOUND_TEXT_CHUNK = 4000;
const MEDIA_READ_ATTEMPTS = 3;
const MEDIA_READ_RETRY_BASE_MS = 300;

const E164_RE = /^\+[1-9]\d{6,14}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const REACTION_EMOJI_ALIASES: Record<string, string> = {
  thumbs_up: '👍',
  '+1': '👍',
  thumbs_down: '👎',
  '-1': '👎',
  heart: '❤️',
  laugh: '😂',
  joy: '😂',
  exclamation: '‼️',
  question: '❓',
  eyes: '👀',
  white_check_mark: '✅',
  check: '✅',
};

const MIME_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/heic': '.heic',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/ogg': '.ogg',
  'audio/x-caf': '.caf',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
};

const EXT_MIME: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.caf': 'audio/x-caf',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.csv': 'text/csv',
};

// ---------------------------------------------------------------------------
// Structural SDK typings (loaded dynamically at runtime)
// ---------------------------------------------------------------------------

export interface PhotonSentMessage {
  id?: string;
  platform?: string;
  status?: string;
  failure?: { code?: string; message?: string };
  raw?: {
    id?: string;
    status?: string;
    failure?: { code?: string; message?: string };
  };
}

export interface PhotonAttachmentMeta {
  id: string;
  contentType: string;
  filename?: string;
  sizeBytes: number;
}

export interface PhotonAssignmentItem {
  handle: string;
  assignedPhoneNumber: string;
  platform: string;
  releasedAt?: string | null;
  optIn?: { state?: string };
}

export interface PhotonResourceItem {
  id: string;
  state: string;
  abilities: string[];
  detail?: Record<string, unknown>;
}

export interface PhotonUserItem {
  id: string;
  platform: string;
  kind?: string;
  handle?: string;
  name?: string;
}

export interface PhotonSdkClient {
  projects: {
    get(input: { path: { projectId: string } }): Promise<{ projectId: string; name: string }>;
    sendMessage(input: {
      path: { id: string };
      headers: { 'idempotency-key': string };
      body: {
        spaceId: string;
        senderId: string;
        parentMessageId?: string;
        content: Record<string, unknown>;
      };
    }): Promise<PhotonSentMessage>;
    uploadAttachment(input: {
      path: { id: string };
      headers: { 'idempotency-key': string };
      body: Blob | File;
    }): Promise<PhotonAttachmentMeta>;
    getAttachment(input: { path: { id: string; attachmentId: string } }): Promise<PhotonAttachmentMeta>;
    downloadAttachment(input: { path: { id: string; attachmentId: string } }): Promise<Blob>;
    setSpaceTyping(input: {
      path: { id: string; spaceId: string };
      body: { senderId: string; typing: boolean };
    }): Promise<unknown>;
    markMessageRead(input: {
      path: { id: string; messageId: string };
      headers: { 'idempotency-key': string };
    }): Promise<unknown>;
    createOrGetUser(input: {
      path: { id: string };
      body: { handle: string; platform: string };
    }): Promise<PhotonUserItem>;
    createOrGetSpace(input: {
      path: { id: string };
      headers: { 'idempotency-key': string };
      body: { platform: string; participantIds: string[] };
    }): Promise<{ id: string; platform: string }>;
    listUsers(input: {
      path: { id: string };
      query?: { platform?: string; pageSize?: number; pageToken?: string };
    }): Promise<{ items: PhotonUserItem[]; nextPageToken?: string }>;
    platforms: {
      listResources(input: {
        path: { projectId: string };
        query?: { pageToken?: string };
      }): Promise<{ resources: PhotonResourceItem[]; nextPageToken?: string }>;
      imessage: {
        assignments: {
          list(input: {
            path: { projectId: string };
            query?: { pageToken?: string };
          }): Promise<{ assignments: PhotonAssignmentItem[]; nextPageToken?: string }>;
        };
      };
    };
  };
}

export interface PhotonApiErrorShape extends Error {
  status: number;
  requestId?: string;
  body?: unknown;
}

export interface PhotonApiModule {
  Photon: new (opts: {
    baseUrl?: string;
    headers?: Record<string, string>;
    fetch?: typeof globalThis.fetch;
  }) => PhotonSdkClient;
  ApiError: new (...args: never[]) => PhotonApiErrorShape;
  ResponseValidationError: new (...args: never[]) => { status: number } & Error;
}

export interface PhotonSubscribeAck {
  ok?: boolean;
  error?: { code?: string; message?: string } | unknown;
  connectionId?: string;
  apiVersion?: string;
  startSeq?: number;
}

export interface PhotonSocket {
  connected: boolean;
  io?: { engine?: { close: () => void } };
  on(event: string, listener: (...args: unknown[]) => void): this;
  removeAllListeners(): this;
  timeout(ms: number): {
    emit(
      event: string,
      payload: { startSeq: number; apiVersion: string },
      ack: (err: unknown, result?: PhotonSubscribeAck) => void,
    ): void;
  };
  connect(): this;
  disconnect(): this;
}

export interface PhotonSocketModule {
  io: (
    uri: string,
    opts: {
      path: string;
      addTrailingSlash: boolean;
      transports: string[];
      extraHeaders: Record<string, string>;
      autoConnect: boolean;
      reconnection?: boolean;
      reconnectionDelay?: number;
      reconnectionDelayMax?: number;
    },
  ) => PhotonSocket;
}

export interface PhotonRuntimeBundle {
  api: PhotonApiModule;
  socketIo: PhotonSocketModule;
}

export type PhotonRuntimeLoader = () => Promise<PhotonRuntimeBundle>;

const defaultPhotonLoader: PhotonRuntimeLoader = async () => {
  const apiSpec = '@photon-ai/api';
  const socketSpec = 'socket.io-client';
  const api = (await import(apiSpec)) as unknown as PhotonApiModule;
  const socketIo = (await import(socketSpec)) as unknown as PhotonSocketModule;
  return { api, socketIo };
};

// ---------------------------------------------------------------------------
// Config & durable state
// ---------------------------------------------------------------------------

export interface PhotonV2Config {
  projectId: string;
  apiKey: string;
  origin: string;
  platforms: ReadonlySet<PhotonPlatform>;
  allowedUsers: string[];
  autoWire: boolean;
  maxInlineAttachmentBytes: number;
  stateFile: string;
}

export interface PhotonConversationRecord {
  spaceId: string;
  agentUserId: string;
  agentHandle?: string;
  platform: PhotonPlatform;
  lastMessageId?: string;
}

interface PersistedState {
  projectId: string;
  cursor: number;
  handledMessageIds: string[];
  conversations: Record<string, PhotonConversationRecord>;
}

export class PhotonStateStore {
  private cursorValue = 0;
  private readonly handledIds: string[] = [];
  private readonly handledSet = new Set<string>();
  private readonly conversations = new Map<string, PhotonConversationRecord>();

  constructor(
    private readonly stateFile: string | undefined,
    private readonly projectId: string,
  ) {
    this.load();
  }

  get cursor(): number {
    return this.cursorValue;
  }

  advanceCursor(seq: number): void {
    if (typeof seq === 'number' && Number.isFinite(seq) && seq > this.cursorValue) {
      this.cursorValue = seq;
      this.persist();
    }
  }

  hasHandledMessage(messageId: string): boolean {
    return this.handledSet.has(messageId);
  }

  markHandledMessage(messageId: string): void {
    if (!messageId || this.handledSet.has(messageId)) return;
    this.handledSet.add(messageId);
    this.handledIds.push(messageId);
    while (this.handledIds.length > HANDLED_MESSAGE_IDS_MAX) {
      const oldest = this.handledIds.shift();
      if (oldest) this.handledSet.delete(oldest);
    }
    this.persist();
  }

  getConversation(key: string): PhotonConversationRecord | undefined {
    return this.conversations.get(key);
  }

  setConversation(key: string, record: PhotonConversationRecord): void {
    if (this.conversations.has(key)) this.conversations.delete(key);
    this.conversations.set(key, record);
    while (this.conversations.size > CONVERSATIONS_MAX) {
      const oldest = this.conversations.keys().next().value;
      if (oldest !== undefined) this.conversations.delete(oldest);
    }
    this.persist();
  }

  deleteConversation(key: string): void {
    if (this.conversations.delete(key)) {
      this.persist();
    }
  }

  private load(): void {
    if (!this.stateFile || !fs.existsSync(this.stateFile)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) as Partial<PersistedState>;
      if (raw.projectId !== this.projectId) return;
      if (typeof raw.cursor === 'number' && Number.isFinite(raw.cursor) && raw.cursor >= 0) {
        this.cursorValue = raw.cursor;
      }
      if (Array.isArray(raw.handledMessageIds)) {
        for (const id of raw.handledMessageIds.slice(-HANDLED_MESSAGE_IDS_MAX)) {
          if (typeof id === 'string' && id && !this.handledSet.has(id)) {
            this.handledSet.add(id);
            this.handledIds.push(id);
          }
        }
      }
      if (raw.conversations && typeof raw.conversations === 'object') {
        for (const [k, v] of Object.entries(raw.conversations)) {
          if (
            v &&
            typeof v.spaceId === 'string' &&
            typeof v.agentUserId === 'string' &&
            typeof v.platform === 'string' &&
            SUPPORTED_PLATFORM_SET.has(v.platform)
          ) {
            this.conversations.set(k, v);
          }
        }
      }
    } catch (err) {
      log.warn('Photon: failed to load state file, starting fresh', { stateFile: this.stateFile, err });
    }
  }

  private persist(): void {
    if (!this.stateFile) return;
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const payload: PersistedState = {
        projectId: this.projectId,
        cursor: this.cursorValue,
        handledMessageIds: this.handledIds,
        conversations: Object.fromEntries(this.conversations),
      };
      const tmp = `${this.stateFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, this.stateFile);
    } catch (err) {
      log.warn('Photon: failed to persist state file', { stateFile: this.stateFile, err });
    }
  }
}

// ---------------------------------------------------------------------------
// Pure normalization & parsing helpers (exported for unit tests)
// ---------------------------------------------------------------------------

export function normalizePhotonOrigin(raw?: string): string {
  return (raw?.trim() || DEFAULT_PHOTON_API_ORIGIN).replace(/\/+$/, '');
}

/**
 * Normalize a Photon handle (E.164 phone, email, Telegram handle/id, or Space id).
 */
export function normalizePhotonHandle(raw: string, platform?: PhotonPlatform): string {
  let value = raw.trim();
  if (/^photon:/i.test(value)) value = value.slice('photon:'.length).trim();
  if (/^user:/i.test(value)) value = value.slice('user:'.length).trim();
  if (!value) return '';
  if (value === '*') return '*';
  if (value.startsWith('group:')) return value;

  // Explicit sub-platform prefix, e.g. telegram:123456789 or sms:+14155550100
  const colonIdx = value.indexOf(':');
  if (colonIdx > 0) {
    const prefix = value.slice(0, colonIdx).toLowerCase();
    const rest = value.slice(colonIdx + 1).trim();
    if (SUPPORTED_PLATFORM_SET.has(prefix) && rest) {
      if (prefix === 'telegram') {
        const cleanTg = rest.replace(/^@/, '');
        return `telegram:${cleanTg}`;
      }
      return normalizePhotonHandle(rest, prefix as PhotonPlatform);
    }
  }

  // Email address (contains @ with a domain)
  if (EMAIL_RE.test(value)) {
    return value.toLowerCase();
  }

  // Telegram @username or numeric user id
  if (platform === 'telegram') {
    if (value.startsWith('@')) return `telegram:${value.slice(1)}`;
    if (!value.startsWith('+')) return `telegram:${value}`;
  }
  if (value.startsWith('@') && !value.includes('.')) {
    return `telegram:${value.slice(1)}`;
  }

  // Phone number formatting cleanup (+1 (415) 555-0100 -> +14155550100)
  if (/^\+?[\d\s().-]+$/.test(value)) {
    const digits = value.replace(/[^\d+]/g, '');
    const e164 = digits.startsWith('+') ? digits : `+${digits}`;
    if (E164_RE.test(e164)) return e164;
  }

  return value;
}

export function parseAllowedUsers(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const normalized = normalizePhotonHandle(part);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

export function parseConfiguredPlatforms(raw: string | undefined): Set<PhotonPlatform> {
  if (!raw?.trim()) return new Set(PHOTON_SUPPORTED_PLATFORMS);
  const out = new Set<PhotonPlatform>();
  for (const item of raw.split(',')) {
    const p = item.trim().toLowerCase();
    if (SUPPORTED_PLATFORM_SET.has(p)) out.add(p as PhotonPlatform);
  }
  return out.size > 0 ? out : new Set(PHOTON_SUPPORTED_PLATFORMS);
}

export interface ParsedPhotonTarget {
  platform?: PhotonPlatform;
  handle: string;
  spaceId?: string;
}

/** Parse a NanoClaw platformId back into a Photon target (handle or Space id). */
export function parsePhotonTarget(platformId: string): ParsedPhotonTarget {
  let raw = platformId.trim();
  if (raw.startsWith('photon:')) raw = raw.slice('photon:'.length);
  if (raw.startsWith('group:')) {
    const spaceId = raw.slice('group:'.length).trim();
    return { handle: raw, spaceId };
  }
  if (raw.startsWith('pho_spc_')) {
    return { handle: raw, spaceId: raw };
  }
  const colonIdx = raw.indexOf(':');
  if (colonIdx > 0) {
    const prefix = raw.slice(0, colonIdx).toLowerCase();
    const rest = raw.slice(colonIdx + 1).trim();
    if (SUPPORTED_PLATFORM_SET.has(prefix) && rest) {
      return {
        platform: prefix as PhotonPlatform,
        handle: prefix === 'telegram' ? rest.replace(/^@/, '') : normalizePhotonHandle(rest, prefix as PhotonPlatform),
      };
    }
  }
  const normalized = normalizePhotonHandle(raw);
  return { handle: normalized };
}

export interface PhotonInboundAttachmentRef {
  attachmentId: string;
  kind: 'attachment' | 'voice';
}

export interface ParsedPhotonInbound {
  messageId: string;
  platform: PhotonPlatform;
  platformId: string;
  isGroup: boolean;
  senderHandle: string;
  senderName: string;
  spaceId: string;
  agentUserId: string;
  agentHandle?: string;
  text: string;
  attachments: PhotonInboundAttachmentRef[];
  unsupported: string[];
  timestamp: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Strip basic HTML tags and decode core entities when an email arrives as HTML-only. */
export function stripHtmlToPlain(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractPartsContent(
  content: Record<string, unknown>,
  texts: string[],
  attachments: PhotonInboundAttachmentRef[],
  unsupported: string[],
): void {
  const type = asNonEmptyString(content.type) ?? 'unknown';
  if (SIGNAL_CONTENT_TYPES.has(type) || type === 'message.delete') {
    return;
  }
  if (type === 'group' && Array.isArray(content.parts)) {
    const parts = content.parts.map(asRecord).filter((p): p is Record<string, unknown> => Boolean(p));
    // Email multipart/alternative arrives as a group with plain + html text parts;
    // prefer the plain part so the body is not duplicated.
    const hasPlainText = parts.some(
      (p) => p.type === 'text' && (p.format === 'plain' || p.format === undefined) && typeof p.text === 'string',
    );
    for (const part of parts) {
      if (part.type === 'text' && part.format === 'html' && hasPlainText) continue;
      extractPartsContent(part, texts, attachments, unsupported);
    }
    return;
  }
  if (type === 'message.update') {
    const inner = asRecord(content.content);
    if (inner) extractPartsContent(inner, texts, attachments, unsupported);
    return;
  }
  if (type === 'text' && typeof content.text === 'string') {
    const format = asNonEmptyString(content.format);
    const body = format === 'html' ? stripHtmlToPlain(content.text) : content.text;
    if (body) texts.push(body);
    return;
  }
  if ((type === 'attachment' || type === 'voice') && asNonEmptyString(content.attachmentId)) {
    attachments.push({ attachmentId: content.attachmentId as string, kind: type });
    return;
  }
  if (type === 'reaction' && asNonEmptyString(content.reaction)) {
    texts.push(`[Reaction: ${content.reaction as string}]`);
    return;
  }
  unsupported.push(type);
}

/** Resolve NanoClaw platformId + senderHandle for a Photon message. */
export function resolvePhotonInboundIdentity(
  platform: PhotonPlatform,
  space: Record<string, unknown>,
  sentBy: Record<string, unknown>,
): { platformId: string; senderHandle: string; isGroup: boolean } | null {
  const spaceId = asNonEmptyString(space.id);
  if (!spaceId) return null;
  const rawSender = asNonEmptyString(sentBy.handle) ?? asNonEmptyString(sentBy.id);
  if (!rawSender) return null;

  const senderHandle = normalizePhotonHandle(rawSender, platform);
  if (!senderHandle) return null;

  const isGroup = space.kind === 'group';
  const rawPlatformId = isGroup ? `group:${spaceId}` : senderHandle;
  const platformId = namespacedPlatformId('photon', rawPlatformId);
  return { platformId, senderHandle, isGroup };
}

/**
 * Parse a Photon 2.0 Socket.IO/webhook event into a normalized inbound turn.
 * Returns null for non-message events, unsupported platforms, agent echoes,
 * and signal-only frames (typing / read receipts / deletions).
 */
export function parsePhotonInboundEvent(
  rawEvent: unknown,
  enabledPlatforms: ReadonlySet<PhotonPlatform> = new Set(PHOTON_SUPPORTED_PLATFORMS),
): ParsedPhotonInbound | null {
  const event = asRecord(rawEvent);
  if (!event || event.type !== 'message.received') return null;

  const data = asRecord(event.data);
  const message = asRecord(data?.object);
  if (!message) return null;

  const messageId = asNonEmptyString(message.id);
  const rawPlatform = asNonEmptyString(message.platform);
  if (!messageId || !rawPlatform || !SUPPORTED_PLATFORM_SET.has(rawPlatform)) return null;
  const platform = rawPlatform as PhotonPlatform;
  if (!enabledPlatforms.has(platform)) return null;

  const sentBy = asRecord(message.sentBy);
  const receivedBy = asRecord(message.receivedBy);
  const space = asRecord(message.space);
  if (!sentBy || !receivedBy || !space) return null;

  // Respond only to human senders; never echo agent messages.
  if (sentBy.kind !== 'human') return null;
  const agentUserId = asNonEmptyString(receivedBy.id);
  if (!agentUserId || sentBy.id === agentUserId) return null;

  const content = asRecord(message.content);
  if (!content) return null;
  const topType = asNonEmptyString(content.type);
  if (topType && SIGNAL_CONTENT_TYPES.has(topType)) return null;

  const identity = resolvePhotonInboundIdentity(platform, space, sentBy);
  if (!identity) return null;

  const texts: string[] = [];
  const attachments: PhotonInboundAttachmentRef[] = [];
  const unsupported: string[] = [];
  extractPartsContent(content, texts, attachments, unsupported);

  // Prepend email subject when present so the agent sees the thread topic.
  if (platform === 'email') {
    const metadata = asRecord(content.metadata);
    const emailMeta = asRecord(metadata?.email);
    const subject = asNonEmptyString(emailMeta?.subject);
    if (subject) {
      texts.unshift(`Subject: ${subject}`);
    }
  }

  let text = texts.join('\n').trim();
  if (!text && attachments.length === 0) {
    if (unsupported.length > 0) {
      text = `[Unsupported Photon content: ${unsupported.join(', ')}]`;
    } else {
      return null;
    }
  }

  const createdAt = asNonEmptyString(message.createdAt);
  const parsedMs = createdAt ? Date.parse(createdAt) : NaN;
  const timestamp = Number.isFinite(parsedMs) ? new Date(parsedMs).toISOString() : new Date().toISOString();
  const senderName = asNonEmptyString(sentBy.name) ?? identity.senderHandle;

  return {
    messageId,
    platform,
    platformId: identity.platformId,
    isGroup: identity.isGroup,
    senderHandle: identity.senderHandle,
    senderName,
    spaceId: space.id as string,
    agentUserId,
    agentHandle: asNonEmptyString(receivedBy.handle),
    text,
    attachments,
    unsupported,
    timestamp,
  };
}

export function optionToCommand(option: string): string {
  return '/' + option.toLowerCase().replace(/\s+/g, '-');
}

export function photonReactionEmoji(emoji: string): string {
  return REACTION_EMOJI_ALIASES[emoji] ?? emoji;
}

export function photonReactionTargetId(messageId: string): string {
  return messageId.replace(/:ag-[A-Za-z0-9-]+$/, '');
}

export function attachmentFilename(
  attachmentId: string,
  kind: 'attachment' | 'voice',
  filename?: string,
  contentType?: string,
): string {
  if (filename && isSafeAttachmentName(filename)) return filename;
  const ext = (contentType && MIME_EXT[contentType.toLowerCase()]) || (kind === 'voice' ? '.caf' : '');
  const stem = kind === 'voice' ? 'voice' : 'attachment';
  const cleanId = attachmentId.replace(/[^A-Za-z0-9._-]/g, '') || String(Date.now());
  return `${stem}-${cleanId}${ext}`;
}

export function inferContentType(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  return EXT_MIME[ext] ?? 'application/octet-stream';
}

export function chunkText(text: string, limit = OUTBOUND_TEXT_CHUNK): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > limit) {
    let cut = remaining.lastIndexOf('\n', limit);
    if (cut <= 0) cut = remaining.lastIndexOf(' ', limit);
    if (cut <= 0) cut = limit;
    chunks.push(remaining.slice(0, cut).trimEnd());
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining.length > 0) chunks.push(remaining);
  return chunks;
}

export interface PhotonStagedAttachment {
  type: string;
  name: string;
  mimeType?: string;
  size: number;
  data: string;
}

function extractProblemCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const body = (err as { body?: unknown }).body;
  if (typeof body !== 'object' || body === null) return undefined;
  const code = (body as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function describePhotonError(err: unknown): string {
  if (
    typeof err === 'object' &&
    err !== null &&
    'status' in err &&
    typeof (err as { status: unknown }).status === 'number'
  ) {
    const status = (err as { status: number }).status;
    const code = extractProblemCode(err);
    const reqId = (err as { requestId?: unknown }).requestId;
    const msg = err instanceof Error ? err.message : String(err);
    return `Photon HTTP ${status}${code ? ` ${code}` : ''}: ${msg}${typeof reqId === 'string' ? ` (request ${reqId})` : ''}`;
  }
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Automatic owner DM wiring for PHOTON_ALLOWED_USERS
// ---------------------------------------------------------------------------

export interface WirePhotonAllowedUsersOptions {
  allowedUsers: string[];
  agentGroupFolder?: string;
  agentName?: string;
}

export interface WirePhotonAllowedUsersResult {
  agentGroupId: string;
  wiredPlatformIds: string[];
}

function generateRowId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Idempotently ensure every concrete handle in PHOTON_ALLOWED_USERS has a
 * NanoClaw user row, owner role, and DM messaging_group wired to the primary
 * agent group. Wildcard '*' entries are skipped (cannot pre-address a DM).
 */
export async function wirePhotonAllowedUsers(
  opts: WirePhotonAllowedUsersOptions,
): Promise<WirePhotonAllowedUsersResult | null> {
  const handles = opts.allowedUsers.filter((h) => h && h !== '*');
  if (handles.length === 0) return null;

  const now = new Date().toISOString();
  const folder = opts.agentGroupFolder?.trim() || 'main';
  const agentName = opts.agentName?.trim() || 'NanoClaw';

  // Reuse an existing agent group if present (e.g. created by cli-agent or init-first-agent),
  // otherwise bootstrap the default 'main' group.
  let ag: AgentGroup | undefined = await getAgentGroupByFolder(folder);
  if (!ag) {
    const allGroups = await getAllAgentGroups();
    ag = allGroups[0];
  }
  if (!ag) {
    const agId = generateRowId('ag');
    await createAgentGroup({
      id: agId,
      name: agentName,
      folder,
      agent_provider: null,
      created_at: now,
    });
    ag = (await getAgentGroupByFolder(folder))!;
    await ensureContainerConfig(ag.id);
    stageGroupPersona(
      path.resolve(GROUPS_DIR, folder),
      `# ${agentName}\n\nYou are ${agentName}, a personal NanoClaw assistant connected via Photon. Keep replies helpful and concise.`,
    );
  } else {
    await ensureContainerConfig(ag.id);
  }

  const wiredPlatformIds: string[] = [];
  for (const handle of handles) {
    const userId = `photon:${handle}`;
    await upsertUser({
      id: userId,
      kind: 'photon',
      display_name: handle,
      created_at: now,
    });

    const roles = await getUserRoles(userId);
    if (!roles.some((r) => r.role === 'owner' && r.agent_group_id === null)) {
      await grantRole({
        user_id: userId,
        role: 'owner',
        agent_group_id: null,
        granted_by: null,
        granted_at: now,
      });
    }
    await updateContainerConfigScalars(ag.id, { cli_scope: 'global' });

    await addMember({
      user_id: userId,
      agent_group_id: ag.id,
      added_by: null,
      added_at: now,
    });

    const platformId = namespacedPlatformId('photon', handle);
    let mg: MessagingGroup | undefined = await getMessagingGroupByPlatform('photon', platformId);
    if (!mg) {
      const mgId = generateRowId('mg');
      const unknownSenderPolicy = hasDeclaredChannelDefaults('photon', 'photon')
        ? resolveUnknownSenderPolicy('photon', false, 'photon')
        : 'strict';
      await createMessagingGroup({
        id: mgId,
        channel_type: 'photon',
        platform_id: platformId,
        name: `Photon DM (${handle})`,
        is_group: 0,
        unknown_sender_policy: unknownSenderPolicy,
        denied_at: null,
        created_at: now,
      });
      mg = (await getMessagingGroupByPlatform('photon', platformId))!;
    }

    const existingWiring = await getMessagingGroupAgentByPair(mg.id, ag.id);
    if (!existingWiring) {
      const resolved = hasDeclaredChannelDefaults('photon', 'photon')
        ? resolveWiringDefaults('photon', false, ag.name, 'photon')
        : undefined;
      await createMessagingGroupAgent({
        id: generateRowId('mga'),
        messaging_group_id: mg.id,
        agent_group_id: ag.id,
        engage_mode: resolved?.engage_mode ?? 'pattern',
        engage_pattern: resolved?.engage_pattern ?? '.',
        sender_scope: 'all',
        ignored_message_policy: 'drop',
        session_mode: resolved?.session_mode ?? 'shared',
        ...(resolved?.threads !== undefined && resolved?.threads !== null ? { threads: resolved.threads } : {}),
        priority: 0,
        created_at: now,
      });
    }
    wiredPlatformIds.push(platformId);
  }

  return { agentGroupId: ag.id, wiredPlatformIds };
}

/**
 * When PHOTON_ALLOWED_USERS includes '*', ensure a public DM wiring exists for
 * an inbound direct message without granting owner/admin privileges to the sender.
 */
export async function ensureWildcardPhotonDmWiring(platformId: string): Promise<void> {
  const existingMg = await getMessagingGroupByPlatform('photon', platformId);
  if (existingMg) {
    const existingAgents = await getMessagingGroupAgents(existingMg.id);
    if (existingAgents.length > 0) return;
  }

  const now = new Date().toISOString();
  let ag: AgentGroup | undefined = await getAgentGroupByFolder('main');
  if (!ag) {
    const allGroups = await getAllAgentGroups();
    ag = allGroups[0];
  }
  if (!ag) {
    const agId = generateRowId('ag');
    await createAgentGroup({
      id: agId,
      name: 'NanoClaw',
      folder: 'main',
      agent_provider: null,
      created_at: now,
    });
    ag = (await getAgentGroupByFolder('main'))!;
    await ensureContainerConfig(ag.id);
  }

  let mg = existingMg;
  if (!mg) {
    await createMessagingGroup({
      id: generateRowId('mg'),
      channel_type: 'photon',
      platform_id: platformId,
      name: `Photon Public DM (${platformId})`,
      is_group: 0,
      unknown_sender_policy: 'public',
      denied_at: null,
      created_at: now,
    });
    mg = (await getMessagingGroupByPlatform('photon', platformId))!;
  }

  const existingWiring = await getMessagingGroupAgentByPair(mg.id, ag.id);
  if (!existingWiring) {
    await createMessagingGroupAgent({
      id: generateRowId('mga'),
      messaging_group_id: mg.id,
      agent_group_id: ag.id,
      engage_mode: 'pattern',
      engage_pattern: '.',
      sender_scope: 'all',
      ignored_message_policy: 'drop',
      session_mode: 'shared',
      priority: 0,
      created_at: now,
    });
  }
}

// ---------------------------------------------------------------------------
// Photon 2.0 ChannelAdapter implementation
// ---------------------------------------------------------------------------

export function createPhotonV2Adapter(
  config: PhotonV2Config,
  loadRuntime: PhotonRuntimeLoader = defaultPhotonLoader,
): ChannelAdapter {
  let setupConfig!: ChannelSetup;
  let runtime: PhotonRuntimeBundle | null = null;
  let client: PhotonSdkClient | null = null;
  let socket: PhotonSocket | null = null;
  let subscribed = false;
  let shuttingDown = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

  const state = new PhotonStateStore(config.stateFile, config.projectId);
  const pendingQuestions = new Map<string, { questionId: string; options: NormalizedOption[] }>();
  const answersInFlight = new Map<string, Promise<void>>();

  function rememberInboundConversation(parsed: ParsedPhotonInbound): void {
    const record: PhotonConversationRecord = {
      spaceId: parsed.spaceId,
      agentUserId: parsed.agentUserId,
      agentHandle: parsed.agentHandle,
      platform: parsed.platform,
      lastMessageId: parsed.messageId,
    };
    state.setConversation(parsed.platformId, record);
    state.setConversation(`${parsed.platform}:${parsed.senderHandle}`, record);
    state.setConversation(`group:${parsed.spaceId}`, record);
    state.setConversation(parsed.spaceId, record);
  }

  async function findImessageLineForPeer(peerHandle: string): Promise<string | undefined> {
    if (!client) return undefined;
    let pageToken: string | undefined;
    do {
      const page = await client.projects.platforms.imessage.assignments.list({
        path: { projectId: config.projectId },
        ...(pageToken ? { query: { pageToken } } : {}),
      });
      for (const a of page.assignments) {
        if (!a.releasedAt && a.platform === 'imessage' && normalizePhotonHandle(a.handle, 'imessage') === peerHandle) {
          return a.assignedPhoneNumber;
        }
      }
      pageToken = page.nextPageToken;
    } while (pageToken);

    pageToken = undefined;
    do {
      const page = await client.projects.platforms.listResources({
        path: { projectId: config.projectId },
        ...(pageToken ? { query: { pageToken } } : {}),
      });
      for (const r of page.resources) {
        const phone = r.detail?.phoneNumber;
        if (r.state === 'active' && r.abilities.includes('imessage') && typeof phone === 'string' && phone) {
          return phone;
        }
      }
      pageToken = page.nextPageToken;
    } while (pageToken);

    return undefined;
  }

  async function findAgentUserForPlatform(platform: PhotonPlatform): Promise<PhotonUserItem | undefined> {
    if (!client) return undefined;
    let pageToken: string | undefined;
    do {
      const page = await client.projects.listUsers({
        path: { id: config.projectId },
        query: { platform, pageSize: 100, ...(pageToken ? { pageToken } : {}) },
      });
      const agent = page.items.find((u) => u.kind === 'agent' && u.platform === platform);
      if (agent) return agent;
      pageToken = page.nextPageToken;
    } while (pageToken);

    pageToken = undefined;
    do {
      const page = await client.projects.platforms.listResources({
        path: { projectId: config.projectId },
        ...(pageToken ? { query: { pageToken } } : {}),
      });
      for (const r of page.resources) {
        if (r.state !== 'active') continue;
        const phone = r.detail?.phoneNumber;
        if (
          (platform === 'sms' || platform === 'whatsapp_business') &&
          typeof phone === 'string' &&
          phone &&
          r.abilities.some((ab) => ab.includes('sms') || ab.includes('whatsapp'))
        ) {
          return client.projects.createOrGetUser({
            path: { id: config.projectId },
            body: { handle: phone, platform },
          });
        }
      }
      pageToken = page.nextPageToken;
    } while (pageToken);

    return undefined;
  }

  async function resolveColdConversation(platformId: string): Promise<PhotonConversationRecord> {
    if (!client) throw new Error('Photon client not initialized');
    const parsed = parsePhotonTarget(platformId);
    if (parsed.spaceId) {
      throw new Error(
        `Photon Space ${parsed.spaceId} has no cached sender identity yet — wait for an inbound message in that group first.`,
      );
    }

    const candidatePlatforms: PhotonPlatform[] = parsed.platform
      ? [parsed.platform]
      : parsed.handle.startsWith('telegram:')
        ? ['telegram']
        : EMAIL_RE.test(parsed.handle)
          ? ['email', 'imessage']
          : ['imessage', 'sms', 'whatsapp_business'];

    for (const platform of candidatePlatforms) {
      if (!config.platforms.has(platform)) continue;
      if (platform === 'imessage') {
        const line = await findImessageLineForPeer(parsed.handle);
        if (!line) continue;
        const agentUser = await client.projects.createOrGetUser({
          path: { id: config.projectId },
          body: { handle: line, platform: 'imessage' },
        });
        const peerUser = await client.projects.createOrGetUser({
          path: { id: config.projectId },
          body: { handle: parsed.handle, platform: 'imessage' },
        });
        const space = await client.projects.createOrGetSpace({
          path: { id: config.projectId },
          headers: { 'idempotency-key': `nanoclaw-space:imessage:${agentUser.id}:${peerUser.id}` },
          body: { platform: 'imessage', participantIds: [agentUser.id, peerUser.id] },
        });
        const record: PhotonConversationRecord = {
          spaceId: space.id,
          agentUserId: agentUser.id,
          agentHandle: line,
          platform: 'imessage',
        };
        state.setConversation(platformId, record);
        return record;
      }

      const agentUser = await findAgentUserForPlatform(platform);
      if (!agentUser) continue;
      const peerHandle = platform === 'telegram' ? parsed.handle.replace(/^telegram:/, '') : parsed.handle;
      const peerUser = await client.projects.createOrGetUser({
        path: { id: config.projectId },
        body: { handle: peerHandle, platform },
      });
      const space = await client.projects.createOrGetSpace({
        path: { id: config.projectId },
        headers: { 'idempotency-key': `nanoclaw-space:${platform}:${agentUser.id}:${peerUser.id}` },
        body: { platform, participantIds: [agentUser.id, peerUser.id] },
      });
      const record: PhotonConversationRecord = {
        spaceId: space.id,
        agentUserId: agentUser.id,
        agentHandle: agentUser.handle,
        platform,
      };
      state.setConversation(platformId, record);
      return record;
    }

    throw new Error(
      `Photon project ${config.projectId} has no active line/sender able to reach ${platformId}. ` +
        'For shared iMessage lines, ask the recipient to text their assigned Photon number once first.',
    );
  }

  async function withConversation<T>(
    platformId: string,
    fn: (conversation: PhotonConversationRecord) => Promise<T>,
  ): Promise<T> {
    const cached = state.getConversation(platformId) ?? state.getConversation(parsePhotonTarget(platformId).handle);
    const initial = cached ?? (await resolveColdConversation(platformId));
    try {
      return await fn(initial);
    } catch (err) {
      const code = extractProblemCode(err);
      if (!code || !STALE_CONVERSATION_CODES.has(code)) {
        throw err;
      }
      state.deleteConversation(platformId);
      state.deleteConversation(parsePhotonTarget(platformId).handle);
      const refreshed = await resolveColdConversation(platformId);
      return fn(refreshed);
    }
  }

  function settleSentMessage(sent: PhotonSentMessage): string | undefined {
    const source = sent.platform === 'UNKNOWN' && sent.raw ? sent.raw : sent;
    if (source.status === 'failed') {
      const code = source.failure?.code;
      const detail = source.failure?.message;
      throw new Error(`Photon message delivery failed${code ? ` (${code})` : ''}${detail ? `: ${detail}` : ''}`);
    }
    return typeof source.id === 'string' && source.id ? source.id : undefined;
  }

  async function callPhotonWrite<T>(fn: () => Promise<T>): Promise<T | undefined> {
    try {
      return await fn();
    } catch (err) {
      if (
        runtime &&
        err instanceof runtime.api.ResponseValidationError &&
        (err as { status?: number }).status === 202
      ) {
        return undefined;
      }
      throw err;
    }
  }

  async function downloadInboundAttachment(
    ref: PhotonInboundAttachmentRef,
  ): Promise<{ staged?: PhotonStagedAttachment; failure?: string }> {
    if (!client) return { failure: `[${ref.kind} unavailable — Photon client offline]` };
    let lastErr: unknown;
    for (let attempt = 1; attempt <= MEDIA_READ_ATTEMPTS; attempt++) {
      try {
        const meta = await client.projects.getAttachment({
          path: { id: config.projectId, attachmentId: ref.attachmentId },
        });
        if (typeof meta.sizeBytes === 'number' && meta.sizeBytes > config.maxInlineAttachmentBytes) {
          const mb = (meta.sizeBytes / (1024 * 1024)).toFixed(1);
          const capMb = (config.maxInlineAttachmentBytes / (1024 * 1024)).toFixed(0);
          return {
            failure: `[${ref.kind}${meta.filename ? ` "${meta.filename}"` : ''} skipped — ${mb} MB exceeds ${capMb} MB limit]`,
          };
        }
        const blob = await client.projects.downloadAttachment({
          path: { id: config.projectId, attachmentId: ref.attachmentId },
        });
        const bytes = Buffer.from(await blob.arrayBuffer());
        if (bytes.byteLength > config.maxInlineAttachmentBytes) {
          const mb = (bytes.byteLength / (1024 * 1024)).toFixed(1);
          const capMb = (config.maxInlineAttachmentBytes / (1024 * 1024)).toFixed(0);
          return {
            failure: `[${ref.kind}${meta.filename ? ` "${meta.filename}"` : ''} skipped — ${mb} MB exceeds ${capMb} MB limit]`,
          };
        }
        const mimeType = meta.contentType || blob.type || 'application/octet-stream';
        return {
          staged: {
            type: ref.kind,
            name: attachmentFilename(ref.attachmentId, ref.kind, meta.filename, mimeType),
            mimeType,
            size: bytes.byteLength,
            data: bytes.toString('base64'),
          },
        };
      } catch (err) {
        lastErr = err;
        if (attempt < MEDIA_READ_ATTEMPTS) {
          await new Promise((r) => setTimeout(r, MEDIA_READ_RETRY_BASE_MS * 2 ** (attempt - 1)));
        }
      }
    }
    log.warn('Photon: inbound attachment download failed after retries', {
      attachmentId: ref.attachmentId,
      err: describePhotonError(lastErr),
    });
    return { failure: `[${ref.kind} could not be downloaded]` };
  }

  async function deliverText(platformId: string, text: string, deliveryKeyBase?: string): Promise<string | undefined> {
    const chunks = chunkText(text);
    const keyRoot = deliveryKeyBase ?? randomUUID();
    return withConversation(platformId, async (conversation) => {
      let firstId: string | undefined;
      for (let i = 0; i < chunks.length; i++) {
        const sent = await callPhotonWrite(() =>
          client!.projects.sendMessage({
            path: { id: config.projectId },
            headers: { 'idempotency-key': `nanoclaw-send:${keyRoot}:${i}` },
            body: {
              spaceId: conversation.spaceId,
              senderId: conversation.agentUserId,
              ...(conversation.platform === 'email' && conversation.lastMessageId
                ? { parentMessageId: conversation.lastMessageId }
                : {}),
              content: { type: 'text', format: 'plain', text: chunks[i]! },
            },
          }),
        );
        const msgId = sent ? settleSentMessage(sent) : undefined;
        if (i === 0) firstId = msgId;
      }
      return firstId;
    });
  }

  async function deliverFiles(
    platformId: string,
    files: OutboundFile[],
    deliveryKeyBase?: string,
  ): Promise<string | undefined> {
    const keyRoot = deliveryKeyBase ?? randomUUID();
    return withConversation(platformId, async (conversation) => {
      let firstId: string | undefined;
      for (let i = 0; i < files.length; i++) {
        const file = files[i]!;
        const safeName = file.filename.replace(/[/\\\0]/g, '_') || `attachment-${i}`;
        const contentType = inferContentType(safeName);
        const uploadBody = new File([new Uint8Array(file.data)], safeName, { type: contentType });
        const uploaded = await client!.projects.uploadAttachment({
          path: { id: config.projectId },
          headers: { 'idempotency-key': `nanoclaw-upload:${keyRoot}:${i}` },
          body: uploadBody,
        });
        const sent = await callPhotonWrite(() =>
          client!.projects.sendMessage({
            path: { id: config.projectId },
            headers: { 'idempotency-key': `nanoclaw-file:${keyRoot}:${i}` },
            body: {
              spaceId: conversation.spaceId,
              senderId: conversation.agentUserId,
              ...(conversation.platform === 'email' && conversation.lastMessageId
                ? { parentMessageId: conversation.lastMessageId }
                : {}),
              content: { type: 'attachment', attachmentId: uploaded.id },
            },
          }),
        );
        const msgId = sent ? settleSentMessage(sent) : undefined;
        if (i === 0) firstId = msgId;
      }
      return firstId;
    });
  }

  function answerQuestion(
    platformId: string,
    pending: { questionId: string; options: NormalizedOption[] },
    matched: NormalizedOption,
    senderUserId: string,
  ): void {
    const run = async (): Promise<void> => {
      if (pendingQuestions.get(platformId) !== pending) return;
      const result: unknown = await setupConfig.onAction(pending.questionId, matched.value, senderUserId, {
        platformId,
        threadId: null,
      });
      const outcome = result === undefined ? 'accepted' : result;
      const closes = outcome === 'accepted' || outcome === 'closed';
      if (closes && pendingQuestions.get(platformId) === pending) {
        pendingQuestions.delete(platformId);
      }
      if (outcome === 'accepted') {
        await deliverText(platformId, matched.selectedLabel).catch((err) => {
          log.debug('Photon: failed to send question confirmation', { platformId, err: describePhotonError(err) });
        });
      }
    };
    const earlier = answersInFlight.get(platformId);
    const turn = earlier ? earlier.then(() => (shuttingDown ? undefined : run())) : run();
    const settled = turn.catch((err) => {
      log.error('Photon: error answering pending question', {
        platformId,
        questionId: pending.questionId,
        err: describePhotonError(err),
      });
    });
    answersInFlight.set(platformId, settled);
    void settled.then(() => {
      if (answersInFlight.get(platformId) === settled) answersInFlight.delete(platformId);
    });
  }

  async function handlePhotonDelivery(rawEvent: unknown): Promise<void> {
    const parsed = parsePhotonInboundEvent(rawEvent, config.platforms);
    if (!parsed) return;

    if (state.hasHandledMessage(parsed.messageId)) {
      log.debug('Photon: skipping duplicate message delivery', { messageId: parsed.messageId });
      return;
    }

    rememberInboundConversation(parsed);

    // Best-effort read receipt where supported (iMessage / WhatsApp / Telegram).
    if (client) {
      await client.projects
        .markMessageRead({
          path: { id: config.projectId, messageId: parsed.messageId },
          headers: { 'idempotency-key': `nanoclaw-read:${parsed.messageId}` },
        })
        .catch((err) => {
          const code = extractProblemCode(err);
          if (!code || !NON_FATAL_SIGNAL_CODES.has(code)) {
            log.debug('Photon: markMessageRead failed', {
              messageId: parsed.messageId,
              err: describePhotonError(err),
            });
          }
        });
    }

    const stagedAttachments: PhotonStagedAttachment[] = [];
    const failures: string[] = [];
    for (const ref of parsed.attachments) {
      const outcome = await downloadInboundAttachment(ref);
      if (outcome.staged) stagedAttachments.push(outcome.staged);
      if (outcome.failure) failures.push(outcome.failure);
    }

    const textParts = [
      parsed.text,
      ...failures,
      ...(parsed.unsupported.length > 0 && parsed.text
        ? [`[Unsupported Photon content: ${parsed.unsupported.join(', ')}]`]
        : []),
    ].filter(Boolean);
    const finalText = textParts.join('\n').trim();
    if (!finalText && stagedAttachments.length === 0) {
      state.markHandledMessage(parsed.messageId);
      return;
    }

    if (!parsed.isGroup && config.autoWire && config.allowedUsers.includes('*')) {
      try {
        getDb();
        await ensureWildcardPhotonDmWiring(parsed.platformId);
      } catch (_err) {
        // Central DB inactive in isolated adapter unit tests
      }
    }

    setupConfig.onMetadata(parsed.platformId, undefined, parsed.isGroup);

    const namespacedSender = `photon:${parsed.senderHandle}`;
    const pending = pendingQuestions.get(parsed.platformId);
    if (pending && finalText.startsWith('/')) {
      const cmd = finalText.toLowerCase();
      const matched = pending.options.find((o) => optionToCommand(o.label) === cmd);
      if (matched) {
        state.markHandledMessage(parsed.messageId);
        answerQuestion(parsed.platformId, pending, matched, namespacedSender);
        return;
      }
    }

    const inbound: InboundMessage = {
      id: parsed.messageId,
      kind: 'chat',
      isMention: parsed.isGroup ? undefined : true,
      isGroup: parsed.isGroup,
      content: {
        text: finalText,
        sender: parsed.senderHandle,
        senderId: namespacedSender,
        senderName: parsed.senderName,
        platform: parsed.platform,
        isGroup: parsed.isGroup,
        ...(stagedAttachments.length > 0 ? { attachments: stagedAttachments } : {}),
      },
      timestamp: parsed.timestamp,
    };

    await setupConfig.onInbound(parsed.platformId, null, inbound);
    state.markHandledMessage(parsed.messageId);
    log.info('Photon message received', {
      platform: parsed.platform,
      platformId: parsed.platformId,
      isGroup: parsed.isGroup,
    });
  }

  function startEventStream(): void {
    if (!runtime) return;
    let epoch = 0;
    let pendingCount = 0;
    let queue: Promise<void> = Promise.resolve();

    const sock = runtime.socketIo.io(config.origin, {
      path: `/v1/projects/${encodeURIComponent(config.projectId)}/events/ws`,
      addTrailingSlash: false,
      transports: ['websocket'],
      extraHeaders: {
        Authorization: `Bearer ${config.apiKey}`,
        'Photon-Version': PHOTON_API_VERSION,
      },
      autoConnect: false,
      reconnection: true,
      reconnectionDelay: 2_000,
      reconnectionDelayMax: 60_000,
    });
    socket = sock;

    const scheduleReconnect = (reason: string, delayMs: number): void => {
      if (shuttingDown) return;
      log.warn('Photon: event stream restarting', { reason, delayMs });
      epoch += 1;
      subscribed = false;
      sock.disconnect();
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => {
        if (!shuttingDown) sock.connect();
      }, delayMs);
    };

    sock.on('connect', () => {
      if (shuttingDown) return;
      epoch += 1;
      const connectEpoch = epoch;
      const startSeq = state.cursor;
      sock.timeout(SUBSCRIBE_TIMEOUT_MS).emit('subscribe', { startSeq, apiVersion: PHOTON_API_VERSION }, (err, ack) => {
        if (shuttingDown || connectEpoch !== epoch) return;
        if (err) {
          scheduleReconnect('subscribe timed out', 5_000);
          return;
        }
        if (!ack?.ok) {
          scheduleReconnect(`subscribe refused: ${JSON.stringify(ack?.error ?? ack).slice(0, 240)}`, 15_000);
          return;
        }
        if (ack.apiVersion && ack.apiVersion !== PHOTON_API_VERSION) {
          log.warn('Photon: unexpected subscribe apiVersion', {
            expected: PHOTON_API_VERSION,
            received: ack.apiVersion,
          });
        }
        subscribed = true;
        log.info('Photon event stream subscribed', {
          projectId: config.projectId,
          startSeq,
          connectionId: ack.connectionId,
          apiVersion: ack.apiVersion ?? PHOTON_API_VERSION,
        });
      });
    });

    sock.on('delivery', (rawEvent: unknown, rawMeta: unknown) => {
      if (shuttingDown) return;
      const meta = asRecord(rawMeta);
      const seq = typeof meta?.seq === 'number' ? meta.seq : undefined;
      const deliveryEpoch = epoch;

      if (pendingCount >= MAX_QUEUED_DELIVERIES) {
        log.warn('Photon: delivery queue full, reconnecting from checkpoint', { cursor: state.cursor });
        epoch += 1;
        subscribed = false;
        if (sock.io?.engine) sock.io.engine.close();
        else scheduleReconnect('delivery queue full', 2_000);
        return;
      }

      pendingCount += 1;
      queue = queue
        .then(async () => {
          if (shuttingDown || deliveryEpoch !== epoch) return;
          if (seq !== undefined && seq <= state.cursor) return;
          await handlePhotonDelivery(rawEvent);
          if (seq !== undefined) {
            state.advanceCursor(seq);
          }
        })
        .catch((err) => {
          log.error('Photon: failed to process delivery event', { err: describePhotonError(err) });
          if (!shuttingDown && deliveryEpoch === epoch) {
            epoch += 1;
            subscribed = false;
            if (sock.io?.engine) sock.io.engine.close();
            else scheduleReconnect('delivery handler error', 2_000);
          }
        })
        .finally(() => {
          pendingCount -= 1;
        });
    });

    sock.on('delivery_error', (error: unknown) => {
      log.warn('Photon: stream delivery_error', { error });
    });

    sock.on('connect_error', (error: unknown) => {
      const msg = error instanceof Error ? error.message : String(error);
      log.warn('Photon: stream connect_error', { message: msg });
    });

    sock.on('disconnect', (reason: unknown) => {
      subscribed = false;
      epoch += 1;
      if (shuttingDown) return;
      const reasonStr = typeof reason === 'string' ? reason : String(reason);
      log.info('Photon: stream disconnected', { reason: reasonStr });
      if (reasonStr === 'io server disconnect') {
        scheduleReconnect('server closed connection', 10_000);
      }
    });

    sock.connect();
  }

  const adapter: ChannelAdapter = {
    name: 'photon',
    channelType: 'photon',
    supportsThreads: false,
    defaults: PHOTON_DEFAULTS,

    async setup(hostConfig: ChannelSetup): Promise<void> {
      setupConfig = hostConfig;
      shuttingDown = false;

      try {
        runtime = await loadRuntime();
      } catch (err) {
        throw new Error(
          'Photon: @photon-ai/api and socket.io-client are not installed. ' +
            'Run /add-photon (or `pnpm add @photon-ai/api@0.9.0 socket.io-client@4.8.4`) to enable the channel.',
          { cause: err },
        );
      }

      client = new runtime.api.Photon({
        baseUrl: config.origin,
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          'Photon-Version': PHOTON_API_VERSION,
        },
      });

      // Auto-wire configured PHOTON_ALLOWED_USERS handles into the central DB when running on the host.
      if (config.autoWire && config.allowedUsers.length > 0) {
        try {
          getDb();
          const wired = await wirePhotonAllowedUsers({ allowedUsers: config.allowedUsers });
          if (wired) {
            log.info('Photon: ensured owner DM wirings for PHOTON_ALLOWED_USERS', {
              agentGroupId: wired.agentGroupId,
              count: wired.wiredPlatformIds.length,
            });
          }
        } catch (err) {
          log.debug('Photon: skipped boot auto-wiring (central DB not active)', {
            err: describePhotonError(err),
          });
        }
      }

      startEventStream();
      log.info('Photon 2.0 channel started', {
        projectId: config.projectId,
        origin: config.origin,
        platforms: [...config.platforms],
      });
    },

    async teardown(): Promise<void> {
      shuttingDown = true;
      subscribed = false;
      clearTimeout(reconnectTimer);
      if (socket) {
        socket.removeAllListeners();
        socket.disconnect();
        socket = null;
      }
      client = null;
      log.info('Photon 2.0 channel stopped');
    },

    isConnected(): boolean {
      return Boolean(socket?.connected && subscribed);
    },

    async deliver(platformId: string, _threadId: string | null, message: OutboundMessage): Promise<string | undefined> {
      if (!client) throw new Error('Photon 2.0 adapter is not started');

      if (typeof message.content === 'string') {
        return message.content ? deliverText(platformId, message.content, message.deliveryId) : undefined;
      }

      const content = asRecord(message.content) ?? {};

      // Interactive ask_user_question rendered as slash-command choices
      if (content.type === 'ask_question' && typeof content.questionId === 'string' && content.options) {
        const title = asNonEmptyString(content.title);
        const question = asNonEmptyString(content.question) ?? '';
        if (!title) {
          log.error('Photon: ask_question missing required title — skipping', { questionId: content.questionId });
          return undefined;
        }
        const options = normalizeOptions(content.options as never);
        const lines = options.map((o) => `  ${optionToCommand(o.label)} — ${o.label}`).join('\n');
        const body = `${title}\n\n${question}\n\nReply with:\n${lines}`;
        const msgId = await deliverText(platformId, body, message.deliveryId);
        pendingQuestions.set(platformId, { questionId: content.questionId, options });
        if (pendingQuestions.size > PENDING_QUESTIONS_MAX) {
          const oldest = pendingQuestions.keys().next().value;
          if (oldest !== undefined) pendingQuestions.delete(oldest);
        }
        return msgId;
      }

      // Outbound reaction on a prior message
      if (
        content.operation === 'reaction' &&
        typeof content.messageId === 'string' &&
        typeof content.emoji === 'string'
      ) {
        const targetMessageId = photonReactionTargetId(content.messageId);
        const reaction = photonReactionEmoji(content.emoji);
        try {
          return await withConversation(platformId, async (conversation) => {
            const sent = await callPhotonWrite(() =>
              client!.projects.sendMessage({
                path: { id: config.projectId },
                headers: {
                  'idempotency-key': `nanoclaw-react:${message.deliveryId ?? randomUUID()}`,
                },
                body: {
                  spaceId: conversation.spaceId,
                  senderId: conversation.agentUserId,
                  parentMessageId: targetMessageId,
                  content: { type: 'reaction', reaction },
                },
              }),
            );
            return sent ? settleSentMessage(sent) : undefined;
          });
        } catch (err) {
          const code = extractProblemCode(err);
          if (code && NON_FATAL_SIGNAL_CODES.has(code)) {
            log.debug('Photon: reaction unsupported on this channel, ignoring', { platformId, code });
            return undefined;
          }
          throw err;
        }
      }

      const rawText = asNonEmptyString(content.markdown) ?? asNonEmptyString(content.text) ?? '';
      const files = message.files ?? [];

      let fileMsgId: string | undefined;
      if (files.length > 0) {
        fileMsgId = await deliverFiles(platformId, files, message.deliveryId);
      }
      if (rawText) {
        const textMsgId = await deliverText(platformId, rawText, message.deliveryId);
        return textMsgId ?? fileMsgId;
      }
      return fileMsgId;
    },

    async setTyping(platformId: string): Promise<void> {
      if (!client || shuttingDown) return;
      try {
        await withConversation(platformId, async (conversation) => {
          await client!.projects.setSpaceTyping({
            path: { id: config.projectId, spaceId: conversation.spaceId },
            body: { senderId: conversation.agentUserId, typing: true },
          });
        });
      } catch (err) {
        const code = extractProblemCode(err);
        if (!code || !NON_FATAL_SIGNAL_CODES.has(code)) {
          log.debug('Photon: setTyping failed', { platformId, err: describePhotonError(err) });
        }
      }
    },
  };

  return adapter;
}

// ---------------------------------------------------------------------------
// Channel defaults & barrel self-registration
// ---------------------------------------------------------------------------

export const PHOTON_DEFAULTS: ChannelDefaults = {
  dm: { engageMode: 'pattern', engagePattern: '.', threads: false, unknownSenderPolicy: 'strict' },
  group: { engageMode: 'pattern', engagePattern: '\\b{name}\\b', threads: false, unknownSenderPolicy: 'strict' },
  mentions: 'dm-only',
};

function isFalseFlag(raw: string | undefined): boolean {
  return /^(0|false|no|off)$/i.test((raw ?? '').trim());
}

registerChannelAdapter('photon', {
  factory: () => {
    const env = readEnvFile([
      'PHOTON_PROJECT_ID',
      'PHOTON_API_KEY',
      'PHOTON_PROJECT_SECRET',
      'PHOTON_API_ORIGIN',
      'PHOTON_PLATFORMS',
      'PHOTON_ALLOWED_USERS',
      'PHOTON_AUTO_WIRE',
      'PHOTON_MAX_INLINE_ATTACHMENT_BYTES',
      'PHOTON_STATE_FILE',
    ]);

    const projectId = (process.env.PHOTON_PROJECT_ID ?? env.PHOTON_PROJECT_ID ?? '').trim();
    const apiKey = (process.env.PHOTON_API_KEY ?? env.PHOTON_API_KEY ?? '').trim();
    const legacySecret = (process.env.PHOTON_PROJECT_SECRET ?? env.PHOTON_PROJECT_SECRET ?? '').trim();

    if (!projectId || !apiKey) {
      if (legacySecret && !apiKey) {
        log.warn(
          'Photon: legacy Photon 1.0 PHOTON_PROJECT_SECRET detected without PHOTON_API_KEY. ' +
            'Photon 2.0 requires a project API key (pho_sk_...) and project ID (pho_prj_...) from https://app.beta.photon.codes — run /add-photon to configure.',
        );
      } else {
        log.debug('Photon: PHOTON_PROJECT_ID / PHOTON_API_KEY not configured, skipping channel');
      }
      return null;
    }

    const origin = normalizePhotonOrigin(process.env.PHOTON_API_ORIGIN ?? env.PHOTON_API_ORIGIN);
    const platforms = parseConfiguredPlatforms(process.env.PHOTON_PLATFORMS ?? env.PHOTON_PLATFORMS);
    const allowedUsers = parseAllowedUsers(process.env.PHOTON_ALLOWED_USERS ?? env.PHOTON_ALLOWED_USERS);
    const autoWire = !isFalseFlag(process.env.PHOTON_AUTO_WIRE ?? env.PHOTON_AUTO_WIRE);
    const maxInline =
      Number(process.env.PHOTON_MAX_INLINE_ATTACHMENT_BYTES ?? env.PHOTON_MAX_INLINE_ATTACHMENT_BYTES) ||
      DEFAULT_MAX_INLINE_ATTACHMENT_BYTES;
    const stateFile =
      (process.env.PHOTON_STATE_FILE ?? env.PHOTON_STATE_FILE ?? '').trim() ||
      path.join(DATA_DIR, 'photon-v2-state.json');

    void CENTRAL_DB_PATH;

    return createPhotonV2Adapter({
      projectId,
      apiKey,
      origin,
      platforms,
      allowedUsers,
      autoWire,
      maxInlineAttachmentBytes: maxInline,
      stateFile,
    });
  },
  defaults: PHOTON_DEFAULTS,
});
