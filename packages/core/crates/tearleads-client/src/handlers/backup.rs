//! RPC handler for `tearleads.client.v1.ClientBackupService`.

use tearleads_proto::client::v1::{
    self as proto, BackupCreateKind as ProtoCreateKind, BackupIndexMessage, BackupSqlFieldMessage,
    BackupSqlRowMessage, BackupSqlValueMessage, BackupTableMessage, BuildBackupChunkAadRequest,
    BuildBackupChunkAadResponse, DeriveBackupChunkIvRequest, DeriveBackupChunkIvResponse,
    DocumentPurgeConflictInfo, EncodeBackupChunkHeaderRequest, EncodeBackupChunkHeaderResponse,
    EncodeBackupFileHeaderRequest, EncodeBackupFileHeaderResponse,
    MergeSecurityAnchorIndexesRequest, MergeSecurityAnchorIndexesResponse,
    MergeSecurityAnchorTableRequest, MergeSecurityAnchorTableResponse,
    ParseBackupChunkHeaderRequest, ParseBackupChunkHeaderResponse, ParseBackupFileHeaderRequest,
    ParseBackupFileHeaderResponse, SecurityAnchorKind, ValidateBackupCreateStatementRequest,
    ValidateBackupCreateStatementResponse, ValidateSecurityIncidentIdentityRequest,
    ValidateSecurityIncidentIdentityResponse, backup_sql_value_message,
};

use crate::ClientError;
use crate::backup::BackupError;
use crate::backup::anchors::{
    merge_access_manifest_checkpoints, merge_principal_policy_checkpoints,
};
use crate::backup::anchors_pins::{
    merge_organization_founders, merge_principal_grant_retirements, merge_trusted_identity_pins,
};
use crate::backup::anchors_terminal::{
    merge_document_purge_checkpoints, merge_security_incidents, validate_security_incident_identity,
};
use crate::backup::header::{
    build_backup_chunk_aad, derive_backup_chunk_iv, encode_backup_chunk_header,
    encode_backup_file_header, parse_backup_chunk_header, parse_backup_file_header,
};
use crate::backup::schema::{BackupCreateKind, validate_create_statement};
use crate::backup::table::{
    BackupIndex, BackupRow, BackupSqlValue, BackupTable, merge_security_anchor_indexes,
};

pub(crate) struct ClientBackupHandler;

fn map_backup_err(err: BackupError) -> ClientError {
    match err {
        BackupError::Invalid(message) => ClientError::InvalidArgument(message),
        BackupError::PurgeConflict(conflict) => ClientError::InvalidArgument(format!(
            "Backup disagrees with the local document purge checkpoint ({})",
            conflict.document_id
        )),
    }
}

fn decode_value(message: Option<BackupSqlValueMessage>) -> BackupSqlValue {
    match message.and_then(|msg| msg.kind) {
        Some(backup_sql_value_message::Kind::StringValue(text)) => BackupSqlValue::String(text),
        Some(backup_sql_value_message::Kind::NumberValue(num)) => BackupSqlValue::Number(num),
        Some(backup_sql_value_message::Kind::IsNull(_)) | None => BackupSqlValue::Null,
    }
}

fn encode_value(value: BackupSqlValue) -> BackupSqlValueMessage {
    let kind = match value {
        BackupSqlValue::Null => backup_sql_value_message::Kind::IsNull(true),
        BackupSqlValue::String(text) => backup_sql_value_message::Kind::StringValue(text),
        BackupSqlValue::Number(num) => backup_sql_value_message::Kind::NumberValue(num),
    };
    BackupSqlValueMessage { kind: Some(kind) }
}

fn decode_row(msg: BackupSqlRowMessage) -> Result<BackupRow, ClientError> {
    let mut seen = std::collections::HashSet::with_capacity(msg.fields.len());
    let mut fields = Vec::with_capacity(msg.fields.len());
    for field in msg.fields {
        if !seen.insert(field.column.clone()) {
            return Err(ClientError::InvalidArgument(format!(
                "Backup row contains duplicate column {}",
                field.column
            )));
        }
        fields.push((field.column, decode_value(field.value)));
    }
    Ok(BackupRow { fields })
}

fn encode_row(row: BackupRow) -> BackupSqlRowMessage {
    BackupSqlRowMessage {
        fields: row
            .fields
            .into_iter()
            .map(|(column, value)| BackupSqlFieldMessage {
                column,
                value: Some(encode_value(value)),
            })
            .collect(),
    }
}

fn decode_table(msg: BackupTableMessage) -> Result<BackupTable, ClientError> {
    let rows = msg
        .rows
        .into_iter()
        .map(decode_row)
        .collect::<Result<Vec<_>, _>>()?;
    Ok(BackupTable {
        name: msg.name,
        sql: msg.sql,
        columns: msg.columns,
        rows,
    })
}

fn encode_table(table: BackupTable) -> BackupTableMessage {
    BackupTableMessage {
        name: table.name,
        sql: table.sql,
        columns: table.columns,
        rows: table.rows.into_iter().map(encode_row).collect(),
    }
}

fn decode_index(msg: BackupIndexMessage) -> BackupIndex {
    BackupIndex {
        name: msg.name,
        sql: msg.sql,
        table_name: msg.table_name,
    }
}

fn encode_index(index: BackupIndex) -> BackupIndexMessage {
    BackupIndexMessage {
        name: index.name,
        sql: index.sql,
        table_name: index.table_name,
    }
}

impl proto::ClientBackupServiceHandler for ClientBackupHandler {
    type Error = ClientError;

    fn encode_backup_file_header(
        &self,
        request: EncodeBackupFileHeaderRequest,
    ) -> Result<EncodeBackupFileHeaderResponse, Self::Error> {
        let kdf_iterations = request.has_kdf_iterations.then_some(request.kdf_iterations);
        let bytes = encode_backup_file_header(
            request.encrypted,
            kdf_iterations,
            &request.salt,
            &request.base_iv,
        )
        .map_err(map_backup_err)?;
        Ok(EncodeBackupFileHeaderResponse {
            header_bytes: bytes.to_vec(),
        })
    }

    fn parse_backup_file_header(
        &self,
        request: ParseBackupFileHeaderRequest,
    ) -> Result<ParseBackupFileHeaderResponse, Self::Error> {
        let parsed = parse_backup_file_header(&request.bytes).map_err(map_backup_err)?;
        Ok(ParseBackupFileHeaderResponse {
            version: u32::from(parsed.version),
            flags: u32::from(parsed.flags),
            encrypted: parsed.encrypted,
            kdf_iterations: parsed.kdf_iterations,
            salt: parsed.salt.to_vec(),
            base_iv: parsed.base_iv.to_vec(),
            raw_header_bytes: parsed.raw_header_bytes.to_vec(),
        })
    }

    fn encode_backup_chunk_header(
        &self,
        request: EncodeBackupChunkHeaderRequest,
    ) -> Result<EncodeBackupChunkHeaderResponse, Self::Error> {
        let bytes = encode_backup_chunk_header(
            request.chunk_index,
            request.chunk_type,
            request.compressed,
            request.payload_length,
        )
        .map_err(map_backup_err)?;
        Ok(EncodeBackupChunkHeaderResponse {
            header_bytes: bytes.to_vec(),
        })
    }

    fn parse_backup_chunk_header(
        &self,
        request: ParseBackupChunkHeaderRequest,
    ) -> Result<ParseBackupChunkHeaderResponse, Self::Error> {
        let parsed = parse_backup_chunk_header(&request.bytes, request.expected_chunk_index)
            .map_err(map_backup_err)?;
        Ok(ParseBackupChunkHeaderResponse {
            payload_length: parsed.payload_length,
            chunk_type: u32::from(parsed.chunk_type),
            chunk_flags: u32::from(parsed.chunk_flags),
            compressed: parsed.compressed,
            chunk_index: parsed.chunk_index,
            raw_chunk_header_bytes: parsed.raw_chunk_header_bytes.to_vec(),
        })
    }

    fn derive_backup_chunk_iv(
        &self,
        request: DeriveBackupChunkIvRequest,
    ) -> Result<DeriveBackupChunkIvResponse, Self::Error> {
        let iv = derive_backup_chunk_iv(&request.base_iv, request.chunk_index)
            .map_err(map_backup_err)?;
        Ok(DeriveBackupChunkIvResponse { iv: iv.to_vec() })
    }

    fn build_backup_chunk_aad(
        &self,
        request: BuildBackupChunkAadRequest,
    ) -> Result<BuildBackupChunkAadResponse, Self::Error> {
        let aad = build_backup_chunk_aad(&request.file_header_bytes, &request.chunk_header_bytes)
            .map_err(map_backup_err)?;
        Ok(BuildBackupChunkAadResponse { aad: aad.to_vec() })
    }

    fn validate_backup_create_statement(
        &self,
        request: ValidateBackupCreateStatementRequest,
    ) -> Result<ValidateBackupCreateStatementResponse, Self::Error> {
        let kind = match ProtoCreateKind::try_from(request.kind) {
            Ok(ProtoCreateKind::Table) => BackupCreateKind::Table,
            Ok(ProtoCreateKind::Index) => BackupCreateKind::Index,
            _ => {
                return Err(ClientError::InvalidArgument(
                    "Backup create kind must be TABLE or INDEX".to_owned(),
                ));
            }
        };
        let table_name = request
            .has_table_name
            .then_some(request.table_name.as_str());
        let declared_columns =
            validate_create_statement(kind, &request.name, &request.sql, table_name)
                .map_err(map_backup_err)?;
        Ok(ValidateBackupCreateStatementResponse { declared_columns })
    }

    fn merge_security_anchor_indexes(
        &self,
        request: MergeSecurityAnchorIndexesRequest,
    ) -> Result<MergeSecurityAnchorIndexesResponse, Self::Error> {
        let current: Vec<BackupIndex> = request.current.into_iter().map(decode_index).collect();
        let restored: Vec<BackupIndex> = request.restored.into_iter().map(decode_index).collect();
        let merged =
            merge_security_anchor_indexes(&current, &request.current_table_names, &restored);
        Ok(MergeSecurityAnchorIndexesResponse {
            indexes: merged.into_iter().map(encode_index).collect(),
        })
    }

    fn merge_security_anchor_table(
        &self,
        request: MergeSecurityAnchorTableRequest,
    ) -> Result<MergeSecurityAnchorTableResponse, Self::Error> {
        let kind = SecurityAnchorKind::try_from(request.kind).map_err(|_| {
            ClientError::InvalidArgument("Unsupported security anchor kind".to_owned())
        })?;
        let current = if request.has_current {
            request.current.map(decode_table).transpose()?
        } else {
            None
        };
        let restored = if request.has_restored {
            request.restored.map(decode_table).transpose()?
        } else {
            None
        };

        let result = match kind {
            SecurityAnchorKind::AccessManifestCheckpoints => {
                merge_access_manifest_checkpoints(current.as_ref(), restored.as_ref())
            }
            SecurityAnchorKind::PrincipalPolicyCheckpoints => {
                merge_principal_policy_checkpoints(current.as_ref(), restored.as_ref())
            }
            SecurityAnchorKind::TrustedUserIdentityPins => {
                merge_trusted_identity_pins(current.as_ref(), restored.as_ref())
            }
            SecurityAnchorKind::OrganizationFounders => {
                merge_organization_founders(current.as_ref(), restored.as_ref())
            }
            SecurityAnchorKind::PrincipalGrantRetirements => {
                merge_principal_grant_retirements(current.as_ref(), restored.as_ref())
            }
            SecurityAnchorKind::DocumentPurgeCheckpoints => {
                merge_document_purge_checkpoints(current.as_ref(), restored.as_ref())
            }
            SecurityAnchorKind::SecurityIncidents => {
                merge_security_incidents(current.as_ref(), restored.as_ref(), request.now_ms)
            }
            SecurityAnchorKind::Unspecified => {
                return Err(ClientError::InvalidArgument(
                    "Security anchor kind must be specified".to_owned(),
                ));
            }
        };

        match result {
            Ok(Some(table)) => Ok(MergeSecurityAnchorTableResponse {
                has_table: true,
                table: Some(encode_table(table)),
                has_purge_conflict: false,
                purge_conflict: None,
            }),
            Ok(None) => Ok(MergeSecurityAnchorTableResponse {
                has_table: false,
                table: None,
                has_purge_conflict: false,
                purge_conflict: None,
            }),
            Err(BackupError::PurgeConflict(conflict)) => Ok(MergeSecurityAnchorTableResponse {
                has_table: false,
                table: None,
                has_purge_conflict: true,
                purge_conflict: Some(DocumentPurgeConflictInfo {
                    document_id: conflict.document_id,
                    organization_id: conflict.organization_id,
                    current_document_manifest_hash: conflict.current_document_manifest_hash,
                    current_purge_event_hash: conflict.current_purge_event_hash,
                    restored_document_manifest_hash: conflict.restored_document_manifest_hash,
                    restored_purge_event_hash: conflict.restored_purge_event_hash,
                }),
            }),
            Err(err) => Err(map_backup_err(err)),
        }
    }

    fn validate_security_incident_identity(
        &self,
        request: ValidateSecurityIncidentIdentityRequest,
    ) -> Result<ValidateSecurityIncidentIdentityResponse, Self::Error> {
        let row = request.row.map(decode_row).transpose()?.unwrap_or_default();
        validate_security_incident_identity(&row).map_err(map_backup_err)?;
        Ok(ValidateSecurityIncidentIdentityResponse { valid: true })
    }
}
