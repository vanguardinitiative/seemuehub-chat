/**
 * Agency teams in their order chats over REST (src/services/agency-chat.ts,
 * PR 10), against the compiled dist/ with no Redis, no Mongo and no backend
 * (tests/helpers/offline.js, tests/helpers/org-chat-fakes.js): npm test
 *
 * A member of an agency sends X-Seemue-Acting-For: <the agency's selling
 * account id>. The backend's POST /internal/provider-access/authorize decides
 * (permission orders:fulfil); this service reaches only the order
 * conversations the agency SELLS, as the selling account. The buyer never
 * sees the member: sentByMember is the agency's view only.
 */
const { published, cached, stub, query } = require("./helpers/offline");
const { installBackend, installStore, oid } = require("./helpers/org-chat-fakes");

const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const express = require("express");
const jwt = require("jsonwebtoken");

const router = require("../dist/routes/index.js").default;
const { env } = require("../dist/config/env.js");
const { orderModel } = require("../dist/models/order.js");
const { messageStatusModel } = require("../dist/models/messageStatus.js");
const { forgetOrderSellers, AUTH_CACHE_SECONDS, agencyAuthCacheKey } = require("../dist/services/agency-chat.js");

const app = express();
app.use(express.json());
app.use("/v1/api", router);

const tokenFor = (userId) => jwt.sign({ userId }, process.env.JWT_SECRET_KEY, { expiresIn: "1h" });
const listen = () => new Promise((resolve) => { const server = app.listen(0, () => resolve(server)); });
const request = (port, method, url, { as, body, actingFor } = {}) =>
  new Promise((resolve) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        port,
        path: url,
        method,
        headers: {
          ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
          ...(as ? { Authorization: `Bearer ${tokenFor(as)}` } : {}),
          ...(actingFor ? { "X-Seemue-Acting-For": actingFor } : {}),
        },
      },
      (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
      }
    );
    req.on("error", () => resolve({ status: 0, body: null }));
    if (payload) req.write(payload);
    req.end();
  });
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

// ---- the world

const ORG = oid();
const SELLER = oid(); // the agency's selling account
const BUYER = oid();
const OTHER_SELLER = oid(); // someone the agency bought from
const FRIEND = oid();
const OUTSIDER = oid(); // a member of another organization
const REMOVED = oid(); // was SERVICE, now REMOVED
const member = { OWNER: oid(), ADMIN: oid(), SERVICE: oid(), BILLING: oid(), VIEWER: oid() };
const FULFILS = ["OWNER", "ADMIN", "SERVICE"];

const O1 = oid(); // sold by the agency
const O2 = oid(); // bought by the agency
const O4 = oid(); // sold by the agency, COMPLETED
const ORDERS = {
  [O1]: { _id: O1, seller: SELLER, buyer: BUYER },
  [O2]: { _id: O2, seller: OTHER_SELLER, buyer: SELLER },
  [O4]: { _id: O4, seller: SELLER, buyer: BUYER },
};

/**
 * The backend, as #110 answers: the agency's ACTIVE members by role; a role
 * without orders:fulfil is refused; a removed member or another org's is
 * not a member; and nothing while the agency is not APPROVED.
 */
const agency = { status: "APPROVED", roles: Object.fromEntries(Object.entries(member).map(([role, id]) => [id, role])) };
const provider = (body) => {
  assert.strictEqual(body.permission, "orders:fulfil");
  if (body.sellerUserId !== SELLER) return { allow: false, code: "AGENCY_MEMBERSHIP_REQUIRED" };
  const role = agency.roles[body.actorUserId];
  if (!role) return { allow: false, code: "AGENCY_MEMBERSHIP_REQUIRED" };
  if (!FULFILS.includes(role)) return { allow: false, code: "AGENCY_PERMISSION_DENIED" };
  if (agency.status !== "APPROVED") return { allow: false, code: "AGENCY_NOT_APPROVED" };
  return { allow: true, delegated: true, organizationId: ORG, role };
};

const at = (minutesAgo) => new Date(Date.now() - minutesAgo * 60_000);
const conversation = (id, orderId, participants, overrides = {}) => ({
  _id: id,
  conversationType: "PRIVATE",
  ...(orderId ? { orderId } : {}),
  participants: participants.map((user) => ({ user, userType: "USER", isMuted: false })),
  latestMessageData: { senderId: BUYER, messageId: oid(), messageType: "TEXT", content: "hello", sendAt: at(5), readAllAt: null, isDeleted: false },
  orderStatus: "IN_PROGRESS",
  createdAt: at(60),
  updatedAt: at(5),
  ...overrides,
});
const C1 = oid();
const C2 = oid();
const C3 = oid();
const C4 = oid();
const M1 = oid();
const M2 = oid();
const seed = () => ({
  conversations: [
    conversation(C1, O1, [BUYER, SELLER]),
    conversation(C2, O2, [SELLER, OTHER_SELLER], { latestMessageData: { senderId: OTHER_SELLER, messageId: oid(), content: "x", sendAt: at(3), isDeleted: false } }),
    conversation(C3, null, [SELLER, FRIEND]),
    conversation(C4, O4, [BUYER, SELLER], { orderStatus: "COMPLETED" }),
  ],
  messages: [
    { _id: M1, conversation: C1, sender: BUYER, messageType: "TEXT", content: "Is Saturday free?", sendAt: at(10), createdAt: at(10) },
    { _id: M2, conversation: C1, sender: SELLER, sentByMember: member.SERVICE, messageType: "TEXT", content: "Yes, we have a guide", sendAt: at(9), createdAt: at(9) },
  ],
});

const setup = ({ enabled = "true", providerAnswer = provider } = {}) => {
  published.length = 0;
  cached.clear();
  forgetOrderSellers();
  agency.status = "APPROVED";
  const store = installStore(seed());
  const backend = installBackend({ authorize: () => ({ allow: false, organization: null }), provider: providerAnswer });
  const orderLookups = [];
  const restores = [
    stub(env, "AGENCY_CHAT_ENABLED", enabled),
    stub(env, "BACKEND_URL", "https://api.test"),
    stub(env, "CHAT_INTERNAL_KEY", "test-key"),
    // Group receipts only; none here.
    stub(messageStatusModel, "find", () => query([])),
    stub(orderModel, "findById", (id) => (orderLookups.push(String(id)), query(ORDERS[String(id)] ?? null))),
    stub(orderModel, "find", (filter) => {
      const ids = (filter?._id?.$in ?? []).map(String);
      orderLookups.push(...ids);
      return query(ids.map((id) => ORDERS[id]).filter(Boolean));
    }),
  ];
  return {
    ...store,
    backend,
    orderLookups,
    restore: () => {
      restores.reverse().forEach((undo) => undo());
      backend.restore();
      store.restore();
    },
  };
};

/** Every string anywhere in `value`. */
const strings = (value) => {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value && typeof value === "object") return Object.values(value).flatMap(strings);
  return [];
};

let server;
let port;
test.before(async () => {
  server = await listen();
  port = server.address().port;
});
test.after(() => server.close());

// ---------------------------------------------------------------- reading

test("GET /conversations as the agency", async (t) => {
  await t.test("a SERVICE member lists the order conversations the agency SELLS - not its purchases, not its private chats", async () => {
    const world = setup();
    try {
      const res = await request(port, "GET", "/v1/api/conversations", { as: member.SERVICE, actingFor: SELLER });
      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(res.body.data.map((row) => row._id).sort(), [C1, C4].sort());
      // Unread is the agency's: the buyer's message is not read by the selling account.
      assert.strictEqual(res.body.data.find((row) => row._id === C1).latestMessageData.isRead, false);
      assert.deepStrictEqual(world.backend.providerChecks(), [{ actorUserId: member.SERVICE, sellerUserId: SELLER, permission: "orders:fulfil" }]);
    } finally {
      world.restore();
    }
  });

  await t.test("the selling account itself, without the header: every conversation, as before, and no backend question", async () => {
    const world = setup();
    try {
      const res = await request(port, "GET", "/v1/api/conversations", { as: SELLER });
      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(res.body.data.map((row) => row._id).sort(), [C1, C2, C3, C4].sort());
      assert.deepStrictEqual(world.backend.providerChecks(), []);
      assert.deepStrictEqual(world.orderLookups, []);
    } finally {
      world.restore();
    }
  });
});

test("GET /conversations/:id and /messages as the agency", async (t) => {
  await t.test("an order the agency sells opens; its purchase and its private chat are the stranger's 404", async () => {
    const world = setup();
    try {
      assert.strictEqual((await request(port, "GET", `/v1/api/conversations/${C1}`, { as: member.ADMIN, actingFor: SELLER })).status, 200);
      for (const id of [C2, C3]) {
        assert.strictEqual((await request(port, "GET", `/v1/api/conversations/${id}`, { as: member.ADMIN, actingFor: SELLER })).status, 404, id);
        assert.strictEqual((await request(port, "GET", `/v1/api/messages?conversationId=${id}`, { as: member.ADMIN, actingFor: SELLER })).status, 404, id);
      }
      assert.strictEqual((await request(port, "GET", `/v1/api/messages/histories?orderId=${O2}`, { as: member.ADMIN, actingFor: SELLER })).status, 404);
      assert.strictEqual((await request(port, "GET", `/v1/api/messages/histories?orderId=${O1}`, { as: member.ADMIN, actingFor: SELLER })).status, 200);
    } finally {
      world.restore();
    }
  });

  await t.test("the agency's view shows who on the team wrote; the buyer's and the seller's own reads never do", async () => {
    const world = setup();
    try {
      const agencyView = await request(port, "GET", `/v1/api/messages?conversationId=${C1}`, { as: member.SERVICE, actingFor: SELLER });
      assert.strictEqual(agencyView.status, 200);
      assert.strictEqual(agencyView.body.data.find((message) => message._id === M2).sentByMember, member.SERVICE);

      for (const as of [BUYER, SELLER]) {
        const res = await request(port, "GET", `/v1/api/messages?conversationId=${C1}`, { as });
        assert.strictEqual(res.status, 200);
        assert.ok(res.body.data.every((message) => !("sentByMember" in message)), as);
        assert.ok(!strings(res.body).includes(member.SERVICE), as);
        const history = await request(port, "GET", `/v1/api/messages/histories?orderId=${O1}`, { as });
        assert.ok(!strings(history.body).includes(member.SERVICE), as);
      }
    } finally {
      world.restore();
    }
  });

  await t.test("reading as a member delivers for the agency, never for the buyer", async () => {
    const world = setup();
    try {
      await request(port, "GET", `/v1/api/messages?conversationId=${C1}`, { as: member.SERVICE, actingFor: SELLER });
      const stored = world.db.conversations.find((row) => row._id === C1);
      const sellerSide = stored.participants.find((participant) => participant.user === SELLER);
      const buyerSide = stored.participants.find((participant) => participant.user === BUYER);
      assert.ok(sellerSide.lastDeliveredAt, "the agency's devices have it");
      assert.strictEqual(buyerSide.lastDeliveredAt, undefined);
    } finally {
      world.restore();
    }
  });
});

// ---------------------------------------------------------------- sending

test("POST /messages as the agency", async (t) => {
  for (const role of FULFILS) {
    await t.test(`${role}: sends as the selling account; the member is kept as sentByMember`, async () => {
      const world = setup();
      try {
        const res = await request(port, "POST", "/v1/api/messages", {
          as: member[role],
          actingFor: SELLER,
          body: { conversationId: C1, body: "The guide is booked" },
        });
        assert.strictEqual(res.status, 201);
        const stored = world.db.messages.find((message) => message.content === "The guide is booked");
        assert.strictEqual(stored.sender, SELLER);
        assert.strictEqual(stored.sentByMember, member[role]);
        assert.strictEqual(world.db.conversations.find((row) => row._id === C1).latestMessageData.senderId, SELLER);
        // The agency's own answer carries the member.
        assert.strictEqual(res.body.data.sentByMember, member[role]);
        // The authorize request carries the key and never follows a redirect.
        const authorize = world.backend.calls.filter((call) => new URL(call.url).pathname === "/api/v1/internal/provider-access/authorize");
        assert.ok(authorize.length >= 1);
        for (const call of authorize) {
          assert.strictEqual(call.options.maxRedirects, 0);
          assert.strictEqual(call.options.headers["X-Internal-Key"], "test-key");
        }
        // So does the push to the buyer's phones.
        const pushes = world.backend.calls.filter((call) => new URL(call.url).pathname === "/api/v1/internal/push/chat");
        for (const call of pushes) assert.strictEqual(call.options.maxRedirects, 0);
      } finally {
        world.restore();
      }
    });
  }

  for (const role of ["BILLING", "VIEWER"]) {
    await t.test(`${role}: 403 AGENCY_PERMISSION_DENIED, nothing stored`, async () => {
      const world = setup();
      try {
        const res = await request(port, "POST", "/v1/api/messages", { as: member[role], actingFor: SELLER, body: { conversationId: C1, body: "x" } });
        assert.strictEqual(res.status, 403);
        assert.strictEqual(res.body.errors.code, "AGENCY_PERMISSION_DENIED");
        assert.strictEqual(world.db.messages.length, 2);
        // Reading is refused the same way.
        const read = await request(port, "GET", `/v1/api/messages?conversationId=${C1}`, { as: member[role], actingFor: SELLER });
        assert.strictEqual(read.body.errors.code, "AGENCY_PERMISSION_DENIED");
      } finally {
        world.restore();
      }
    });
  }

  await t.test("a removed member and another organization's member: 403 AGENCY_MEMBERSHIP_REQUIRED", async () => {
    const world = setup();
    try {
      for (const as of [REMOVED, OUTSIDER]) {
        const res = await request(port, "POST", "/v1/api/messages", { as, actingFor: SELLER, body: { conversationId: C1, body: "x" } });
        assert.strictEqual(res.status, 403, as);
        assert.strictEqual(res.body.errors.code, "AGENCY_MEMBERSHIP_REQUIRED");
      }
      assert.strictEqual(world.db.messages.length, 2);
    } finally {
      world.restore();
    }
  });

  await t.test("an agency that is not APPROVED: 403 AGENCY_NOT_APPROVED", async () => {
    const world = setup();
    try {
      agency.status = "SUSPENDED";
      const res = await request(port, "POST", "/v1/api/messages", { as: member.SERVICE, actingFor: SELLER, body: { conversationId: C1, body: "x" } });
      assert.strictEqual(res.status, 403);
      assert.strictEqual(res.body.errors.code, "AGENCY_NOT_APPROVED");
    } finally {
      world.restore();
    }
  });

  await t.test("the backend's answer is kept 5 seconds at most: a removed member is out once it expires", async () => {
    const world = setup();
    try {
      await request(port, "POST", "/v1/api/messages", { as: member.SERVICE, actingFor: SELLER, body: { conversationId: C1, body: "first" } });
      const entry = cached.get(agencyAuthCacheKey(SELLER, member.SERVICE));
      assert.ok(entry, "the answer was kept");
      assert.strictEqual(entry.ttlSeconds, AUTH_CACHE_SECONDS);
      assert.ok(AUTH_CACHE_SECONDS <= 5);
      // Removed by the agency; the kept answer expires.
      delete agency.roles[member.SERVICE];
      cached.delete(agencyAuthCacheKey(SELLER, member.SERVICE));
      const res = await request(port, "POST", "/v1/api/messages", { as: member.SERVICE, actingFor: SELLER, body: { conversationId: C1, body: "second" } });
      assert.strictEqual(res.body.errors.code, "AGENCY_MEMBERSHIP_REQUIRED");
    } finally {
      agency.roles[member.SERVICE] = "SERVICE";
      world.restore();
    }
  });

  await t.test("the backend unreachable: 503 AGENCY_CHAT_UNAVAILABLE, fail closed, nothing stored", async () => {
    const world = setup({
      providerAnswer: () => {
        throw Object.assign(new Error("down"), { code: "ECONNREFUSED" });
      },
    });
    try {
      const res = await request(port, "POST", "/v1/api/messages", { as: member.SERVICE, actingFor: SELLER, body: { conversationId: C1, body: "x" } });
      assert.strictEqual(res.status, 503);
      assert.strictEqual(res.body.errors.code, "AGENCY_CHAT_UNAVAILABLE");
      assert.strictEqual(world.db.messages.length, 2);
    } finally {
      world.restore();
    }
  });

  await t.test("a header that is not an id: 400 ACTING_FOR_INVALID", async () => {
    const world = setup();
    try {
      const res = await request(port, "POST", "/v1/api/messages", { as: member.SERVICE, actingFor: "laosway", body: { conversationId: C1, body: "x" } });
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.errors.code, "ACTING_FOR_INVALID");
      assert.deepStrictEqual(world.backend.providerChecks(), []);
    } finally {
      world.restore();
    }
  });

  await t.test("not into the agency's purchases or private chats, and not into a COMPLETED order", async () => {
    const world = setup();
    try {
      for (const id of [C2, C3]) {
        const res = await request(port, "POST", "/v1/api/messages", { as: member.SERVICE, actingFor: SELLER, body: { conversationId: id, body: "x" } });
        assert.strictEqual(res.status, 404, id);
      }
      const done = await request(port, "POST", "/v1/api/messages", { as: member.SERVICE, actingFor: SELLER, body: { conversationId: C4, body: "x" } });
      assert.strictEqual(done.status, 403);
      assert.strictEqual(done.body.errors.code, "ORDER_COMPLETED");
      assert.strictEqual(world.db.messages.length, 2);
    } finally {
      world.restore();
    }
  });

  await t.test("what the buyer receives never names the member: the socket notice's participants and the push", async () => {
    const world = setup();
    try {
      await request(port, "POST", "/v1/api/messages", { as: member.SERVICE, actingFor: SELLER, body: { conversationId: C1, body: "On our way" } });
      await settle();
      // The push to the buyer's phones, through the backend.
      const pushes = world.backend.pushes();
      assert.strictEqual(pushes.length, 1);
      assert.strictEqual(pushes[0].senderId, SELLER);
      assert.deepStrictEqual(pushes[0].recipientIds, [BUYER]);
      assert.ok(!strings(pushes).includes(member.SERVICE));
      // SEND_MESSAGE carries the stored message; deliverNewMessage (socket tests)
      // takes sentByMember off everything but the agency's room.
      const notice = published.find((entry) => entry.channel === "SEND_MESSAGE").message;
      assert.strictEqual(notice.messageData.sender, SELLER);
      assert.strictEqual(notice.conversation.latestMessageData.senderId, SELLER);
      assert.ok(!strings(notice.conversation).includes(member.SERVICE), "the conversation names only the agency");
    } finally {
      world.restore();
    }
  });
});

// ---------------------------------------------------------------- read state

test("PUT /message-status/read as the agency", async (t) => {
  await t.test("a member's read is the agency's: the selling account's mark moves, the buyer's does not", async () => {
    const world = setup();
    try {
      const res = await request(port, "PUT", `/v1/api/message-status/read?conversationId=${C1}`, { as: member.SERVICE, actingFor: SELLER });
      assert.strictEqual(res.status, 200);
      const stored = world.db.conversations.find((row) => row._id === C1);
      assert.ok(stored.participants.find((participant) => participant.user === SELLER).lastReadAt);
      assert.strictEqual(stored.participants.find((participant) => participant.user === BUYER).lastReadAt, undefined);
      // The member read for the agency: the buyer's message is now read by all.
      assert.ok(stored.latestMessageData.readAllAt);
      const notice = published.find((entry) => entry.channel === "READ_MESSAGE").message;
      assert.strictEqual(notice.readerId, SELLER);
      assert.ok(!notice.userIds.includes(member.SERVICE));
    } finally {
      world.restore();
    }
  });

  await t.test("not on the agency's purchases; a role without orders:fulfil is refused", async () => {
    const world = setup();
    try {
      assert.strictEqual((await request(port, "PUT", `/v1/api/message-status/read?conversationId=${C2}`, { as: member.SERVICE, actingFor: SELLER })).status, 404);
      const viewer = await request(port, "PUT", `/v1/api/message-status/read?conversationId=${C1}`, { as: member.VIEWER, actingFor: SELLER });
      assert.strictEqual(viewer.status, 403);
      assert.strictEqual(viewer.body.errors.code, "AGENCY_PERMISSION_DENIED");
      const stored = world.db.conversations.find((row) => row._id === C2);
      assert.ok(stored.participants.every((participant) => !participant.lastReadAt));
    } finally {
      world.restore();
    }
  });
});

// ---------------------------------------------------------------- old clients

test("old clients: no header, nothing changes", async (t) => {
  await t.test("a member without the header is themselves: the agency's chat is the stranger's 404, and the backend is never asked", async () => {
    const world = setup();
    try {
      assert.strictEqual((await request(port, "GET", `/v1/api/messages?conversationId=${C1}`, { as: member.SERVICE })).status, 404);
      assert.strictEqual(
        (await request(port, "POST", "/v1/api/messages", { as: member.SERVICE, body: { conversationId: C1, body: "x" } })).status,
        404
      );
      assert.deepStrictEqual(world.backend.providerChecks(), []);
    } finally {
      world.restore();
    }
  });

  await t.test("the buyer and the selling account send and read as before", async () => {
    const world = setup();
    try {
      const sent = await request(port, "POST", "/v1/api/messages", { as: BUYER, body: { conversationId: C1, body: "Thanks!" } });
      assert.strictEqual(sent.status, 201);
      const stored = world.db.messages.find((message) => message.content === "Thanks!");
      assert.strictEqual(stored.sender, BUYER);
      assert.strictEqual(stored.sentByMember, undefined);
      assert.strictEqual((await request(port, "PUT", `/v1/api/message-status/read?conversationId=${C1}`, { as: SELLER })).status, 200);
      assert.deepStrictEqual(world.backend.providerChecks(), []);
    } finally {
      world.restore();
    }
  });

  await t.test("a client cannot write sentByMember itself", async () => {
    const world = setup();
    try {
      await request(port, "POST", "/v1/api/messages", { as: BUYER, body: { conversationId: C1, body: "spoof", sentByMember: member.SERVICE } });
      assert.strictEqual(world.db.messages.find((message) => message.content === "spoof").sentByMember, undefined);
    } finally {
      world.restore();
    }
  });

  await t.test("AGENCY_CHAT_ENABLED=false: the header is ignored", async () => {
    const world = setup({ enabled: "false" });
    try {
      const res = await request(port, "GET", `/v1/api/messages?conversationId=${C1}`, { as: member.SERVICE, actingFor: SELLER });
      assert.strictEqual(res.status, 404);
      assert.deepStrictEqual(world.backend.providerChecks(), []);
    } finally {
      world.restore();
    }
  });

  await t.test("the selling account sending the header for itself gets the agency view, with no backend question", async () => {
    const world = setup();
    try {
      const res = await request(port, "GET", `/v1/api/messages?conversationId=${C1}`, { as: SELLER, actingFor: SELLER });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.data.find((message) => message._id === M2).sentByMember, member.SERVICE);
      assert.deepStrictEqual(world.backend.providerChecks(), []);
    } finally {
      world.restore();
    }
  });
});
