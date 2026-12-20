//! Native Windows WinRT OCR fallback (`Windows::Media::Ocr::OcrEngine`).
//! Runs zero-VRAM CPU text recognition on self-rendered UI windows (Electron, CEF, games)
//! whenever Win32 UI Automation yields too few interactive elements.

use crate::{PilotError, ScreenRect, UiElementNode};

#[cfg(windows)]
pub fn recognize_bgra_region(
    origin_x: i32,
    origin_y: i32,
    width: u32,
    height: u32,
    bgra: &[u8],
    start_index: usize,
) -> Result<Vec<UiElementNode>, PilotError> {
    use windows::core::Interface;
    use windows::Globalization::Language;
    use windows::Graphics::Imaging::{BitmapAlphaMode, BitmapPixelFormat, SoftwareBitmap};
    use windows::Media::Ocr::OcrEngine;
    use windows::Storage::Streams::IBuffer;
    use windows::Win32::System::WinRT::IBufferByteAccess;
    use windows::Storage::Streams::Buffer;

    if width == 0 || height == 0 || bgra.len() < (width as usize) * (height as usize) * 4 {
        return Ok(Vec::new());
    }

    let engine = OcrEngine::TryCreateFromUserProfileLanguages()
        .or_else(|_| {
            Language::CreateLanguage(&windows::core::HSTRING::from("zh-Hans-CN"))
                .and_then(|lang| OcrEngine::TryCreateFromLanguage(&lang))
        })
        .or_else(|_| {
            Language::CreateLanguage(&windows::core::HSTRING::from("en-US"))
                .and_then(|lang| OcrEngine::TryCreateFromLanguage(&lang))
        })
        .map_err(|e| PilotError::Win32(format!("WinRT OcrEngine unavailable: {e}")))?;

    let byte_len = (width * height * 4) as u32;
    let buf = Buffer::Create(byte_len)
        .map_err(|e| PilotError::Win32(format!("WinRT Buffer::Create failed: {e}")))?;
    buf.SetLength(byte_len)
        .map_err(|e| PilotError::Win32(format!("Buffer SetLength failed: {e}")))?;

    unsafe {
        let access: IBufferByteAccess = buf
            .cast()
            .map_err(|e| PilotError::Win32(format!("IBufferByteAccess cast failed: {e}")))?;
        let ptr = access
            .Buffer()
            .map_err(|e| PilotError::Win32(format!("IBufferByteAccess::Buffer failed: {e}")))?;
        std::ptr::copy_nonoverlapping(bgra.as_ptr(), ptr, byte_len as usize);
    }

    let ibuf: IBuffer = buf
        .cast()
        .map_err(|e| PilotError::Win32(format!("IBuffer cast failed: {e}")))?;
    let bmp = SoftwareBitmap::CreateCopyWithAlphaFromBuffer(
        &ibuf,
        BitmapPixelFormat::Bgra8,
        width as i32,
        height as i32,
        BitmapAlphaMode::Ignore,
    )
    .map_err(|e| PilotError::Win32(format!("SoftwareBitmap failed: {e}")))?;

    let res = engine
        .RecognizeAsync(&bmp)
        .map_err(|e| PilotError::Win32(format!("RecognizeAsync failed: {e}")))?
        .get()
        .map_err(|e| PilotError::Win32(format!("RecognizeAsync wait failed: {e}")))?;

    let lines = res
        .Lines()
        .map_err(|e| PilotError::Win32(format!("OCR Lines failed: {e}")))?;
    let count = lines.Size().unwrap_or(0).min(120);
    let mut nodes = Vec::new();

    for i in 0..count {
        let Ok(line) = lines.GetAt(i) else { continue };
        let text = line
            .Text()
            .map(|s| s.to_string())
            .unwrap_or_default();
        let trimmed = text.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(words) = line.Words() else { continue };
        let wcount = words.Size().unwrap_or(0);
        if wcount == 0 {
            continue;
        }

        let mut min_x = f32::MAX;
        let mut min_y = f32::MAX;
        let mut max_x = 0.0f32;
        let mut max_y = 0.0f32;
        for wi in 0..wcount {
            if let Ok(word) = words.GetAt(wi) {
                if let Ok(r) = word.BoundingRect() {
                    min_x = min_x.min(r.X);
                    min_y = min_y.min(r.Y);
                    max_x = max_x.max(r.X + r.Width);
                    max_y = max_y.max(r.Y + r.Height);
                }
            }
        }
        if min_x < max_x && min_y < max_y {
            let rx = origin_x + min_x.round() as i32;
            let ry = origin_y + min_y.round() as i32;
            let rw = (max_x - min_x).round().max(4.0) as i32;
            let rh = (max_y - min_y).round().max(4.0) as i32;
            nodes.push(UiElementNode {
                index: start_index + nodes.len(),
                control_type: "OcrText".to_string(),
                name: trimmed.chars().take(60).collect(),
                automation_id: String::new(),
                rect: ScreenRect {
                    left: rx,
                    top: ry,
                    width: rw,
                    height: rh,
                },
                center_x: rx + rw / 2,
                center_y: ry + rh / 2,
            });
        }
    }

    Ok(nodes)
}
