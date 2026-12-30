use std::{env, path::PathBuf, process::Command};

fn xcrun(args: &[&str]) -> PathBuf {
    let output = Command::new("xcrun").args(args).output().expect("xcrun");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    PathBuf::from(String::from_utf8(output.stdout).unwrap().trim())
}

// Build from the checked-in sources on every Apple target, including a fresh
// `tauri ios init`. The generated Xcode project needs no manual modifications.
fn folders() {
    let (sdk, os) = match env::var("TARGET").unwrap().as_str() {
        "aarch64-apple-ios" => ("iphoneos", "ios17.5"),
        "aarch64-apple-ios-sim" | "x86_64-apple-ios" => ("iphonesimulator", "ios17.5-simulator"),
        "aarch64-apple-darwin" | "x86_64-apple-darwin" => ("macosx", "macosx14.5"),
        _ => return,
    };
    let arch = if env::var("CARGO_CFG_TARGET_ARCH").unwrap() == "aarch64" {
        "arm64"
    } else {
        "x86_64"
    };
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let sdk_root = xcrun(&["--sdk", sdk, "--show-sdk-path"]);
    let swift = xcrun(&["--sdk", sdk, "--find", "swiftc"]);
    println!("cargo:rerun-if-changed=swift");
    println!("cargo:rerun-if-env-changed=DEVELOPER_DIR");
    let status = Command::new(&swift)
        .args([
            "-swift-version",
            "5",
            "-parse-as-library",
            "-emit-library",
            "-static",
            "-module-name",
            "PureFolders",
            "-target",
            &format!("{arch}-apple-{os}"),
            "-sdk",
        ])
        .arg(&sdk_root)
        .args(["swift/Folders.swift", "swift/Picker.swift", "-o"])
        .arg(out.join("libPureFolders.a"))
        .status()
        .expect("swiftc");
    assert!(status.success(), "Compiling PureFolders failed");
    let runtime = swift
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .join("lib/swift")
        .join(sdk);
    for dir in [out, sdk_root.join("usr/lib/swift"), runtime] {
        println!("cargo:rustc-link-search=native={}", dir.display());
    }
    println!("cargo:rustc-link-lib=static=PureFolders");
    if sdk == "macosx" {
        println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
    }
}

fn main() {
    tauri_build::build();
    folders();
}
