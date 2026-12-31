#!/usr/bin/env sh

set -eu

fail() {
  echo "Error: $*" >&2
  exit 1
}

unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS
REPO_ROOT=$(CDPATH='' cd -P -- "$(dirname -- "$0")/../.." && pwd -P) ||
  fail "The Postgres concurrency lane must run inside a Git repository."

cd "$REPO_ROOT"

[ "${API_DATABASE:-postgres}" = "postgres" ] ||
  fail "API_DATABASE must be postgres for the concurrency lane."
API_DATABASE=postgres
export API_DATABASE

# The workerd tests run the API inside workerd, where the opt-in ML-DSA stand-in
# cannot reach, so its real signatures would reject the test process's. This
# lane always signs for real.
unset TEARLEADS_TEST_FAST_SIGNATURES

# Never write into a development database by default: when no explicit target
# is configured, aim at a dedicated local database and create it when
# possible. A full URL is required — bun test sets NODE_ENV=test, where the
# adapter accepts only DATABASE_URL or the complete POSTGRES_* set — so the
# default is only injected when neither a URL nor any discrete POSTGRES_*
# setting is present.
if [ -z "${DATABASE_URL:-}${POSTGRES_URL:-}${POSTGRES_HOST:-}${POSTGRES_PORT:-}${POSTGRES_USER:-}${POSTGRES_PASSWORD:-}${POSTGRES_DATABASE:-}" ]; then
  DATABASE_URL=postgres://localhost:5432/tearleads_concurrency_test
  export DATABASE_URL
  if command -v createdb >/dev/null 2>&1; then
    # Pin createdb to the same local server as the injected URL — bare createdb
    # follows inherited libpq PG* variables and could target a remote server.
    createdb -h localhost -p 5432 tearleads_concurrency_test 2>/dev/null || true
  fi
fi

# The compiled operations CLI migrates a real server, which only this lane has;
# it creates and drops its own database.
(cd packages/api-cli && bun test src/compiledMigrations.test.ts)
# Two migrators serialize on the migration advisory lock.
(cd packages/api-shared && bun test src/adapters/migrationLock.pg.test.ts \
  src/adapters/databaseReadConsistency.pg.test.ts \
  src/adapters/primaryOnlyRequestScope.pg.test.ts)

# Workspace packages must already be built (bun run build:packages); the lane
# itself only runs the multi-connection concurrency tests.
cd packages/api
exec bun test \
  src/routes/documents/primary/primaryOnlyConsistency.pg.test.ts \
  src/routes/documents/primary/primaryOnlySync.pg.test.ts \
  src/routes/documents/primary/primaryOnlySeeds.pg.test.ts \
  src/routes/documents/primary/primaryOnlyBlobSync.pg.test.ts \
  src/routes/documents/primary/primaryOnlyPagination.pg.test.ts \
  src/routes/documents/primary/primaryOnlyReaders.pg.test.ts \
  src/routes/documents/primary/primaryOnlyFallback.pg.test.ts \
  src/worker/workerRuntime.pg.test.ts \
  src/worker/workerRuntime.interest.pg.test.ts \
  src/worker/workerRuntime.hibernation.pg.test.ts \
  src/worker/workerRuntime.blobs.pg.test.ts \
  src/routes/auth/accountDeletionConcurrency.pg.test.ts \
  src/routes/auth/userDeviceStateConcurrency.pg.test.ts \
  src/workflows/transparency/provisionActiveLogConcurrency.pg.test.ts \
  src/routes/containers/listing/listingCommitOrder.pg.test.ts \
  src/routes/containers/createConcurrency.pg.test.ts \
  src/routes/containers/reciteConcurrency.pg.test.ts \
  src/routes/containers/rekey/rotationConcurrency.pg.test.ts \
  src/routes/containers/rekey/carriedRekeyStageConcurrency.pg.test.ts \
  src/routes/containers/deleteScopeConcurrency.pg.test.ts \
  src/routes/containers/mutations/mutations.entitlementBoundary.pg.test.ts \
  src/routes/principals/policyCommitEnrollmentConcurrency.pg.test.ts \
  src/routes/principals/principalHistoryProcessRecovery.test.ts \
  src/routes/documents/accessMutationConcurrency.pg.test.ts \
  src/routes/documents/deleteCreateConcurrency.pg.test.ts \
  src/routes/documents/links/linkBlobRewrapConcurrency.pg.test.ts \
  src/routes/documents/links/linkDeleteConcurrency.pg.test.ts \
  src/routes/documents/heads/lockedHeadConcurrency.pg.test.ts \
  src/routes/documents/metadataDeleteCreateConcurrency.pg.test.ts \
  src/routes/documents/deletedContainerReferences.test.ts \
  src/routes/documents/sync/grantSyncConcurrency.pg.test.ts \
  src/routes/documents/sync/groupRotationSyncConcurrency.pg.test.ts \
  src/routes/documents/sync/lostAcknowledgmentConcurrency.pg.test.ts \
  src/routes/documents/purge/purgeSyncConcurrency.pg.test.ts \
  src/routes/documents/links/unlinkSyncConcurrency.pg.test.ts \
  src/routes/documents/sync/syncPaginationConcurrency.pg.test.ts \
  src/routes/documents/sync/queryDocumentPullsConcurrency.pg.test.ts \
  src/routes/documents/sync/syncProcessedThroughRace.pg.test.ts \
  src/routes/documents/sync/syncProcessedThrough.test.ts \
  src/routes/documents/sync/syncPagination.test.ts \
  src/routes/documents/sync/syncMinLsnGuards.test.ts \
  src/routes/documents/sync/syncConcurrency.pg.test.ts \
  src/services/blobs/bindDocumentSyncLockOrder.pg.test.ts \
  src/services/blobs/bindDocumentVersionRace.pg.test.ts \
  src/services/blobs/multipartStageCleanup.pg.test.ts \
  src/services/blobs/pendingDeletions.pg.test.ts \
  src/services/blobs/stageOrganizationLock.pg.test.ts \
  src/services/blobs/stageOrganizationFailure.pg.test.ts \
  src/services/billing/organizationPurgeStages.test.ts \
  src/workflows/billing/purge/organizationPurgePrincipalLock.pg.test.ts \
  src/workflows/billing/purge/organizationPurgeProgressLockOrder.pg.test.ts \
  src/workflows/billing/purge/purgedRootReservationRace.pg.test.ts \
  src/workflows/blobs/gc/reclaimBlobChunk.test.ts \
  src/workflows/blobs/gc/reclaimDereferencedBlobs.test.ts \
  src/workflows/blobs/gc/reclaimDereferencedBlobs.pg.test.ts \
  src/workflows/blobs/gc/reclaimDereferencedBlobsBindRace.pg.test.ts \
  src/workflows/blobs/gc/reclaimDereferencedBlobsPurgeRace.pg.test.ts \
  src/workflows/blobs/gc/pendingBlobObjectDeletion.test.ts \
  src/workflows/blobs/mutations/authorization.test.ts \
  src/workflows/blobs/mutations/authorizationAncestors.pg.test.ts \
  src/workflows/blobs/mutations/authorizationMissingHead.pg.test.ts \
  src/workflows/blobs/mutations/blobOwnershipCreationRace.pg.test.ts \
  src/workflows/blobs/mutations/blobOwnershipStageRace.pg.test.ts \
  src/workflows/blobs/mutations/blobMutationLocks.test.ts \
  src/workflows/blobs/mutations/finalizeAttachmentMutation.pg.test.ts \
  src/workflows/blobs/mutations/persistenceTimestamp.pg.test.ts \
  src/workflows/documents/mutations/documentLifecycleRace.pg.test.ts \
  src/workflows/documents/mutations/purgeDocumentBlobRace.pg.test.ts \
  src/workflows/documents/mutations/syncInlineRekeyCommitConcurrency.pg.test.ts \
  src/routes/organizations/memberKeyEpochHint.pg.test.ts \
  src/workflows/organizations/profiles/organizationProfilePurgeRace.pg.test.ts \
  src/workflows/organizations/profiles/organizationProfileUnlinkRace.pg.test.ts \
  src/workflows/organizations/profiles/rosterProfilePurgeRace.pg.test.ts \
  src/workflows/organizations/profiles/rosterProfileUnlinkRace.pg.test.ts \
  src/workflows/principals/history/principalHistoryConcurrency.pg.test.ts \
  src/workflows/principals/history/principalHistoryPrefetch.test.ts \
  src/workflows/containers/deleteContainerTimestamp.pg.test.ts
