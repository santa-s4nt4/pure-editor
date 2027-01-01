#if os(iOS)
import Foundation
import UIKit
import UniformTypeIdentifiers

// Only a digest crosses the webview boundary. Keep access grants on this device.
private func bookmarkFile(_ id: String, create: Bool = false) throws -> URL {
    guard id.utf8.count == 68, id.hasPrefix("ios-"),
          id.utf8.dropFirst(4).allSatisfy({ (48...57).contains($0) || (97...102).contains($0) })
        else { throw FolderError.invalid }
    let manager = FileManager.default
    let support = try manager.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: create)
    var directory = support.appendingPathComponent("pure-folder-bookmarks", isDirectory: true)
    if create {
        try manager.createDirectory(at: directory, withIntermediateDirectories: true)
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try directory.setResourceValues(flags)
    }
    return directory.appendingPathComponent(id, isDirectory: false)
}

private let bookmarkLock = NSLock()

// A remounted provider may resolve a bookmark to the correct item but
// recommend recreating its token. Never overwrite a more recent picker grant.
func storeBookmark(_ url: URL, id: String, replacing previous: Data? = nil) throws {
    let bookmark = try url.bookmarkData(options: .minimalBookmark, includingResourceValuesForKeys: nil, relativeTo: nil)
    let file = try bookmarkFile(id, create: previous == nil)
    bookmarkLock.lock()
    defer { bookmarkLock.unlock() }
    if let previous, try Data(contentsOf: file) != previous { return }
    try bookmark.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
}

func resolve(_ id: String) throws -> (url: URL, stale: Data?) {
    do {
        let data = try Data(contentsOf: bookmarkFile(id))
        var stale = false
        // perform() explicitly starts and balances the scope on every request.
        let url = try URL(resolvingBookmarkData: data, options: [.withoutUI, .withoutImplicitStartAccessing],
                          bookmarkDataIsStale: &stale)
        guard url.isFileURL else { throw FolderError.reconnect }
        return (url, stale ? data : nil)
    } catch where isTransient(error) {
        throw FolderError.download
    } catch {
        throw FolderError.reconnect
    }
}

private func remember(_ url: URL) throws -> [String: String] {
    guard url.isFileURL, url.startAccessingSecurityScopedResource() else { throw FolderError.reconnect }
    defer { url.stopAccessingSecurityScopedResource() }
    var selection: Result<[String: String], Error>?
    var error: NSError?
    NSFileCoordinator().coordinate(readingItemAt: url, options: .immediatelyAvailableMetadataOnly, error: &error) { selected in
        selection = Result {
            let kind = try selected.promisedItemResourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
            guard kind.isDirectory == true, kind.isSymbolicLink != true else { throw FolderError.invalid }
            // The app's local storage is not an external sync destination.
            // Providers can mirror remote items on the same local volume.
            let home = URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true).resolvingSymlinksInPath()
            guard !selected.resolvingSymlinksInPath().pathComponents.starts(with: home.pathComponents)
                else { throw FolderError.local }
            let key = selected.standardizedFileURL.path.precomposedStringWithCanonicalMapping
            let id = "ios-" + digest(Data(key.utf8))
            try storeBookmark(selected, id: id)
            return ["id": id, "name": selected.lastPathComponent]
        }
    }
    guard error == nil, let selection else { throw FolderError.reconnect }
    return try selection.get()
}

// This object is used only for a single handoff between Tauri's blocking worker
// and the main-thread picker. Never block the UI or perform file I/O there.
private final class Choice {
    let done = DispatchSemaphore(value: 0)
    var result: Result<URL?, Error> = .failure(FolderError.unavailable)
    func finish(_ value: Result<URL?, Error>) {
        result = value
        done.signal()
    }
}

@MainActor
private final class Picker: NSObject, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
    private static var active: Picker?
    private let choice: Choice
    private init(_ choice: Choice) { self.choice = choice }

    static func present(_ choice: Choice, export: URL?) {
        guard active == nil else { choice.finish(.failure(FolderError.busy)); return }
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive }
        guard let presenter = scene?.windows.first(where: { $0.isKeyWindow })?.rootViewController,
              presenter.viewIfLoaded?.window != nil, !presenter.isBeingDismissed,
              presenter.presentedViewController == nil else {
            choice.finish(.failure(FolderError.unavailable))
            return
        }
        let controller: UIDocumentPickerViewController
        if let export {
            controller = UIDocumentPickerViewController(forExporting: [export], asCopy: true)
        } else {
            controller = UIDocumentPickerViewController(forOpeningContentTypes: [.folder], asCopy: false)
        }
        let delegate = Picker(choice)
        active = delegate
        controller.allowsMultipleSelection = false
        controller.delegate = delegate
        controller.presentationController?.delegate = delegate
        presenter.present(controller, animated: true)
    }

    private func finish(_ result: Result<URL?, Error>) {
        guard Self.active === self else { return }
        Self.active = nil
        choice.finish(result)
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard urls.count == 1 else { finish(.failure(FolderError.unavailable)); return }
        finish(.success(urls[0]))
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { finish(.success(nil)) }
    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) { finish(.success(nil)) }
}

func pick(_ request: [String: Any]) throws -> Any {
    guard !Thread.isMainThread else { throw FolderError.busy }
    let manager = FileManager.default
    let exporting = request["operation"] as? String == "export"
    var temporary: URL?
    defer { if let temporary { try? manager.removeItem(at: temporary) } }
    let output: URL?
    if exporting {
        guard let name = request["name"] as? String, validName(name),
              ["md", "webp"].contains((name as NSString).pathExtension.lowercased()),
              let encoded = request["data"] as? String, let data = Data(base64Encoded: encoded)
            else { throw FolderError.invalid }
        let dir = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try manager.createDirectory(at: dir, withIntermediateDirectories: false)
        temporary = dir
        let file = dir.appendingPathComponent(name, isDirectory: false)
        try data.write(to: file, options: .completeFileProtectionUntilFirstUserAuthentication)
        output = file
    } else {
        output = nil
    }
    let selection = Choice()
    DispatchQueue.main.async { Picker.present(selection, export: output) }
    selection.done.wait()
    let selected = try selection.result.get()
    if exporting { return selected != nil }
    guard let selected else { return NSNull() }
    return try remember(selected)
}
#endif
