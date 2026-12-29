"""Exercise release boundaries with synthetic files; never compile the application."""

import importlib.util
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import tempfile
import unittest
import zipfile
from unittest.mock import patch


REPO = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("artifacts", REPO / "scripts/ci/artifacts.py")
artifacts = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(artifacts)
COMMIT = "a" * 40
OTHER_COMMIT = "b" * 40


class ReleaseArtifactsTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="pure-ci-test-")
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        (self.root / "package.json").write_text('{"version": "1.2.3"}')
        env = patch.dict(os.environ, {
            "GITHUB_SHA": COMMIT,
            "GITHUB_OUTPUT": str(self.root / "step-output"),
            "GITHUB_REPOSITORY": "test/pure",
            "GITHUB_REF": "refs/heads/main",
            "PURE_BUILD_RUNNER": "test-runner",
            "PYTHONDONTWRITEBYTECODE": "1",
        })
        env.start()
        self.addCleanup(env.stop)

    def make_frontend(self):
        (self.root / "dist").mkdir()
        (self.root / "dist/index.html").write_text("<html>test</html>")
        artifacts.frontend(self.root, stamp=True)

    def make_pair(self):
        release = self.root / "release"
        release.mkdir()
        for platform, (asset, _) in artifacts.PACKAGES.items():
            with zipfile.ZipFile(self.root / asset, "w") as archive:
                path = "pure.app/Contents/Info.plist" if platform == "macos" else "Payload/pure.app/Info.plist"
                archive.writestr(path, plistlib.dumps({"CFBundleShortVersionString": "1.2.3"}))
            artifacts.record_native(self.root, platform)
            for name in (asset, f"{platform}-build.json"):
                shutil.move(self.root / name, release / name)
        return release

    def test_frontend_requires_source_commit_and_entrypoint(self):
        self.make_frontend()
        artifacts.frontend(self.root)
        with patch.dict(os.environ, {"GITHUB_SHA": OTHER_COMMIT}):
            with self.assertRaisesRegex(ValueError, "source commit"):
                artifacts.frontend(self.root)
        (self.root / "dist/index.html").unlink()
        with self.assertRaisesRegex(ValueError, "Missing or empty"):
            artifacts.frontend(self.root)

    def test_valid_pair_has_commit_and_verified_package_digests(self):
        release = self.make_pair()
        artifacts.verify_release(self.root)
        info = json.loads((release / "build-info.json").read_text())
        self.assertEqual(info["commit"], COMMIT)
        self.assertEqual(info["appVersion"], "1.2.3")
        self.assertEqual({p["platform"] for p in info["packages"]}, {"macos", "ios"})
        for package in info["packages"]:
            self.assertEqual(package["sha256"], artifacts.digest(release / package["asset"]))
        self.assertIn("manifest=ios-build.json", (self.root / "step-output").read_text())

    def test_modified_package_is_rejected(self):
        release = self.make_pair()
        (release / "pure-ios-unsigned.ipa").write_bytes(b"different package")
        with self.assertRaisesRegex(ValueError, "ios package"):
            artifacts.verify_release(self.root)
        self.assertFalse((release / "build-info.json").exists())

    def test_packages_from_different_commits_are_rejected(self):
        release = self.make_pair()
        manifest = release / "ios-build.json"
        value = json.loads(manifest.read_text())
        value["commit"] = OTHER_COMMIT
        artifacts.write_json(manifest, value)
        with self.assertRaisesRegex(ValueError, "ios package"):
            artifacts.verify_release(self.root)
        self.assertFalse((release / "build-info.json").exists())

    def test_missing_platform_is_rejected(self):
        release = self.make_pair()
        (release / "pure-macos.zip").unlink()
        with self.assertRaisesRegex(ValueError, "Missing or empty"):
            artifacts.verify_release(self.root)

    def test_packages_from_a_different_version_are_rejected(self):
        self.make_pair()
        (self.root / "package.json").write_text('{"version": "1.2.4"}')
        with self.assertRaisesRegex(ValueError, "macos package"):
            artifacts.verify_release(self.root)

    def test_native_bundle_with_wrong_version_cannot_be_stamped(self):
        with zipfile.ZipFile(self.root / "pure-ios-unsigned.ipa", "w") as archive:
            archive.writestr("Payload/pure.app/Info.plist", plistlib.dumps({"CFBundleShortVersionString": "1.0"}))
        with self.assertRaisesRegex(ValueError, "bundle version"):
            artifacts.record_native(self.root, "ios")

    def install_ci_tools(self):
        scripts = self.root / "scripts/ci"
        scripts.mkdir(parents=True)
        shutil.copy(REPO / "scripts/ci/artifacts.py", scripts)
        binary = self.root / "bin"
        binary.mkdir()
        # Every gh command is recorded, so a failed guard cannot publish silently.
        gh = binary / "gh"
        gh.write_text('''#!/bin/sh
printf "%s\\n" "$*" >> "$GH_TEST_LOG"
case "$*" in
  api*releases/tags/*) echo "$GH_TEST_RELEASE" ;;
  api*contents/package.json*) printf '{"version":"%s"}\\n' "$GH_TEST_VERSION" ;;
  api*compare/*) echo ahead ;;
  api*) echo "$GH_TEST_MAIN" ;;
  "release view"*) test -n "$GH_TEST_DRAFT" && echo "$GH_TEST_DRAFT" ;;
esac
''')
        gh.chmod(0o755)
        git = binary / "git"
        git.write_text('''#!/bin/sh
if grep -Eq "^release (create|edit)" "$GH_TEST_LOG"; then
  echo "$GH_TEST_PUBLISHED_TAG"
else
  echo "$GH_TEST_TAG"
fi
''')
        git.chmod(0o755)
        os.environ["PATH"] = str(binary) + os.pathsep + os.environ["PATH"]
        os.environ["GH_TEST_LOG"] = str(self.root / "gh-log")
        os.environ["GH_TEST_MAIN"] = COMMIT
        os.environ["GH_TEST_VERSION"] = "1.2.3"
        os.environ["GH_TEST_PUBLISHED_TAG"] = COMMIT
        os.environ["GITHUB_STEP_SUMMARY"] = str(self.root / "summary")
        os.environ["GH_TEST_RELEASE"] = json.dumps({
            "tag_name": "v1.2.3", "draft": False, "prerelease": False,
            "html_url": "https://github.com/test/pure/releases/tag/v1.2.3",
            "assets": [{"name": asset, "state": "uploaded", "size": 100}
                       for asset in ["pure-macos.zip", "pure-ios-unsigned.ipa", "build-info.json"]],
        })

    def publish(self, *args):
        return subprocess.run(["bash", str(REPO / "scripts/ci/publish-release.sh"), *args],
                              cwd=self.root, capture_output=True, text=True)

    def test_stale_run_never_uploads(self):
        self.install_ci_tools()
        os.environ["GH_TEST_MAIN"] = OTHER_COMMIT
        result = self.publish()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("keeping the existing release", result.stdout)
        self.assertNotIn("release", (self.root / "gh-log").read_text())

    def test_publication_rejects_mixed_pair_before_any_release_command(self):
        self.install_ci_tools()
        self.make_pair()
        (self.root / "release/pure-macos.zip").write_bytes(b"changed")
        result = self.publish()
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("release", (self.root / "gh-log").read_text())

    def test_publication_uploads_only_verified_pair_and_build_info(self):
        self.install_ci_tools()
        self.make_pair()
        result = self.publish()
        self.assertEqual(result.returncode, 0, result.stderr)
        commands = (self.root / "gh-log").read_text()
        self.assertIn("release create v1.2.3 release/pure-macos.zip "
                      "release/pure-ios-unsigned.ipa release/build-info.json --target " + COMMIT, commands)
        self.assertIn("--latest=true", commands)
        self.assertIn("https://github.com/test/pure/releases/tag/v1.2.3", (self.root / "summary").read_text())

    def test_newer_version_can_finish_before_an_older_version(self):
        self.install_ci_tools()
        self.make_pair()
        os.environ.update(GH_TEST_MAIN=OTHER_COMMIT, GH_TEST_VERSION="1.3.0")
        result = self.publish()
        self.assertEqual(result.returncode, 0, result.stderr)
        commands = (self.root / "gh-log").read_text()
        self.assertIn("release create v1.2.3", commands)
        self.assertIn("--latest=false", commands)

    def test_published_version_is_immutable_and_draft_is_resumable(self):
        self.install_ci_tools()
        self.make_pair()
        os.environ["GH_TEST_DRAFT"] = "false"
        os.environ["GH_TEST_TAG"] = COMMIT
        self.assertEqual(self.publish().returncode, 0)
        log = self.root / "gh-log"
        self.assertNotRegex(log.read_text(), r"release (upload|edit|create)")
        os.environ["GH_TEST_DRAFT"] = "true"
        self.assertEqual(self.publish().returncode, 0)
        self.assertIn("release upload v1.2.3", log.read_text())
        self.assertIn("--draft=false", log.read_text())

    def test_existing_tag_for_another_commit_cannot_be_reused(self):
        self.install_ci_tools()
        os.environ["GH_TEST_DRAFT"] = "false"
        self.assertEqual(self.publish("--check-version").returncode, 0)
        os.environ["GH_TEST_TAG"] = OTHER_COMMIT + "\trefs/tags/v1.2.3"
        self.assertNotEqual(self.publish("--check-version").returncode, 0)
        self.make_pair()
        result = self.publish()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Bump the app version", result.stdout)
        self.assertNotIn("release", (self.root / "gh-log").read_text())

    def test_publication_requires_the_expected_tag_and_complete_public_release(self):
        self.install_ci_tools()
        self.make_pair()
        with patch.dict(os.environ, {"GH_TEST_PUBLISHED_TAG": OTHER_COMMIT}):
            self.assertNotEqual(self.publish().returncode, 0)
        for change in ({"draft": True}, {"prerelease": True}, {"tag_name": "v1.2.2"}, {"assets": []}):
            with self.subTest(change=change):
                release = json.loads(os.environ["GH_TEST_RELEASE"])
                release.update(change)
                with patch.dict(os.environ, {"GH_TEST_RELEASE": json.dumps(release)}):
                    self.assertNotEqual(self.publish().returncode, 0)
        self.assertFalse((self.root / "summary").exists())

    def test_native_build_stops_before_npm_when_frontend_is_wrong(self):
        self.install_ci_tools()
        self.make_frontend()
        npm = self.root / "bin/npm"
        npm.write_text('#!/bin/sh\necho "npm must not run" >&2\nexit 99\n')
        npm.chmod(0o755)
        with patch.dict(os.environ, {"GITHUB_SHA": OTHER_COMMIT, "PURE_BUILD_PLATFORM": "ios"}):
            result = subprocess.run(["bash", str(REPO / "scripts/ci/build-native.sh")],
                                    cwd=self.root, capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("source commit", result.stderr)
        self.assertNotIn("npm must not run", result.stderr)


if __name__ == "__main__":
    unittest.main()
