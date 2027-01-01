#![allow(clippy::unwrap_used)]

use super::{call_rpc, decode_rpc_response, dispatch_encoded_rpc, encode_rpc_result};
use crate::Message as _;
use crate::v1::{
    ErrorCode, ErrorResponse, PingRequest, PingResponse, RpcRequest, RpcResponse, rpc_response,
};

fn refusal(code: ErrorCode, message: &str) -> ErrorResponse {
    ErrorResponse {
        code: code.into(),
        message: message.to_owned(),
    }
}

/// Answers `Ping` with the method and the message, and refuses any other method.
fn route(request: &RpcRequest) -> RpcResponse {
    let result = if request.method == "Ping" {
        let ping = PingRequest::decode(request.payload.as_slice()).unwrap();
        let message = format!("{} {}", request.method, ping.message);
        let core_version = String::new();
        Ok(PingResponse {
            message,
            core_version,
        }
        .encode_to_vec())
    } else {
        Err(format!("no {}", request.method))
    };
    encode_rpc_result(result, |_| ErrorCode::Unimplemented)
}

fn call(method: &str) -> Result<Result<PingResponse, ErrorResponse>, String> {
    let request = PingRequest {
        message: "hello".to_owned(),
    };
    call_rpc(|bytes| dispatch_encoded_rpc(bytes, route), method, &request)
}

#[test]
fn a_call_returns_the_message_or_the_refusal_of_the_service() {
    assert_eq!(call("Ping").unwrap().unwrap().message, "Ping hello");
    assert_eq!(
        call("Pong").unwrap().unwrap_err(),
        refusal(ErrorCode::Unimplemented, "no Pong")
    );
}

#[test]
fn bytes_that_are_not_a_request_are_refused_without_a_route() {
    let answer = dispatch_encoded_rpc(&[0xff], |_| unreachable!());
    let err = decode_rpc_response::<()>(&answer).unwrap().unwrap_err();
    assert_eq!(err.code, i32::from(ErrorCode::DecodeError));
    let cause = RpcRequest::decode([0xff].as_slice()).unwrap_err();
    assert_eq!(err.message, format!("failed to decode request: {cause}"));
}

#[test]
fn a_malformed_answer_is_not_taken_for_a_refusal() {
    let bad_payload = RpcResponse {
        result: Some(rpc_response::Result::Payload(vec![0xff])),
    };
    for (answer, problem) in [
        (vec![0xff], "invalid RpcResponse: "),
        (bad_payload.encode_to_vec(), "invalid payload: "),
        (Vec::new(), "empty RpcResponse"),
    ] {
        let err = decode_rpc_response::<PingResponse>(&answer).unwrap_err();
        assert!(err.starts_with(problem), "{err}");
    }
}
