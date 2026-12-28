fn main() {
    if std::env::var("PROFILE").as_deref() != Ok("release") {
        let _ = std::fs::create_dir_all("../dist/notices");
    }
    tauri_build::build();
}
