import Foundation
import CryptoKit
import Darwin
import FileProvider

enum FolderError: String, Error {
    case invalid = "外部フォルダで扱えないパスまたはファイルです。"
    case local = "pure の端末内フォルダは選べません。Dropbox または iCloud Drive のフォルダを選んでください。"
    case reconnect = "PURE_RECONNECT フォルダをもう一度選択してください。"
    case download = "PURE_DOWNLOAD ファイルの取得を待っています。"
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

// An unreachable provider has not necessarily revoked its access grant.
private func locationError(_ code: Int32) -> FolderError {
    switch code {
    case EAGAIN, EIO, ETIMEDOUT, ENETUNREACH, ENETDOWN, ENOTCONN, ESTALE: return .download
    default: return .reconnect
    }
}

func isTransient(_ error: Error) -> Bool {
    let ns = error as NSError
    if ns.domain == NSURLErrorDomain { return true }
    if ns.domain == NSPOSIXErrorDomain { return locationError(Int32(ns.code)) == .download }
    return (error as? NSFileProviderError)?.code == .serverUnreachable
}

private func missingItem(_ error: Error) -> Bool {
    let ns = error as NSError
    if ns.domain == NSCocoaErrorDomain { return [NSFileNoSuchFileError, NSFileReadNoSuchFileError].contains(ns.code) }
    if ns.domain == NSPOSIXErrorDomain { return ns.code == ENOENT }
    return (error as? NSFileProviderError)?.code == .noSuchItem
}

private func deniedRead(_ error: Error) -> Bool {
    let ns = error as NSError
    return (ns.domain == NSPOSIXErrorDomain && (ns.code == EPERM || ns.code == EACCES))
        || (ns.domain == NSCocoaErrorDomain && ns.code == NSFileReadNoPermissionError)
}

// Preserve child permission errors for a single retry with the URL issued
// by Files. A failed check of the selected root is never retried here.
private func childError(_ code: Int32, fallback: FolderError = .unavailable) -> Error {
    if code == EPERM || code == EACCES { return NSError(domain: NSPOSIXErrorDomain, code: Int(code)) }
    return fallback
}

// The coordinator may spell the system /var alias as /private/var. This is
// only a spelling check. Accessors still verify the pinned device and inode.
func sameReadLocation(_ requested: URL, _ supplied: URL) -> Bool {
    guard requested.isFileURL, supplied.isFileURL, requested.host == supplied.host else { return false }
    let original = requested.standardizedFileURL.path, actual = supplied.standardizedFileURL.path
    if original == actual { return true }
    return (original.hasPrefix("/var/") && "/private" + original == actual)
        || (actual.hasPrefix("/var/") && "/private" + actual == original)
}

// A downloaded iCloud item may still be an older copy. Do not confirm
// or replace it as current until the newer version has arrived.
private func pendingCloudVersion(_ info: URLResourceValues) -> Bool {
    guard info.isUbiquitousItem == true, info.isSymbolicLink != true else { return false }
    return info.ubiquitousItemDownloadingStatus == .notDownloaded || info.ubiquitousItemDownloadingStatus == .downloaded
}

private func pendingCloudVersion(_ item: URL) -> Bool {
    var fresh = item
    fresh.removeAllCachedResourceValues()
    guard let info = try? fresh.resourceValues(forKeys: [.isUbiquitousItemKey, .isSymbolicLinkKey,
                                                          .ubiquitousItemDownloadingStatusKey]) else { return false }
    return pendingCloudVersion(info)
}

// A file provider may stop responding when the device goes offline. Cancel
// only pending read claims, never an accessor that has started or a mutation.
private func coordinate<T>(_ item: URL, operation: String, timeout: DispatchTimeInterval = .seconds(15),
                           deadline: DispatchTime = .distantFuture,
                           action: (URL) throws -> T) throws -> T {
    var result: Result<T, Error>?
    var error: NSError?
    let coordinator = NSFileCoordinator()
    let cancel = DispatchWorkItem { [weak coordinator] in coordinator?.cancel() }
    let reading = ["identity", "list", "read"].contains(operation)
    if reading {
        guard deadline > .now() else { throw FolderError.download }
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: min(.now() + timeout, deadline), execute: cancel)
    }
    defer { cancel.cancel() }
    func perform(_ url: URL) {
        cancel.cancel()
        result = Result {
            // Do not follow a provider move into another folder or replace a renamed file.
            guard reading ? sameReadLocation(item, url) : url.standardizedFileURL.path == item.standardizedFileURL.path else {
                throw operation == "read" || operation == "list" ? FolderError.download : FolderError.conflict
            }
            return try access(url) { try action(url) }
        }
    }
    switch operation {
    case "identity":
        coordinator.coordinate(readingItemAt: item, options: [.withoutChanges, .immediatelyAvailableMetadataOnly], error: &error, byAccessor: perform)
    case "list", "read":
        // Directory contents can have a presenter too. Ask it to flush
        // changes before listing, just as we do before reading a file.
        coordinator.coordinate(readingItemAt: item, options: [], error: &error, byAccessor: perform)
    default:
        // Checked updates read the current bytes inside the write claim.
        // .forMerging first asks presenters to save their outstanding edits.
        let options: NSFileCoordinator.WritingOptions = operation == "write" ? .forMerging : operation == "remove" ? .forDeleting : []
        coordinator.coordinate(writingItemAt: item, options: options, error: &error, byAccessor: perform)
    }
    if let error {
        if error.domain == NSCocoaErrorDomain && error.code == NSUserCancelledError { throw FolderError.download }
        throw error
    }
    guard let result else { throw FolderError.unavailable }
    return try result.get()
}

// Keep the parent directory pinned. Never traverse a link, even if a folder is
// swapped after validation or during a provider download.
private final class Directory {
    let fd: Int32
    private let root: Bool
    init(_ fd: Int32, root: Bool = false) throws {
        guard fd >= 0 else { throw FolderError.unavailable }
        self.fd = fd
        self.root = root
    }
    deinit { close(fd) }

    @discardableResult
    func checkLocation(_ url: URL) throws -> stat {
        var current = stat(), pinned = stat()
        guard lstat(url.path, &current) == 0, fstat(fd, &pinned) == 0 else {
            throw !root && errno == ENOENT ? FolderError.download : locationError(errno)
        }
        // A provider can rematerialize a child while the root grant is valid.
        // Stop this operation and retry with a fresh descriptor on the next pass.
        guard current.st_dev == pinned.st_dev, current.st_ino == pinned.st_ino
            else { throw root ? FolderError.reconnect : FolderError.download }
        return pinned
    }

    func identity(at folder: URL) throws -> String {
        // Use the opened directory, not the path, bookmark bytes or timestamps.
        // A volume UUID survives remounts; fall back to the device on other volumes.
        try coordinate(folder, operation: "identity") { url in
            let uuid = try url.promisedItemResourceValues(forKeys: [.volumeUUIDStringKey]).volumeUUIDString
            let info = try checkLocation(url)
            let volume = uuid ?? "device-\(info.st_dev)"
            return digest(Data("v1:\(volume):\(info.st_ino):\(info.st_gen)".utf8))
        }
    }

    func child(_ name: String, create: Bool) throws -> Directory? {
        guard validName(name) else { throw FolderError.invalid }
        let flags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC
        let next = openat(fd, name, flags)
        if next >= 0 { return try Directory(next) }
        guard errno == ENOENT else {
            if errno == ELOOP || errno == ENOTDIR { throw FolderError.invalid }
            throw childError(errno, fallback: locationError(errno))
        }
        guard try metadata(name) == nil else { throw FolderError.unavailable }
        if !create { return nil }
        if mkdirat(fd, name, 0o755) != 0 && errno != EEXIST { throw FolderError.unavailable }
        return try Directory(openat(fd, name, flags))
    }

    func metadata(_ name: String) throws -> stat? {
        var info = stat()
        if fstatat(fd, name, &info, AT_SYMLINK_NOFOLLOW) == 0 { return info }
        guard errno == ENOENT else { throw childError(errno) }
        // An iCloud placeholder is not evidence of absence.
        if fstatat(fd, ".\(name).icloud", &info, AT_SYMLINK_NOFOLLOW) == 0 { throw FolderError.download }
        guard errno == ENOENT else { throw childError(errno) }
        return nil
    }

    // A File Provider can fail coordination before invoking the accessor
    // when a note was renamed. Return a miss only if the pinned parent AND
    // its coordinated directory listing agree, including for missing parents.
    func readIfPresent<T>(_ item: URL, operation: String, deadline: DispatchTime, action: (URL) throws -> T?) throws -> T? {
        var missed = false
        var denial: Error?
        do {
            if let value = try coordinate(item, operation: operation, deadline: deadline, action: action) { return value }
            missed = true
        } catch where missingItem(error) {
            missed = true
        } catch where deniedRead(error) {
            // Some providers grant the enumerated child URL but reject URLs
            // constructed by appending its name to a scoped directory URL.
            denial = error
        } catch where isTransient(error) || (error as? FolderError) == .download || (error as? FolderError) == .unavailable {
            // Reacquire the provider URL once. This error cannot prove absence.
        }
        let name = item.lastPathComponent
        let candidate = try coordinate(item.deletingLastPathComponent(), operation: "list", deadline: deadline) { parent -> URL? in
            try checkLocation(parent)
            let entries = try FileManager.default.contentsOfDirectory(at: parent, includingPropertiesForKeys: [])
            let confirmed = try checkLocation(parent)
            if let entry = entries.first(where: { $0.lastPathComponent == name }) {
                guard sameReadLocation(item, entry) else { throw FolderError.download }
                return entry
            }
            if let denial { throw denial }
            guard missed, confirmed.st_flags & UInt32(SF_DATALESS) == 0,
                  !entries.contains(where: { $0.lastPathComponent == ".\(name).icloud" }),
                  try metadata(name) == nil else { throw FolderError.download }
            return nil
        }
        guard let candidate else { return nil }
        // Keep the URL supplied by Files, including its security scope. Release
        // the parent claim before coordinating the child to avoid deadlocks.
        return try access(candidate) {
            guard let value = try coordinate(candidate, operation: operation, deadline: deadline, action: action)
                else { throw FolderError.download }
            return value
        }
    }

    func read(_ name: String) throws -> Data? {
        guard let info = try metadata(name) else { return nil }
        guard info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1 else { throw FolderError.invalid }
        let pending = info.st_flags & UInt32(SF_DATALESS) != 0
        // Keep the nonblocking open guard against FIFO substitutions. A
        // provider may need a blocking read to populate the regular file.
        let file = openat(fd, name, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
        guard file >= 0 else {
            throw childError(errno, fallback: pending || errno == EAGAIN ? .download : .unavailable)
        }
        defer { close(file) }
        var current = stat()
        guard fstat(file, &current) == 0, current.st_mode & S_IFMT == S_IFREG, current.st_nlink == 1,
              fcntl(file, F_SETFL, 0) == 0 else { throw FolderError.unavailable }
        // Materializing an evicted item can replace its inode. In that case
        // accept only bytes still linked at the precise coordinated name.
        guard current.st_dev == info.st_dev, pending || current.st_ino == info.st_ino
            else { throw FolderError.download }
        let bytes = try FileHandle(fileDescriptor: file, closeOnDealloc: false).readToEnd() ?? Data()
        var end = stat()
        guard fstat(file, &end) == 0, end.st_flags & UInt32(SF_DATALESS) == 0,
              bytes.count == end.st_size else { throw FolderError.download }
        guard let linked = try metadata(name), linked.st_ino == end.st_ino, linked.st_dev == end.st_dev,
              linked.st_nlink == 1, linked.st_mode & S_IFMT == S_IFREG, linked.st_size == end.st_size,
              linked.st_mtimespec.tv_sec == end.st_mtimespec.tv_sec,
              linked.st_mtimespec.tv_nsec == end.st_mtimespec.tv_nsec else { throw FolderError.download }
        if current.st_flags & UInt32(SF_DATALESS) == 0 {
            guard bytes.count == current.st_size,
                  end.st_mtimespec.tv_sec == current.st_mtimespec.tv_sec,
                  end.st_mtimespec.tv_nsec == current.st_mtimespec.tv_nsec else { throw FolderError.unavailable }
        }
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

// A refresh can present available notes even if one subfolder is offline.
// The strict list used before renaming/copying must still fail on any gap.
private struct Listing {
    let allowPartial: Bool
    // Leave time to return a partial snapshot before the UI abandons the IPC.
    let deadline = DispatchTime.now() + .seconds(18)
    var files: [[String: Any]] = []
    var partial = false
    private static let keys: Set<URLResourceKey> = [.isPackageKey, .isHiddenKey, .isUbiquitousItemKey,
                                                    .ubiquitousItemDownloadingStatusKey]

    mutating func inspect(_ dir: Directory, _ entry: URL, _ prefix: [String]) throws -> Bool {
        let diskName = entry.lastPathComponent
        let placeholder = diskName.hasPrefix(".") && diskName.hasSuffix(".icloud")
        let name = placeholder ? String(diskName.dropFirst().dropLast(7)) : diskName
        guard validName(name) else { return false }
        let parts = prefix + [name]
        guard let info = try dir.metadata(diskName) else { throw FolderError.download }
        let directory = info.st_mode & S_IFMT == S_IFDIR
        if placeholder && (directory || (prefix.isEmpty && name.lowercased() == "assets")) { throw FolderError.download }
        guard directory || (info.st_mode & S_IFMT == S_IFREG && info.st_nlink == 1 && allowedFile(parts))
            else { return false }
        let flags = try entry.resourceValues(forKeys: Self.keys)
        if placeholder {
            // If Files has not yet identified a placeholder, its logical
            // name is neither confirmed present nor confirmed missing.
            guard flags.isUbiquitousItem == true else { throw FolderError.download }
        } else if flags.isHidden == true { return false }
        if directory { return prefix.first?.lowercased() != "assets" && flags.isPackage != true }

        // Some providers preserve size and mtime when replacing content.
        // Include local change time and eviction status in the opaque stamp.
        let time = info.st_mtimespec, change = info.st_ctimespec
        var stamp = "\(info.st_ino)/\(info.st_size)/\(time.tv_sec)/\(time.tv_nsec)"
            + "/\(change.tv_sec)/\(change.tv_nsec)/\(info.st_flags & UInt32(SF_DATALESS))"
        if placeholder || pendingCloudVersion(flags) { stamp += "/pending" }
        files.append(["path": parts.joined(separator: "/"),
                      "updatedAt": time.tv_sec * 1000 + time.tv_nsec / 1_000_000, "stamp": stamp])
        return false
    }

    mutating func walk(_ url: URL, prefix: [String] = [], opening: (URL) throws -> Directory) throws {
        // A single offline subfolder used to consume the entire scan deadline
        // and starve all later siblings, including assets, on every refresh.
        let timeout: DispatchTimeInterval = allowPartial && !prefix.isEmpty ? .seconds(3) : .seconds(15)
        let (dir, folders) = try coordinate(url, operation: "list", timeout: timeout) { item in
            let dir = try opening(item)
            try dir.checkLocation(item)
            let entries = try FileManager.default.contentsOfDirectory(at: item, includingPropertiesForKeys: Array(Self.keys))
            if try dir.checkLocation(item).st_flags & UInt32(SF_DATALESS) != 0 {
                guard allowPartial else { throw FolderError.download }
                partial = true
            }
            var folders: [URL] = []
            for entry in entries {
                do {
                    if try access(entry, { try inspect(dir, entry, prefix) }) { folders.append(entry) }
                } catch {
                    guard allowPartial else { throw error }
                    partial = true
                }
            }
            if allowPartial, prefix.isEmpty, let assets = folders.firstIndex(where: { $0.lastPathComponent.lowercased() == "assets" }) {
                folders.swapAt(0, assets)
            }
            return (dir, folders)
        }
        // Coordinate each directory separately, after releasing its parent.
        // No file contents are requested by this traversal.
        for folder in folders {
            if allowPartial && .now() >= deadline { partial = true; break }
            do {
                // Start the enumerated child's scope before requesting its claim.
                try access(folder) {
                    try walk(folder, prefix: prefix + [folder.lastPathComponent]) { childURL in
                        try dir.checkLocation(childURL.deletingLastPathComponent())
                        guard let child = try dir.child(childURL.lastPathComponent, create: false)
                            else { throw FolderError.download }
                        return child
                    }
                }
            } catch {
                guard allowPartial else { throw error }
                partial = true
            }
        }
    }
}

private func perform(_ request: [String: Any]) throws -> Any {
    guard let operation = request["operation"] as? String else { throw FolderError.invalid }
    #if os(iOS)
    if operation == "pick" || operation == "export" { return try pick(request) }
    #endif
    guard let root = request["root"] as? String, let path = request["path"] as? String else { throw FolderError.invalid }
    #if os(iOS)
    let bookmark = try resolve(root)
    let folder = bookmark.url
    // A stale token alone never authorizes access to a replacement directory.
    guard bookmark.stale == nil || (operation != "identity" && request["identity"] is String)
        else { throw FolderError.reconnect }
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
    guard rootFD >= 0 else { throw locationError(errno) }
    let directory = try Directory(rootFD, root: true)
    if operation == "identity" {
        guard path.isEmpty else { throw FolderError.invalid }
        return try directory.identity(at: folder)
    }
    if let identity = request["identity"] as? String {
        guard try directory.identity(at: folder) == identity else { throw FolderError.reconnect }
        #if os(iOS)
        if let previous = bookmark.stale {
            try? storeBookmark(folder, id: root, replacing: previous)
        }
        #endif
    }
    if operation == "list" || operation == "refresh" {
        guard path.isEmpty else { throw FolderError.invalid }
        var snapshot = Listing(allowPartial: operation == "refresh")
        try snapshot.walk(folder) { _ in directory }
        try directory.checkLocation(folder)
        if operation == "list" { return snapshot.files }
        return ["files": snapshot.files, "partial": snapshot.partial]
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
    // Share the read budget across path components and any provider retry.
    let deadline = DispatchTime.now() + .seconds(20)
    #if os(iOS)
    var scopes: [URL] = []
    defer { for url in scopes.reversed() { url.stopAccessingSecurityScopedResource() } }
    #endif
    for component in parts.dropLast() {
        let childURL = base.appendingPathComponent(component, isDirectory: true)
        func openChild(_ url: URL) throws -> Directory? {
            try parent.checkLocation(url.deletingLastPathComponent())
            let child = try parent.child(url.lastPathComponent, create: create)
            // A provider may vend an additional scoped URL for assets.
            // Keep that URL and its grant through the final file access.
            #if os(iOS)
            if child != nil && url.startAccessingSecurityScopedResource() { scopes.append(url) }
            #endif
            base = url
            return child
        }
        let child = try operation == "read"
            ? parent.readIfPresent(childURL, operation: "list", deadline: deadline, action: openChild)
            : coordinate(childURL, operation: create ? "create" : "list", action: openChild)
        guard let child else {
            if operation == "read" { try directory.checkLocation(folder); return NSNull() }
            throw FolderError.conflict
        }
        parent = child
    }
    let item = base.appendingPathComponent(parts.last!, isDirectory: false)
    // Explicit download requests are for iCloud only. Files providers such
    // as Dropbox supply their bytes through the coordinated read below.
    let pending = !create && pendingCloudVersion(item)
    if pending {
        try parent.checkLocation(base)
        try FileManager.default.startDownloadingUbiquitousItem(at: item)
        if operation != "read" { throw FolderError.download }
    }
    // A deletion claim alone does not ask presenters to save pending edits.
    // Check once before deletion and again under the exclusive claim below.
    if operation == "read" || operation == "remove" {
        let current: Data? = try parent.readIfPresent(item, operation: "read", deadline: deadline) { url in
            try parent.checkLocation(url.deletingLastPathComponent())
            if pending && pendingCloudVersion(url) { throw FolderError.download }
            let result = try parent.read(url.lastPathComponent)
            try parent.checkLocation(url.deletingLastPathComponent())
            return result
        }
        try directory.checkLocation(folder)
        if operation == "read" {
            guard let current else { return NSNull() }
            return current.base64EncodedString()
        }
        guard let current, digest(current) == expected else { throw FolderError.conflict }
    }
    return try coordinate(item, operation: create ? "create" : operation) { url -> Any in
        try directory.checkLocation(folder)
        try parent.checkLocation(url.deletingLastPathComponent())
        let name = url.lastPathComponent
        switch operation {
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
        } catch where isTransient(error) {
            envelope = ["error": FolderError.download.rawValue]
        } catch {
            let ns = error as NSError
            let denied = deniedRead(error) || (error as? NSFileProviderError)?.code == .notAuthenticated
                || ns.domain == NSCocoaErrorDomain && ns.code == NSFileWriteNoPermissionError
            envelope = ["error": (denied ? FolderError.reconnect : FolderError.unavailable).rawValue]
        }
        guard let data = try? JSONSerialization.data(withJSONObject: envelope) else { return nil }
        return strdup(String(decoding: data, as: UTF8.self))
    }
}
