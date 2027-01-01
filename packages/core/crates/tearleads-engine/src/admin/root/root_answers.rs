//! The forms of all answers of `/root`. Fields that are not listed are not checked.

use super::org_usage::parse_organization_data_usage;
use super::pending_blobs::parse_pending_blob_deletions_page;
#[cfg(feature = "billing")]
use super::root_billing_answers::{
    BILLING_DETAIL, BILLING_EVENT, BILLING_STATUS, BILLING_SUMMARY, SEAT_SYNC, STRIPE,
    TRIAL_EXPIRY, TRIALS_ENDING,
};
use super::root_wire::Field::{
    Count, Digest, Flag, Integer, List, Name, Names, Numbers, One, OptCount, OptDigest, OptName,
    OptOne, OptText, Text, Word,
};
use super::root_wire::Shape::{self, Both, Object, Read};

static ROSTER: Shape = Object(
    "root_roster",
    &[
        (
            "status",
            Word("root roster status", &["active", "disabled"]),
        ),
        ("holdsSeat", Flag),
        ("joinedAt", Text),
        ("disabledAt", OptText),
        ("syncPausedAt", OptText),
    ],
);

static IDENTITY: Shape = Object(
    "root_identity",
    &[
        ("userId", Name),
        ("defaultOrganizationId", Name),
        ("signingKeyFingerprint", Digest),
        ("isRoot", Flag),
        ("createdAt", Text),
        ("lastActiveAt", OptText),
        ("registrationSourceIpAddress", OptText),
        ("suspendedAt", OptText),
        ("deletedAt", OptText),
    ],
);

pub(super) static IDENTITY_SUSPENSION: Shape =
    Object("root_identity_suspension", &[("identity", One(&IDENTITY))]);

pub(super) static IDENTITIES: Shape = Object(
    "root_identities",
    &[("identities", List(&IDENTITY)), ("nextCursor", OptText)],
);

static SESSION: Shape = Object(
    "root_identity_session",
    &[
        ("id", Digest),
        ("createdAt", Text),
        ("lastActiveAt", Text),
        ("ipAddresses", Names),
        ("lastActiveIp", OptName),
        ("signingKeyFingerprint", Text),
    ],
);

static DEVICE_CHAIN: Shape = Object(
    "root_identity_device_chain",
    &[
        ("activeDeviceCount", Count),
        ("removedDeviceCount", Count),
        ("byteLength", Count),
        ("headStoredAt", Text),
        ("keyEpoch", Count),
        ("length", Count),
    ],
);

pub(super) static IDENTITY_DETAIL: Shape = Object(
    "root_identity_detail",
    &[
        ("identity", One(&IDENTITY)),
        ("deviceChain", OptOne(&DEVICE_CHAIN)),
        ("sessions", List(&SESSION)),
    ],
);

static IDENTITY_ORGANIZATION: Shape = Object(
    "root_identity_org",
    &[
        ("organizationId", Name),
        ("createdAt", Text),
        ("isDefaultOrganization", Flag),
        ("roster", One(&ROSTER)),
        #[cfg(feature = "billing")]
        ("billing", OptOne(&BILLING_SUMMARY)),
    ],
);

pub(super) static IDENTITY_ORGANIZATIONS: Shape = Object(
    "root_identity_orgs",
    &[("organizations", List(&IDENTITY_ORGANIZATION))],
);

static ORGANIZATION: Shape = Object(
    "root_org_summary",
    &[
        ("organizationId", Name),
        ("createdAt", Text),
        #[cfg(feature = "billing")]
        ("billingStatus", BILLING_STATUS),
    ],
);

pub(super) static ORGANIZATIONS: Shape = Object(
    "root_organizations",
    &[
        ("organizations", List(&ORGANIZATION)),
        ("nextCursor", OptText),
    ],
);

static OVERVIEW: Shape = Object(
    "root_org_overview",
    &[
        ("adminGroupId", Name),
        ("memberGroupId", Name),
        ("activeMemberCount", Count),
        ("disabledMemberCount", Count),
        ("syncPausedMemberCount", Count),
        ("openSeatAssignmentCount", Count),
    ],
);

pub(super) static ORGANIZATION_DETAIL: Shape = Object(
    "root_org_detail",
    &[
        ("organization", One(&ORGANIZATION)),
        ("overview", One(&OVERVIEW)),
        #[cfg(feature = "billing")]
        ("billing", OptOne(&BILLING_DETAIL)),
        #[cfg(feature = "billing")]
        ("stripe", OptOne(&STRIPE)),
        #[cfg(feature = "billing")]
        ("history", List(&BILLING_EVENT)),
    ],
);

static ORGANIZATION_IDENTITY: Shape = Object(
    "root_org_identity",
    &[("identity", One(&IDENTITY)), ("roster", One(&ROSTER))],
);

pub(super) static ORGANIZATION_IDENTITIES: Shape = Object(
    "root_org_identities",
    &[
        ("identities", List(&ORGANIZATION_IDENTITY)),
        ("nextCursor", OptText),
    ],
);

pub(super) static DATA_USAGE: Shape = Read(|value| parse_organization_data_usage(value).map(drop));

static DATA_USAGE_ROW: Shape = Object(
    "root_data_usage_report.item",
    &[
        ("organization", One(&ORGANIZATION)),
        ("dataUsage", One(&DATA_USAGE)),
    ],
);

pub(super) static DATA_USAGE_REPORT: Shape = Object(
    "root_data_usage_report",
    &[
        ("organizations", List(&DATA_USAGE_ROW)),
        ("nextCursor", OptText),
    ],
);

pub(super) static PENDING_BLOB_DELETIONS: Shape =
    Read(|value| parse_pending_blob_deletions_page(value).map(drop));

static AUDIT_EVENT: Shape = Object(
    "root_audit_event",
    &[
        ("id", Name),
        ("action", Name),
        ("actorUserId", OptName),
        ("actorSigningKeyFingerprint", OptDigest),
        ("filter", OptText),
        ("occurredAt", Text),
        ("sourceIpAddress", OptText),
        ("targetOrganizationId", OptName),
        ("targetUserId", OptName),
    ],
);

pub(super) static AUDIT_EVENTS: Shape = Object(
    "root_audit_events",
    &[
        ("events", List(&AUDIT_EVENT)),
        ("nextCursor", OptText),
        ("operatorOrganizationId", OptName),
    ],
);

static PURGES: Shape = Object("purges", &[("rows", List(&PURGE)), ("truncated", Flag)]);

static PURGE: Shape = Object(
    "purges.row",
    &[
        ("organizationId", Name),
        (
            "status",
            Word("purge issue status", &["disabled", "deleting"]),
        ),
        ("purgeAfter", OptText),
        ("purgeStartedAt", OptText),
    ],
);

static PURGES_DUE: Shape = Object(
    "purgesDue",
    &[("rows", List(&PURGE_DUE)), ("truncated", Flag)],
);

static PURGE_DUE: Shape = Object(
    "purgesDue.row",
    &[
        ("organizationId", Name),
        ("disabledAt", OptText),
        ("purgeAfter", Text),
    ],
);

static DOCUMENT_UPDATE_COUNTS: Shape = Object(
    "documentUpdateCounts",
    &[
        ("triggerPresent", Flag),
        ("rows", List(&DOCUMENT_UPDATE_COUNT)),
        ("truncated", Flag),
    ],
);

static DOCUMENT_UPDATE_COUNT: Shape = Object(
    "documentUpdateCounts.row",
    &[
        ("documentId", Name),
        ("storedCount", Integer),
        ("actualCount", Count),
    ],
);

pub(super) static OPS_HEALTH: Shape = Object(
    "root_ops_health",
    &[
        ("generatedAt", Text),
        #[cfg(feature = "billing")]
        ("seatSync", One(&SEAT_SYNC)),
        #[cfg(feature = "billing")]
        ("trialExpiry", One(&TRIAL_EXPIRY)),
        ("purges", One(&PURGES)),
        #[cfg(feature = "billing")]
        ("trialsEnding", One(&TRIALS_ENDING)),
        ("purgesDue", One(&PURGES_DUE)),
        ("documentUpdateCounts", One(&DOCUMENT_UPDATE_COUNTS)),
    ],
);

static JOB_SCHEDULE: Shape = Object(
    "root_job.schedule",
    &[
        ("cron", Name),
        ("description", Text),
        ("timezone", Word("job schedule timezone", &["UTC"])),
        ("nextRunAt", OptText),
        ("previousRunAt", OptText),
    ],
);

static JOB_STEP: Shape = Object(
    "root_job.step",
    &[("name", Name), ("label", Name), ("description", Text)],
);

const JOB_HEALTH: &[&str] = &["healthy", "running", "failing", "late", "neverRun"];

static JOB: Shape = Object(
    "root_job",
    &[
        ("id", Name),
        ("name", Name),
        ("description", Text),
        ("schedule", One(&JOB_SCHEDULE)),
        ("steps", List(&JOB_STEP)),
        ("health", Word("job health", JOB_HEALTH)),
        ("lastRun", OptOne(&JOB_RUN)),
        ("lastSucceededAt", OptText),
        ("lastFailedAt", OptText),
    ],
);

pub(super) static JOBS: Shape = Object("root_jobs", &[("generatedAt", Text), ("jobs", List(&JOB))]);

const JOB_RUN_STATUSES: &[&str] = &["running", "succeeded", "failed", "abandoned"];

static JOB_RUN: Shape = Object(
    "root_job_run_summary",
    &[
        ("id", Name),
        ("jobId", Name),
        ("status", Word("job run status", JOB_RUN_STATUSES)),
        ("scheduledAt", Text),
        ("startedAt", Text),
        ("finishedAt", OptText),
        ("durationMs", OptCount),
        ("failedSteps", Names),
        ("error", OptText),
    ],
);

pub(super) static JOB_RUNS: Shape = Object(
    "root_job_runs",
    &[("runs", List(&JOB_RUN)), ("nextCursor", OptText)],
);

static JOB_RUN_STEP: Shape = Object(
    "root_job_run_step",
    &[
        ("name", Name),
        ("label", Name),
        ("status", Word("job step status", &["succeeded", "failed"])),
        ("startedAt", Text),
        ("durationMs", Count),
        ("counts", Numbers),
        ("failedItems", Count),
        ("error", OptOne(&JOB_RUN_STEP_ERROR)),
    ],
);

static JOB_RUN_STEP_ERROR: Shape = Object(
    "root_job_run_step.error",
    &[("name", Text), ("message", Text)],
);

const OUTPUT_LEVELS: &[&str] = &["debug", "error", "info", "log", "warn"];

static OUTPUT_LINE: Shape = Object(
    "root_job_run_output_line",
    &[
        ("at", Text),
        ("level", Word("job output level", OUTPUT_LEVELS)),
        ("step", OptText),
        ("text", Text),
    ],
);

static OUTPUT: Shape = Object(
    "root_job_run_detail.output",
    &[("lines", List(&OUTPUT_LINE)), ("omittedLines", Count)],
);

pub(super) static JOB_RUN_DETAIL: Shape = Both(
    &Object(
        "root_job_run_detail",
        &[("steps", List(&JOB_RUN_STEP)), ("output", One(&OUTPUT))],
    ),
    &JOB_RUN,
);
