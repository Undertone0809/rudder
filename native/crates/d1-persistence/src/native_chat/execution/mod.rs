//! Private Rust ownership and durable provider-effect checkpoints for Native Chat.
//!
//! These APIs accept verified actors and typed in-process fences. They are not
//! HTTP DTOs and deliberately have no serde implementation.

mod checkpoint;
mod claim;
mod context;
mod diagnostic;
mod effect;
mod finalization;
pub(crate) mod hermes_progress;
mod lease;
mod native_stopping;
mod output;
mod stopping;
mod submission;
mod types;

pub use checkpoint::{
    CheckpointReceipt, CheckpointTransition, EffectKind, EffectPermit, advance_checkpoint,
    current_checkpoint, current_stopping_checkpoint,
};
pub use claim::{ClaimedExecution, claim, claim_with_preflight};
pub use diagnostic::record_execution_diagnostic;
pub use effect::{
    AuthorizedEffect, EffectDispatch, authorize_effect, prepare_claude_combined_input,
};
pub use finalization::{
    NativeProviderKind, NativeProviderStatus, NativeProviderTurnReceipt, finalize, finalize_failed,
    finalize_hermes, finalize_hermes_failed, finalize_hermes_prompt_error_stopped,
    finalize_hermes_stopped, finalize_hermes_stopped_before_submission, finalize_native,
    finalize_native_stopped, finalize_native_stopped_before_submission,
    finalize_output_limit_failure, finalize_pi, finalize_pi_stopped,
    finalize_pi_stopped_before_submission, finalize_stopped, finalize_stopped_before_submission,
};
pub use hermes_progress::{HermesProgressCommit, record_hermes_progress};
pub use lease::{LeaseReceipt, renew_lease};
pub use native_stopping::{NativeInterruptPermit, NativeInterruptTarget, reserve_native_interrupt};
pub use output::{MAX_VISIBLE_OUTPUTS_PER_TURN, OutputCommit, record_visible_output};
pub use stopping::{
    InterruptPermit, StopIntent, advance_stopping_checkpoint, advance_stopping_hermes_session,
    advance_stopping_hermes_turn, bind_stopping_connection, observe_stop, renew_stopping_lease,
    reserve_interrupt,
};
pub use submission::{SubmissionInput, load_submission, validate_submission_source};
pub use types::{CheckpointSnapshot, ExecutionFence, ExecutionIdentity};

use crate::runtime_bindings::Error;
use rudder_runtime_core::native_chat::{NativeChatProtocolCheckpoint, NativeChatProvider};

pub type Result<T> = std::result::Result<T, Error>;

fn http(status: u16, message: impl Into<String>) -> Error {
    Error::Http(status, message.into())
}

const NATIVE_WRITE_MARKER: &str = "native_chat:execution";
const GENERATION_CONTROL_LEASE_SECONDS: f64 = 30.0;
const RUN_EXECUTION_LEASE_SECONDS: f64 = 60.0;

pub(super) fn runtime_provider(runtime: &str) -> Option<NativeChatProvider> {
    use NativeChatProvider::*;
    Some(match runtime {
        "codex_local" => CodexLocal,
        "hermes_local" => HermesLocal,
        "pi_local" => PiLocal,
        "claude_local" => ClaudeLocal,
        "cursor" | "cursor_local" => CursorLocal,
        "opencode_local" => OpenCodeLocal,
        _ => return None,
    })
}

// Project an opaque session locator only. The caller separately checks phase,
// provider, persisted selector validity and ownership for its operation.
pub(super) fn session_id(
    checkpoint: &NativeChatProtocolCheckpoint,
    provider: NativeChatProvider,
) -> Option<&str> {
    use NativeChatProvider::*;
    match provider {
        CodexLocal => checkpoint.thread_id(),
        HermesLocal => checkpoint.hermes_session().map(|s| s.as_str()),
        PiLocal => checkpoint.pi_session().map(|s| s.session_id.as_str()),
        ClaudeLocal => checkpoint.claude_session().map(|s| s.as_str()),
        CursorLocal => checkpoint.cursor_session().map(|s| s.as_str()),
        OpenCodeLocal => checkpoint.opencode_session().map(|s| s.as_str()),
    }
}
