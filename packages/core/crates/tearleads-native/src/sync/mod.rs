//! In-process native Rust sync effect driver, bounded push-event queue, and
//! cancellable headless background sync runner for C ABI v7.

pub(crate) mod abi;
pub(crate) mod background;
mod cold_start;
mod cold_start_pump;
pub(crate) mod events;
mod http;
pub(crate) mod proto;
pub(crate) mod runtime;
mod worker;

#[cfg(test)]
mod tests;
#[cfg(test)]
mod unit_tests;
