//! Shell command execution (`run_command`) with real-time last-line stdout/stderr streaming,
//! ANSI stripping, background job logging, timeout enforcement, and instant cancellation.

use crate::tools::{check_approval, ToolContext, ToolOutput};
use crate::{AgentError, AgentEvent};
use serde_json::{json, Value};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt};
use uuid::Uuid;

fn strip_ansi_and_control(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            if matches!(chars.peek(), Some('[')) {
                chars.next();
                for ch in chars.by_ref() {
                    if ch.is_ascii_alphabetic() || ch == '~' {
                        break;
                    }
                }
            }
            continue;
        }
        if !c.is_control() || c == '\t' {
            out.push(c);
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

async fn pump_stream<R: AsyncRead + Unpin>(
    mut reader: R,
    max_bytes: usize,
    events_tx: Option<tokio::sync::broadcast::Sender<AgentEvent>>,
    run_id: Option<String>,
    last_emit: Arc<Mutex<Instant>>,
) -> Vec<u8> {
    let mut collected = Vec::with_capacity(4096);
    let mut pending_line = String::new();
    let mut buf = [0u8; 2048];
    while let Ok(n) = reader.read(&mut buf).await {
        if n == 0 {
            break;
        }
        let slice = &buf[..n];
        if collected.len() < max_bytes {
            let take = (max_bytes - collected.len()).min(n);
            collected.extend_from_slice(&slice[..take]);
        }
        if events_tx.is_some() && run_id.is_some() {
            let chunk_str = String::from_utf8_lossy(slice);
            for ch in chunk_str.chars() {
                if ch == '\n' || ch == '\r' {
                    let clean = strip_ansi_and_control(&pending_line);
                    pending_line.clear();
                    if !clean.is_empty() {
                        let should_emit = last_emit
                            .lock()
                            .map(|mut t| {
                                if t.elapsed() >= Duration::from_millis(280) {
                                    *t = Instant::now();
                                    true
                                } else {
                                    false
                                }
                            })
                            .unwrap_or(false);
                        if should_emit {
                            if let (Some(tx), Some(rid)) = (&events_tx, &run_id) {
                                let clipped: String = clean.chars().take(160).collect();
                                let _ = tx.send(AgentEvent::ToolProgress {
                                    run_id: rid.clone(),
                                    tool: "run_command".to_string(),
                                    live_line: clipped,
                                });
                            }
                        }
                    }
                } else if pending_line.len() < 1024 {
                    pending_line.push(ch);
                }
            }
        }
    }
    let tail = strip_ansi_and_control(&pending_line);
    if !tail.is_empty() {
        if let (Some(tx), Some(rid)) = (&events_tx, &run_id) {
            let clipped: String = tail.chars().take(160).collect();
            let _ = tx.send(AgentEvent::ToolProgress {
                run_id: rid.clone(),
                tool: "run_command".to_string(),
                live_line: clipped,
            });
        }
    }
    collected
}

pub(crate) async fn exec_run_command(
    ctx: &ToolContext,
    raw_args: &str,
    args: &Value,
) -> Result<ToolOutput, AgentError> {
    check_approval(ctx, "run_command", raw_args, true).await?;
    let cmd_str = args
        .get("command")
        .and_then(Value::as_str)
        .ok_or_else(|| AgentError::Tool("missing command".into()))?;
    let background = args.get("background").and_then(Value::as_bool).unwrap_or(false);
    let timeout_secs = args
        .get("timeoutSecs")
        .and_then(Value::as_u64)
        .unwrap_or(60)
        .clamp(5, 180);

    if background {
        let log_dir = ctx
            .data_dir
            .as_ref()
            .map(|d| d.join("job_logs"))
            .unwrap_or_else(|| std::env::temp_dir().join("mweft-jobs"));
        let _ = std::fs::create_dir_all(&log_dir);
        let job_id = format!("job-{}", &Uuid::new_v4().simple().to_string()[..10]);
        let log_path = log_dir.join(format!("{job_id}.log"));
        let out_file = std::fs::File::create(&log_path).map_err(|e| AgentError::Tool(e.to_string()))?;
        let err_file = out_file.try_clone().map_err(|e| AgentError::Tool(e.to_string()))?;

        #[cfg(windows)]
        let mut cmd = {
            let mut c = tokio::process::Command::new("powershell.exe");
            c.args(["-NoProfile", "-NonInteractive", "-Command", cmd_str]);
            c.creation_flags(0x0800_0000);
            c
        };
        #[cfg(not(windows))]
        let mut cmd = {
            let mut c = tokio::process::Command::new("sh");
            c.args(["-c", cmd_str]);
            c
        };
        cmd.current_dir(&ctx.workspace_root)
            .stdout(Stdio::from(out_file))
            .stderr(Stdio::from(err_file));
        let child = cmd.spawn().map_err(|e| AgentError::Tool(e.to_string()))?;
        let pid = child.id().unwrap_or(0);
        return Ok(ToolOutput::plain(
            json!({
                "background": true,
                "jobId": job_id,
                "pid": pid,
                "logPath": log_path.to_string_lossy(),
            })
            .to_string(),
        ));
    }

    #[cfg(windows)]
    let mut cmd = {
        let mut c = tokio::process::Command::new("powershell.exe");
        c.args(["-NoProfile", "-NonInteractive", "-Command", cmd_str])
            .current_dir(&ctx.workspace_root)
            .creation_flags(0x0800_0000);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = tokio::process::Command::new("sh");
        c.args(["-c", cmd_str]).current_dir(&ctx.workspace_root);
        c
    };
    cmd.kill_on_drop(true)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| AgentError::Tool(e.to_string()))?;
    let mut cancel_watch = ctx.cancel_rx.clone();
    if cancel_watch.as_ref().map(|rx| *rx.borrow()).unwrap_or(false) {
        let _ = child.kill().await;
        return Err(AgentError::Cancelled);
    }

    let last_emit = Arc::new(Mutex::new(Instant::now() - Duration::from_secs(1)));
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let ev_tx = ctx.events_tx.clone();
    let rid = ctx.run_id.clone();

    let out_task = tokio::spawn({
        let le = last_emit.clone();
        let tx = ev_tx.clone();
        let r = rid.clone();
        async move {
            match stdout_pipe {
                Some(p) => pump_stream(p, 64_000, tx, r, le).await,
                None => Vec::new(),
            }
        }
    });
    let err_task = tokio::spawn(async move {
        match stderr_pipe {
            Some(p) => pump_stream(p, 24_000, ev_tx, rid, last_emit).await,
            None => Vec::new(),
        }
    });

    let status = tokio::select! {
        _ = async {
            if let Some(ref mut rx) = cancel_watch {
                while rx.changed().await.is_ok() {
                    if *rx.borrow() {
                        return;
                    }
                }
            }
            std::future::pending::<()>().await;
        } => {
            let _ = child.kill().await;
            out_task.abort();
            err_task.abort();
            return Err(AgentError::Cancelled);
        }
        res = tokio::time::timeout(Duration::from_secs(timeout_secs), child.wait()) => {
            match res {
                Ok(Ok(st)) => st,
                Ok(Err(e)) => {
                    out_task.abort();
                    err_task.abort();
                    return Err(AgentError::Tool(e.to_string()));
                }
                Err(_) => {
                    let _ = child.kill().await;
                    out_task.abort();
                    err_task.abort();
                    return Err(AgentError::Tool(format!("command timed out after {timeout_secs}s")));
                }
            }
        }
    };

    let out_bytes = out_task.await.unwrap_or_default();
    let err_bytes = err_task.await.unwrap_or_default();
    let stdout = String::from_utf8_lossy(&out_bytes);
    let stderr = String::from_utf8_lossy(&err_bytes);
    let combined = format!(
        "exit={}\n{}{}",
        status.code().unwrap_or(-1),
        stdout.chars().take(10000).collect::<String>(),
        if stderr.is_empty() {
            String::new()
        } else {
            format!("\nSTDERR:\n{}", stderr.chars().take(2500).collect::<String>())
        }
    );
    Ok(ToolOutput::plain(combined))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ApprovalMode;

    #[tokio::test]
    async fn run_command_streams_live_lines_and_aborts_immediately_on_cancel() {
        let dir = std::env::temp_dir().join(format!("weft-cmd-test-{}", Uuid::new_v4().simple()));
        let _ = std::fs::create_dir_all(&dir);
        let db = weft_storage::WeftDb::open(dir.join("test.db")).unwrap();
        let mem = weft_memory::MemoryService::new(db);
        let (ev_tx, mut ev_rx) = tokio::sync::broadcast::channel(32);
        let (tx, rx) = tokio::sync::watch::channel(false);
        let ctx = ToolContext {
            owner_id: "o".into(),
            conversation_id: "c".into(),
            workspace_root: dir.clone(),
            memory: mem,
            db: None,
            data_dir: Some(dir.clone()),
            approval_mode: ApprovalMode::AllowAll,
            approval_decider: None,
            phone_handler: None,
            browser_panel_handler: None,
            mcp_tools: vec![],
            endpoint: None,
            is_subagent: false,
            cancel_rx: Some(rx),
            events_tx: Some(ev_tx),
            run_id: Some("run-stream-test".into()),
        };

        // 1. Live output streaming check
        let echo_cmd = if cfg!(windows) { "Write-Output 'LIVE_PROGRESS_LINE_42'" } else { "echo LIVE_PROGRESS_LINE_42" };
        let args = json!({ "command": echo_cmd, "timeoutSecs": 15 });
        let res = exec_run_command(&ctx, &args.to_string(), &args).await.expect("echo ok");
        assert!(res.text.contains("LIVE_PROGRESS_LINE_42"));
        let mut saw_progress = false;
        while let Ok(ev) = ev_rx.try_recv() {
            if let AgentEvent::ToolProgress { live_line, .. } = ev {
                if live_line.contains("LIVE_PROGRESS_LINE_42") {
                    saw_progress = true;
                }
            }
        }
        assert!(saw_progress, "expected ToolProgress live line event");

        // 2. Instant cancel abort check
        let sleep_cmd = if cfg!(windows) { "Start-Sleep -Seconds 10; Write-Output done" } else { "sleep 10" };
        let args2 = json!({ "command": sleep_cmd, "timeoutSecs": 20 });
        let raw2 = args2.to_string();
        let t0 = Instant::now();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(250)).await;
            let _ = tx.send(true);
        });
        let res2 = exec_run_command(&ctx, &raw2, &args2).await;
        assert!(matches!(res2, Err(AgentError::Cancelled)), "expected Cancelled, got {res2:?}");
        assert!(t0.elapsed() < Duration::from_millis(2000), "abort took too long: {:?}", t0.elapsed());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
