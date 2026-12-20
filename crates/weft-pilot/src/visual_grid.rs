//! Pure-Rust Set-of-Mark (SoM) bounding-box & normalized `.1~.9` ruler grid overlay.
//! Renders crisp visual landmarks onto screenshots with zero external font or Python dependencies.

use crate::{ScreenRect, UiElementNode};
use image::{imageops::FilterType, Rgb, RgbImage};

const MAX_VISION_WIDTH: u32 = 1280;

fn glyph_5x7(ch: char) -> Option<[u8; 7]> {
    Some(match ch {
        '0' => [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110],
        '1' => [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
        '2' => [0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111],
        '3' => [0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110],
        '4' => [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
        '5' => [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
        '6' => [0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110],
        '7' => [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
        '8' => [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
        '9' => [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100],
        '.' => [0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b01100, 0b01100],
        '[' => [0b01110, 0b01000, 0b01000, 0b01000, 0b01000, 0b01000, 0b01110],
        ']' => [0b01110, 0b00010, 0b00010, 0b00010, 0b00010, 0b00010, 0b01110],
        _ => return None,
    })
}

fn draw_text(img: &mut RgbImage, x: i32, y: i32, text: &str, color: Rgb<u8>) {
    let mut cx = x;
    for ch in text.chars() {
        if let Some(rows) = glyph_5x7(ch) {
            for (dy, bits) in rows.iter().enumerate() {
                for dx in 0..5 {
                    if (bits >> (4 - dx)) & 1 == 1 {
                        let px = cx + dx;
                        let py = y + dy as i32;
                        if px >= 0 && py >= 0 && (px as u32) < img.width() && (py as u32) < img.height() {
                            img.put_pixel(px as u32, py as u32, color);
                        }
                    }
                }
            }
        }
        cx += 6;
    }
}

fn fill_rect(img: &mut RgbImage, x: i32, y: i32, w: i32, h: i32, color: Rgb<u8>) {
    let max_w = img.width() as i32;
    let max_h = img.height() as i32;
    for yy in y.max(0)..(y + h).min(max_h) {
        for xx in x.max(0)..(x + w).min(max_w) {
            img.put_pixel(xx as u32, yy as u32, color);
        }
    }
}

fn stroke_rect(img: &mut RgbImage, x: i32, y: i32, w: i32, h: i32, color: Rgb<u8>) {
    let max_w = img.width() as i32;
    let max_h = img.height() as i32;
    let x1 = x.clamp(0, max_w.saturating_sub(1));
    let y1 = y.clamp(0, max_h.saturating_sub(1));
    let x2 = (x + w - 1).clamp(0, max_w.saturating_sub(1));
    let y2 = (y + h - 1).clamp(0, max_h.saturating_sub(1));
    for xx in x1..=x2 {
        img.put_pixel(xx as u32, y1 as u32, color);
        img.put_pixel(xx as u32, y2 as u32, color);
    }
    for yy in y1..=y2 {
        img.put_pixel(x1 as u32, yy as u32, color);
        img.put_pixel(x2 as u32, yy as u32, color);
    }
}

fn blend_pixel(img: &mut RgbImage, x: u32, y: u32, overlay: Rgb<u8>, alpha: f32) {
    let orig = img.get_pixel(x, y);
    let inv = 1.0 - alpha;
    img.put_pixel(
        x,
        y,
        Rgb([
            (orig[0] as f32 * inv + overlay[0] as f32 * alpha) as u8,
            (orig[1] as f32 * inv + overlay[1] as f32 * alpha) as u8,
            (orig[2] as f32 * inv + overlay[2] as f32 * alpha) as u8,
        ]),
    );
}

/// Downscale capture if wider than 1280px, overlay `.1~.9` grid and Set-of-Mark element boxes.
pub fn annotate_for_vision(
    rgb: Vec<u8>,
    orig_w: u32,
    orig_h: u32,
    origin: ScreenRect,
    elements: &[UiElementNode],
    draw_grid: bool,
) -> (RgbImage, f64, f64) {
    let raw_img = RgbImage::from_raw(orig_w, orig_h, rgb)
        .unwrap_or_else(|| RgbImage::new(orig_w.max(1), orig_h.max(1)));
    let (mut img, sx, sy) = if orig_w > MAX_VISION_WIDTH {
        let new_h = ((orig_h as f64) * (MAX_VISION_WIDTH as f64 / orig_w as f64))
            .round()
            .max(1.0) as u32;
        let resized = image::imageops::resize(&raw_img, MAX_VISION_WIDTH, new_h, FilterType::Triangle);
        let rx = MAX_VISION_WIDTH as f64 / orig_w as f64;
        let ry = new_h as f64 / orig_h as f64;
        (resized, rx, ry)
    } else {
        (raw_img, 1.0, 1.0)
    };

    let w = img.width();
    let h = img.height();

    if draw_grid && w > 120 && h > 120 {
        let cyan = Rgb([14, 165, 233]);
        for step in 1..=9 {
            let x = ((w as f32) * (step as f32 / 10.0)) as u32;
            let y = ((h as f32) * (step as f32 / 10.0)) as u32;
            if x < w {
                for yy in (0..h).step_by(2) {
                    blend_pixel(&mut img, x, yy, cyan, 0.28);
                }
                let label = format!(".{step}");
                fill_rect(&mut img, x as i32 - 6, 2, 13, 9, Rgb([15, 23, 42]));
                draw_text(&mut img, x as i32 - 5, 3, &label, Rgb([125, 211, 252]));
            }
            if y < h {
                for xx in (0..w).step_by(2) {
                    blend_pixel(&mut img, xx, y, cyan, 0.28);
                }
                let label = format!(".{step}");
                fill_rect(&mut img, 2, y as i32 - 4, 13, 9, Rgb([15, 23, 42]));
                draw_text(&mut img, 3, y as i32 - 3, &label, Rgb([125, 211, 252]));
            }
        }
    }

    for node in elements.iter().take(60) {
        let bx = (((node.rect.left - origin.left) as f64) * sx).round() as i32;
        let by = (((node.rect.top - origin.top) as f64) * sy).round() as i32;
        let bw = ((node.rect.width as f64) * sx).round().max(4.0) as i32;
        let bh = ((node.rect.height as f64) * sy).round().max(4.0) as i32;
        if bx + bw < 0 || by + bh < 0 || bx >= w as i32 || by >= h as i32 {
            continue;
        }
        let border = if node.control_type == "OcrText" {
            Rgb([249, 115, 22])
        } else {
            Rgb([220, 38, 38])
        };
        stroke_rect(&mut img, bx, by, bw, bh, border);
        let tag = format!("{}", node.index);
        let tw = (tag.len() as i32) * 6 + 4;
        let tx = bx.clamp(0, (w as i32).saturating_sub(tw + 1));
        let ty = if by >= 10 { by - 10 } else { by };
        fill_rect(&mut img, tx, ty, tw, 9, border);
        draw_text(&mut img, tx + 2, ty + 1, &tag, Rgb([255, 255, 255]));
    }

    (img, sx, sy)
}
