use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use tauri::Manager;
use tauri_plugin_fs::FsExt;

const RECONNECT: &str = "PURE_RECONNECT フォルダをもう一度選択してください。";
const INVALID: &str = "外部フォルダの指定が不正です。";

fn scoped_directory(app: &tauri::AppHandle, path: &str) -> Result<PathBuf, String> {
    if !cfg!(target_os = "macos") || !Path::new(path).is_absolute() {
        return Err(INVALID.into());
    }
    let dir = std::fs::canonicalize(path).map_err(|_| RECONNECT)?;
    if !app.fs_scope().is_allowed(&dir) || !dir.is_dir() {
        return Err(RECONNECT.into());
    }
    Ok(dir)
}

fn copy_source(app: &tauri::AppHandle, path: &str) -> Result<PathBuf, String> {
    // The default local notebook is granted by the static $APPDATA capability.
    // fs_scope() only includes run-time grants from Finder and persisted scopes.
    if let Ok(data) = app.path().app_data_dir() {
        let local = data.join("Documents").join("Notes");
        let path = Path::new(path);
        if path == local || path == local.join("assets") {
            let source = path.canonicalize().map_err(|_| RECONNECT)?;
            if source.is_dir() && source.starts_with(data.canonicalize().map_err(|_| RECONNECT)?) {
                return Ok(source);
            }
        }
    }
    scoped_directory(app, path)
}

fn check_separate(source: &Path, target: &Path) -> Result<(), String> {
    if source.starts_with(target) || target.starts_with(source) {
        return Err("コピー元と同じ場所や、入れ子になった場所は選べません。".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn validate_copy_roots(
    app: tauri::AppHandle,
    notes: String,
    images: String,
    target: String,
) -> Result<(), String> {
    blocking(move || {
        let target = scoped_directory(&app, &target)?;
        for path in [notes, images] {
            check_separate(&copy_source(&app, &path)?, &target)?;
        }
        Ok(())
    })
    .await
}

async fn blocking<T: Send + 'static>(
    action: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(action)
        .await
        .map_err(|_| "フォルダの処理を完了できませんでした。")?
}

#[tauri::command]
pub async fn folder_pick() -> Result<Value, String> {
    blocking(|| call(json!({"operation": "pick"}))).await
}

#[tauri::command]
pub async fn folder_export(data: String, name: String) -> Result<Value, String> {
    blocking(move || call(json!({"operation": "export", "data": data, "name": name}))).await
}

#[tauri::command]
pub async fn folder_io(
    app: tauri::AppHandle,
    root: String,
    operation: String,
    path: String,
    data: Option<String>,
    expected: Option<String>,
    identity: Option<String>,
) -> Result<Value, String> {
    blocking(move || {
        if !matches!(
            operation.as_str(),
            "identity" | "list" | "refresh" | "read" | "write" | "remove"
        ) {
            return Err(INVALID.into());
        }
        // iOS accepts only an opaque identifier resolved from a local bookmark.
        #[cfg(target_os = "macos")]
        let root = scoped_directory(&app, &root)?;
        #[cfg(not(target_os = "macos"))]
        let _ = app;
        call(json!({"operation": operation, "root": root, "path": path,
                    "data": data, "expected": expected, "identity": identity}))
    })
    .await
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
fn call(request: Value) -> Result<Value, String> {
    use std::ffi::{c_char, CStr, CString};
    extern "C" {
        fn pure_folder(request: *const c_char) -> *mut c_char;
        fn free(ptr: *mut std::ffi::c_void);
    }
    let request = CString::new(request.to_string()).map_err(|_| INVALID)?;
    // Swift reads the request synchronously and returns a strdup-owned JSON envelope.
    let response = unsafe { pure_folder(request.as_ptr()) };
    if response.is_null() {
        return Err(INVALID.into());
    }
    let result = unsafe { serde_json::from_slice::<Value>(CStr::from_ptr(response).to_bytes()) };
    unsafe { free(response.cast()) };
    let mut result = result.map_err(|_| INVALID)?;
    if let Some(message) = result.get("error").and_then(Value::as_str) {
        return Err(message.into());
    }
    result
        .get_mut("value")
        .map(Value::take)
        .ok_or_else(|| INVALID.into())
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
fn call(_: Value) -> Result<Value, String> {
    Err("この端末では外部フォルダに対応していません。".into())
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use std::{
        fs,
        os::unix::fs::symlink,
        sync::{Arc, Barrier},
        thread,
    };
    const ABC: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let mut id = [0; 12];
            getrandom::fill(&mut id).unwrap();
            let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("target")
                .join(format!("folder-test-{id:x?}"));
            fs::create_dir_all(dir.join("Notes")).unwrap();
            Self(dir)
        }
        fn root(&self) -> PathBuf {
            self.0.join("Notes")
        }
        fn io(
            &self,
            operation: &str,
            path: &str,
            data: &str,
            expected: &str,
        ) -> Result<Value, String> {
            call(
                json!({"root":self.root(), "operation":operation, "path":path, "data":data, "expected":expected}),
            )
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    #[test]
    fn coordination_flushes_pending_changes_and_retries_a_listed_image() {
        use std::process::Command;

        let f = Fixture::new();
        let runner = f.0.join("presenter-tests");
        let build = Command::new("xcrun")
            .current_dir(env!("CARGO_MANIFEST_DIR"))
            .args([
                "swiftc",
                "-swift-version",
                "5",
                "swift/Folders.swift",
                "swift/tests/main.swift",
                "-o",
            ])
            .arg(&runner)
            .status()
            .unwrap();
        assert!(build.success());
        assert!(Command::new(runner)
            .arg(f.root())
            .status()
            .unwrap()
            .success());
    }

    #[test]
    fn open_only_reads_metadata_and_does_not_initialize_a_folder() {
        let f = Fixture::new();
        assert_eq!(f.io("list", "", "", "").unwrap(), json!([]));
        assert_eq!(f.io("read", "absent.md", "", "").unwrap(), Value::Null);
        assert_eq!(fs::read_dir(f.root()).unwrap().count(), 0);
        for dir in ["_pure", ".trash", "assets", "作品"] {
            fs::create_dir(f.root().join(dir)).unwrap();
        }
        for file in [
            "_sync.json",
            "_sync-state.json",
            "_note-renames.json",
            "_pure/skipped.md",
            ".trash/skipped.md",
            "assets/image.webp",
            "作品/記録.md",
            "other.jpg",
        ] {
            fs::write(f.root().join(file), b"abc").unwrap();
        }
        let list = f.io("list", "", "", "").unwrap();
        let entries = list.as_array().unwrap();
        assert_eq!(entries.len(), 2, "{entries:?}");
        for path in ["作品/記録.md", "assets/image.webp"] {
            assert!(entries.iter().any(|v| v["path"] == path
                && v["updatedAt"].is_number()
                && v["stamp"].is_string()));
        }
        assert_eq!(fs::read(f.root().join("_sync.json")).unwrap(), b"abc");
        fs::rename(f.root(), f.0.join("Moved")).unwrap();
        assert!(f
            .io("list", "", "", "")
            .unwrap_err()
            .contains("PURE_RECONNECT"));
        assert!(f.io("read", "absent.md", "", "").is_err());
        assert!(!f.root().exists());
    }

    #[test]
    fn refresh_sees_replacements_with_same_mtime_and_new_nested_assets() {
        use std::time::{Duration, UNIX_EPOCH};

        let f = Fixture::new();
        let sub = f.root().join("Notes");
        fs::create_dir(&sub).unwrap();
        fs::create_dir(f.root().join("assets")).unwrap();
        let note = sub.join("item.md");
        let edit = |content: &[u8]| {
            fs::write(&note, content).unwrap();
            fs::File::options()
                .write(true)
                .open(&note)
                .unwrap()
                .set_modified(UNIX_EPOCH + Duration::from_secs(1_700_000_000))
                .unwrap();
        };
        edit(b"abc");
        let first = f.io("refresh", "", "", "").unwrap();
        assert_eq!(first["partial"], false);
        assert_eq!(first["files"], f.io("list", "", "", "").unwrap());
        let before = &first["files"][0];
        assert_eq!(before["path"], "Notes/item.md");
        thread::sleep(Duration::from_millis(10));
        edit(b"def");
        fs::write(f.root().join("assets/new.webp"), b"abc").unwrap();
        let second = f.io("refresh", "", "", "").unwrap();
        let files = second["files"].as_array().unwrap();
        let after = files.iter().find(|v| v["path"] == before["path"]).unwrap();
        assert_eq!(before["updatedAt"], after["updatedAt"]);
        assert_ne!(before["stamp"], after["stamp"]);
        assert!(files.iter().any(|v| v["path"] == "assets/new.webp"));
        assert_eq!(f.io("read", "Notes/item.md", "", "").unwrap(), "ZGVm");
        assert_eq!(f.io("read", "assets/new.webp", "", "").unwrap(), "YWJj");
    }

    #[test]
    fn refresh_can_recover_from_an_inaccessible_subfolder_but_list_stays_strict() {
        use std::os::unix::fs::PermissionsExt;

        let f = Fixture::new();
        let assets = f.root().join("assets");
        fs::create_dir(&assets).unwrap();
        fs::write(assets.join("item.webp"), b"xyz").unwrap();
        fs::write(f.root().join("item.md"), b"abc").unwrap();
        let permissions = fs::metadata(&assets).unwrap().permissions();
        fs::set_permissions(&assets, fs::Permissions::from_mode(0)).unwrap();
        let denied = fs::read_dir(&assets).is_err();
        let refresh = f.io("refresh", "", "", "");
        let strict = f.io("list", "", "", "");
        fs::set_permissions(&assets, permissions).unwrap();
        // A privileged test runner can still read a mode-000 directory.
        if denied {
            let partial = refresh.unwrap();
            assert_eq!(partial["partial"], true);
            assert_eq!(partial["files"].as_array().unwrap().len(), 1);
            assert_eq!(partial["files"][0]["path"], "item.md");
            assert!(strict.is_err());
        }
        let complete = f.io("refresh", "", "", "").unwrap();
        assert_eq!(complete["partial"], false);
        assert_eq!(complete["files"].as_array().unwrap().len(), 2);
        assert_eq!(f.io("read", "assets/item.webp", "", "").unwrap(), "eHl6");
    }

    #[test]
    fn creation_compare_update_remove_and_restore() {
        let f = Fixture::new();
        for path in ["a/b.md", "assets/a.webp"] {
            f.io("write", path, "YWJj", "absent").unwrap();
            assert_eq!(f.io("read", path, "", "").unwrap(), "YWJj");
            for expected in ["absent", "", &"0".repeat(64)] {
                assert!(f
                    .io("write", path, "", expected)
                    .unwrap_err()
                    .contains("PURE_CONFLICT"));
                assert!(f
                    .io("remove", path, "", expected)
                    .unwrap_err()
                    .contains("PURE_CONFLICT"));
            }
            assert_eq!(fs::read(f.root().join(path)).unwrap(), b"abc");
            f.io("write", path, "", ABC).unwrap();
            assert_eq!(f.io("read", path, "", "").unwrap(), "");
            assert!(f.io("remove", path, "", ABC).is_err());
            fs::write(f.root().join(path), b"abc").unwrap();
            f.io("remove", path, "", ABC).unwrap();
            assert_eq!(f.io("read", path, "", "").unwrap(), Value::Null);
            assert!(f.io("write", path, "YWJj", ABC).is_err());
            f.io("write", path, "YWJj", "absent").unwrap();
        }
    }

    #[test]
    fn missing_preconditions_and_unavailable_items_are_never_overwritten() {
        let f = Fixture::new();
        fs::write(f.root().join("existing.md"), b"abc").unwrap();
        for op in ["write", "remove"] {
            let request =
                json!({"operation":op, "root":f.root(), "path":"existing.md", "data":"QQ=="});
            assert!(call(request).unwrap_err().contains("PURE_CONFLICT"));
        }
        assert_eq!(fs::read(f.root().join("existing.md")).unwrap(), b"abc");
        fs::write(f.root().join(".offline.md.icloud"), b"placeholder").unwrap();
        assert!(f
            .io("read", "offline.md", "", "")
            .unwrap_err()
            .contains("PURE_DOWNLOAD"));
        assert!(f.io("write", "offline.md", "QQ==", "absent").is_err());
        assert!(!f.root().join("offline.md").exists());
        assert_eq!(fs::read_dir(f.root()).unwrap().count(), 2);
        fs::rename(
            f.root().join(".offline.md.icloud"),
            f.root().join("offline.md"),
        )
        .unwrap();
        assert_eq!(
            f.io("read", "offline.md", "", "").unwrap(),
            "cGxhY2Vob2xkZXI="
        );
    }

    #[test]
    fn image_and_parent_placeholders_are_not_confirmed_missing() {
        let f = Fixture::new();
        fs::write(f.root().join("item.md"), b"abc").unwrap();
        let path = "assets/photo.webp";
        assert_eq!(f.io("read", path, "", "").unwrap(), Value::Null);
        for temporary in [".assets.icloud", "assets/.photo.webp.icloud"] {
            let placeholder = f.root().join(temporary);
            fs::create_dir_all(placeholder.parent().unwrap()).unwrap();
            fs::write(&placeholder, b"xyz").unwrap();
            let scan = f.io("refresh", "", "", "").unwrap();
            assert_eq!(scan["partial"], true);
            assert_eq!(scan["files"].as_array().unwrap().len(), 1);
            assert_eq!(scan["files"][0]["path"], "item.md");
            assert!(f.io("list", "", "", "").is_err());
            assert!(f
                .io("read", path, "", "")
                .unwrap_err()
                .contains("PURE_DOWNLOAD"));
            assert!(f.io("write", path, "YWJj", "absent").is_err());
            assert!(!f.root().join(path).exists());
            assert_eq!(fs::read(&placeholder).unwrap(), b"xyz");
            fs::remove_file(placeholder).unwrap();
        }
        fs::write(f.root().join(path), b"xyz").unwrap();
        assert_eq!(f.io("refresh", "", "", "").unwrap()["partial"], false);
        assert_eq!(f.io("read", path, "", "").unwrap(), "eHl6");
    }

    #[test]
    fn renamed_note_has_a_confirmed_old_path_miss_and_readable_new_name() {
        let f = Fixture::new();
        let previous = "原稿/前の記事.md";
        let next = "完成/写真 #1 100%.md";
        f.io("write", previous, "YWJj", "absent").unwrap();
        fs::create_dir(f.root().join("完成")).unwrap();
        fs::rename(f.root().join(previous), f.root().join(next)).unwrap();
        assert_eq!(f.io("read", previous, "", "").unwrap(), Value::Null);
        fs::remove_dir(f.root().join("原稿")).unwrap();
        assert_eq!(f.io("read", previous, "", "").unwrap(), Value::Null);
        let scan = f.io("refresh", "", "", "").unwrap();
        assert_eq!(scan["partial"], false);
        assert_eq!(scan["files"].as_array().unwrap().len(), 1);
        assert_eq!(scan["files"][0]["path"], next);
        assert_eq!(f.io("read", next, "", "").unwrap(), "YWJj");
    }

    #[test]
    fn reconnect_required_if_another_directory_takes_the_same_path() {
        let f = Fixture::new();
        let identity = f.io("identity", "", "", "").unwrap();
        assert!(identity
            .as_str()
            .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())));
        assert_eq!(fs::read_dir(f.root()).unwrap().count(), 0);
        let checked = |op: &str, path: &str, expected: &str| {
            call(
                json!({"operation": op, "root": f.root(), "identity": identity,
                        "path": path, "expected": expected, "data": "YWJj"}),
            )
        };
        checked("write", "item.md", "absent").unwrap();
        assert_eq!(f.io("identity", "", "", "").unwrap(), identity);
        assert_eq!(checked("read", "item.md", "").unwrap(), "YWJj");
        let original = f.0.join("Original");
        fs::rename(f.root(), &original).unwrap();
        fs::create_dir(f.root()).unwrap();
        fs::write(f.root().join("item.md"), b"abc").unwrap();
        assert_ne!(f.io("identity", "", "", "").unwrap(), identity);
        for (op, path, expected) in [
            ("list", "", ""),
            ("refresh", "", ""),
            ("read", "item.md", ""),
            ("write", "item.md", ABC),
            ("write", "assets/new.webp", "absent"),
            ("remove", "item.md", ABC),
        ] {
            assert!(checked(op, path, expected)
                .unwrap_err()
                .contains("PURE_RECONNECT"));
        }
        assert_eq!(fs::read(f.root().join("item.md")).unwrap(), b"abc");
        assert!(!f.root().join("assets").exists());
        fs::rename(f.root(), f.0.join("Replacement")).unwrap();
        fs::rename(original, f.root()).unwrap();
        assert_eq!(checked("read", "item.md", "").unwrap(), "YWJj");
    }

    #[test]
    fn reject_unsafe_paths_and_protect_management_files() {
        let f = Fixture::new();
        fs::write(f.0.join("outside.md"), b"abc").unwrap();
        symlink(&f.0, f.root().join("alias")).unwrap();
        symlink(f.0.join("outside.md"), f.root().join("link.md")).unwrap();
        fs::hard_link(f.0.join("outside.md"), f.root().join("hard.md")).unwrap();
        for path in [
            "../outside.md",
            "a/../outside.md",
            "/outside.md",
            "alias/outside.md",
            "link.md",
            "hard.md",
            "a\\b.md",
            "a//b.md",
            ".hidden.md",
            "_pure/note.md",
            "bad\0path.md",
            "_sync.json",
            "elsewhere.webp",
            "assets/nested/image.webp",
            ".trash/restore.md",
        ] {
            for operation in ["read", "write", "remove"] {
                assert!(
                    f.io(operation, path, "", ABC).is_err(),
                    "{operation} accepted {path}"
                );
            }
            assert!(f.io("write", path, "", "absent").is_err());
        }
        assert!(f.io("write", "a.md", "@bad!", "absent").is_err());
        assert_eq!(f.io("list", "", "", "").unwrap(), json!([]));
        assert_eq!(fs::read(f.0.join("outside.md")).unwrap(), b"abc");
        let alias = f.root().join("alias").canonicalize().unwrap();
        assert!(check_separate(&alias, &f.root()).is_err());
        assert!(check_separate(&f.root(), &alias).is_err());
        assert!(check_separate(&f.root(), &f.root()).is_err());
        assert!(check_separate(&f.root(), &f.0.join("Notes2")).is_ok());
    }

    #[test]
    fn concurrent_edits_only_replace_the_expected_bytes_once() {
        let f = Fixture::new();
        f.io("write", "item.md", "YWJj", "absent").unwrap();
        let barrier = Arc::new(Barrier::new(2));
        let run = |data: &'static str| {
            let barrier = barrier.clone();
            let root = f.root();
            thread::spawn(move || {
                barrier.wait();
                call(
                    json!({"root":root, "operation":"write", "path":"item.md", "data":data, "expected":ABC}),
                )
            })
        };
        let a = run("QQ==");
        let b = run("Qg==");
        let results = [a.join().unwrap(), b.join().unwrap()];
        assert_eq!(
            results.iter().filter(|r| r.is_ok()).count(),
            1,
            "{results:?}"
        );
        assert!(results
            .iter()
            .any(|r| r.as_ref().is_err_and(|e| e.contains("PURE_CONFLICT"))));
        assert_eq!(fs::read_dir(f.root()).unwrap().count(), 1);
    }
}
