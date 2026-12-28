//! In-process native Rust sync effect driver, bounded push-event queue, and
//! cancellable headless background sync runner for C ABI v7.

pub(crate) mod abi;
pub(crate) mod background;
mod cold_start;
mod cold_start_pump;
pub(crate) mod events;
pub(crate) mod handle_mode;
mod http;
mod http_deliver;
#[cfg(feature = "test-support")]
pub mod parsers;
pub(crate) mod proto;
pub(crate) mod runtime;
mod worker;
mod ws_state;

#[cfg(test)]
mod concurrency_tests;
#[cfg(test)]
mod lifecycle_tests;
#[cfg(test)]
mod regression_tests;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod unit_tests;
