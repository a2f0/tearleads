import { z } from "zod";

/**
 * Public realtime invalidation hints — the server→client websocket frames that
 * tell a client some server state changed so it can re-fetch over HTTP. Hints
 * are lossy notifications, never data carriers: payloads identify what changed,
 * and HTTP remains the source of truth for content and access.
 *
 * The server reconstructs every outgoing hint from these schemas, so internal
 * routing metadata (the authoring session origin, recipient audiences) never
 * crosses the websocket boundary.
 */

// Every container id a hint carries is scoped per recipient: the gateway
// removes ids the receiving socket holds no verified interest in, so a frame
// never names a container its recipient cannot read. `containerIds` therefore
// holds only the recipient's own linked containers, and a container hint omits
// `parentId`/`previousParentId` when the recipient is not indexed on them.
export const WsDocumentUpdateCreatedHintSchema = z.object({
  type: z.literal("document_update_created"),
  containerIds: z.array(z.string().min(1)),
  documentId: z.string().min(1),
  // Attachment bind/detach hints carry no update ids; readers treat their
  // absence as a lossy signal to pull.
  updateIds: z.array(z.string().min(1)).optional(),
  // Present and true when an active bound blob's object-store bytes are
  // missing, waking authorized holders to upload and bind a replacement.
  attachmentRepair: z.boolean().optional(),
});

export const WsDocumentMutationCreatedHintSchema = z.object({
  type: z.literal("document_mutation_created"),
  containerIds: z.array(z.string().min(1)),
  documentId: z.string().min(1),
  eventType: z.enum(["document.link", "document.purge", "document.unlink"]),
});

export const WsContainerMutationCreatedHintSchema = z.object({
  type: z.literal("container_mutation_created"),
  containerId: z.string().min(1),
  eventType: z.string().min(1),
  // Null is the root; absent means the recipient is not subscribed to it.
  parentId: z.string().min(1).nullable().optional(),
  previousParentId: z.string().min(1).nullable().optional(),
  updatedAt: z.string().min(1),
});

// Derived per recipient: parent watchers refresh authorized child listings
// without learning a child's id, mutation type, or the other side of a move.
const WsContainerChildrenChangedHintSchema = z.object({
  type: z.literal("container_children_changed"),
  containerIds: z.array(z.string().min(1)).min(1),
});

// Routed by user, not container interest: the recipient does not know the
// shared container yet, so the client reacts by re-listing root containers.
export const WsSharedWithYouHintSchema = z.object({
  type: z.literal("shared_with_you"),
  userId: z.string().min(1),
});

// Derived by the gateway, never published: a container mutation moved the
// manifest every dependent subscription cites in its writer projection. Grants,
// rekeys, and recites do not evict those dependents, and a subscriber granted
// directly at a descendant never receives the ancestor's own hint, so this names
// the recipient's held containers whose cited path now carries a stale manifest.
// Invalidation only: drop cached projections, keep the subscriptions.
const WsContainerPathChangedHintSchema = z.object({
  type: z.literal("container_path_changed"),
  containerIds: z.array(z.string().min(1)).min(1),
});

// Routed by user: the session user's organization memberships changed on
// another of their clients (for example sync was paused there), so the client
// re-reads its own membership list.
export const WsOrganizationMembershipsChangedHintSchema = z.object({
  type: z.literal("organization_memberships_changed"),
  userId: z.string().min(1),
});

export const WsUserRegisteredHintSchema = z.object({
  type: z.literal("user_registered"),
  userId: z.string().min(1),
  fingerprint: z.string().min(1).optional(),
});

// Lossy, untrusted wake-up hint that `userId` opened a newer device key epoch.
// Strictly audience-scoped server-side to active co-members across shared
// organizations and sockets holding verified interest covering a container
// where `userId` holds an active direct grant. Clients never trust `keyEpoch`
// directly; they use it only to schedule a verified device-chain read.
export const WsUserKeyEpochChangedHintSchema = z.object({
  type: z.literal("user_key_epoch_changed"),
  userId: z.string().min(1),
  keyEpoch: z.number().int().positive(),
});

export const WsInvalidationHintSchema = z.discriminatedUnion("type", [
  WsDocumentUpdateCreatedHintSchema,
  WsDocumentMutationCreatedHintSchema,
  WsContainerMutationCreatedHintSchema,
  WsContainerPathChangedHintSchema,
  WsContainerChildrenChangedHintSchema,
  WsSharedWithYouHintSchema,
  WsOrganizationMembershipsChangedHintSchema,
  WsUserRegisteredHintSchema,
  WsUserKeyEpochChangedHintSchema,
]);

export type WsInvalidationHint = z.infer<typeof WsInvalidationHintSchema>;
