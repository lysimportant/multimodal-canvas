fn main() {
    let permissions = tauri_build::AppManifest::new().commands(&["unlock"]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(permissions))
        .expect("could not configure desktop permissions");
}
