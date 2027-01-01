// Refuse.swift - requests an iPhone cannot fulfil get an answer at once instead of running into a timeout.
import Foundation

enum Refuse {
    static let text = "Not available on iOS"

    /// -> (event, data) of the answer, nil = no answer expected
    static func answer(_ ev: String, _ d: [String: Any], id: String) -> (String, [String: Any])? {
        var r: [String: Any] = ["ok": false, "error": text]
        if ev == "registry" {
            r["id"] = id; r["rid"] = d["rid"]; r["op"] = d["op"]
            return ("registry-result", r)
        }
        guard let rid = d["requestId"] else { return nil }
        r["requestId"] = rid
        if ev == "exec" { r["stdout"] = ""; r["stderr"] = text; r["code"] = 1 }
        if ev.hasPrefix("patch-") || ["exec", "proc-kill", "fs-read", "alert-shot", "watchtower-test"].contains(ev) { return (ev + "-result", r) }
        switch ev {
        case "proc-list": return ("proc-result", r)
        case "fs-list": return ("fs-result", r)
        case "tempuser-create": return ("tempuser-result", r)
        default: return ("fs-op-result", r)
        }
    }
}
