fn main() {
    #[cfg(target_os = "macos")]
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        const SOURCE: &str = "src/features/macos_notifications.m";
        println!("cargo:rerun-if-changed={SOURCE}");
        println!("cargo:rustc-link-lib=framework=Foundation");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=AudioToolbox");
        println!("cargo:rustc-link-lib=framework=UniformTypeIdentifiers");
        println!("cargo:rustc-link-lib=framework=UserNotifications");
        const MEET_SOURCE: &str = "src/features/macos_meet.m";
        println!("cargo:rerun-if-changed={MEET_SOURCE}");
        cc::Build::new()
            .file(SOURCE)
            .file(MEET_SOURCE)
            .flag("-fobjc-arc")
            .flag("-fblocks")
            .compile("gchat_macos_integrations");
    }

    tauri_build::build()
}
