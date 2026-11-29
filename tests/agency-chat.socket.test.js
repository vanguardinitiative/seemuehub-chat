/**
 * Agency teams in their order chats over socket.io (src/socket/handlers.ts,
 * src/socket/agency.ts, src/socket/rooms.ts; PR 10): a real server and
 * clients, the backend's decision and the agency-conversation check through
 * SocketDeps. npm test
 *
 * - The handshake's `auth.actingFor`, checked at SETUP: the agency's room.
 * - NEW_MESSAGE from a member: sent AS the selling account, with
 *   sentByMember, each time with the backend's say-so.
 * - Delivery: the participants' rooms never get sentByMember; the agency's
 *   room does, each socket authorised again, and a removed member is taken out.
 * - Old clients and AGENCY_CHAT off: as before.
 */
require("./helpers/offline"); // config/env (via chat-push) and a fake config/redis
const test = require("node:test");
const assert = require("node:assert");
const { collect, connected, logged, oid, settle, startServer, tokenFor, until } = require("./helpers/socket-harness");

const rooms = require("../dist/socket/rooms.js");
const { deliverToAgencyTeams } = require("../dist/socket/agency.js");
const { withoutSentByMember } = require("../dist/utils/agency-chat.js");
const { chatPushBodies } = require("../dist/services/chat-push.js");

const SELLER = oid();
const BUYER = oid();
const OTHER_SELLER = oid();
const REMOVED = oid();
const OUTSIDER = oid();
const member = { OWNER: oid(), ADMIN: oid(), SERVICE: oid(), BILLING: oid(), VIEWER: oid() };
const FULFILS = ["OWNER", "ADMIN", "SERVICE"];
const SOLD = oid(); // an order conversation the agency sells
const BOUGHT = oid(); // one it bought
const ORDER_SOLD = oid();
const ORDER_BOUGHT = oid();

/** The backend, as #110 answers (see agency-chat.routes.test.js). */
const backend = { status: "APPROVED", roles: Object.fromEntries(Object.entries(member).map(([role, id]) => [id, role])), down: false, asked: [] };
const authorizeAgency = async (actorUserId, sellerUserId) => {
  backend.asked.push({ actorUserId, sellerUserId });
  if (backend.down) throw new Error("backend down");
  if (sellerUserId !== SELLER) return { allow: false, code: "AGENCY_MEMBERSHIP_REQUIRED" };
  const role = backend.roles[actorUserId];
  if (!role) return { allow: false, code: "AGENCY_MEMBERSHIP_REQUIRED" };
  if (!FULFILS.includes(role)) return { allow: false, code: "AGENCY_PERMISSION_DENIED" };
  if (backend.status !== "APPROVED") return { allow: false, code: "AGENCY_NOT_APPROVED" };
  return { allow: true };
};
const isAgencyConversation = async (conversationId, sellerUserId) => sellerUserId === SELLER && conversationId === SOLD;

const reset = () => {
  backend.status = "APPROVED";
  backend.down = false;
  backend.asked.length = 0;
  backend.roles = Object.fromEntries(Object.entries(member).map(([role, id]) => [id, role]));
};

const start = (deps = {}) => startServer({ mode: "enforce", deps: { authorizeAgency, isAgencyConversation, agencyChat: true, ...deps } });

/** A member's socket that connected acting for `sellerUserId` and sent SETUP. */
const actingClient = async (server, userId, sellerUserId = SELLER) => {
  const client = await connected(server.client({ token: tokenFor(userId), actingFor: sellerUserId }));
  const errors = collect(client, "ERROR");
  client.emit("SETUP", {});
  await until(() => server.serverSocket(client)?.rooms.has(userId));
  return { client, errors };
};

const agencyRoom = `agency:${SELLER}`;

test("the handshake and SETUP", async (t) => {
  await t.test("actingFor that is not an id refuses the connection: ACTING_FOR_INVALID", async () => {
    reset();
    const server = await start();
    try {
      const error = await connected(server.client({ token: tokenFor(member.SERVICE), actingFor: "laosway" })).catch((err) => err);
      assert.strictEqual(error?.data?.code, "ACTING_FOR_INVALID");
    } finally {
      await server.close();
    }
  });

  for (const role of FULFILS) {
    await t.test(`${role}: allowed, the socket joins the agency's room (and keeps its own)`, async () => {
      reset();
      const server = await start();
      try {
        const { client, errors } = await actingClient(server, member[role]);
        await until(() => server.serverSocket(client)?.rooms.has(agencyRoom));
        assert.deepStrictEqual(errors, []);
        assert.deepStrictEqual(backend.asked, [{ actorUserId: member[role], sellerUserId: SELLER }]);
      } finally {
        await server.close();
      }
    });
  }

  for (const [label, userId, code] of [
    ["BILLING", member.BILLING, "AGENCY_PERMISSION_DENIED"],
    ["VIEWER", member.VIEWER, "AGENCY_PERMISSION_DENIED"],
    ["a removed member", REMOVED, "AGENCY_MEMBERSHIP_REQUIRED"],
    ["another org's member", OUTSIDER, "AGENCY_MEMBERSHIP_REQUIRED"],
  ]) {
    await t.test(`${label}: ERROR ${code}, no agency room, still set up as themselves`, async () => {
      reset();
      const server = await start();
      try {
        const { client, errors } = await actingClient(server, userId);
        await until(() => errors.length > 0);
        assert.deepStrictEqual(errors[0], { code, message: errors[0].message, event: "SETUP", actingFor: SELLER });
        assert.ok(!server.serverSocket(client).rooms.has(agencyRoom));
      } finally {
        await server.close();
      }
    });
  }

  await t.test("an agency that is not APPROVED: AGENCY_NOT_APPROVED; the backend down: AGENCY_CHAT_UNAVAILABLE", async () => {
    reset();
    const server = await start();
    try {
      backend.status = "SUSPENDED";
      const suspended = await actingClient(server, member.SERVICE);
      await until(() => suspended.errors.length > 0);
      assert.strictEqual(suspended.errors[0].code, "AGENCY_NOT_APPROVED");
      backend.status = "APPROVED";
      backend.down = true;
      const down = await actingClient(server, member.ADMIN);
      await until(() => down.errors.length > 0);
      assert.strictEqual(down.errors[0].code, "AGENCY_CHAT_UNAVAILABLE");
      assert.ok(!server.serverSocket(down.client).rooms.has(agencyRoom));
    } finally {
      await server.close();
    }
  });
});

test("NEW_MESSAGE from a member", async (t) => {
  for (const role of FULFILS) {
    await t.test(`${role}: sent as the selling account, with sentByMember; a client's own sentByMember is dropped`, async () => {
      reset();
      const server = await start();
      try {
        const { client } = await actingClient(server, member[role]);
        client.emit("NEW_MESSAGE", { conversationId: SOLD, messageType: "TEXT", content: "Booked", senderId: member[role], sentByMember: BUYER });
        await until(() => server.calls.private.length === 1);
        const sent = server.calls.private[0];
        assert.strictEqual(sent.senderId, SELLER);
        assert.strictEqual(sent.sentByMember, member[role]);
      } finally {
        await server.close();
      }
    });
  }

  await t.test("re-checked on every send: removed after SETUP, the next send is refused", async () => {
    reset();
    const server = await start();
    try {
      const { client, errors } = await actingClient(server, member.SERVICE);
      await until(() => server.serverSocket(client)?.rooms.has(agencyRoom));
      delete backend.roles[member.SERVICE];
      client.emit("NEW_MESSAGE", { conversationId: SOLD, messageType: "TEXT", content: "x" });
      await until(() => errors.length > 0);
      assert.strictEqual(errors[0].code, "AGENCY_MEMBERSHIP_REQUIRED");
      assert.strictEqual(errors[0].event, "NEW_MESSAGE");
      assert.deepStrictEqual(server.calls.private, []);
    } finally {
      await server.close();
    }
  });

  await t.test("not into a conversation the agency does not sell: NOT_PARTICIPANT", async () => {
    reset();
    const server = await start();
    try {
      const { client, errors } = await actingClient(server, member.SERVICE);
      client.emit("NEW_MESSAGE", { conversationId: BOUGHT, messageType: "TEXT", content: "x" });
      await until(() => errors.length > 0);
      assert.strictEqual(errors[0].code, "NOT_PARTICIPANT");
      assert.deepStrictEqual(server.calls.private, []);
    } finally {
      await server.close();
    }
  });

  await t.test("a member who is a participant writes as themselves, not as the agency", async () => {
    reset();
    const server = await start();
    try {
      server.setMembers(SOLD, [member.SERVICE, SELLER]);
      const { client } = await actingClient(server, member.SERVICE);
      client.emit("NEW_MESSAGE", { conversationId: SOLD, messageType: "TEXT", content: "mine" });
      await until(() => server.calls.private.length === 1);
      assert.strictEqual(server.calls.private[0].senderId, member.SERVICE);
      assert.strictEqual(server.calls.private[0].sentByMember, undefined);
    } finally {
      await server.close();
    }
  });
});

test("old clients and the switch", async (t) => {
  await t.test("no actingFor: a non-participant is refused as before, and the backend is never asked", async () => {
    reset();
    const server = await start();
    try {
      const client = await server.userClient(member.SERVICE);
      const errors = collect(client, "ERROR");
      client.emit("NEW_MESSAGE", { conversationId: SOLD, messageType: "TEXT", content: "x" });
      await until(() => errors.length > 0);
      assert.strictEqual(errors[0].code, "NOT_PARTICIPANT");
      assert.deepStrictEqual(backend.asked, []);
    } finally {
      await server.close();
    }
  });

  await t.test("a buyer sends as before; a sentByMember they put in the payload is dropped", async () => {
    reset();
    const server = await start();
    try {
      server.setMembers(SOLD, [BUYER, SELLER]);
      const client = await server.userClient(BUYER);
      client.emit("NEW_MESSAGE", { conversationId: SOLD, messageType: "TEXT", content: "hi", sentByMember: member.SERVICE });
      await until(() => server.calls.private.length === 1);
      assert.strictEqual(server.calls.private[0].senderId, BUYER);
      assert.ok(!("sentByMember" in server.calls.private[0]));
      assert.deepStrictEqual(backend.asked, []);
    } finally {
      await server.close();
    }
  });

  await t.test("agencyChat off: actingFor is ignored - no backend question, no agency room", async () => {
    reset();
    const server = await start({ agencyChat: false });
    try {
      const { client, errors } = await actingClient(server, member.SERVICE);
      await settle();
      assert.ok(!server.serverSocket(client).rooms.has(agencyRoom));
      client.emit("NEW_MESSAGE", { conversationId: SOLD, messageType: "TEXT", content: "x" });
      await until(() => errors.length > 0);
      assert.strictEqual(errors[0].code, "NOT_PARTICIPANT");
      assert.deepStrictEqual(backend.asked, []);
    } finally {
      await server.close();
    }
  });
});

// Agency mode needs a VERIFIED token in every case (chat #19 enforces socket
// auth; this keeps the agency's room and sends out of a tokenless socket's
// reach even under the opt-in permissive mode).
test("a socket without a token cannot use agency mode", async (t) => {
  await t.test("enforce (the default): SETUP and NEW_MESSAGE are AUTH_REQUIRED, no agency room, no backend question", async () => {
    reset();
    const server = await start();
    try {
      const client = await connected(server.client({ actingFor: SELLER }));
      const errors = collect(client, "ERROR");
      assert.strictEqual(server.serverSocket(client).data.actingFor, undefined, "actingFor is never read without a token");
      assert.ok(logged("acting_for_ignored", { reason: "NO_TOKEN" }).length > 0);
      client.emit("SETUP", { userId: member.SERVICE });
      client.emit("NEW_MESSAGE", { conversationId: SOLD, messageType: "TEXT", content: "x", senderId: member.SERVICE });
      await until(() => errors.length >= 2);
      assert.deepStrictEqual(errors.map((error) => [error.event, error.code]), [
        ["SETUP", "AUTH_REQUIRED"],
        ["NEW_MESSAGE", "AUTH_REQUIRED"],
      ]);
      assert.ok(!server.serverSocket(client).rooms.has(agencyRoom));
      assert.deepStrictEqual(server.calls.private, []);
      assert.deepStrictEqual(backend.asked, []);
    } finally {
      await server.close();
    }
  });

  await t.test("permissive (opt-in): set up as the user it names, but never in the agency's room and never sending as the agency", async () => {
    reset();
    const server = await startServer({ mode: "permissive", deps: { authorizeAgency, isAgencyConversation, agencyChat: true } });
    try {
      const client = await connected(server.client({ actingFor: SELLER }));
      const errors = collect(client, "ERROR");
      client.emit("SETUP", { userId: member.SERVICE });
      await until(() => server.serverSocket(client)?.rooms.has(member.SERVICE));
      await settle();
      assert.ok(!server.serverSocket(client).rooms.has(agencyRoom));
      assert.strictEqual(server.serverSocket(client).data.agencyRoom, undefined);
      client.emit("NEW_MESSAGE", { conversationId: SOLD, messageType: "TEXT", content: "x", senderId: member.SERVICE, sentByMember: member.SERVICE });
      await until(() => errors.length > 0);
      assert.strictEqual(errors[0].code, "NOT_PARTICIPANT");
      assert.deepStrictEqual(server.calls.private, []);
      assert.deepStrictEqual(backend.asked, []);
    } finally {
      await server.close();
    }
  });

  await t.test("a token that does not verify, with actingFor: the connection is refused (TOKEN_INVALID)", async () => {
    reset();
    const server = await start();
    try {
      const error = await connected(server.client({ token: "not-a-jwt", actingFor: SELLER })).catch((err) => err);
      assert.strictEqual(error?.data?.code, "TOKEN_INVALID");
      assert.deepStrictEqual(backend.asked, []);
    } finally {
      await server.close();
    }
  });
});

test("delivery", async (t) => {
  const storedByMember = () => ({ _id: oid(), conversation: SOLD, sender: SELLER, sentByMember: member.SERVICE, messageType: "TEXT", content: "On our way" });
  const soldConversation = { _id: SOLD, orderId: ORDER_SOLD, participants: [{ user: BUYER }, { user: SELLER }] };
  const sellers = { [ORDER_SOLD]: SELLER, [ORDER_BOUGHT]: OTHER_SELLER };
  const deliveryDeps = { orderSellerOf: async (orderId) => sellers[String(orderId)] ?? null, authorize: authorizeAgency };

  await t.test("the buyer's room, the seller's room and the page room never get sentByMember", async () => {
    reset();
    const server = await start();
    try {
      const buyer = await server.userClient(BUYER);
      const seller = await server.userClient(SELLER);
      const heard = { buyer: collect(buyer, "CONVERSATION_LISTENING"), seller: collect(seller, "CONVERSATION_LISTENING") };
      server.serverSocket(buyer).join(SOLD); // on the order page
      rooms.deliverNewMessage(server.io, soldConversation, storedByMember());
      await until(() => heard.buyer.length >= 2 && heard.seller.length >= 1);
      for (const event of [...heard.buyer, ...heard.seller]) {
        assert.ok(!("sentByMember" in event.response), event.type);
        assert.strictEqual(event.response.sender, SELLER);
      }
      assert.deepStrictEqual(heard.buyer.map((event) => event.type).sort(), ["NEW_MESSAGE", "NEW_MESSAGE_PAGE"]);
    } finally {
      await server.close();
    }
  });

  await t.test("the agency's room gets it with sentByMember, each socket authorised again", async () => {
    reset();
    const server = await start();
    try {
      const { client } = await actingClient(server, member.SERVICE);
      await until(() => server.serverSocket(client)?.rooms.has(agencyRoom));
      const heard = collect(client, "CONVERSATION_LISTENING");
      backend.asked.length = 0;
      const message = storedByMember();
      const delivered = await deliverToAgencyTeams(server.io, soldConversation, { type: "NEW_MESSAGE", response: message }, deliveryDeps);
      assert.strictEqual(delivered, 1);
      await until(() => heard.length === 1);
      assert.strictEqual(heard[0].response.sentByMember, member.SERVICE);
      assert.deepStrictEqual(backend.asked, [{ actorUserId: member.SERVICE, sellerUserId: SELLER }]);
      // An order step reaches the team too.
      await deliverToAgencyTeams(server.io, soldConversation, { type: "ORDER", response: { orderId: ORDER_SOLD } }, deliveryDeps);
      await until(() => heard.length === 2);
      assert.strictEqual(heard[1].type, "ORDER");
    } finally {
      await server.close();
    }
  });

  await t.test("a member removed since SETUP is taken out of the room with an ERROR, and hears nothing", async () => {
    reset();
    const server = await start();
    try {
      const { client, errors } = await actingClient(server, member.SERVICE);
      await until(() => server.serverSocket(client)?.rooms.has(agencyRoom));
      const heard = collect(client, "CONVERSATION_LISTENING");
      delete backend.roles[member.SERVICE];
      const delivered = await deliverToAgencyTeams(server.io, soldConversation, { type: "NEW_MESSAGE", response: storedByMember() }, deliveryDeps);
      assert.strictEqual(delivered, 0);
      await until(() => errors.length > 0);
      assert.deepStrictEqual({ code: errors[0].code, event: errors[0].event }, { code: "AGENCY_MEMBERSHIP_REQUIRED", event: "AGENCY" });
      assert.ok(!server.serverSocket(client).rooms.has(agencyRoom));
      await settle();
      assert.deepStrictEqual(heard, []);
    } finally {
      await server.close();
    }
  });

  await t.test("an order the agency bought, or a conversation without an order: nothing to the team, and no lookup", async () => {
    reset();
    const server = await start();
    try {
      const { client } = await actingClient(server, member.SERVICE);
      await until(() => server.serverSocket(client)?.rooms.has(agencyRoom));
      const heard = collect(client, "CONVERSATION_LISTENING");
      const bought = { _id: BOUGHT, orderId: ORDER_BOUGHT, participants: [{ user: SELLER }, { user: OTHER_SELLER }] };
      assert.strictEqual(await deliverToAgencyTeams(server.io, bought, { type: "NEW_MESSAGE", response: {} }, deliveryDeps), 0);
      const lookups = [];
      const plain = { _id: oid(), participants: [{ user: SELLER }, { user: BUYER }] };
      const counting = { ...deliveryDeps, orderSellerOf: async (id) => (lookups.push(id), null) };
      assert.strictEqual(await deliverToAgencyTeams(server.io, plain, { type: "NEW_MESSAGE", response: {} }, counting), 0);
      assert.deepStrictEqual(lookups, []);
      await settle();
      assert.deepStrictEqual(heard, []);
    } finally {
      await server.close();
    }
  });

  await t.test("the backend down at delivery: skipped this time, kept in the room (fail closed)", async () => {
    reset();
    const server = await start();
    try {
      const { client } = await actingClient(server, member.SERVICE);
      await until(() => server.serverSocket(client)?.rooms.has(agencyRoom));
      const heard = collect(client, "CONVERSATION_LISTENING");
      backend.down = true;
      assert.strictEqual(await deliverToAgencyTeams(server.io, soldConversation, { type: "NEW_MESSAGE", response: storedByMember() }, deliveryDeps), 0);
      assert.ok(server.serverSocket(client).rooms.has(agencyRoom));
      await settle();
      assert.deepStrictEqual(heard, []);
    } finally {
      await server.close();
    }
  });
});

test("the push and the stored shape never carry the member to the buyer", async (t) => {
  await t.test("chatPushBodies: the push names the agency (senderId) and goes to the buyer only", () => {
    const conversation = { _id: SOLD, participants: [{ user: BUYER }, { user: SELLER }] };
    const message = { _id: oid(), sender: SELLER, sentByMember: member.SERVICE, messageType: "TEXT", content: "On our way" };
    const bodies = chatPushBodies(conversation, message);
    assert.strictEqual(bodies.length, 1);
    assert.strictEqual(bodies[0].senderId, SELLER);
    assert.deepStrictEqual(bodies[0].recipientIds, [BUYER]);
    assert.ok(!JSON.stringify(bodies).includes(member.SERVICE));
  });

  await t.test("withoutSentByMember takes only that field off, and leaves other values alone", () => {
    const message = { _id: "m", sender: SELLER, sentByMember: member.SERVICE, content: "x" };
    assert.deepStrictEqual(withoutSentByMember(message), { _id: "m", sender: SELLER, content: "x" });
    assert.strictEqual(withoutSentByMember(null), null);
    const plain = { _id: "n" };
    assert.strictEqual(withoutSentByMember(plain), plain);
  });
});
