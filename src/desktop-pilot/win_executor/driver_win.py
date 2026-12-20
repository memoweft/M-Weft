from __future__ import annotations

import ctypes
import ctypes.wintypes as wintypes
import logging
import os
from pathlib import Path
import random
import subprocess
import threading
import time
from typing import Any

from win_executor.uia_tree import CachedNode, get_virtual_screen_bounds

logger = logging.getLogger("stream_pilot.driver_win")

user32 = ctypes.windll.user32
kernel32 = ctypes.windll.kernel32

# Proper 64-bit Win32 signatures for clipboard APIs (critical on 64-bit Python!)
kernel32.GlobalAlloc.argtypes = [wintypes.UINT, ctypes.c_size_t]
kernel32.GlobalAlloc.restype = wintypes.HGLOBAL
kernel32.GlobalLock.argtypes = [wintypes.HGLOBAL]
kernel32.GlobalLock.restype = ctypes.c_void_p
kernel32.GlobalUnlock.argtypes = [wintypes.HGLOBAL]
kernel32.GlobalUnlock.restype = wintypes.BOOL
user32.OpenClipboard.argtypes = [wintypes.HWND]
user32.OpenClipboard.restype = wintypes.BOOL
user32.CloseClipboard.argtypes = []
user32.CloseClipboard.restype = wintypes.BOOL
user32.EmptyClipboard.argtypes = []
user32.EmptyClipboard.restype = wintypes.BOOL
user32.GetClipboardData.argtypes = [wintypes.UINT]
user32.GetClipboardData.restype = wintypes.HANDLE
user32.SetClipboardData.argtypes = [wintypes.UINT, wintypes.HANDLE]
user32.SetClipboardData.restype = wintypes.HANDLE
user32.IsClipboardFormatAvailable.argtypes = [wintypes.UINT]
user32.IsClipboardFormatAvailable.restype = wintypes.BOOL

# SendInput structures
INPUT_MOUSE = 0
INPUT_KEYBOARD = 1

MOUSEEVENTF_MOVE = 0x0001
MOUSEEVENTF_LEFTDOWN = 0x0002
MOUSEEVENTF_LEFTUP = 0x0004
MOUSEEVENTF_RIGHTDOWN = 0x0008
MOUSEEVENTF_RIGHTUP = 0x0010
MOUSEEVENTF_WHEEL = 0x0800
MOUSEEVENTF_VIRTUALDESK = 0x4000
MOUSEEVENTF_ABSOLUTE = 0x8000

KEYEVENTF_KEYUP = 0x0002
KEYEVENTF_EXTENDEDKEY = 0x0001

CF_UNICODETEXT = 13
GMEM_MOVEABLE = 0x0002
UIA_InvokePatternId = 10000

ULONG_PTR = ctypes.c_ulonglong if ctypes.sizeof(ctypes.c_void_p) == 8 else ctypes.c_ulong


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [
        ("dx", wintypes.LONG),
        ("dy", wintypes.LONG),
        ("mouseData", wintypes.DWORD),
        ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ULONG_PTR),
    ]


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ("wVk", wintypes.WORD),
        ("wScan", wintypes.WORD),
        ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ULONG_PTR),
    ]


class HARDWAREINPUT(ctypes.Structure):
    _fields_ = [
        ("uMsg", wintypes.DWORD),
        ("wParamL", wintypes.WORD),
        ("wParamH", wintypes.WORD),
    ]


class _INPUT_UNION(ctypes.Union):
    _fields_ = [
        ("mi", MOUSEINPUT),
        ("ki", KEYBDINPUT),
        ("hi", HARDWAREINPUT),
    ]


class INPUT(ctypes.Structure):
    _fields_ = [
        ("type", wintypes.DWORD),
        ("union", _INPUT_UNION),
    ]


VK_MAP: dict[str, int] = {
    "BACK": 0x08,
    "BACKSPACE": 0x08,
    "TAB": 0x09,
    "ENTER": 0x0D,
    "RETURN": 0x0D,
    "SHIFT": 0x10,
    "CTRL": 0x11,
    "CONTROL": 0x11,
    "ALT": 0x12,
    "ESC": 0x1B,
    "ESCAPE": 0x1B,
    "SPACE": 0x20,
    "PGUP": 0x21,
    "PGDN": 0x22,
    "END": 0x23,
    "HOME": 0x24,
    "LEFT": 0x25,
    "UP": 0x26,
    "RIGHT": 0x27,
    "DOWN": 0x28,
    "DELETE": 0x2E,
    "DEL": 0x2E,
    "WIN": 0x5B,
    "LWIN": 0x5B,
    "F1": 0x70,
    "F2": 0x71,
    "F3": 0x72,
    "F4": 0x73,
    "F5": 0x74,
    "F6": 0x75,
    "F7": 0x76,
    "F8": 0x77,
    "F9": 0x78,
    "F10": 0x79,
    "F11": 0x7A,
    "F12": 0x7B,
}

EXTENDED_VKS = {0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2E, 0x5B}

APP_ALIASES: dict[str, tuple[str, list[str]]] = {
    "notepad": ("notepad.exe", ["notepad", "记事本"]),
    "记事本": ("notepad.exe", ["notepad", "记事本"]),
    "calc": ("calc.exe", ["calculator", "计算器", "calculatorapp"]),
    "calculator": ("calc.exe", ["calculator", "计算器", "calculatorapp"]),
    "计算器": ("calc.exe", ["calculator", "计算器", "calculatorapp"]),
    "explorer": ("explorer.exe", ["文件资源管理器", "explorer"]),
    "weixin": (r"C:\Program Files\Tencent\Weixin\Weixin.exe", ["weixin", "微信"]),
    "wechat": (r"C:\Program Files\Tencent\Weixin\Weixin.exe", ["weixin", "微信"]),
    "微信": (r"C:\Program Files\Tencent\Weixin\Weixin.exe", ["weixin", "微信"]),
    "网易云音乐": ("网易云音乐", ["cloudmusic", "网易云音乐", "netease"]),
    "cloudmusic": ("网易云音乐", ["cloudmusic", "网易云音乐", "netease"]),
}


def _find_start_menu_shortcut(query: str) -> Path | None:
    """Search Windows Start Menu & Desktop .lnk shortcuts matching query (ignoring uninstallers)."""
    q = query.strip().lower()
    if not q:
        return None
    user_profile = Path(os.environ.get("USERPROFILE", ""))
    # Start Menu searches subfolders recursively; Desktop scans top-level only so huge Desktop folders never stall open_app
    roots: list[tuple[Path, bool]] = [
        (Path(os.environ.get("PROGRAMDATA", r"C:\ProgramData")) / "Microsoft" / "Windows" / "Start Menu" / "Programs", True),
        (Path(os.environ.get("APPDATA", "")) / "Microsoft" / "Windows" / "Start Menu" / "Programs", True),
        (user_profile / "Desktop", False),
    ]
    if os.environ.get("PUBLIC"):
        roots.append((Path(os.environ["PUBLIC"]) / "Desktop", False))
    exact: list[Path] = []
    partial: list[Path] = []
    for root, recursive in roots:
        if not root.exists():
            continue
        it = root.rglob("*.lnk") if recursive else root.glob("*.lnk")
        for lnk in it:
            stem = lnk.stem.lower()
            if "卸载" in stem or "uninstall" in stem:
                continue
            if stem == q:
                exact.append(lnk)
            elif q in stem or stem in q:
                partial.append(lnk)
    if exact:
        return exact[0]
    if partial:
        partial.sort(key=lambda p: len(p.stem))
        return partial[0]
    return None


def _to_vk(key: str) -> int:
    k = key.strip().upper()
    if k in VK_MAP:
        return VK_MAP[k]
    if len(k) == 1 and ("A" <= k <= "Z" or "0" <= k <= "9"):
        return ord(k)
    raise ValueError(f"Unsupported key: {key!r}")


def _send_inputs(items: list[INPUT]) -> None:
    arr = (INPUT * len(items))(*items)
    user32.SendInput(len(items), ctypes.byref(arr), ctypes.sizeof(INPUT))


def _pixel_to_abs(px: int, py: int) -> tuple[int, int]:
    vx, vy, vw, vh = get_virtual_screen_bounds()
    ax = int(round(((px - vx) * 65535.0) / max(1, vw - 1)))
    ay = int(round(((py - vy) * 65535.0) / max(1, vh - 1)))
    return max(0, min(65535, ax)), max(0, min(65535, ay))


def _get_cursor_pos() -> tuple[int, int]:
    pt = wintypes.POINT()
    user32.GetCursorPos(ctypes.byref(pt))
    return int(pt.x), int(pt.y)


def _clipboard_get_text() -> str | None:
    if not user32.IsClipboardFormatAvailable(CF_UNICODETEXT):
        return None
    if not user32.OpenClipboard(None):
        return None
    try:
        h = user32.GetClipboardData(CF_UNICODETEXT)
        if not h:
            return None
        ptr = kernel32.GlobalLock(h)
        if not ptr:
            return None
        try:
            return ctypes.wstring_at(ptr)
        finally:
            kernel32.GlobalUnlock(h)
    finally:
        user32.CloseClipboard()


def _clipboard_set_text(text: str) -> bool:
    for _ in range(5):
        if user32.OpenClipboard(None):
            break
        time.sleep(0.02)
    else:
        return False
    try:
        user32.EmptyClipboard()
        data = (text + "\x00").encode("utf-16-le")
        hmem = kernel32.GlobalAlloc(GMEM_MOVEABLE, len(data))
        if not hmem:
            return False
        ptr = kernel32.GlobalLock(hmem)
        if not ptr:
            return False
        try:
            ctypes.memmove(ptr, data, len(data))
        finally:
            kernel32.GlobalUnlock(hmem)
        return bool(user32.SetClipboardData(CF_UNICODETEXT, hmem))
    finally:
        user32.CloseClipboard()


def _force_foreground(hwnd: int) -> None:
    """Reliably bring a window to foreground even when called from a background process."""
    SW_RESTORE = 9
    SW_SHOW = 5
    if user32.IsIconic(hwnd):
        user32.ShowWindow(hwnd, SW_RESTORE)
    else:
        user32.ShowWindow(hwnd, SW_SHOW)

    fg_hwnd = user32.GetForegroundWindow()
    if fg_hwnd == hwnd:
        return

    cur_tid = kernel32.GetCurrentThreadId()
    fg_tid = user32.GetWindowThreadProcessId(fg_hwnd, None) if fg_hwnd else 0
    tgt_tid = user32.GetWindowThreadProcessId(hwnd, None)

    attached_fg = bool(fg_tid and fg_tid != cur_tid and user32.AttachThreadInput(cur_tid, fg_tid, True))
    attached_tgt = bool(tgt_tid and tgt_tid != cur_tid and user32.AttachThreadInput(cur_tid, tgt_tid, True))
    try:
        user32.BringWindowToTop(hwnd)
        user32.SetForegroundWindow(hwnd)
        user32.SetFocus(hwnd)
    finally:
        if attached_tgt:
            user32.AttachThreadInput(cur_tid, tgt_tid, False)
        if attached_fg:
            user32.AttachThreadInput(cur_tid, fg_tid, False)


def _find_window_by_hints(hints: list[str]) -> int | None:
    """Find a visible top-level window matching any title or process name hint."""
    norm_hints = [h.lower().removesuffix(".exe") for h in hints if h]
    found_hwnd: list[int] = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def enum_cb(hwnd: int, _lparam: int) -> bool:
        if not user32.IsWindowVisible(hwnd):
            return True
        buf = ctypes.create_unicode_buffer(256)
        user32.GetWindowTextW(hwnd, buf, 256)
        title = buf.value.lower()
        if title and any(h in title for h in norm_hints):
            found_hwnd.append(hwnd)
            return False
        pid = wintypes.DWORD(0)
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        if pid.value:
            hproc = kernel32.OpenProcess(0x1000, False, pid.value)
            if hproc:
                try:
                    pbuf = ctypes.create_unicode_buffer(512)
                    sz = wintypes.DWORD(512)
                    if kernel32.QueryFullProcessImageNameW(hproc, 0, pbuf, ctypes.byref(sz)):
                        exe = pbuf.value.rsplit("\\", 1)[-1].lower().removesuffix(".exe")
                        if exe in norm_hints:
                            found_hwnd.append(hwnd)
                            return False
                finally:
                    kernel32.CloseHandle(hproc)
        return True

    user32.EnumWindows(enum_cb, 0)
    return found_hwnd[0] if found_hwnd else None


def _find_window_by_hint(hint: str) -> int | None:
    return _find_window_by_hints([hint])


class WinDriver:
    """Windows low-level action driver: UIA Invoke preferred, clipboard paste + SendInput fallback."""

    def __init__(self, humanize: bool = False) -> None:
        self.humanize = humanize

    def execute(
        self,
        cmd: str,
        args: dict[str, Any],
        node_map: dict[int, CachedNode],
        abort_event: threading.Event,
        coord_rect: tuple[int, int, int, int] | None = None,
    ) -> None:
        if abort_event.is_set():
            raise RuntimeError("aborted before execution")

        if cmd == "click_id":
            self.click_id(int(args["id"]), node_map, abort_event)
        elif cmd == "dblclick_id":
            self.dblclick_id(int(args["id"]), node_map, abort_event)
        elif cmd == "rclick_id":
            self.rclick_id(int(args["id"]), node_map, abort_event)
        elif cmd == "scroll":
            self.scroll(str(args.get("direction", "down")), int(args.get("amount", 4)), abort_event, coord_rect)
        elif cmd == "type_id":
            self.type_id(int(args["id"]), str(args["text"]), node_map, abort_event)
        elif cmd == "type":
            self.type_focused(str(args["text"]), abort_event)
        elif cmd == "tap":
            self.tap(float(args["x"]), float(args["y"]), abort_event, coord_rect)
        elif cmd == "dbltap":
            self.dbltap(float(args["x"]), float(args["y"]), abort_event, coord_rect)
        elif cmd == "swipe":
            self.swipe(
                float(args["x1"]),
                float(args["y1"]),
                float(args["x2"]),
                float(args["y2"]),
                int(args["ms"]),
                abort_event,
                coord_rect,
            )
        elif cmd == "key":
            self.press_key(str(args["name"]))
        elif cmd == "hotkey":
            keys = args.get("keys") or str(args.get("combo", "")).split("+")
            self.hotkey([str(k) for k in keys])
        elif cmd == "open_app":
            self.open_app(str(args["app"]), abort_event)
        elif cmd == "wait":
            self.sleep_interruptible(int(args["ms"]), abort_event)
        elif cmd in {"done", "ask_human", "vision"}:
            return
        else:
            raise ValueError(f"Unsupported command on Windows: {cmd}")

    def sleep_interruptible(self, ms: int, abort_event: threading.Event) -> None:
        end = time.perf_counter() + (ms / 1000.0)
        while time.perf_counter() < end:
            if abort_event.is_set():
                raise RuntimeError("aborted during wait")
            time.sleep(min(0.02, max(0.0, end - time.perf_counter())))

    def click_id(self, node_id: int, node_map: dict[int, CachedNode], abort_event: threading.Event) -> None:
        node = node_map.get(node_id)
        if node is None:
            raise KeyError(f"Control id [{node_id}] not found in current UIA map")

        # Fast path: direct UIA InvokePattern when humanize=False
        if not self.humanize and node.has_invoke and node.element is not None and node.role in {"Button", "MenuItem"}:
            try:
                pattern = node.element.GetCurrentPattern(UIA_InvokePatternId)
                if pattern is not None:
                    # QueryInterface to IUIAutomationInvokePattern dynamically
                    import comtypes.client

                    uia_mod = comtypes.client.GetModule("UIAutomationCore.dll")
                    invoke_pat = pattern.QueryInterface(uia_mod.IUIAutomationInvokePattern)
                    invoke_pat.Invoke()
                    return
            except Exception as exc:
                logger.debug("InvokePattern fallback to SendInput for [%d]: %s", node_id, exc)

        px, py = self._pick_point_in_rect(node.rect)
        self._click_pixel(px, py, abort_event)

    def dblclick_id(self, node_id: int, node_map: dict[int, CachedNode], abort_event: threading.Event) -> None:
        node = node_map.get(node_id)
        if node is None:
            raise KeyError(f"Control id [{node_id}] not found in current UIA map")
        px, py = self._pick_point_in_rect(node.rect)
        self._click_pixel(px, py, abort_event)
        self.sleep_interruptible(60, abort_event)
        self._click_pixel(px, py, abort_event)

    def rclick_id(self, node_id: int, node_map: dict[int, CachedNode], abort_event: threading.Event) -> None:
        node = node_map.get(node_id)
        if node is None:
            raise KeyError(f"Control id [{node_id}] not found in current UIA map")
        px, py = self._pick_point_in_rect(node.rect)
        self._move_mouse(px, py, abort_event)
        ax, ay = _pixel_to_abs(px, py)
        _send_inputs(
            [
                INPUT(
                    type=INPUT_MOUSE,
                    union=_INPUT_UNION(
                        mi=MOUSEINPUT(
                            dx=ax,
                            dy=ay,
                            dwFlags=MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | MOUSEEVENTF_RIGHTDOWN,
                        )
                    ),
                ),
                INPUT(
                    type=INPUT_MOUSE,
                    union=_INPUT_UNION(
                        mi=MOUSEINPUT(
                            dx=ax,
                            dy=ay,
                            dwFlags=MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | MOUSEEVENTF_RIGHTUP,
                        )
                    ),
                ),
            ]
        )

    def scroll(
        self,
        direction: str,
        amount: int,
        abort_event: threading.Event,
        coord_rect: tuple[int, int, int, int] | None = None,
    ) -> None:
        """Scroll foreground window using native Win32 MOUSEEVENTF_WHEEL notches."""
        if coord_rect is not None:
            cx, cy = (coord_rect[0] + coord_rect[2]) // 2, (coord_rect[1] + coord_rect[3]) // 2
        else:
            vx, vy, vw, vh = get_virtual_screen_bounds()
            cx, cy = vx + vw // 2, vy + vh // 2
        self._move_mouse(cx, cy, abort_event)
        delta = 120 if direction.lower() == "up" else -120
        # mouseData is DWORD (unsigned 32-bit); pack signed delta via ctypes
        udelta = ctypes.c_uint32(delta).value
        for _ in range(max(1, min(20, amount))):
            if abort_event.is_set():
                raise RuntimeError("aborted during scroll")
            _send_inputs(
                [
                    INPUT(
                        type=INPUT_MOUSE,
                        union=_INPUT_UNION(mi=MOUSEINPUT(mouseData=udelta, dwFlags=MOUSEEVENTF_WHEEL)),
                    )
                ]
            )
            self.sleep_interruptible(25, abort_event)

    def type_id(
        self,
        node_id: int,
        text: str,
        node_map: dict[int, CachedNode],
        abort_event: threading.Event,
    ) -> None:
        node = node_map.get(node_id)
        if node is None:
            raise KeyError(f"Control id [{node_id}] not found in current UIA map")

        # Focus element via click + UIA SetFocus to guarantee caret activation across Win11 Notepad/Qt/Electron
        px, py = self._pick_point_in_rect(node.rect)
        self._click_pixel(px, py, abort_event)
        try:
            if node.element is not None:
                node.element.SetFocus()
        except Exception:
            pass
        self.sleep_interruptible(55, abort_event)

        # For single-line Edit or OCR-synthesized search/input targets, select all first so we replace stale content cleanly
        if node.role in {"Edit", "ComboBox", "OCR"}:
            self.hotkey(["CTRL", "A"])
            self.sleep_interruptible(30, abort_event)

        if self.humanize:
            self.sleep_interruptible(random.randint(120, 320), abort_event)

        # Clipboard-backed paste: immune to Chinese IME interference and preserves newlines cleanly
        self.type_focused(text, abort_event)

    def type_focused(self, text: str, abort_event: threading.Event) -> None:
        """Paste Unicode text into whichever control currently has keyboard focus."""
        prev_clip = _clipboard_get_text()
        if not _clipboard_set_text(text):
            raise RuntimeError("Failed to set Windows clipboard for typing")
        try:
            self.sleep_interruptible(60, abort_event)
            self.hotkey(["CTRL", "V"])
            self.sleep_interruptible(90, abort_event)
        finally:
            if prev_clip is not None:
                _clipboard_set_text(prev_clip)

    @staticmethod
    def _norm_to_pixel(x: float, y: float, coord_rect: tuple[int, int, int, int] | None) -> tuple[int, int]:
        if coord_rect is not None:
            left, top, right, bottom = coord_rect
            return int(left + x * max(1, right - left)), int(top + y * max(1, bottom - top))
        vx, vy, vw, vh = get_virtual_screen_bounds()
        return int(vx + x * vw), int(vy + y * vh)

    def tap(
        self,
        x: float,
        y: float,
        abort_event: threading.Event,
        coord_rect: tuple[int, int, int, int] | None = None,
    ) -> None:
        px, py = self._norm_to_pixel(x, y, coord_rect)
        self._click_pixel(px, py, abort_event)

    def dbltap(
        self,
        x: float,
        y: float,
        abort_event: threading.Event,
        coord_rect: tuple[int, int, int, int] | None = None,
    ) -> None:
        px, py = self._norm_to_pixel(x, y, coord_rect)
        self._click_pixel(px, py, abort_event)
        self.sleep_interruptible(60, abort_event)
        self._click_pixel(px, py, abort_event)

    def swipe(
        self,
        x1: float,
        y1: float,
        x2: float,
        y2: float,
        ms: int,
        abort_event: threading.Event,
        coord_rect: tuple[int, int, int, int] | None = None,
    ) -> None:
        sx, sy = self._norm_to_pixel(x1, y1, coord_rect)
        ex, ey = self._norm_to_pixel(x2, y2, coord_rect)

        self._move_mouse(sx, sy, abort_event)
        ax, ay = _pixel_to_abs(sx, sy)
        _send_inputs(
            [
                INPUT(
                    type=INPUT_MOUSE,
                    union=_INPUT_UNION(
                        mi=MOUSEINPUT(
                            dx=ax,
                            dy=ay,
                            dwFlags=MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | MOUSEEVENTF_LEFTDOWN,
                        )
                    ),
                )
            ]
        )
        try:
            self._bezier_move(sx, sy, ex, ey, max(100, ms), abort_event)
        finally:
            ax2, ay2 = _pixel_to_abs(ex, ey)
            _send_inputs(
                [
                    INPUT(
                        type=INPUT_MOUSE,
                        union=_INPUT_UNION(
                            mi=MOUSEINPUT(
                                dx=ax2,
                                dy=ay2,
                                dwFlags=MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | MOUSEEVENTF_LEFTUP,
                            )
                        ),
                    )
                ]
            )

    def press_key(self, name: str) -> None:
        vk = _to_vk(name)
        ext = KEYEVENTF_EXTENDEDKEY if vk in EXTENDED_VKS else 0
        _send_inputs(
            [
                INPUT(type=INPUT_KEYBOARD, union=_INPUT_UNION(ki=KEYBDINPUT(wVk=vk, dwFlags=ext))),
                INPUT(
                    type=INPUT_KEYBOARD,
                    union=_INPUT_UNION(ki=KEYBDINPUT(wVk=vk, dwFlags=ext | KEYEVENTF_KEYUP)),
                ),
            ]
        )

    def hotkey(self, keys: list[str]) -> None:
        vks = [_to_vk(k) for k in keys]
        downs = [
            INPUT(
                type=INPUT_KEYBOARD,
                union=_INPUT_UNION(
                    ki=KEYBDINPUT(wVk=vk, dwFlags=KEYEVENTF_EXTENDEDKEY if vk in EXTENDED_VKS else 0)
                ),
            )
            for vk in vks
        ]
        ups = [
            INPUT(
                type=INPUT_KEYBOARD,
                union=_INPUT_UNION(
                    ki=KEYBDINPUT(
                        wVk=vk,
                        dwFlags=(KEYEVENTF_EXTENDEDKEY if vk in EXTENDED_VKS else 0) | KEYEVENTF_KEYUP,
                    )
                ),
            )
            for vk in reversed(vks)
        ]
        _send_inputs(downs + ups)

    def open_app(self, app: str, abort_event: threading.Event) -> None:
        raw = app.strip()
        # Direct URL open: opens cleanly in a new default-browser tab without overwriting the Web Console!
        if raw.lower().startswith(("http://", "https://")):
            os.startfile(raw)
            self.sleep_interruptible(1200, abort_event)
            return

        key = raw.lower()
        if key in APP_ALIASES:
            target, hints = APP_ALIASES[key]
        else:
            target = raw
            hints = [os.path.basename(target), target]

        hwnd = _find_window_by_hints(hints)
        if hwnd:
            _force_foreground(hwnd)
            self.sleep_interruptible(250, abort_event)
            return

        prev_fg = int(user32.GetForegroundWindow())
        shortcut = _find_start_menu_shortcut(target) or _find_start_menu_shortcut(raw)
        if shortcut is not None:
            logger.info("Launching Start Menu shortcut: %s", shortcut)
            os.startfile(str(shortcut))
        else:
            subprocess.Popen([target], shell=False)

        # Poll up to 4.0s for the newly launched window (handles UWP & Electron/CEF cold starts)
        deadline = time.perf_counter() + 4.0
        while time.perf_counter() < deadline:
            self.sleep_interruptible(180, abort_event)
            hwnd = _find_window_by_hints(hints)
            if hwnd:
                _force_foreground(hwnd)
                self.sleep_interruptible(250, abort_event)
                return
            cur_fg = int(user32.GetForegroundWindow())
            if cur_fg and cur_fg != prev_fg:
                self.sleep_interruptible(250, abort_event)
                return

    def _pick_point_in_rect(self, rect: tuple[int, int, int, int]) -> tuple[int, int]:
        left, top, right, bottom = rect
        cx = (left + right) // 2
        cy = (top + bottom) // 2
        if not self.humanize:
            return cx, cy
        max_dx = max(0, min(12, (right - left) // 4))
        max_dy = max(0, min(12, (bottom - top) // 4))
        return cx + random.randint(-max_dx, max_dx), cy + random.randint(-max_dy, max_dy)

    def _move_mouse(self, px: int, py: int, abort_event: threading.Event) -> None:
        if self.humanize:
            sx, sy = _get_cursor_pos()
            self._bezier_move(sx, sy, px, py, random.randint(140, 280), abort_event)
        else:
            ax, ay = _pixel_to_abs(px, py)
            _send_inputs(
                [
                    INPUT(
                        type=INPUT_MOUSE,
                        union=_INPUT_UNION(
                            mi=MOUSEINPUT(
                                dx=ax,
                                dy=ay,
                                dwFlags=MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                            )
                        ),
                    )
                ]
            )

    def _bezier_move(
        self,
        sx: int,
        sy: int,
        ex: int,
        ey: int,
        duration_ms: int,
        abort_event: threading.Event,
    ) -> None:
        steps = max(8, min(40, duration_ms // 12))
        ctrl1_x = sx + (ex - sx) * 0.3 + random.randint(-30, 30)
        ctrl1_y = sy + (ey - sy) * 0.3 + random.randint(-30, 30)
        ctrl2_x = sx + (ex - sx) * 0.7 + random.randint(-20, 20)
        ctrl2_y = sy + (ey - sy) * 0.7 + random.randint(-20, 20)
        step_sleep = (duration_ms / 1000.0) / steps

        for i in range(1, steps + 1):
            if abort_event.is_set():
                raise RuntimeError("aborted during cursor move")
            t = i / steps
            # Ease-in-out cubic progression
            u = 3 * t * t - 2 * t * t * t
            inv = 1.0 - u
            x = int(inv**3 * sx + 3 * inv**2 * u * ctrl1_x + 3 * inv * u**2 * ctrl2_x + u**3 * ex)
            y = int(inv**3 * sy + 3 * inv**2 * u * ctrl1_y + 3 * inv * u**2 * ctrl2_y + u**3 * ey)
            ax, ay = _pixel_to_abs(x, y)
            _send_inputs(
                [
                    INPUT(
                        type=INPUT_MOUSE,
                        union=_INPUT_UNION(
                            mi=MOUSEINPUT(
                                dx=ax,
                                dy=ay,
                                dwFlags=MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                            )
                        ),
                    )
                ]
            )
            time.sleep(step_sleep)

    def _click_pixel(self, px: int, py: int, abort_event: threading.Event) -> None:
        self._move_mouse(px, py, abort_event)
        ax, ay = _pixel_to_abs(px, py)
        _send_inputs(
            [
                INPUT(
                    type=INPUT_MOUSE,
                    union=_INPUT_UNION(
                        mi=MOUSEINPUT(
                            dx=ax,
                            dy=ay,
                            dwFlags=MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | MOUSEEVENTF_LEFTDOWN,
                        )
                    ),
                ),
                INPUT(
                    type=INPUT_MOUSE,
                    union=_INPUT_UNION(
                        mi=MOUSEINPUT(
                            dx=ax,
                            dy=ay,
                            dwFlags=MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | MOUSEEVENTF_LEFTUP,
                        )
                    ),
                ),
            ]
        )
