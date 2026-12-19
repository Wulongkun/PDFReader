//! PDF 文件的读取与基本校验。
//!
//! 渲染与文本层提取由前端 PDF.js 完成；本模块负责字节校验与 data URL 编解码，
//! 并为后续 Rust 侧提取（见 [`crate::pdf::extract`]）提供统一入口。

use anyhow::{anyhow, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine as _};

/// 最小校验：PDF 文件头必须以 `%PDF-` 开头。
pub fn validate_pdf(bytes: &[u8]) -> Result<()> {
    if bytes.len() < 5 || &bytes[0..5] != b"%PDF-" {
        return Err(anyhow!("不是有效的 PDF 文件（缺少 %PDF- 文件头）"));
    }
    Ok(())
}

/// 反向：把 data URL 解码回字节（供 Rust 侧提取逻辑使用）。
pub fn from_data_url(data_url: &str) -> Result<Vec<u8>> {
    let payload = data_url
        .split_once(',')
        .map(|(_, b64)| b64)
        .ok_or_else(|| anyhow!("无效的 data URL"))?;
    STANDARD.decode(payload.trim()).context("Base64 解码失败")
}

/// 修复扫描版 PDF 里「1-bit /Decode [1 0]」位图被 PDF.js 渲染成整片黑色的问题。
///
/// 部分扫描版 PDF（如 PE_eng.pdf）的页面图像是 1-bit DeviceGray 位图，且用反转解码
/// `/Decode [1 0]`（位 1 = 墨迹）。PDF.js 对这类图像渲染错误，整页发黑
/// （见 pdf.js #7869、pdf_oxide #860）。这里在 Rust 侧把这类 1-bit 位图按位取反，
/// 并改为标准 `/Decode [0 1]`，绕过 PDF.js 的 1-bit 解码缺陷；全程保持 1-bit 流，
/// 不展开成 8-bit（避免大扫描件内存/体积放大 8 倍导致卡死）。
///
/// 若 PDF 不含此类图像则返回 `None`（不改写、也不复制整份大文件）。
pub fn normalize_scanned_pdf(bytes: &[u8]) -> Result<Option<Vec<u8>>> {
    use lopdf::{Document, Object};

    // 快速前置判断：流对象字典不会放进对象流压缩，/Decode 必定以明文出现在原始字节里。
    // 没有 /Decode 就直接跳过，避免为大体积普通 PDF 做整本 lopdf 解析/重写。
    if !bytes.windows(7).any(|w| w == b"/Decode") {
        return Ok(None);
    }

    let mut doc = Document::load_mem(bytes).context("PDF 解析失败")?;
    let ids: Vec<lopdf::ObjectId> = doc.objects.keys().copied().collect();
    let mut changed = false;

    for id in ids {
        let Some(Object::Stream(stream)) = doc.objects.get_mut(&id) else {
            continue;
        };

        let is_image = matches!(
            stream.dict.get(b"Subtype"),
            Ok(Object::Name(n)) if n.as_slice() == b"Image"
        );
        if !is_image {
            continue;
        }
        let bpc = match stream.dict.get(b"BitsPerComponent") {
            Ok(Object::Integer(v)) => *v,
            _ => continue,
        };
        if bpc != 1 {
            continue;
        }
        let is_flate = matches!(
            stream.dict.get(b"Filter"),
            Ok(Object::Name(n)) if n.as_slice() == b"FlateDecode"
        );
        if !is_flate {
            continue;
        }
        let (w, h) = match (stream.dict.get(b"Width"), stream.dict.get(b"Height")) {
            (Ok(Object::Integer(w)), Ok(Object::Integer(h))) => (*w as usize, *h as usize),
            _ => continue,
        };
        if w == 0 || h == 0 {
            continue;
        }
        let inverted = matches!(
            stream.dict.get(b"Decode"),
            Ok(Object::Array(a))
                if a.len() == 2 && matches!(&a[0], Object::Integer(1)) && matches!(&a[1], Object::Integer(0))
        );
        if !inverted {
            continue;
        }

        // 解压 FlateDecode（zlib 格式），得到 1-bit 位图原始字节。
        let mut plain = {
            use std::io::Read;
            let mut dec = flate2::read::ZlibDecoder::new(&stream.content[..]);
            let mut buf = Vec::new();
            dec.read_to_end(&mut buf).context("位图流解压失败")?;
            buf
        };
        let row_bytes = (w + 7) / 8;
        let needed = row_bytes * h;
        if plain.len() < needed {
            continue;
        }

        // 保持 1-bit 压缩流，只把位图按位取反：
        // 原位图「位 1 = 墨迹、位 0 = 背景」依赖 /Decode [1 0]；取反后变成标准
        // 「位 0 = 墨迹、位 1 = 背景」，配合 /Decode [0 1] 即可让 PDF.js 正确渲染。
        // 不再展开成 8-bit 灰度图（展开会让内存/体积放大约 8 倍，大扫描件会卡死）。
        for b in plain[..needed].iter_mut() {
            *b = !*b;
        }

        // 重新压成 zlib（快速压缩级别：规范化文件只用于临时加载，省 CPU 优先）。
        let compressed = {
            use std::io::Write;
            let mut enc =
                flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
            enc.write_all(&plain[..needed]).context("位图流压缩失败")?;
            enc.finish().context("位图流压缩收尾失败")?
        };
        stream.content = compressed;
        stream.dict.set("Length", stream.content.len() as i64);
        stream.dict.set("Decode", vec![Object::Integer(0), Object::Integer(1)]);
        changed = true;
    }

    if !changed {
        return Ok(None);
    }
    let mut out = Vec::new();
    doc.save_to(&mut out).context("PDF 重写失败")?;
    Ok(Some(out))
}
