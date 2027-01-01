// Look.swift - shared look of both apps (dark, like the dashboard) and small helpers.
#if canImport(UIKit)
import UIKit

/// Texts in English and German (language of the device).
func T(_ en: String, _ de: String) -> String { (Locale.preferredLanguages.first ?? "").hasPrefix("de") ? de : en }

@MainActor
enum Look {
    nonisolated static let bg = UIColor(red: 0.047, green: 0.078, blue: 0.125, alpha: 1)
    nonisolated static let card = UIColor(red: 0.078, green: 0.114, blue: 0.169, alpha: 1)
    nonisolated static let text = UIColor(red: 0.859, green: 0.894, blue: 0.941, alpha: 1)
    nonisolated static let sub = UIColor(red: 0.56, green: 0.64, blue: 0.74, alpha: 1)
    nonisolated static let accent = UIColor(red: 0.176, green: 0.831, blue: 0.749, alpha: 1)
    nonisolated static let warn = UIColor(red: 0.878, green: 0.686, blue: 0.408, alpha: 1)

    static func label(_ s: String, _ style: UIFont.TextStyle = .body, _ color: UIColor = text) -> UILabel {
        let l = UILabel()
        l.text = s
        l.font = .preferredFont(forTextStyle: style)
        l.adjustsFontForContentSizeCategory = true
        l.textColor = color
        l.numberOfLines = 0
        return l
    }

    static func button(_ s: String, main: Bool = false, danger: Bool = false, _ run: @escaping () -> Void) -> UIButton {
        var c = UIButton.Configuration.filled()
        c.title = s
        c.baseBackgroundColor = main ? accent : UIColor(red: 0.14, green: 0.19, blue: 0.26, alpha: 1)
        c.baseForegroundColor = main ? bg : danger ? .systemRed : text
        c.cornerStyle = .large
        c.contentInsets = NSDirectionalEdgeInsets(top: 13, leading: 16, bottom: 13, trailing: 16)
        return UIButton(configuration: c, primaryAction: UIAction { _ in run() })
    }

    static func field(_ hint: String, _ value: String = "", secret: Bool = false, keyboard: UIKeyboardType = .default) -> UITextField {
        let f = UITextField()
        f.text = value
        f.attributedPlaceholder = NSAttributedString(string: hint, attributes: [.foregroundColor: sub])
        f.textColor = text
        f.backgroundColor = card
        f.borderStyle = .roundedRect
        f.isSecureTextEntry = secret
        f.keyboardType = keyboard
        f.autocapitalizationType = .none
        f.autocorrectionType = .no
        f.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        return f
    }

    static func stack(_ views: [UIView], spacing: CGFloat = 10) -> UIStackView {
        let s = UIStackView(arrangedSubviews: views)
        s.axis = .vertical
        s.spacing = spacing
        return s
    }

    static func box(_ views: [UIView]) -> UIView {
        let s = stack(views)
        s.isLayoutMarginsRelativeArrangement = true
        s.directionalLayoutMargins = NSDirectionalEdgeInsets(top: 14, leading: 16, bottom: 16, trailing: 16)
        s.backgroundColor = card
        s.layer.cornerRadius = 12
        return s
    }
}

/// A scrolling page with one column.
class Page: UIViewController {
    let column = Look.stack([], spacing: 14)

    override func viewDidLoad() {
        super.viewDidLoad()
        overrideUserInterfaceStyle = .dark
        view.backgroundColor = Look.bg
        let scroll = UIScrollView()
        scroll.keyboardDismissMode = .interactive
        for v in [scroll, column] as [UIView] { v.translatesAutoresizingMaskIntoConstraints = false }
        view.addSubview(scroll)
        scroll.addSubview(column)
        let wide = column.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor, constant: -40)
        wide.priority = .defaultHigh
        NSLayoutConstraint.activate([
            scroll.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            scroll.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
            scroll.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            column.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: 20),
            column.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor, constant: -30),
            column.centerXAnchor.constraint(equalTo: scroll.frameLayoutGuide.centerXAnchor),
            column.widthAnchor.constraint(lessThanOrEqualToConstant: 520),
            wide,
        ])
    }

    func show(_ views: [UIView]) {
        for v in column.arrangedSubviews { v.removeFromSuperview() }
        for v in views { column.addArrangedSubview(v) }
    }
}

extension UIViewController {
    func say(_ title: String, _ text: String) {
        let a = UIAlertController(title: title, message: text, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "OK", style: .default, handler: nil))
        present(a, animated: true, completion: nil)
    }

    func ask(_ title: String, _ text: String, _ yes: String, danger: Bool = false, _ run: @escaping () -> Void) {
        let a = UIAlertController(title: title, message: text, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: T("Cancel", "Abbrechen"), style: .cancel, handler: nil))
        a.addAction(UIAlertAction(title: yes, style: danger ? .destructive : .default) { _ in run() })
        present(a, animated: true, completion: nil)
    }
}

func appVersion() -> String { Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "1.0.0" }

/// "iPhone17,1"
func machine() -> String {
    var u = utsname()
    uname(&u)
    return withUnsafeBytes(of: &u.machine) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
}
#endif
