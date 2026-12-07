//! `CanonicalService`: canonical JSON, domain-separated keying hashes, and
//! signer names.

use tearleads_proto::v1::{
    ArtifactSignerDevice, CanonicalServiceHandler, CanonicalizeJsonRequest,
    CanonicalizeJsonResponse, CheckSignedNameRequest, CheckSignedNameResponse,
    DeviceSignerNameRequest, DeviceSignerNameResponse, KeyingDomainFrameRequest,
    KeyingDomainFrameResponse, KeyingDomainHashRequest, KeyingDomainHashResponse,
    ListKeyingHashDomainsRequest, ListKeyingHashDomainsResponse, ParseArtifactSignerRequest,
    ParseArtifactSignerResponse, SameArtifactSignerRequest, SameArtifactSignerResponse,
    canonicalize_json_response, keying_domain_frame_response, keying_domain_hash_response,
};

use crate::CoreError;
use crate::canonical::{
    ArtifactSigner, CanonicalJson, KeyingHashDomain, canonicalize_json, check_signed_name,
    device_signer_name, encode_domain_payload, keying_domain_hash, parse_artifact_signer,
    parse_canonical_json, same_artifact_signer_device,
};
use crate::verification::{KeyingVerificationCode, KeyingVerificationError};

pub(super) struct CanonicalHandler;

/// Reads a request's domain and payload, refusing a domain the core does not
/// list before it reads the payload.
fn read_domain_payload<'a>(
    domain: &str,
    json: &'a str,
) -> Result<(KeyingHashDomain, CanonicalJson<'a>), KeyingVerificationError> {
    let domain = KeyingHashDomain::parse(domain).ok_or_else(|| {
        KeyingVerificationError::new(
            KeyingVerificationCode::InvalidDomain,
            "keying hash domain is not one the core lists",
        )
    })?;
    Ok((domain, parse_canonical_json(json)?))
}

impl CanonicalServiceHandler for CanonicalHandler {
    type Error = CoreError;

    fn canonicalize_json(
        &self,
        request: CanonicalizeJsonRequest,
    ) -> Result<CanonicalizeJsonResponse, Self::Error> {
        use canonicalize_json_response::Outcome;
        let outcome = match canonicalize_json(&request.json) {
            Ok(canonical_json) => Outcome::CanonicalJson(canonical_json),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        };
        Ok(CanonicalizeJsonResponse {
            outcome: Some(outcome),
        })
    }

    fn keying_domain_frame(
        &self,
        request: KeyingDomainFrameRequest,
    ) -> Result<KeyingDomainFrameResponse, Self::Error> {
        use keying_domain_frame_response::Outcome;
        let outcome = match read_domain_payload(&request.domain, &request.json) {
            Ok((domain, payload)) => Outcome::Frame(encode_domain_payload(domain, &payload)),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        };
        Ok(KeyingDomainFrameResponse {
            outcome: Some(outcome),
        })
    }

    fn keying_domain_hash(
        &self,
        request: KeyingDomainHashRequest,
    ) -> Result<KeyingDomainHashResponse, Self::Error> {
        use keying_domain_hash_response::Outcome;
        let outcome = match read_domain_payload(&request.domain, &request.json) {
            Ok((domain, payload)) => Outcome::Digest(keying_domain_hash(domain, &payload).to_vec()),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        };
        Ok(KeyingDomainHashResponse {
            outcome: Some(outcome),
        })
    }

    fn list_keying_hash_domains(
        &self,
        _request: ListKeyingHashDomainsRequest,
    ) -> Result<ListKeyingHashDomainsResponse, Self::Error> {
        Ok(ListKeyingHashDomainsResponse {
            domains: KeyingHashDomain::ALL
                .iter()
                .map(|domain| domain.as_str().to_owned())
                .collect(),
        })
    }

    fn check_signed_name(
        &self,
        request: CheckSignedNameRequest,
    ) -> Result<CheckSignedNameResponse, Self::Error> {
        // A limit no `usize` holds is one no name exceeds.
        let max_length = usize::try_from(request.max_length).unwrap_or(usize::MAX);
        Ok(CheckSignedNameResponse {
            refusal: check_signed_name(&request.name, max_length, &request.label)
                .err()
                .map(Into::into),
        })
    }

    fn parse_artifact_signer(
        &self,
        request: ParseArtifactSignerRequest,
    ) -> Result<ParseArtifactSignerResponse, Self::Error> {
        let device = match parse_artifact_signer(&request.device_name) {
            ArtifactSigner::Root => None,
            ArtifactSigner::Device {
                device_id,
                state_hash,
            } => Some(ArtifactSignerDevice {
                device_id: device_id.to_owned(),
                state_hash: state_hash.to_owned(),
            }),
        };
        Ok(ParseArtifactSignerResponse { device })
    }

    fn device_signer_name(
        &self,
        request: DeviceSignerNameRequest,
    ) -> Result<DeviceSignerNameResponse, Self::Error> {
        Ok(DeviceSignerNameResponse {
            name: device_signer_name(&request.device_id, &request.state_hash).unwrap_or_default(),
        })
    }

    fn same_artifact_signer(
        &self,
        request: SameArtifactSignerRequest,
    ) -> Result<SameArtifactSignerResponse, Self::Error> {
        Ok(SameArtifactSignerResponse {
            same: same_artifact_signer_device(&request.left, &request.right),
        })
    }
}

#[cfg(test)]
mod tests;
