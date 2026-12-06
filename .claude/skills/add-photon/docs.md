# Photon 2.0 Channel Reference

Detailed reference for the NanoClaw `photon` channel installed by `/add-photon`.

## Supported Photon 2.0 channels

A single `photon` channel instance subscribes to `/v1/projects/{projectId}/events/ws`
(`apiVersion: "2026-07-01"`) and routes every channel enabled on the Photon
project:

| Platform | Inbound & Outbound Capabilities | Channel Requirements |
| --- | --- | --- |
| `imessage` | Plain text, attachments, voice notes, read receipts, typing indicators | Shared-line assignment (Free/Pro; recipient texts first to opt in) or dedicated line (Business) |
| `sms` | Plain text, MMS attachments | Active Photon SMS number; US recipients require an approved 10DLC campaign attached to the number |
| `whatsapp_business` | Plain text, attachments, voice notes, read receipts, typing indicators | Connected WhatsApp Business Account (BYON or Photon SMS number via Meta signup) |
| `telegram` | Plain text, attachments, voice notes, reactions, typing indicators | Connected Telegram bot (one bot per Photon project) |
| `email` | Threaded plain-text replies (`parentMessageId`), inbound HTML/multipart normalization + `Subject:` header, attachments | Verified domain or subdomain with DKIM, SPF, bounce MX, and receiving MX records |

## Identity and `platform_id` mapping

- **Phone DMs (`imessage`, `sms`, `whatsapp_business`)**: normalized E.164
  number (for example `+14155550100`). When the same owner texts over iMessage
  and later over SMS, NanoClaw routes both into one DM conversation and replies
  through whichever Space and Agent User (`receivedBy.id`) received the latest
  turn. Sub-platform-prefixed targets (`sms:+14155550100`,
  `imessage:+14155550100`) are also cached separately for explicit cold sends.
- **Email DMs**: lowercase address (`you@example.com`). Outbound replies pass
  the latest inbound `parentMessageId` so Photon threads mail headers
  automatically.
- **Telegram DMs**: `photon:telegram:<handle_or_id>` (`senderId` is
  `photon:telegram:<handle_or_id>`).
- **Group Spaces**: `group:<pho_spc_...>`. Group wirings default to matching the
  agent's name (`\b{name}\b`).

## Checkpointing and idempotency

- The Socket.IO consumer saves the last processed `seq` cursor and recent
  `message.id` ring buffer to `data/photon-v2-state.json` (mode `0600`).
- Reconnects always subscribe from the persisted `cursor` (never `0`), and a
  handler failure closes the transport so Photon replays from the last committed
  checkpoint.
- Outbound writes derive deterministic `Idempotency-Key` headers from
  NanoClaw's outbox `deliveryId` (`nanoclaw-send:<deliveryId>:<chunk>`,
  `nanoclaw-upload:<deliveryId>:<index>`, `nanoclaw-file:<deliveryId>:<index>`),
  preventing duplicate sends across NanoClaw delivery retries.

## Migrating from Photon 1.0 (`spectrum-ts`)

Photon 1.0 (`add-imessage` hosted mode using `spectrum-ts` and
`PHOTON_PROJECT_SECRET`) and Photon 2.0 (`add-photon` using `@photon-ai/api` and
`PHOTON_API_KEY`) use separate projects, numbers, and APIs:

1. Create a Photon 2.0 project (`pho_prj_...`) and Project API Key (`pho_sk_...`)
   at `https://app.beta.photon.codes`.
2. Provision your 2.0 channel(s) (for example a shared iMessage line assignment
   for your phone number) and send one opt-in text to the new assigned number.
3. Run `/add-photon`, verify delivery on the new 2.0 line, and only then remove
   legacy 1.0 credentials if desired.
