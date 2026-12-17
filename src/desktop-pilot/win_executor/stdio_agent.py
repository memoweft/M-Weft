"""
Embedded Windows Thin Native Executor for M-Weft (private stdin/stdout NDJSON — zero open ports).
Runs on M-Weft's bundled Python runtime with native UIA (~30ms) + Windows WinRT OCR (0 VRAM) +
cropped Set-of-Mark screenshots + Win32 SendInput + WH_MOUSE_LL/WH_KEYBOARD_LL human interrupt guard.
"""
from __future__ import annotations

import json
import os
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any

# Ensure our own package directory and bundled vendor directory are importable
_THIS_DIR = os.path.dirname(os.path.abspath(__file__))
_ROOT_DIR = os.path.dirname(_THIS_DIR)
_VENDOR_DIR = os.path.join(_ROOT_DIR, "vendor")
_ENV_VENDOR = os.environ.get("WEFTMATE_PILOT_VENDOR", "").strip()
for _p in (_ROOT_DIR, _VENDOR_DIR, _ENV_VENDOR):
    if _p and os.path.isdir(_p) and _p not in sys.path:
        sys.path.insert(0, _p)

from win_executor.dirty_frame import DirtyFrameCapturer
from win_executor.driver_win import WinDriver
from win_executor.interrupt_win import HumanInterruptGuard
from win_executor.ocr_winrt import WinRTOCRExtractor
from win_executor.uia_tree import (
    UISnapshot,
    WinUIATreeExtractor,
    enable_dpi_awareness,
    get_foreground_window_meta,
    get_window_rect_clamped,
)


class StdioDesktopExecutor:
    def __init__(self) -> None:
        enable_dpi_awareness()
        self.driver = WinDriver(humanize=False)
        self.uia = WinUIATreeExtractor(max_nodes=90, max_depth=20)
        self.ocr = WinRTOCRExtractor(max_nodes=90, max_long_edge=1280)
        self.capturer = DirtyFrameCapturer(max_long_edge=1280, jpeg_quality=78, mse_threshold=4.0)
        self._com_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="MWeftUIA-STA")
        self._snapshot: UISnapshot | None = None
        self._active_coord_rect: tuple[int, int, int, int] | None = None
        self._abort_event = threading.Event()
        self._interrupt_lock = threading.Lock()
        self._interrupted_reason: str | None = None
        self._executing = False
        self._guard = HumanInterruptGuard(self._on_human_interrupt)

    def start(self) -> None:
        try:
            self._guard.start()
        except Exception:
            pass

    def close(self) -> None:
        try:
            self._guard.stop()
        except Exception:
            pass
        self.ocr.close()
        self._com_pool.shutdown(wait=False)

    def _on_human_interrupt(self, reason: str) -> None:
        with self._interrupt_lock:
            if self._executing:
                self._interrupted_reason = reason
                self._abort_event.set()

    def _consume_interrupt(self) -> str | None:
        with self._interrupt_lock:
            reason = self._interrupted_reason
            self._interrupted_reason = None
            return reason

    def _reset_interrupt(self) -> None:
        with self._interrupt_lock:
            self._interrupted_reason = None
            self._abort_event.clear()

    def _capture_snapshot_sta(self) -> UISnapshot:
        snap = self.uia.capture_foreground()
        # Self-rendered / sparse UIA window -> automatically fall back to 0-VRAM Windows WinRT OCR
        if len(snap.elements) <= 2 and snap.hwnd:
            ocr_snap = self.ocr.capture_window_as_tree(snap.hwnd, snap.app_id, snap.window_title)
            if len(ocr_snap.elements) > len(snap.elements):
                snap = ocr_snap
        return snap

    def _observe_sta(self, with_image: bool) -> dict[str, Any]:
        snap = self._capture_snapshot_sta()
        self._snapshot = snap
        frame_b64: str | None = None

        if with_image:
            win_rect = snap.window_rect or (get_window_rect_clamped(snap.hwnd) if snap.hwnd else None)
            som_boxes = [
                (n.id, (n.rect[0] + n.rect[2]) // 2, (n.rect[1] + n.rect[3]) // 2)
                for n in snap.node_map.values()
            ]
            cap = self.capturer.capture(force=True, crop_rect=win_rect, som_boxes=som_boxes)
            frame_b64 = cap.frame_b64
            self._active_coord_rect = cap.crop_rect
        else:
            self._active_coord_rect = snap.window_rect or (get_window_rect_clamped(snap.hwnd) if snap.hwnd else None)

        return {
            "ok": True,
            "platform": "win",
            "appId": snap.app_id,
            "windowTitle": snap.window_title,
            "pageSig": snap.page_sig,
            "skeletonSig": snap.skeleton_sig,
            "source": snap.source,
            "elementCount": len(snap.elements),
            "extractMs": round(snap.extract_ms, 1),
            "uiTree": snap.ui_tree,
            "elements": [el.to_dict() for el in snap.elements],
            **({"frameB64": frame_b64} if frame_b64 else {}),
        }

    def _execute_sta(self, cmd: str, args: dict[str, Any], humanize: bool) -> dict[str, Any]:
        self._reset_interrupt()
        self.driver.humanize = bool(humanize)
        with self._interrupt_lock:
            self._executing = True
        try:
            snap = self._snapshot
            if snap is None and cmd in ("click_id", "dblclick_id", "rclick_id", "type_id"):
                snap = self._capture_snapshot_sta()
                self._snapshot = snap

            node_map = snap.node_map if snap else {}
            mapped_args = dict(args)
            if cmd == "scroll" and "steps" in mapped_args and "amount" not in mapped_args:
                mapped_args["amount"] = mapped_args["steps"]
            if cmd == "open_app" and "target" in mapped_args and "app" not in mapped_args:
                mapped_args["app"] = mapped_args["target"]

            try:
                self.driver.execute(
                    cmd,
                    mapped_args,
                    node_map,
                    self._abort_event,
                    coord_rect=self._active_coord_rect,
                )
            except Exception as exc:
                reason = self._consume_interrupt()
                if reason:
                    return {"ok": False, "interrupted": True, "interruptReason": reason}
                return {"ok": False, "error": str(exc)}

            reason = self._consume_interrupt()
            if reason:
                return {"ok": False, "interrupted": True, "interruptReason": reason}
            if cmd != "wait":
                time.sleep(0.22)
            return {"ok": True}
        finally:
            with self._interrupt_lock:
                self._executing = False

    def handle(self, req: dict[str, Any]) -> dict[str, Any]:
        op = req.get("op")
        if op == "status":
            hwnd, app_id, title, _cls = get_foreground_window_meta()
            return {"ok": True, "connected": True, "platform": "win", "lastApp": app_id, "windowTitle": title, "hwnd": hwnd}
        if op == "stop":
            self._abort_event.set()
            return {"ok": True, "stopped": True}
        if op == "observe":
            with_image = bool(req.get("withImage", False))
            return self._com_pool.submit(self._observe_sta, with_image).result(timeout=20)
        if op == "execute":
            cmd = str(req.get("cmd", ""))
            args = req.get("args") if isinstance(req.get("args"), dict) else {}
            humanize = bool(req.get("humanize", False))
            return self._com_pool.submit(self._execute_sta, cmd, args, humanize).result(timeout=25)
        return {"ok": False, "error": f"unknown op: {op}"}


def main() -> None:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    executor = StdioDesktopExecutor()
    executor.start()
    sys.stdout.write(json.dumps({"ready": True, "platform": "win"}, ensure_ascii=False) + "\n")
    sys.stdout.flush()
    try:
        for raw_line in sys.stdin:
            line = raw_line.lstrip("\ufeff").strip()
            if not line:
                continue
            req_id = None
            try:
                req = json.loads(line)
                req_id = req.get("id")
                resp = executor.handle(req)
            except Exception as exc:
                resp = {"ok": False, "error": str(exc)}
            if req_id is not None:
                resp["id"] = req_id
            sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
            sys.stdout.flush()
    finally:
        executor.close()


if __name__ == "__main__":
    main()
