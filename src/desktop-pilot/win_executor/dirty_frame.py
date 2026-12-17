from __future__ import annotations

import base64
import io
from dataclasses import dataclass

import mss
import numpy as np
from PIL import Image, ImageDraw


@dataclass
class FrameCapture:
    frame_b64: str | None
    diff_score: float
    width: int
    height: int
    size_bytes: int
    skipped_unchanged: bool
    crop_rect: tuple[int, int, int, int] | None = None  # (left, top, right, bottom) in physical pixels


class DirtyFrameCapturer:
    """On-demand screenshot capture with long-edge downsampling & MSE dirty detection."""

    def __init__(
        self,
        max_long_edge: int = 1280,
        jpeg_quality: int = 78,
        mse_threshold: float = 4.0,
    ) -> None:
        self.max_long_edge = max_long_edge
        self.jpeg_quality = jpeg_quality
        self.mse_threshold = mse_threshold
        self._last_thumb: np.ndarray | None = None

    def reset(self) -> None:
        self._last_thumb = None

    def capture(
        self,
        *,
        force: bool = False,
        monitor_index: int = 1,
        crop_rect: tuple[int, int, int, int] | None = None,
        som_boxes: list[tuple[int, int, int]] | None = None,
    ) -> FrameCapture:
        """Capture active window (when crop_rect given) or monitor, with SoM tags + 0.1 ruler grid.

        som_boxes: list of (elem_id, center_px_x, center_px_y) in physical screen pixels.
        """
        with mss.MSS() as sct:
            if crop_rect is not None and (crop_rect[2] - crop_rect[0]) >= 160 and (crop_rect[3] - crop_rect[1]) >= 120:
                cl, ct, cr, cb = crop_rect
                region = {"left": cl, "top": ct, "width": cr - cl, "height": cb - ct}
                raw = sct.grab(region)
                active_rect = (cl, ct, cr, cb)
            else:
                idx = monitor_index if monitor_index < len(sct.monitors) else 0
                mon = sct.monitors[idx]
                raw = sct.grab(mon)
                active_rect = (mon["left"], mon["top"], mon["left"] + mon["width"], mon["top"] + mon["height"])
            img = Image.frombytes("RGB", raw.size, raw.rgb)

        # Compute fast grayscale thumbnail MSE against previous frame
        thumb = np.asarray(img.convert("L").resize((160, 90), Image.Resampling.BILINEAR), dtype=np.float32)
        if self._last_thumb is None:
            diff_score = 100.0
        else:
            diff_score = float(np.mean((thumb - self._last_thumb) ** 2))

        if not force and self._last_thumb is not None and diff_score < self.mse_threshold:
            return FrameCapture(
                frame_b64=None,
                diff_score=round(diff_score, 3),
                width=img.width,
                height=img.height,
                size_bytes=0,
                skipped_unchanged=True,
                crop_rect=active_rect,
            )

        self._last_thumb = thumb

        w, h = img.size
        long_edge = max(w, h)
        if long_edge > self.max_long_edge:
            scale = self.max_long_edge / float(long_edge)
            img = img.resize((max(1, int(w * scale)), max(1, int(h * scale))), Image.Resampling.LANCZOS)

        # Always draw subtle 0.1-step coordinate ruler grid on vision frames for high-precision tap grounding
        overlay = Image.new("RGBA", img.size, (0, 0, 0, 0))
        odraw = ImageDraw.Draw(overlay)
        iw, ih = img.size
        for i in range(1, 10):
            frac = i / 10.0
            lbl = f".{i}"
            x = int(frac * iw)
            y = int(frac * ih)
            odraw.line([(x, 0), (x, ih)], fill=(0, 220, 255, 55), width=1)
            odraw.line([(0, y), (iw, y)], fill=(0, 220, 255, 55), width=1)
            odraw.rectangle([x - 10, 2, x + 12, 15], fill=(0, 0, 0, 185))
            odraw.text((x - 7, 3), lbl, fill=(0, 255, 255, 255))
            odraw.rectangle([2, y - 7, 24, y + 6], fill=(0, 0, 0, 185))
            odraw.text((5, y - 6), lbl, fill=(0, 255, 255, 255))

        # Overlay Set-of-Mark (SoM) numbered tags mapped accurately into active_rect
        if som_boxes:
            al, at, ar, ab = active_rect
            aw, ah = max(1, ar - al), max(1, ab - at)
            for elem_id, px_x, px_y in som_boxes[:90]:
                nx = (px_x - al) / aw
                ny = (px_y - at) / ah
                if not (0.0 <= nx <= 1.0 and 0.0 <= ny <= 1.0):
                    continue
                tx = max(4, min(iw - 24, int(nx * iw)))
                ty = max(4, min(ih - 14, int(ny * ih)))
                label = str(elem_id)
                box_w = 6 * len(label) + 6
                odraw.rectangle([tx, ty, tx + box_w, ty + 13], fill=(220, 38, 38, 215))
                odraw.text((tx + 3, ty + 1), label, fill=(255, 255, 255, 255))

        img = Image.alpha_composite(img.convert("RGBA"), overlay).convert("RGB")

        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=self.jpeg_quality, optimize=True)
        raw_bytes = buf.getvalue()
        b64 = base64.b64encode(raw_bytes).decode("ascii")
        return FrameCapture(
            frame_b64=b64,
            diff_score=round(diff_score, 3),
            width=img.width,
            height=img.height,
            size_bytes=len(raw_bytes),
            skipped_unchanged=False,
            crop_rect=active_rect,
        )
