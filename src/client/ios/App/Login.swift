// Login.swift - sign in once; afterwards the app uses its own device token.
import UIKit

final class Login: Page {
    var message = ""
    var done: ((Api) -> Void)?
    private let server = Look.field("https://rmm.company.com", Store.server, keyboard: .URL)
    private let user = Look.field(T("Username", "Benutzername"), Store.value("username"))
    private let pass = Look.field(T("Password", "Passwort"), secret: true)
    private let code = Look.field(T("One-time code (2FA)", "Einmalcode (2FA)"), keyboard: .numberPad)
    private let device = Look.field(T("Name of this device", "Name dieses Geräts"), Store.value("device_name").isEmpty ? UIDevice.current.name : Store.value("device_name"))
    private let insecure = UISwitch()
    private let info = Look.label("", .footnote, Look.sub)
    private var realm = "local"
    private var realmButton = UIButton()
    private var go = UIButton()

    override func viewDidLoad() {
        super.viewDidLoad()
        user.textContentType = .username
        pass.textContentType = .password
        code.textContentType = .oneTimeCode
        code.isHidden = true
        insecure.isOn = Store.insecure
        insecure.onTintColor = Look.accent
        info.text = message
        var c = UIButton.Configuration.gray()
        c.baseForegroundColor = Look.text
        realmButton = UIButton(configuration: c)
        realmButton.showsMenuAsPrimaryAction = true
        realmButton.isHidden = true
        go = Look.button(T("Sign in", "Anmelden"), main: true) { [weak self] in self?.signIn() }
        let row = UIStackView(arrangedSubviews: [Look.label(T("Do not verify certificate (self-signed)", "Zertifikat nicht prüfen (selbstsigniert)"), .footnote, Look.sub), insecure])
        row.spacing = 12
        row.alignment = .center
        show([Look.label("BYTERA RMM", .largeTitle),
              Look.label(T("Sign in once - the sign-in is then kept on this device.", "Einmal anmelden - die Anmeldung bleibt auf diesem Gerät gespeichert."), .subheadline, Look.sub),
              server, user, pass, realmButton, code, device, row, go, info,
              Look.button(T("Forget server key", "Server-Schlüssel vergessen")) { [weak self] in self?.forget() }])
        server.addAction(UIAction { [weak self] _ in self?.loadRealms() }, for: .editingDidEnd)
        if !Store.server.isEmpty { loadRealms() }
    }

    private func api() throws -> Api { try Store.api(server.text ?? "", insecure: insecure.isOn) }

    private func loadRealms() {
        guard let a = try? api() else { return }
        Task {
            let list = [("local", T("Local account", "Lokales Konto"))] + (await a.realms()).map { ($0.id, $0.name) }
            realmButton.isHidden = list.count < 2
            pick("local", list)
        }
    }

    private func pick(_ id: String, _ list: [(String, String)]) {
        realm = id
        realmButton.setTitle(T("Sign in via: ", "Anmelden über: ") + (list.first { $0.0 == id }?.1 ?? id), for: .normal)
        realmButton.menu = UIMenu(title: "", children: list.map { r in
            UIAction(title: r.1, state: r.0 == id ? .on : .off) { [weak self] _ in self?.pick(r.0, list) }
        })
    }

    private func forget() {
        guard let s = try? Api.normalize(server.text ?? "") else { return }
        ask(T("Forget the key of this server?", "Schlüssel dieses Servers vergessen?"),
            T("Only do this if the server was reinstalled. The app then accepts the key the server presents next.",
              "Nur nötig, wenn der Server neu installiert wurde. Die App nimmt dann den Schlüssel an, den der Server als Nächstes vorlegt."),
            T("Forget", "Vergessen"), danger: true) { Store.forget(s) }
    }

    private func signIn() {
        view.endEditing(true)
        go.isEnabled = false
        info.textColor = Look.sub
        info.text = T("Signing in ...", "Melde an ...")
        let name = (device.text ?? "").isEmpty ? UIDevice.current.name : device.text!
        let u = (user.text ?? "").trimmingCharacters(in: .whitespaces)
        Task {
            defer { go.isEnabled = true }
            do {
                let a = try api()
                let token = try await a.signIn(user: u, password: pass.text ?? "", realm: realm, code: code.text ?? "", device: name,
                                               os: "\(UIDevice.current.systemName) \(UIDevice.current.systemVersion) (\(machine()))")
                Store.server = a.server
                Store.set("username", u)
                Store.set("device_name", name)
                Store.set("device_id", a.deviceId)
                Store.d.set(insecure.isOn, forKey: "insecure")
                Keychain.set("device_token", token)
                done?(a)
            } catch let e as RmmError where e.text == "2fa_required" {
                code.isHidden = false
                code.becomeFirstResponder()
                info.text = T("Please enter the one-time code from the authenticator app.", "Bitte den Einmalcode aus der Authenticator-App eingeben.")
            } catch {
                info.textColor = .systemRed
                info.text = error.localizedDescription
            }
        }
    }
}
