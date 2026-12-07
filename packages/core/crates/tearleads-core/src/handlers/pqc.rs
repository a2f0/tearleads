//! `PqcService`: FIPS 204 ML-DSA-87 and FIPS 203 ML-KEM-1024.

use tearleads_proto::v1::{
    MlDsa87KeygenRequest, MlDsa87KeygenResponse, MlDsa87SignRequest, MlDsa87SignResponse,
    MlDsa87VerifyBatchRequest, MlDsa87VerifyBatchResponse, MlDsa87VerifyRequest,
    MlDsa87VerifyResponse, MlKem1024DecapsulateRequest, MlKem1024DecapsulateResponse,
    MlKem1024EncapsulateRequest, MlKem1024EncapsulateResponse, MlKem1024KeygenRequest,
    MlKem1024KeygenResponse, MlKem1024ValidatePublicKeyRequest, MlKem1024ValidatePublicKeyResponse,
    PqcServiceHandler,
};

use crate::{CoreError, pqc};

pub(super) struct PqcHandler;

impl PqcServiceHandler for PqcHandler {
    type Error = CoreError;

    fn ml_dsa87_keygen(
        &self,
        request: MlDsa87KeygenRequest,
    ) -> Result<MlDsa87KeygenResponse, Self::Error> {
        let (public_key, secret_key) = pqc::ml_dsa87_keygen(&request.seed)?;
        Ok(MlDsa87KeygenResponse {
            public_key,
            secret_key,
        })
    }

    fn ml_dsa87_sign(
        &self,
        request: MlDsa87SignRequest,
    ) -> Result<MlDsa87SignResponse, Self::Error> {
        let signature = pqc::ml_dsa87_sign(
            &request.message,
            &request.secret_key,
            &request.randomness,
            &request.context,
            request.deterministic,
        )?;
        Ok(MlDsa87SignResponse { signature })
    }

    fn ml_dsa87_verify(
        &self,
        request: MlDsa87VerifyRequest,
    ) -> Result<MlDsa87VerifyResponse, Self::Error> {
        Ok(MlDsa87VerifyResponse {
            valid: pqc::ml_dsa87_verify(
                &request.signature,
                &request.message,
                &request.public_key,
                &request.context,
            ),
        })
    }

    fn ml_dsa87_verify_batch(
        &self,
        request: MlDsa87VerifyBatchRequest,
    ) -> Result<MlDsa87VerifyBatchResponse, Self::Error> {
        if request.items.is_empty() {
            return Err(CoreError::InvalidArgument(
                "ML-DSA-87 batch verification requires at least one item".to_owned(),
            ));
        }

        let mut results = Vec::with_capacity(request.items.len());
        let mut all_valid = true;
        for item in request.items {
            let valid = pqc::ml_dsa87_verify(
                &item.signature,
                &item.message,
                &item.public_key,
                &item.context,
            );
            if !valid {
                all_valid = false;
            }
            results.push(valid);
        }
        Ok(MlDsa87VerifyBatchResponse { all_valid, results })
    }

    fn ml_kem1024_keygen(
        &self,
        request: MlKem1024KeygenRequest,
    ) -> Result<MlKem1024KeygenResponse, Self::Error> {
        let (public_key, secret_key) = pqc::ml_kem1024_keygen(&request.seed)?;
        Ok(MlKem1024KeygenResponse {
            public_key,
            secret_key,
        })
    }

    fn ml_kem1024_encapsulate(
        &self,
        request: MlKem1024EncapsulateRequest,
    ) -> Result<MlKem1024EncapsulateResponse, Self::Error> {
        let (ciphertext, shared_secret) =
            pqc::ml_kem1024_encapsulate(&request.public_key, &request.seed)?;
        Ok(MlKem1024EncapsulateResponse {
            ciphertext,
            shared_secret,
        })
    }

    fn ml_kem1024_decapsulate(
        &self,
        request: MlKem1024DecapsulateRequest,
    ) -> Result<MlKem1024DecapsulateResponse, Self::Error> {
        let shared_secret = pqc::ml_kem1024_decapsulate(&request.ciphertext, &request.secret_key)?;
        Ok(MlKem1024DecapsulateResponse { shared_secret })
    }

    fn ml_kem1024_validate_public_key(
        &self,
        request: MlKem1024ValidatePublicKeyRequest,
    ) -> Result<MlKem1024ValidatePublicKeyResponse, Self::Error> {
        Ok(MlKem1024ValidatePublicKeyResponse {
            valid: pqc::ml_kem1024_is_valid_public_key(&request.public_key),
        })
    }
}

#[cfg(test)]
mod tests {
    use tearleads_proto::v1::ErrorCode;

    use super::*;
    use crate::handlers::testing::rpc_call;

    #[test]
    fn dispatch_bytes_rejects_empty_ml_dsa87_verify_batch() {
        let err = rpc_call::<MlDsa87VerifyBatchRequest, MlDsa87VerifyBatchResponse>(
            "tearleads.core.v1.PqcService/MlDsa87VerifyBatch",
            &MlDsa87VerifyBatchRequest { items: Vec::new() },
        )
        .unwrap_err();
        assert_eq!(err.code, i32::from(ErrorCode::InvalidArgument));
        assert!(err.message.contains("at least one item"));
    }
}
