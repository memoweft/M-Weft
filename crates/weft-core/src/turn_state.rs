use serde::{Deserialize, Serialize};
use std::collections::VecDeque;

pub const MAX_QUEUED_TURNS: usize = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TurnPhase {
    Idle,
    Running,
    Steering,
    Cancelling,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedTurn {
    pub id: String,
    pub text: String,
    pub queued_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SteerPayload {
    pub id: String,
    pub text: String,
}

/// Deterministic, non-deadlocking conversation turn coordinator.
/// Supports instant interruption, mid-run steering injection, FIFO turn queuing,
/// and clean cancellation returning drafts back to the composer.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnCoordinator {
    pub phase: TurnPhase,
    pub active_run_id: Option<String>,
    pub pending_steer: Option<SteerPayload>,
    pub queue: VecDeque<QueuedTurn>,
}

impl Default for TurnCoordinator {
    fn default() -> Self {
        Self::new()
    }
}

impl TurnCoordinator {
    pub fn new() -> Self {
        Self {
            phase: TurnPhase::Idle,
            active_run_id: None,
            pending_steer: None,
            queue: VecDeque::new(),
        }
    }

    pub fn start_run(&mut self, run_id: impl Into<String>) -> bool {
        if self.phase != TurnPhase::Idle {
            return false;
        }
        self.phase = TurnPhase::Running;
        self.active_run_id = Some(run_id.into());
        self.pending_steer = None;
        true
    }

    /// Inject a high-priority steering instruction during an active run.
    pub fn steer(&mut self, id: impl Into<String>, text: impl Into<String>) -> Result<(), &'static str> {
        let clean = text.into().trim().to_string();
        if clean.is_empty() {
            return Err("EMPTY_STEER");
        }
        if !matches!(self.phase, TurnPhase::Running | TurnPhase::Steering) {
            return Err("NO_ACTIVE_RUN");
        }
        self.phase = TurnPhase::Steering;
        self.pending_steer = Some(SteerPayload {
            id: id.into(),
            text: clean,
        });
        Ok(())
    }

    /// Cancel an unconsumed steer and return its text back to the composer.
    pub fn cancel_steer(&mut self) -> Option<String> {
        let taken = self.pending_steer.take();
        if self.phase == TurnPhase::Steering {
            self.phase = TurnPhase::Running;
        }
        taken.map(|s| s.text)
    }

    /// Enqueue a follow-up turn while busy (FIFO, bounded to MAX_QUEUED_TURNS).
    pub fn enqueue(&mut self, id: impl Into<String>, text: impl Into<String>, now_ms: i64) -> Result<(), &'static str> {
        let clean = text.into().trim().to_string();
        if clean.is_empty() {
            return Err("EMPTY_TURN");
        }
        if self.queue.len() >= MAX_QUEUED_TURNS {
            return Err("QUEUE_FULL");
        }
        self.queue.push_back(QueuedTurn {
            id: id.into(),
            text: clean,
            queued_at_ms: now_ms,
        });
        Ok(())
    }

    /// Promote a queued turn into an immediate steer (cancels current step and steers).
    pub fn promote_queued_to_steer(&mut self, queued_id: &str) -> Result<SteerPayload, &'static str> {
        let pos = self
            .queue
            .iter()
            .position(|q| q.id == queued_id)
            .ok_or("NOT_FOUND")?;
        let item = self.queue.remove(pos).ok_or("NOT_FOUND")?;
        if !matches!(self.phase, TurnPhase::Running | TurnPhase::Steering) {
            self.queue.push_front(item);
            return Err("NO_ACTIVE_RUN");
        }
        let payload = SteerPayload {
            id: item.id,
            text: item.text,
        };
        self.phase = TurnPhase::Steering;
        self.pending_steer = Some(payload.clone());
        Ok(payload)
    }

    /// Cancel a queued item and return its text back to the user's composer input.
    pub fn cancel_queued(&mut self, queued_id: &str) -> Option<String> {
        let pos = self.queue.iter().position(|q| q.id == queued_id)?;
        self.queue.remove(pos).map(|q| q.text)
    }

    /// Request immediate hard abort of the active run (never deadlocks even if already idle).
    pub fn request_cancel(&mut self) -> bool {
        if self.phase == TurnPhase::Idle {
            return false;
        }
        self.phase = TurnPhase::Cancelling;
        true
    }

    /// Complete or abort the active run; pops the next queued turn (or pending steer) if any.
    pub fn finish_run(&mut self, cancelled: bool) -> Option<QueuedTurn> {
        self.active_run_id = None;
        let steer = self.pending_steer.take();
        self.phase = TurnPhase::Idle;

        if cancelled {
            // Hard cancel clears pending steer and lets user decide on remaining queue cleanly.
            return None;
        }
        if let Some(s) = steer {
            return Some(QueuedTurn {
                id: s.id,
                text: s.text,
                queued_at_ms: 0,
            });
        }
        self.queue.pop_front()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn turn_coordinator_handles_queue_promote_cancel_and_recovery_without_deadlock() {
        let mut tc = TurnCoordinator::new();
        assert!(tc.start_run("run-1"));
        assert!(!tc.start_run("run-dup"));

        tc.enqueue("q1", "先看日志", 1000).unwrap();
        tc.enqueue("q2", "再跑测试", 1001).unwrap();
        assert_eq!(tc.cancel_queued("q2").as_deref(), Some("再跑测试"));

        let steered = tc.promote_queued_to_steer("q1").unwrap();
        assert_eq!(steered.text, "先看日志");
        assert_eq!(tc.phase, TurnPhase::Steering);

        // Cancel steer returns text to composer and restores Running cleanly
        assert_eq!(tc.cancel_steer().as_deref(), Some("先看日志"));
        assert_eq!(tc.phase, TurnPhase::Running);

        // Hard cancel transitions cleanly to Idle and allows immediate next run
        assert!(tc.request_cancel());
        assert!(tc.finish_run(true).is_none());
        assert_eq!(tc.phase, TurnPhase::Idle);
        assert!(tc.start_run("run-2"));
    }
}
