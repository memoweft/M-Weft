//! Shared pure-Rust domain core for M-Weft (织忆) across Windows, Android, iOS, watchOS, and Cloud.
//! Designed for zero-overhead native usage and UniFFI cross-language bindings.

pub mod contracts;
pub mod crypto;
pub mod dpapi;
pub mod memory_types;
pub mod quality;
mod quality_rules;
pub mod retention;
pub mod secrets;
pub mod turn_state;

pub use memory_types::*;
pub use quality::*;
pub use retention::*;
pub use secrets::*;
pub use turn_state::*;
