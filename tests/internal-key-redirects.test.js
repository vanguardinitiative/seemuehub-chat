/**
 * The shared CHAT_INTERNAL_KEY never follows a redirect (utils/internal-request.ts):
 * every request this service sends to seemuehub-backend with X-Internal-Key
 * (the agency authorize, the org-chat authorize, the chat push) sets
 * `maxRedirects: 0`. Real HTTP, real axios, the services' default deps: a
 * "backend" that answers 307 (which keeps the method, body and headers) to
 * a second server, which must never hear from us. npm test
 */
const { cached, stub } = require("./helpers/offline");

const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const axios = require("axios");
const { Types } = require("mongoose");

const { env } = require("../dist/config/env.js");
const { authorizeAgencyActing, AgencyChatUnavailableError } = require("../dist/services/agency-chat.js");
const { authorizeOrgChat, OrgChatUnavailableError } = require("../dist/services/org-chat-auth.js");
const { pushChatMessage } = require("../dist/services/chat-push.js");
const { internalRequestOptions } = require("../dist/utils/internal-request.js");

const oid = () => new Types.ObjectId().toString();
const KEY = "redirect-test-key";

/** A server that records each request's path and X-Internal-Key, and answers with `respond`. */
const recordingServer = (respond) =>
  new Promise((resolve) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        requests.push({ method: req.method, path: req.url, key: req.headers["x-internal-key"] ?? null });
        respond(req, res);
      });
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, requests, url: `http://127.0.0.1:${server.address().port}` }));
  });

/** Console lines are expected (the services log their failures); keep the output readable. */
const quietly = async (fn) => {
  const saved = { warn: console.warn, error: console.error };
  console.warn = () => {};
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.warn = saved.warn;
    console.error = saved.error;
  }
};

test("X-Internal-Key never follows a redirect", async (t) => {
  const elsewhere = await recordingServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: true, data: { allow: true, organization: null } }));
  });
  const backend = await recordingServer((req, res) => {
    res.writeHead(307, { Location: `${elsewhere.url}${req.url}` });
    res.end();
  });
  const restores = [stub(env, "BACKEND_URL", backend.url), stub(env, "CHAT_INTERNAL_KEY", KEY), stub(env, "AGENCY_CHAT_ENABLED", "true")];
  const reset = () => {
    backend.requests.length = 0;
    elsewhere.requests.length = 0;
    cached.clear();
  };

  try {
    await t.test("control: plain axios would follow the 307 and hand the key over", async () => {
      reset();
      await axios.post(`${backend.url}/api/v1/internal/push/chat`, {}, { headers: { "X-Internal-Key": KEY } });
      assert.deepStrictEqual(elsewhere.requests.map((r) => r.key), [KEY], "the setup really redirects");
    });

    await t.test("the options every internal request uses", () => {
      assert.deepStrictEqual(internalRequestOptions("k", 1500), { timeout: 1500, maxRedirects: 0, headers: { "X-Internal-Key": "k" } });
    });

    await t.test("agency authorize: the 307 is not followed, and the answer is AGENCY_CHAT_UNAVAILABLE (fail closed)", async () => {
      reset();
      const error = await quietly(() => authorizeAgencyActing(oid(), oid()).catch((err) => err));
      assert.ok(error instanceof AgencyChatUnavailableError, String(error));
      assert.strictEqual(backend.requests.length, 1);
      assert.strictEqual(backend.requests[0].path, "/api/v1/internal/provider-access/authorize");
      assert.deepStrictEqual(elsewhere.requests, []);
      assert.strictEqual(cached.size, 0, "nothing is cached from a redirect");
    });

    await t.test("org-chat authorize: not followed, OrgChatUnavailableError (fail closed)", async () => {
      reset();
      const error = await quietly(() =>
        authorizeOrgChat({ action: "OPEN", organizationId: oid(), actorUserId: oid(), candidateUserId: oid() }).catch((err) => err)
      );
      assert.ok(error instanceof OrgChatUnavailableError, String(error));
      assert.strictEqual(backend.requests.length, 1);
      assert.deepStrictEqual(elsewhere.requests, []);
    });

    await t.test("chat push: not followed; the push is dropped and logged, never thrown", async () => {
      reset();
      const sender = oid();
      const receiver = oid();
      const conversation = {
        _id: new Types.ObjectId(),
        participants: [sender, receiver].map((user) => ({ user: new Types.ObjectId(user), isMuted: false })),
      };
      const message = { _id: new Types.ObjectId(), sender: new Types.ObjectId(sender), messageType: "TEXT", content: "hi", isOrderMessage: false };
      await quietly(() => pushChatMessage(conversation, message));
      assert.strictEqual(backend.requests.length, 1);
      assert.strictEqual(backend.requests[0].path, "/api/v1/internal/push/chat");
      assert.strictEqual(backend.requests[0].key, KEY);
      assert.deepStrictEqual(elsewhere.requests, []);
    });
  } finally {
    restores.reverse().forEach((restore) => restore());
    backend.server.close();
    elsewhere.server.close();
  }
});
