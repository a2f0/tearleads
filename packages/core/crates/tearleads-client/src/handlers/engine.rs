//! Protobuf RPC handler for `tearleads.client.v1.ClientEngineService`.

use tearleads_proto::client::v1::{
    BulkCryptoBackend as ProtoBulkCryptoBackend, ClientEngineServiceHandler,
    EvaluateCapabilitiesRequest, EvaluateCapabilitiesResponse, GetEngineInfoRequest,
    GetEngineInfoResponse, KeyMaterialStorage as ProtoKeyMaterialStorage,
    StorageBackend as ProtoStorageBackend, TargetPlatform as ProtoTargetPlatform,
};

use crate::capabilities::{
    HostCapabilities, KeyMaterialStorage, StorageBackend, TargetPlatform, evaluate_capabilities,
};
use crate::ports::{BulkCryptoBackend, SUPPORTED_PORT_NAMES};
use crate::{CLIENT_ENGINE_ABI_VERSION, CLIENT_VERSION, ClientError};

pub(super) struct ClientEngineHandler;

impl ClientEngineServiceHandler for ClientEngineHandler {
    type Error = ClientError;

    fn get_engine_info(
        &self,
        _request: GetEngineInfoRequest,
    ) -> Result<GetEngineInfoResponse, Self::Error> {
        Ok(GetEngineInfoResponse {
            client_version: CLIENT_VERSION.to_owned(),
            core_version: tearleads_core::CORE_VERSION.to_owned(),
            engine_abi_version: CLIENT_ENGINE_ABI_VERSION,
            supported_ports: SUPPORTED_PORT_NAMES
                .iter()
                .map(|port| (*port).to_owned())
                .collect(),
        })
    }

    fn evaluate_capabilities(
        &self,
        request: EvaluateCapabilitiesRequest,
    ) -> Result<EvaluateCapabilitiesResponse, Self::Error> {
        let matrix = request.capabilities.ok_or_else(|| {
            ClientError::InvalidArgument("capabilities matrix is required".to_owned())
        })?;

        let target_platform = match ProtoTargetPlatform::try_from(matrix.target_platform) {
            Ok(ProtoTargetPlatform::Web) => TargetPlatform::Web,
            Ok(ProtoTargetPlatform::Capacitor) => TargetPlatform::Capacitor,
            Ok(ProtoTargetPlatform::Electrobun) => TargetPlatform::Electrobun,
            Ok(ProtoTargetPlatform::Cli) => TargetPlatform::Cli,
            Ok(ProtoTargetPlatform::Native) => TargetPlatform::Native,
            Ok(ProtoTargetPlatform::Unspecified) | Err(_) => {
                return Err(ClientError::InvalidArgument(
                    "target_platform must be specified".to_owned(),
                ));
            }
        };

        let storage_backend = match ProtoStorageBackend::try_from(matrix.storage_backend) {
            Ok(ProtoStorageBackend::Unspecified) => None,
            Ok(ProtoStorageBackend::OpfsWorker) => Some(StorageBackend::OpfsWorker),
            Ok(ProtoStorageBackend::NativeSqlite) => Some(StorageBackend::NativeSqlite),
            Ok(ProtoStorageBackend::InMemory) => Some(StorageBackend::InMemory),
            Err(_) => {
                return Err(ClientError::InvalidArgument(
                    "unknown storage_backend value".to_owned(),
                ));
            }
        };

        let bulk_crypto_backend = match ProtoBulkCryptoBackend::try_from(matrix.bulk_crypto_backend)
        {
            Ok(ProtoBulkCryptoBackend::Unspecified) => None,
            Ok(ProtoBulkCryptoBackend::WebCrypto) => Some(BulkCryptoBackend::WebCrypto),
            Ok(ProtoBulkCryptoBackend::NativeRust) => Some(BulkCryptoBackend::NativeRust),
            Err(_) => {
                return Err(ClientError::InvalidArgument(
                    "unknown bulk_crypto_backend value".to_owned(),
                ));
            }
        };

        let key_material_storage =
            match ProtoKeyMaterialStorage::try_from(matrix.key_material_storage) {
                Ok(ProtoKeyMaterialStorage::Unspecified) => None,
                Ok(ProtoKeyMaterialStorage::NonExtractableCryptoKey) => {
                    Some(KeyMaterialStorage::NonExtractableCryptoKey)
                }
                Ok(ProtoKeyMaterialStorage::RawBytes) => Some(KeyMaterialStorage::RawBytes),
                Ok(ProtoKeyMaterialStorage::NativeKeychain) => {
                    Some(KeyMaterialStorage::NativeKeychain)
                }
                Err(_) => {
                    return Err(ClientError::InvalidArgument(
                        "unknown key_material_storage value".to_owned(),
                    ));
                }
            };

        let evaluation = evaluate_capabilities(&HostCapabilities {
            target_platform,
            storage_backend,
            bulk_crypto_backend,
            key_material_storage,
            reuse_database_worker: matrix.reuse_database_worker,
            persistent_storage: matrix.persistent_storage,
            file_saver: matrix.file_saver,
            file_viewer: matrix.file_viewer,
            password_keychain: matrix.password_keychain,
            scanner: matrix.scanner,
            #[cfg(feature = "billing")]
            purchases: matrix.purchases,
            #[cfg(feature = "billing")]
            direct_checkout: matrix.direct_checkout,
            printing_enabled: matrix.printing_enabled,
            native_cache_clear: matrix.native_cache_clear,
        });

        Ok(EvaluateCapabilitiesResponse {
            valid: evaluation.valid,
            resolved_storage_backend: to_proto_storage(evaluation.resolved_storage_backend).into(),
            resolved_bulk_crypto_backend: to_proto_crypto(evaluation.resolved_bulk_crypto_backend)
                .into(),
            requires_web_crypto_bulk_aead: evaluation.requires_web_crypto_bulk_aead,
            supports_native_direct_io: evaluation.supports_native_direct_io,
            warnings: evaluation.warnings,
        })
    }
}

const fn to_proto_storage(backend: StorageBackend) -> ProtoStorageBackend {
    match backend {
        StorageBackend::OpfsWorker => ProtoStorageBackend::OpfsWorker,
        StorageBackend::NativeSqlite => ProtoStorageBackend::NativeSqlite,
        StorageBackend::InMemory => ProtoStorageBackend::InMemory,
    }
}

const fn to_proto_crypto(backend: BulkCryptoBackend) -> ProtoBulkCryptoBackend {
    match backend {
        BulkCryptoBackend::WebCrypto => ProtoBulkCryptoBackend::WebCrypto,
        BulkCryptoBackend::NativeRust => ProtoBulkCryptoBackend::NativeRust,
    }
}
