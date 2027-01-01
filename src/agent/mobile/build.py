#!/usr/bin/env python3
"""Builds the Android agent: python3 build.py   ->  release/ByteraAgent-<version>-android.apk

Needs (Debian/Ubuntu): apt install aapt openjdk-17-jdk-headless dalvik-exchange zipalign apksigner android-sdk-platform-23
The version is android:versionName in android/AndroidManifest.xml. Raise it for every release, otherwise
phones do not update. The package is signed with the same key as the Android client (src/client/android/signing);
Android only accepts an update with the same signature.
"""
import re
import shutil
import struct
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ANDROID = HERE / "android"
RELEASE = HERE / "release"
SIGNING = HERE.parents[1] / "client" / "android" / "signing"
JAR = Path("/usr/lib/android-sdk/platforms/android-23/android.jar")
# placeholder in the source (known to SDK 23) -> real attribute (SDK 24/29), as resource ids
ATTRS = {0x01010446: 0x01010599,        # maxRecents -> foregroundServiceType
         0x010104F0: 0x0101050D}        # supportsAssist -> canPerformGestures


def version() -> str:
    return re.search(r'android:versionName="([^"]+)"', (ANDROID / "AndroidManifest.xml").read_text(encoding="utf-8")).group(1)


def run(cmd, cwd):
    r = subprocess.run([str(c) for c in cmd], cwd=cwd, capture_output=True, text=True)
    if r.returncode != 0:
        raise SystemExit(f"{cmd[0]} failed:\n{r.stdout[-3000:]}\n{r.stderr[-3000:]}")


def patch_xml(data: bytes) -> bytes:
    """Replaces attribute ids in the resource map of a compiled XML file."""
    out, pos = bytearray(data), 8
    while pos + 8 <= len(out):
        kind, _head, size = struct.unpack_from("<HHI", out, pos)
        if kind == 0x0180:                                       # RES_XML_RESOURCE_MAP
            for o in range(pos + 8, pos + size, 4):
                old = struct.unpack_from("<I", out, o)[0]
                if old in ATTRS:
                    struct.pack_into("<I", out, o, ATTRS[old])
        pos += max(8, size)
    return bytes(out)


def build() -> Path:
    missing = [t for t in ("aapt", "javac", "dalvik-exchange", "zipalign", "apksigner") if not shutil.which(t)]
    if not JAR.exists():
        missing.append("android-sdk-platform-23")
    if missing:
        raise SystemExit("Missing: " + ", ".join(missing) + "\n" + __doc__)
    v = version()
    code = int("".join(f"{int(x):02d}" for x in (v.split(".") + ["0", "0"])[:3]))
    RELEASE.mkdir(exist_ok=True)
    out = RELEASE / f"ByteraAgent-{v}-android.apk"
    with tempfile.TemporaryDirectory() as td:
        t = Path(td)
        (t / "gen").mkdir()
        (t / "classes").mkdir()
        man = (ANDROID / "AndroidManifest.xml").read_text(encoding="utf-8")
        (t / "AndroidManifest.xml").write_text(man.replace('android:versionCode="1"', f'android:versionCode="{code}"'), encoding="utf-8")
        run(["aapt", "package", "-f", "-m", "-M", "AndroidManifest.xml", "-S", ANDROID / "res", "-I", JAR, "-J", "gen", "-F", "a.apk"], t)
        run(["javac", "-source", "8", "-target", "8", "-encoding", "UTF-8", "-nowarn", "-bootclasspath", JAR, "-d", "classes",
             *sorted((ANDROID / "src/net/bytera/rmmagent").glob("*.java"))], t)
        run(["dalvik-exchange", "--dex", "--min-sdk-version=23", "--output=classes.dex", "classes"], t)
        import zipfile
        with zipfile.ZipFile(t / "a.apk") as src, zipfile.ZipFile(t / "b.apk", "w") as dst:
            for i in src.infolist():
                data = src.read(i)
                if i.filename == "AndroidManifest.xml" or i.filename.startswith("res/xml/"):
                    data = patch_xml(data)
                dst.writestr(i.filename, data, i.compress_type)
            dst.write(t / "classes.dex", "classes.dex", zipfile.ZIP_DEFLATED)
        run(["zipalign", "-f", "4", "b.apk", "c.apk"], t)
        run(["apksigner", "sign", "--ks", SIGNING / "release.jks", "--ks-key-alias", "rmmclient",
             "--ks-pass", f"file:{SIGNING / 'keystore.pass'}", "--out", out, "c.apk"], t)
        run(["apksigner", "verify", out], t)
    for old in RELEASE.glob("ByteraAgent-*-android.apk*"):
        if old != out:
            old.unlink()
    return out


if __name__ == "__main__":
    print(build() if len(sys.argv) < 2 else version())
