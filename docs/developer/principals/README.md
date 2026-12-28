# Principal Policy Implementation Guides

SDK and API implementation details for paged principal-policy recovery, local
caching, directory bindings, and current-policy consumers. For the protocol
design, start with [principals and policy history](../../principals/README.md)
and [keying design](../../keying-design.md).

## Recovery and storage

- [Durable principal-history recovery](principal-history-recovery.md): how the
  engine reads, checks and saves a signed history, and when it uses a saved one
  again.
- [Principal-history cache retention](principal-history-cache.md): what is kept
  of saved histories, and what is removed.
- [Principal key envelope candidates](principal-key-envelope-candidates.md):
  how sync fetches older member envelopes on demand, and the retired local
  lookup design.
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
