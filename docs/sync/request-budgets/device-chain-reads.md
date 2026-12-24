# Device chain reads

A design decision of the [request budgets](../request-budgets.md#design-decisions),
kept apart for that document's size.

An enrolled install's sign-in reads nothing about its device chain while the
head `POST /auth/verify` reports is its checkpoint. An install that is not
enrolled and signs in with the root keys needs the whole chain, to extend it,
and the head's key envelopes, to recover the key epochs, before it can commit
the state that adds it. It sends `GET /auth/device-states/:userId` and
`GET /auth/device-state/keys` together, so a new device's sign-in is five
requests in four round trips: challenge, verify, the two reads, and
`PUT /auth/device-state`. The envelopes are judged only after the chain is
verified, and a head that moved between the two answers reads both again
([`device_enrollment.rs`](../../../packages/core/crates/tearleads-engine/src/auth/device_enrollment.rs)).
Historical cold-pull measurements (`perf:hydration`, retired with the legacy
TypeScript SDK runtime under `#3840`) counted these round trips as serial
requests.

The first time a process needs a user's chain it reads the server, and so
does every `refresh`. What that read costs depends on what the device holds.
A database that has verified the chain before keeps it
[beside its checkpoint](../../developer/client-sdk/trusted-user-identity.md#stored-device-chains),
so the read asks for the links after the stored version: one page with no
links (about 160 bytes) while the head is unchanged, and only the new links
when it moved. A database that has not verified the chain reads all of it,
about 13 KB for each device the chain has enrolled. The request count is the
same either way; the saving is in bytes and in signatures verified. The
session's own readers of the user's chain (a moved head at sign-in, device
management, pairing, and the key self-refresh) still read from genesis.

An install also reads the chains of the people whom a folder names,
[before it writes there](./questions-before-a-write.md).
