mod github_auth;
mod paper_auth;
mod trackpad;
mod folders;
mod video;
mod images;
mod presentation;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(std::sync::Mutex::new(None::<video::VideoServer>))
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_persisted_scope::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .setup(|app| { presentation::initialize(app); trackpad::initialize(app); Ok(()) })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::ScaleFactorChanged { scale_factor, .. } = event {
                presentation::scale_changed(window, *scale_factor);
            }
        })
        .invoke_handler(tauri::generate_handler![
            folders::folder_pick, folders::folder_io, folders::folder_export, folders::validate_copy_roots,
            github_auth::read_github_token, github_auth::write_github_token,
            video::video_url, images::encode_webp, presentation::refresh_display,
            trackpad::double_click_interval, paper_auth::read_paper_auth, paper_auth::write_paper_auth,
        ])
        .run(tauri::generate_context!())
        .expect("pure を起動できませんでした");
}
