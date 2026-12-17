from __future__ import annotations

import ctypes
import ctypes.wintypes as wintypes
import logging
import math
import threading
import time
from typing import Callable

logger = logging.getLogger("stream_pilot.interrupt_win")

user32 = ctypes.windll.user32
kernel32 = ctypes.windll.kernel32

WH_KEYBOARD_LL = 13
WH_MOUSE_LL = 14

WM_KEYDOWN = 0x0100
WM_SYSKEYDOWN = 0x0104
WM_MOUSEMOVE = 0x0200
WM_LBUTTONDOWN = 0x0201
WM_RBUTTONDOWN = 0x0204
WM_MBUTTONDOWN = 0x0207
WM_QUIT = 0x0012

# Kernel-injected flags: 100% distinguish SendInput from physical human hardware!
LLMHF_INJECTED = 0x00000001
LLMHF_LOWER_IL_INJECTED = 0x00000002
LLKHF_INJECTED = 0x00000010

VK_ESCAPE = 0x1B

ULONG_PTR = ctypes.c_ulonglong if ctypes.sizeof(ctypes.c_void_p) == 8 else ctypes.c_ulong
LRESULT = ctypes.c_longlong if ctypes.sizeof(ctypes.c_void_p) == 8 else ctypes.c_long


class MSLLHOOKSTRUCT(ctypes.Structure):
    _fields_ = [
        ("pt", wintypes.POINT),
        ("mouseData", wintypes.DWORD),
        ("flags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ULONG_PTR),
    ]


class KBDLLHOOKSTRUCT(ctypes.Structure):
    _fields_ = [
        ("vkCode", wintypes.DWORD),
        ("scanCode", wintypes.DWORD),
        ("flags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ULONG_PTR),
    ]


HOOKPROC = ctypes.WINFUNCTYPE(LRESULT, ctypes.c_int, wintypes.WPARAM, wintypes.LPARAM)

user32.SetWindowsHookExW.argtypes = [ctypes.c_int, HOOKPROC, wintypes.HINSTANCE, wintypes.DWORD]
user32.SetWindowsHookExW.restype = wintypes.HHOOK
user32.CallNextHookEx.argtypes = [wintypes.HHOOK, ctypes.c_int, wintypes.WPARAM, wintypes.LPARAM]
user32.CallNextHookEx.restype = LRESULT
user32.UnhookWindowsHookEx.argtypes = [wintypes.HHOOK]
user32.UnhookWindowsHookEx.restype = wintypes.BOOL


class HumanInterruptGuard:
    """Native WH_MOUSE_LL + WH_KEYBOARD_LL guard using kernel INJECTED flags.

    Because our own SendInput actions carry LLMHF_INJECTED / LLKHF_INJECTED, physical
    human mouse movement (> move_threshold_px), clicks, or keystrokes are detected
    with zero false positives even when Bezier humanization is enabled.
    """

    def __init__(
        self,
        on_interrupt: Callable[[str], None],
        *,
        move_threshold_px: float = 12.0,
        cooldown_sec: float = 0.5,
    ) -> None:
        self._on_interrupt = on_interrupt
        self._move_threshold_px = move_threshold_px
        self._cooldown_sec = cooldown_sec

        self._armed = False
        self._anchor_pt: tuple[int, int] | None = None
        self._last_fire_ts = 0.0
        self._thread: threading.Thread | None = None
        self._thread_id: int | None = None
        self._ready = threading.Event()
        self._mouse_hook: Any = None
        self._kbd_hook: Any = None
        self._mouse_cb: Any = None
        self._kbd_cb: Any = None

    @property
    def armed(self) -> bool:
        return self._armed

    def arm(self) -> None:
        self._anchor_pt = None
        self._armed = True

    def disarm(self) -> None:
        self._armed = False
        self._anchor_pt = None

    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._ready.clear()
        self._thread = threading.Thread(target=self._run_loop, name="HumanInterruptHook", daemon=True)
        self._thread.start()
        self._ready.wait(timeout=3.0)

    def stop(self) -> None:
        self._armed = False
        if self._thread_id:
            user32.PostThreadMessageW(self._thread_id, WM_QUIT, 0, 0)
        if self._thread:
            self._thread.join(timeout=2.0)
            self._thread = None

    def _trigger(self, reason: str) -> None:
        now = time.perf_counter()
        if now - self._last_fire_ts < self._cooldown_sec:
            return
        self._last_fire_ts = now
        self._armed = False
        self._anchor_pt = None
        try:
            self._on_interrupt(reason)
        except Exception as exc:
            logger.exception("Error in interrupt callback: %s", exc)

    def _run_loop(self) -> None:
        self._thread_id = kernel32.GetCurrentThreadId()

        def mouse_proc(n_code: int, w_param: int, l_param: int) -> int:
            if n_code >= 0 and self._armed:
                info = ctypes.cast(l_param, ctypes.POINTER(MSLLHOOKSTRUCT)).contents
                injected = bool(info.flags & (LLMHF_INJECTED | LLMHF_LOWER_IL_INJECTED))
                if not injected:
                    if w_param in (WM_LBUTTONDOWN, WM_RBUTTONDOWN, WM_MBUTTONDOWN):
                        self._trigger("manual_mouse_click")
                    elif w_param == WM_MOUSEMOVE:
                        pt = (int(info.pt.x), int(info.pt.y))
                        if self._anchor_pt is None:
                            self._anchor_pt = pt
                        else:
                            dist = math.hypot(pt[0] - self._anchor_pt[0], pt[1] - self._anchor_pt[1])
                            if dist >= self._move_threshold_px:
                                self._trigger("manual_mouse_move")
            return user32.CallNextHookEx(self._mouse_hook, n_code, w_param, l_param)

        def kbd_proc(n_code: int, w_param: int, l_param: int) -> int:
            if n_code >= 0 and self._armed and w_param in (WM_KEYDOWN, WM_SYSKEYDOWN):
                info = ctypes.cast(l_param, ctypes.POINTER(KBDLLHOOKSTRUCT)).contents
                injected = bool(info.flags & LLKHF_INJECTED)
                if not injected:
                    if info.vkCode == VK_ESCAPE:
                        self._trigger("manual_esc")
                    else:
                        self._trigger(f"manual_key_vk_{info.vkCode}")
            return user32.CallNextHookEx(self._kbd_hook, n_code, w_param, l_param)

        self._mouse_cb = HOOKPROC(mouse_proc)
        self._kbd_cb = HOOKPROC(kbd_proc)

        # Low-level hooks accept NULL hMod on modern Windows
        self._mouse_hook = user32.SetWindowsHookExW(WH_MOUSE_LL, self._mouse_cb, None, 0)
        self._kbd_hook = user32.SetWindowsHookExW(WH_KEYBOARD_LL, self._kbd_cb, None, 0)

        if not self._mouse_hook or not self._kbd_hook:
            logger.warning(
                "Failed to install one or more LL hooks (mouse=%s, kbd=%s)",
                bool(self._mouse_hook),
                bool(self._kbd_hook),
            )
        else:
            logger.info("Native Win32 human-interrupt hooks active (INJECTED-aware)")

        self._ready.set()
        msg = wintypes.MSG()
        while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
            user32.TranslateMessage(ctypes.byref(msg))
            user32.DispatchMessageW(ctypes.byref(msg))

        if self._mouse_hook:
            user32.UnhookWindowsHookEx(self._mouse_hook)
            self._mouse_hook = None
        if self._kbd_hook:
            user32.UnhookWindowsHookEx(self._kbd_hook)
            self._kbd_hook = None
