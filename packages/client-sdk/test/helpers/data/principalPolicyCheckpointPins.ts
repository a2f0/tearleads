/**
 * Raw-SQL form of `pinPrincipalPolicyCheckpoint`, bound as (principal_type,
 * principal_id, version, state_hash, updated_at[, owner]): it keeps a recorded
 * owner, then uses the bound one, and an organization owns itself.
 */
export const PIN_PRINCIPAL_POLICY_CHECKPOINT_SQL = `INSERT INTO principal_policy_checkpoints
  (principal_type, principal_id, organization_id, version, state_hash, updated_at)
VALUES (?1, ?2, COALESCE(
  (SELECT organization_id FROM principal_policy_checkpoints
    WHERE principal_type = ?1 AND principal_id = ?2),
  ?6,
  CASE WHEN ?1 = 'organization' THEN ?2 END
), ?3, ?4, ?5)
ON CONFLICT (principal_type, principal_id) DO UPDATE SET
  version = excluded.version,
  state_hash = excluded.state_hash,
  updated_at = excluded.updated_at`;
