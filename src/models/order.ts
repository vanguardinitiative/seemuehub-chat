import mongoose, { Schema } from "mongoose";

/**
 * seemuehub-backend's orders, read only, for one fact: who SELLS an order
 * (src/services/agency-chat.ts). An order conversation's participants are its
 * buyer and its seller, but nothing on the conversation says which is which,
 * and an agency's team may act only on the orders the agency sells - never
 * on the ones it bought.
 *
 * The backend owns the collection and its indexes, so this declares none and
 * never creates the collection; it reads `_id` (the primary key) only.
 */
const orderSchema = new Schema(
  { seller: Schema.Types.ObjectId, buyer: Schema.Types.ObjectId },
  { collection: "orders", autoIndex: false, autoCreate: false, strict: false, versionKey: false, timestamps: false }
);

export const orderModel: mongoose.Model<any> = mongoose.models.ChatOrderMirror ?? mongoose.model("ChatOrderMirror", orderSchema);
