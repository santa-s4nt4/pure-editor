import UIKit
import WebKit

@main
final class WebViewSmoke: UIResponder, UIApplicationDelegate, WKNavigationDelegate, WKScriptMessageHandler {
    var window: UIWindow?
    private var finished = false

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        do {
            try Data().write(to: URL.documentsDirectory.appendingPathComponent("started"), options: .atomic)
            guard let origin = ProcessInfo.processInfo.environment["PURE_TEST_URL"],
                  let url = URL(string: origin), url.host == "127.0.0.1",
                  let fixture = Bundle.main.url(forResource: "fixture", withExtension: "js") else {
                finish("Missing loopback URL or fixture.js")
                return true
            }
            let source = try String(contentsOf: fixture, encoding: .utf8)
            let configuration = WKWebViewConfiguration()
            configuration.websiteDataStore = .nonPersistent()
            let controller = configuration.userContentController
            controller.add(self, name: "smoke")
            controller.addUserScript(WKUserScript(
                source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true
            ))

            let window = UIWindow(frame: UIScreen.main.bounds)
            let root = UIViewController()
            let webView = WKWebView(frame: window.bounds, configuration: configuration)
            webView.navigationDelegate = self
            root.view = webView
            window.rootViewController = root
            self.window = window
            window.makeKeyAndVisible()
            webView.load(URLRequest(url: url))
        } catch {
            finish("Cannot load fixture: \(error)")
        }
        return true
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, message.frameInfo.securityOrigin.host == "127.0.0.1" else { return }
        finish(message.body as? String ?? "Expected a string from the smoke test")
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        finish("Page did not load: \(error)")
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        finish("Navigation failed: \(error)")
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        finish("WebKit terminated the web content process")
    }

    private func finish(_ message: String) {
        guard !finished else { return }
        finished = true
        // Atomic replacement lets the host observe only a complete test result.
        let file = URL.documentsDirectory.appendingPathComponent("result.txt")
        do {
            try message.write(to: file, atomically: true, encoding: .utf8)
        } catch {
            NSLog("Cannot write smoke result: %@", String(describing: error))
        }
    }
}
