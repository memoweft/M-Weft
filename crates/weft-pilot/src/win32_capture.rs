use crate::{CaptureResult, PilotError, ScreenRect, UiElementNode};
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::{ColorType, ImageEncoder};
use std::io::Cursor;
use std::mem::size_of;
use std::time::Instant;
use weft_core::crypto::sha256_hex;
use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits,
    ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, SRCCOPY,
};

use crate::visual_grid;
use crate::win32_input::{enable_dpi_awareness, get_virtual_screen_bounds};

pub(crate) fn capture_raw_bgra(rect: ScreenRect) -> Result<(u32, u32, Vec<u8>), PilotError> {
    let w = rect.width.clamp(1, 8192);
    let h = rect.height.clamp(1, 8192);

    let mut bgra = vec![0u8; (w as usize) * (h as usize) * 4];
    unsafe {
        let screen_dc = GetDC(HWND(std::ptr::null_mut()));
        if screen_dc.is_invalid() {
            return Err(PilotError::Win32("GetDC returned null".to_string()));
        }
        let mem_dc = CreateCompatibleDC(screen_dc);
        if mem_dc.is_invalid() {
            ReleaseDC(HWND(std::ptr::null_mut()), screen_dc);
            return Err(PilotError::Win32("CreateCompatibleDC returned null".to_string()));
        }
        let bmp = CreateCompatibleBitmap(screen_dc, w, h);
        if bmp.is_invalid() {
            let _ = DeleteDC(mem_dc);
            ReleaseDC(HWND(std::ptr::null_mut()), screen_dc);
            return Err(PilotError::Win32("CreateCompatibleBitmap returned null".to_string()));
        }
        let old = SelectObject(mem_dc, bmp);

        let blit_res = BitBlt(mem_dc, 0, 0, w, h, screen_dc, rect.left, rect.top, SRCCOPY);
        let mut bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        if blit_res.is_ok() {
            GetDIBits(
                mem_dc,
                bmp,
                0,
                h as u32,
                Some(bgra.as_mut_ptr() as *mut core::ffi::c_void),
                &mut bmi,
                DIB_RGB_COLORS,
            );
        }

        SelectObject(mem_dc, old);
        let _ = DeleteObject(bmp);
        let _ = DeleteDC(mem_dc);
        ReleaseDC(HWND(std::ptr::null_mut()), screen_dc);
        blit_res.map_err(|e| PilotError::Win32(format!("BitBlt failed: {e}")))?;
    }
    Ok((w as u32, h as u32, bgra))
}

fn bgra_to_rgb(bgra: &[u8]) -> Vec<u8> {
    let mut rgb = Vec::with_capacity((bgra.len() / 4) * 3);
    for px in bgra.chunks_exact(4) {
        rgb.push(px[2]);
        rgb.push(px[1]);
        rgb.push(px[0]);
    }
    rgb
}

pub fn capture_screen(region: Option<ScreenRect>, jpeg_quality: Option<u8>) -> Result<CaptureResult, PilotError> {
    enable_dpi_awareness();
    let t0 = Instant::now();
    let rect = region.unwrap_or_else(get_virtual_screen_bounds);
    let (w, h, bgra) = capture_raw_bgra(rect)?;
    let rgb = bgra_to_rgb(&bgra);

    let mut out = Vec::with_capacity(64 * 1024);
    let format = if let Some(q) = jpeg_quality {
        let mut enc = JpegEncoder::new_with_quality(&mut out, q.clamp(30, 95));
        enc.encode(&rgb, w, h, ColorType::Rgb8.into())?;
        "jpeg".to_string()
    } else {
        let enc = PngEncoder::new(Cursor::new(&mut out));
        enc.write_image(&rgb, w, h, ColorType::Rgb8.into())?;
        "png".to_string()
    };

    let sha256 = sha256_hex(&out);
    let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let bytes_len = out.len();
    Ok(CaptureResult {
        width: w,
        height: h,
        format,
        sha256,
        elapsed_ms,
        bytes_len,
        bytes: out,
    })
}

pub fn capture_screen_annotated(
    region: Option<ScreenRect>,
    elements: &[UiElementNode],
    draw_grid: bool,
    jpeg_quality: u8,
) -> Result<(CaptureResult, ScreenRect, f64, f64), PilotError> {
    enable_dpi_awareness();
    let t0 = Instant::now();
    let rect = region.unwrap_or_else(get_virtual_screen_bounds);
    let (w, h, bgra) = capture_raw_bgra(rect)?;
    let rgb = bgra_to_rgb(&bgra);
    let (annotated, sx, sy) = visual_grid::annotate_for_vision(rgb, w, h, rect, elements, draw_grid);
    let out_w = annotated.width();
    let out_h = annotated.height();
    let mut out = Vec::with_capacity(64 * 1024);
    let mut enc = JpegEncoder::new_with_quality(&mut out, jpeg_quality.clamp(40, 95));
    enc.encode(annotated.as_raw(), out_w, out_h, ColorType::Rgb8.into())?;
    let sha256 = sha256_hex(&out);
    let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let bytes_len = out.len();
    Ok((
        CaptureResult {
            width: out_w,
            height: out_h,
            format: "jpeg".to_string(),
            sha256,
            elapsed_ms,
            bytes_len,
            bytes: out,
        },
        rect,
        sx,
        sy,
    ))
}
