# Principal key envelope candidates

[Paged principal recovery](./principal-history-recovery.md) stores the current
encrypted [member envelopes](../../glossary/keys.md#member-envelope) with the
policy. This page records the legacy local lookup design over stored envelopes
whose unused Rust helpers were removed (see [functions that nothing
calls](../audits/engine-uncalled-functions.md#settled-and-removed)). A group
change opens the current key only. If a projection cites an older state of a
group, and sync holds no key for that state, it asks the server for the member
envelopes of that state. It does so only if the user was a member then.

[Container key](../../glossary/keys.md#container-kek) unwrapping can use the stored
envelopes without materializing a full [policy
history](../../glossary/principals.md#principal-policy-state). The local lookup
selects only the requested principal-key fingerprints from current bundles,
retained bundles, completed prefixes and stages, and the encrypted envelope
archive. It selects at most one candidate per source and fingerprint and removes
duplicate encoded candidates. SQLite indexes cover the fingerprint and
newest-candidate ordering, and one statement per fingerprint reads every source:
a `UNION ALL` arm for each, tagged so the candidates keep their source order.
The archive preserves distinct key [epochs](../../glossary/keys.md#epoch); see
[cache retention](principal-history-cache.md).

These are untrusted encrypted key candidates, not authorization evidence. A
claimed fingerprint does not establish that a candidate private key is valid:
that key must actually open the requested recipient wrap. Container projection
verification independently checks signed policy authority, the KEK material
identity, and the signed wrapping public key. This lookup never creates a
verified policy, advances a [checkpoint](../../glossary/sync.md#checkpoint), or
accepts a prefix as a trust anchor.

The lookup does not read `previous_states_json` or return policy histories.
Malformed JSON is excluded by the fingerprint index expression; malformed
envelope objects are ignored. The [principal-history
verifier](../../principals/principal-history-pages.md) still authenticates its
saved prefix and current artifacts when recovering policy authority.

The regression uses a substituted candidate whose metadata claims the requested
fingerprint but whose member envelope holds a different private key. It cannot
open the object wrap. The correct paged candidate can, including on a fresh SDK
database during the real HTTP cold-decryption diagnostic.
