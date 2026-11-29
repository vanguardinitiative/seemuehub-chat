# seemuehub-chat

Chat and live-update service for Seemuehub. One Node process serves:

- REST under `/v1/api` (conversations, messages, read status, and the internal
  `/core-socket/payment`, `/orders` and `/agent-messages` hooks the backend
  calls), and
- socket.io on the same port, fanned out across instances with Redis pub/sub.

Pushing to `dev` deploys to production (`.github/workflows/deploy.yml`), so work
on a branch and open a PR.

## Run and test

```sh
npm install          # never npm ci: no lockfile is committed
npm run build        # tsc && tsc-alias
npm test             # builds, then node --test tests/ against dist/
```

The tests need neither Mongo nor Redis.

## Environment

| Variable | Required | Meaning |
| --- | --- | --- |
| `PORT` | no (8181) | HTTP and socket port |
| `MONGODB_URI` | yes | Shared database with seemuehub-backend |
| `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD` | yes | Pub/sub between instances |
| `JWT_SECRET_KEY` | yes | The backend's `JWT_SECRET`; verifies access tokens for REST and sockets |
| `CHAT_INTERNAL_KEY` | yes, for the backend's calls | Shared with seemuehub-backend. The backend-only routes (`POST /orders`, `POST /core-socket/payment`, `POST /agent-messages`) require it as `X-Internal-Key`, and refuse everyone while it is unset. See [Internal routes](#internal-routes-and-chat_internal_key) |
| `SOCKET_AUTH_MODE` | no (`enforce`) | `enforce` or `permissive` (an opt-in, logged as an error at boot in production); see below. Any other value stops the service at boot |
| `BACKEND_URL` | no | seemuehub-backend's origin (`https://api.seemuehub.com`, no `/api/v1`). With `CHAT_INTERNAL_KEY`, new private messages are pushed through it; see [Push notifications](#push-notifications). Not a URL: the service stops at boot |
| `STICKER_URL_PREFIX` | no (`https://seemuehub-storage.s3.ap-southeast-1.amazonaws.com/images/`) | Where sticker images live; a `STICKER` message's attachment must start with it (see [Stickers](#stickers)). Only needs setting if the bucket moves. Not an https URL ending in `/`: the service stops at boot |
| `ORG_CHAT_ENABLED` | no (`false`) | `true` turns on company ↔ candidate chat (see [Company conversations](#company-conversations)); needs `BACKEND_URL`, `CHAT_INTERNAL_KEY` and the backend's own `ORG_CHAT_ENABLED` |
| `ADMIN_SESSION_ENFORCED` | no (`false`) | `true` lets only a password + TOTP admin session read chats; see [Admin oversight](#admin-oversight). Turned on together with the backend's own `ADMIN_SESSION_ENFORCED`. Any other value stops the service at boot |
| `AGENCY_CHAT_ENABLED` | no (`true`) | `false` ignores `X-Seemue-Acting-For` and the socket's `auth.actingFor`: agency members are themselves only (see [Agency order conversations](#agency-order-conversations)). Needs `BACKEND_URL` and `CHAT_INTERNAL_KEY` to work; without them an acting request is a 503. Independent of `ORG_CHAT_ENABLED` |

`.env.example` lists them all. In production these come from the `ENV`
repository secret, which the deploy writes to `.env` for
`docker-compose.prod.yml` (`env_file: .env`). A changed
secret takes effect on the next deploy (re-run the latest deploy workflow).

## Sockets

### Connecting

Send the same access token REST gets as `Authorization: Bearer …`:

```js
import { io } from "socket.io-client";

const socket = io(CHAT_URL, {
  // A function, so every reconnect sends the current token.
  auth: (cb) => cb({ token: getAccessToken() }), // raw or "Bearer <token>"
});
socket.on("connect", () => socket.emit("SETUP", {}));
```

The token's `userId` claim is the caller. A present but bad token refuses the
connection with `connect_error`:

| `err.message` / `err.data.code` | What the client does |
| --- | --- |
| `TOKEN_EXPIRED` | Refresh the access token, then `socket.connect()` |
| `TOKEN_INVALID` | Treat as signed out |
| `RATE_LIMITED` | Only without a token: too many tokenless connections from this address (30 a minute); try again later |
| `ACTING_FOR_INVALID` | Only with a token: `auth.actingFor` is not a user id (see [Agency order conversations](#agency-order-conversations)) |

A socket that sends no token at all is a **legacy** socket (see
`SOCKET_AUTH_MODE`).

### Client → server

| Event | Payload | Notes |
| --- | --- | --- |
| `SETUP` | `{ userId?, conversationId? }` | Joins the caller's room, which is where their messages, orders and payments arrive. `userId` is ignored for an authenticated socket (a mismatch is logged). `conversationId` also joins that conversation's room (`NEW_MESSAGE_PAGE`) if the caller is a participant. Emit after every `connect`. |
| `NEW_MESSAGE` | `{ _id?, conversationId?, receiverId?, messageType, content, attachments?, replyTo?, ... }` | `senderId` is the caller whatever the payload says. With `conversationId` the caller must be a participant and `receiverId` is not needed (ignored if sent; a company conversation has no other participant); without it, `receiverId` is required and the private conversation between caller and `receiverId` is found or created. `replyTo` makes it a [reply](#replies). |
| `NEW_GROUP_MESSAGE` | `{ _id?, conversationId, messageType, content, replyTo?, ... }` | The caller must already be a participant. |
| `REACT_MESSAGE` | `{ messageId, emoji }` | Sets the caller's [reaction](#reactions); `emoji: null` removes it. Authenticated sockets only. |
| `TYPING` | `{ conversationId, typing }` | The [typing indicator](#typing), relayed to the other participants. Authenticated sockets only. |
| `DELIVERED` | `{ conversationId, upTo? }` | This device has the conversation's messages up to `upTo` (ISO; default now): the [delivered state](#delivered-state). Send it when a `NEW_MESSAGE` from someone else arrives. Authenticated sockets only. |
| `FOLLOW_DONATION` | `{ referenceId }` | Sockets **without** a token only: hear the outcome of the one anonymous donation `referenceId` names (see [Payments and anonymous donations](#payments-and-anonymous-donations)). Emit after every `connect` while waiting for the payment. |

`messageType` must be one a client may send: `TEXT`, `IMAGE`, `VIDEO`,
`VOICE`, `FILE`, `REACTION`, `STICKER`, `LOCATION`, `VOICE_CALL`,
`VIDEO_CALL`. `SYSTEM`, the `ORDER_*` types (they render as order events) and
`AGENT` (a [Seemue AI card](#seemue-ai-messages-agent)) are the service's own
and are refused with `ERROR` `INVALID_PAYLOAD`,
`field: "messageType"`, from verified and legacy sockets alike. The REST sends
(`POST /messages`, `POST /organizations/conversations/:id/messages`) store
`TEXT` (or a valid `STICKER`, below) and answer 400 to a server-only type.

Fields a client cannot set on a message: `sender`, `actorUserId`,
`sendAsOrganizationId`, `isOrderMessage`, `orderId`, `orderStatus`,
`orderStep`, `orderAction`, `isDeleted`, `deletedAt`, `deletedBy`,
`deliveredAllAt`, `readAllAt`, `replyPreview`, `reactions`, `agent`, `sentByMember`. They are dropped (the
REST sends never read them at all). `isReply` is always the service's own
verdict on `replyTo`.

### Stickers

A sticker is a message like any other (`worktrees/STICKER-CONTRACT.md` §4):

```js
{ messageType: "STICKER", content: "STICKER",
  attachments: [{ fileName: "<sticker _id>", fileUrl: "<sticker url>" }] }
```

Every send path (`NEW_MESSAGE`, `NEW_GROUP_MESSAGE` and both REST sends)
checks it (`src/utils/sticker.ts`): exactly one attachment, a `fileUrl` under
`STICKER_URL_PREFIX` (also once `..` is resolved), and a `fileName` that is a
24-hex id. A sticker that passes is stored with `content: "STICKER"` and the
attachment cut down to `{ fileName, fileUrl }`, whatever was sent. One that
fails is refused from verified and legacy sockets alike with `ERROR`
`INVALID_PAYLOAD`, `field: "attachments"`, and over REST with `400`
`{ code: "CHAT-400", message: "Invalid sticker" }`, before anything is read.
Whether the sticker still exists in the backend is not checked.

`latestMessageData.messageType` is the latest message's type, so a list can
say "Sticker". Conversations whose latest message predates it, and the ones
seemuehub-backend writes itself, have none: treat a missing `messageType`
with `content: "STICKER"` as a sticker.

### Replies

A client makes a message a reply by adding `replyTo: "<messageId>"` to
`NEW_MESSAGE` / `NEW_GROUP_MESSAGE` (`worktrees/CHAT-CONTRACT.md` §2). Once
the send has resolved its conversation, the target must exist in that same
conversation and be neither deleted, nor an order message, nor one of the
service's own (`SYSTEM`, `ORDER_*`, `AGENT`). Then the message
is stored with `isReply: true`, `replyTo`, and a `replyPreview` the service
builds from the stored target (`src/utils/reply.ts`):

```js
replyPreview: {
  messageId, senderId, messageType,
  text,       // TEXT: the content, at most 160 UTF-16 units, never cut inside a character; other types: ""
  fileName?,  // FILE: the attachment's originalName, else its fileName
  thumbUrl?,  // IMAGE: the attachment's fileUrl; STICKER: the sticker's url (its attachment)
}
```

Any other `replyTo` (not an id, missing, another conversation, deleted, an
order message, a `SYSTEM` / `ORDER_*` / `AGENT` message) is dropped and the message is delivered as a normal one, with
a `{"msg":"reply_dropped","reason":...}` line. The preview is a copy: it stays
as it was if the target is later deleted. The REST sends ignore `replyTo`.
Old clients see a normal message.

### Reactions

One reaction per person per message, from a fixed set of six, in this order
everywhere: 👍 ❤️ 😂 😮 😢 🙏 (exact strings; ❤️ is U+2764 U+FE0F)
(`worktrees/CHAT-CONTRACT.md` §3).

`REACT_MESSAGE { messageId, emoji }` sets the caller's reaction (`null`
removes it; the same emoji again just replaces it, so toggling is the
client's: send `null`). Refusals are `ERROR { code, event: "REACT_MESSAGE",
messageId }`:

| `code` | When |
| --- | --- |
| `RATE_LIMITED` | more than 10 `REACT_MESSAGE` in 10 s from this socket (counted first, refused ones included) |
| `INVALID_PAYLOAD` | `field: "messageId"`: not an id, or a deleted, order, `SYSTEM`, `ORDER_*` or `AGENT` message; `field: "emoji"`: not `null` nor one of the six |
| `NOT_PARTICIPANT` | the caller is not in the message's conversation, or the message does not exist (the same answer, so ids cannot be probed) |
| `AUTH_REQUIRED` | a legacy (tokenless) socket, in either mode |

The write is one pipeline update with timestamps off
(`src/services/reactions.ts`): it never touches the message's `updatedAt`,
the conversation, `latestMessageData`, `readAllAt` or anyone's unread state.
Then every participant's room, the reactor's included (their other devices),
gets `CONVERSATION_LISTENING` `REACTION` with the message's whole list;
clients replace theirs with it.

When the reaction is new from someone else (added, or changed to another
emoji; not removed, not the same again), the message's author gets a push
(see [Push notifications](#push-notifications)).

### Typing

`TYPING { conversationId, typing }` (`worktrees/CHAT-CONTRACT.md` §4) goes to
the conversation's other participants as `CONVERSATION_LISTENING` `TYPING`,
never to the typer's own devices. Nothing is written. Membership is looked
up once per socket and kept for 10 minutes, with the other participants (a
refusal for a minute). At most one is forwarded per second per conversation
per socket; the rest are dropped silently, except a `typing: false` after a
forwarded `true`, which always goes. When a socket disconnects, it sends
`typing: false` wherever it last said `true`. `ERROR` `INVALID_PAYLOAD`
(not an id, or `typing` not a boolean), `NOT_PARTICIPANT` or
`AUTH_REQUIRED` (legacy socket) answer the rest.

### Server → client

| Event | `type` | `response` | Sent to |
| --- | --- | --- | --- |
| `CONVERSATION_LISTENING` | `NEW_MESSAGE` | the stored message | every participant's room (4 s later for FILE/VIDEO/VOICE); for a [resend](#resending-a-message) of a stored message, only the resending socket |
| `CONVERSATION_LISTENING` | `NEW_MESSAGE_PAGE` | the stored message | the conversation room |
| `CONVERSATION_LISTENING` | `READ_MESSAGE` | the conversationId, with `readerId`, `readAt`, `readAllAt` beside it (see [Read state](#read-state)) | the reader, and the latest sender when that read made it read by all |
| `CONVERSATION_LISTENING` | `ORDER` | the order conversation from the backend, with `latestMessageData` and `updatedAt` as stored after the step (the step's own message) | participants |
| `CONVERSATION_LISTENING` | `USER_ONLINE` | `{ userId, isOnline }` | users who share a conversation with `userId` (as of that user's SETUP) |
| `CONVERSATION_LISTENING` | `REACTION` | `{ conversationId, messageId, reactions: [{ user, emoji, at }] }`, the message's whole list (`at` ISO) | every participant, the reactor included |
| `CONVERSATION_LISTENING` | `TYPING` | `{ conversationId, userId, typing }` | the other participants (never the typer) |
| `CONVERSATION_LISTENING` | `DELIVERED` | `{ conversationId, userId, deliveredAt }`: `userId`'s devices have everything up to `deliveredAt` (ISO) | the other participants (never `userId`), see [Delivered state](#delivered-state) |
| `LISTENING` | `PAYMENT` | the payment (`_id, userId, type, status, amount, subtotalAmount, processingFeeAmount, currency, referenceId, ...`) | the payer's room |
| `ERROR` | | `{ code, message, event, conversationId?, _id?, messageId?, field? }` | the socket that caused it |

`REACTION`, `TYPING` and `DELIVERED` are new; clients that do not know a
`type` ignore it (the app's and both webs' handlers drop unknown types).

`ERROR` codes:

| `code` | Meaning |
| --- | --- |
| `AUTH_REQUIRED` | Legacy socket in `enforce` mode, or any legacy socket sending `REACT_MESSAGE`, `TYPING` or `DELIVERED`: reconnect with `auth: { token }` |
| `TOKEN_EXPIRED` | The connection's token has expired since it connected: refresh, reconnect, retry |
| `NOT_PARTICIPANT` | Not a participant of `conversationId` (or, for `REACT_MESSAGE`, of the message's conversation); nothing was stored, joined or sent |
| `INVALID_PAYLOAD` | The payload was not an object, or (`field: "messageType"`) its `messageType` is missing or not one a client may send, or (`field: "attachments"`) a `STICKER` failed the [sticker check](#stickers), or (`field: "senderId"`, legacy socket in `permissive` mode) its `senderId` is not a user id; `_id` echoes the client's id |
| `MESSAGE_SEND_FAILED` | Storing the message failed (`message` says why), after any [retries](#send-order-and-retries); `_id` echoes the client's id and `conversationId` the payload's (null for a first message sent with `receiverId` only). Nothing was delivered |
| `RATE_LIMITED` | More than 10 `REACT_MESSAGE` in 10 s from this socket; `messageId` echoes the client's. For `FOLLOW_DONATION`: more than 10 attempts a minute from this address |
| `DONATION_NOT_FOLLOWABLE` | `FOLLOW_DONATION` refused, whatever the reason (the same answer, so ids cannot be probed): see [Payments and anonymous donations](#payments-and-anonymous-donations) |
| `ORDER_COMPLETED` | `NEW_MESSAGE` / `NEW_GROUP_MESSAGE` into the chat of an order that is `COMPLETED` (see [Order conversations](#order-conversations)). Checked inside the send's transaction, which is aborted and not retried: nothing was stored, delivered or pushed. `_id` and `conversationId` as for `MESSAGE_SEND_FAILED` |
| `CHAT_USER_BLOCKED` | `NEW_MESSAGE` into a private one-to-one conversation between a blocked pair, whoever blocked whom (see [User blocks](#user-blocks)). Checked inside the send's transaction, which is aborted and not retried: nothing was stored (not even the conversation a `receiverId` send would have made), delivered or pushed. `_id` and `conversationId` as for `MESSAGE_SEND_FAILED` |
| `AGENCY_MEMBERSHIP_REQUIRED`, `AGENCY_PERMISSION_DENIED`, `AGENCY_NOT_APPROVED` | A socket acting for an agency (`auth.actingFor`) that the backend refused: on `SETUP` (no agency room), on `NEW_MESSAGE` (nothing stored), or with `event: "AGENCY"` when a delivery found the member removed (taken out of the agency room). See [Agency order conversations](#agency-order-conversations) |
| `AGENCY_CHAT_UNAVAILABLE` | The backend could not be asked whether the socket may act for the agency: nothing was joined or stored; try again |

### Resending a message

A client that never saw its `NEW_MESSAGE` come back (a dropped socket, a
timeout) should resend it with the **same `_id`**. If that `_id` is already
stored as the same sender's message, the insert hits the duplicate key and the
resend is answered, to the resending socket only, with the stored message on
`CONVERSATION_LISTENING` `NEW_MESSAGE` instead of `ERROR`
(`worktrees/CHAT-CONTRACT.md` §1.7). Nothing is stored, published or pushed
again; each such resend logs `{"msg":"message_resent",...}`. An `_id` that
belongs to someone else's message is still `MESSAGE_SEND_FAILED`. Same for
`NEW_GROUP_MESSAGE`.

### Send order and retries

Every send updates its conversation's document (`latestMessageData`) in the
same transaction as the insert, so two sends to one conversation at once (an
album and the caption sent right after it) used to collide: the second died
of a WriteConflict with `MESSAGE_SEND_FAILED`. Now
(`worktrees/CHAT-CONTRACT.md` §1.8):

- A socket's `NEW_MESSAGE` / `NEW_GROUP_MESSAGE` are checked in the order
  they came, and each is queued on its conversation (`src/utils/serialize.ts`;
  a first message without a `conversationId` on the pair of users) before the
  next one is checked. One instance stores a conversation's messages one at a
  time, in that order. The queue is per process: sends on another instance
  are not queued with these.
- A transaction that fails transiently (`TransientTransactionError`, or code
  112 WriteConflict: another instance's send, a read or delivered mark) is run
  again on a fresh session, up to 3 runs in all, 20–80 ms apart, with the same
  `_id`. A commit whose outcome is unknown (`UnknownTransactionCommitResult`)
  is committed again, not rerun (`src/utils/transaction.ts`). Each retry logs
  `{"msg":"message_send_retry",...}`.
- `SEND_MESSAGE` (and the push) goes out only after the commit, so a message
  that was not stored is never delivered.
- A rerun that hits the duplicate key because an earlier run did commit is
  [confirmed](#resending-a-message) to the sender like a resend.

### `SOCKET_AUTH_MODE`

What a legacy (tokenless) socket may do:

- `enforce` (default): it may connect and stay connected, but `SETUP`,
  `NEW_MESSAGE` and `NEW_GROUP_MESSAGE` are answered with `ERROR`
  `AUTH_REQUIRED` (logged as `legacy_socket` with `"action":"refused"`), and
  anonymous donations are not broadcast (below).
- `permissive` (opt-in, only by setting it): `SETUP` and sends as the
  `userId` / `senderId` its payloads claim. Even so, the conversation room
  `SETUP` names is joined, and a message into an existing conversation (every
  group message) is sent, only when that user is one of its participants
  (`ERROR` `NOT_PARTICIPANT` otherwise), and a `senderId` that is not a user
  id is `INVALID_PAYLOAD`. A tokenless socket can still claim to be any user,
  so in production (`NODE_ENV` `production`, any case) the boot logs an error
  line `{"msg":"socket_auth_permissive",...}`. Each event is logged as one
  JSON line:

  ```json
  {"msg":"legacy_socket","event":"SETUP","mode":"permissive","action":"allowed","socketId":"…","claimedUserId":"…","origin":"https://www.seemuehub.com"}
  ```

  `event` is `connect`, `SETUP`, `NEW_MESSAGE` or `NEW_GROUP_MESSAGE`.
  `REACT_MESSAGE`, `TYPING` and `DELIVERED` carry no identity to trust, so
  a legacy socket gets `AUTH_REQUIRED` for them in this mode too (logged with
  `"action":"refused"`); no client that predates authenticated sockets sends
  them.
  `claimedUserId` is null for a signed-out visitor (the donate page), so count
  distinct non-null `claimedUserId` on `SETUP` lines to measure the signed-in
  clients still on the old protocol.

Every client that opens a socket to this service sends its token: the web
(www and the web-classic rollback) and the Seemuehub app. Admin, the
organization portal and the Seemuebiz app open none. The one tokenless socket
left is the signed-out donate page, which only listens, through
`FOLLOW_DONATION` (below).

Rolling back is adding `SOCKET_AUTH_MODE=permissive` to the `ENV` secret and
redeploying; take it out again as soon as the cause is fixed.

### Payments and anonymous donations

`POST /core-socket/payment` (the backend, after an IB Bank callback) delivers
`LISTENING` `PAYMENT` to the payer's room. Donations can be anonymous
(`POST /donates` takes optional auth), and the signed-out donate page matches
the result on `referenceId`, the Donate document's ObjectId, which
`POST /donates` answers as `data.payment.referenceId`.

That page has no token, so it gets one narrow exception: after creating the
donation it sends `FOLLOW_DONATION { referenceId }` (again after every
reconnect), and the socket joins that donation's room. The service checks the
payment first, in the shared database: it must be a `DONATE` payment with that
`referenceId`, made signed out (a signed-in donor hears it in their own room),
still payable (`PENDING`, `PROCESSING`, or `FAILED`, which the payer may retry),
and created in the last **15 minutes**. One donation per socket. Every refusal
is the same `ERROR` `DONATION_NOT_FOLLOWABLE` (the reason is only logged, as
`donation_follow_refused`). The room hears nothing but that donation's
`LISTENING` `{ type: "PAYMENT", response: { type, referenceId, status } }`:
no amount, description or donor. The socket stays tokenless for everything
else, so `SETUP`, sends, reactions, typing and delivered marks are still
`AUTH_REQUIRED`.

Sockets without a token are limited per client address (the CDN's client
header, then the proxies', then the peer; in memory, per instance): 30
handshakes a minute (`connect_error` `RATE_LIMITED`) and 10 `FOLLOW_DONATION`
attempts a minute, refused ones included (`ERROR` `RATE_LIMITED`).

`referenceId` is an ObjectId, not a random secret. The window, the
signed-out-only rule, the per-address limit and the trimmed event keep what
following someone else's donation could tell anyone to that donation's
status. A random per-donation key from the backend would close that too: see
the PR that added `FOLLOW_DONATION`.

In `permissive` mode the trimmed event is also still broadcast to every
socket outside the room, as before.

Other log lines: `socket_auth_refused` (a bad token at the handshake, with its
code), `setup_user_mismatch` (an authenticated SETUP named another userId),
`sender_override` (an authenticated message named another senderId),
`message_refused` (NOT_PARTICIPANT, or INVALID_PAYLOAD with
`field: "messageType"`, or with `field: "attachments"` and a `reason` of
`ATTACHMENT_COUNT`, `FILE_URL` or `FILE_NAME` for a sticker), `reply_dropped`
(a `replyTo` that was dropped, with a `reason` of `INVALID_ID`, `NOT_FOUND`,
`OTHER_CONVERSATION`, `DELETED`, `ORDER_MESSAGE` or `SERVER_MESSAGE`), `reaction_refused` (a
refused `REACT_MESSAGE`, with its `code` and `reason`),
`delivered_write_failed` (a GET's delivered write failed; the GET still
answered).

## User blocks

A user blocks another in seemuehub-backend (`POST /api/v1/me/blocks`,
`worktrees/STORE-SAFETY-CONTRACT.md` §2). The backend owns the `userblocks`
collection (`{ blockerId, blockedId, createdAt }`, its indexes built by its
index sync); this service reads it, read only (`src/models/user-block.ts`,
no indexes, never created here), with no HTTP call and no cache. A pair is
blocked when a row exists in either direction.

Blocks apply to **private one-to-one conversations only**: `conversationType`
`PRIVATE` (or none), no `orderId`, no `organizationId`, exactly two
participants (`src/utils/user-blocks.ts`). Order conversations (`ORDER`,
`orderId`) and company conversations (`organizationId`, which keep
`candidateBlockedAt`) are not affected.

| Path | Between a blocked pair |
| --- | --- |
| `POST /messages` | `403 { success: false, errors: { code: "CHAT_USER_BLOCKED", message } }`, nothing stored |
| socket `NEW_MESSAGE` | `ERROR { code: "CHAT_USER_BLOCKED", message, event: "NEW_MESSAGE", conversationId, _id }` |
| `POST /conversations/private` without `orderId` | `403 { code: "CHAT-403", message, errors: { code: "CHAT_USER_BLOCKED", message } }` |
| `GET /conversations` | the conversation is left out for the one who blocked; the blocked person still sees it |
| `PUT /message-status/read` | `200`: the reader's own `lastReadAt` moves, but no `readAllAt`, no `READ_MESSAGE` or `DELIVERED` to the other side |
| `GET /messages`, `GET /conversations` | no delivered mark, no `DELIVERED` |
| socket `REACT_MESSAGE`, `TYPING`, `DELIVERED` | dropped, no `ERROR` |
| `POST /agent-messages` | `403 errors.code CHAT_USER_BLOCKED` |
| pushes | none: nothing above is sent |

Both sides get the same answer, so it never says who blocked whom. Each
check is one indexed `findOne` on `userblocks` (the list: one `find`);
`TYPING` and `DELIVERED` keep a socket's answer 5 s. Before the backend
ships blocks the collection is empty and nothing is refused.

## Order conversations

seemuehub-backend creates an order's conversation when the order is created
(`conversationType: "ORDER"`, the buyer and the seller as participants) and
syncs `orderStatus` / `isOrderActive` onto it as the order moves, including
`CANCELLED`. A finished or cancelled order keeps its chat: nothing here
deletes or hides it.

Once the order is `COMPLETED` its chat is closed to its parties
(`worktrees/CHAT-CONTRACT.md` §1.10, `src/utils/order-chat.ts`): a socket
send is refused with `ERROR` `ORDER_COMPLETED`, and `POST /messages` with
`403 { success: false, errors: { code: "ORDER_COMPLETED", message } }`. The
chat stays readable, and reactions still work. The service's own messages
still arrive: the backend's order steps (`POST /orders`) and Seemue AI's
`AGENT` messages. `CANCELLED` and `REFUNDED` orders keep an open chat.

- `GET /conversations` lists every conversation of the caller, cancelled
  orders included. `?orderStatus=NOT_COMPLETE` leaves out `COMPLETED` and
  `CANCELLED`; any other value matches that status exactly.
- To open an order's chat from the order screen:
  `POST /conversations/private` with `{ receiverId, orderId }`, `receiverId`
  being the other party. It answers `201` with the existing conversation
  whatever the order's status, or `data: null` while the backend has not
  created it yet. It never creates one. `receiverId` and `orderId` must be
  ObjectId strings (and `senderId`, which is ignored, a string): anything
  else, an object such as `{"$ne": null}` included, is `400 CHAT-400`.
- `POST /conversations/group` (the support group) takes a token like every
  other route, uses the token's user as the sender, and answers participants
  with `userName`, `displayName` and `profileImage` only. `platform` and an
  ignored `senderId` must be strings.
- The daily cron (`src/services/cron.ts`, 02:00) marks a conversation still
  `PENDING` 30 days after it was created `CANCELLED` and inactive. It only
  relabels the conversation (not the order in the backend), and the chat
  stays readable.

### Order step messages

`POST /orders` turns the step the backend posts
(`latestMessageData.orderStep`: `ORDER_PLACED`, `SUBMITTED_PROPOSAL`, …,
`DISPUTE_REFUNDED`) into a message (`src/controllers/order`):

```js
{ messageType: "TEXT", isOrderMessage: true, content: "<the step's Lao line>",
  orderStep: "ORDER_PLACED", orderId: "<the conversation's orderId>" }
```

`content` is what old clients show, so it stays. `orderStep` and `orderId`
let a new client draw the step's card without parsing `content`; both arrive
with the message on `NEW_MESSAGE` and from `GET /messages`. `orderId` is left
out when the conversation's is not an ObjectId (it would fail the message).
`orderStep` is not `orderStatus`, which only takes order statuses. Messages
stored before this have neither field. A client cannot set either one.

## Agency order conversations

An agency sells on .com through one user account, its **selling account**
(seemuehub-backend `Organization.sellerUserId`). Its order conversations keep
two participants: the buyer and that account. A member of the agency whose
role holds `orders:fulfil` (OWNER, ADMIN, SERVICE; not BILLING, RECRUITER,
EDITOR or VIEWER) lists, reads and answers them **as the selling account**
(`src/services/agency-chat.ts`):

- **REST:** send `X-Seemue-Acting-For: <selling account id>` on `GET
  /conversations`, `GET /conversations/:id`, `GET /messages`, `GET
  /messages/histories`, `POST /messages` and `PUT /message-status/read`.
- **Socket:** connect with `io(url, { auth: { token, actingFor } })`. At
  `SETUP` the socket also joins the agency's room `agency:{sellerUserId}`; a
  `NEW_MESSAGE` to an agency conversation is sent as the selling account. The
  socket stays its own user too (its own room and conversations). To leave
  agency mode, reconnect without `actingFor`.

Agency mode always needs a **verified token**: REST behind the
`Authorization` check, and a socket whose handshake token verified. A socket
without a token never has its `actingFor` read (logged as
`acting_for_ignored`): in enforce mode its `SETUP` and sends are
`AUTH_REQUIRED` as usual, and even in the opt-in permissive mode it never
joins an agency room or sends as an agency.

Every acting read, send and delivery asks the backend `POST
/api/v1/internal/provider-access/authorize` (`X-Internal-Key`,
`permission: "orders:fulfil"`). The answer is kept 5 seconds, so a member who
is removed, demoted, or whose agency is suspended loses access within
seconds. A socket in the agency room is authorised again before each
delivery, and a refused one is taken out of the room with an `ERROR`. The
backend unreachable is a 503 `AGENCY_CHAT_UNAVAILABLE`: fail closed. Like
every request that carries `X-Internal-Key` (the org-chat authorize and the
chat push too, `src/utils/internal-request.ts`), it never follows a redirect
(`maxRedirects: 0`): a 3xx is a failure, so the key is never forwarded.

The answers are cached in the shared Redis as `agencychat:auth:{selling
account}:{member}` (5 s, refusals included). That **assumes a private,
password-protected Redis** (reachable only by this service and the backend,
with a non-empty `REDIS_PASSWORD`; an empty one connects without a password):
anyone who could write that key could grant themselves the agency's chats for
as long as they kept rewriting it. The org-chat answers (`orgchat:auth:*`)
rest on the same assumption.

Acting reaches only the order conversations the agency **sells**: the
selling account is a participant, and the backend's order names it as the
seller (`src/models/order.ts`, read only). It never reaches the agency's
purchases, or its private and support chats; those are the same 404 as a
stranger's.

**What the buyer sees does not change.** A member's message is stored with
`sender` = the selling account, and `latestMessageData.senderId`, the push and
every socket room a participant or a conversation page is in say so. The
member is kept on the message as `sentByMember`, which only an acting read
returns (REST with the header, or the agency room); a resent `_id` is
confirmed with it only to a socket acting for that selling account. The buyer's and the
selling account's own reads, `NEW_MESSAGE` / `NEW_MESSAGE_PAGE` to the
participants, the backend push and the backend's read-only message mirror
(which selects only `_id, sender, messageType, content, sendAt`) never carry
it. A client cannot set `sentByMember`.

Read state: a member's `GET /messages` delivers and `PUT /message-status/read`
reads **for the agency**. The selling account's `participants[]` marks move,
never the buyer's. The list's `isRead` and unread counts are the agency's.

Refusals: 400 `ACTING_FOR_INVALID` (the value is not an id), 403
`AGENCY_MEMBERSHIP_REQUIRED` (not an ACTIVE member, or another agency), 403
`AGENCY_PERMISSION_DENIED` (the role lacks `orders:fulfil`), 403
`AGENCY_NOT_APPROVED`, and 503 `AGENCY_CHAT_UNAVAILABLE`, as `{ success: false,
errors: { code, message } }`. Without the header or field nothing here runs.

Not in agency mode yet: `TYPING`, `REACT_MESSAGE` and `DELIVERED` from a
member's socket (answered `NOT_PARTICIPANT`, as before), and the buyer's
`TYPING`, `READ_MESSAGE`, `REACTION` and `DELIVERED` to the agency room
(members refetch). Members get no pushes; the selling account does.

## Company conversations

A company chats with a candidate (`worktrees/ORG-CHAT-CONTRACT.md` §3,
`src/services/org-chat.ts`). The conversation has one participant, the
candidate, plus `organizationId`, `candidateUserId`, an `organization`
snapshot (`name`, `nameLao`, `logo`, `slug`), `orgSide` (the company's read
state), `basis`, `jobId`, `openedBy` and `candidateBlockedAt`. One per
organization and candidate (a partial unique index). Members are never
participants: they use the routes below, and every one of them asks the
backend first (`POST {BACKEND_URL}/api/v1/internal/org-chat/authorize`,
2 s timeout; LIST/READ/SEND answers cached 60 s in Redis
`orgchat:auth:{orgId}:{userId}`, OPEN never). Backend unreachable: `503
ORG_CHAT_UNAVAILABLE`.

| Route (`/v1/api`) | Who |
| --- | --- |
| `POST /organizations/:id/conversations` `{ candidateUserId, basis, applicationId?, matchId?, firstMessage }` | a member who may OPEN on that basis: `201` new, `200` into the existing one |
| `GET /organizations/:id/conversations?skip&limit` | LIST; each item has `unread` |
| `GET /organizations/conversations/:id` | READ; one conversation, shaped as a list item |
| `GET /organizations/conversations/:id/messages?before&skip&limit` | READ |
| `POST /organizations/conversations/:id/messages`, `POST /messages` with `sendAsOrganizationId` | SEND |
| `PUT /organizations/conversations/:id/read` | READ |
| `PUT /conversations/:id/mute` `{ muted }` | any participant |
| `POST /conversations/:id/block` | the candidate |

A company message carries `sendAsOrganizationId` and `actorUserId` (the
member). Sockets: a member's SETUP joins `org:{orgId}` for each organization
they may LIST; `NEW_MESSAGE`, the candidate's `READ_MESSAGE` and `TYPING`
reach that room. Pushes go to the candidate as the company (`audience:
"CANDIDATE"`, not when muted) and to the company for the candidate's replies
(`audience: "ORGANIZATION"`). After a block nobody sends and the company
cannot reopen. Errors are `{ success: false, errors: { code, message } }`
(`ORG_CHAT_*`, 403; `ORG_CHAT_DAILY_LIMIT`, 429); mute and block keep the
participant routes' `{ code: "CHAT-4xx", message }` and add the same
`errors`. Every refusal, 401 included, carries its specific code in
`errors.code`.

With `ORG_CHAT_ENABLED` off, opening and the new routes answer `403
ORG_CHAT_DISABLED`; the company list and send keep their old rule (an
ACTIVE membership) with no fan-out or push.

## Seemue AI messages (AGENT)

Someone in a conversation asks Seemue AI for something there (an agreement
summary in an order chat, a delivery checklist, a note), and seemuehub-backend
posts the result as an `AGENT` message (`worktrees/AGENT-CONTRACT.md` §8,
`src/services/agent-messages.ts`). Only the backend can: `AGENT` is not a
type clients may send, and `agent` is a field they cannot set.

`POST /v1/api/agent-messages`, `X-Internal-Key` required (fail closed: while
`CHAT_INTERNAL_KEY` is unset it refuses everyone):

```js
{
  conversationId,            // ObjectId
  requestedBy,               // ObjectId: who asked; becomes the sender
  content,                   // Lao plain text, 1–2000 characters once trimmed
  agent: {
    v: 1,
    kind: "AGREEMENT" | "CHECKLIST" | "NOTE",
    card: { type, v, id, fallbackText, ... },   // an AGENT-CONTRACT §4 card, stored as sent
    threadId?, actionId?,                       // ids, [A-Za-z0-9_-]{1,64}
    requestedBy?,                               // if sent, must equal requestedBy
  }
}
```

The card is checked for its common fields only: `type` UPPER_SNAKE, `v` an
integer ≥ 1, `id` a non-empty string, `fallbackText` 1–2000 characters; no
`$…` or `__proto__` keys, at most 12 levels deep and 24,000 characters as
JSON (a whole request stays under express.json's 100 kB).

Who may ask: a participant of the conversation, or, in a company
conversation, a member the backend lets `SEND` for that organization
(`/internal/org-chat/authorize`, cached like the company routes; needs
`ORG_CHAT_ENABLED`). A company conversation the candidate blocked takes
nothing.

It stores `{ messageType: "AGENT", sender: requestedBy, actorUserId:
requestedBy, content, agent: { ...agent, requestedBy }, sendAsOrganizationId
(a member, as the company) }`, points `latestMessageData` at it with one
`updateOne` (timestamps on: it moves the chat up like any message; never
`.save()`), and publishes `SEND_MESSAGE`, so sockets get `NEW_MESSAGE` like
any message (participants' rooms, the page room, a company's `org:{orgId}`
room). It is **never pushed**. Each one logs
`{"msg":"agent_message_posted",...}`.

| Status | Body |
| --- | --- |
| 201 | `{ success: true, data: { message } }`, the stored message, `agent` included |
| 400 | `{ success: false, errors: { code: "VALIDATION_ERROR", message: "<field> is invalid" } }` |
| 401 | `{ success: false, code: "CHAT-401", message: "Unauthorized", errors: { code: "UNAUTHORIZED", message } }` |
| 403 | `errors.code` `NOT_PARTICIPANT`, `ORG_CHAT_BLOCKED`, `ORG_CHAT_DISABLED`, `ORG_CHAT_NOT_MEMBER`, `ORG_CHAT_FORBIDDEN`, `CHAT_USER_BLOCKED` (a blocked pair's private conversation) |
| 404 | `errors.code` `CONVERSATION_NOT_FOUND` |
| 503 | `errors.code` `ORG_CHAT_UNAVAILABLE` (the backend's authorize could not be asked) |

Reading: every message list (`GET /messages`, `/messages/histories`, the
company's and the admin's) returns it as stored, `agent` included, and
`latestMessageData` has `messageType: "AGENT"` with `content`, so a list row
shows the text. Nobody can reply to one (the reply is dropped,
`reason: "SERVER_MESSAGE"`) or react to one (`INVALID_PAYLOAD`).

Old clients need nothing: www and staging (`MessageBubble.svelte`) and the
app (`message-bubble.tsx`) draw a type they do not know as `content` in a
text bubble from the sender, and their list rows show `content`. New clients
draw `agent.card` by its `type`, falling back to `card.fallbackText`.

## Internal routes and `CHAT_INTERNAL_KEY`

Three routes are for seemuehub-backend only:

| Route | Sent by the backend when | What it does here |
| --- | --- | --- |
| `POST /orders` | an order moves a step (`conversation.service` `updateOrderStep`) | stores the step's [message](#order-step-messages) in the order's conversation as the order's sender, and emits `ORDER` to its participants |
| `POST /core-socket/payment` | IB Bank confirms a payment | emits `PAYMENT` to the payer |
| `POST /agent-messages` | Seemue AI answers a request made in a chat | stores an [AGENT message](#seemue-ai-messages-agent) and delivers it |

All three require the shared `CHAT_INTERNAL_KEY` as `X-Internal-Key`
(`src/middleware/internal-key.ts`, compared timing-safe). A missing or wrong
key is a 401 and logs `{"msg":"internal_key_refused",...}`. All three fail
closed: while the key is **not set here** they refuse every call (401,
`{"msg":"internal_key_unset","action":"refused",...}`). `/orders` and
`/core-socket/payment` used to stay open until the key was set, so a deploy
that lost it opened them to anyone.

The key reaches the service through the `CHAT_INTERNAL_KEY` repository secret
(the deploy appends it to `.env`), and the backend sends the same value from
its own `ENV`. A missing or different key on either side stops order step
messages, payment confirmations and Seemue AI cards until both match again;
`internal_key_unset` / `internal_key_refused` lines show which.

## Admin oversight

`GET /conversations/admin` (every conversation) and `GET /messages/admin?conversationId=`
(any transcript) follow the backend's staff RBAC (`worktrees/ADMIN-RBAC-CONTRACT.md`
§4, §8; `src/middleware/admin.ts`, `src/services/admin-access.ts`). The caller's
staff roles (`adminroles`, by `users.staff.roleIds`) must grant `chats.read`:
SUPER_ADMIN, OPERATIONS and MODERATOR do, a custom role does when it is ticked. A
system role's permissions come from `src/utils/admin-system-roles.ts`, a copy of
the backend's `system-roles.ts` that must change with it, never from its row.

| Token | `ADMIN_SESSION_ENFORCED=false` | `true` |
| --- | --- | --- |
| admin (`aud: "admin"`, password + TOTP): ACTIVE, `sv` = `staff.sessionVersion`, `otp` in `amr` | roles decide | roles decide; MFA must be enrolled |
| plain `{ userId }` of an ACTIVE member without an authenticator | roles decide | 401 |
| plain, member has enrolled TOTP / SUSPENDED / INVITED / issued before `staff.sessionsRevokedAt` | 401 | 401 |
| plain, ADMIN with no staff record | 401 in production (`NODE_ENV` or `DEPLOY_ENV` `production`), marker or not, as in the backend; elsewhere 401 once the backend's bootstrap marker (`adminaccessstate`) exists, which it does in production since 2026-10-10 | 401 |
| MFA challenge / enrolment (`sub`, no `userId`), refresh | 401 before any read, as on every route and the socket | same |
| anyone else | 403 `CHAT-403 Forbidden`, as before | same |

Refusals: 401 `errors.code: ADMIN_SESSION_REQUIRED`; 403 `ADMIN_PERMISSION_REQUIRED`
with `errors.permission: "chats.read"`; 503 `ADMIN_ACCESS_UNAVAILABLE` when the
user, roles or marker cannot be read (never a 401 for that). They are REST answers
only: the socket handshake reads no staff record, so staff accounts keep their
ordinary chat.

Each allowed request appends one `adminauditlogs` row (`event: "HTTP"`, `permission:
"chats.read"`, actor, route, status, the conversation as `targetId`, IP, user agent,
`metadata: { service: "chat", session: "admin" | "legacy" }`) after the response,
without holding it up; a failed write is logged. The backend owns `adminroles`,
`adminauditlogs` and `adminaccessstate` and their indexes; this service declares
none.

Turning enforcement on (contract §9 step 5): once every ACTIVE member has
`mfaEnabled: true` (the backend's `staff:bootstrap` dry run lists the ones who
do not), set the repository variable `ADMIN_SESSION_ENFORCED=true` (or put it
in `ENV`) and re-run the latest deploy, together with the backend. Until then a
plain sign-in (no TOTP) of an unenrolled member still reads chats with that
member's own roles. Rolling back is setting it to `false` again.

## Read state

Who has read what lives on the conversation, in `participants[].lastReadAt`:
a participant has read everything sent at or before it
(`worktrees/CHAT-CONTRACT.md` §1). Private sends never wrote the old
per-message `MessageStatus` rows, so reads used to go nowhere and every chat
looked unread.

`PUT /message-status/read?conversationId=` (any body; the reader is the
token's user):

- moves the caller's `lastReadAt` to now (never back), for a participant
  only: anyone else gets the same 404 as a conversation that does not exist.
  Every type works, including an order step posted by an admin who is not a
  participant. The same update moves `lastDeliveredAt` too (reading also
  delivers: see [Delivered state](#delivered-state));
- in a GROUP, also marks the caller's `MessageStatus` rows READ, as before;
- when everyone but the latest sender has now read the latest message, sets
  `latestMessageData.readAllAt` (and `readAllAt` on the earlier messages from
  others). Never in a GROUP, and never when the only participant sent it;
- publishes `READ_MESSAGE` to the reader's devices, and to the latest sender
  only when this read set `readAllAt` and the sender is a participant. Old app
  builds take any `READ_MESSAGE` as "read for me", so nobody else gets it:

  ```js
  { type: "READ_MESSAGE", response: "<conversationId>", readerId, readAt, readAllAt /* ISO or null */ }
  ```

- answers `200 { code: "CHAT-200", data: { conversationId, lastReadAt, readAllAt } }`.

None of these writes touches `updatedAt`, so reading never reorders the list.

`GET /conversations` and `GET /conversations/:id` set
`latestMessageData.isRead` for the caller: they sent it, or their `lastReadAt`
covers its `sendAt`, or (groups) its `MessageStatus` row says READ. A
conversation without a latest sender counts as read. `participants[].lastReadAt`
is returned with the participants.

### Backfill

Nobody has a `lastReadAt` until they next open a chat, so without a backfill
every existing conversation whose latest message came from someone else stays
`isRead: false`, and the clients' new unread counts would include all of them.
`src/scripts/backfill-read-state.ts` gives each participant without a
`lastReadAt` the latest message's `sendAt`, where that message is older than 7
days or the order is `COMPLETED`, `CANCELLED` or `REFUNDED`; recent messages
in active chats stay unread until opened. It writes with one pipeline
`updateMany` (no `updatedAt` change) and is safe to re-run. Run it inside the
deployed container, which has the service's `MONGODB_URI`:

```sh
sudo docker exec seemuehub-chat node dist/scripts/backfill-read-state.js          # dry run: counts and 5 sample ids
sudo docker exec seemuehub-chat node dist/scripts/backfill-read-state.js --apply  # writes; only with the owner's OK
```

## Delivered state

For WhatsApp's three ticks (✓ sent, grey ✓✓ delivered, blue ✓✓ read), the
conversation also keeps `participants[].lastDeliveredAt`: that participant's
devices have every message sent at or before it (`worktrees/CHAT-CONTRACT.md`
§5.1). Like `lastReadAt` it only moves forward (`$max` on the caller's own
entry) and never touches `updatedAt`. It moves from:

| Trigger | To | Notes |
| --- | --- | --- |
| socket `DELIVERED { conversationId, upTo? }` | `upTo` (no later than now; not a date: now) | Membership from the socket's cache (shared with `TYPING`). At most one write per 2 s per conversation per socket; one sent sooner waits, keeping the latest `upTo`, and is written when the 2 s are up (or when the socket disconnects) |
| `GET /conversations` | now | One `updateMany` for the conversations on the returned page whose latest message is from someone else and not yet delivered to the caller; no write when there are none. Old clients and www deliver this way |
| `GET /messages?conversationId=` | now | The same for that conversation |
| `PUT /message-status/read` | now | In the read's own update |

When a write moves the recipient's mark past the latest message from someone
else, the other participants get `CONVERSATION_LISTENING` `DELIVERED`
`{ conversationId, userId, deliveredAt }`. The GETs' writes never fail the
GET (a failure logs `delivered_write_failed`), and the list goes out with the
new value. Both conversation GETs return `participants[].lastDeliveredAt`.

A message to a phone whose app is closed stays ✓ until that app opens (its
catch-up fetches the list) or its socket connects: a push alone cannot
confirm delivery. Nothing is backfilled: the first list fetch after this
deploys delivers what it shows.

## Push notifications

When a private message is stored (`NEW_MESSAGE`), this service asks
seemuehub-backend, which holds the device tokens, to push it to the other
participants:

```http
POST {BACKEND_URL}/api/v1/internal/push/chat
X-Internal-Key: {CHAT_INTERNAL_KEY}

{ "conversationId", "senderId", "recipientIds": [1..50], "messageType", "snippet"? }
```

- Never to the sender, nor to a participant who muted the conversation.
- `snippet` is a `TEXT` message's text, whitespace folded, at most 140
  characters; other types send none.
- Not for order or system messages: the backend notifies its own order events.
- Fire and forget, after the message is committed, with a 3 s timeout: a slow
  or failing backend never delays or fails a message. Failures log
  `{"msg":"chat_push_failed","conversationId",...}` (ids and status only).
- Skipped silently until both `BACKEND_URL` and `CHAT_INTERNAL_KEY` are set.

A reaction is pushed the same way, to the message's author only
(`worktrees/CHAT-CONTRACT.md` §3.5):

```json
{ "conversationId", "senderId": "<reactor>", "recipientIds": ["<author>"], "messageType": "REACTION", "snippet": "<emoji>" }
```

Only when the reaction is new from someone else (added, or changed to
another emoji), and not to an author who muted the conversation or is no
longer a participant. The backend words it "ສະແດງຄວາມຮູ້ສຶກ {emoji}
ຕໍ່ຂໍ້ຄວາມຂອງທ່ານ" (seemuehub-backend#50, which must be deployed first) and
counts it in the reactor's 30 pushes a minute.

Group messages are not pushed. They used to post a `"platform": "TAXI"` payload
to `NOTIFICATION_URL`, a leftover of the product this service was forked from;
that call is gone and `NOTIFICATION_URL` is no longer read.

To turn pushes on: deploy the backend endpoint (seemuehub-backend#33), set the
same `CHAT_INTERNAL_KEY` on both services (see the rollout above), then add
`BACKEND_URL` to this service's `ENV` and redeploy.
