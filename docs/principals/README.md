# Principals and Policy History

Design references for registration bootstrap, organization memberships,
principal-policy history verification, and historical policy evidence. For
overview material, start with [keying design](../keying-design.md),
[identity and policy](../protocol-specification/tlp-02-identity-and-policy.md),
and the [principals glossary](../glossary/principals.md).

## Onboarding and memberships

- [Keying onboarding](container-dek-onboarding.md): single-request registration
  bootstrap for identity, reserved groups, organization policy, and root
  container keys.
- [Organization memberships](organization-memberships.md): membership
  derivation from signed principal policy and roster state.

## Principal policy history and evidence

- [Principal-history acceptance](principal-history-acceptance.md): unbounded
  principal history with bounded request and verification cost.
- [Incremental principal-policy verification](principal-history-pages.md): paged
  crypto verification and durable API verified progress.
- [Principal-policy history transport](principal-history-transport.md): HTTP
  paging, preparation responses, and cursor bounds.
- [Historical policy evidence](projection-policy-evidence.md): `policyEvidence`
  requirements in container and document
  [writer projections](../glossary/sync.md#writer-projection).

## Related references

- [Principal-policy implementation guides](../developer/principals/README.md):
  durable recovery, caches, candidate envelopes, directory bindings, and
  current-policy consumers.
- [Durable user identity trust](../developer/client-sdk/trusted-user-identity.md)
- [Organization read-model sync](../sync/organization-read-model-sync.md)
- [Formal container-keying models](../../formal/README.md)
