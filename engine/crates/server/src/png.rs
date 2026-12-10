//! Screenshot encoding: BGRA capture rows to an RGBA PNG.

use relay_engine_ports::{EngineError, RawFrame, Result};

pub fn encode_png(frame: &RawFrame) -> Result<Vec<u8>> {
    let mut rgba = Vec::with_capacity(frame.width as usize * frame.height as usize * 4);
    let row_bytes = frame.width as usize * 4;
    for y in 0..frame.height as usize {
        let start = y * frame.stride;
        let row = &frame.data[start..start + row_bytes];
        for px in row.chunks_exact(4) {
            rgba.push(px[2]);
            rgba.push(px[1]);
            rgba.push(px[0]);
            rgba.push(px[3]);
        }
    }
    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, frame.width, frame.height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder
            .write_header()
            .map_err(|e| EngineError::internal(format!("png header failed: {e}")))?;
        writer
            .write_image_data(&rgba)
            .map_err(|e| EngineError::internal(format!("png write failed: {e}")))?;
    }
    Ok(out)
}
