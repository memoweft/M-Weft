//! Persistent native Windows ConPTY terminal manager (replaces node-pty).
//! Supports spawning interactive shells/processes, writing stdin, reading incremental output,
//! listing active sessions, and cleanly terminating sessions across agent turns.

use crate::PilotError;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

const MAX_BUFFER_BYTES: usize = 65_536;
const MAX_SESSIONS: usize = 8;

static NEXT_PTY_ID: AtomicU64 = AtomicU64::new(1);

struct PtySession {
    id: String,
    program: String,
    cwd: Option<String>,
    pid: Option<u32>,
    _master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn Child + Send + Sync>,
    buffer: Arc<Mutex<Vec<u8>>>,
    read_cursor: usize,
    alive: Arc<AtomicBool>,
    created_at: Instant,
}

static PTY_REGISTRY: LazyLock<Mutex<HashMap<String, PtySession>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PtySessionInfo {
    pub session_id: String,
    pub program: String,
    pub cwd: Option<String>,
    pub pid: Option<u32>,
    pub alive: bool,
    pub uptime_secs: u64,
    pub buffered_bytes: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyReadResult {
    pub session_id: String,
    pub alive: bool,
    pub output: String,
}

fn strip_ansi_basic(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            if matches!(chars.peek(), Some('[')) {
                chars.next();
                for nc in chars.by_ref() {
                    if ('@'..='~').contains(&nc) {
                        break;
                    }
                }
            } else if matches!(chars.peek(), Some(']')) {
                chars.next();
                for nc in chars.by_ref() {
                    if nc == '\x07' {
                        break;
                    }
                }
            }
            continue;
        }
        if c != '\r' {
            out.push(c);
        }
    }
    out
}

pub fn pty_start(
    program: Option<&str>,
    args: &[String],
    cwd: Option<&str>,
    cols: Option<u16>,
    rows: Option<u16>,
) -> Result<PtySessionInfo, PilotError> {
    {
        let mut reg = PTY_REGISTRY.lock().unwrap_or_else(|p| p.into_inner());
        reg.retain(|_, s| s.alive.load(Ordering::Relaxed) || s.created_at.elapsed() < Duration::from_secs(600));
        if reg.len() >= MAX_SESSIONS {
            return Err(PilotError::Win32(format!(
                "maximum active PTY sessions reached ({MAX_SESSIONS}); close an unused session first"
            )));
        }
    }

    let prog = program
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(if cfg!(windows) { "powershell.exe" } else { "sh" })
        .to_string();

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: rows.unwrap_or(30).clamp(10, 120),
            cols: cols.unwrap_or(120).clamp(40, 240),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| PilotError::Win32(format!("openpty failed: {e}")))?;

    let mut cmd = CommandBuilder::new(&prog);
    if args.is_empty() && prog.eq_ignore_ascii_case("powershell.exe") {
        cmd.arg("-NoLogo");
        cmd.arg("-NoProfile");
    } else {
        for a in args {
            cmd.arg(a);
        }
    }
    if let Some(dir) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
        cmd.cwd(dir);
    }

    let child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| PilotError::Win32(format!("pty spawn `{prog}` failed: {e}")))?;
    drop(pair.slave);

    let pid = child.process_id();
    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| PilotError::Win32(format!("pty reader failed: {e}")))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| PilotError::Win32(format!("pty writer failed: {e}")))?;

    let buffer = Arc::new(Mutex::new(Vec::<u8>::with_capacity(4096)));
    let alive = Arc::new(AtomicBool::new(true));
    let buf_bg = buffer.clone();
    let alive_bg = alive.clone();

    std::thread::spawn(move || {
        let mut chunk = [0u8; 4096];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) | Err(_) => {
                    alive_bg.store(false, Ordering::Relaxed);
                    break;
                }
                Ok(n) => {
                    let mut g = buf_bg.lock().unwrap_or_else(|p| p.into_inner());
                    g.extend_from_slice(&chunk[..n]);
                    if g.len() > MAX_BUFFER_BYTES {
                        let drop_n = g.len() - MAX_BUFFER_BYTES;
                        g.drain(..drop_n);
                    }
                }
            }
        }
    });

    let id = format!("pty-{}", NEXT_PTY_ID.fetch_add(1, Ordering::Relaxed));
    let info = PtySessionInfo {
        session_id: id.clone(),
        program: prog.clone(),
        cwd: cwd.map(str::to_string),
        pid,
        alive: true,
        uptime_secs: 0,
        buffered_bytes: 0,
    };

    let mut reg = PTY_REGISTRY.lock().unwrap_or_else(|p| p.into_inner());
    reg.insert(
        id.clone(),
        PtySession {
            id,
            program: prog,
            cwd: cwd.map(str::to_string),
            pid,
            _master: pair.master,
            writer,
            child,
            buffer,
            read_cursor: 0,
            alive,
            created_at: Instant::now(),
        },
    );
    Ok(info)
}

pub fn pty_write(session_id: &str, input: &str, append_newline: bool) -> Result<usize, PilotError> {
    let mut reg = PTY_REGISTRY.lock().unwrap_or_else(|p| p.into_inner());
    let sess = reg
        .get_mut(session_id)
        .ok_or_else(|| PilotError::Win32(format!("unknown PTY session: {session_id}")))?;
    let payload = if append_newline && !input.ends_with('\n') && !input.ends_with('\r') {
        format!("{input}\r\n")
    } else {
        input.to_string()
    };
    sess.writer
        .write_all(payload.as_bytes())
        .map_err(|e| PilotError::Win32(format!("pty write failed: {e}")))?;
    let _ = sess.writer.flush();
    Ok(payload.len())
}

pub fn pty_read(session_id: &str, wait_ms: u64, full_buffer: bool) -> Result<PtyReadResult, PilotError> {
    let clamped_wait = wait_ms.min(5000);
    if clamped_wait > 0 {
        std::thread::sleep(Duration::from_millis(clamped_wait));
    }
    let mut reg = PTY_REGISTRY.lock().unwrap_or_else(|p| p.into_inner());
    let sess = reg
        .get_mut(session_id)
        .ok_or_else(|| PilotError::Win32(format!("unknown PTY session: {session_id}")))?;
    let alive = sess.alive.load(Ordering::Relaxed);
    let raw_slice = {
        let g = sess.buffer.lock().unwrap_or_else(|p| p.into_inner());
        let start = if full_buffer || sess.read_cursor > g.len() {
            0
        } else {
            sess.read_cursor
        };
        let bytes = g[start..].to_vec();
        sess.read_cursor = g.len();
        bytes
    };
    let clean = strip_ansi_basic(&String::from_utf8_lossy(&raw_slice));
    Ok(PtyReadResult {
        session_id: sess.id.clone(),
        alive,
        output: clean.chars().take(12_000).collect(),
    })
}

pub fn pty_list() -> Vec<PtySessionInfo> {
    let reg = PTY_REGISTRY.lock().unwrap_or_else(|p| p.into_inner());
    reg.values()
        .map(|s| PtySessionInfo {
            session_id: s.id.clone(),
            program: s.program.clone(),
            cwd: s.cwd.clone(),
            pid: s.pid,
            alive: s.alive.load(Ordering::Relaxed),
            uptime_secs: s.created_at.elapsed().as_secs(),
            buffered_bytes: s.buffer.lock().map(|b| b.len()).unwrap_or(0),
        })
        .collect()
}

pub fn pty_close(session_id: &str) -> Result<bool, PilotError> {
    let mut reg = PTY_REGISTRY.lock().unwrap_or_else(|p| p.into_inner());
    let Some(mut sess) = reg.remove(session_id) else {
        return Ok(false);
    };
    let _ = sess.child.kill();
    let _ = sess.child.wait();
    sess.alive.store(false, Ordering::Relaxed);
    Ok(true)
}

pub fn run_pty_command_capture(program: &str, args: &[&str], cwd: Option<&str>) -> Result<String, PilotError> {
    let arg_vec: Vec<String> = args.iter().map(|s| (*s).to_string()).collect();
    let info = pty_start(Some(program), &arg_vec, cwd, None, None)?;
    let res = pty_read(&info.session_id, 400, true)?;
    let _ = pty_close(&info.session_id);
    Ok(res.output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persistent_pty_start_write_read_close_round_trip() {
        let prog = if cfg!(windows) { "cmd.exe" } else { "sh" };
        let info = pty_start(Some(prog), &[], None, Some(100), Some(24)).unwrap();
        assert!(info.alive);
        assert!(pty_list().iter().any(|s| s.session_id == info.session_id));

        let _ = pty_write(&info.session_id, "echo MWEFT_PTY_OK", true).unwrap();
        let mut combined = String::new();
        for _ in 0..8 {
            let chunk = pty_read(&info.session_id, 180, false).unwrap();
            combined.push_str(&chunk.output);
            if combined.contains("MWEFT_PTY_OK") {
                break;
            }
        }
        assert!(
            combined.contains("MWEFT_PTY_OK"),
            "expected MWEFT_PTY_OK in PTY output, got: {combined}"
        );
        assert!(pty_close(&info.session_id).unwrap());
    }
}
