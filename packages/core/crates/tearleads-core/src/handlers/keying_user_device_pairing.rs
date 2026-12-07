//! The `UserDeviceStateService` methods of device pairing: a pairing's token,
//! the new device's request, and the approving device's tag.

use tearleads_proto::v1::{
    self as proto, DevicePairingApprovalTagRequest, DevicePairingApprovalTagResponse,
    FormatDevicePairingSasCodeRequest, FormatDevicePairingSasCodeResponse,
    FormatDevicePairingTokenRequest, FormatDevicePairingTokenResponse,
    ParseDevicePairingTokenRequest, ParseDevicePairingTokenResponse,
    VerifyDevicePairingRequestRequest, VerifyDevicePairingRequestResponse,
    device_pairing_approval_tag_response, format_device_pairing_sas_code_response,
    format_device_pairing_token_response, verify_device_pairing_request_response,
};

use crate::CoreError;
use crate::keying::device::pairing::{
    device_pairing_approval_tag, device_pairing_request, format_device_pairing_sas_code,
    format_device_pairing_token, parse_device_pairing_token, verify_device_pairing_approval_tag,
};
use crate::keying::{Obligations, read_artifact};

pub(super) fn parse_device_pairing_token_rpc(
    request: &ParseDevicePairingTokenRequest,
) -> ParseDevicePairingTokenResponse {
    ParseDevicePairingTokenResponse {
        token: parse_device_pairing_token(&request.raw).map(|token| {
            proto::DevicePairingTokenValue {
                pairing_id: token.pairing_id.to_string(),
                pairing_nonce_hex: token.pairing_nonce_hex.to_string(),
                commitment_hex: token.commitment_hex.to_string(),
            }
        }),
    }
}

pub(super) fn format_device_pairing_token_rpc(
    request: &FormatDevicePairingTokenRequest,
) -> Result<FormatDevicePairingTokenResponse, CoreError> {
    use format_device_pairing_token_response::Outcome;
    let token = request
        .token
        .as_ref()
        .ok_or_else(|| CoreError::InvalidArgument("token is required".to_owned()))?;
    let formatted = format_device_pairing_token(
        &token.pairing_id,
        &token.pairing_nonce_hex,
        &token.commitment_hex,
    );
    Ok(FormatDevicePairingTokenResponse {
        outcome: Some(match formatted {
            Ok(value) => Outcome::Value(value.to_string()),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}

pub(super) fn format_device_pairing_sas_code_rpc(
    request: &FormatDevicePairingSasCodeRequest,
) -> FormatDevicePairingSasCodeResponse {
    use format_device_pairing_sas_code_response::Outcome;
    FormatDevicePairingSasCodeResponse {
        outcome: Some(
            match format_device_pairing_sas_code(&request.commitment_hex) {
                Ok(value) => Outcome::Value(value),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            },
        ),
    }
}

pub(super) fn verify_device_pairing_request_rpc(
    request: &VerifyDevicePairingRequestRequest,
) -> Result<VerifyDevicePairingRequestResponse, CoreError> {
    use verify_device_pairing_request_response::Outcome;
    let mut obligations = Obligations::new();
    let answer = read_artifact(request.request.as_ref(), "request", |pairing| {
        device_pairing_request(pairing, &mut obligations)
    })?;
    Ok(VerifyDevicePairingRequestResponse {
        obligations: obligations.into_wire(),
        outcome: Some(match answer {
            Ok(sized) => Outcome::Value(sized),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}

pub(super) fn device_pairing_approval_tag_rpc(
    request: &DevicePairingApprovalTagRequest,
) -> Result<DevicePairingApprovalTagResponse, CoreError> {
    use device_pairing_approval_tag_response::Outcome;
    let nonce = request.pairing_nonce_hex.as_str();
    let answer = read_artifact(request.approval.as_ref(), "approval", |approval| {
        Ok(match &request.approval_tag {
            Some(tag) => {
                Outcome::Verified(verify_device_pairing_approval_tag(approval, nonce, tag)?)
            }
            None => Outcome::Tag(device_pairing_approval_tag(approval, nonce)?.to_vec()),
        })
    })?;
    Ok(DevicePairingApprovalTagResponse {
        outcome: Some(answer.unwrap_or_else(|refusal| Outcome::Refusal(refusal.into()))),
    })
}
