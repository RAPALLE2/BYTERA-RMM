// swift-tools-version:5.9
// Only for the test: runs Core/ on Linux against a real server.
//   swift run --package-path src/client/ios tool agent <url> <agent token> <enrollment token>
//   swift run --package-path src/client/ios tool login <url> <user> <password>
// The apps themselves are built from project.yml (see README.md).
import PackageDescription

let package = Package(
    name: "tool",
    platforms: [.macOS(.v13)],
    dependencies: [.package(url: "https://github.com/apple/swift-crypto.git", from: "3.7.0")],
    targets: [
        .executableTarget(name: "tool", dependencies: [.product(name: "Crypto", package: "swift-crypto")],
                          path: ".", exclude: ["App", "Assets.xcassets", "README.md", "project.yml"], sources: ["Core", "tests"]),
    ])
