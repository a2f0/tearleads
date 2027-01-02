//! RPC handler for `tearleads.client.v1.ClientBackupService`.

use tearleads_proto::client::v1 as proto;

use crate::ClientError;
use crate::backup::BackupError;
use crate::backup::header::parse_backup_file_header;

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

impl proto::ClientBackupServiceHandler for ClientBackupHandler {
    type Error = ClientError;

    fn parse_backup_file_header(
        &self,
        request: proto::ParseBackupFileHeaderRequest,
    ) -> Result<proto::ParseBackupFileHeaderResponse, Self::Error> {
        let parsed = parse_backup_file_header(&request.bytes).map_err(map_backup_err)?;
        Ok(proto::ParseBackupFileHeaderResponse {
            version: u32::from(parsed.version),
            flags: u32::from(parsed.flags),
            encrypted: parsed.encrypted,
            kdf_iterations: parsed.kdf_iterations,
            salt: parsed.salt.to_vec(),
            base_iv: parsed.base_iv.to_vec(),
            raw_header_bytes: parsed.raw_header_bytes.to_vec(),
        })
    }
}
