#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
fail() { echo "$*" >&2; exit 1; }

[[ $# == 1 && $1 == /* && -s $1 ]] || fail "Usage: $0 /absolute/path/to/fixture.js"
[[ -s dist/index.html ]] || fail "Build the frontend in dist/ first."
xcrun --find simctl >/dev/null || fail "The selected Xcode needs simctl and an iPhone simulator."
sdk=$(xcrun --sdk iphonesimulator --show-sdk-path)
work=$(mktemp -d)
trap 'rm -r "$work"' EXIT
app="$work/PureWebViewSmoke.app"
mkdir "$app"
cp "$1" "$app/fixture.js"
cat > "$app/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>jp.pure.webview-smoke</string>
  <key>CFBundleName</key><string>PureWebViewSmoke</string>
  <key>CFBundleExecutable</key><string>PureWebViewSmoke</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>MinimumOSVersion</key><string>17.5</string>
  <key>UIDeviceFamily</key><array><integer>1</integer></array>
  <key>UILaunchScreen</key><dict/>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict></plist>
PLIST

xcrun --sdk iphonesimulator swiftc -swift-version 5 -parse-as-library -sdk "$sdk" \
  -target "$(uname -m)-apple-ios17.5-simulator" -typecheck src-tauri/swift/Folders.swift src-tauri/swift/Picker.swift
xcrun --sdk iphonesimulator swiftc -parse-as-library -sdk "$sdk" \
  -target "$(uname -m)-apple-ios17.5-simulator" tests/ios/WebViewSmoke.swift -o "$app/PureWebViewSmoke"
codesign --force --sign - "$app"

# Keep the local server and exclusive simulator under one lifetime. The test
# never boots, installs into, shuts down or deletes a pre-existing phone.
python3 -u - "$app" <<'PY'
from functools import partial
from contextlib import ExitStack
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import json
import os
import subprocess
import sys
import threading
import time


def simctl(*args, timeout=180):
    return subprocess.run(
        ["xcrun", "simctl", *args], check=True, timeout=timeout,
        stdout=subprocess.PIPE, text=True,
    ).stdout.strip()


def run_smoke(udid, bundle, data, url):
    # On a cold simulator, launch can block long after the app starts. Read
    # the app's atomic result independently of simctl's stdout and exit time.
    result = data / "Documents" / "result.txt"
    started = data / "Documents" / "started"
    for attempt in (1, 2):
        print(f"Launching iPhone test (attempt {attempt})")
        process = subprocess.Popen(
            ["xcrun", "simctl", "launch", udid, bundle],
            env=dict(os.environ, SIMCTL_CHILD_PURE_TEST_URL=url),
        )
        try:
            deadline = time.monotonic() + 180
            while not started.exists() and not result.exists():
                if process.poll() not in (None, 0) or time.monotonic() >= deadline:
                    break
                time.sleep(0.5)
            if started.exists() or result.exists():
                # An assertion failure or a test timeout is final. Only the
                # simulator failing to start the application may be retried.
                deadline = time.monotonic() + 150
                while not result.exists():
                    if time.monotonic() >= deadline:
                        sys.exit("WKWebView did not report a result within 150 seconds.")
                    time.sleep(0.5)
                message = result.read_text(encoding="utf-8")
                if message != "ok":
                    sys.exit(f"WKWebView smoke test failed: {message!r}")
                print("WKWebView smoke test passed.")
                return
        finally:
            if process.poll() is None:
                process.kill()
            process.wait()
        if attempt == 1:
            simctl("bootstatus", udid, "-b")
    sys.exit("Simulator failed to launch the WKWebView test app twice.")


catalog = json.loads(simctl("list", "-j"))
phones = []
for runtime in catalog["runtimes"]:
    identifier = runtime["identifier"]
    if not runtime["isAvailable"] or ".iOS-" not in identifier:
        continue
    version = tuple(map(int, runtime["version"].split(".")))
    if version < (17, 5):
        continue
    devices = runtime.get("supportedDeviceTypes") or catalog["devices"].get(identifier, [])
    for device in devices:
        model = device.get("deviceTypeIdentifier") or device.get("identifier", "")
        if ".iPhone-" in model and device.get("isAvailable", True):
            phones.append((version, model, identifier))
if not phones:
    sys.exit("No iPhone simulator for iOS 17.5 or newer. Check xcrun simctl list runtimes.")
# Prefer the smaller iOS 18 runtime on hosted runners if installed.
_, model, runtime = max(phones, key=lambda p: (p[0][0] == 18, p[0], p[1].endswith(".iPhone-16"), p[1]))
print(f"Testing {model} with {runtime}")
udid = simctl("create", "pure-webview-smoke", model, runtime)
try:
    simctl("bootstatus", udid, "-b", timeout=420)
    bundle = "jp.pure.webview-smoke"
    # Installation on a fresh runtime may wait for SpringBoard and the
    # installer service even after bootstatus reports that boot completed.
    print("Installing smoke app")
    try:
        simctl("install", udid, sys.argv[1], timeout=360)
    except (subprocess.TimeoutExpired, subprocess.CalledProcessError):
        # A timeout does not tell us whether the install completed. This
        # device was just created, so it cannot hold a previous test build.
        try:
            simctl("get_app_container", udid, bundle, "app")
        except subprocess.CalledProcessError:
            print("Retrying install on the booted simulator")
            simctl("install", udid, sys.argv[1], timeout=300)
    data = Path(simctl("get_app_container", udid, bundle, "data"))
    handler = partial(SimpleHTTPRequestHandler, directory="dist")
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as http, ExitStack() as stack:
        threading.Thread(target=http.serve_forever, daemon=True).start()
        stack.callback(http.shutdown)
        url = f"http://127.0.0.1:{http.server_port}/"
        run_smoke(udid, bundle, data, url)
finally:
    try:
        simctl("shutdown", udid)
    finally:
        simctl("delete", udid)
PY
