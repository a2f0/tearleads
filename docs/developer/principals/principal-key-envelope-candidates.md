# Principal key envelope candidates

[Paged principal recovery](./principal-history-recovery.md) stores the current
encrypted [member envelopes](../../glossary/keys.md#member-envelope) with the
policy.

## Engine behavior

A group change opens the current key only. When a container projection cites an
older state of a group and sync holds no key for that state, sync asks the
server for the member envelopes of that state and verifies them before opening
the wrap (only if the user was a member at that state).
