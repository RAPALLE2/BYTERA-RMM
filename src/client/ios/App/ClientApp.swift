// ClientApp.swift - BYTERA RMM for iPhone and iPad: the dashboard as an app with a saved sign-in.
// Stored is only the device token (keychain), never the password. It can be revoked in the dashboard
// under Profile -> My devices.
import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ app: UIApplication, configurationForConnecting s: UISceneSession, options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        UISceneConfiguration(name: "Default", sessionRole: s.role)
    }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private let root = Root()

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let s = scene as? UIWindowScene else { return }
        let w = UIWindow(windowScene: s)
        w.rootViewController = root
        w.tintColor = Look.accent
        w.makeKeyAndVisible()
        window = w
        root.link = options.urlContexts.first?.url
        root.start()
    }

    func scene(_ scene: UIScene, openURLContexts c: Set<UIOpenURLContext>) {
        guard let u = c.first?.url else { return }
        root.link = u
        root.openLink()
    }

    func sceneWillEnterForeground(_ scene: UIScene) { root.refreshIfOld() }
}

/// Settings of the app. The server key is remembered from the first contact.
enum Store {
    static let d = UserDefaults.standard
    static var server: String { get { d.string(forKey: "server") ?? "" } set { d.set(newValue, forKey: "server") } }
    static func value(_ k: String) -> String { d.string(forKey: k) ?? "" }
    static func set(_ k: String, _ v: String) { d.set(v, forKey: k) }
    static var insecure: Bool { d.bool(forKey: "insecure") }

    /// API object for a server, with what is already known about it.
    static func api(_ server: String, insecure: Bool) throws -> Api {
        let s = try Api.normalize(server)
        let host = URLComponents(string: s)?.host ?? ""
        Net.shared.skipCheck(host, insecure)
        Net.shared.trust(host, pin: value("pin:" + s))
        let a = try Api(server: s, key: value("key:" + s), appVersion: appVersion()) { try await Net.shared.http($0, $1, headers: $2, body: $3) }
        a.learned = { k, p in
            set("key:" + s, k)
            set("pin:" + s, p)
            Net.shared.trust(host, pin: p)
        }
        return a
    }

    static func forget(_ server: String) { for k in ["key:", "pin:"] { d.removeObject(forKey: k + server) } }
}

/// Switches between sign-in and dashboard.
final class Root: UIViewController {
    var link: URL?
    private var api: Api?
    private var web: WebController?
    private var fresh = Date.distantPast
    private var current: UIViewController?

    override var childForStatusBarStyle: UIViewController? { current }

    private func swap(_ c: UIViewController) {
        current?.willMove(toParent: nil)
        current?.view.removeFromSuperview()
        current?.removeFromParent()
        addChild(c)
        c.view.frame = view.bounds
        c.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(c.view)
        c.didMove(toParent: self)
        current = c
        setNeedsStatusBarAppearanceUpdate()
    }

    func start() {
        view.backgroundColor = Look.bg
        guard !Store.server.isEmpty, !Keychain.get("device_token").isEmpty else { return login() }
        let p = WaitPage()
        swap(p)
        Task { await connect() }
    }

    func login(_ message: String = "") {
        web = nil
        let l = Login()
        l.message = message
        l.done = { [weak self] api in self?.dashboard(api) }
        swap(l)
    }

    private func connect() async {
        do {
            let a = try Store.api(Store.server, insecure: Store.insecure)
            try await a.session(Keychain.get("device_token"))
            dashboard(a)
        } catch let e as RmmError where e.status == 401 {
            Keychain.set("device_token", "")
            login(T("Please sign in again: ", "Bitte erneut anmelden: ") + e.text)
        } catch {
            let p = WaitPage()
            swap(p)
            p.failed(error.localizedDescription, retry: { [weak self] in self?.start() }, other: { [weak self] in self?.login() })
        }
    }

    private func dashboard(_ a: Api) {
        api = a
        fresh = Date()
        let w = WebController(api: a)
        w.leave = { [weak self] in self?.signOut() }
        web = w
        swap(UINavigationController(rootViewController: w))
        openLink()
    }

    /// bytera://... opens an area of the dashboard (resolved by the page itself).
    func openLink() {
        guard let u = link, let w = web else { return }
        link = nil
        w.go(u.absoluteString)
    }

    /// Sessions end after a while: exchange the device token again before that happens.
    func refreshIfOld() {
        guard let a = api, let w = web, Date().timeIntervalSince(fresh) > 6 * 3600 else { return }
        Task {
            do {
                try await a.session(Keychain.get("device_token"))
                fresh = Date()
                w.renew()
            } catch let e as RmmError where e.status == 401 {
                Keychain.set("device_token", "")
                login(T("Please sign in again: ", "Bitte erneut anmelden: ") + e.text)
            } catch { }                                  // no network right now: the next time
        }
    }

    private func signOut() {
        let a = api
        Task { try? await a?.request("DELETE", "/api/client/devices/" + Store.value("device_id")) }
        Keychain.set("device_token", "")
        api = nil
        login()
    }
}

final class WaitPage: Page {
    override func viewDidLoad() {
        super.viewDidLoad()
        show([Look.label("BYTERA RMM", .largeTitle), Look.label(T("Connecting ...", "Verbinde ..."), .body, Look.sub)])
    }

    func failed(_ text: String, retry: @escaping () -> Void, other: @escaping () -> Void) {
        loadViewIfNeeded()
        show([Look.label(T("No connection", "Keine Verbindung"), .largeTitle), Look.label(text, .body, Look.sub),
              Look.button(T("Try again", "Erneut versuchen"), main: true, retry), Look.button(T("Sign in differently", "Anders anmelden"), other)])
    }
}
