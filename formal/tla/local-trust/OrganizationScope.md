# Organization Scope

[OrganizationScope.tla](./OrganizationScope.tla) models the organization scope
of cached group policies. A group signature proves a principal history, while
the separately signed organization directory binds its
[head](../../../docs/glossary/sync.md#head) to the expected organization. A
cache warm attempt needs both. A historical reference can use the verified
history below that directory head; requiring the reference itself to equal the
newest head
would prevent an honest delayed container from recovering its group key.

| Model action or predicate | Production seam |
| --- | --- |
| `WarmPolicy` | [`commit_warmed_group_policies`](../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_principals.rs), [`save_current_principal_policy_bundle`](../../../packages/core/crates/tearleads-client/src/repos/principals/principal_policy.rs), and [`pin_principal_policy_owner`](../../../packages/core/crates/tearleads-client/src/repos/principals/principal_policy_checkpoints.rs) |
| `DirectoryBindsChain` | [`verify_organization_directory_payload` and `bind_organization_directory_payload`](../../../packages/core/crates/tearleads-engine/src/admin/policy_history_org.rs), [`find_group_head_hash`](../../../packages/core/crates/tearleads-engine/src/admin/rotation/personal_org_rotation_trust.rs), and [`read_group_now`](../../../packages/core/crates/tearleads-engine/src/admin/group_change_reads.rs) |
| `HasScopeProof` | [`read_directory_with_groups`](../../../packages/core/crates/tearleads-engine/src/admin/group_change_reads.rs) and [`load_verified_members_history`](../../../packages/core/crates/tearleads-engine/src/admin/roster_vouching_history.rs) |
| `ChooseParent` | [`verifyContainerAccessManifest`](../../../packages/crypto/src/keying/containerAccess/containerAccess.ts), answered by the Rust core's [current parent check](../../../packages/core/crates/tearleads-core/src/keying/container/grants/path.rs) |
| `AdvanceDirectory` | [`runCommitOrganizationGroupPolicyWorkflow`](../../../packages/api/src/workflows/principals/commitOrganizationGroupPolicy.ts) commits a group successor and the directory that binds it in one transaction |
| `ParentEdgesStayInOrganization` | [`verifyContainerAccessManifest`](../../../packages/crypto/src/keying/containerAccess/containerAccess.ts) |

The bounds include two organizations, a verified two-state chain that may
advance to a third version before the cache attempt, a historical or current
reference, and either organization as a parent. After the advance, a reference
to the old head is history the new directory still covers, so it must stay
cacheable.
The expected organization, served directory organization, and signed group
chain branch vary independently, including a valid foreign directory, a
foreign group under the right directory, and a directory naming the wrong
head. This is a bounded decision-kernel model: signature and directory
authenticity are boundary inputs, not proved by these predicates. TLC explores
cache warming and parent selection in either order. Four negative
controls remove directory identity, directory-head, or parent-scope checks, or
add an invalid current-reference requirement. The expected invariants fail.

Signatures, exact hash comparisons, payload commitments,
[checkpoint](../../../docs/glossary/sync.md#checkpoint) lineage, and transactional
cache persistence are abstracted as verified inputs and checked by runtime
regressions. Missing or concurrently changing directory material is a cache
miss; the model does not promise network availability or semantic currency
against a dishonest server. Cache scope validation does not replace read-time
authorization at the historical membership a manifest cited.
