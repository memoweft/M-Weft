from __future__ import annotations

import json
import os
import subprocess
import tempfile
import threading
import time
from typing import Any

import mss
from PIL import Image

from win_executor.protocol_types import UIElementInfo
from win_executor.uia_tree import (
    CachedNode,
    UISnapshot,
    _sanitize_text,
    compute_signatures,
    format_pruned_tree,
    get_virtual_screen_bounds,
    get_window_rect_clamped,
)

# Persistent PowerShell WinRT OCR worker (0 MB extra deps, 0 VRAM, built-in Windows 10/11 zh-Hans-CN + en)
_PS_WINRT_OCR_SCRIPT = r"""
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]
function Await-WinRT($op, $resultType) {
    $netTask = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($op))
    $netTask.Wait() | Out-Null
    return $netTask.Result
}
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if ($null -eq $engine) {
    $langs = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages
    if ($langs.Count -gt 0) {
        $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($langs[0])
    }
}
[Console]::Out.WriteLine('{"ready":true}')
[Console]::Out.Flush()
while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $path = $line.Trim()
    if (-not $path) { continue }
    try {
        if ($null -eq $engine) {
            [Console]::Out.WriteLine('{"ok":false,"items":[]}')
            [Console]::Out.Flush()
            continue
        }
        $file = Await-WinRT ([Windows.Storage.StorageFile]::GetFileFromPathAsync($path)) ([Windows.Storage.StorageFile])
        $stream = Await-WinRT ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
        $decoder = Await-WinRT ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
        $bmp = Await-WinRT ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
        $ocrRes = Await-WinRT ($engine.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])
        $items = New-Object System.Collections.ArrayList
        foreach ($ln in $ocrRes.Lines) {
            $txt = $ln.Text.Trim()
            if (-not $txt) { continue }
            $minX = [double]::PositiveInfinity; $minY = [double]::PositiveInfinity
            $maxX = 0.0; $maxY = 0.0
            foreach ($w in $ln.Words) {
                $r = $w.BoundingRect
                if ($r.X -lt $minX) { $minX = $r.X }
                if ($r.Y -lt $minY) { $minY = $r.Y }
                if (($r.X + $r.Width) -gt $maxX) { $maxX = $r.X + $r.Width }
                if (($r.Y + $r.Height) -gt $maxY) { $maxY = $r.Y + $r.Height }
            }
            if ($maxX -gt $minX -and $maxY -gt $minY) {
                $null = $items.Add(@{ text = $txt; l = [int][Math]::Round($minX); t = [int][Math]::Round($minY); r = [int][Math]::Round($maxX); b = [int][Math]::Round($maxY) })
            }
        }
        $stream.Dispose()
        $json = @{ ok = $true; items = $items } | ConvertTo-Json -Compress -Depth 4
        [Console]::Out.WriteLine($json)
        [Console]::Out.Flush()
    } catch {
        [Console]::Out.WriteLine('{"ok":false,"items":[]}')
        [Console]::Out.Flush()
    }
}
"""


class WinRTOCRExtractor:
    """Zero-dependency, zero-VRAM Windows 10/11 native WinRT OCR fallback for self-rendered windows."""

    def __init__(self, max_nodes: int = 90, max_long_edge: int = 1280) -> None:
        self.max_nodes = max_nodes
        self.max_long_edge = max_long_edge
        self._proc: subprocess.Popen[str] | None = None
        self._lock = threading.Lock()
        self._tmp_png = os.path.join(tempfile.gettempdir(), f"mweft_winrt_ocr_{os.getpid()}.png")

    def _ensure_worker(self) -> subprocess.Popen[str] | None:
        if self._proc is not None and self._proc.poll() is None:
            return self._proc
        try:
            creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            proc = subprocess.Popen(
                ["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", _PS_WINRT_OCR_SCRIPT],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                text=True,
                encoding="utf-8",
                errors="replace",
                creationflags=creationflags,
            )
            assert proc.stdout is not None
            ready = proc.stdout.readline()
            if '"ready":true' not in ready:
                proc.kill()
                return None
            self._proc = proc
            return proc
        except Exception:
            return None

    def close(self) -> None:
        with self._lock:
            if self._proc is not None:
                try:
                    self._proc.kill()
                except Exception:
                    pass
                self._proc = None
            try:
                if os.path.exists(self._tmp_png):
                    os.remove(self._tmp_png)
            except Exception:
                pass

    def capture_window_as_tree(self, hwnd: int, app_id: str, window_title: str) -> UISnapshot:
        t0 = time.perf_counter()
        vx, vy, vw, vh = get_virtual_screen_bounds()
        wl, wt, wr, wb = get_window_rect_clamped(hwnd)
        ww, wh = max(1, wr - wl), max(1, wb - wt)

        with mss.MSS() as sct:
            raw = sct.grab({"left": wl, "top": wt, "width": ww, "height": wh})
            img = Image.frombytes("RGB", raw.size, raw.rgb)

        scale = 1.0
        long_edge = max(ww, wh)
        if long_edge > self.max_long_edge:
            scale = self.max_long_edge / float(long_edge)
            img = img.resize((max(1, int(ww * scale)), max(1, int(wh * scale))), Image.Resampling.BILINEAR)
        inv_scale = 1.0 / scale

        ocr_items: list[dict[str, Any]] = []
        with self._lock:
            proc = self._ensure_worker()
            if proc is not None and proc.stdin is not None and proc.stdout is not None:
                try:
                    img.save(self._tmp_png, format="PNG")
                    proc.stdin.write(self._tmp_png + "\n")
                    proc.stdin.flush()
                    line = proc.stdout.readline()
                    if line:
                        parsed = json.loads(line)
                        raw_list = parsed.get("items") or []
                        if isinstance(raw_list, dict):
                            raw_list = [raw_list]
                        ocr_items = raw_list
                except Exception:
                    self.close()

        rows: list[tuple[int, int, int, int, str]] = []
        for item in ocr_items:
            text = _sanitize_text(str(item.get("text") or ""), 72)
            if not text:
                continue
            left = int(round(wl + float(item.get("l", 0)) * inv_scale))
            top = int(round(wt + float(item.get("t", 0)) * inv_scale))
            right = int(round(wl + float(item.get("r", 0)) * inv_scale))
            bottom = int(round(wt + float(item.get("b", 0)) * inv_scale))
            if right - left < 4 or bottom - top < 4:
                continue
            rows.append((left, top, right, bottom, text))

        rows.sort(key=lambda r: (r[1] // 20, r[0]))
        nodes: list[CachedNode] = []
        for left, top, right, bottom, text in rows[: self.max_nodes]:
            cx = max(0.0, min(1.0, ((left + right) / 2.0 - vx) / vw))
            cy = max(0.0, min(1.0, ((top + bottom) / 2.0 - vy) / vh))
            nodes.append(
                CachedNode(
                    id=len(nodes) + 1,
                    role="OCR",
                    text=text,
                    value="",
                    automation_id="",
                    rect=(left, top, right, bottom),
                    cx=cx,
                    cy=cy,
                    clickable=True,
                    editable=False,
                    has_invoke=False,
                    has_value=False,
                    element=None,
                )
            )

        page_sig, skeleton_sig = compute_signatures(app_id, window_title, nodes)
        ui_tree = format_pruned_tree(window_title, nodes)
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
        extract_ms = (time.perf_counter() - t0) * 1000.0
        return UISnapshot(
            hwnd=hwnd,
            app_id=app_id,
            window_title=window_title,
            page_sig=page_sig,
            skeleton_sig=skeleton_sig,
            ui_tree=ui_tree,
            elements=elements,
            node_map=node_map,
            extract_ms=extract_ms,
            source="ocr",
            window_rect=(wl, wt, wr, wb),
        )
