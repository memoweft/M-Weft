//! Universal Windows application discovery and launch via built-in aliases,
//! Start Menu / Desktop `.lnk` / `.url` scan, App Paths registry, and ShellExecuteW.

use crate::PilotError;
use std::path::{Path, PathBuf};

const APP_ALIASES: &[(&[&str], &[&str], &[&str])] = &[
    (
        &["cloudmusic", "netease", "网易云", "网易云音乐", "music"],
        &["网易云音乐", "cloudmusic"],
        &["orpheus://", "cloudmusic.exe"],
    ),
    (
        &["wechat", "weixin", "微信"],
        &["微信", "wechat", "weixin"],
        &["WeChat.exe", "Weixin.exe"],
    ),
    (&["qq", "tim"], &["qq", "tim"], &["QQ.exe", "TIM.exe"]),
    (
        &["qqmusic", "qq音乐"],
        &["qq音乐", "qqmusic"],
        &["QQMusic.exe"],
    ),
    (
        &["feishu", "lark", "飞书"],
        &["飞书", "feishu", "lark"],
        &["Feishu.exe", "Lark.exe"],
    ),
    (
        &["dingtalk", "钉钉"],
        &["钉钉", "dingtalk"],
        &["DingTalk.exe"],
    ),
    (&["wps", "wps office"], &["wps", "wps office"], &["wps.exe"]),
    (
        &["vscode", "code", "visual studio code"],
        &["visual studio code", "code"],
        &["code.cmd", "Code.exe"],
    ),
    (
        &["chrome", "google chrome", "谷歌浏览器"],
        &["google chrome", "chrome"],
        &["chrome.exe"],
    ),
    (
        &["edge", "msedge", "microsoft edge", "浏览器"],
        &["microsoft edge", "edge"],
        &["msedge.exe"],
    ),
    (
        &["jianying", "capcut", "剪映"],
        &["剪映专业版", "剪映", "capcut"],
        &["JianyingPro.exe"],
    ),
    (&["notepad", "记事本"], &[], &["notepad.exe"]),
    (&["calc", "calculator", "计算器"], &[], &["calc.exe"]),
    (&["mspaint", "paint", "画图"], &[], &["mspaint.exe"]),
    (&["explorer", "文件资源管理器"], &[], &["explorer.exe"]),
    (&["cmd", "命令提示符"], &[], &["cmd.exe"]),
    (&["powershell", "pwsh"], &[], &["powershell.exe"]),
    (&["taskmgr", "任务管理器"], &[], &["taskmgr.exe"]),
    (&["settings", "系统设置"], &[], &["ms-settings:"]),
];

fn collect_shortcuts_in(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth > 4 || !dir.is_dir() {
        return;
    }
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in rd.flatten() {
        let p = entry.path();
        if p.is_dir() {
            collect_shortcuts_in(&p, depth + 1, out);
        } else if let Some(ext) = p.extension().and_then(|e| e.to_str()) {
            let lower = ext.to_ascii_lowercase();
            if lower == "lnk" || lower == "url" || lower == "appref-ms" {
                out.push(p);
            }
        }
    }
}

fn find_best_shortcut(terms: &[String]) -> Option<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Ok(pd) = std::env::var("ProgramData") {
        dirs.push(Path::new(&pd).join("Microsoft\\Windows\\Start Menu\\Programs"));
    }
    if let Ok(app) = std::env::var("APPDATA") {
        dirs.push(Path::new(&app).join("Microsoft\\Windows\\Start Menu\\Programs"));
    }
    if let Ok(up) = std::env::var("USERPROFILE") {
        dirs.push(Path::new(&up).join("Desktop"));
        dirs.push(Path::new(&up).join("OneDrive\\Desktop"));
    }
    let mut shortcuts = Vec::new();
    for d in &dirs {
        collect_shortcuts_in(d, 0, &mut shortcuts);
    }

    let mut best: Option<(i32, PathBuf)> = None;
    for path in shortcuts {
        let stem = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_lowercase();
        if stem.is_empty() || stem.contains("卸载") || stem.contains("uninstall") {
            continue;
        }
        for term in terms {
            if term.is_empty() {
                continue;
            }
            let score = if stem == *term {
                100
            } else if stem.starts_with(term) {
                75
            } else if stem.contains(term) {
                55
            } else {
                0
            };
            if score > 0 && best.as_ref().map(|(s, _)| score > *s).unwrap_or(true) {
                best = Some((score, path.clone()));
            }
        }
    }
    best.map(|(_, p)| p)
}

#[cfg(windows)]
fn lookup_app_paths_registry(exe_name: &str) -> Option<String> {
    use windows::core::HSTRING;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER,
        HKEY_LOCAL_MACHINE, KEY_READ, REG_SZ, REG_VALUE_TYPE,
    };

    let subkey = format!("SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\{exe_name}");
    let subkey_h = HSTRING::from(&subkey);
    for hive in [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER] {
        let mut hkey = HKEY::default();
        unsafe {
            if RegOpenKeyExW(hive, &subkey_h, 0, KEY_READ, &mut hkey).is_ok() {
                let mut kind = REG_VALUE_TYPE(0);
                let mut buf = [0u16; 512];
                let mut size = (buf.len() * 2) as u32;
                let ok = RegQueryValueExW(
                    hkey,
                    None,
                    None,
                    Some(&mut kind),
                    Some(buf.as_mut_ptr() as *mut u8),
                    Some(&mut size),
                )
                .is_ok();
                let _ = RegCloseKey(hkey);
                if ok && (kind == REG_SZ || kind.0 == 2) && size >= 2 {
                    let len = (size as usize / 2).saturating_sub(1);
                    let val = String::from_utf16_lossy(&buf[..len])
                        .trim_matches('"')
                        .trim()
                        .to_string();
                    if !val.is_empty() && Path::new(&val).exists() {
                        return Some(val);
                    }
                }
            }
        }
    }
    None
}

#[cfg(windows)]
fn shell_open_target(target: &str) -> Result<(), PilotError> {
    use windows::core::HSTRING;
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let op = HSTRING::from("open");
    let file = HSTRING::from(target);
    let inst = unsafe { ShellExecuteW(None, &op, &file, None, None, SW_SHOWNORMAL) };
    if (inst.0 as isize) <= 32 {
        return Err(PilotError::Win32(format!(
            "ShellExecuteW failed ({}) for target: {target}",
            inst.0 as isize
        )));
    }
    Ok(())
}

/// Launch any Windows app by alias, window reuse, Start Menu `.lnk`/`.url`, Registry App Paths, or executable.
#[cfg(windows)]
pub fn launch_app(app_id: &str) -> Result<String, PilotError> {
    let key = app_id.trim();
    if key.is_empty() {
        return Err(PilotError::Win32("empty appId".to_string()));
    }
    let lower = key.to_lowercase();

    let mut shortcut_terms = vec![lower.clone()];
    let mut exe_candidates: Vec<String> = Vec::new();
    for (aliases, terms, exes) in APP_ALIASES {
        if aliases.iter().any(|a| *a == lower) || terms.iter().any(|t| *t == lower) {
            for t in *terms {
                if !shortcut_terms.contains(&t.to_string()) {
                    shortcut_terms.push(t.to_string());
                }
            }
            for e in *exes {
                exe_candidates.push(e.to_string());
            }
        }
    }

    // 1. If a visible window already matches, bring it to foreground immediately
    for term in &shortcut_terms {
        if term.chars().count() >= 2 {
            if let Ok(Some(win)) = crate::win32_impl::focus_window_by_hint(term) {
                return Ok(format!("focused existing window: {}", win.title));
            }
        }
    }

    // 2. Direct path if passed
    if Path::new(key).exists() {
        shell_open_target(key)?;
        return Ok(key.to_string());
    }

    // 3. Start Menu / Desktop shortcuts (.lnk / .url) — works for NetEase, WeChat, WPS, etc.
    if let Some(shortcut) = find_best_shortcut(&shortcut_terms) {
        let s = shortcut.to_string_lossy().to_string();
        if shell_open_target(&s).is_ok() {
            return Ok(s);
        }
    }

    // 4. App Paths registry & known executables / URI schemes
    exe_candidates.push(key.to_string());
    if !lower.ends_with(".exe") && !lower.contains(':') {
        exe_candidates.push(format!("{key}.exe"));
    }
    for cand in &exe_candidates {
        if cand.contains(':') {
            if shell_open_target(cand).is_ok() {
                return Ok(cand.clone());
            }
            continue;
        }
        if let Some(full_path) = lookup_app_paths_registry(cand) {
            if shell_open_target(&full_path).is_ok() {
                return Ok(full_path);
            }
        }
        if std::process::Command::new(cand).spawn().is_ok() {
            return Ok(cand.clone());
        }
    }

    Err(PilotError::Win32(format!(
        "application not found on system: {key}"
    )))
}
