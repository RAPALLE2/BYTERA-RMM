# Agents for phones and tablets

* `android/`: agent for Android 6 and newer. Build: `python3 src/agent/mobile/build.py` → `release/ByteraAgent-<version>-android.apk`
  (tools: see the top of `build.py`). Raise `android:versionName` in the manifest for every release; the agents then update themselves
  from the dashboard. Signed with the key of the Android client.
* iOS: source in [`src/agent/ios`](../ios/README.md). Put a signed `ByteraAgent-<version>-ios.ipa` into `src/agent/ios/release/` (or into
  `src/backend/storage/dist/agent-mobile/` on the server).
* `tests/LinkTest.java`: connects the pure Java part to a server on a normal computer.

The server offers the packages on the invitation page and under "Add client". The QR code opens that page on the phone.

## What the Android agent can do
Model, system, battery, memory, storage, network, location · files (with permission) · commands and a simple terminal with the rights
of the app · remote screen · remote control · update.

Limits set by Android: the person at the device has to confirm **every** remote screen session; remote control needs the
accessibility service, which the user switches on once; the processor load of the whole device and other apps' processes are not visible.
