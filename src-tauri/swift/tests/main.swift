import Foundation
import FileProvider

// Give the system coordinator an actual presenter with outstanding edits.
// No cloud account, application directories or UI are involved.
final class PendingChange: NSObject, NSFilePresenter, @unchecked Sendable {
    let presentedItemURL: URL?
    let presentedItemOperationQueue = OperationQueue()
    let flush: () throws -> Void

    init(_ item: URL, flush: @escaping () throws -> Void) {
        self.presentedItemURL = item
        self.flush = flush
        presentedItemOperationQueue.maxConcurrentOperationCount = 1
        super.init()
    }

    func savePresentedItemChanges(completionHandler: @escaping @Sendable (Error?) -> Void) {
        do { try flush(); completionHandler(nil) }
        catch { completionHandler(error) }
    }
}

let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
    .appendingPathComponent(UUID().uuidString, isDirectory: true)
let note = root.appendingPathComponent("item.md")
let assets = root.appendingPathComponent("assets", isDirectory: true)
let photo = assets.appendingPathComponent("photo.webp")

func request(_ presenter: PendingChange, _ operation: String, _ path: String = "") throws -> [String: Any] {
    NSFileCoordinator.addFilePresenter(presenter)
    defer { NSFileCoordinator.removeFilePresenter(presenter) }
    let arguments = ["operation": operation, "root": root.path, "path": path,
                     "expected": digest(Data("old".utf8)), "data": Data("draft".utf8).base64EncodedString()]
    let json = String(decoding: try JSONSerialization.data(withJSONObject: arguments), as: UTF8.self)
    let response = json.withCString { pureFolder($0)! }
    defer { free(response) }
    return try JSONSerialization.jsonObject(with: Data(bytes: response, count: strlen(response))) as! [String: Any]
}

func check(_ condition: Bool, _ message: String) {
    if !condition { print(message); exit(1) }
}

do {
    let spelling = "/var/\(UUID().uuidString)/assets/photo.webp"
    let original = URL(fileURLWithPath: spelling, isDirectory: false)
    let alias = URL(fileURLWithPath: "/private" + spelling, isDirectory: false)
    check(sameReadLocation(original, alias) && sameReadLocation(alias, original), "Rejected /private/var alias")
    check(!sameReadLocation(original, alias.deletingLastPathComponent().appendingPathComponent("other.webp")),
          "Accepted a different name")
    check(!sameReadLocation(original, URL(fileURLWithPath: "/private/other" + spelling, isDirectory: false)),
          "Accepted a different directory")

    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
    try FileManager.default.createDirectory(at: assets, withIntermediateDirectories: false)
    let incoming = PendingChange(assets) { try Data("xyz".utf8).write(to: photo) }
    let snapshot = try request(incoming, "refresh")["value"] as? [String: Any]
    let files = snapshot?["files"] as? [[String: Any]]
    check(files?.first?["path"] as? String == "assets/photo.webp", "Refresh missed the pending image")

    let held = root.appendingPathComponent("held", isDirectory: true)
    try FileManager.default.moveItem(at: assets, to: held)
    let parent = PendingChange(root) {
        if !FileManager.default.fileExists(atPath: assets.path) {
            try FileManager.default.moveItem(at: held, to: assets)
        }
    }
    let recovered = try request(parent, "read", "assets/photo.webp")
    check(recovered["value"] as? String == "eHl6", "A delayed assets directory was reported absent")

    var first = true
    let delayed = PendingChange(photo) {
        if first { first = false; throw CocoaError(.fileReadNoSuchFile) }
    }
    let result = try request(delayed, "read", "assets/photo.webp")
    check(result["value"] as? String == "eHl6" && !first, "A listed image was not retried")

    for item in [assets, photo] {
        for error: Error in [POSIXError(.EPERM), POSIXError(.EACCES), CocoaError(.fileReadNoPermission)] {
            var attempts = 0
            let scoped = PendingChange(item) {
                attempts += 1
                if attempts == 1 { throw error }
            }
            let output = try request(scoped, "read", "assets/photo.webp")
            check(output["value"] as? String == "eHl6" && attempts == 2, "Did not retry the listed child")
        }
    }
    var denied = 0
    let inaccessible = PendingChange(photo) { denied += 1; throw POSIXError(.EACCES) }
    let failed = try request(inaccessible, "read", "assets/photo.webp")
    check(failed["error"] as? String == FolderError.reconnect.rawValue && denied == 2, "Persistent denial misreported")

    var revoked = 0
    let unauthenticated = PendingChange(photo) { revoked += 1; throw NSFileProviderError(.notAuthenticated) }
    let expired = try request(unauthenticated, "read", "assets/photo.webp")
    check(expired["error"] as? String == FolderError.reconnect.rawValue && revoked == 1, "Retried a revoked grant")

    for operation in ["write", "remove"] {
        try Data("old".utf8).write(to: note)
        let update = PendingChange(note) { try Data("new".utf8).write(to: note) }
        let result = try request(update, operation, "item.md")
        check(result["error"] as? String == FolderError.conflict.rawValue, "Accepted stale \(operation)")
        check(try Data(contentsOf: note) == Data("new".utf8), "Lost incoming edit during \(operation)")
    }
} catch {
    print("File presenter fixture failed: \(error)")
    exit(1)
}
