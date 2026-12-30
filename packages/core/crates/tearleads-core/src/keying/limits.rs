//! The limits keying verifiers hold their input to.
//!
//! `@tearleads/validators` and `@tearleads/crypto` own these values: request
//! guards and TypeScript verifiers read them there. Each constant here has the
//! name and the value of the export it mirrors, and a test in
//! `@tearleads/crypto` (`keyingLimits.test.ts`) reads this file and fails if
//! one drifts. Write each as one integer or string literal, so that the test
//! can read it.

// --- `@tearleads/validators/util` ---

/// The length of a SHA-256 digest in lowercase hex.
pub const SHA256_HEX_LENGTH: usize = 64;
/// The length of an ML-DSA-87 public key.
pub const ML_DSA87_PUBLIC_KEY_BYTES: usize = 2592;
/// The length of an ML-DSA-87 signature.
pub const ML_DSA87_SIGNATURE_BYTES: usize = 4627;
/// The length of an ML-KEM-1024 public key.
pub const ML_KEM1024_PUBLIC_KEY_BYTES: usize = 1568;

/// The longest id or signer device name of an access event, in UTF-16 code
/// units.
pub const MAX_ACCESS_EVENT_NAME_LENGTH: usize = 128;
/// The longest writer device name of a write header, in UTF-16 code units.
pub const MAX_WRITE_HEADER_WRITER_DEVICE_ID_LENGTH: usize = 128;

/// The first year a signed timestamp may be dated.
pub const MIN_SIGNED_AT_YEAR: u32 = 1970;
/// The last year a signed timestamp may be dated.
pub const MAX_SIGNED_AT_YEAR: u32 = 9999;
/// How a refusal words what a signed timestamp must be.
pub const SIGNED_AT_CONTRACT: &str =
    "a canonical ISO-8601 UTC timestamp (YYYY-MM-DDTHH:mm:ss.sssZ) dated 1970-9999";

/// The most containers in a root-to-leaf path, both ends included.
pub const MAX_CONTAINER_PATH_LENGTH: u32 = 100;
/// The most authorization paths one document sync may carry.
pub const MAX_DOCUMENT_SYNC_AUTHORIZATION_PATHS: u32 = 64;
/// The most container manifests those paths may cite together.
pub const MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS: u32 = 6400;
/// The most targets one document content-key bundle may wrap for.
pub const MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS: u32 = 64;

/// The last key epoch a document content key may have.
pub const MAX_DOCUMENT_CONTENT_KEY_EPOCH: u32 = 65536;
/// The header of a sealed document content-key keyring.
pub const SEALED_DOCUMENT_CONTENT_KEY_KEYRING_HEADER_BYTES: usize = 8;
/// One entry of a sealed document content-key keyring.
pub const SEALED_DOCUMENT_CONTENT_KEY_KEYRING_ENTRY_BYTES: usize = 64;
/// The AEAD tag of a sealed document content-key keyring.
pub const SEALED_DOCUMENT_CONTENT_KEY_KEYRING_AEAD_OVERHEAD_BYTES: usize = 16;

/// The last key epoch a container may have.
pub const MAX_CONTAINER_KEY_EPOCH: u32 = 65536;
/// The header of a sealed container KEK keyring.
pub const SEALED_CONTAINER_KEK_KEYRING_HEADER_BYTES: usize = 8;
/// One entry of a sealed container KEK keyring.
pub const SEALED_CONTAINER_KEK_KEYRING_ENTRY_BYTES: usize = 64;
/// The AEAD tag of a sealed container KEK keyring.
pub const SEALED_CONTAINER_KEK_KEYRING_AEAD_OVERHEAD_BYTES: usize = 16;
/// The most wraps one container key epoch may hold.
pub const CONTAINER_KEK_WRAPS_PER_EPOCH_LIMIT: u32 = 16;
/// The most carried descendant rekeys one inline rotation request may carry.
pub const MAX_ROTATION_CONTAINER_REKEYS: usize = 256;
/// The most staged carried descendant rekeys one chunk upload may carry.
pub const MAX_STAGED_CARRIED_REKEYS_CHUNK: usize = 64;
/// The most carried descendant rekeys one staged rotation or organization may carry.
pub const MAX_STAGED_CARRIED_REKEYS: usize = 1024;

/// The most manifests a request may declare it holds.
pub const KNOWN_MANIFEST_HINT_LIMIT: u32 = 48;
/// The most organization directory states a request may declare it holds.
pub const KNOWN_DIRECTORY_HINT_LIMIT: u32 = 8;
/// The most principal policy states one history page serves.
pub const PRINCIPAL_POLICY_HISTORY_PAGE_LIMIT: u32 = 32;

/// The suite of a signed user device state.
pub const USER_DEVICE_STATE_SUITE: &str = "tearleads.user-device-state.ml-dsa87-ml-kem1024.v1";
/// The suite a user keyring is sealed under.
pub const USER_KEYRING_SEAL_SUITE: &str = "tearleads.user-keyring.aes-256-gcm.v1";
/// The most states one user device chain may hold.
pub const MAX_USER_DEVICE_STATE_VERSION: u32 = 8192;
/// The most devices one user may ever have had.
pub const MAX_USER_LIFETIME_DEVICES: u32 = 1024;
/// The most devices one user may have active at once.
pub const MAX_USER_DEVICES: u32 = 32;
/// The last key epoch a user may have.
pub const MAX_USER_KEY_EPOCH: u32 = 4096;
/// The last state version a device, and not the root key, may sign.
pub const MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION: u32 = 7168;
/// The most lifetime devices a device-signed state may reach.
pub const MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES: u32 = 896;
/// The last key epoch a device-signed state may open.
pub const MAX_DEVICE_SIGNED_USER_KEY_EPOCH: u32 = 3584;
/// The length of a user key epoch's secret.
pub const USER_KEY_EPOCH_SECRET_BYTES: usize = 32;
/// The header of a sealed user keyring.
pub const SEALED_USER_KEYRING_HEADER_BYTES: usize = 8;
/// One entry of a sealed user keyring.
pub const SEALED_USER_KEYRING_ENTRY_BYTES: usize = 64;
/// The AEAD tag of a sealed user keyring.
pub const SEALED_USER_KEYRING_AEAD_OVERHEAD_BYTES: usize = 16;
/// The longest device label before sealing, in UTF-8 bytes.
pub const MAX_USER_DEVICE_LABEL_BYTES: usize = 128;
/// What sealing adds to a device label or descriptor: nonce and AEAD tag.
pub const SEALED_USER_DEVICE_FIELD_OVERHEAD_BYTES: usize = 28;
/// The longest device descriptor before sealing, in UTF-8 bytes.
pub const MAX_USER_DEVICE_DESCRIPTOR_BYTES: usize = 128;
/// The longest operating system name of a device descriptor, in UTF-8 bytes.
pub const MAX_USER_DEVICE_DESCRIPTOR_OS_BYTES: usize = 64;
/// The most states one page of a user device chain serves.
pub const USER_DEVICE_CHAIN_PAGE_LIMIT: u32 = 64;

// --- `@tearleads/validators/response` ---

/// The most refused peers one `document_sync_peer_owned` or
/// `document_sync_dependency_uncommitted` body names.
pub const MAX_DOCUMENT_PEER_FRONTIERS: usize = 64;

// --- `@tearleads/crypto` (`keying/core/artifactJson.ts`) ---

/// The longest one artifact may be, in UTF-16 code units: its JSON text and
/// what its notes carry. The adapter refuses a longer one before it crosses.
pub const MAX_KEYING_ARTIFACT_JSON_LENGTH: usize = 524_288;
/// The most values (scalars, arrays, objects) one artifact may hold. The
/// adapter refuses more before they cross.
pub const MAX_KEYING_ARTIFACT_VALUES: usize = 32_768;
/// The most notes one artifact may carry.
pub const MAX_KEYING_ARTIFACT_NOTES: usize = 64;

// --- `@tearleads/crypto` (`keying/principalPolicyHistory`) ---

/// The most entries one page of a principal's policy history holds.
pub const PRINCIPAL_HISTORY_PAGE_ENTRY_LIMIT: usize = 128;

// --- derived here ---

/// The longest one artifact may be in bytes, its JSON text and what its notes
/// carry together: a UTF-16 code unit is at most three bytes of UTF-8.
pub const MAX_KEYING_ARTIFACT_JSON_BYTES: usize = MAX_KEYING_ARTIFACT_JSON_LENGTH * 3;
