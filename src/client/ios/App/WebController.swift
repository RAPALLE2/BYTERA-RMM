// WebController.swift - the dashboard in a web view, plus a bridge "window.RMM" for things a web page cannot do on
// an iPhone: save files, open RDP/VNC/SSH apps, hand a VPN file to WireGuard.
// The bridge only answers the main page of the own server.
import UIKit
import WebKit

final class WebController: UIViewController, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, WKDownloadDelegate {
    private let api: Api
    var leave: (() -> Void)?
    private var web: WKWebView!
    private var files: [String: (url: URL, handle: FileHandle)] = [:]
    private var downloads: [ObjectIdentifier: URL] = [:]

    init(api: Api) { self.api = api; super.init(nibName: nil, bundle: nil) }
    required init?(coder: NSCoder) { nil }

    private static let bridge = """
    (function () {
      if (window.RMM) return;
      var post = function (m) { window.webkit.messageHandlers.rmm.postMessage(m); };
      var n = 0;
      window.RMM = {
        features: function () { return 0; },
        launch: function (t) { post({ k: "launch", t: String(t) }); },
        wgImport: function (t) { post({ k: "wg", t: String(t) }); },
        wgInstalled: function () { return true; },
        wgSet: function () { post({ k: "wgset" }); },
        fileBegin: function (name, mime) { var id = "f" + Date.now() + "-" + (++n); post({ k: "begin", id: id, name: String(name) }); return id; },
        fileChunk: function (id, b64) { post({ k: "chunk", id: id, d: b64 }); return true; },
        fileEnd: function (id) { post({ k: "end", id: id }); }
      };
    })();
    """

    override func viewDidLoad() {
        super.viewDidLoad()
        overrideUserInterfaceStyle = .dark
        view.backgroundColor = Look.bg
        title = "BYTERA RMM"
        let c = WKWebViewConfiguration()
        c.allowsInlineMediaPlayback = true
        c.mediaTypesRequiringUserActionForPlayback = []
        c.applicationNameForUserAgent = "ByteraClient/\(appVersion()) Mobile"
        c.userContentController.addUserScript(WKUserScript(source: WebController.bridge, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        c.userContentController.add(Weak(self), name: "rmm")
        web = WKWebView(frame: view.bounds, configuration: c)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.isOpaque = false
        web.backgroundColor = Look.bg
        web.allowsBackForwardNavigationGestures = true
        web.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(web)
        NSLayoutConstraint.activate([
            web.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            web.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            web.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor),
        ])
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: nil, image: UIImage(systemName: "ellipsis.circle"), primaryAction: nil, menu: UIMenu(title: api.server, children: [
            UIAction(title: "Dashboard", image: UIImage(systemName: "house")) { [weak self] _ in self?.open() },
            UIAction(title: T("Reload", "Neu laden"), image: UIImage(systemName: "arrow.clockwise")) { [weak self] _ in self?.web.reload() },
            UIAction(title: T("Sign out this device", "Dieses Gerät abmelden"), image: UIImage(systemName: "rectangle.portrait.and.arrow.right"), attributes: .destructive) { [weak self] _ in
                self?.ask(T("Sign out?", "Abmelden?"), T("The stored sign-in is removed from this device.", "Die gespeicherte Anmeldung wird von diesem Gerät entfernt."), T("Sign out", "Abmelden"), danger: true) {
                    WKWebsiteDataStore.default().removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast) { self?.leave?() }
                }
            },
        ]))
        open()
    }

    func open(solo: String = "", client: String = "") {
        loadViewIfNeeded()
        if let u = api.dashboard(solo: solo, client: client) { web.load(URLRequest(url: u)) }
    }

    /// Internal address bytera://...: the page jumps there itself (?go=).
    func go(_ link: String) {
        loadViewIfNeeded()
        guard link.lowercased().hasPrefix("bytera://"), let u = api.dashboard(), var c = URLComponents(url: u, resolvingAgainstBaseURL: false) else { return }
        c.queryItems = [URLQueryItem(name: "go", value: link)]
        if let x = c.url { web.load(URLRequest(url: x)) }
    }

    /// A fresh session for the open page.
    func renew() {
        guard isViewLoaded, let d = try? JSONSerialization.data(withJSONObject: [api.token]) else { return }
        web.evaluateJavaScript("localStorage.setItem('rmm_token', \(String(decoding: d, as: UTF8.self))[0])", completionHandler: nil)
    }

    private func own(_ u: URL?) -> Bool {
        guard let u, let s = URL(string: api.server) else { return false }
        let port = { (x: URL) in x.port ?? (x.scheme == "https" ? 443 : 80) }
        return u.scheme == s.scheme && u.host == s.host && port(u) == port(s)
    }

    private func own(_ o: WKSecurityOrigin) -> Bool {
        var c = URLComponents()
        c.scheme = o.protocol
        c.host = o.host
        if o.port != 0 { c.port = o.port }
        return own(c.url)
    }

    // ================================================================ bridge
    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
        guard m.frameInfo.isMainFrame, own(m.frameInfo.securityOrigin), let d = m.body as? [String: Any], let k = d["k"] as? String else { return }
        let id = d["id"] as? String ?? ""
        switch k {
        case "launch": launch(d["t"] as? String ?? "")
        case "wg": wireguard(d["t"] as? String ?? "")
        case "wgset": say("WireGuard", T("Please switch the tunnel on or off in the WireGuard app.", "Bitte den Tunnel in der WireGuard-App ein- oder ausschalten."))
        case "begin":
            guard let u = temp(d["name"] as? String ?? "download"), FileManager.default.createFile(atPath: u.path, contents: nil), let h = try? FileHandle(forWritingTo: u) else { return }
            files[id] = (u, h)
        case "chunk":
            if let f = files[id], let b = Data(base64Encoded: d["d"] as? String ?? "") { try? f.handle.write(contentsOf: b) }
        case "end":
            guard let f = files.removeValue(forKey: id) else { return }
            try? f.handle.close()
            share(f.url)
        default: break
        }
    }

    private func temp(_ name: String) -> URL? {
        let safe = name.components(separatedBy: CharacterSet(charactersIn: "/\\:\0")).last.flatMap { $0.isEmpty || $0.hasPrefix(".") ? nil : $0 } ?? "download"
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appendingPathComponent(safe)
    }

    /// "Save to Files", AirDrop, other apps ...
    private func share(_ u: URL) {
        let a = UIActivityViewController(activityItems: [u], applicationActivities: nil)
        a.popoverPresentationController?.sourceView = view
        a.popoverPresentationController?.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.maxY - 40, width: 1, height: 1)
        a.completionWithItemsHandler = { _, _, _, _ in try? FileManager.default.removeItem(at: u.deletingLastPathComponent()) }
        present(a, animated: true, completion: nil)
    }

    /// Redeem the start ticket of the dashboard (it belongs to the signed-in user) and open the matching app.
    private func launch(_ ticket: String) {
        Task {
            do {
                let t = ticket.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""
                guard let p = try await api.request("POST", "/api/client/launch/" + t, [:]) as? [String: Any] else { return }
                let proto = p["protocol"] as? String ?? ""
                if proto == "shell" { return open(solo: "terminal", client: p["client_id"] as? String ?? "") }
                if proto == "vpn" { return wireguard(p["vpn_tunnel"] as? String ?? "") }
                if p["host_mode"] as? String == "tunnel" { throw RmmError(T("\"Via RMM (tunnel)\" is not available on the iPhone. Please choose the RMM gateway or a VPN.", "\"Über RMM (Tunnel)\" gibt es auf dem iPhone nicht. Bitte das RMM-Gateway oder ein VPN wählen.")) }
                guard let r = try await api.request("POST", "/api/client/connect", p) as? [String: Any], let host = r["host"] as? String, let port = r["port"] as? Int else { throw RmmError("Unexpected answer") }
                let user = (r["user"] as? String ?? p["user"] as? String ?? "").addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""
                let h = host.contains(":") ? "[\(host)]" : host
                let s = proto == "rdp" ? "rdp://full%20address=s:\(h):\(port)" + (user.isEmpty ? "" : "&username=s:\(user)")
                    : "\(proto)://\(user.isEmpty ? "" : user + "@")\(h):\(port)"
                guard ["rdp", "vnc", "ssh"].contains(proto), let u = URL(string: s) else { throw RmmError("Unexpected answer") }
                if !(await UIApplication.shared.open(u, options: [:])) {
                    let app = proto == "rdp" ? "Windows App (Microsoft)" : proto == "vnc" ? "RealVNC Viewer / bVNC" : "Termius / Blink"
                    say(proto.uppercased(), T("No app for this is installed. Suggestion from the App Store: ", "Dafür ist keine App installiert. Vorschlag aus dem App Store: ") + "\(app)\n\n\(h):\(port)")
                }
            } catch { say(T("Remote access", "Fernzugriff"), error.localizedDescription) }
        }
    }

    private func wireguard(_ tunnel: String) {
        Task {
            do {
                let all = (try await api.request("GET", "/api/vpn/my") as? [String: Any])?["tunnels"] as? [[String: Any]] ?? []
                guard let t = all.first(where: { $0["tunnel"] as? String == tunnel }), let conf = t["conf"] as? String, let u = temp((t["iface"] as? String ?? "bytera") + ".conf")
                else { throw RmmError(T("The VPN tunnel was not found or has expired.", "Der VPN-Tunnel wurde nicht gefunden oder ist abgelaufen.")) }
                try Data(conf.utf8).write(to: u, options: .completeFileProtection)
                share(u)                                     // -> WireGuard
            } catch { say("VPN", error.localizedDescription) }
        }
    }

    // ================================================================ navigation
    func webView(_ w: WKWebView, decidePolicyFor a: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let u = a.request.url, a.targetFrame?.isMainFrame ?? true else { return decisionHandler(.allow) }
        if own(u) || ["about", "blob", "data"].contains(u.scheme ?? "") { return decisionHandler(a.shouldPerformDownload ? .download : .allow) }
        decisionHandler(.cancel)
        if a.navigationType == .linkActivated || a.targetFrame == nil { UIApplication.shared.open(u, options: [:], completionHandler: nil) }
    }

    func webView(_ w: WKWebView, decidePolicyFor r: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        let head = (r.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition") ?? ""
        decisionHandler(!r.canShowMIMEType || head.lowercased().hasPrefix("attachment") ? .download : .allow)
    }

    func webView(_ w: WKWebView, navigationAction: WKNavigationAction, didBecome d: WKDownload) { d.delegate = self }
    func webView(_ w: WKWebView, navigationResponse: WKNavigationResponse, didBecome d: WKDownload) { d.delegate = self }

    func download(_ d: WKDownload, decideDestinationUsing r: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let u = temp(suggestedFilename)
        downloads[ObjectIdentifier(d)] = u
        completionHandler(u)
    }

    func downloadDidFinish(_ d: WKDownload) { if let u = downloads.removeValue(forKey: ObjectIdentifier(d)) { share(u) } }
    func download(_ d: WKDownload, didFailWithError e: Error, resumeData: Data?) { downloads.removeValue(forKey: ObjectIdentifier(d)); say("Download", e.localizedDescription) }

    func webView(_ w: WKWebView, didReceive ch: URLAuthenticationChallenge, completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let r = Net.shared.check(ch)
        completionHandler(r.0, r.1)
    }

    func webView(_ w: WKWebView, didFailProvisionalNavigation n: WKNavigation!, withError e: Error) {
        let x = e as NSError
        if x.code == NSURLErrorCancelled || x.domain == "WebKitErrorDomain" { return }           // became a download or was replaced
        ask(T("No connection", "Keine Verbindung"), e.localizedDescription, T("Try again", "Erneut versuchen")) { [weak self] in self?.open() }
    }

    func webViewWebContentProcessDidTerminate(_ w: WKWebView) { open() }

    // ================================================================ dialogs of the page
    func webView(_ w: WKWebView, runJavaScriptAlertPanelWithMessage m: String, initiatedByFrame f: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let a = UIAlertController(title: nil, message: m, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        present(a, animated: true, completion: nil)
    }

    func webView(_ w: WKWebView, runJavaScriptConfirmPanelWithMessage m: String, initiatedByFrame f: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let a = UIAlertController(title: nil, message: m, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: T("Cancel", "Abbrechen"), style: .cancel) { _ in completionHandler(false) })
        a.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        present(a, animated: true, completion: nil)
    }

    func webView(_ w: WKWebView, runJavaScriptTextInputPanelWithPrompt m: String, defaultText t: String?, initiatedByFrame f: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        let a = UIAlertController(title: nil, message: m, preferredStyle: .alert)
        a.addTextField { $0.text = t }
        a.addAction(UIAlertAction(title: T("Cancel", "Abbrechen"), style: .cancel) { _ in completionHandler(nil) })
        a.addAction(UIAlertAction(title: "OK", style: .default) { [weak a] _ in completionHandler(a?.textFields?.first?.text ?? "") })
        present(a, animated: true, completion: nil)
    }

    func webView(_ w: WKWebView, requestMediaCapturePermissionFor o: WKSecurityOrigin, initiatedByFrame f: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(f.isMainFrame && own(o) ? .grant : .deny)                     // iOS itself asks the user
    }

    /// window.open: own pages in a window with a close button, everything else in Safari.
    func webView(_ w: WKWebView, createWebViewWith c: WKWebViewConfiguration, for a: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard let u = a.request.url, own(u) || u.absoluteString.isEmpty || u.scheme == "about" else {
            if let u = a.request.url { UIApplication.shared.open(u, options: [:], completionHandler: nil) }
            return nil
        }
        let p = UIViewController()
        let v = WKWebView(frame: .zero, configuration: c)
        v.navigationDelegate = self
        v.uiDelegate = self
        p.view = v
        p.navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .close, primaryAction: UIAction { [weak p] _ in p?.dismiss(animated: true, completion: nil) }, menu: nil)
        present(UINavigationController(rootViewController: p), animated: true, completion: nil)
        return v
    }

    func webViewDidClose(_ w: WKWebView) { if w !== web { presentedViewController?.dismiss(animated: true, completion: nil) } }
}

/// WKUserContentController keeps its handler forever; this breaks the cycle.
private final class Weak: NSObject, WKScriptMessageHandler {
    weak var to: WKScriptMessageHandler?
    init(_ t: WKScriptMessageHandler) { to = t }
    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) { to?.userContentController(c, didReceive: m) }
}
