//! The seeding commands in an engine file without the Cargo feature `dev-services`,
//! such as the one that the app downloads: it refuses them.

use tearleads_proto::engine::v1::{
    SeedLocalContinuityRequest, SeedLocalContinuityResponse, SeedLocalSyncRefusalsRequest,
    SeedLocalSyncRefusalsResponse, SeedVerifyLocalRequest, SeedVerifyLocalResponse,
};
use tearleads_proto::v1::ErrorCode;

use crate::host_bridge::EngineHostCallbacks;
use crate::proto_dispatch::{EngineDispatchCtx, EngineProtoError};

fn not_in_this_file(method: &str) -> EngineProtoError {
    EngineProtoError {
        code: ErrorCode::Unimplemented,
        message: format!("{method} is only in the engine for development and the demo"),
    }
}

pub(crate) fn seed_local_continuity<H: EngineHostCallbacks>(
    _: &mut EngineDispatchCtx<'_, H>,
    _: SeedLocalContinuityRequest,
) -> Result<SeedLocalContinuityResponse, EngineProtoError> {
    Err(not_in_this_file("SeedLocalContinuity"))
}

pub(crate) fn seed_local_sync_refusals<H: EngineHostCallbacks>(
    _: &mut EngineDispatchCtx<'_, H>,
    _: &SeedLocalSyncRefusalsRequest,
) -> Result<SeedLocalSyncRefusalsResponse, EngineProtoError> {
    Err(not_in_this_file("SeedLocalSyncRefusals"))
}

pub(crate) fn seed_verify_local<H: EngineHostCallbacks>(
    _: &mut EngineDispatchCtx<'_, H>,
    _: SeedVerifyLocalRequest,
) -> Result<SeedVerifyLocalResponse, EngineProtoError> {
    Err(not_in_this_file("SeedVerifyLocal"))
}
