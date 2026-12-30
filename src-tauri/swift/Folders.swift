import Foundation
import CryptoKit
import Darwin

enum FolderError: String, Error {
    case invalid = "外部フォルダで扱えないパスまたはファイルです。"
    case reconnect = "PURE_RECONNECT フォルダをもう一度選択してください。"
    case unavailable = "フォルダにアクセスできません。接続とファイルのダウンロード状況を確認してください。"
    case conflict = "PURE_CONFLICT フォルダの内容が変わっています。"
    case busy = "すでにファイル選択画面が開いています。"
}

func digest(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

func validName(_ name: String) -> Bool {
    !name.isEmpty && !name.hasPrefix(".") && name.lowercased() != "_pure"
        && !name.contains("/") && !name.contains("\\") && !name.contains(":")
        && !name.utf8.contains(where: { $0 < 32 || $0 == 127 })
}

private func allowedFile(_ parts: [String]) -> Bool {
    guard let file = parts.last?.lowercased(), parts.allSatisfy(validName) else { return false }
    if parts[0].lowercased() == "assets" {
        return parts.count == 2 && file.hasSuffix(".webp")
    }
    return file.hasSuffix(".md")
}

private func access<T>(_ url: URL, _ action: () throws -> T) rethrows -> T {
    // The root grant covers descendants. Some providers also grant individual URLs.
    #if os(iOS)
    let scoped = url.startAccessingSecurityScopedResource()
    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
    #endif
    return try action()
}

private func coordinate<T>(_ item: URL, operation: String, action: (URL) throws -> T) throws -> T {
    var result: Result<T, Error>?
    var error: NSError?
    let coordinator = NSFileCoordinator()
    func perform(_ url: URL) {
        result = Result {
            // Do not follow a provider move into another folder or replace a renamed file.
            guard url.standardizedFileURL.path == item.standardizedFileURL.path else { throw FolderError.conflict }
            return try access(url) { try action(url) }
        }
    }
    switch operation {
    case "list":
        coordinator.coordinate(readingItemAt: item, options: [.withoutChanges, .immediatelyAvailableMetadataOnly], error: &error, byAccessor: perform)
    case "read":
        coordinator.coordinate(readingItemAt: item, options: [], error: &error, byAccessor: perform)
    default:
        coordinator.coordinate(writingItemAt: item, options: operation == "remove" ? .forDeleting : [], error: &error, byAccessor: perform)
    }
    if let error { throw error }
    guard let result else { throw FolderError.unavailable }
    return try result.get()
}

// Keep the parent directory pinned. Never traverse a link, even if a folder is
// swapped after validation or during a provider download.
private final class Directory {
    let fd: Int32
    init(_ fd: Int32) throws {
        guard fd >= 0 else { throw FolderError.unavailable }
        self.fd = fd
    }
    deinit { close(fd) }

    @discardableResult
    func checkLocation(_ url: URL) throws -> stat {
        var current = stat(), pinned = stat()
        guard lstat(url.path, &current) == 0, fstat(fd, &pinned) == 0,
              current.st_dev == pinned.st_dev, current.st_ino == pinned.st_ino else { throw FolderError.reconnect }
        return pinned
    }

    func identity(at folder: URL) throws -> String {
        // Use the opened directory, not the path, bookmark bytes or timestamps.
        // A volume UUID survives remounts; fall back to the device on other volumes.
        do {
            return try coordinate(folder, operation: "list") { url in
                let uuid = try url.resourceValues(forKeys: [.volumeUUIDStringKey]).volumeUUIDString
                let info = try checkLocation(url)
                let volume = uuid ?? "device-\(info.st_dev)"
                return digest(Data("v1:\(volume):\(info.st_ino):\(info.st_gen)".utf8))
            }
        } catch { throw FolderError.reconnect }
    }

    func child(_ name: String, create: Bool) throws -> Directory? {
        guard validName(name) else { throw FolderError.invalid }
        let flags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC
        let next = openat(fd, name, flags)
        if next >= 0 { return try Directory(next) }
        guard errno == ENOENT else { throw FolderError.invalid }
        guard try metadata(name) == nil else { throw FolderError.unavailable }
        if !create { return nil }
        if mkdirat(fd, name, 0o755) != 0 && errno != EEXIST { throw FolderError.unavailable }
        return try Directory(openat(fd, name, flags))
    }

    func metadata(_ name: String) throws -> stat? {
        var info = stat()
        if fstatat(fd, name, &info, AT_SYMLINK_NOFOLLOW) == 0 { return info }
        guard errno == ENOENT else { throw FolderError.unavailable }
        // An iCloud placeholder is not evidence of absence.
        if fstatat(fd, ".\(name).icloud", &info, AT_SYMLINK_NOFOLLOW) == 0 || errno != ENOENT {
            throw FolderError.unavailable
        }
        return nil
    }

    func read(_ name: String) throws -> Data? {
        guard let info = try metadata(name) else { return nil }
        guard info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1 else { throw FolderError.invalid }
        let file = openat(fd, name, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
        guard file >= 0 else { throw FolderError.unavailable }
        defer { close(file) }
        var current = stat()
        guard fstat(file, &current) == 0, current.st_ino == info.st_ino, current.st_dev == info.st_dev,
              current.st_mode & S_IFMT == S_IFREG, current.st_nlink == 1 else { throw FolderError.conflict }
        let bytes = try FileHandle(fileDescriptor: file, closeOnDealloc: false).readToEnd() ?? Data()
        var end = stat()
        guard fstat(file, &end) == 0, end.st_flags & UInt32(SF_DATALESS) == 0,
              bytes.count == current.st_size, bytes.count == end.st_size,
              end.st_mtimespec.tv_sec == current.st_mtimespec.tv_sec,
              end.st_mtimespec.tv_nsec == current.st_mtimespec.tv_nsec else { throw FolderError.unavailable }
        return bytes
    }

    func replace(_ url: URL, with data: Data, expected: String) throws {
        let name = url.lastPathComponent
        let create = expected == "absent"
        let tmp = ".pure-" + UUID().uuidString
        let file = openat(fd, tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard file >= 0 else { throw FolderError.unavailable }
        defer { close(file); unlinkat(fd, tmp, 0) }
        let handle = FileHandle(fileDescriptor: file, closeOnDealloc: false)
        try handle.write(contentsOf: data)
        try handle.synchronize()
        try checkLocation(url.deletingLastPathComponent())
        // Compare after staging, immediately before changing the original name.
        if create {
            guard try metadata(name) == nil else { throw FolderError.conflict }
        } else {
            guard let original = try read(name), digest(original) == expected else { throw FolderError.conflict }
        }
        // RENAME_EXCL also protects creation from non-coordinating writers.
        if renameatx_np(fd, tmp, fd, name, create ? UInt32(RENAME_EXCL) : 0) != 0 {
            throw errno == EEXIST ? FolderError.conflict : FolderError.unavailable
        }
    }
}

private func list(_ dir: Directory, _ url: URL, _ prefix: [String] = []) throws -> [[String: Any]] {
    try dir.checkLocation(url)
    var files: [[String: Any]] = []
    let entries = try FileManager.default.contentsOfDirectory(at: url, includingPropertiesForKeys: [.isPackageKey, .isHiddenKey])
    for entry in entries {
        let diskName = entry.lastPathComponent
        // Some versions of iCloud expose a hidden placeholder prior to download.
        let placeholder = diskName.hasPrefix(".") && diskName.hasSuffix(".icloud")
        let name = placeholder ? String(diskName.dropFirst().dropLast(7)) : diskName
        guard validName(name) else { continue }
        let parts = prefix + [name]
        try access(entry) {
            let flags = try entry.resourceValues(forKeys: [.isPackageKey, .isHiddenKey])
            if placeholder {
                guard FileManager.default.isUbiquitousItem(at: entry), allowedFile(parts) else { return }
            } else if flags.isHidden == true { return }
            guard let info = try dir.metadata(diskName) else { throw FolderError.unavailable }
            if info.st_mode & S_IFMT == S_IFDIR {
                guard !placeholder, prefix.first?.lowercased() != "assets", flags.isPackage != true else { return }
                guard let child = try dir.child(name, create: false) else { throw FolderError.unavailable }
                files += try list(child, entry, parts)
            } else if info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1, allowedFile(parts) {
                let time = info.st_mtimespec
                files.append(["path": parts.joined(separator: "/"),
                              "updatedAt": time.tv_sec * 1000 + time.tv_nsec / 1_000_000,
                              "stamp": "\(info.st_ino)/\(info.st_size)/\(time.tv_sec)/\(time.tv_nsec)"])
            }
        }
    }
    return files
}

private func perform(_ request: [String: Any]) throws -> Any {
    guard let operation = request["operation"] as? String else { throw FolderError.invalid }
    #if os(iOS)
    if operation == "pick" || operation == "export" { return try pick(request) }
    #endif
    guard let root = request["root"] as? String, let path = request["path"] as? String else { throw FolderError.invalid }
    #if os(iOS)
    let folder = try resolve(root)
    guard folder.startAccessingSecurityScopedResource() else { throw FolderError.reconnect }
    defer { folder.stopAccessingSecurityScopedResource() }
    #else
    let folder = URL(fileURLWithPath: root, isDirectory: true)
    #endif
    #if os(macOS)
    // Rust already canonicalized the authorized Finder path. Reject a later
    // substitution of any of its ancestors, as well as a link at the root.
    let rootFD = open(folder.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_CLOEXEC)
    #else
    let rootFD = open(folder.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    #endif
    guard rootFD >= 0 else { throw FolderError.reconnect }
    let directory = try Directory(rootFD)
    if operation == "identity" {
        guard path.isEmpty else { throw FolderError.invalid }
        return try directory.identity(at: folder)
    }
    if let identity = request["identity"] as? String {
        guard try directory.identity(at: folder) == identity else { throw FolderError.reconnect }
    }
    if operation == "list" {
        guard path.isEmpty else { throw FolderError.invalid }
        return try coordinate(folder, operation: operation) { try list(directory, $0) }
    }
    let parts = path.components(separatedBy: "/")
    guard allowedFile(parts), ["read", "write", "remove"].contains(operation) else { throw FolderError.invalid }
    let expected = request["expected"] as? String
    let create = operation == "write" && expected == "absent"
    guard operation == "read" || create || expected?.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil
        else { throw FolderError.conflict }
    let bytes = (request["data"] as? String).flatMap { Data(base64Encoded: $0) }
    guard operation != "write" || bytes != nil else { throw FolderError.invalid }

    var parent = directory
    var base = folder
    for component in parts.dropLast() {
        let childURL = base.appendingPathComponent(component, isDirectory: true)
        let child = try coordinate(childURL, operation: create ? "write" : "list") { url in
            try parent.checkLocation(url.deletingLastPathComponent())
            return try parent.child(url.lastPathComponent, create: create)
        }
        guard let child else {
            if operation == "read" { return NSNull() }
            throw FolderError.conflict
        }
        parent = child
        base = childURL
    }
    return try coordinate(base.appendingPathComponent(parts.last!, isDirectory: false), operation: operation) { url -> Any in
        try parent.checkLocation(url.deletingLastPathComponent())
        let name = url.lastPathComponent
        switch operation {
        case "read":
            if let current = try parent.read(name) { return current.base64EncodedString() }
            // A provider may list a file whose contents are not currently available.
            let entries = try FileManager.default.contentsOfDirectory(atPath: url.deletingLastPathComponent().path)
            guard !entries.contains(name) else { throw FolderError.unavailable }
        case "write":
            guard let bytes, let expected else { throw FolderError.invalid }
            try parent.replace(url, with: bytes, expected: expected)
        case "remove":
            guard let current = try parent.read(name), digest(current) == expected else { throw FolderError.conflict }
            guard unlinkat(parent.fd, name, 0) == 0 else { throw FolderError.unavailable }
        default:
            throw FolderError.invalid
        }
        return NSNull()
    }
}

// Called only on a Tauri blocking worker. Return sanitized errors, never paths,
// provider details, bookmark contents or the data being written.
@_cdecl("pure_folder")
public func pureFolder(_ request: UnsafePointer<CChar>) -> UnsafeMutablePointer<CChar>? {
    autoreleasepool {
        let envelope: [String: Any]
        do {
            let json = try JSONSerialization.jsonObject(with: Data(bytes: request, count: strlen(request)))
            guard let dict = json as? [String: Any] else { throw FolderError.invalid }
            envelope = ["value": try perform(dict)]
        } catch let error as FolderError {
            envelope = ["error": error.rawValue]
        } catch {
            let ns = error as NSError
            let denied = ns.domain == NSCocoaErrorDomain && [NSFileReadNoPermissionError, NSFileWriteNoPermissionError].contains(ns.code)
            envelope = ["error": (denied ? FolderError.reconnect : FolderError.unavailable).rawValue]
        }
        guard let data = try? JSONSerialization.data(withJSONObject: envelope) else { return nil }
        return strdup(String(decoding: data, as: UTF8.self))
    }
}
