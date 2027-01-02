fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new().plugin(
            "android-export",
            tauri_build::InlinedPlugin::new().commands(&["save_export_file"]),
        ),
    )
    .expect("failed to run tauri-build");
}
