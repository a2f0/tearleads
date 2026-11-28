# Principal Policy Implementation Guides

SDK and API implementation details for paged principal-policy recovery, local
caching, directory bindings, and current-policy consumers. For the protocol
design, start with [principals and policy history](../../principals/README.md)
and [keying design](../../keying-design.md).

## Recovery and storage

- [Durable principal-history recovery](principal-history-recovery.md): paged
  verification and resumable progress for signed principal heads.
- [Principal-history cache retention](principal-history-cache.md): completed
  stage reclamation and retention bounds.
- [Principal key envelope candidates](principal-key-envelope-candidates.md):
  storing and resolving current encrypted member envelopes.
- [Principal directory binding index](principal-directory-bindings.md):
  indexing current organization directory bindings for projection evidence.

## Current-policy consumers and mutations

- [Current principal-policy consumers](current-principal-consumers.md): Org
  Manager hydration, metadata-root verification, and request costs.
- [Authoring from current principal policies](principal-current-mutations.md):
  mutation primitives using verified current artifacts without synthetic
  predecessors.
- [Current policies during container sharing](principal-current-sharing.md):
  paged evidence for duplicate-share and sharing workflows.
- [Principal policy commit outcomes](principal-policy-outcomes.md): recovering
  from lost HTTP responses on policy commits.
