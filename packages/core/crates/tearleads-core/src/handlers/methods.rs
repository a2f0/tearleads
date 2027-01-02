//! The methods of a service that do no more than hand their request on.

/// Writes each such method of a service's handler from one line:
///
/// - `name(Request) -> Response = answer;` answers with `answer(&request)`.
/// - `name(Request { field }) -> Response = read;` reads the artifact in
///   `field` with `read`, and answers with the value or the refusal.
macro_rules! methods {
    ($(
        $name:ident($request:ident $({ $field:ident })?) -> $response:ident = $answer:path;
    )+) => {$(
        fn $name(
            &self,
            request: tearleads_proto::v1::$request,
        ) -> Result<tearleads_proto::v1::$response, Self::Error> {
            $crate::handlers::methods::methods!(@answer request $($field)?, $answer)
        }
    )+};
    (@answer $request:ident, $answer:path) => {
        $answer(&$request)
    };
    (@answer $request:ident $field:ident, $answer:path) => {
        $crate::keying::read_artifact($request.$field.as_ref(), stringify!($field), $answer)
            .map($crate::handlers::answer::respond)
    };
}

pub(super) use methods;
