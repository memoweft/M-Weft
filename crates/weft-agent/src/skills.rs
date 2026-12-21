//! Dynamic `SKILL.md` discovery & loading engine.
//! Replaces single-format hardcoded Rust tools with composable Markdown skills + shell scripts.

use serde::Serialize;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillSummary {
    pub name: String,
    pub description: String,
    pub path: String,
}

pub fn ensure_starter_skills(data_dir: &Path) {
    let skills_root = data_dir.join("skills");
    if skills_root.exists() {
        return;
    }
    let starters = [
        (
            "document-reader",
            r#"---
name: document-reader
description: Read PDF, Word (.docx), Excel (.xlsx), CSV, and PowerPoint files locally without hardcoded host parsers.
---

# Local Document Reader

Use `run_command` to inspect document formats cleanly rather than guessing binary content:

- **PDF**: Prefer `pdftotext "<path>" -` or Python `python -c "import pypdf; ..."` / `fitz` (PyMuPDF). If only OCR is needed on scanned PDFs, convert pages or inspect via vision.
- **Word (.docx)**: Use Python `python-docx` (`docx.Document`) or extract `word/document.xml` via `Expand-Archive`.
- **Excel (.xlsx/.csv)**: Read CSV directly with `read_file`; for `.xlsx`, use `python -c "import openpyxl; ..."`.
- Keep extracted output bounded and summarize relevant sections rather than dumping raw MBs into context.
"#,
        ),
        (
            "edge-chrome-cdp",
            r#"---
name: edge-chrome-cdp
description: Control the user's real Edge or Chrome browser tabs with preserved sessions via browser_* tools.
---

# Real Edge / Chrome Browser Workflow

- Call `browser_status` first to check running debug tabs or detected Edge/Chrome binaries.
- Use `browser_open(url)` to navigate, `browser_snapshot` to inspect clickable element refs (`e1`, `e2`...), and `browser_click` / `browser_type` / `browser_read` to interact directly.
- If a page requires manual user login or QR scan, ask the user to finish signing in inside the Edge/Chrome window and then continue in the same tab.
- To attach M-Weft directly to your daily Edge/Chrome window, launch Edge/Chrome with `--remote-debugging-port=9222`.
"#,
        ),
        (
            "mcp-extensions",
            r#"---
name: mcp-extensions
description: Discover, configure, and invoke external MCP servers stored in mcp.json for databases, web, GitHub, or custom capabilities.
---

# Extending M-Weft with MCP Servers

M-Weft reads standard Cursor/Claude-compatible JSON from `<data_dir>/mcp.json` or `<workspace>/.mweft/mcp.json`:

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "D:/Docs"]
    }
  }
}
```

Use `mcp_list_servers` to check active MCP servers and registered tools, and invoke any `mcp__<server>__<tool>` directly or via `mcp_call`.
"#,
        ),
    ];

    for (dir_name, content) in starters {
        let dir = skills_root.join(dir_name);
        if std::fs::create_dir_all(&dir).is_ok() {
            let _ = std::fs::write(dir.join("SKILL.md"), content);
        }
    }
}

fn parse_frontmatter(raw: &str, fallback_name: &str) -> (String, String) {
    let mut name = fallback_name.to_string();
    let mut desc = String::new();
    let trimmed = raw.trim_start();
    if let Some(rest) = trimmed.strip_prefix("---") {
        if let Some(end) = rest.find("\n---") {
            let yaml = &rest[..end];
            for line in yaml.lines() {
                if let Some((k, v)) = line.split_once(':') {
                    let key = k.trim();
                    let val = v.trim().trim_matches('"').trim_matches('\'');
                    if key == "name" && !val.is_empty() {
                        name = val.to_string();
                    } else if key == "description" && !val.is_empty() {
                        desc = val.to_string();
                    }
                }
            }
        }
    }
    if desc.is_empty() {
        desc = trimmed
            .lines()
            .find(|l| !l.trim().is_empty() && !l.trim().starts_with("---"))
            .unwrap_or("Local skill guide")
            .trim_start_matches('#')
            .trim()
            .chars()
            .take(140)
            .collect();
    }
    (name, desc)
}

fn user_home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
}

pub fn discover_skills(
    data_dir: Option<&Path>,
    workspace_root: Option<&Path>,
) -> Vec<SkillSummary> {
    let mut map: BTreeMap<String, SkillSummary> = BTreeMap::new();
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Some(home) = user_home_dir() {
        roots.push(home.join(".codex").join("skills"));
        roots.push(home.join(".claude").join("skills"));
        roots.push(home.join(".agents").join("skills"));
    }
    if let Some(d) = data_dir {
        roots.push(d.join("skills"));
    }
    if let Some(w) = workspace_root {
        roots.push(w.join(".mweft").join("skills"));
    }
    for root in roots {
        let Ok(entries) = std::fs::read_dir(&root) else {
            continue;
        };
        for entry in entries.flatten() {
            let p = entry.path();
            let skill_file = if p.is_dir() {
                p.join("SKILL.md")
            } else if p.extension().and_then(|s| s.to_str()) == Some("md") {
                p.clone()
            } else {
                continue;
            };
            if let Ok(raw) = std::fs::read_to_string(&skill_file) {
                let folder_name = p
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("skill");
                let (name, description) = parse_frontmatter(&raw, folder_name);
                map.insert(
                    name.clone(),
                    SkillSummary {
                        name,
                        description,
                        path: skill_file.to_string_lossy().to_string(),
                    },
                );
            }
        }
    }
    map.into_values().collect()
}

pub fn load_skill(
    name: &str,
    data_dir: Option<&Path>,
    workspace_root: Option<&Path>,
) -> Result<(SkillSummary, String), String> {
    let needle = name.trim().to_lowercase();
    let skills = discover_skills(data_dir, workspace_root);
    let found = skills
        .iter()
        .find(|s| s.name.to_lowercase() == needle)
        .or_else(|| skills.iter().find(|s| s.name.to_lowercase().contains(&needle)))
        .or_else(|| {
            (!needle.is_empty()).then(|| {
                skills
                    .iter()
                    .find(|s| s.description.to_lowercase().contains(&needle))
            })
            .flatten()
        })
        .cloned()
        .ok_or_else(|| format!("skill `{name}` not found"))?;
    let content = std::fs::read_to_string(&found.path).map_err(|e| e.to_string())?;
    Ok((found, content))
}

pub fn catalog_prompt_section(
    data_dir: Option<&Path>,
    workspace_root: Option<&Path>,
) -> String {
    let skills = discover_skills(data_dir, workspace_root);
    if skills.is_empty() {
        return String::new();
    }
    let mut out = String::from("\n\n## Available Local Skills (Call `load_skill` before using specialized workflows)\n");
    for s in skills.into_iter().take(24) {
        out.push_str(&format!("- {}: {}\n", s.name, s.description));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn starter_skills_seed_and_load_cleanly() {
        let dir = std::env::temp_dir().join(format!("mweft-skills-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        ensure_starter_skills(&dir);
        let list = discover_skills(Some(&dir), None);
        assert!(list.iter().any(|s| s.name == "document-reader"));
        assert!(list.iter().any(|s| s.name == "edge-chrome-cdp"));
        let (meta, content) = load_skill("document-reader", Some(&dir), None).unwrap();
        assert_eq!(meta.name, "document-reader");
        assert!(content.contains("PDF"));
        // Keyword match against description works when user calls short alias
        let (meta_by_desc, _) = load_skill("PowerPoint", Some(&dir), None).unwrap();
        assert_eq!(meta_by_desc.name, "document-reader");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
