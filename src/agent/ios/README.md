# iPhone and iPad: agent

Reports model, system, battery, memory, storage, network and location to the RMM. The app is in `App/`; encryption,
connection, look and icon are shared with the client app and come from [`src/client/ios`](../../client/ios/README.md)
(`Core/`, `Assets.xcassets`).

## What an agent on iOS cannot do
Apple gives apps no access to the screen, files, processes, other apps or a shell. So there is **no remote screen, no
terminal and no file explorer** for iPhones. The app is only connected live while it is open, or permanently if the
user sets the location permission to "Always". Otherwise iOS wakes it from time to time. Managing devices (lock,
wipe, install apps) needs Apple's MDM.

## Build
GitHub → Actions → **Build Apple apps** → Run workflow. Or on a Mac: `brew install xcodegen && xcodegen generate` in this
folder, then open `ByteraAgent.xcodeproj`. The version is in `project.yml` (`MARKETING_VERSION`).

Signing and installing: see [`src/client/ios/README.md`](../../client/ios/README.md). A signed `ByteraAgent-…-ios.ipa` in
`release/` is offered by the invitation page.
