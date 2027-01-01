# iPhone and iPad: client app

| App | Folder | What it does |
|---|---|---|
| **BYTERA RMM** (client) | `App/` | The dashboard as an app: sign-in is kept (keychain), saving files, opening RDP/VNC/SSH apps, VPN file to WireGuard |
| **BYTERA Agent** | [`src/agent/ios`](../../agent/ios/README.md) | Reports model, system, battery, memory, storage, network and location to the RMM |
| shared by both | `Core/`, `Assets.xcassets` | Encryption, connection, look, icon |

## Build
GitHub → Actions → **Build Apple apps** → Run workflow. Or on a Mac: `brew install xcodegen && xcodegen generate` in this
folder, then open `ByteraClient.xcodeproj`. The version is in `project.yml` (`MARKETING_VERSION`); it is set together with the other clients (`build_installers.py --set-version`).

## Install
iOS only installs signed apps. Two ways:

* **With an Apple Developer account:** store these repository secrets, the workflow then signs:
  `IOS_CERT_P12` (distribution certificate as .p12, base64), `IOS_CERT_PASSWORD`,
  `IOS_PROFILE_CLIENT` and `IOS_PROFILE_AGENT` (provisioning profiles for `net.bytera.rmmclient` and
  `net.bytera.rmmagent`, base64; type "Ad Hoc" with the device IDs, or "In-House"). Put the finished
  `ByteraAgent-…-ios.ipa` into `src/agent/ios/release/`: the invitation page then installs it directly
  (the server needs https with a valid certificate).
* **Without:** the workflow builds `…-unsigned-ios.ipa`. Tools such as Sideloadly or AltStore sign it with
  your own Apple ID; it then runs for 7 days at a time.

## Test
`swift run --package-path src/client/ios tool agent <url> <agent token> <enrollment token>` connects the shared part on Linux
to a real server (see `Package.swift`).
