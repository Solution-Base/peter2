# Public API (`/api/v1`)

The public API lets you drive your wacrm instance from your own
scripts and automations — send messages, manage contacts, launch
broadcasts — without going through the dashboard UI.

> **Status:** stable. Authentication, scopes, rate limiting, the
> messages / contacts / conversations / broadcasts endpoints, and
> outbound event [webhooks](#webhooks) all ship now.

## Authentication

Every request authenticates with an **API key**, sent as a bearer
token:

```
Authorization: Bearer wacrm_live_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

Keys are **account-scoped**: a key acts on exactly one account, the
one it was created in. There is no cross-account access.

### Creating a key

In the dashboard: **Settings → API keys → New API key**. Only
**admins and owners** can create keys.

1. Give the key a name (after the integration that will use it).
2. Grant the **scopes** it needs — nothing more (see below).
3. Copy the key. **The full key is shown exactly once.** wacrm
   stores only a SHA-256 hash, so it can never be shown again. If you
   lose it, revoke it and create a new one.

### Revoking a key

**Settings → API keys → Revoke.** Revocation is effective on the
key's next request. Revoked keys stay in the list as an audit trail.

## Scopes

A key can do only what its scopes allow — independent of who created
it. Grant the minimum.

| Scope                | Allows                                   |
| -------------------- | ---------------------------------------- |
| `messages:send`      | Send WhatsApp messages                   |
| `messages:read`      | Read messages and delivery status        |
| `contacts:read`      | List and read contacts                   |
| `contacts:write`     | Create and update contacts               |
| `conversations:read` | List and read conversations              |
| `broadcasts:send`    | Launch broadcast campaigns               |
| `webhooks:manage`    | Register and manage outbound webhooks    |

A key with **no scopes** still authenticates and can call
`GET /api/v1/me` — useful for verifying a key works.

## Response envelope

Every response uses one of two shapes:

```jsonc
// success
{ "data": { /* ... */ } }

// failure
{ "error": { "code": "forbidden", "message": "This API key is missing the 'messages:send' scope" } }
```

Branch on `error.code` (stable); `error.message` is for humans and
may be reworded.

| Status | `code`         | Meaning                                          |
| ------ | -------------- | ------------------------------------------------ |
| 401    | `unauthorized` | Missing / malformed / unknown / revoked / expired key |
| 403    | `forbidden`    | Valid key, but missing the required scope        |
| 429    | `rate_limited` | Per-key rate limit exceeded                      |
| 400    | `bad_request`  | Malformed input                                  |
| 404    | `not_found`    | No such resource                                 |
| 500    | `internal`     | Server error                                     |

## Rate limits

Requests are limited **per key**: **120 requests per minute**. On a
`429`, these headers tell you when to retry:

- `Retry-After` — seconds until the window resets
- `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`

> The limiter is in-memory and **per process**. A single-instance
> deploy (the common case for a self-hosted fork) is fine as-is. If
> you scale to multiple instances, swap the limiter for a shared
> store (Redis/Upstash) — see the note at the top of
> `src/lib/rate-limit.ts`. The limit is otherwise unenforced across
> instances.

## Endpoints

### `GET /api/v1/me`

Returns the account a key is bound to and the scopes it carries.
Requires only a valid key (no scope). Use it to verify a key works
and to discover its scopes.

```bash
curl https://your-crm.example.com/api/v1/me \
  -H "Authorization: Bearer wacrm_live_xxx"
```

```json
{
  "data": {
    "account": { "id": "…", "name": "Acme Inc" },
    "key": { "id": "…", "scopes": ["messages:send"] }
  }
}
```

### `POST /api/v1/messages`

Send a WhatsApp message to a phone number. Scope: `messages:send`. You
pass an **E.164 number**, not an internal id — the endpoint
finds-or-creates the contact + conversation, then sends.

```bash
curl -X POST https://your-crm.example.com/api/v1/messages \
  -H "Authorization: Bearer wacrm_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{ "to": "+14155550123", "type": "text", "text": "Hi 👋" }'
```

`type` is `text` (default), `template`, or a media kind (`image` /
`video` / `document` / `audio`). Media needs `media_url` (and optional
`filename`); `text` doubles as the caption. `template` needs a
`template` object:

```jsonc
{
  "to": "+14155550123",
  "type": "template",
  "template": {
    "name": "order_update",
    "language": "en_US",
    "params": ["A123"]        // positional body vars, or a structured object
  },
  "reply_to_message_id": "<uuid>"   // optional; must be in the same conversation
}
```

Response (201):

```json
{
  "data": {
    "message_id": "…",
    "whatsapp_message_id": "wamid.…",
    "conversation_id": "…",
    "contact_id": "…",
    "contact_created": true
  }
}
```

Domain error codes beyond the table above: `whatsapp_not_configured`
(400), `meta_error` (502 — the request reached Meta and it rejected the
send), `template_malformed` (500).

### `GET /api/v1/contacts`

List contacts, newest first. Scope: `contacts:read`. Paginated (see
[Pagination](#pagination)). Optional filters: `?search=` (matches name
or phone) and `?tag=<tagId>`.

```json
{
  "data": [
    {
      "id": "…", "phone": "+14155550123", "name": "Jane Doe",
      "email": null, "company": "Acme", "avatar_url": null,
      "tags": [{ "id": "…", "name": "vip", "color": "#3b82f6" }],
      "created_at": "…", "updated_at": "…"
    }
  ],
  "meta": { "next_cursor": "…" }
}
```

### `POST /api/v1/contacts`

Create a contact. Scope: `contacts:write`. `phone` (E.164) is required;
`name`, `email`, `company`, and `tags` (an array of tag names, created
if missing) are optional. **Find-or-create by phone:** an existing
match returns `200` with the existing contact; a new contact returns
`201`. The response body is the serialized contact (same shape as the
list rows above).

### `GET` / `PATCH /api/v1/contacts/{id}`

Read or update one contact. Scopes: `contacts:read` / `contacts:write`.
`PATCH` updates only the fields you send (`name`, `email`, `company`);
pass `tags` (an array of tag names) to replace the contact's tags. A
contact in another account returns `404`.

### `GET /api/v1/conversations`

List conversations, newest first. Scope: `conversations:read`.
Paginated. Optional filters: `?status=` (`open` / `pending` / `closed`)
and `?contact_id=`. Each conversation embeds its contact + tags.

### `GET /api/v1/conversations/{id}`

Read one conversation. Scope: `conversations:read`. `404` if it belongs
to another account.

### `GET /api/v1/conversations/{id}/messages`

List a conversation's messages, newest first. Scope: `messages:read`.
Paginated. Each message includes its `direction` (`inbound` /
`outbound`), `status` (delivery state), `whatsapp_message_id`, and
`content_*`. The conversation is verified to belong to your account
first (`404` otherwise).

### `POST /api/v1/broadcasts`

Launch a template broadcast to a list of recipients. Scope:
`broadcasts:send`. The broadcast + its recipient rows are persisted
immediately and the sends fan out in the background, so the call
returns fast — poll `GET /api/v1/broadcasts/{id}` for progress.

```bash
curl -X POST https://your-crm.example.com/api/v1/broadcasts \
  -H "Authorization: Bearer wacrm_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{
        "name": "July promo",
        "template_name": "promo_july",
        "template_language": "en_US",
        "recipients": [
          { "to": "+14155550123", "params": ["Jane"], "name": "Jane" },
          { "to": "+14155550124" }
        ]
      }'
```

`name` is optional. It is saved on a new contact; an existing contact
keeps its name.

There is no hard cap on `recipients` — a broadcast larger than one
delivery run can send is accepted in full. What happens to the rest
depends on `BROADCAST_DELIVERY_MODE` (see `.env.local.example`): with
batched delivery (the default on Vercel) the broadcast stays `sending`
and the broadcast cron sends the rest in the following minutes; with
continuous delivery (the default elsewhere) what one run can't send is
marked `failed` and is **not** retried automatically. Either way, poll
`GET /api/v1/broadcasts/{id}` for progress, and call the retry endpoint
below once it settles to send whatever is still outstanding. The
account's own messaging limit with Meta — 250, 2,000, 10,000,
100,000, or unlimited, depending on the account's tier — is the real
ceiling on how many unique recipients can be messaged in a rolling
24-hour period; see `recipientLimitForTier` in `broadcast-limits.ts`
if you want the exact figure for an account. Invalid phone numbers are
dropped and counted as `rejected`. Response (202):

```json
{
  "data": {
    "broadcast_id": "…",
    "status": "sending",
    "total_recipients": 2,
    "accepted": 2,
    "rejected": 0
  }
}
```

#### Avoiding duplicate broadcasts (`Idempotency-Key`)

If your request times out you can't tell whether the broadcast was
created, and many HTTP clients retry on their own — which would create a
second broadcast and message everyone twice. Send an `Idempotency-Key`
header (any unique string of up to 255 visible characters, e.g. an order
or job id) and a retry is safe:

```bash
curl -X POST https://your-crm.example.com/api/v1/broadcasts \
  -H "Authorization: Bearer wacrm_live_xxx" \
  -H "Idempotency-Key: promo-2026-07-10" \
  -H "Content-Type: application/json" \
  -d '{ … }'
```

A retry with the **same key and body** creates nothing and returns the
first response again, with the header `Idempotent-Replayed: true`. Keys
are remembered for 24 hours and are per account. A request that failed
before creating the broadcast frees its key, so you can retry it.

| Status | Code | Meaning |
| --- | --- | --- |
| `400` | `bad_request` | The key is empty, longer than 255 characters, or contains spaces. |
| `409` | `request_in_progress` | The first request with this key is still running. Retry shortly. |
| `422` | `idempotency_key_reused` | The key was already used with a different request body. |

#### Sending later (`scheduled_at`)

Add `"scheduled_at": "2026-12-24T02:00:00Z"` (any ISO 8601 time in the
next year) to save the broadcast as `scheduled` instead of sending now.
`recipients` may then be empty, so you can create it first and add
people as they come. It starts at that time like one scheduled in the
dashboard, and is refused (back to draft) if it would start more than
`BROADCAST_MAX_LATE_HOURS` late. A scheduled broadcast that still has no
recipients at its time ends as `failed`, so clear its time first (see
`PATCH` below). The response has `"status": "scheduled"` and
`"scheduled_at"`.

### `GET /api/v1/broadcasts/{id}`

Broadcast status + counts. Scope: `broadcasts:send`. `status` moves
`sending` → `sent` (`draft` or `scheduled` before it starts;
`preparing` while a new one's people are still being saved);
`delivered_count` / `read_count` keep climbing as Meta delivery
webhooks arrive. `404` for another account's broadcast.

### `PATCH /api/v1/broadcasts/{id}`

Move a `draft` or `scheduled` broadcast to a new time, or take it off
the schedule. Scope: `broadcasts:send`.

```json
{ "scheduled_at": "2026-12-24T02:00:00Z" }
```

`null` makes it a `draft`, which keeps its recipients and never starts
on its own. `409 conflict` once it has started.

### `POST /api/v1/broadcasts/{id}/recipients`

Add people to a broadcast that already exists. Scope:
`broadcasts:send`. Body: `{ "recipients": [{ "to", "params", "name" }] }`, the
same shape as when creating one.

- A `draft` or `scheduled` broadcast keeps them for its send
  (`"status": "queued"`).
- A `sent` or `failed` broadcast sends to just them right away, as a new
  run of the same broadcast (`"status": "sending"`), so one broadcast
  page shows everyone who got that message.
- `409 broadcast_busy` while it is still sending its last run. Send the
  same request again shortly.

Someone added twice gets the message twice. Response (202):
`{ "data": { "broadcast_id", "status", "accepted", "rejected" } }`.

### `PUT /api/v1/broadcasts/{id}/recipients`

Make a `draft` or `scheduled` broadcast's people exactly this list. An
empty list clears it. Scope: `broadcasts:send`. `409 conflict` once it
has started. Response (200):
`{ "data": { "broadcast_id", "status": "replaced", "accepted", "rejected" } }`.

### `POST /api/v1/broadcasts/handoffs`

Prepare a broadcast for a person to check and send in the wizard. Scope:
`broadcasts:send`. Nothing is sent and no broadcast is saved: open
`/broadcasts/new?handoff={id}` within 7 days and the wizard starts filled
in with the name, template, header image, people and personalization.

```jsonc
{
  "name": "Christmas 2026 news",
  "source": "Ekklesia: Christmas 2026",       // shown with the list
  "template": {                                 // as POST /api/whatsapp/templates/submit
    "name": "ekklesia_christmas_news", "language": "id", "category": "Utility",
    "body_text": "Hi {{1}}, news about {{2}}: …",
    "buttons": [{ "type": "URL", "text": "Open my ticket", "url": "https://ekk.example/t/{{1}}" }]
  },
  "header_media_url": "https://ekk.example/poster.png",
  "recipients": [{ "to": "+6281234567890", "name": "Ana", "values": { "Name": "Ana", "Ticket": "abc" } }],
  "variables": {
    "1": { "type": "column", "value": "Name" },      // from the person's own values
    "2": { "type": "static", "value": "Christmas 2026" },
    "button:0": { "type": "column", "value": "Ticket" }
  }
}
// → 201 { "data": { "id": "…", "expires_at": "…" } }
```

A template with the same `name` and `language` already in the account is
used as it is. Otherwise the template opens as a new one, sent for Meta's
review when the broadcast is sent. `recipients` may be empty, so the
person picks the audience in the wizard. At most 10,000 recipients and 10
values each.

### `GET /api/v1/broadcasts/handoffs/{id}`

What became of a prepared broadcast. Scope: `broadcasts:send`.

```jsonc
// → 200 { "data": { "handoff_id": "…", "broadcast_id": "…", "name": "…",
//                   "status": "scheduled", "scheduled_at": "…", "started_at": null } }
```

`broadcast_id` is the broadcast someone saved from it in the wizard (the
newest, if more than one); it and the rest are `null` until then.
`started_at` is when it first began sending, `null` before. It keeps
answering after the hand-off expires. `404` once the hand-off expired
without being saved.

### `GET /api/v1/templates`

The account's message templates, so you can check that the one you
send with exists and Meta approved it. Scope: `broadcasts:send`.
Optional filters: `?name=ticket_ready&language=id`.

```json
{
  "data": [
    {
      "name": "ticket_ready",
      "language": "id",
      "category": "Utility",
      "status": "APPROVED",
      "rejection_reason": null,
      "body_text": "Halo {{1}}, tiket Anda untuk {{2}} sudah siap: {{3}}",
      "variables": 3
    }
  ]
}
```

To help an admin create a template, link to
`/templates?new=1&name=…&category=Utility&language=id&body=…&example_1=…`.
It opens the new template form filled in (URL-encode each value); the
admin checks it and submits it to Meta.

To show an existing template as a message, link to
`/templates?preview=<name>&language=<code>`. Anyone signed in to the
account can open it. Add `&window=1` when you open it in a small window
of its own, so that closing the preview closes the window.

### `POST /api/v1/broadcasts/{id}/retry`

Re-send **only** the failed recipients of an existing broadcast, reusing
its template and each recipient's original personalization. Scope:
`broadcasts:send`. Takes no body. Results fold back into the same
broadcast's counts — poll `GET /api/v1/broadcasts/{id}` for progress.

```bash
curl -X POST https://your-crm.example.com/api/v1/broadcasts/$ID/retry \
  -H "Authorization: Bearer wacrm_live_xxx"
```

```json
{
  "data": {
    "broadcast_id": "…",
    "retrying": 12,
    "remaining": 0
  }
}
```

Failed rows are claimed per call under the same cap as a create request
(above), so the fan-out fits inside the request's duration budget;
`remaining` reports exactly how many are still awaiting a retry, and
calling again picks them up. Claiming a row is atomic, so two
concurrent retries never double-send — the loser simply gets
`retrying: 0`.

A recipient whose contact has since been deleted cannot be retried (it
has no number left to dial) and is re-recorded as failed with
`Contact no longer exists`. A recipient whose contact's phone number was
*edited* is retried on the **new** number.

Errors. **Every refusal happens before any row is claimed**, so a
rejected retry never consumes the failures it declined to send:

| Status | Code | Meaning |
| --- | --- | --- |
| `404` | `not_found` | No such broadcast in your account |
| `409` | `conflict` | The broadcast is still sending — wait for it to finish |
| `422` | `params_unrecoverable` | Created before per-recipient template values were stored, so the original personalization can't be reproduced. Create a new broadcast for these recipients instead. |
| `422` | `template_missing` | The template is no longer in this account, so the message can't be rebuilt. Run "Sync from Meta", then retry. |
| `422` | `header_media_required` | A media-header broadcast predating stored media URLs — see below. |
| `422` | `header_media_expired` | The media uploaded to WhatsApp for this broadcast is over 29 days old and no source URL was kept. Supply the media again — see below. |
| `502` | `media_upload_failed` | The media could not be fetched from its URL or uploaded to WhatsApp. Check the URL is public and the file is within WhatsApp's size limit, then retry. |

#### Supplying media for an older broadcast

A broadcast created before media URLs were recorded has no way to know
which image/video/document it sent. Rather than **guessing** — reusing
the template's *current* default media, which may differ from what
recipients originally received — the retry refuses and asks:

```bash
curl -X POST https://your-crm.example.com/api/v1/broadcasts/$ID/retry \
  -H "Authorization: Bearer wacrm_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{ "header_media_url": "https://cdn.example.com/july-promo.jpg" }'
```

You can also send a WhatsApp media id as `{ "header_media_id": "…" }`
instead of a URL. The URL must be `http(s)`. Either one is saved onto the
broadcast, so you are only asked once. Broadcasts sent since media URLs started being recorded
never hit this.

## Connecting an app in one click

Instead of an admin copying a key, an app can ask for one. Its origin
must be listed in `CONNECT_REDIRECT_ORIGINS`.

1. Make a random `code_verifier` (43–128 characters of `A-Z a-z 0-9 - . _ ~`)
   and its `code_challenge` = base64url(SHA-256(verifier)), no padding.
2. Send the admin's browser to
   `/connect?client_name=…&redirect_uri=…&state=…&code_challenge=…&code_challenge_method=S256`.
   They sign in if needed and press *Allow* (admins only).
3. peter2 returns the browser to `redirect_uri?code=…&state=…`, or
   `?error=access_denied&state=…` on *Cancel*. Check `state`.
4. From your server, within 10 minutes, swap the code once:

```bash
curl -X POST https://your-crm.example.com/api/v1/connect/token \
  -H "Content-Type: application/json" \
  -d '{ "code": "…", "code_verifier": "…", "redirect_uri": "…" }'
# → 200 { "data": { "api_key": "wacrm_live_…", "scopes": ["broadcasts:send"],
#                    "account": { "id": "…", "name": "…" } } }
```

`400 invalid_grant` for a wrong, used or expired code or verifier. The
key appears under Settings, API keys with the `client_name` as its
name; revoke it there to disconnect.

## Pagination

Every list endpoint pages the same way. Request a page size with
`?limit=` (default 50, max 100) and read the next page with the opaque
`meta.next_cursor` from the previous response:

```
GET /api/v1/contacts?limit=50
→ { "data": [ … ], "meta": { "next_cursor": "eyJ…" } }

GET /api/v1/contacts?limit=50&cursor=eyJ…
→ { "data": [ … ], "meta": { "next_cursor": null } }   // last page
```

Cursors are keyset-based (stable under concurrent inserts). Pass the
cursor back verbatim — don't parse it. `next_cursor: null` means the
last page.

## Webhooks

Rather than polling, register an endpoint and wacrm will POST to it when
things happen in your account. **Migration required:** apply
`supabase/migrations/028_webhook_endpoints.sql`.

### Events

| Event                    | Fires when                                        |
| ------------------------ | ------------------------------------------------- |
| `message.received`       | An inbound message arrives from a contact         |
| `message.status_updated` | A message you sent changed delivery status        |
| `conversation.created`   | A new conversation is opened for a contact        |

### Managing endpoints

All under scope `webhooks:manage`.

- `POST /api/v1/webhooks` — register `{ "url": "https://…", "events": ["message.received"] }`. `url` must be `https://`. **The response includes `secret` exactly once** — store it to verify signatures; wacrm keeps only an encrypted copy.
- `GET /api/v1/webhooks` — list your endpoints (never returns the secret).
- `GET /api/v1/webhooks/{id}` — read one.
- `PATCH /api/v1/webhooks/{id}` — update `url`, `events`, or `is_active` (re-enabling clears the failure counter).
- `DELETE /api/v1/webhooks/{id}` — remove one.

```bash
curl -X POST https://your-crm.example.com/api/v1/webhooks \
  -H "Authorization: Bearer wacrm_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{ "url": "https://example.com/hooks/wacrm", "events": ["message.received"] }'
# → 201 { "data": { "id": "…", "url": "…", "events": [...], "secret": "whsec_…" } }
```

### Delivery payload

Every delivery is a POST with this envelope; `id` is a unique per-
delivery uuid you can dedupe on, and `data` varies by `event`:

```json
{
  "id": "8f3c…",
  "event": "message.received",
  "occurred_at": "2026-07-01T12:00:00.000Z",
  "account_id": "…",
  "data": { /* per-event, see below */ }
}
```

`data` by event:

```jsonc
// message.received
{ "conversation_id": "…", "contact_id": "…", "whatsapp_message_id": "wamid.…", "content_type": "text", "text": "Hi 👋" }
// conversation.created
{ "conversation_id": "…", "contact_id": "…" }
// message.status_updated
{ "whatsapp_message_id": "wamid.…", "conversation_id": "…", "status": "delivered" }
```

Headers: `X-Wacrm-Event`, `X-Wacrm-Webhook-Id`, and `X-Wacrm-Signature`.

### Verifying the signature

`X-Wacrm-Signature: t=<unix_seconds>,v1=<hex>` where `v1 =
HMAC-SHA256(secret, "${t}.${rawBody}")`. Recompute it over the **raw
request body** and compare in constant time; reject if `t` is more than
a few minutes old (replay protection).

```js
const [, t, v1] = header.match(/t=(\d+),v1=([0-9a-f]+)/);
const expected = crypto.createHmac('sha256', secret)
  .update(`${t}.${rawBody}`).digest('hex');
const ok = crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(v1));
```

### Delivery semantics

Delivery is **best-effort**: a single attempt per event with a short
timeout, and **redirects are not followed**. `message.status_updated`
covers messages wacrm stores (inbox + API sends), not broadcast-only
sends, and — because providers re-send and re-order status callbacks —
the same status may arrive more than once or out of order; **dedupe on
`id` and don't assume ordering**. Each consecutive failure increments
`failure_count`; after enough consecutive failures the endpoint is
auto-disabled (`is_active: false`) — re-enable it with `PATCH` (which
resets the counter). Durable retry-with-backoff (a delivery queue) is a
future enhancement; today, treat missed deliveries as possible and
reconcile with the read endpoints when it matters.

**Target restrictions (SSRF).** The `url` must be `https://` and must
resolve to a public address — requests to `localhost`, private/RFC1918
ranges, link-local (incl. cloud metadata `169.254.169.254`), and similar
internal targets are refused at delivery time.

## Roadmap

The public API now covers messaging, contacts, conversations,
broadcasts, and outbound webhooks — the full scope of
[#245](https://github.com/ArnasDon/wacrm/issues/245). Future ideas
(deals/pipelines, templates, flows, a delivery queue for webhooks) are
not yet scheduled.
