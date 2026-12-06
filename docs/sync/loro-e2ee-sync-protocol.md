# Loro E2EE Sync Protocol

## Summary

This document defines the Loro-native E2EE sync protocol boundary.

For shared protocol terminology, see [glossary.md](../glossary.md).

Core rules:

- Raw Loro sync covers encrypted CRDT [document](../glossary/content.md#document)
  state.
- [Blob](../glossary/content.md#blob) attach and detach do **not** exist only inside
  encrypted Loro diffs.
- Attachment metadata stays server-indexable so the server can stage uploads,
  enforce permission changes, and collect orphaned blobs.

Document sync therefore spans three adjacent planes:

1. [document plane](../glossary/content.md#document-plane): encrypted
   [Loro updates](../glossary/content.md#loro-update)
2. [attachment plane](../glossary/content.md#attachment-plane):
   [blob stage](../glossary/content.md#blob-stage) plus atomic
   [attachment-binding](../glossary/content.md#attachment-binding) metadata
3. [access plane](../glossary/access.md#access-plane): permissions,
   [key-target](../glossary/keys.md#key-target) envelopes, and key
   [epochs](../glossary/keys.md#epoch)

For the client-side order that drains [container](../glossary/access.md#container)
structure, document creation, blob attachment work, and Loro update sync, see
[client-sync-ordering.md](./client-sync-ordering.md).

The server remains plaintext-blind for document content.

## Contents

- [Wire shape and planes](./loro-e2ee-sync-protocol/protocol-and-planes.md)
  - [Protocol Shape](./loro-e2ee-sync-protocol/protocol-and-planes.md#protocol-shape)
  - [Why This Boundary Matters](./loro-e2ee-sync-protocol/protocol-and-planes.md#why-this-boundary-matters)
  - [Reference Model](./loro-e2ee-sync-protocol/protocol-and-planes.md#reference-model)
- [Attachments and consistency](./loro-e2ee-sync-protocol/attachments-and-consistency.md)
  - [Attachment Semantics](./loro-e2ee-sync-protocol/attachments-and-consistency.md#attachment-semantics)
  - [Loro And Attachments](./loro-e2ee-sync-protocol/attachments-and-consistency.md#loro-and-attachments)
  - [Server Indexing](./loro-e2ee-sync-protocol/attachments-and-consistency.md#server-indexing)
  - [Orphan Blob Detection](./loro-e2ee-sync-protocol/attachments-and-consistency.md#orphan-blob-detection)
  - [Upload / Permission Change Race](./loro-e2ee-sync-protocol/attachments-and-consistency.md#upload--permission-change-race)
  - [Read-After-Write Consistency](./loro-e2ee-sync-protocol/attachments-and-consistency.md#read-after-write-consistency)
