use std::path::PathBuf;

fn main() {
    println!("cargo:rustc-check-cfg=cfg(issh_freerdp)");
    println!("cargo:rerun-if-env-changed=FREERDP_ROOT");
    println!("cargo:rerun-if-changed=src/freerdp_bridge/issh_freerdp_bridge.h");
    println!("cargo:rerun-if-changed=src/freerdp_bridge/issh_freerdp_bridge.c");

    if let Ok(root_str) = std::env::var("FREERDP_ROOT") {
        let root = PathBuf::from(root_str.trim());
        if root.exists() {
            let inc_root = root.join("include");
            let inc_freerdp = inc_root.join("freerdp3");
            let inc_winpr = inc_root.join("winpr3");
            let lib_dir = root.join("lib");

            let mut build = cc::Build::new();
            build
                .file("src/freerdp_bridge/issh_freerdp_bridge.c")
                .include("src/freerdp_bridge")
                .include(&inc_root)
                .include(&inc_freerdp)
                .include(&inc_winpr)
                .warnings(false);

            build.compile("issh_freerdp_bridge");

            println!("cargo:rustc-cfg=issh_freerdp");
            println!("cargo:rustc-link-search=native={}", lib_dir.display());
            println!("cargo:rustc-link-lib=freerdp-client3");
            println!("cargo:rustc-link-lib=freerdp3");
            println!("cargo:rustc-link-lib=winpr3");

            let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
            if target_os == "windows" {
                println!("cargo:rustc-link-lib=ws2_32");
                println!("cargo:rustc-link-lib=crypt32");
                println!("cargo:rustc-link-lib=secur32");
                println!("cargo:rustc-link-lib=winmm");
            } else if target_os == "android" {
                println!("cargo:rustc-link-lib=log");
                println!("cargo:rustc-link-lib=android");
                println!("cargo:rustc-link-lib=OpenSLES");
            }
        }
    }

    tauri_build::build()
}
