/// Initialization script injected before page scripts so the existing `personal-access-ui`
/// (`app.js`, `native-desktop.js`, `components/*`) operates seamlessly on Tauri 2 + Rust.
pub(crate) fn desktop_preload_bridge_script(version: &str) -> String {
    format!(
        r#"
(function () {{
  if (window.weftmateDesktop && window.mweftDesktop) return;
  const invoke = async (cmd, args) => {{
    const payloadArgs = args || {{}};
    try {{
      if (window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === 'function') {{
        return await window.__TAURI_INTERNALS__.invoke(cmd, payloadArgs);
      }}
    }} catch (_err) {{
      // Fall back to same-origin Rust desktop action endpoint below.
    }}
    try {{
      const res = await fetch('/personal/v1/desktop/action', {{
        method: 'POST',
        headers: {{ 'Content-Type': 'application/json' }},
        body: JSON.stringify({{ cmd, args: payloadArgs }}),
      }});
      const data = await res.json().catch(() => null);
      if (res.ok && data && data.ok) return data.result;
    }} catch (_err2) {{}}
    return null;
  }};
  const invokeWindow = (tauriCmd, fallbackCmd) => {{
    try {{
      if (window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === 'function') {{
        return Promise.resolve(window.__TAURI_INTERNALS__.invoke(tauriCmd, {{}})).catch(() => invoke(fallbackCmd));
      }}
    }} catch (_err) {{}}
    return invoke(fallbackCmd);
  }};
  const noopUnsub = () => () => {{}};
  const browserStateListeners = new Set();
  window.__weftEmitBrowserState = (state) => {{
    for (const cb of browserStateListeners) {{
      try {{ cb(state); }} catch (_e) {{}}
    }}
  }};

  let captionHost = null;
  function applyCaptionPalette(palette) {{
    if (!captionHost) return;
    const fg = (palette && palette.symbolColor) || '#1f2328';
    captionHost.style.setProperty('--weft-cap-fg', fg);
    const isLightIcon = /^#(?:[89a-f][0-9a-f]{{5}}|fff)/i.test(fg) || fg.includes('238') || fg.includes('241') || fg.includes('255');
    captionHost.style.setProperty('--weft-cap-hover', isLightIcon ? 'rgba(255,255,255,0.10)' : 'rgba(15,23,42,0.07)');
  }}

  function mountSeamlessWindowChrome() {{
    if (document.getElementById('weft-rust-caption-controls')) return;
    const style = document.createElement('style');
    style.id = 'weft-rust-caption-style';
    style.textContent = `
      #weft-rust-caption-controls {{
        position: fixed;
        top: 0;
        right: 0;
        height: 44px;
        z-index: 2147483646;
        display: flex;
        align-items: stretch;
        pointer-events: auto;
        user-select: none;
        -webkit-app-region: no-drag;
        app-region: no-drag;
        --weft-cap-fg: #1f2328;
        --weft-cap-hover: rgba(15, 23, 42, 0.07);
      }}
      :root[data-theme="dark"] #weft-rust-caption-controls,
      body.memory-fullscreen-active[data-memory-look="cosmos"] #weft-rust-caption-controls {{
        --weft-cap-fg: #e6ebf5;
        --weft-cap-hover: rgba(255, 255, 255, 0.11);
      }}
      #weft-rust-caption-controls button {{
        width: 46px;
        height: 44px;
        min-height: 0;
        border: 0;
        margin: 0;
        padding: 0;
        background: transparent;
        color: var(--weft-cap-fg);
        display: grid;
        place-items: center;
        cursor: default;
        -webkit-app-region: no-drag;
        app-region: no-drag;
        transition: background-color 120ms ease, color 120ms ease;
        outline: none;
      }}
      #weft-rust-caption-controls button:hover {{
        background: var(--weft-cap-hover);
      }}
      #weft-rust-caption-controls button.is-close:hover {{
        background: #c42b1c;
        color: #ffffff;
      }}
      #weft-rust-caption-controls svg {{
        width: 11px;
        height: 11px;
        stroke: currentColor;
        fill: none;
        stroke-width: 1.2;
        stroke-linecap: round;
        stroke-linejoin: round;
        pointer-events: none;
      }}
    `;
    (document.head || document.documentElement).appendChild(style);

    const MAX_ICON = '<svg viewBox="0 0 12 12"><rect x="1.75" y="1.75" width="8.5" height="8.5" rx="1"/></svg>';
    const RESTORE_ICON = '<svg viewBox="0 0 12 12"><rect x="1.75" y="3.25" width="7" height="7" rx="0.8"/><path d="M3.5 3.25V2.25a.75.75 0 0 1 .75-.75h5.25a.75.75 0 0 1 .75.75v5.25a.75.75 0 0 1-.75.75H8.75"/></svg>';

    captionHost = document.createElement('div');
    captionHost.id = 'weft-rust-caption-controls';
    captionHost.innerHTML = `
      <button type="button" data-win-act="min" title="最小化" aria-label="最小化">
        <svg viewBox="0 0 12 12"><line x1="1.5" y1="6" x2="10.5" y2="6"/></svg>
      </button>
      <button type="button" data-win-act="max" title="最大化" aria-label="最大化">
        ${{MAX_ICON}}
      </button>
      <button type="button" data-win-act="close" class="is-close" title="关闭" aria-label="关闭">
        <svg viewBox="0 0 12 12"><line x1="2" y1="2" x2="10" y2="10"/><line x1="10" y1="2" x2="2" y2="10"/></svg>
      </button>
    `;

    const maxBtn = captionHost.querySelector('button[data-win-act="max"]');
    const syncMaximizeUi = (isMax) => {{
      if (!maxBtn) return;
      const maximized = Boolean(isMax);
      const label = maximized ? '向下还原' : '最大化';
      maxBtn.title = label;
      maxBtn.setAttribute('aria-label', label);
      maxBtn.innerHTML = maximized ? RESTORE_ICON : MAX_ICON;
    }};
    const refreshMaximizeUi = () => invokeWindow('plugin:window|is_maximized', 'window_is_maximized').then((val) => {{
      if (typeof val === 'boolean') syncMaximizeUi(val);
    }});
    void refreshMaximizeUi();
    let resizeTimer = null;
    window.addEventListener('resize', () => {{
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {{
        void refreshMaximizeUi();
      }}, 120);
    }});

    captionHost.addEventListener('mousedown', (e) => {{
      e.stopPropagation();
    }});
    captionHost.addEventListener('click', (e) => {{
      const btn = e.target.closest('button[data-win-act]');
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      const act = btn.dataset.winAct;
      if (act === 'min') {{
        void invokeWindow('plugin:window|minimize', 'window_minimize');
      }} else if (act === 'max') {{
        void invokeWindow('plugin:window|internal_toggle_maximize', 'window_toggle_maximize').then((val) => {{
          if (typeof val === 'boolean') syncMaximizeUi(val);
          else void refreshMaximizeUi();
        }});
      }} else if (act === 'close') {{
        void invokeWindow('plugin:window|close', 'window_close');
      }}
    }});
    document.documentElement.appendChild(captionHost);

    const dragSelectors = '.desktop-titlebar, .assistant-topbar, .preview-heading, .rail-brand-row, .ms-topbar';
    const noDragSelectors = 'button, input, textarea, select, a, label, [role="button"], [role="tab"], [role="combobox"], [role="listbox"], [contenteditable="true"], .ms-top-nav, .ms-search-box, .ms-look-switch, .ms-back-btn, .preview-tab, #weft-rust-caption-controls, #workspace-panels';
    const findCaptionButtonAt = (e) => {{
      if (!captionHost || e.clientY < 0 || e.clientY > 44 || e.clientX < window.innerWidth - 138) return null;
      const buttons = captionHost.querySelectorAll('button[data-win-act]');
      for (const btn of buttons) {{
        const r = btn.getBoundingClientRect();
        if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) return btn;
      }}
      return null;
    }};
    const inModalContent = (e, target) => {{
      const dlg = target.closest('dialog, .settings-dialog, .memory-drawer');
      if (!dlg) return false;
      if (target !== dlg) return true;
      const r = dlg.getBoundingClientRect();
      return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    }};
    const inDragZone = (e, target) => {{
      if (target.closest(noDragSelectors)) return false;
      if (inModalContent(e, target)) return false;
      if (target.closest(dragSelectors)) return true;
      return e.clientY >= 0 && e.clientY <= 44;
    }};
    document.addEventListener('mousedown', (e) => {{
      if (e.button !== 0 || e.detail > 1) return;
      const target = e.target;
      if (!(target instanceof Element)) return;
      if (findCaptionButtonAt(e) && target.tagName === 'DIALOG') return;
      if (!inDragZone(e, target)) return;
      e.preventDefault();
      void invokeWindow('plugin:window|start_dragging', 'window_start_drag');
    }});
    document.addEventListener('click', (e) => {{
      if (e.button !== 0) return;
      const target = e.target;
      if (!(target instanceof Element) || target.tagName !== 'DIALOG') return;
      const capBtn = findCaptionButtonAt(e);
      if (!capBtn) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      capBtn.click();
    }}, true);
    document.addEventListener('dblclick', (e) => {{
      if (e.button !== 0) return;
      const target = e.target;
      if (!(target instanceof Element)) return;
      if (findCaptionButtonAt(e) && target.tagName === 'DIALOG') return;
      if (!inDragZone(e, target)) return;
      e.preventDefault();
      void invokeWindow('plugin:window|internal_toggle_maximize', 'window_toggle_maximize').then((val) => {{
        if (typeof val === 'boolean') syncMaximizeUi(val);
        else void refreshMaximizeUi();
      }});
    }});
  }}
  if (document.readyState === 'loading') {{
    document.addEventListener('DOMContentLoaded', mountSeamlessWindowChrome, {{ once: true }});
  }} else {{
    mountSeamlessWindowChrome();
  }}

  const bridgeApi = {{
    platform: 'win32',
    engine: 'weft-rust-tauri2',
    version: '{version}',
    onNotice: noopUnsub,
    closeNotice: () => {{}},
    onVisibility: (cb) => {{
      const handler = () => cb(document.visibilityState === 'hidden');
      document.addEventListener('visibilitychange', handler);
      return () => document.removeEventListener('visibilitychange', handler);
    }},
    onSystemTheme: (cb) => {{
      const mq = window.matchMedia('(prefers-color-scheme: dark)');
      const handler = (e) => cb(Boolean(e.matches));
      mq.addEventListener('change', handler);
      return () => mq.removeEventListener('change', handler);
    }},
    onUpdateState: noopUnsub,
    onConversation: noopUnsub,
    onSendTo: noopUnsub,
    onBrowserState: (cb) => {{
      if (typeof cb !== 'function') return () => {{}};
      browserStateListeners.add(cb);
      return () => {{ browserStateListeners.delete(cb); }};
    }},
    onBrowserScreenshot: noopUnsub,
    updateState: async () => (await invoke('update_state')) || ({{ enabled: true, status: 'idle', version: '{version}', channel: 'stable', layers: [{{ layer: 'app', currentVersion: '{version}', status: 'idle', channel: 'stable' }}] }}),
    checkUpdates: async () => (await invoke('check_updates')) || ({{ enabled: true, status: 'not-available', version: '{version}', channel: 'stable', layers: [{{ layer: 'app', currentVersion: '{version}', status: 'not-available', channel: 'stable' }}] }}),
    setUpdateChannel: async (channel) => (await invoke('set_update_channel', {{ channel: String(channel || 'stable') }})) || ({{ ok: true }}),
    restartForUpdate: async () => (await invoke('restart_for_update')) || ({{ restarted: false }}),
    setTheme: async (palette) => {{ applyCaptionPalette(palette); return {{ ok: true }}; }},
    setModelName: async () => ({{ ok: true }}),
    setAutoStart: async (enabled) => (await invoke('set_auto_start', {{ enabled: Boolean(enabled) }})) || ({{ ok: true, autoStart: false }}),
    settings: async () => (await invoke('desktop_settings')) || ({{ autoStart: false, autoStartSupported: true, sendToEnabled: false }}),
    setSendToEnabled: async (enabled) => ({{ sendToEnabled: Boolean(enabled) }}),
    takeSendTo: async () => ({{ files: [], folders: [], failed: 0 }}),
    notificationPermission: async () => ({{ permission: 'granted' }}),
    openNotificationSettings: async () => ({{ ok: true }}),
    openExternal: (url) => invoke('open_external_url', {{ url: String(url || '') }}),
    openLogs: () => invoke('open_data_folder'),
    repairSystem: async () => ({{ ok: true }}),
    exportSystemDiagnostics: async () => ({{ ok: true }}),
    exportRecoveryCode: async () => ({{ ok: false }}),
    identity: async () => ({{
      engine: 'weft-rust-tauri2',
      version: '{version}',
      localOrigin: window.location.origin,
      deviceName: 'Windows PC',
      clientId: 'weftmate-desktop',
      redirectUri: 'http://127.0.0.1:18186/personal/v1/ui/',
    }}),
    installAccountKey: async (payload) => {{
      if (!payload || !payload.keyId) return null;
      const scopeKey = 'cloud_account_key:' + String(payload.issuer || '') + ':' + String(payload.sub || '');
      await invoke('vault_credential_op', {{ key: scopeKey, value: JSON.stringify(payload), remove: false }});
      return payload.keyId;
    }},
    credentials: async (key, value, remove) => {{
      const k = 'cred:' + String(key || '');
      if (remove) {{
        await invoke('vault_credential_op', {{ key: k, value: null, remove: true }});
        return undefined;
      }}
      if (value !== undefined) {{
        await invoke('vault_credential_op', {{ key: k, value: JSON.stringify(value), remove: false }});
        return value;
      }}
      const raw = await invoke('vault_credential_op', {{ key: k, value: null, remove: false }});
      if (raw === null || raw === undefined) return undefined;
      try {{ return JSON.parse(raw); }} catch (_e) {{ return raw; }}
    }},
    cloudCredentialsPresent: async () => false,
    cloudKey: async (scope) => {{
      const storeKey = 'cloud_dpop_key:' + String(scope || 'default');
      const raw = await invoke('vault_credential_op', {{ key: storeKey, value: null, remove: false }});
      if (raw) {{
        try {{
          const parsed = JSON.parse(raw);
          if (parsed && parsed.publicJwk && parsed.privateJwk && parsed.deviceId) {{
            return {{ publicJwk: parsed.publicJwk, deviceId: parsed.deviceId }};
          }}
        }} catch (_e) {{}}
      }}
      const pair = await crypto.subtle.generateKey({{ name: 'ECDSA', namedCurve: 'P-256' }}, true, ['sign', 'verify']);
      const pubFull = await crypto.subtle.exportKey('jwk', pair.publicKey);
      const privFull = await crypto.subtle.exportKey('jwk', pair.privateKey);
      const publicJwk = {{ kty: pubFull.kty, crv: pubFull.crv, x: pubFull.x, y: pubFull.y }};
      const deviceId = 'desktop-' + crypto.randomUUID();
      await invoke('vault_credential_op', {{
        key: storeKey,
        value: JSON.stringify({{ publicJwk, privateJwk: privFull, deviceId }}),
        remove: false,
      }});
      return {{ publicJwk, deviceId }};
    }},
    cloudProof: async (scope, input) => {{
      const storeKey = 'cloud_dpop_key:' + String(scope || 'default');
      const raw = await invoke('vault_credential_op', {{ key: storeKey, value: null, remove: false }});
      if (!raw) throw new Error('STORAGE_UNAVAILABLE');
      const parsed = JSON.parse(raw);
      const key = await crypto.subtle.importKey('jwk', parsed.privateJwk, {{ name: 'ECDSA', namedCurve: 'P-256' }}, false, ['sign']);
      const sig = await crypto.subtle.sign({{ name: 'ECDSA', hash: 'SHA-256' }}, key, new TextEncoder().encode(String(input || '')));
      return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }},
    resetCloudKey: async (scope) => {{
      const storeKey = 'cloud_dpop_key:' + String(scope || 'default');
      await invoke('vault_credential_op', {{ key: storeKey, value: null, remove: true }});
      return {{ ok: true }};
    }},
    connectHost: async () => ({{ ok: true }}),
    activateHost: async () => ({{ ok: true }}),
    clearHostSessions: async () => ({{ ok: true }}),
    fetchPersonal: async (url, options) => {{
      const target = String(url || '');
      const hdrs = options?.headers || {{}};
      let body = undefined;
      let bodyBase64 = undefined;
      if (typeof options?.body === 'string') {{
        body = options.body;
      }} else if (options?.body instanceof ArrayBuffer) {{
        const bytes = new Uint8Array(options.body);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        bodyBase64 = btoa(bin);
      }}
      const proxied = await invoke('fetch_personal', {{
        url: target,
        method: options?.method || 'GET',
        headers: hdrs,
        body,
        bodyBase64,
      }});
      if (proxied && typeof proxied.status === 'number') return proxied;
      const res = await fetch(target, {{
        method: options?.method || 'GET',
        headers: hdrs,
        body: options?.body,
      }});
      const resBody = await res.json().catch(() => ({{}}));
      const headers = {{}};
      res.headers.forEach((v, k) => {{ headers[k.toLowerCase()] = v; }});
      return {{ status: res.status, body: resBody, headers }};
    }},
    abortPersonalFetch: async () => ({{ ok: true }}),
    browser: async (action, payload) => {{
      const res = await invoke('browser_panel', {{ action: String(action || 'status'), ...(payload || {{}}) }});
      if (res && typeof res === 'object') return res;
      throw new Error('BROWSER_RECONNECTING');
    }},
    capsule: async (action, payload) => invoke('capsule_control', {{ action: String(action || 'toggle'), ...(payload || {{}}) }}),
    clipboardImage: async () => null,
    captureRegion: () => invoke('pilot_capture_now'),
    pilotCapture: () => invoke('pilot_capture_now'),
    pilotObserve: (maxNodes) => invoke('pilot_observe_now', {{ maxNodes }}),
    getRuntimeInfo: () => invoke('get_runtime_info'),
    pickProjectFolder: () => invoke('pick_project_folder'),
    inspectProjectFolder: (path) => invoke('inspect_project_folder', {{ path: String(path || '') }}),
    createFolderProject: async (fields) => {{
      const res = await fetch('/personal/v1/projects', {{
        method: 'POST',
        headers: {{ 'Content-Type': 'application/json' }},
        body: JSON.stringify(fields || {{}}),
      }});
      return (await res.json().catch(() => ({{}})))?.project || null;
    }},
    projectFolderInfo: async (projectId) => {{
      const res = await fetch('/personal/v1/projects');
      const data = await res.json().catch(() => ({{}}));
      const hit = (data.projects || []).find((p) => p.projectId === projectId);
      return hit ? {{ projectId: hit.projectId, rootPath: hit.rootPath }} : null;
    }},
    relocateProjectFolder: async (projectId) => {{
      const picked = await invoke('pick_project_folder');
      if (!picked) return null;
      await fetch(`/personal/v1/projects/${{encodeURIComponent(projectId)}}`, {{
        method: 'PATCH',
        headers: {{ 'Content-Type': 'application/json' }},
        body: JSON.stringify({{ rootPath: picked }}),
      }});
      return picked;
    }},
    showProjectFolder: () => invoke('open_data_folder'),
    droppedProjectFolder: async () => null,
    artifact: async () => ({{ ok: true }}),
    openSessionFile: (payload, mode) => {{
      const p = typeof payload === 'string' ? payload : (payload?.path || payload?.location || '');
      const act = mode || payload?.action || 'open';
      if (!p) return invoke('open_data_folder');
      return invoke('open_session_file_action', {{ path: p, action: act }});
    }},
    exportMemories: undefined,
    previewHistoryImport: async () => ({{ items: [] }}),
    exportAllData: undefined,
    dataOperation: async () => ({{ status: 'done' }}),
    showDataExport: () => invoke('open_data_folder'),
    exportConversation: undefined,
  }};
  window.mweftDesktop = bridgeApi;
  window.weftmateDesktop = bridgeApi;
}})();
"#
    )
}

#[cfg(test)]
mod tests {
    use super::desktop_preload_bridge_script;

    #[test]
    fn preload_script_parses_cleanly_and_exposes_drag_and_caption_chrome() {
        let js = desktop_preload_bridge_script("2.0.0");
        assert!(js.contains("const bridgeApi = {"));
        assert!(js.contains("window.mweftDesktop = bridgeApi;"));
        assert!(js.contains("window.weftmateDesktop = bridgeApi;"));
        assert!(js.contains("plugin:window|start_dragging"));
        assert!(js.contains("#weft-rust-caption-controls"));

        let tmp = std::env::temp_dir().join(format!(
            "mweft-preload-check-{}.js",
            std::process::id()
        ));
        std::fs::write(&tmp, &js).expect("write temp preload script");
        let check = std::process::Command::new("node").arg("--check").arg(&tmp).output();
        let _ = std::fs::remove_file(&tmp);
        if let Ok(out) = check {
            assert!(
                out.status.success(),
                "node --check failed on preload JS:\n{}",
                String::from_utf8_lossy(&out.stderr)
            );
        }
    }
}
