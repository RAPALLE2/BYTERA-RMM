// AgentApp.swift - BYTERA RMM Agent for iPhone and iPad.
// iOS gives an app no access to other apps, files, the screen or a shell. The agent therefore reports
// model, system, battery, memory, storage, network and location - live while the app is open (or while the
// user allows the location in the background), otherwise from time to time when iOS wakes it up.
import BackgroundTasks
import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    nonisolated static let task = "net.bytera.rmmagent.refresh"

    func application(_ app: UIApplication, didFinishLaunchingWithOptions o: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: AppDelegate.task, using: .main) { t in
            AppDelegate.plan()
            let work = Task { @MainActor in
                await Agent.shared.report()
                t.setTaskCompleted(success: Agent.shared.state == "connected")
            }
            t.expirationHandler = { work.cancel(); t.setTaskCompleted(success: false) }
        }
        Agent.shared.start()
        return true
    }

    func application(_ app: UIApplication, configurationForConnecting s: UISceneSession, options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        UISceneConfiguration(name: "Default", sessionRole: s.role)
    }

    /// iOS decides when this really runs (depends on how often the app is used).
    nonisolated static func plan() {
        let r = BGAppRefreshTaskRequest(identifier: task)
        r.earliestBeginDate = Date().addingTimeInterval(15 * 60)
        try? BGTaskScheduler.shared.submit(r)
    }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private let page = StatusPage()

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let s = scene as? UIWindowScene else { return }
        let w = UIWindow(windowScene: s)
        w.rootViewController = page
        w.tintColor = Look.accent
        w.makeKeyAndVisible()
        window = w
        if let u = options.urlContexts.first?.url { page.link(u) }
    }

    func scene(_ scene: UIScene, openURLContexts c: Set<UIOpenURLContext>) { if let u = c.first?.url { page.link(u) } }
    func sceneWillEnterForeground(_ scene: UIScene) { Agent.shared.wake() }
    func sceneDidEnterBackground(_ scene: UIScene) { Agent.shared.sleep(); AppDelegate.plan() }
}

/// State of the device, permissions, connect and disconnect.
final class StatusPage: Page {
    override func viewDidLoad() {
        super.viewDidLoad()
        Agent.shared.changed = { [weak self] in self?.draw() }
        draw()
    }

    private func draw() {
        let head = Look.label("BYTERA RMM Agent", .title1)
        let a = Agent.shared
        guard a.enrolled else {
            let f = Look.field("https://rmm.example.com/enroll/...", keyboard: .URL)
            return show([head, Look.box([
                Look.label(T("Connect this device", "Dieses Gerät verbinden"), .headline),
                Look.label(T("Open the invitation link from your administrator on this device and tap \"Connect this device\" there. Or paste the link here:",
                             "Öffne den Einladungslink deines Administrators auf diesem Gerät und tippe dort auf \"Dieses Gerät verbinden\". Oder füge den Link hier ein:"), .subheadline, Look.sub),
                f, Look.button(T("Continue", "Weiter"), main: true) { [weak self] in self?.enroll(f.text ?? "") }])])
        }
        let on = a.state == "connected"
        var state: [UIView] = [
            Look.label(on ? T("Connected", "Verbunden") : a.state == "waiting" ? T("Connecting ...", "Verbinde ...") : T("Not connected", "Nicht verbunden"), .headline, on ? Look.accent : Look.warn),
            Look.label("Server: \(a.get("url"))\n" + T("This device: ", "Dieses Gerät: ") + "\(a.name) · Version \(appVersion())", .subheadline, Look.sub)]
        if !on && !a.detail.isEmpty { state.append(Look.label(a.detail, .footnote, Look.warn)) }
        let loc = a.locationState
        show([head, Look.box(state), Look.box([
            Look.label(T("Location", "Standort"), .headline),
            Look.label(loc == .always ? T("Allowed, also in the background: the device stays connected all the time. iOS shows this with a blue mark; it uses more battery.",
                                          "Erlaubt, auch im Hintergrund: Das Gerät bleibt dauerhaft verbunden. iOS zeigt das mit einer blauen Markierung; es braucht mehr Akku.")
                       : loc == .open ? T("Allowed while the app is open.", "Erlaubt, solange die App geöffnet ist.")
                       : T("Optional: position on the map in the dashboard. With \"Always\" the device also stays connected while the app is closed.",
                           "Freiwillig: Position auf der Karte im Dashboard. Mit \"Immer\" bleibt das Gerät auch bei geschlossener App verbunden."), .subheadline, Look.sub),
            Look.button(loc == .none ? T("Allow location", "Standort erlauben") : T("Change in the settings", "In den Einstellungen ändern")) { a.askLocation() }]),
            Look.button(T("Connect again", "Neu verbinden")) { a.wake() },
            Look.button(T("Show log", "Protokoll anzeigen")) { [weak self] in self?.say(T("Log", "Protokoll"), a.lines.suffix(40).joined(separator: "\n")) },
            Look.button(T("Disconnect this device", "Dieses Gerät trennen"), danger: true) { [weak self] in
                self?.ask(T("Disconnect?", "Trennen?"), T("The administrator can no longer see this device.", "Der Administrator sieht dieses Gerät dann nicht mehr."), T("Disconnect", "Trennen"), danger: true) { a.forget() }
            }])
    }

    // ================================================================ connect
    /// bytera-agent://enroll?u=<server address>&t=<token>
    func link(_ u: URL) {
        let q = URLComponents(url: u, resolvingAgainstBaseURL: false)?.queryItems ?? []
        guard u.scheme == "bytera-agent", let b = q.first(where: { $0.name == "u" })?.value, let t = q.first(where: { $0.name == "t" })?.value else { return }
        enroll(Link.base(b) + "/enroll/" + t)
    }

    private func enroll(_ s: String) {
        var x = s.trimmingCharacters(in: .whitespacesAndNewlines)
        if !x.contains("://") { x = "https://" + x }
        let parts = x.components(separatedBy: "/enroll/")
        let token = parts.count == 2 ? String(parts[1].prefix { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }) : ""
        guard token.count >= 8, let host = URLComponents(string: parts[0])?.host, !host.isEmpty else {
            return say("", T("This is not an invitation link. It looks like https://server/enroll/...", "Das ist kein Einladungslink. Er sieht so aus: https://server/enroll/..."))
        }
        Task {
            do {
                let (code, d) = try await Net.shared.http("GET", "\(parts[0])/enroll/\(token)/mobile.json")
                let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any]
                guard code == 200, let o, let url = o["url"] as? String else { throw RmmError(o?["detail"] as? String ?? "HTTP \(code)") }
                confirm(o, url)
            } catch { say(T("Not possible", "Nicht möglich"), error.localizedDescription) }
        }
    }

    private func confirm(_ o: [String: Any], _ url: String) {
        let a = Agent.shared
        ask(T("Connect this device?", "Dieses Gerät verbinden?"),
            (a.enrolled && a.get("url") != url ? T("The connection to the previous server ends.\n\n", "Die Verbindung zum bisherigen Server endet.\n\n") : "")
                + T("Server: \(url)\n\nThe administrator of this server then sees model, system, battery, storage and network data, and the location only if you allow it. Only continue if you know the administrator.",
                    "Server: \(url)\n\nDer Administrator dieses Servers sieht dann Modell, System, Akku, Speicher und Netzwerkdaten, den Standort nur, wenn du ihn erlaubst. Fahre nur fort, wenn du den Administrator kennst."),
            T("Connect", "Verbinden")) { a.enroll(o, url) }
    }
}
