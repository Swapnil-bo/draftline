/**
 * Awareness payloads. A client sends only WHERE it is; the server adds WHO it is before relaying,
 * so nobody can pose as another user.
 */
import { MAX_CLIENT_ID } from "@draftline/crdt";
import { z } from "zod";

/** Same shape as the CRDT's RelativePosition. Also used for comment anchors. */
export const relativePositionSchema = z.strictObject({
  itemId: z
    .strictObject({
      client: z.int().min(0).max(MAX_CLIENT_ID),
      clock: z.int().min(0),
    })
    .nullable(),
  assoc: z.union([z.literal(-1), z.literal(1)]),
});

const cursorSchema = z
  .strictObject({ anchor: relativePositionSchema, head: relativePositionSchema })
  .nullable();

export const clientPresenceSchema = z.strictObject({ cursor: cursorSchema });
export type ClientPresence = z.infer<typeof clientPresenceSchema>;

export const serverPresenceSchema = z.strictObject({
  clientId: z.int().min(0).max(MAX_CLIENT_ID),
  userId: z.uuid().nullable(), // null for someone who came in through a share link
  displayName: z.string().min(1).max(80),
  online: z.boolean(),
  cursor: cursorSchema,
});
export type ServerPresence = z.infer<typeof serverPresenceSchema>;
