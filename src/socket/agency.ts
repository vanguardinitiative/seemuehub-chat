import type { Server } from "socket.io";
import { dataOf, logEvent, refuse, type SocketErrorCode } from "./auth";
import { agencyRoomOf } from "@/utils/agency-chat";

/**
 * An agency team's live view of its order chats (services/agency-chat.ts).
 *
 * A member's socket that connected with `auth: { token, actingFor }` and was
 * authorised at SETUP is in the agency's room, `agency:{sellerUserId}`. It is
 * not a participant, so the participants' rooms never reach it. Instead, a
 * NEW_MESSAGE or ORDER in an order conversation the agency SELLS is sent to
 * each socket in that room - and only after that socket's member is
 * authorised again (the backend's answer, kept 5 s). A member who was
 * removed, demoted, or whose agency was suspended is taken out of the room
 * with an ERROR instead, so they stop hearing within seconds.
 *
 * Only this room's payloads carry `sentByMember`: it is the agency's own
 * view. Kept free of Mongo and Redis: the lookups come in as `deps`.
 */

const AGENCY_ROOM = /^agency:[0-9a-f]{24}$/;
export const isAgencyRoom = (room: unknown): room is string => typeof room === "string" && AGENCY_ROOM.test(room);

export interface AgencyDeliveryDeps {
  /** The account that sells this order (services/agency-chat.ts orderSellerOf). */
  orderSellerOf: (orderId: unknown) => Promise<string | null>;
  /** Whether `actorUserId` may act as `sellerUserId` in order chats right now. May throw (backend unavailable). */
  authorize: (actorUserId: string, sellerUserId: string) => Promise<{ allow: boolean; code?: string }>;
  setTimer?: (fn: () => void, ms: number) => unknown;
}

export interface AgencyDeliveryConversation {
  _id?: unknown;
  orderId?: unknown;
  participants?: { user?: unknown }[];
}

const REFUSALS: readonly string[] = ["AGENCY_MEMBERSHIP_REQUIRED", "AGENCY_PERMISSION_DENIED", "AGENCY_NOT_APPROVED"];

const idOf = (value: unknown): string => {
  const id = value && typeof value === "object" && "_id" in value ? (value as { _id: unknown })._id : value;
  return id === null || id === undefined ? "" : String(id).toLowerCase();
};

/**
 * `payload` to the acting members of the agency that sells this
 * conversation's order. Nothing for a conversation without an order, or when
 * no socket of this instance is in a participant's agency room (no lookup is
 * made then). A member whose access could not be checked (the backend down)
 * is skipped this time and kept in the room: fail closed, but not evicted.
 */
export const deliverToAgencyTeams = async (
  io: Server,
  conversation: AgencyDeliveryConversation | null | undefined,
  payload: { type: string; response: unknown },
  deps: AgencyDeliveryDeps,
  options: { delayMs?: number } = {}
): Promise<number> => {
  if (!conversation?.orderId) return 0;
  const participants = [...new Set((conversation.participants ?? []).map((participant) => idOf(participant?.user)).filter(Boolean))];
  let delivered = 0;
  for (const sellerUserId of participants) {
    // Only a valid id makes a room: never a bare "agency:" (utils/agency-chat.ts).
    const room = agencyRoomOf(sellerUserId);
    if (!room) continue;
    const members = io.sockets.adapter.rooms.get(room);
    if (!members || members.size === 0) continue;
    if ((await deps.orderSellerOf(conversation.orderId)) !== sellerUserId) continue;
    for (const socketId of [...members]) {
      const socket = io.sockets.sockets.get(socketId);
      const actorUserId = socket ? dataOf(socket).userId : undefined;
      if (!socket || !actorUserId) continue;
      let decision: { allow: boolean; code?: string };
      try {
        decision = await deps.authorize(actorUserId, sellerUserId);
      } catch (error) {
        logEvent({ msg: "agency_delivery_skipped", reason: "UNAVAILABLE", socketId, userId: actorUserId, sellerUserId });
        continue;
      }
      if (!decision.allow) {
        socket.leave(room);
        const code = (REFUSALS.includes(String(decision.code)) ? decision.code : "AGENCY_MEMBERSHIP_REQUIRED") as SocketErrorCode;
        logEvent({ msg: "agency_room_left", code, socketId, userId: actorUserId, sellerUserId });
        refuse(socket, "AGENCY", code, { actingFor: sellerUserId });
        continue;
      }
      const emit = () => socket.emit("CONVERSATION_LISTENING", payload);
      if (options.delayMs && options.delayMs > 0) (deps.setTimer ?? setTimeout)(emit, options.delayMs);
      else emit();
      delivered += 1;
    }
  }
  return delivered;
};
