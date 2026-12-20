# Device-first document links

Explorer creates [document links](../../sync/document-link-and-sync-protocol.md)
through the SDK's `linkDocumentToContainer`. The operation needs a local
database and a synced document identity; it does not wait for authentication,
signing keys, a server write, or a refresh.

The SDK commits the document summary, link projection, and structural intent in
one transaction. It then publishes a placement change and schedules background
sync. A failed local commit publishes nothing. The preferred
[container](../../glossary/access.md#container) and
[content key](../../glossary/keys.md#content-key) epoch stay unchanged.

Additional link targets live in `document_intent_link_targets`, keyed by the
revision of the document's placement intent in `local_intents`. Sharing that
revision gives additions the same protections as moves: stale discovery cannot
replace pending placement, and an older response cannot settle a newer action.
An explicit `document.link` discriminator distinguishes additive edits from
coalesced round-trip moves. Multiple additions coalesce. Ordinary moves retain
them. On replace moves (`replace_linked_containers = 1`, such as moving to
Trash), the Rust engine (`relink_document` in
[`packages/core`](../../../packages/core/)) preserves prior server-accepted
`unlink` rows and records retained server-accepted containers as `keep` so
local access derivation stays anchored to server-accepted links until
settlement
([`TLP-03-R15`](../../protocol-specification/tlp-03-container-access.md#root-membership-access-propagation-and-idsonly-discovery-tlp-03-r15)).
Unlink records a removal under a new revision. A partially successful replay
cannot resurrect the removed link. Replay reads the parent and its targets in
one serialized transaction.

A queued addition or removal that the user takes back is never just dropped,
because a request whose answer was lost may have been accepted. Each target says
what is known of the server and what the user wants:

| | Wanted | Not wanted |
| --- | --- | --- |
| **Not known to be on the server** | `link` | `undo` |
| **Known to be on the server** | `keep` | `unlink` |

Taking an addition back turns `link` into `undo`, and taking a removal back turns
`unlink` into `keep`. Replay settles both from a fresh read of the document's
head. It sends a request only if the head differs from what the user wants, so a
document moved into a shared folder and back while offline is never shared. Only
`keep` and `unlink` count for local access.

"Cancel" sends nothing at all. The document is shown where it was, the intent
stays queued with the hold `cancelled`, and one fresh read then shows the
document in the folders that its head names. If that read is refused, the intent
stays visible, and "Cancel" asks once more. Folder moves follow the same two
rules: a move back is queued like any other, with its source still the last
parent that the server is known to have accepted.

Replay uses current, verified [writer
projections](../../glossary/sync.md#writer-projection) to submit signed link
mutations. It adds only explicitly queued targets, preserves unrelated remote
links, and does not restore a preferred link removed by a peer. Additions do not
[rotate](../../glossary/keys.md#rotate) the content key; queued removals rotate
the content key with a signed predecessor bridge and sealed DEK keyring
([document rekey and write history](../../sync/document-rekey-and-audit-history.md)).
Network failures leave the durable intent available for retry. Permission
denials and vanished containers use the
[structural queue's recovery policy](../../sync/edge-cases.md).
Successful settlement clears the parent intent and its targets atomically with
the verified document state.

Document deletion and scoped remote reset remove the associated targets.
Container reassignment retargets pending additions. Container deletion or
revoked access prunes obsolete additions and rehomes the preferred container to
a surviving link. Queued removals remain until the [signed document
manifest](../../glossary/access.md#document-link-set-manifest) proves them
absent. Both paths change the revision so an in-flight response cannot overwrite
recovery. Intents without surviving work are removed; those without a surviving
destination remain unavailable until a new local action retargets them.

Container listings discover document ids; their placement and link arrays do not
establish authority. Before inserting a discovered document or replacing its
link rows, the SDK loads and verifies its signed
[head](../../glossary/sync.md#head), uses that head's links and manifest hash,
and requires an epoch at least as recent as both the listing and local state.
Unavailable evidence is retained per document for a later retry, allowing the
listing watermark and verified siblings to advance. A signed head that no longer
links any of the listed lanes discards that stale listing item when its hash
matches the listing or its epoch is strictly newer. A different same-epoch head
may lag a link addition, so the candidate remains pending until the named head
arrives. A [verified terminal purge](../../sync/document-purge-verification.md)
can also settle an unapplied candidate. Later lane listing tombstones discard
pending hints for that placement, without touching local placement rows; those
still require signed removal evidence. Pending local moves keep their
transaction guards.

Listing tombstones likewise remove a placement only when a verified head omits
it. A head that still links it keeps the placement visible and retains a
backed-off retry, since even an uncached signed head can lag the listing. An
unrefuted tombstone keeps the placement hidden without deleting it while
evidence is unavailable. If every placement is hidden, the document remains
available through orphan recovery. The local tombstone-hold row records
whether a pending tombstone hides its placement.

[Principal policy](../../glossary/principals.md#principal-policy-state) reads
needed for verification return the same 403 body for an unknown principal and an
unreadable one. Candidate container references are only search hints: an
anchored candidate never suppresses the bounded descendant scan, and a verified
[readable path](../../glossary/access.md#authorizing-container-path) must
justify the policy read. Stale-policy mutation replies carry at most 16 compact
readable principal heads (`principalHeads`). Container creation accepts
successive repair pages, with a maximum of 16 rounds and no retry for an
identical page.

Listing discovery retains candidates durably before advancing watermarks. A
durable local request sequence orders overlapping listings; untrusted server
epochs cannot prevent a newer request from replacing a poisoned candidate. Each
pass verifies at most 32 candidates with four concurrent head loads. A cold
first sync needs one writer-projection GET per distinct document and roughly one
reconciliation pass per 32 candidate rows; each extra pass repeats the listing
and delta reconciliation. Explicit discovery calls run one bounded pass; later
calls or background reconciliation resume the durable remainder. Signed heads
are cached by document id and exact manifest hash. Reuse also requires an exact
match with the durable document verification
[checkpoint](../../glossary/sync.md#checkpoint); a head verified by another path
cannot be rolled back through this cache.
[Organization](../../glossary/principals.md#organization) provisioning
(registration and additional organizations) seeds this cache with the epoch-1
heads of the roster and organization profile documents. The client signed those
heads; the provisioning response must acknowledge each exactly, and the same
transaction pins them as the documents' verification checkpoints, so the first
discovery of a seeded document needs no writer-projection GET. Unavailable
candidates retry independently with the tombstone backoff (fifteen minutes,
doubling to thirty-two hours); verified siblings and tombstones settle
immediately. Pending candidates are acknowledged only after local apply, and a
newer candidate cannot be removed by an older attempt's acknowledgement. The
[background reconciler](./device-first/architecture.md#layer-b--reconciliationservice)
publishes each partial result and schedules the next batch or delayed retry,
keeping the open container at active priority and cancelling timers when its
lifecycle stops. A refuted tombstone stays visible during later network failures
while its evidence is retried.

A pending evidence retry is settled for the current reconciliation sweep, so
it does not retain a force request or trigger repeated automatic pulls. A
coded document-not-found reply discards only an unapplied discovery candidate;
it is never signed deletion evidence for an existing placement. Candidate
lanes are grouped by document before verification, and malformed listing
epochs are skipped before persistence. Remote trust reset clears the verified
cache and scoped candidates, and advances a local generation fence so an
earlier request cannot repopulate the cache. Discovery checks cancellation
before placement apply and again before watermark publication, including in
other organizations. These checks are not atomic with the separate placement
and watermark writes; a reset inside those writes can still overlap them.
Request ordinals stay monotone across resets.
