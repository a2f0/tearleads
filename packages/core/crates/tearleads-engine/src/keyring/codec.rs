//! Manifest v1 (`tearleads.local-keyring.manifest`) and wrapped secret v1
//! (`tearleads.wrapped-local-secret`) validation and JSON codecs.

use serde_json::{Map, Value};
use tearleads_client::ports::{
    LocalKeyringManifest, LocalKeyringScope, LocalSecretContext, WrappedLocalSecretEnvelope,
};

use super::{
    KeyringError, LOCAL_KEYRING_MANIFEST_FORMAT, LOCAL_KEYRING_WIRE_VERSION, PURPOSE_ACCOUNT_ROOT,
    WRAPPED_LOCAL_SECRET_FORMAT, assert_non_empty_str, canonical_secret_context,
    context_json_value, local_secret_context, normalize_scope, scope_json_value,
};

fn read_object<'a>(value: &'a Value, label: &str) -> Result<&'a Map<String, Value>, KeyringError> {
    value
        .as_object()
        .ok_or_else(|| KeyringError::InvalidFormat(format!("{label} must be a JSON object.")))
}

fn read_string(map: &Map<String, Value>, key: &str) -> Result<String, KeyringError> {
    let raw = map
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| KeyringError::InvalidFormat(format!("{key} must be a non-empty string.")))?;
    assert_non_empty_str(raw, key).map_err(|err| KeyringError::InvalidFormat(err.to_string()))?;
    Ok(raw.to_owned())
}

fn read_optional_string(
    map: &Map<String, Value>,
    key: &str,
) -> Result<Option<String>, KeyringError> {
    match map.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => {
            assert_non_empty_str(raw, key)
                .map_err(|err| KeyringError::InvalidFormat(err.to_string()))?;
            Ok(Some(raw.clone()))
        }
        Some(_) => Err(KeyringError::InvalidFormat(format!(
            "{key} must be a string or null."
        ))),
    }
}

fn read_version_1(map: &Map<String, Value>) -> Result<u32, KeyringError> {
    let raw = map
        .get("version")
        .and_then(Value::as_u64)
        .ok_or_else(|| KeyringError::InvalidFormat("version must be 1.".to_owned()))?;
    if raw != u64::from(LOCAL_KEYRING_WIRE_VERSION) {
        return Err(KeyringError::InvalidFormat(
            "Unsupported wire version.".to_owned(),
        ));
    }
    Ok(LOCAL_KEYRING_WIRE_VERSION)
}

/// Verifies that two [`LocalSecretContext`] values serialize to identical canonical JSON.
///
/// # Errors
/// Returns [`KeyringError::InvalidFormat`] when the contexts differ.
pub fn assert_envelope_context_matches(
    actual: &LocalSecretContext,
    expected: &LocalSecretContext,
) -> Result<(), KeyringError> {
    if canonical_secret_context(actual)? != canonical_secret_context(expected)? {
        return Err(KeyringError::InvalidFormat(
            "Wrapped local secret context does not match.".to_owned(),
        ));
    }
    Ok(())
}

/// Validates all required fields of a [`WrappedLocalSecretEnvelope`].
///
/// # Errors
/// Returns [`KeyringError::InvalidFormat`] on unsupported format/version or blank fields.
pub fn assert_wrapped_local_secret_envelope(
    envelope: &WrappedLocalSecretEnvelope,
) -> Result<(), KeyringError> {
    if envelope.format != WRAPPED_LOCAL_SECRET_FORMAT {
        return Err(KeyringError::InvalidFormat(
            "Wrapped local secret envelope format is unsupported.".to_owned(),
        ));
    }
    if envelope.version != LOCAL_KEYRING_WIRE_VERSION {
        return Err(KeyringError::InvalidFormat(
            "Wrapped local secret envelope version is unsupported.".to_owned(),
        ));
    }
    assert_non_empty_str(&envelope.algorithm, "Wrapped local secret algorithm")?;
    assert_non_empty_str(&envelope.ciphertext, "Wrapped local secret ciphertext")?;
    assert_non_empty_str(&envelope.key_id, "Wrapped local secret key id")?;
    assert_non_empty_str(&envelope.provider, "Wrapped local secret provider")?;
    assert_non_empty_str(&envelope.wrapped_at, "Wrapped local secret wrappedAt")?;
    normalize_scope(&envelope.context.scope)?;
    assert_non_empty_str(&envelope.context.purpose, "Wrapped local secret purpose")?;
    if let Some(iv) = &envelope.iv {
        assert_non_empty_str(iv, "Wrapped local secret IV")?;
    }
    Ok(())
}

/// Validates an AES-GCM envelope against expected context, provider, and algorithm,
/// returning its required base64 IV.
///
/// # Errors
/// Returns [`KeyringError::InvalidFormat`] when any check fails or `iv` is missing.
pub fn assert_unwrappable_aes_gcm_envelope<'a>(
    envelope: &'a WrappedLocalSecretEnvelope,
    expected_context: &LocalSecretContext,
    expected_provider: &str,
    expected_algorithm: &str,
) -> Result<&'a str, KeyringError> {
    assert_wrapped_local_secret_envelope(envelope)?;
    assert_envelope_context_matches(&envelope.context, expected_context)?;
    if envelope.provider != expected_provider {
        return Err(KeyringError::InvalidFormat(
            "Wrapped local secret provider is unsupported.".to_owned(),
        ));
    }
    if envelope.algorithm != expected_algorithm {
        return Err(KeyringError::InvalidFormat(
            "Wrapped local secret algorithm is unsupported.".to_owned(),
        ));
    }
    envelope.iv.as_deref().ok_or_else(|| {
        KeyringError::InvalidFormat("Wrapped local secret IV is required.".to_owned())
    })
}

/// Validates a [`LocalKeyringManifest`] and verifies its `root_key_envelope` is
/// bound to `(manifest.scope, "account-root")`.
///
/// # Errors
/// Returns [`KeyringError::InvalidFormat`] when validation fails.
pub fn assert_local_keyring_manifest(manifest: &LocalKeyringManifest) -> Result<(), KeyringError> {
    if manifest.format != LOCAL_KEYRING_MANIFEST_FORMAT {
        return Err(KeyringError::InvalidFormat(
            "Local keyring manifest format is unsupported.".to_owned(),
        ));
    }
    if manifest.version != LOCAL_KEYRING_WIRE_VERSION {
        return Err(KeyringError::InvalidFormat(
            "Local keyring manifest version is unsupported.".to_owned(),
        ));
    }
    assert_non_empty_str(&manifest.created_at, "Local keyring manifest createdAt")?;
    assert_non_empty_str(&manifest.updated_at, "Local keyring manifest updatedAt")?;
    let scope = normalize_scope(&manifest.scope)?;
    assert_wrapped_local_secret_envelope(&manifest.root_key_envelope)?;
    let expected = local_secret_context(&scope, PURPOSE_ACCOUNT_ROOT)?;
    assert_envelope_context_matches(&manifest.root_key_envelope.context, &expected)
}

pub(crate) fn envelope_json_value(
    envelope: &WrappedLocalSecretEnvelope,
) -> Result<Value, KeyringError> {
    assert_wrapped_local_secret_envelope(envelope)?;
    let mut map = Map::new();
    map.insert(
        "algorithm".to_owned(),
        Value::String(envelope.algorithm.clone()),
    );
    map.insert(
        "ciphertext".to_owned(),
        Value::String(envelope.ciphertext.clone()),
    );
    map.insert("context".to_owned(), context_json_value(&envelope.context)?);
    map.insert("format".to_owned(), Value::String(envelope.format.clone()));
    if let Some(iv) = &envelope.iv {
        map.insert("iv".to_owned(), Value::String(iv.clone()));
    }
    map.insert("keyId".to_owned(), Value::String(envelope.key_id.clone()));
    map.insert(
        "provider".to_owned(),
        Value::String(envelope.provider.clone()),
    );
    map.insert(
        "version".to_owned(),
        Value::Number(serde_json::Number::from(envelope.version)),
    );
    map.insert(
        "wrappedAt".to_owned(),
        Value::String(envelope.wrapped_at.clone()),
    );
    Ok(Value::Object(map))
}

/// Serializes a validated [`WrappedLocalSecretEnvelope`] to canonical JSON.
///
/// # Errors
/// Returns [`KeyringError::InvalidFormat`] if validation or serialization fails.
pub fn serialize_envelope(envelope: &WrappedLocalSecretEnvelope) -> Result<String, KeyringError> {
    let value = envelope_json_value(envelope)?;
    serde_json::to_string(&value)
        .map_err(|err| KeyringError::InvalidFormat(format!("failed to serialize envelope: {err}")))
}

fn parse_scope_value(value: &Value) -> Result<LocalKeyringScope, KeyringError> {
    let map = read_object(value, "scope")?;
    let scope = LocalKeyringScope {
        namespace: read_string(map, "namespace")?,
        account_id: read_optional_string(map, "accountId")?,
        signing_fingerprint: read_optional_string(map, "signingFingerprint")?,
    };
    normalize_scope(&scope)
}

fn parse_context_value(value: &Value) -> Result<LocalSecretContext, KeyringError> {
    let map = read_object(value, "context")?;
    let scope_val = map
        .get("scope")
        .ok_or_else(|| KeyringError::InvalidFormat("context.scope is required.".to_owned()))?;
    let scope = parse_scope_value(scope_val)?;
    let purpose = read_string(map, "purpose")?;
    local_secret_context(&scope, &purpose)
}

pub(crate) fn parse_envelope_value(
    value: &Value,
) -> Result<WrappedLocalSecretEnvelope, KeyringError> {
    let map = read_object(value, "rootKeyEnvelope")?;
    let format = read_string(map, "format")?;
    if format != WRAPPED_LOCAL_SECRET_FORMAT {
        return Err(KeyringError::InvalidFormat(
            "Wrapped local secret envelope format is unsupported.".to_owned(),
        ));
    }
    let context_val = map
        .get("context")
        .ok_or_else(|| KeyringError::InvalidFormat("envelope.context is required.".to_owned()))?;
    let envelope = WrappedLocalSecretEnvelope {
        format,
        version: read_version_1(map)?,
        provider: read_string(map, "provider")?,
        key_id: read_string(map, "keyId")?,
        algorithm: read_string(map, "algorithm")?,
        iv: read_optional_string(map, "iv")?,
        ciphertext: read_string(map, "ciphertext")?,
        context: parse_context_value(context_val)?,
        wrapped_at: read_string(map, "wrappedAt")?,
    };
    assert_wrapped_local_secret_envelope(&envelope)?;
    Ok(envelope)
}

/// Parses and validates a JSON [`WrappedLocalSecretEnvelope`].
///
/// # Errors
/// Returns [`KeyringError::InvalidFormat`] on JSON or schema errors.
pub fn parse_envelope(raw: &str) -> Result<WrappedLocalSecretEnvelope, KeyringError> {
    let value: Value = serde_json::from_str(raw)
        .map_err(|err| KeyringError::InvalidFormat(format!("invalid envelope JSON: {err}")))?;
    parse_envelope_value(&value)
}

/// Serializes a validated [`LocalKeyringManifest`] to canonical JSON (`serializeLocalKeyringManifest`).
///
/// # Errors
/// Returns [`KeyringError::InvalidFormat`] if validation or serialization fails.
pub fn serialize_manifest(manifest: &LocalKeyringManifest) -> Result<String, KeyringError> {
    assert_local_keyring_manifest(manifest)?;
    let normalized_scope = normalize_scope(&manifest.scope)?;
    let mut map = Map::new();
    map.insert(
        "createdAt".to_owned(),
        Value::String(manifest.created_at.clone()),
    );
    map.insert("format".to_owned(), Value::String(manifest.format.clone()));
    map.insert(
        "rootKeyEnvelope".to_owned(),
        envelope_json_value(&manifest.root_key_envelope)?,
    );
    map.insert("scope".to_owned(), scope_json_value(&normalized_scope));
    map.insert(
        "updatedAt".to_owned(),
        Value::String(manifest.updated_at.clone()),
    );
    map.insert(
        "version".to_owned(),
        Value::Number(serde_json::Number::from(manifest.version)),
    );
    serde_json::to_string(&Value::Object(map))
        .map_err(|err| KeyringError::InvalidFormat(format!("failed to serialize manifest: {err}")))
}

/// Parses and validates a JSON [`LocalKeyringManifest`] (`parseLocalKeyringManifest`).
///
/// # Errors
/// Returns [`KeyringError::InvalidFormat`] on JSON or schema errors.
pub fn parse_manifest(raw: &str) -> Result<LocalKeyringManifest, KeyringError> {
    let value: Value = serde_json::from_str(raw)
        .map_err(|err| KeyringError::InvalidFormat(format!("invalid manifest JSON: {err}")))?;
    let map = read_object(&value, "manifest")?;
    let format = read_string(map, "format")?;
    if format != LOCAL_KEYRING_MANIFEST_FORMAT {
        return Err(KeyringError::InvalidFormat(
            "Local keyring manifest format is unsupported.".to_owned(),
        ));
    }
    let env_val = map.get("rootKeyEnvelope").ok_or_else(|| {
        KeyringError::InvalidFormat("manifest.rootKeyEnvelope is required.".to_owned())
    })?;
    let scope_val = map
        .get("scope")
        .ok_or_else(|| KeyringError::InvalidFormat("manifest.scope is required.".to_owned()))?;
    let manifest = LocalKeyringManifest {
        format,
        version: read_version_1(map)?,
        scope: parse_scope_value(scope_val)?,
        root_key_envelope: parse_envelope_value(env_val)?,
        created_at: read_string(map, "createdAt")?,
        updated_at: read_string(map, "updatedAt")?,
    };
    assert_local_keyring_manifest(&manifest)?;
    Ok(manifest)
}
