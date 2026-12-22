//! NBot 桌面端构建脚本（事项 74 · M1/S5）
//! 职责：
//! 1. 调起 `tauri_build::build()`（读取 tauri.conf.json、复制 bundle.resources 到目标目录、生成上下文）；
//! 2. 编译期读取随包资源清单 `dist/resources/worker/bundle-manifest.json`，把其 SHA-256 写入
//!    `OUT_DIR/worker_bundle_manifest.rs`，供发布版看护器在启动托管 Worker 前核对资源未被删改或替换；
//! 3. 发布构建缺少清单/固定组件时直接失败并提示先运行准备脚本；开发/测试构建缺清单时只创建被 .gitignore
//!    忽略的占位文件，保证 `cargo test` / `cargo check` 可在未打包状态下运行（调试态看护器走开发入口）。
//!
//! 说明：build-dependencies 只允许 tauri-build，故此处内置标准 FIPS 180-4 SHA-256 实现并按已知向量自检；
//! 不向仓库写入 `.cargo/config.toml` 或任何二进制。

use std::env;
use std::fs;
use std::path::PathBuf;

const MANIFEST_REL: &str = "dist/resources/worker/bundle-manifest.json";
const NODE_REL: &str = "dist/resources/worker/node.exe";
const WORKER_REL: &str = "dist/resources/worker/worker.mjs";
const PLACEHOLDER_NAME: &str = "BUNDLE-NOT-PREPARED.txt";
const PREPARE_HINT: &str =
    "请先在仓库根运行 `npm --prefix apps/desktop run prepare:worker-bundle` 生成随包 Worker 资源";

fn main() {
    // 自检 SHA-256 实现，避免因常量或填充错误生成错误的清单摘要。
    assert_eq!(
        sha256_hex(b"abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        "build.rs SHA-256 自检失败（abc）"
    );
    assert_eq!(
        sha256_hex(b""),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        "build.rs SHA-256 自检失败（空输入）"
    );

    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    let manifest_path = manifest_dir.join(MANIFEST_REL);
    let node_path = manifest_dir.join(NODE_REL);
    let worker_path = manifest_dir.join(WORKER_REL);
    println!("cargo:rerun-if-changed={}", manifest_path.display());
    println!("cargo:rerun-if-changed={}", node_path.display());
    println!("cargo:rerun-if-changed={}", worker_path.display());

    let profile = env::var("PROFILE").unwrap_or_default();
    let is_release = profile == "release";

    if manifest_path.is_file() {
        if !node_path.is_file() || !worker_path.is_file() {
            panic!(
                "随包资源清单已存在，但缺少固定组件 {} 或 {}；{}",
                node_path.display(),
                worker_path.display(),
                PREPARE_HINT
            );
        }
    }

    let (present, digest) = if manifest_path.is_file() {
        let bytes = fs::read(&manifest_path).expect("读取随包 Worker 资源清单失败");
        (true, sha256_hex(&bytes))
    } else if is_release {
        panic!(
            "发布构建缺少随包 Worker 资源清单 {}；{}",
            manifest_path.display(),
            PREPARE_HINT
        );
    } else {
        // 开发/测试构建：准备占位目录（dist/ 已被 .gitignore 忽略），让 tauri-build 的资源复制可完成；
        // 调试态看护器使用仓库开发入口，不读取该占位；发布构建不会进入此分支。
        let placeholder_dir = manifest_dir.join("dist").join("resources").join("worker");
        fs::create_dir_all(&placeholder_dir).expect("创建随包资源占位目录失败");
        let placeholder = placeholder_dir.join(PLACEHOLDER_NAME);
        if !placeholder.exists() {
            fs::write(
                &placeholder,
                "占位文件：发布构建前请运行 npm --prefix apps/desktop run prepare:worker-bundle 生成随包 Worker 资源。\n",
            )
            .expect("写入随包资源占位文件失败");
        }
        (false, String::new())
    };

    let generated = format!(
        "// 由 build.rs 自动生成：随包 Worker 资源清单编译期摘要（发布版看护器用它核对运行时资源未被删改）。\n\
pub const BUNDLED_MANIFEST_PRESENT: bool = {present};\n\
pub const BUNDLED_MANIFEST_SHA256: &str = \"{digest}\";\n"
    );
    fs::write(out_dir.join("worker_bundle_manifest.rs"), generated)
        .expect("写入编译期随包资源摘要失败");

    tauri_build::build();
}

/// 标准 FIPS 180-4 SHA-256（仅用于哈希体积很小的资源清单，独立实现避免新增 build-dependency）。
fn sha256_hex(input: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let bit_len = (input.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(input.len() + 72);
    padded.extend_from_slice(input);
    padded.push(0x80);
    while padded.len() % 64 != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (i, word) in w.iter_mut().take(16).enumerate() {
            let start = i * 4;
            *word = u32::from_be_bytes([
                chunk[start],
                chunk[start + 1],
                chunk[start + 2],
                chunk[start + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }
    let mut out = String::with_capacity(64);
    for word in h {
        out.push_str(&format!("{word:08x}"));
    }
    out
}
