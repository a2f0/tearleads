//! Protobuf RPC handler for `tearleads.client.v1.ClientEngineService`.

use tearleads_proto::client::v1 as proto;
use tearleads_proto::{WireEnum, read_variant, wire_enums};

use crate::capabilities::{
    HostCapabilities, KeyMaterialStorage, StorageBackend, TargetPlatform, evaluate_capabilities,
};
use crate::ports::{BulkCryptoBackend, SUPPORTED_PORT_NAMES};
use crate::{CLIENT_ENGINE_ABI_VERSION, CLIENT_VERSION, ClientError};

wire_enums! {
    TargetPlatform = proto::TargetPlatform {
        Web, Capacitor, Electrobun, Cli, Native,
    } else "target_platform must be specified";
    StorageBackend = proto::StorageBackend { OpfsWorker, NativeSqlite, InMemory };
    BulkCryptoBackend = proto::BulkCryptoBackend { WebCrypto, NativeRust };
}

pub(super) struct ClientEngineHandler;

impl proto::ClientEngineServiceHandler for ClientEngineHandler {
    type Error = ClientError;

    fn get_engine_info(
        &self,
        _request: proto::GetEngineInfoRequest,
    ) -> Result<proto::GetEngineInfoResponse, Self::Error> {
        Ok(proto::GetEngineInfoResponse {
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
        request: proto::EvaluateCapabilitiesRequest,
    ) -> Result<proto::EvaluateCapabilitiesResponse, Self::Error> {
        let matrix = request.capabilities.ok_or_else(|| {
            ClientError::InvalidArgument("capabilities matrix is required".to_owned())
        })?;

        let target_platform = TargetPlatform::from_wire(matrix.target_platform)?;
        let storage_backend = read_variant!(matrix.storage_backend, proto::StorageBackend {
            Unspecified => None,
            OpfsWorker => Some(StorageBackend::OpfsWorker),
            NativeSqlite => Some(StorageBackend::NativeSqlite),
            InMemory => Some(StorageBackend::InMemory),
        } else "unknown storage_backend value");
        let bulk_crypto_backend = read_variant!(
            matrix.bulk_crypto_backend,
            proto::BulkCryptoBackend {
                Unspecified => None,
                WebCrypto => Some(BulkCryptoBackend::WebCrypto),
                NativeRust => Some(BulkCryptoBackend::NativeRust),
            } else "unknown bulk_crypto_backend value"
        );
        let key_material_storage = read_variant!(
            matrix.key_material_storage,
            proto::KeyMaterialStorage {
                Unspecified => None,
                NonExtractableCryptoKey => Some(KeyMaterialStorage::NonExtractableCryptoKey),
                NativeKeychain => Some(KeyMaterialStorage::NativeKeychain),
            } else "unknown key_material_storage value"
        );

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

        Ok(proto::EvaluateCapabilitiesResponse {
            valid: evaluation.valid,
            resolved_storage_backend: evaluation.resolved_storage_backend.to_wire(),
            resolved_bulk_crypto_backend: evaluation.resolved_bulk_crypto_backend.to_wire(),
            requires_web_crypto_bulk_aead: evaluation.requires_web_crypto_bulk_aead,
            supports_native_direct_io: evaluation.supports_native_direct_io,
            warnings: evaluation.warnings,
        })
    }
}
