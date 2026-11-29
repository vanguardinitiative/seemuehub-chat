import { Server as SocketIOServer } from "socket.io";
import { pub, subscribeToClient } from "./redis";
import { env } from "./env";
import { sendGroupMessage, sendPrivateMessage } from "@/controllers/message";
import { audienceOf, conversationPartners, isParticipant, membersOf } from "@/utils/conversation-access";
import { orgRoomsFor } from "@/services/org-chat";
import { findReactionTarget, writeReaction } from "@/services/reactions";
import { pushReaction } from "@/services/chat-push";
import { writeDelivered } from "@/services/delivered";
import { blockedInConversation } from "@/services/user-blocks";
import { findDonationPayment } from "@/services/donation-payments";
import { registerSocketHandlers } from "@/socket/handlers";
import { logSocketAuthMode } from "@/socket/auth";
import { authorizeAgencyActing, findAgencyConversation } from "@/services/agency-chat";

export type { SetupMessage as DataType } from "@/socket/handlers";

export interface MessageDataType {
  userId: string;
  payload: any;
}

export const setupSocketService = (server: any) => {
  const io = new SocketIOServer(server, {
    cors: {
      origin: "*",
      methods: ["GET", "POST"],
    },
  });

  // Register a global installer to be invoked when Redis is ready
  (global as any).__installSubscriptions = () => subscribeToClient(io);

  // Try to subscribe immediately (in case Redis is already connected)
  subscribeToClient(io);

  // Also an error line in production while the opt-in permissive mode is on.
  logSocketAuthMode(env.SOCKET_AUTH_MODE);

  // Handshake auth, SETUP, NEW_MESSAGE, NEW_GROUP_MESSAGE, REACT_MESSAGE,
  // TYPING, DELIVERED and disconnect: see src/socket/handlers.ts.
  registerSocketHandlers(io, {
    mode: env.SOCKET_AUTH_MODE,
    publish: (channel, message) => pub.publish(channel, message),
    isParticipant,
    conversationPartners,
    membersOf,
    sendPrivateMessage,
    sendGroupMessage,
    findReactionTarget,
    writeReaction,
    pushReaction,
    writeDelivered,
    stickerUrlPrefix: env.STICKER_URL_PREFIX,
    // Company ↔ candidate chat (ORG-CHAT-CONTRACT.md §3.4): a member's org
    // rooms at SETUP, and TYPING between the candidate and the company.
    orgRoomsFor,
    audienceOf,
    // User blocks (STORE-SAFETY-CONTRACT.md §2.2): REACT_MESSAGE, TYPING and
    // DELIVERED in a blocked pair's private conversation are dropped.
    blockedInConversation,
    // The signed-out donate page's FOLLOW_DONATION: the payment it names.
    findDonationPayment,
    // Agency teams in their order chats (services/agency-chat.ts): a member's
    // socket with auth.actingFor joins the agency's room at SETUP and answers
    // its order conversations as the selling account, each time with the
    // backend's say-so (kept 5 s). AGENCY_CHAT_ENABLED=false ignores it.
    agencyChat: env.AGENCY_CHAT_ENABLED !== "false",
    authorizeAgency: (actorUserId, sellerUserId) => authorizeAgencyActing(actorUserId, sellerUserId),
    isAgencyConversation: async (conversationId, sellerUserId) => Boolean(await findAgencyConversation(conversationId, sellerUserId)),
  });

  return io;
};
