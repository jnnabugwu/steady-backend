# steady-backend

The coach proxy for [Steady](https://github.com/jnnabugwu/steady): Vercel functions that
stream Claude Opus 5.5 replies to the iPhone app, and estimate what's in a meal from a
description or a photo (`POST /api/food/estimate`).

- Holds the Anthropic API key. The app never has it.
- Verifies Apple App Attest on every request, so only the genuine Steady app on a real
  iPhone can use it.
- Owns the coach's system prompt and guardrails, so a guardrail fix ships without App Review.
- Keeps no conversation text: logs are metadata only (status, token counts, latency).
- Checks the coach's subscription: Apple's signed transaction, verified whenever the app
  sends one. Refusing requests without one is a switch (`COACH_REQUIRE_SUBSCRIPTION`), off
  until every build sends it, and the Simulator's dev bypass skips the check.
- Holds subscribers to the paywall's limits (15 chat replies a day, the weekly check-in on
  its own allowance, 5 photo and 15 described food estimates a day), with per-device limits
  otherwise, a global daily backstop and a kill switch.

It also has the start of **groups** (`/api/groups/…`): a few friends who can see each other's
stones. See [Groups](#groups).

The coach and food endpoints are **stateless**: every request carries the whole conversation (or the whole meal), and
nothing about a conversation or a meal is stored. Redis holds only one-time challenges, each
attested key's public key and counter, daily request counts, a count per food estimate's
`requestId` (a random id the app makes, never anything from the meal), and which attested
keys have used each subscription. Groups keep theirs in a separate Postgres database, which the
coach and food endpoints never read.

Design and tasks: [jnnabugwu/steady#149](https://github.com/jnnabugwu/steady/issues/149)
(tracking: [#155](https://github.com/jnnabugwu/steady/issues/155)). The app side:
[#150](https://github.com/jnnabugwu/steady/issues/150) (App Attest client) and
[#151](https://github.com/jnnabugwu/steady/issues/151) (`HostedCoachModel`).

## Contents

- [API contract](#api-contract)
  - [`POST /api/food/estimate`](#post-apifoodestimate)
- [Groups](#groups)
- [Server-owned instructions](#server-owned-instructions)
- [Model settings](#model-settings)
- [App Attest verification](#app-attest-verification)
- [Subscription check](#subscription-check)
- [Cost caps and the kill switch](#cost-caps-and-the-kill-switch)
- [Logging](#logging)
- [Environment variables](#environment-variables)
- [Local development](#local-development)
- [Deploying](#deploying)
- [Tests and CI](#tests-and-ci)

## API contract

These endpoints and the [groups](#groups) ones are all under one base URL (one per Vercel environment; the app takes it
from build config). Every response has `cache-control: no-store`.

### Flow

```text
once per install (and again after attestation_failed):
  GET  /api/attest/challenge            -> {challenge}
  DCAppAttestService.attestKey(keyId, clientDataHash = SHA-256(challenge))
  POST /api/attest/register {keyId, attestation, challenge}   -> 204

every coach reply or food estimate:
  GET  /api/attest/challenge            -> {challenge}
  body = the JSON request body, as bytes
  DCAppAttestService.generateAssertion(keyId, clientDataHash = SHA-256(challenge ‖ body))
  POST /api/coach/reply     (headers: key id, assertion, challenge; body)  -> SSE stream
  POST /api/food/estimate   (the same headers; body)                       -> JSON
```

A challenge is usable **once**, for **300 seconds**. Every attempt that presents one uses
it up, whether or not it passes, so fetch a fresh challenge for every attestation, every
reply, every estimate and every retry. Coach replies and food estimates share the key and
its counter, so send them one at a time (see the end of [Error codes](#error-codes)).

### Encodings

| Value | Encoding |
|---|---|
| `challenge` | 32 random bytes, **base64url without padding**: always 43 characters of `A-Z a-z 0-9 - _`. Hash it as its UTF-8 (ASCII) text, not decoded. |
| key id | The `keyId` string `DCAppAttestService.generateKey` returns: standard base64 (with padding) of the 32-byte SHA-256 of the public key. Sent as is. |
| attestation, assertion | The `Data` App Attest returns, **standard base64 with padding**. |
| attestation `clientDataHash` | `SHA-256(UTF-8(challenge))`. |
| assertion `clientDataHash` | `SHA-256(UTF-8(challenge) ‖ body)`: the 43 challenge bytes followed directly by the **exact bytes sent as the HTTP body** (no separator). Serialize the body once and send those same bytes. |

### `GET /api/attest/challenge`

`200`:

```json
{ "challenge": "q9Xm3...43 chars...", "expiresInSeconds": 300 }
```

`500 {"error": {"code": "server_error"}}` if the store is unavailable.

### `POST /api/attest/register`

Body (JSON, at most 32 KB, exactly these three fields):

```json
{
  "keyId": "<keyId from generateKey>",
  "attestation": "<base64 attestation object from attestKey>",
  "challenge": "<the challenge whose SHA-256 was the clientDataHash>"
}
```

| Status | Body | Meaning / what the app does |
|---|---|---|
| `204` | none | Key stored with counter 0. Start sending assertions. |
| `400` | `{"error": {"code": "bad_request"}}` | Malformed body. A bug: don't retry. |
| `401` | `{"error": {"code": "attestation_failed"}}` | The challenge was unknown, used or expired, or the attestation didn't verify (wrong chain, nonce, app id, environment, key id or counter). Get a new challenge and try once more; if it fails again, generate a new key. |
| `500` | `{"error": {"code": "server_error"}}` | Retry later. |

Registering a key id that's already stored replaces it (counter back to 0); a valid
attestation is proof enough.

### `POST /api/coach/reply`

#### Headers

| Header | Value |
|---|---|
| `x-steady-attest-key-id` | The key id. |
| `x-steady-attest-assertion` | The assertion, base64. |
| `x-steady-attest-challenge` | The challenge the assertion's `clientDataHash` covers. |
| `x-steady-dev-bypass` | **Debug builds on the Simulator only**, instead of the three above: the dev bypass token. Honoured only in Development and Preview; see [Dev bypass](#dev-bypass). |
| `content-type` | `application/json` (not checked). |

#### Body

JSON, UTF-8, at most **64 KB**. No other fields are allowed: in particular the app never
sends instruction or prompt text.

```jsonc
{
  "kind": "chat" | "weekly" | "summary",
  "weekContext": "<formatCoachWeek text>",   // chat and weekly: required; summary: optional, ignored
  "turns": [                                  // oldest first
    { "role": "person", "text": "..." },
    { "role": "coach",  "text": "..." },
    { "role": "app",    "topic": "logging" | "steps" | "cravings" | "nextWeek" }  // weekly only
  ],
  "voice": "coach" | "charles",               // optional; absent is "coach"
  "subscription": {                           // optional; see "Subscription check"
    "store": "app_store",
    "signedTransaction": "<Transaction.jwsRepresentation, at most 16,384 characters>"
  }
}
```

`voice` picks who the coach speaks as. App versions that say "Talk to Charles" send
`charles`; older ones leave it out and get the coach they have now. The rules are the same,
and a summary ignores it.

`appTransaction` (optional) sits beside it ([TestFlight and App Review](#testflight-and-app-review)).

`subscription` sits inside the body, so the App Attest assertion covers it: it can't be
swapped onto someone else's signed request.

| Limit | Value | Matches the app's |
|---|---|---|
| `weekContext` | at most **1,200** UTF-16 code units (JS/Dart `String.length`); non-blank for chat and weekly | `coachWeekContextMaxChars` |
| a person turn | **1 to 1,000** characters, counted as Unicode code points (Dart runes); not blank | `coachMaxMessageChars` |
| a coach turn | at most **4,000** code points | (backstop only) |
| turns | **1 to 100** | |
| all turn text together | at most **40,000** code points | |

Conversation rules:

- **chat / weekly**: the first turn can't be `coach`, and the **last turn must be `person`
  or `app`** (the coach replies to it; Opus 5.5 has no assistant prefill).
- **app** turns are allowed only in `weekly`. The server expands each into the weekly topic
  prompt (`src/coach/weekly.ts`) as a user turn, so the app sends `{role: "app", topic}`
  exactly where today it calls `weeklyTopicPrompt(topic)`, and the coach's reply to it is
  the next `coach` turn. The app never shows these turns, but keeps them in the turns it
  sends so the conversation is the same each request.
- A **coach** turn whose text is empty or whitespace (a reply stopped before any text) is
  dropped, not rejected.
- **summary**: the turns to summarise (the whole conversation); it may end with `coach`,
  needs at least one `person` turn, and ignores `weekContext`. The server builds the
  summary prompt itself: `CoachInstructions.summaryRequest`, then `The conversation:`, then
  `Person: …` / `Coach: …` lines (app turns left out), under the summary instructions
  (tracking habits and next week's plan; no cravings and no calorie, step or weight figures; day counts are fine).

Consecutive turns on the same side are sent to the model as one message.

#### Response: server-sent events

`content-type: text/event-stream; charset=utf-8`. Each event is

```text
event: <name>
data: <one line of JSON>

```

| Event | Data | Meaning |
|---|---|---|
| `snapshot` | `{"text": "..."}` | **The whole reply so far**, not a delta. Show the latest; replace the previous. (Today's `CoachReplySnapshot` contract.) |
| `done` | `{"stopReason": "end_turn" \| "max_tokens"}` | The reply finished. `max_tokens`: it was cut off at the server's token limit; the app decides what to show (#152). |
| `error` | `{"code": "<code>"}`, plus `"retryAfter": <seconds>` and `"scope"` for `rate_limited` | The reply failed. |

**Every stream ends with exactly one `done` or `error`**, and nothing follows it. A stream
that closes without one is a broken connection: treat it as `server_error`. To stop a
reply, cancel the request; the server stops the upstream call.

#### Error codes

Errors found before the reply starts come back as a stream with just the `error` event,
with the HTTP status below. Once the reply has started the status is `200` and a failure
arrives as the final `error` event. **The event is authoritative**; the status is a hint.

| `code` | HTTP (before streaming) | Meaning | What the app does (#151) |
|---|---|---|---|
| `refusal` | always `200`, mid-stream | The model's safety classifiers declined, and so did the server-side fallback model. Can arrive after `snapshot`s. | **Discard any partial text** and show `CoachCopy.helpLine`. |
| `rate_limited` | `429`, with a `retry-after` header | A limit is used up; `scope` says which: `chat` (the subscription's 15 a day), `weekly` (its weekly check-in allowance), `device` or `global` (without a verified subscription). `retryAfter` is seconds until it resets: the next UTC midnight, or next Monday 00:00 UTC for `weekly`. | `chat`: "You've used today's 15 coach messages", with the reset time in local time. Otherwise: the coach is busy. |
| `attestation_failed` | `401` | Missing or bad headers; challenge unknown, used or expired; key id unknown (never registered, or expired after 180 days unused); signature, app id or counter check failed; or a bypass header where it isn't allowed. | Re-attest once (new key, new challenge, register), then retry once. If it fails again, server error. |
| `bad_request` | `400` | Body malformed, over a limit, or breaking a conversation rule. | A bug: server error, don't retry. |
| `upstream_unavailable` | `503` | Anthropic is overloaded (529), rate limiting (429), erroring (5xx) or unreachable, or the request ran past the 110 s deadline (counted from its start). | Server error ("try again shortly"). |
| `server_error` | `500` | Anything else: a store outage, a misconfiguration, an unexpected stop reason. | Server error. |
| `coach_disabled` | `503` | The kill switch is off (`COACH_ENABLED` isn't `true`). Nothing was sent to Anthropic. | Show **"The coach is off right now."** Not a transport failure; no retry loop. |
| `not_subscribed` | `402` | The subscription is required and the request had none that counts: none sent, or expired, revoked, another product or app, or not signed by Apple. Only when `COACH_REQUIRE_SUBSCRIPTION=true`. | Show the paywall (steady#182). |
| `device_limit` | `403` | The subscription is required and already in use on 5 other devices (attested keys) in the last 30 days. | Say so; a key unused for 30 days frees its place. |

The counter in each assertion must be **strictly greater** than the last one the server
accepted for that key (App Attest increments it for you). Send one reply at a time per key:
two concurrent requests can arrive out of order, and the older counter is then rejected.

#### Example

```text
POST /api/coach/reply
x-steady-attest-key-id: 3Jc...=
x-steady-attest-assertion: omlzaWduYXR1cmVY...
x-steady-attest-challenge: q9Xm3...
content-type: application/json

{"kind":"chat","weekContext":"Days, oldest first (...)\nMon Nov 2: logged fully","turns":[{"role":"person","text":"Which days did I skip?"}]}
```

```text
HTTP/1.1 200 OK
content-type: text/event-stream; charset=utf-8

event: snapshot
data: {"text":"You skipped"}

event: snapshot
data: {"text":"You skipped Tuesday and had no check-in on Sunday."}

event: done
data: {"stopReason":"end_turn"}

```

### `POST /api/food/estimate`

One estimate of what's in a meal, from a description, a photo, or both (steady-backend#12;
steady `docs/technical_decisions.md`, "Voice food logging writes to Apple Health, and is
paid" and "Steady is the food log, and photo estimates ship in 1.2.0"). The answer is one
JSON object, not a stream. The app shows it on the review screen; nothing reaches Apple
Health until the person confirms it there.

#### Headers

The same as [`/api/coach/reply`](#headers): the key id, the assertion and the challenge, or
`x-steady-dev-bypass` from a debug build on the Simulator. The assertion's
`clientDataHash` is `SHA-256(challenge ‖ body)` over the exact body bytes, photo included.

#### Body

JSON, UTF-8, at most **3 MB** (3,145,728 bytes). No other fields are allowed.

```jsonc
{
  "text": "two scrambled eggs and a slice of toast",  // optional with a photo; required without one
  "photo": "<base64 JPEG>",                          // optional
  "locale": "en-US",                                 // required
  "requestId": "3f2b8c1e-7d4a-4c9b-9e21-5a6f0d8b7c43", // required: the same on every retry
  "subscription": {                                  // required, except with the dev bypass
    "store": "app_store",
    "signedTransaction": "<Transaction.jwsRepresentation>"
  }
}
```

| Field | Rule |
|---|---|
| `text` | At most **1,000** characters, counted as Unicode code points (Dart runes), with or without a photo. Trimmed. Without a photo it can't be blank. |
| `photo` | **Standard base64 with padding** (no `data:` prefix, no line breaks) of a **JPEG** (it must start `FF D8 FF`), at most **2 MB** (2,097,152 bytes) decoded. The phone shrinks and re-encodes it first (steady#230). |
| `locale` | A BCP 47 tag: a 2–3 letter language and up to three subtags (`en`, `en-US`, `zh-Hant-TW`), at most 35 characters. Dart's `en_US` form is accepted. It's sent to the model, after the instructions, so amounts come back in the units people there use. |
| `requestId` | A **UUID** (`8-4-4-4-12` hex, an RFC 9562 version and variant; either case), made once per meal and sent **unchanged on every retry of it**, after a relaunch too (the app uses its pending estimate's id). A retry with the same id isn't counted again: see [Retries](#retries-the-requestid) below. Never logged. |
| `subscription` | As for the coach ([Subscription check](#subscription-check)). Inside the body, so the assertion covers it. |
| `appTransaction` | Optional, as for the coach ([TestFlight and App Review](#testflight-and-app-review)). |

A request **with a photo** is a **photo estimate**; one **without** is a **described**
estimate (typed or spoken: the server only ever sees text). They have separate limits.

#### Response

`200`, `content-type: application/json`:

```json
{
  "items": [
    {
      "name": "Scrambled eggs",
      "amount": "2 large",
      "kcal": 180,
      "proteinG": 12,
      "carbsG": 2,
      "fatG": 14,
      "confidence": "high"
    }
  ],
  "notFood": false
}
```

| Field | Meaning |
|---|---|
| `items` | One per food or drink. Empty when `notFood` is `true`. |
| `name`, `amount` | Short text: the food, and the amount in everyday measures ("2 large", "1 cup"). |
| `kcal`, `proteinG`, `carbsG`, `fatG` | Numbers, never negative. They may have decimals: round for display. |
| `confidence` | `high`, `medium` (a typical portion or recipe was assumed) or `low` (a guess). |
| `notFood` | `true` when there was nothing to log: a question, a request for advice or a target, a photo with no food in it. Show "No food in that one." |

The shape is `FoodEstimateSchema` in `src/food/estimate.ts`. A reply that breaks it, or the
rules the schema can't carry (`notFood` with items; a negative or non-finite number), is
never sent: the app gets `server_error`.

#### Error codes

The body is `{"error": {"code": "<code>"}}`, plus `"retryAfter"` and `"scope"` for
`rate_limited`. **The code is authoritative.** The codes are the coach's.

| `code` | HTTP | Meaning | What the app does |
|---|---|---|---|
| `rate_limited` | `429`, with a `retry-after` header | `scope` says which limit: `photo` (5 photo estimates today) or `described` (15 described ones). `global` only reaches dev-bypass requests. `retryAfter` is seconds until the next UTC midnight. | "You've used today's 5 photo estimates" (or 15 descriptions), with the reset time in local time (now + `retryAfter`). Adding by hand still works. |
| `not_subscribed` | `402` | No subscription that counts: none sent, or expired, revoked, another product or app, or not signed by Apple. **Always required here**, whatever `COACH_REQUIRE_SUBSCRIPTION` says. | Show the paywall. |
| `device_limit` | `403` | The subscription is in use on 5 other devices in the last 30 days (the same cap as the coach's). | Say so. |
| `attestation_failed` | `401` | As for the coach. | Re-attest once, then retry once. |
| `bad_request` | `400` | Body malformed or over a limit: no text and no photo, text over 1,000 characters, a photo that isn't padded base64, isn't a JPEG or is over 2 MB, a bad locale, a missing or malformed `requestId`, an unknown field. | A bug: don't retry. |
| `refusal` | `422` | The model declined to answer. | "Couldn't estimate that one." Offer to describe it instead, or add it by hand. |
| `upstream_unavailable` | `503` | Anthropic is overloaded, rate limiting, erroring or unreachable, or the estimate ran past the 50 s deadline. | "Try again shortly." The app's background retry fits here. |
| `server_error` | `500` | Anything else: the model's reply didn't fit the schema or was cut off, a store outage, a misconfiguration. | "Try again." |
| `coach_disabled` | `503` | The coach's kill switch (`COACH_ENABLED`) is off: it covers estimates too. Nothing was sent to Anthropic. | "Estimates are off right now." No retry loop. |

**Only an estimate that comes back counts** against the day's limit: a `200`, `notFood`
included. Every error after the limit check (`refusal`, `upstream_unavailable`,
`server_error`) gives the count back, best-effort as for the coach: `refunded: false` in the
log means the decrement failed (Redis unreachable, say), and that estimate stays counted.
Unlike the coach, a refusal doesn't count, since no estimate came back.

#### Retries: the `requestId`

The proxy can finish an estimate, and count it, without the answer reaching the phone (a
dropped connection, or the app's 60 s timeout firing near the proxy's 50 s deadline), and the
app then sends the same meal again. The `requestId` keeps that from counting twice:

- **The first attempt with an id counts** as above. If it fails (any error after the limit
  check, or `rate_limited`), the id's count is given back with the others, so the id isn't
  left marked as counted and its retry counts as the first.
- **While an earlier attempt with the same id stands** (answered, or still running), the next
  **2** attempts with it are answered **without counting** against the day's photo or
  described limit, **even when that limit is now used up**: the meal was already paid for.
  They're "free retries". A failed free retry gives its free retry back.
- **The bound on reuse:** free retries are capped at **2 per subscription per kind (photo,
  described) per UTC day**, whatever ids they carry. Past either cap, a retry counts as a new
  estimate (and is refused with `rate_limited` once the limit is used up). So reusing ids for
  different meals gets at most 2 photo and 2 described estimates a day past the limits (7 and
  17), never more.
- Free retries still count towards `COACH_GLOBAL_DAILY_LIMIT` (each is a real call to
  Anthropic).
- Counted per subscription, as the limits are: a retry from another of the person's devices
  is free too. A photo's id never makes a described estimate free, or the other way round.
- An id is remembered from its first use until **1 hour after that UTC day ends**, so a retry
  just after midnight is still free (from the new day's free retries). Reusing it never moves
  that expiry.

What's stored: one counter per id (`food-id:<kind>:<subscription>:<requestId>`, how many
attempts with it stand) and one per day (`food-retry-<kind>:<day>:<subscription>`). The id is
random, made by the app: nothing from the meal, and nothing that could stand in for it, is
kept. The log says what happened (`retry`: `new`, `free` or `counted`), never the id.

Why a fixed number of free retries rather than tying the id to the meal: that would need a
keyed hash (HMAC) of the meal, and the proxy has no server secret of its own to key it with
(the Anthropic key and the Redis token are credentials for other services, and the Redis
token sits next to the hashes). A plain hash of a short text is reversible by guessing. The
fixed cap keeps nothing derived from the meal at all.

#### Example

```text
POST /api/food/estimate
x-steady-attest-key-id: 3Jc...=
x-steady-attest-assertion: omlzaWduYXR1cmVY...
x-steady-attest-challenge: q9Xm3...
content-type: application/json

{"text":"a bagel with cream cheese","locale":"en-US","requestId":"3f2b8c1e-7d4a-4c9b-9e21-5a6f0d8b7c43","subscription":{"store":"app_store","signedTransaction":"eyJ..."}}
```

```text
HTTP/1.1 200 OK
content-type: application/json; charset=utf-8

{"items":[{"name":"Bagel with cream cheese","amount":"1 bagel, 2 tbsp cream cheese","kcal":370,"proteinG":12,"carbsG":50,"fatG":13,"confidence":"medium"}],"notFood":false}
```

#### The request to Anthropic

`buildFoodParams` in `src/food/estimate.ts`, the same request the food eval measures
(`evals/food/README.md`):

| Setting | Value |
|---|---|
| `model` | `claude-opus-5-5`, for photos and descriptions (Jordan, 2026-12-08, after the food eval) |
| `system` | The instructions (`src/food/instructions.ts`, with a `cache_control` breakpoint; about 1,060 tokens, so they do cache), then the locale line (`foodLocaleNote`) as a second block |
| user turn | The photo (if any), then the text, or "Log what's in this photo." for a photo alone |
| `output_config` | `effort: "low"`, `format`: the JSON schema from `FoodEstimateSchema` |
| `max_tokens` | 4,096 (thinking and the JSON together) |
| `metadata` | not sent: nothing that identifies the device |
| client | `client.messages.create`, not streamed; the coach's client (1 retry), aborted at 50 s from the request's start |

Change the instructions, the schema, the effort, the model or the locale line, and run the
food eval again (`npm run eval:food`).

### Dev bypass

App Attest isn't supported in the Simulator. A debug build there sends
`x-steady-dev-bypass: <token>` instead of the three attestation headers (no challenge
needed). The server honours it only when **all** hold:

- `VERCEL_ENV` isn't `production`, **and**
- `APP_ATTEST_ENV` isn't `production`, **and**
- `COACH_DEV_BYPASS_TOKEN` is set; the header is compared to it in constant time.

Anywhere else, a request carrying the header is rejected outright (`401
attestation_failed`), even if it also carries a valid assertion. Bypass requests share one
daily counter (`dev-bypass`) for coach replies, and the food estimate's photo and described
limits under `dev-bypass` too. They skip the subscription check on both endpoints.

### Vercel Deployment Protection (for #150 / #151)

Vercel puts **Preview** deployments behind Vercel Authentication by default, which answers
the app with a login page before the proxy runs. Either turn it off for Preview (Project →
Settings → Deployment Protection), or have debug builds send Vercel's
`x-vercel-protection-bypass: <Protection Bypass for Automation secret>` header as well.
Production deployments are public; App Attest is what protects them.

## Groups

Decision: steady `docs/technical_decisions.md`, "Groups: a few friends, a small server, no
sign-up", "Groups: privacy, reports and bans" and "Groups: inactivity, handover and the rules
screen".

### Members

A member is a name, a random id and a 256-bit secret. There's no email, password or recovery.

| Request | Auth | Body | Success |
|---|---|---|---|
| `POST /api/groups/members` | App Attest, with the same headers as a coach reply | `{"name": "Maya"}` | `201 {"memberId": "<uuid>", "secret": "<43 characters>"}` |
| `PATCH /api/groups/members/me` | member headers | `{"name": "Mina"}` | `204` |
| `DELETE /api/groups/members/me` | member headers | none | `204` |

- **The secret is sent once**, in the `201`. Keep it in the Keychain. The server stores only
  its SHA-256, so it can't be sent again: if that response is lost, create a new member.
- **Member headers:** `x-steady-member-id` and `x-steady-member-secret`, both as they came.
  Every groups endpoint except creating a member uses them, and none of those need App Attest.
- **Delete** removes the member's name, memberships, stones, and the waves they sent and
  received. Groups they ran are handed on ([Going](#going)).
  A report they sent stays, without saying who sent it. Reports about them go.
- **A ban** deletes the member the same way and keeps only their secret's SHA-256, the day and
  the reason, for a year. Jordan bans from [a report](#handling-reports).
- **Name rules:** trimmed, 1 to 24 Unicode code points, something visible, no control or
  invisible formatting characters, and not on a short list of blocked words
  (`src/groups/name.ts`).

Errors are `{"error": {"code": "..."}}`:

| `code` | HTTP | Meaning | What the app does |
|---|---|---|---|
| `invalid_name` | `422` | The name breaks a rule above. | Ask for another name. |
| `member_auth_failed` | `401` | Headers missing or malformed, a wrong secret, or a member who never existed or was deleted. Always the same answer. | Join again as a new member. |
| `member_banned` | `403` | This secret was banned from groups in the last year. Comes with `appealCode`, e.g. `{"error": {"code": "member_banned", "appealCode": "K7QM-2XRD"}}`: 8 letters and digits, always the same for one ban. | Keep the secret, say they can't use groups, show the code to quote in an email, and don't offer to create or join one. |
| `attestation_failed` | `401` | Creating a member only: as for the coach. | Re-attest once, then retry once. |
| `rate_limited` | `429` | With `retryAfter` and `scope`: `device` or `global` (creating), `member` (everything else). | Try later. |
| `groups_disabled` | `503` | The kill switch is off. Never for a delete. | Say groups are off right now. |
| `bad_request` | `400` | Malformed body. | A bug: don't retry. |
| `server_error` | `500` | Anything else. | Try later. |

**Limits**, per UTC day, counted in Redis apart from the coach's: `GROUPS_CREATE_DAILY_LIMIT` (5)
new members per device, `GROUPS_CREATE_GLOBAL_DAILY_LIMIT` (500) across all devices, and
`GROUPS_MEMBER_DAILY_LIMIT` (1,000) requests per member. Deleting isn't limited.

**Kill switch:** groups answer only when `GROUPS_ENABLED` is exactly `true`. Off, they answer
`groups_disabled` before touching Redis or Postgres. The one exception is
`DELETE /api/groups/members/me`, which always works, so people can delete their data while groups
are paused. The switch is separate from `COACH_ENABLED`: neither affects the other.

### Groups and invites

All of these take the member headers and count towards `GROUPS_MEMBER_DAILY_LIMIT`. **Ids and codes go
in the JSON body, never in the URL**, because Vercel's request logs keep URLs.

| Request | Body | Who | Success |
|---|---|---|---|
| `GET /api/groups` | none | anyone | `200 {"groupLimit": 3, "groups": [<group>], "memberSince": "2026-12-24"}` |
| `POST /api/groups` | `{"name": "Crew", "today": "2026-12-24"}` | anyone | `201 {"group": <group>}` |
| `PATCH /api/groups` | `{"groupId", ...changes}` | runs it | `200 {"group": <group>}` |
| `POST /api/groups/invite` | `{"groupId", "on": true}` | runs it | `201 {"code": "K7QM4XRD", "expiresAt": "<ISO 8601>"}` |
| `POST /api/groups/invite` | `{"groupId", "on": false}` | runs it | `204` |
| `POST /api/groups/join` | `{"code": "k7qm-4xrd", "today": "2026-12-24"}` | anyone | `200 {"group": <group>}` |
| `POST /api/groups/leave` | `{"groupId"}` | in it | `204` |
| `POST /api/groups/remove` | `{"groupId", "memberId"}` | runs it | `204` |

A group:

```json
{
  "groupId": "<uuid>",
  "name": "Crew",
  "youRunIt": true,
  "inactiveMonths": 2,
  "members": [{ "memberId": "<uuid>", "name": "Maya", "runsGroup": true }],
  "running": { "inviteExpiresAt": "<ISO 8601>", "nextMemberId": null, "tookOver": false, "nameReset": false }
}
```

Members are longest-standing first. `running` is there only for whoever runs the group:
`inviteExpiresAt` is `null` with no working invite, `nextMemberId` is who takes over, and `tookOver` means
they haven't been told "You run this group now." yet. `nameReset` means the group's name was changed to "Group"
after a report: say "This group's name was changed after a report. Choose another one." Renaming ends it.

`memberSince` is the day this person first used Groups. It stays the same when they leave a group, and starts again
after they delete their data. The app counts the stones that unlock stickers from it. It's a UTC day, so for
someone west of there it can be the day after the one on their calendar.

`GET /api/groups` also has `"nameReset": true` when this person's own name was changed to "Friend" after a report, and
only then: say "Your name was changed after a report. Choose another one." `PATCH /api/groups/members/me` ends it.

`GET /api/groups` also has `"leftGroups": [{"groupId", "name", "inactiveMonths"}]` when the clean-up took
this person out of a group for being away, and only then. Say "You haven't opened Steady in 2 months, so you're
no longer in this group. You can rejoin with an invite.", then send `POST /api/groups/left-seen`.
Rejoining also ends it. Leaving, and being removed by someone, don't put anything there.

**Changes** (any of these, all applied or none):

- `name`: 1 to 40 characters, by the member name rules.
- `inactiveMonths`: 1, 2 or 3; a new group has 2. If a shorter time would take people out, the
  answer is `confirm_inactivity` with how many, and nothing changes. Ask, then send it again with
  `"confirmedLeaving": <that number>`. If it's more people by then, it asks again. The daily
  [clean-up](#the-daily-clean-up) takes them out, not this request.
- `nextMemberId`: someone in the group, or `null` for no choice.
- `tookOverSeen`: `true`, once the app has shown that they run it now.

**Invites.** A code is 8 characters from `34679ACDEFGHJKMNPQRTVWXY`; joining takes it in any case, with
or without dashes and spaces. It works for 7 days, for as many people as there's room for. It's
sent once: the database has only `HMAC-SHA-256(GROUPS_INVITE_KEY, code)`, so to show it again, the app
keeps it or makes a new one. A new code turns off the old one.

**Limits:** 8 people in a group, and `groupLimit` groups per person, both checked with the rows locked. The app
never has its own number for `groupLimit` (`src/groups/limits.ts`). Wrong codes are limited per UTC day, to
`GROUPS_JOIN_MEMBER_DAILY_LIMIT` (20) per member and `GROUPS_JOIN_ADDRESS_DAILY_LIMIT` (100) per IP
address. Redis holds the address only as a keyed hash that changes daily. Codes that work don't count.

| `code` | HTTP | Meaning | What the app does |
|---|---|---|---|
| `group_not_found` | `404` | No such group, or they aren't in it. Always the same answer. | Reload the groups. |
| `not_group_owner` | `403` | Only whoever runs the group can do this. | Reload the groups. |
| `member_not_in_group` | `404` | The person to remove or pick has gone. | Reload the groups. |
| `group_limit` | `409` | They're in as many groups as they can be. Comes with `groupLimit`. | Say so, with the number. |
| `group_full` | `409` | The code works, but the group has 8 people. | "This group is full." It can work later. |
| `invite_invalid` | `404` | Wrong, expired or turned off. Always the same answer. | Ask for another code. |
| `confirm_inactivity` | `409` | Comes with `wouldLeave`. | Say how many, and ask. |
| `rate_limited` | `429` | Also `scope: "address"`, when joining. | Try later. |

#### Going

However someone goes (leaving, being removed, being away too long or deleting their data), their membership goes at once,
and with their last group their stones and waves are deleted. Removing someone turns off the
invite. If they ran the group, it passes to the person they picked, or else the longest-standing
member, and the invite is turned off. The last person out deletes the group. All of it is `takeOut`
in `src/groups/groups.ts`.

### Stones, waves and reports

All with the member headers, and with ids in the body.

| Request | Body | Success |
|---|---|---|
| `PUT /api/groups/stones` | `{"start": "2026-10-30", "days": {"2026-10-30": "logged", "2026-11-02": "partial"}, "wholeWeek": true}` | `204` |
| `POST /api/groups/week` | `{"groupId", "start": "2026-10-30"}` | `200 {"start", "members": [{"memberId", "name", "days": {"2026-11-02": "partial"}}]}` |
| `POST /api/groups/waves` | `{"memberId", "day": "2026-11-02", "with": "line.thank-you"}` | `204` |
| `GET /api/groups/waves?day=2026-11-02` | none | `200 {"waves": [{"memberId", "name", "groupIds": ["<uuid>"], "with": "line.thank-you"}]}` |
| `POST /api/groups/report` | `{"memberId", "reason"}` or `{"groupId", "reason"}` | `204` |
| `POST /api/groups/left-seen` | `{"groupId"}` | `204` |
| `POST /api/groups/push` | `{"on": true, "token", "environment": "production", "timeZone": "America/Chicago"}` or `{"on": false, "token"}` | `204` |

**Days** are the person's own calendar days, `yyyy-mm-dd`. The server doesn't know their time zone, so
"the future" starts after the day it is 14 hours ahead of UTC, the furthest ahead anywhere.

**Sending a week.** `start` is a Friday, and the stored Friday to Thursday week becomes exactly `days`: a day
left out loses its stone, and sending the same week again changes nothing. A day is `logged` or `partial`.
`skipped`, any other value or field, a `start` that isn't a Friday, a day outside the week or in the
future, and a week that began more than 8 weeks ago are all `bad_request`, and nothing changes. The log's
`reason` says which. Someone in no group gets `group_not_found`: reload the groups.

`wholeWeek` is optional, and only ever `true`. An app sends it once the person has agreed to a consent
screen saying friends see the whole week they join in. The server remembers it for that member, and a
later request without it doesn't undo it.

**Reading a group's week.** Longest-standing first. A day with no stone isn't there, whether it was
skipped or never answered. For everyone reading, each person's stones start on the Friday of
the week they joined that group if they've sent `wholeWeek`, and on the day they joined if they haven't:
Steady 1.4.0 told people "from the day you join". Nothing from before that Friday ever shows, even if another of
their groups can see it.

The day they joined is the `today` the app sent when they started or joined it: the date where they are. It has to
be today somewhere, or it's `bad_request`. Without it the server uses the latest date it can have been, in
the time zone furthest ahead, which can hide the day they joined: in New York, someone who joins after 5 or
6 AM shows from the next day.

**Waves.** One a day from one person to another, however many groups they share. `day` is the sender's own
today, and has to be today somewhere. A second one is `204` too, and does nothing. Waving at yourself or
at anyone not in a group with you is `member_not_in_group`. Reading gives the waves for the `day` asked for, from
people still in a group with you; `groupIds` are the groups you share. For friends in other time
zones, whose today can be your yesterday, ask for the day before as well.

`with` is optional both ways: the id of one line or sticker from `src/groups/wave-extras.ts`, never text. An id that
isn't there is `bad_request`, and so is any `with` on a server from before #46, so **deploy an id before the app that
sends it**. Only the person waved at gets it back, and a plain wave has no `with`. An app that doesn't know an id shows
a plain wave. A second wave that day doesn't change what the first one carried. The server doesn't check that a
sticker was unlocked: it isn't told, and nothing is lost if someone gets around it. It's never logged.

**Reports.** `reason` is `offensive_name`, `impersonation`, `bothering_me` or `other`, with no free text. Only
about someone in a group with you (else `member_not_in_group`) or a group you're in (else `group_not_found`). It
stores the name as it was. The same report again, while the first is waiting, is `204` and stores nothing.

Each stored report emails Jordan through Resend (`src/groups/report-email.ts`), from `reports@mail.jnnabugwu.dev`. It
has only the report's id and reason, and the command that shows the rest: never a name, member or group. The
report is stored either way. If the email didn't go, the log has `alert: "report_not_emailed"` and a `reason`:
`not_configured`, `no_answer` (2 seconds) or Resend's status, like `RESEND_403`. It isn't sent again, but the report
is in [the list](#handling-reports) until it's handled.

### Wave notifications

A new wave sends the other person's devices "Maya waved at you" / "Tap to see your group's week." With a line, the
second part is its words, like “Rooting for you”; with a sticker, "Sent you a sticker".

**In the app.** Send `{"on": true, ...}` once they're in a group and iOS gives a token, and again when the token or
the time zone changes. `token` is Apple's, as hex; `environment` is `sandbox` for a build run from Xcode, else `production`;
`timeZone` is the IANA name. Send `{"on": false, "token"}` when they turn notifications off. In no group it's
`group_not_found`. Leaving the last group or deleting the member removes the token here too.

**What arrives.** The payload's `aps.category` is `steady.wave`, and `groupId` is the group to open: of those they
share, the one the person joined first. Nothing in it is about anyone's week.

- **At most one a day** per person, by the date where they are, whoever waves and in whichever group. With several
  devices, the last one registered decides the date, and all of them get it.
- **From 9 PM to 9 AM** on a device's own clock it's passive: no sound, and the screen doesn't light up.
- Apple stops trying after 12 hours.
- **A failure never fails the wave.** The log has `alert: "wave_not_pushed"` and a `reason`: `not_configured`, `config`
  (`APNS_KEY` can't be read), `apns_no_answer` (nothing in 3 seconds), or Apple's status and error, like
  `apns_403_InvalidProviderToken`. If Apple certainly didn't deliver it, the next wave that day can notify.
- A token Apple calls dead (`410`, `BadDeviceToken`) is deleted. `DeviceTokenNotForTopic` is only logged, because it
  would mean our bundle id is wrong, not the token.

**The key.** One Apple push key (`.p8`, Sandbox & Production) works for both. Check it before it goes into Vercel; this
sends nothing to anyone:

```sh
npm run check:push-key -- ~/Downloads/AuthKey_XXXXXXXXXX.p8 XXXXXXXXXX
```

### Handling reports

Jordan's commands, run on a Mac. No endpoint does any of this. `vercel env run` passes the database address to the
command, so it's never saved on the Mac:

```sh
vercel env run -e production -- npm run reports -- list
```

| Command | What it does |
|---|---|
| `list` | The reports waiting, oldest first. |
| `show <report>` | One report, with the name as it was and as it is now. |
| `dismiss <report>` | Closes it. |
| `reset-name <report>` | Changes the name to "Friend" or "Group" (`nameReset`), and closes every waiting report of that name. |
| `ban <report>` | Bans the reported person, or whoever runs the reported group now, who may not have named it. It turns off the invites of every group they were in. |
| `lift-ban <code>` | Undoes a ban, from the `appealCode` they quote. What was deleted doesn't come back. |

`<report>` is the id, or how it starts. Each command first says which database it's on. The last three ask before
changing anything, and do nothing if what they showed has changed since. A closed report is deleted after 30 days.
A ban deletes the reports about that person. A report about a group's name stays waiting until the name changes.

### The daily clean-up

`GET /api/groups/clean-up`, from Vercel's cron (`vercel.json`), once a day some time after 09:00 UTC. It needs
`Authorization: Bearer <CRON_SECRET>`, which Vercel sends; anything else is `401` `cron_auth_failed`, and with
no usable `CRON_SECRET` it's `500` for everyone. It:

- deletes stones and waves more than 8 weeks old, expired invites, reports 30 days after `handled_on`, bans after a year,
  and `leftGroups` notices after 6 months;
- deletes members with no requests for 6 months;
- takes people out of each group they've been away from for its 1, 2 or 3 months, whoever runs it
  included. The invite stays on unless the group changes hands.

Any groups request counts as being here, and is recorded by UTC day. Each person is handled in a transaction
that locks their row and checks again, so someone who has just opened Steady stays. It works from
dates alone, so a late, repeated or missed run does no harm, and Vercel doesn't retry one. It stops after 40 seconds
(`alert: "clean_up_unfinished"`) and the next run carries on.

With `GROUPS_ENABLED` off it still deletes by date, but takes nobody out and deletes no member, because
nobody can show they're here. If it's off for weeks, people can be past their time when it comes back on,
and the next run takes them out unless they open Steady first.

### One function for several paths

Every file under `api/` is a Vercel function, and the Hobby plan allows 12 in a deployment. There are 11. The
other groups paths share `api/groups/index.ts`: `vercel.json` rewrites them there, and it
picks the handler by the path that was asked for (`SHARED_ENDPOINTS` in `src/handlers/groups.ts`). New groups
endpoints go the same way. `test/groups-api.test.ts` checks the table, the rewrites and the count.

### A member and an attest key are never together

The coach uses the same App Attest key, so storing or logging it with a member would tie coach
use to a named person. The key is checked when a member is created, counted in Redis for the day,
and forgotten. No table has a column for it, the log line for creating a member leaves out `key`,
and `members` keeps days rather than times so a row can't be matched to a coach log line.
`test/groups-members.test.ts` checks all of this, and lists every column so a new one gets a look.

### Groups database

Postgres on Neon, through `GROUPS_DATABASE_URL`. Use its pooled connection string, and require TLS
(`sslmode=verify-full`).

**There is one database, for Production only.** Never set its connection string in Preview or
Development: unfinished code would run on real people's data. So groups stay off in Preview, and
debug builds, which talk to Preview, can't use them. Test groups with `npm test` and
[`npm run try:groups`](#trying-groups). The first check on a real phone is a TestFlight build, against the live
database. To test groups in Preview later, give it a separate Neon project, not a branch: a branch
copies its parent's data.

Migrations are the SQL files in `migrations/`, applied in name order, once each, in one
transaction. Nothing applies them on deploy: run this against Production **before** merging
code that needs them, since merging deploys. It prints the database's name and host first.

```sh
GROUPS_DATABASE_URL=... npm run db:migrate
```

Never edit a migration that has been applied; add the next number.

### Trying groups

`npm run try:groups` needs only a Postgres on your machine (`GROUPS_TEST_DATABASE_URL`, or
`postgres://localhost/postgres`). It starts a local server, takes three made-up people through starting,
joining, managing and leaving a group, stones, waves, a report and the clean-up, prints each answer, and drops the database it made. It
doesn't cover App Attest, Upstash, Neon or Vercel's routing; a TestFlight build does.

## Server-owned instructions

`src/coach/instructions.ts` and `src/coach/weekly.ts` hold the coach's instructions,
**word for word** from the app (`coach_domain/lib/src/coach_instructions.dart` and
`coach_weekly.dart`): `rules`, `weeklySession`, `chat`, `summary`, `summaryRequest`,
`forSession`'s layout and `weeklyTopicPrompt`, plus `CoachCopy.helpLine` for the tests.
`contextSummary` wasn't moved: it existed only for the on-device 4,096-token window. The
app's copies go away in #152.

- **System**: the kind's instructions (with a `cache_control` breakpoint), then
  `The person's data:\n<weekContext>` as a second block. Together they read as the app's
  `forSession(kind, data)`.
- **The person's text only ever goes in user turns**, never the system prompt.
- `test/instructions.test.ts` asserts every guardrail, one test per constraint, for each
  session kind (ported from the Dart test), so an edit can't silently drop one.

## Model settings

| Setting | Value | Why |
|---|---|---|
| `model` | `claude-opus-5-5` | |
| `thinking` | left out (runs adaptive) | Opus 5.5 can't disable thinking: `{type: "disabled"}` is a 400 at every effort. |
| `output_config.effort` | `low` for chat, weekly and summary | Opus 5.5 defaults to `medium`, so it's set explicitly. Measure quality, latency and cost before raising it. |
| `max_tokens` | 4,096 (chat, weekly), 2,048 (summary) | Covers thinking **and** the reply together, so it's generous; the instructions keep replies to two to five sentences. |
| `fallbacks` | `"default"`, beta `server-side-fallback-2026-07-01` | A classifier refusal is re-run server-side on the model Anthropic recommends for that refusal category. After a mid-stream fallback the text already streamed stays valid and the snapshot keeps growing. Only a refusal by the whole chain reaches the app (`refusal`). |
| `temperature`, `top_p`, `top_k` | not sent | Rejected on current models. |
| `metadata` | not sent | No `user_id`: Anthropic keeps inputs and outputs up to 30 days, and a stable per-device id with them would make the week's Health data "linked to the user" on Steady's App Privacy label. Adding one back means changing that answer to "Linked to you" first. |
| Client | `@anthropic-ai/sdk`, `client.beta.messages.stream`, 1 retry, 100 s timeout | |

Stop reasons: `end_turn` → `done end_turn`; `max_tokens` → `done max_tokens`; `refusal` →
`error refusal` (before any output or mid-stream). The stop reason is read from the final
message only after the stream ends.

**Prompt caching.** The instruction block carries a `cache_control` breakpoint, and chat
and weekly requests also use top-level automatic caching, so each turn reads the previous
turn's prefix. **The instruction blocks are under Opus 5.5's 512-token minimum cacheable
prefix** (chat ≈ 1,360 characters, weekly ≈ 1,770, summary ≈ 810; roughly 300 to 450
tokens), so the breakpoint on them alone caches nothing, silently. That's fine. The
automatic breakpoint covers instructions, week context and conversation, which passes 512
tokens after a turn or two. Check `cacheReadTokens` in the function logs on the second
and later turns of a session (the smoke script prints how).

**Preserved thinking.** Opus 5.5 ties thinking blocks to the model and the conversation,
and rejects a replayed block whose earlier conversation was edited. The proxy is
stateless: it sends coach turns back as **plain text, with no thinking blocks**. Per the
current docs the check applies only to thinking blocks that are replayed, so with none
sent there's nothing to validate and no 400 can come from it. The cost is that each turn
re-plans without the previous turns' reasoning; at `low` effort on short replies that's
small. The same docs say a fallback model (e.g. Claude Opus 5) can't read Opus 5.5's blocks
anyway.

## App Attest verification

`src/attest/`, following Apple's "Validating apps that connect to your server".

**Attestation** (`attestation.ts`, once per key):

1. Decode the CBOR attestation object: `fmt` must be `apple-appattest`, with
   `attStmt.x5c` (credential certificate, intermediate) and `authData`.
2. The credential certificate is issued and signed by the intermediate, and the
   intermediate by the **pinned Apple App Attestation Root CA**
   (`src/attest/apple-root.ts`, with its source URL and SHA-256 fingerprint; a test checks
   the fingerprint). Both CAs must be CAs; all three certificates in their validity period.
3. nonce = SHA-256(authData ‖ SHA-256(challenge)) must equal the credential certificate's
   extension `1.2.840.113635.100.8.2`.
4. SHA-256 of the credential public key (uncompressed P-256 point) must equal the key id.
5. authData: RP ID hash = SHA-256(`APP_ATTEST_APP_ID`); counter 0; AAGUID
   `appattest\0\0\0\0\0\0\0` when `APP_ATTEST_ENV=production`, `appattestdevelop` when
   `development` (each environment accepts only its own); credential id = key id.
6. Store the public key (SPKI DER) and counter 0, for 180 days, renewed on every assertion.

**Assertion** (`assertion.ts`, every reply): decode `{signature, authenticatorData}`;
check the RP ID hash; verify the ECDSA P-256 signature over
SHA-256(authenticatorData ‖ clientDataHash) with the stored key (`crypto.verify("sha256",
nonce, ...)`, DER signature); then atomically set the counter if it's strictly greater
(a Lua compare-and-set in Redis). The challenge is taken (GETDEL) before any of this.

**Verifier choice: small and hand-written, on Node's built-ins plus one CBOR decoder.**

- Certificates, chain and signatures: **Node's `crypto.X509Certificate`** (`checkIssued`,
  `verify`, `ca`, validity) and `crypto.verify`, which are OpenSSL underneath and ship
  with the runtime.
- CBOR: **[`cborg`](https://github.com/rvagg/cborg)** 6.2.1 (maintained, no dependencies,
  used across the IPFS ecosystem), with duplicate map keys rejected.
- The nonce extension: Node's `X509Certificate` doesn't expose extensions by OID, so
  `der.ts` has about 60 lines of strict DER reading for exactly that path (definite,
  minimal lengths, no trailing bytes).

Why not a library: the npm App Attest wrappers are small single-maintainer packages that
haven't kept up, and the whole check is about 150 lines here, every step tested.
`@peculiar/x509` was tried for reading the extension, but it needs a global
`reflect-metadata` polyfill at runtime, so it's a **dev dependency only**: the tests use
it to build a throwaway CA, intermediate and device certificates and produce real
attestations and assertions (`test/helpers/attest-fixtures.ts`). Production code takes
the trusted roots as a parameter and is always given Apple's.

What the tests can't prove is Apple's real byte layout. The first attestation from a
physical iPhone (#150) is the end-to-end check.

## Subscription check

The coach is paid (steady `docs/technical_decisions.md`, "The coach is paid", item 8). The
app sends StoreKit 2's signed transaction for the coach (`jwsRepresentation` from
`Transaction.currentEntitlements`) in the body's `subscription` field, and the proxy checks it
before calling the model. Like App Attest, it proves something about the purchase, not who
the person is: still no accounts.

`checkSubscription` (`src/subscription/subscription.ts`) is the one platform-neutral entry
point; the App Store is the only verifier today (`src/subscription/app-store.ts`), and a
Google Play one would be a second, picked by `subscription.store`.

**The App Store verifier**, with Apple's
[`@apple/app-store-server-library`](https://github.com/apple/app-store-server-library-node)
(`SignedDataVerifier`):

1. The certificate chain ends at the **pinned Apple Root CA - G3**
   (`src/subscription/apple-root.ts`, with its source URL and fingerprint; a test checks
   it), with Apple's marker extensions on the leaf and intermediate, and the ES256
   signature verifies.
2. `bundleId` is Steady's, and `environment` is `Production` or `Sandbox`. Sandbox counts by
   default, in every deployment, Production included: **App Review and TestFlight buy in
   sandbox**. `APP_STORE_ACCEPT_SANDBOX=false` refuses it (`environment`), which would also
   refuse App Review's purchases.
   Xcode's unsigned `Xcode` and `LocalTesting` transactions never count (Apple's library
   skips the signature for them, so they're refused before it).
3. Then the coach's own checks: an `Auto-Renewable Subscription`, one of `steady_monthly`
   and `steady_yearly`, no `revocationDate`, and `expiresDate` still ahead.

It runs **offline**: certificate dates are checked against the transaction's `signedDate`
and nothing is fetched (no OCSP). A signed transaction stays valid until its `expiresDate`,
so a refund before then isn't visible in it; the daily recheck is what catches that.

**The daily recheck.** About once a day per transaction, the proxy asks Apple's App Store
Server API (**Get All Subscription Statuses**, with the In-App Purchase key;
`src/subscription/app-store-status.ts`) for the subscription's current status: `1` active and
`4` billing grace period count; `2` expired, `3` billing retry and `5` revoked (refunded)
don't. The answer is cached in Redis for 24 hours (`sub:status:<subscription>:<transaction>`).
Keyed by the transaction, so someone who buys again after a refund is asked about afresh, not
refused for a day. Only one request asks when the cache expires: it claims the recheck in
Redis first (`sub:status-claim:…`, `SET NX`, 10 seconds), and a request that finds the claim
taken lets the signed transaction decide (`recheck: "in_flight"`). One request a day per
subscriber is far under Apple's limits (50 a second; a tenth of that in sandbox).

- **Apple not answering** (a timeout after 3 s, an error status, a network failure) is
  `unknown`: the signed transaction alone decides, and Apple isn't asked again for an hour.
- **Redis failing** (reading or claiming the cache) is `unknown` too, logged
  `recheck: "cache_error"`: the cache never fails a valid proof. A failed cache write is
  ignored; the next request asks again once the claim lapses.
- **No In-App Purchase key** in the deployment (`APPLE_IAP_*` unset, e.g. Preview): the
  recheck is skipped and logged `recheck: "not_configured"`.
- It adds Apple's round trip (typically well under a second) to one request per
  subscriber per day.

**One subscription, at most 5 devices.** A subscription's id is the store plus its
original transaction id (the same across renewals and devices). Redis keeps a sorted set
per subscription of the attested keys that used it, by last use (`sub:keys:<id>`, a Lua
script so the count and the add are atomic). A sixth key is refused (`device_limit`); a key
unused for 30 days drops out. Reinstalls and new phones make new keys, and App Store
3.1.2(a) wants a subscription to work on all of a person's devices, hence 5 and not 1.

### TestFlight and App Review

A TestFlight build sees only sandbox purchases, never the person's real one. So both routes
also take an optional `appTransaction` in the body: StoreKit's signed `AppTransaction`
(`jwsRepresentation`, at most 16,384 characters), inside the signed body like
`subscription`. When there's no subscription that counts, and it verifies against the same
pinned root as **Steady's**, with `receiptType: Sandbox`, the request goes ahead (logged
`subscription: "testflight"`). No device slot is bound. A production or Xcode one gets
nothing.

- **App Review is sandbox too**, and nothing tells them apart, so reviewers also get through.
  The app keeps the paywall in front of the coach on every install (steady#308).
- **Limits:** the subscriber's (chat, weekly, photo, described), per attested key, then
  `TESTFLIGHT_GLOBAL_DAILY_LIMIT` calls a UTC day across all such installs (scope `global`):
  the backstop if a public TestFlight link leaks.
- **Off:** `TESTFLIGHT_FREE_ACCESS=false`, or `APP_STORE_ACCEPT_SANDBOX=false`.

**Required, or shadow mode.** With `COACH_REQUIRE_SUBSCRIPTION=true`, a request without a
subscription that counts gets `not_subscribed` and Anthropic is never called. Unset (the
default), the check runs and logs what it found (`subscription`, below) but refuses nothing,
so it can be deployed before every build sends a subscription, and watched on real
TestFlight traffic before it's switched on. **Switch it on before 1.1.0 reaches the App
Store**: builds without steady#182 never send one.

The dev bypass (Simulator, never production) skips the check: the Simulator can't produce a
transaction Apple signed.

**Tests.** `test/app-store.test.ts` runs the verifier against a test CA built the way Apple's
chain is (`test/helpers/app-store-fixtures.ts`): that encodes our reading of Apple's format.
`scripts/record-transaction.ts` records a **real sandbox transaction signed by Apple** (from
the App Store Server API, with the In-App Purchase key) into
`test/fixtures/sandbox-transaction.json`, and the test verifies it against the real pinned
root. The same script saves Apple's real status reply (`test/fixtures/sandbox-status.json`),
which `test/subscription-status.test.ts` reads the way the recheck does. Until they're
recorded, those tests are skipped.

## Cost caps and the kill switch

- **Kill switch:** `COACH_ENABLED` must be exactly `true`. Otherwise `/api/coach/reply`
  answers `coach_disabled` (503) before reading the body or touching Redis or Anthropic.
  Change the variable and redeploy (Vercel applies env changes to new deployments) to turn
  the coach off without an app update.

**Subscribers** (a verified subscription, [Subscription check](#subscription-check)) get the
limits the paywall states (steady `docs/technical_decisions.md`, "The coach is paid", item 7),
counted **per subscription**, not per device, so a reinstall doesn't reset them and one
allowance covers all of a person's devices:

- **Chat:** `COACH_CHAT_DAILY_LIMIT` replies per UTC day (default **15**). Past it:
  `rate_limited`, `scope: "chat"`, `retryAfter` to the next UTC midnight.
- **The weekly check-in has its own allowance:** `weekly` and `summary` replies don't count
  against chat, and share their own `COACH_WEEKLY_SESSION_LIMIT` per UTC week, Monday 00:00 to
  Monday 00:00 (default **40**; a session is about a dozen replies plus its summary). It isn't
  a guarantee: a week's weekly and summary replies all draw on the same 40, so using them up
  (several sessions, say) blocks the check-in until Monday. Past it: `scope: "weekly"`,
  `retryAfter` to next Monday.
- **The global limit never refuses a subscriber.** Their requests still count towards
  `COACH_GLOBAL_DAILY_LIMIT`, but past it the log gets `alert: "global_daily_limit"` and the
  reply goes ahead. Set it well above subscribers × 35 (15 chat replies and 20 food
  estimates), and watch for the alert.

**Food estimates** (`POST /api/food/estimate`, always with a verified subscription), per
subscription per UTC day, counted apart from each other and from the coach:

- **Photos:** `FOOD_PHOTO_DAILY_LIMIT` (default **5**). Past it: `scope: "photo"`.
- **Described** (typed or spoken): `FOOD_DESCRIBED_DAILY_LIMIT` (default **15**). Past it:
  `scope: "described"`.
- Both reset at UTC midnight, and both count towards `COACH_GLOBAL_DAILY_LIMIT` (an alert
  only, as above). With the food limits, set it well above subscribers × 35.
- An estimate counts only when it comes back. A refusal, an unusable reply or an Anthropic
  failure gives the count back, best-effort: if the decrement fails (`refunded: false`), it
  stays counted.
- A retry with the same `requestId` isn't counted again: up to 2 per id, and 2 per
  subscription per kind per day, even past the limit
  ([Retries](#retries-the-requestid)).

**Without a verified subscription** (shadow mode, before steady#182; and the dev bypass), as
before:

- **Per device:** `COACH_DAILY_LIMIT` replies per attested key per UTC day (default 60);
  `scope: "device"`.
- **Global:** `COACH_GLOBAL_DAILY_LIMIT` replies across all devices per UTC day (default
  1,000), a backstop so a burst of new attestations can't run past the Console spend limit;
  `scope: "global"`. A device over its own limit doesn't use up the global allowance.

**A failed reply doesn't count.** When the call to Anthropic fails (before it starts, before
any text or mid-stream, the deadline included) or ends on an unexpected stop reason, the counts it took
are given back, best-effort: `refunded: true` in the log once the counters are decremented,
`refunded: false` if that failed (Redis unreachable, say), in which case the failed reply stays
counted. A refusal is the model's answer and counts; so
does a reply the app cancels, since its tokens were spent. A request refused for a limit
doesn't stay counted either.

Every limit answers `rate_limited` (429) with `retryAfter` (seconds) and `scope`. The day
resets at UTC midnight for 1.1.0; the app shows the time in the person's local time. Keep the
Anthropic Console spend limit set as well, with auto-reload on.

Food estimates cost less: measured on Opus 5.5 by the food eval, about 0.4 cents for a
typed meal and 0.7 cents for a small plate photo; an iPhone photo is projected at about 1.2
cents. At the daily limits that's at most about 12 cents a subscriber a day.

Rough cost per reply at `low` effort: a few thousand input tokens ($4/MTok, cache reads
$0.20/MTok) and a few hundred output tokens ($20/MTok), so around 2 to 4 cents; the
4,096-token output cap bounds the worst case near 10 cents. Measure with the logged token
counts.

## Logging

One JSON line per request (`src/log.ts`), with a fixed set of fields: route
(`food.estimate` for estimates), HTTP status, latency, error code and reason (from fixed
lists), `kind` (the coach's session kind, or `photo` / `described`), a 12-hex-char hash of the key id
(or `dev-bypass`), `stopReason`, refusal category, the serving model and whether a fallback
ran, input / output / cache-read / cache-write token counts, the time before calling
Anthropic (`preStreamMs`: body, Redis and verification) and from then to the first text
(`firstTextMs`; for an estimate, `upstreamMs`, the whole call), an
upstream error's class and status, whether the app cancelled, and what the subscription
check found: `subscription` (`verified`, `testflight`, `none`, `bypass`, `device_limit`, or why a proof
didn't count: `expired`, `revoked`, `product`, `app`, `environment`, `signature`,
`malformed`; or `store_not_entitled` when the daily recheck says `not_entitled`: refunded,
expired or in billing retry), the recheck when it ran (`recheck`: `entitled`,
`not_entitled`, `unknown`, `not_configured`, `in_flight` when another request was already
asking Apple, `cache_error` when Redis failed), a 12-hex-char hash of the subscription id (`sub`) and its environment
(`subEnv`), `alert` (`global_daily_limit`), for an estimate what its `requestId` was (`retry`:
`new`, `free` for a retry not counted again, `counted` for one past the free retries), and `refunded` for a failed reply: `true` when its counts were
given back, `false` when giving them back failed.

For `server_error`, on every route, the reason says what broke: `config` (a setting is missing or
unusable), `store` (Redis failed), a Postgres or Node error code (`42P01`, `ECONNREFUSED`) or
`unexpected`, and for an estimate also `invalid_reply`. When Anthropic is what failed, `upstreamError` says so
instead. Never the error's message: Upstash's quotes the whole Redis command.

Groups lines (every route starting `groups.`) have only the route, status, latency, error code and
reason, and `alert` (`report_not_emailed`, `clean_up_unfinished`, `wave_not_pushed`).

**Never logged:** a group member's name, secret, id or appeal code, a group's name or id, an invite code, a push token or what a notification says, a report's id or what it says, an IP address, an attested key's hash on a groups line, request or response bodies, the week context, turns, reply text, a
meal's text or photo, an estimate's items, its `requestId`, the raw key id, attestation or assertion bytes, challenges, the bypass token, signed transactions
or transaction ids, or upstream error messages (they can quote a request). `test/reply.test.ts` and
`test/food-estimate.test.ts` check a request's secrets don't appear in its log line.

Vercel's runtime logs hold what the function prints plus request metadata (method, path,
status, duration); they don't record request or response bodies. This repo configures no
log drain, and **none should be added that captures bodies**: the Vercel project doesn't
exist yet (#148), so check Project → Settings → Log Drains (and the team's) after
importing.

## Environment variables

Set in Vercel → Project → Settings → Environment Variables, per environment. `.env.example`
lists the names.

| Variable | Production | Preview | Development (`vercel dev`) |
|---|---|---|---|
| `COACH_ENABLED` | `true` | `true` | `true` |
| `ANTHROPIC_API_KEY` | the key (Sensitive) | the key, or a separate one | the key, or a separate one |
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` | set by the Upstash integration | same | same |
| `APP_ATTEST_APP_ID` | `UXZV3C926U.com.jmagic.steady` | same | same |
| `APP_ATTEST_ENV` | `production` | `development` | `development` |
| `COACH_DAILY_LIMIT` | e.g. `60` | e.g. `200` | e.g. `200` |
| `COACH_GLOBAL_DAILY_LIMIT` | e.g. `1000`; well above subscribers × 35 | e.g. `300` | e.g. `300` |
| `COACH_CHAT_DAILY_LIMIT` | unset (`15`, the paywall's number) | same | same |
| `COACH_WEEKLY_SESSION_LIMIT` | unset (`40`) | same | same |
| `FOOD_PHOTO_DAILY_LIMIT` | unset (`5`) | same | same |
| `FOOD_DESCRIBED_DAILY_LIMIT` | unset (`15`) | same | same |
| `COACH_DEV_BYPASS_TOKEN` | **unset** | a long random string | a long random string |
| `COACH_REQUIRE_SUBSCRIPTION` | unset (shadow mode); **`true` before 1.1.0 ships** | unset, or `true` to test | unset |
| `APP_APPLE_ID` | unset (`6826394186`, Steady's App Store id) | same | same |
| `APP_STORE_ACCEPT_SANDBOX` | unset (`true`: App Review buys in sandbox) | same | same |
| `TESTFLIGHT_FREE_ACCESS` | unset (`true`); `false` to make testers subscribe | same | same |
| `TESTFLIGHT_GLOBAL_DAILY_LIMIT` | unset (`200`) | same | same |
| `APPLE_IAP_PRIVATE_KEY` | the In-App Purchase key's whole `.p8` text (Sensitive) | unset, or the same to test the recheck | unset |
| `APPLE_IAP_KEY_ID` | its 10-character Key ID (Sensitive) | as above | unset |
| `APPLE_IAP_ISSUER_ID` | the App Store Connect Issuer ID (Sensitive) | as above | unset |
| `GROUPS_ENABLED` | unset until groups ship, then `true` | **unset**: no database | `true`, with a local Postgres |
| `GROUPS_DATABASE_URL` | the production groups database (Sensitive) | **unset, never the production one** | a local Postgres, never the production one |
| `GROUPS_CREATE_DAILY_LIMIT` | unset (`5`) | unset | e.g. `200`: every bypass request shares one count |
| `GROUPS_CREATE_GLOBAL_DAILY_LIMIT` | unset (`500`) | same | same |
| `GROUPS_MEMBER_DAILY_LIMIT` | unset (`1000`) | same | same |
| `GROUPS_INVITE_KEY` | `openssl rand -base64 32` (Sensitive). Changing it turns every invite off | unset | any 32 characters or more, never the production one |
| `GROUPS_JOIN_MEMBER_DAILY_LIMIT` | unset (`20`) | same | same |
| `GROUPS_JOIN_ADDRESS_DAILY_LIMIT` | unset (`100`) | same | same |
| `CRON_SECRET` | `openssl rand -hex 32` (Sensitive). Vercel sends it with the [daily clean-up](#the-daily-clean-up) | unset: crons run in Production only | any 16 characters or more |
| `APNS_KEY` | the push key's `.p8` file in base64 (Sensitive), [wave notifications](#wave-notifications) | unset | unset |
| `APNS_KEY_ID` | its 10-character id | unset | unset |
| `RESEND_API_KEY` | a Resend key that can only send, and only from `mail.jnnabugwu.dev` (Sensitive) | unset | unset |
| `REPORTS_EMAIL_TO` | where reports are emailed (Sensitive: the repo is public) | unset | unset |

- `BRAINTRUST_API_KEY` is **never** set in Vercel. It's only for running evals from your own
  machine (`evals/`), in your shell or a local `.env`. The proxy sends nothing to Braintrust:
  request and reply bodies hold Health data, cravings and what people type, and the proxy keeps
  no bodies anywhere (metadata-only logs).
- `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` are read first if present, for a
  database created outside the Marketplace.
- `APP_ATTEST_ENV` matches the app's entitlement: debug builds (development
  `appattest-environment`) talk to Preview, TestFlight and App Store builds (production) to
  Production. Unset means `production`.
- `APP_ATTEST_APP_ID`'s part after the team id is the bundle id the subscription check
  expects.
- The daily recheck runs only when all three `APPLE_IAP_*` are set. The private key may have
  real line breaks or literal `\n`s.
- An unusable value (`APP_ATTEST_ENV=staging`, `COACH_DAILY_LIMIT=0`) fails every request
  with `server_error` rather than guessing.
- Consider separate Upstash databases for Preview and Production, so test traffic doesn't
  share counters or keys with real devices.

## Local development

Node 22 (CI and Vercel use 22; Node 20 works locally with an engines warning).

```sh
npm ci
npm run lint && npm run typecheck && npm test

vercel link                  # once: link to the Vercel project
vercel env pull .env.local   # Development env vars into .env.local (gitignored)
vercel dev                   # http://localhost:3000

# In another terminal: a real reply through the bypass (costs a few cents).
node --env-file=.env.local --import tsx scripts/smoke.ts http://localhost:3000 chat
node --env-file=.env.local --import tsx scripts/smoke.ts http://localhost:3000 weekly
node --env-file=.env.local --import tsx scripts/smoke.ts http://localhost:3000 summary

# Against a Preview deployment (add VERCEL_AUTOMATION_BYPASS_SECRET if it's protected).
COACH_DEV_BYPASS_TOKEN=... npm run smoke -- https://<preview-url> weekly
```

The smoke script fetches a challenge (checks Redis), sends a sample request, prints each
SSE event with its timing, then the time to the first snapshot. Run it twice within 5
minutes and read `cacheReadTokens` in the function logs.

## Deploying

For Jordan, once (#148):

1. **Import the repo** in Vercel (Add New → Project → `jnnabugwu/steady-backend`).
   Framework preset: Other. Root directory: the repo root. No build command or output
   directory. Production branch: `main`. Every other branch and PR gets a Preview
   deployment.
2. **Connect Upstash**: Project → Storage (or Marketplace) → Upstash for Redis → create a
   database and connect it to the project. It sets `KV_REST_API_URL` and
   `KV_REST_API_TOKEN` (and others this proxy doesn't use).
3. **Set the environment variables** per environment, as in the table above.
   `COACH_DEV_BYPASS_TOKEN` in Preview and Development only. Mark `ANTHROPIC_API_KEY` and
   the bypass token as Sensitive.
4. **Set `COACH_ENABLED=true`** in each environment where the coach should answer.
5. **Redeploy** (Deployments → … → Redeploy) so the variables apply.
6. Check: Settings → Functions shows Fluid compute on (see `maxDuration` below);
   Settings → Log Drains has none; Deployment Protection is set the way #150 needs for
   Preview. Run the smoke script against the Preview URL.

**`maxDuration`.** `vercel.json` gives `api/coach/reply.ts` **120 s**, `api/food/estimate.ts`
**60 s** (the proxy gives up at 50 s, so the app always gets an answer), 10 s for the
challenge and 15 s for register. A low-effort streamed reply takes seconds; 120 s leaves room
for a long one, and the proxy's own 110 s deadline makes sure the stream still ends with an
`error` event before the platform cuts it. On the Hobby plan, 120 s needs **Fluid compute**
(the default for new projects, where Hobby allows up to 300 s). Without Fluid compute
Hobby caps functions at 60 s; then lower `maxDuration` to 60 and `REPLY_DEADLINE_MS` /
`UPSTREAM_TIMEOUT_MS` to about 50 s.

## Tests and CI

`npm test` (vitest) covers request validation, prompt assembly for each kind (the person's
text never in the system prompt), every SSE path (each stop reason, refusal before and
mid-stream, fallback, upstream errors before and mid-stream, cancel), the guardrails, the
kill switch, rate limits, attestation and assertion verification against generated
fixtures (each check failing on its own), the challenge and counter rules, and the dev
bypass being rejected in production. The groups tests run against a **real Postgres**, from
`GROUPS_TEST_DATABASE_URL`: its role must be able to create databases, and each test file makes
its own and drops it, so the one in the URL is never touched. Without the variable those tests
are skipped locally and fail in CI. For example:

```sh
GROUPS_TEST_DATABASE_URL=postgres://localhost/postgres npm test
```

`test/food-estimate.test.ts` runs the food estimate the
way a phone sends it (a registered key, an assertion over the whole body, a signed
subscription transaction; no bypass) through its limits, refunds and errors. No test calls Anthropic or Redis: the client is a
scripted fake and the store is in memory. `UpstashStore` itself is thin and exercised by
the smoke script against a deployment.

`.github/workflows/ci.yml` runs `npm ci`, lint, typecheck and test on every push to `main`
and every PR, with a throwaway Postgres 16 for the groups tests. It has no secrets.

## Secrets

`ANTHROPIC_API_KEY`, `GROUPS_DATABASE_URL`, `CRON_SECRET`, `APNS_KEY`, `RESEND_API_KEY` and the Upstash variables live in the Vercel project's environment
variables only. For local development, `vercel env pull .env.local`; `.env*` files (except
`.env.example`) and `.vercel/` are gitignored. Never commit a key.
