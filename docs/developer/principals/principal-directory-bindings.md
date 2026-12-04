# Principal directory binding index

[Projection evidence](../../principals/projection-policy-evidence.md) reads one
current [organization](../../glossary/principals.md#organization) directory and
the requested group [heads](../../glossary/sync.md#head). A deleted group's last
directory citation comes from the indexed `principal_directory_bindings` table,
so looking up a group does not load every historical organization payload. The
lookup is bounded by the projection's exact organization version, including when
newer directories exist.

The transaction accepting an
[organization policy](../../glossary/principals.md#principal-policy-state) records
the first signed directory citation of each group head. Repeated unchanged
directories do not create another copy. Group deletion retains these public
bindings alongside public group state history. Organization purge removes them.

Rows locate evidence and confer no authority. Reads join the exact scoped
organization state, check its payload hash, parse the signed directory, and
compare the group identity, version, and hash. The normal projection verifier
still authenticates the organization's history and group chains. Missing or
inconsistent rows [fail closed](../../glossary/access.md#fail-closed). This table
is a persistent [projection](../../glossary/sync.md#projection-row) of accepted
policy data, separate from disposable verification caches.

The process memo is keyed by organization head and requested group set, returns
owned copies, and retains at most its 32 MiB budget. Clearing it changes only
read cost.
[Public signed history](../../principals/principal-history-transport.md#public-projection-history)
is delivered through `/principals/history` and verified by
[`recoverProjectionPolicyHistory`](../../../packages/client-sdk/src/workflows/principals/publicHistory/recoverProjectionPolicyHistory.ts);
the index binds its source heads.
