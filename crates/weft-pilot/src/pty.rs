//! Native Windows ConPTY terminal support (replaces node-pty).

use crate::PilotError;
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use std::io::Read;

pub fn run_pty_command_capture(program: &str, args: &[&str], cwd: Option<&str>) -> Result<String, PilotError> {
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: 30,
            cols: 120,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| PilotError::Win32(format!("openpty failed: {e}")))?;

    let mut cmd = CommandBuilder::new(program);
    for a in args {
        cmd.arg(a);
    }
    if let Some(dir) = cwd {
        cmd.cwd(dir);
    }

    let mut child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| PilotError::Win32(format!("spawn_command failed: {e}")))?;
    drop(pair.slave);

    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| PilotError::Win32(format!("pty reader failed: {e}")))?;
    drop(pair.master);

    let _ = child.wait();
    let mut output = String::new();
    let _ = reader.read_to_string(&mut output);
    Ok(output)
}
