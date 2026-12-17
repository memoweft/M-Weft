from __future__ import annotations

import ctypes
import ctypes.wintypes as wintypes
import hashlib
import re
import time
from dataclasses import dataclass, field
from typing import Any

import comtypes
import comtypes.client

from win_executor.protocol_types import UIElementInfo

# DPI awareness constants
DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = ctypes.c_void_p(-4)

# UIA Property IDs
UIA_BoundingRectanglePropertyId = 30001
UIA_ControlTypePropertyId = 30003
UIA_NamePropertyId = 30005
UIA_IsKeyboardFocusablePropertyId = 30009
UIA_IsEnabledPropertyId = 30010
UIA_AutomationIdPropertyId = 30011
UIA_ClassNamePropertyId = 30012
UIA_IsOffscreenPropertyId = 30022
UIA_IsInvokePatternAvailablePropertyId = 30031
UIA_IsSelectionItemPatternAvailablePropertyId = 30036
UIA_IsTogglePatternAvailablePropertyId = 30041
UIA_IsValuePatternAvailablePropertyId = 30043
UIA_ValueValuePropertyId = 30045

# UIA ControlType IDs -> compact role names
CONTROL_TYPE_NAMES: dict[int, str] = {
    50000: "Button",
    50001: "Calendar",
    50002: "CheckBox",
    50003: "ComboBox",
    50004: "Edit",
    50005: "Link",
    50006: "Image",
    50007: "ListItem",
    50008: "List",
    50009: "Menu",
    50010: "MenuBar",
    50011: "MenuItem",
    50012: "ProgressBar",
    50013: "RadioButton",
    50014: "ScrollBar",
    50015: "Slider",
    50016: "Spinner",
    50017: "StatusBar",
    50018: "Tab",
    50019: "TabItem",
    50020: "Text",
    50021: "ToolBar",
    50022: "ToolTip",
    50023: "Tree",
    50024: "TreeItem",
    50025: "Custom",
    50026: "Group",
    50027: "Thumb",
    50028: "DataGrid",
    50029: "DataItem",
    50030: "Document",
    50031: "SplitButton",
    50032: "Window",
    50033: "Pane",
    50034: "Header",
    50035: "HeaderItem",
    50036: "Table",
    50037: "TitleBar",
    50038: "Separator",
}

INTERACTIVE_ROLES = {
    "Button",
    "Edit",
    "Document",
    "CheckBox",
    "RadioButton",
    "ComboBox",
    "Link",
    "ListItem",
    "MenuItem",
    "TabItem",
    "TreeItem",
    "SplitButton",
    "DataItem",
    "Slider",
}

EDITABLE_ROLES = {"Edit", "Document", "ComboBox"}

ATOMIC_LEAF_ROLES = {
    "Button",
    "MenuItem",
    "TabItem",
    "CheckBox",
    "RadioButton",
    "Link",
    "Slider",
}

CONTAINER_ONLY_ROLES = {
    "Window",
    "Pane",
    "Group",
    "Custom",
    "ToolBar",
    "TitleBar",
    "MenuBar",
    "List",
    "Tree",
    "Table",
    "DataGrid",
    "Tab",
    "Header",
    "ScrollBar",
    "Separator",
    "StatusBar",
}

_RE_DYNAMIC_NUM = re.compile(r"\d+")


def enable_dpi_awareness() -> None:
    """Enable Per-Monitor V2 DPI awareness so UIA rects match physical screen pixels."""
    try:
        ctypes.windll.user32.SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)
    except Exception:
        try:
            ctypes.windll.shcore.SetProcessDpiAwareness(2)
        except Exception:
            pass


def get_virtual_screen_bounds() -> tuple[int, int, int, int]:
    """Return (left, top, width, height) of the virtual desktop in physical pixels."""
    user32 = ctypes.windll.user32
    vx = int(user32.GetSystemMetrics(76))  # SM_XVIRTUALSCREEN
    vy = int(user32.GetSystemMetrics(77))  # SM_YVIRTUALSCREEN
    vw = int(user32.GetSystemMetrics(78))  # SM_CXVIRTUALSCREEN
    vh = int(user32.GetSystemMetrics(79))  # SM_CYVIRTUALSCREEN
    if vw <= 0 or vh <= 0:
        vx, vy = 0, 0
        vw = int(user32.GetSystemMetrics(0))
        vh = int(user32.GetSystemMetrics(1))
    return vx, vy, max(1, vw), max(1, vh)


def get_window_rect_clamped(hwnd: int) -> tuple[int, int, int, int]:
    """Return physical pixel rect (left, top, right, bottom) of hwnd clamped to virtual desktop."""
    vx, vy, vw, vh = get_virtual_screen_bounds()
    vright, vbottom = vx + vw, vy + vh
    if not hwnd:
        return vx, vy, vright, vbottom

    rect = wintypes.RECT()
    got = False
    # Prefer DWM extended frame bounds to strip invisible Windows 11 shadow borders
    try:
        DWMWA_EXTENDED_FRAME_BOUNDS = 9
        hr = ctypes.windll.dwmapi.DwmGetWindowAttribute(
            wintypes.HWND(hwnd),
            wintypes.DWORD(DWMWA_EXTENDED_FRAME_BOUNDS),
            ctypes.byref(rect),
            ctypes.sizeof(rect),
        )
        if hr == 0 and rect.right > rect.left and rect.bottom > rect.top:
            got = True
    except Exception:
        pass

    if not got:
        if not ctypes.windll.user32.GetWindowRect(hwnd, ctypes.byref(rect)):
            return vx, vy, vright, vbottom

    left = max(vx, min(vright - 1, int(rect.left)))
    top = max(vy, min(vbottom - 1, int(rect.top)))
    right = max(left + 1, min(vright, int(rect.right)))
    bottom = max(top + 1, min(vbottom, int(rect.bottom)))
    # Fall back to full screen if window rect is tiny or off-screen/minimized
    if (right - left) < 120 or (bottom - top) < 80:
        return vx, vy, vright, vbottom
    return left, top, right, bottom


def get_window_meta(hwnd: int) -> tuple[int, str, str, str]:
    """Fast (~0.3ms) Win32 lookup returning (hwnd, proc_name, class_name, title) for any HWND."""
    user32 = ctypes.windll.user32
    kernel32 = ctypes.windll.kernel32
    if not hwnd:
        return 0, "desktop", "", ""

    title_buf = ctypes.create_unicode_buffer(256)
    user32.GetWindowTextW(hwnd, title_buf, 256)
    cls_buf = ctypes.create_unicode_buffer(128)
    user32.GetClassNameW(hwnd, cls_buf, 128)

    pid = wintypes.DWORD(0)
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    proc_name = f"pid_{pid.value}"
    if pid.value:
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        hproc = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid.value)
        if hproc:
            try:
                path_buf = ctypes.create_unicode_buffer(512)
                size = wintypes.DWORD(512)
                if kernel32.QueryFullProcessImageNameW(hproc, 0, path_buf, ctypes.byref(size)):
                    full = path_buf.value
                    proc_name = full.rsplit("\\", 1)[-1].lower()
            finally:
                kernel32.CloseHandle(hproc)

    return hwnd, proc_name, cls_buf.value, title_buf.value


def get_foreground_window_meta() -> tuple[int, str, str, str]:
    """Fast (~0.3ms) Win32 lookup returning (hwnd, proc_name, class_name, title) of foreground window."""
    hwnd = int(ctypes.windll.user32.GetForegroundWindow())
    return get_window_meta(hwnd)


@dataclass
class CachedNode:
    id: int
    role: str
    text: str
    value: str
    automation_id: str
    rect: tuple[int, int, int, int]  # (left, top, right, bottom)
    cx: float
    cy: float
    clickable: bool
    editable: bool
    has_invoke: bool
    has_value: bool
    element: Any = None  # IUIAutomationElement COM pointer


@dataclass
class UISnapshot:
    hwnd: int
    app_id: str
    window_title: str
    page_sig: str
    skeleton_sig: str
    ui_tree: str
    elements: list[UIElementInfo] = field(default_factory=list)
    node_map: dict[int, CachedNode] = field(default_factory=dict)
    extract_ms: float = 0.0
    source: str = "uia"  # uia | ocr
    window_rect: tuple[int, int, int, int] | None = None


def _sanitize_text(s: str, max_len: int = 60) -> str:
    s = " ".join(s.replace("\r", " ").replace("\n", " ").split())
    if len(s) > max_len:
        return s[: max_len - 1] + "…"
    return s


def compute_signatures(
    app_id: str,
    window_title: str,
    nodes: list[CachedNode],
) -> tuple[str, str]:
    """Build both exact page_sig and dynamic-stripped skeleton_sig."""
    # Exact page signature
    exact_parts = [app_id, _sanitize_text(window_title, 40)]
    for n in nodes[:25]:
        exact_parts.append(f"{n.role}:{n.text[:24]}:{n.value[:16]}")
    exact_hash = hashlib.sha1("|".join(exact_parts).encode("utf-8")).hexdigest()[:8]

    # Skeleton signature: drop digits & volatile editable values so cache survives clock/counter updates
    skel_parts = [app_id]
    for n in nodes[:25]:
        if n.role in {"Button", "MenuItem", "TabItem", "Edit", "Document", "CheckBox", "ComboBox"}:
            norm_text = _RE_DYNAMIC_NUM.sub("#", n.text[:24]) if n.role not in EDITABLE_ROLES else ""
            skel_parts.append(f"{n.role}:{n.automation_id}:{norm_text}")
    skel_hash = hashlib.sha1("|".join(skel_parts).encode("utf-8")).hexdigest()[:8]

    short_app = app_id.removesuffix(".exe")
    return f"{short_app}#{exact_hash}", f"{short_app}#{skel_hash}"


def format_pruned_tree(window_title: str, nodes: list[CachedNode]) -> str:
    lines: list[str] = []
    if window_title:
        lines.append(f"Window: {_sanitize_text(window_title, 60)}")
    for n in nodes:
        label = n.text
        val_part = ""
        if n.editable and n.value:
            val_part = f' val="{_sanitize_text(n.value, 52)}"'
        elif not label and n.value:
            label = n.value
        label_escaped = _sanitize_text(label, 72).replace('"', "'")
        lines.append(f'[{n.id}] {n.role}:"{label_escaped}"{val_part} ({n.cx:.2f},{n.cy:.2f})')
    return "\n".join(lines)


class WinUIATreeExtractor:
    """High-speed Windows UIA tree extractor using native COM CacheRequest."""

    def __init__(self, max_nodes: int = 90, max_depth: int = 20) -> None:
        self.max_nodes = max_nodes
        self.max_depth = max_depth
        self._uia: Any = None
        self._uia_mod: Any = None
        self._cache_req: Any = None
        self._initialized = False

    def _ensure_init(self) -> None:
        if self._initialized:
            return
        enable_dpi_awareness()
        try:
            comtypes.CoInitialize()
        except Exception:
            pass
        self._uia_mod = comtypes.client.GetModule("UIAutomationCore.dll")
        self._uia = comtypes.client.CreateObject(
            "{ff48dba4-60ef-4201-aa87-54103eef594e}",
            interface=self._uia_mod.IUIAutomation,
        )
        req = self._uia.CreateCacheRequest()
        for prop_id in (
            UIA_BoundingRectanglePropertyId,
            UIA_ControlTypePropertyId,
            UIA_NamePropertyId,
            UIA_IsKeyboardFocusablePropertyId,
            UIA_IsEnabledPropertyId,
            UIA_AutomationIdPropertyId,
            UIA_ClassNamePropertyId,
            UIA_IsOffscreenPropertyId,
            UIA_IsInvokePatternAvailablePropertyId,
            UIA_IsSelectionItemPatternAvailablePropertyId,
            UIA_IsTogglePatternAvailablePropertyId,
            UIA_IsValuePatternAvailablePropertyId,
            UIA_ValueValuePropertyId,
        ):
            req.AddProperty(prop_id)
        # Fetch element + its immediate children in a single cross-process COM call per container
        req.TreeScope = (
            self._uia_mod.TreeScope_Element | self._uia_mod.TreeScope_Children
        )
        req.TreeFilter = self._uia.ControlViewCondition
        self._cache_req = req
        self._initialized = True

    def capture_foreground(self, target_hwnd: int | None = None) -> UISnapshot:
        t0 = time.perf_counter()
        self._ensure_init()

        if target_hwnd:
            hwnd, proc_name, _cls, title = get_window_meta(target_hwnd)
        else:
            hwnd, proc_name, _cls, title = get_foreground_window_meta()

        if not hwnd:
            elapsed = (time.perf_counter() - t0) * 1000.0
            return UISnapshot(
                hwnd=0,
                app_id="desktop",
                window_title="",
                page_sig="desktop#empty",
                skeleton_sig="desktop#empty",
                ui_tree="",
                extract_ms=elapsed,
            )

        vx, vy, vw, vh = get_virtual_screen_bounds()
        nodes: list[CachedNode] = []
        seen_rects: set[tuple[str, str, int, int]] = set()

        try:
            root = self._uia.ElementFromHandleBuildCache(hwnd, self._cache_req)
        except Exception:
            elapsed = (time.perf_counter() - t0) * 1000.0
            return UISnapshot(
                hwnd=hwnd,
                app_id=proc_name,
                window_title=title,
                page_sig=f"{proc_name}#err",
                skeleton_sig=f"{proc_name}#err",
                ui_tree=f"Window: {title}",
                extract_ms=elapsed,
            )

        # BFS traversal with depth & visited caps to stay fast while reaching main content past sidebars
        queue: list[tuple[Any, int]] = [(root, 0)]
        visited = 0
        max_visited = max(600, self.max_nodes * 16)

        while queue and len(nodes) < self.max_nodes and visited < max_visited:
            elem, depth = queue.pop(0)
            visited += 1

            try:
                cached = elem
                if depth > 0:
                    # Fetch this node's children into cache only if we still plan to descend
                    if depth < self.max_depth:
                        try:
                            cached = elem.BuildUpdatedCache(self._cache_req)
                        except Exception:
                            cached = elem

                ctrl_type = int(cached.CachedControlType)
                role = CONTROL_TYPE_NAMES.get(ctrl_type, "Custom")
                is_offscreen = bool(cached.CachedIsOffscreen)
                is_enabled = bool(cached.CachedIsEnabled)

                rect_raw = cached.CachedBoundingRectangle
                left, top, right, bottom = (
                    int(rect_raw.left),
                    int(rect_raw.top),
                    int(rect_raw.right),
                    int(rect_raw.bottom),
                )
                width = right - left
                height = bottom - top

                # Enqueue children UNLESS this is an atomic interactive leaf (e.g. Button/MenuItem/TabItem),
                # which avoids emitting duplicate internal <svg>/<span> icons inside buttons (UFO / Windows-MCP pattern).
                if depth < self.max_depth and role not in ATOMIC_LEAF_ROLES:
                    try:
                        children = cached.GetCachedChildren()
                        if children is not None:
                            cnt = min(children.Length, 80)
                            for i in range(cnt):
                                queue.append((children.GetElement(i), depth + 1))
                    except Exception:
                        pass

                # Skip invisible or degenerate rects
                if depth == 0 or is_offscreen or width <= 2 or height <= 2:
                    continue
                if right < vx or left > vx + vw or bottom < vy or top > vy + vh:
                    continue

                name = _sanitize_text(str(cached.CachedName or ""), 84)
                auto_id = _sanitize_text(str(cached.CachedAutomationId or ""), 40)

                has_invoke = bool(self._safe_cached_prop(cached, UIA_IsInvokePatternAvailablePropertyId, False))
                has_value = bool(self._safe_cached_prop(cached, UIA_IsValuePatternAvailablePropertyId, False))
                has_toggle = bool(self._safe_cached_prop(cached, UIA_IsTogglePatternAvailablePropertyId, False))
                has_sel = bool(self._safe_cached_prop(cached, UIA_IsSelectionItemPatternAvailablePropertyId, False))
                focusable = bool(cached.CachedIsKeyboardFocusable)

                editable = role in EDITABLE_ROLES or (has_value and focusable and role not in {"Button", "Text"})
                # Chromium/Electron root Document nodes have URL values (http://, orpheus://) and are containers, not text editors
                if role == "Document" and has_value:
                    raw_doc_val = str(self._safe_cached_prop(cached, UIA_ValueValuePropertyId, "") or "")
                    if "://" in raw_doc_val[:24]:
                        editable = False

                clickable = is_enabled and (
                    role in INTERACTIVE_ROLES or has_invoke or has_toggle or has_sel
                )

                val_str = ""
                if editable and has_value:
                    raw_val = self._safe_cached_prop(cached, UIA_ValueValuePropertyId, "")
                    if isinstance(raw_val, str):
                        cleaned_val = " ".join(raw_val.replace("\r", " ").replace("\n", " ").split())
                        if len(cleaned_val) > 48:
                            val_str = f"{cleaned_val[:14]}…{cleaned_val[-30:]}"
                        else:
                            val_str = cleaned_val

                # Prune pure layout containers & redundant icon/blank images (saves budget for main content!)
                if role == "Image":
                    nl = name.lower()
                    if not nl or nl.startswith("sidebar_") or nl in {"logo", "title", "unfold", "privacy"}:
                        continue
                    if not clickable:
                        continue
                if role == "Group" and not name:
                    continue
                if role == "Document" and not editable:
                    continue
                if role in CONTAINER_ONLY_ROLES and not clickable and not editable:
                    continue
                if role == "Text" and not name:
                    continue
                if not clickable and not editable and not name:
                    continue

                cx = max(0.0, min(1.0, ((left + right) / 2.0 - vx) / vw))
                cy = max(0.0, min(1.0, ((top + bottom) / 2.0 - vy) / vh))

                dedup_key = (role, name, round(cx * 50), round(cy * 50))
                if dedup_key in seen_rects:
                    continue
                seen_rects.add(dedup_key)

                node_id = len(nodes) + 1
                nodes.append(
                    CachedNode(
                        id=node_id,
                        role=role,
                        text=name,
                        value=val_str,
                        automation_id=auto_id,
                        rect=(left, top, right, bottom),
                        cx=round(cx, 3),
                        cy=round(cy, 3),
                        clickable=clickable,
                        editable=editable,
                        has_invoke=has_invoke,
                        has_value=has_value,
                        element=cached,
                    )
                )
            except Exception:
                continue

        page_sig, skeleton_sig = compute_signatures(proc_name, title, nodes)
        ui_tree = format_pruned_tree(title, nodes)
        elements = [
            UIElementInfo(
                id=n.id,
                role=n.role,
                text=n.text,
                cx=n.cx,
                cy=n.cy,
                automation_id=n.automation_id,
                clickable=n.clickable,
                editable=n.editable,
            )
            for n in nodes
        ]
        node_map = {n.id: n for n in nodes}
        elapsed = (time.perf_counter() - t0) * 1000.0
        return UISnapshot(
            hwnd=hwnd,
            app_id=proc_name,
            window_title=title,
            page_sig=page_sig,
            skeleton_sig=skeleton_sig,
            ui_tree=ui_tree,
            elements=elements,
            node_map=node_map,
            extract_ms=elapsed,
            source="uia",
            window_rect=get_window_rect_clamped(hwnd),
        )

    @staticmethod
    def _safe_cached_prop(elem: Any, prop_id: int, default: Any) -> Any:
        try:
            v = elem.GetCachedPropertyValue(prop_id)
            return default if v is None else v
        except Exception:
            return default
