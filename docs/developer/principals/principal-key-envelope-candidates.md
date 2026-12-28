# Principal key envelope candidates

[Paged principal recovery](./principal-history-recovery.md) stores the current
encrypted [member envelopes](../../glossary/keys.md#member-envelope) with the
policy. This page records the retired local candidate-lookup design whose
uncalled Rust helpers were removed (see [functions that nothing
calls](../audits/engine-uncalled-functions.md#settled-and-removed)).

## Current engine behavior

A group change opens the current key only. When a container projection cites an
older state of a group and sync holds no key for that state, sync asks the
server for the member envelopes of that state and verifies them before opening
the wrap (only if the user was a member at that state).

## Retired local lookup design (historical)

In the earlier TypeScript client, [container
key](../../glossary/keys.md#container-kek) unwrapping could query stored
envelopes without materializing a full [policy
history](../../glossary/principals.md#principal-policy-state). That local lookup
selected requested principal-key fingerprints from current bundles, retained
bundles, completed prefixes and stages, and the `principal_key_envelope_archive`
table, taking at most one candidate per source and fingerprint in source order
via fingerprint expression indexes (see
[cache retention](principal-history-cache.md)).

Those rows were treated strictly as untrusted encrypted key candidates, never as
authorization evidence: a claimed fingerprint did not establish validity until
the unwrapped private key opened the recipient wrap, and container projection
verification still checked signed policy authority, KEK material identity, and
the signed wrapping public key without advancing any
[checkpoint](../../glossary/sync.md#checkpoint). The lookup ignored
`previous_states_json` and malformed JSON/envelope objects while the
[principal-history verifier](../../principals/principal-history-pages.md)
independently authenticated saved prefixes and current artifacts.
