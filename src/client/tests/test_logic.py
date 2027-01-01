# Tests without UI: addresses, commands per platform, storage, API flow.
#   cd src/client && python -m pytest tests
# For the end-to-end test against a running backend:
#   RMM_TEST_SERVER=http://127.0.0.1:4000 RMM_TEST_USER=admin RMM_TEST_PASS=... python -m pytest tests
import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "desktop"))

from bytera_client import features  # noqa: E402
from bytera_client.api import Api, ApiError, normalize_server  # noqa: E402
from bytera_client.store import Store  # noqa: E402


def test_normalize_server():
    assert normalize_server("rmm.firma.de") == "https://rmm.firma.de"
    assert normalize_server("http://10.0.0.5:4000/") == "http://10.0.0.5:4000"
    with pytest.raises(ApiError):
        normalize_server("")
    with pytest.raises(ApiError):
        normalize_server("ftp://x")


def test_windows_unc():
    assert features.build_windows_unc("https://rmm.firma.de") == r"\\rmm.firma.de@SSL\dav"
    assert features.build_windows_unc("https://rmm.firma.de:8443") == r"\\rmm.firma.de@SSL@8443\dav"
    assert features.build_windows_unc("http://nas:4000") == r"\\nas@4000\dav"
    cmd = features.build_windows_mount("https://rmm.firma.de", "Z", "anna", "tok")
    assert cmd == ["net", "use", "Z:", r"\\rmm.firma.de@SSL\dav", "tok", "/user:anna", "/persistent:yes"]


def test_linux_uri():
    assert features.build_linux_uri("https://rmm.firma.de", "anna") == "davs://anna@rmm.firma.de/dav/"
    assert features.build_linux_uri("http://nas:4000", "a b") == "dav://a%20b@nas:4000/dav/"


def test_macos():
    s = features.build_mac_mount("https://rmm.firma.de", 'an"na', "to\\k")
    assert s == ('POSIX path of (mount volume "https://rmm.firma.de/dav/" as user name "an\\"na" with password "to\\\\k")\n')
    script = features.build_mac_ssh_script(features.build_ssh_command("h; rm -rf x", 22, "root"))
    assert script.endswith("exec ssh -p 22 'root@h; rm -rf x'\n")


def test_macos_files(tmp_path, monkeypatch):
    """Autostart, data folder and browser on a Mac (paths only, runs everywhere)."""
    import plistlib
    from bytera_client import autostart, store
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.setenv("HOME", str(tmp_path))
    assert store.default_data_dir() == tmp_path / "Library/Application Support/ByteraClient"
    assert not autostart.is_enabled()
    autostart.set_enabled(True)
    p = plistlib.loads((tmp_path / "Library/LaunchAgents/net.bytera.rmmclient.plist").read_bytes())
    assert p["RunAtLoad"] and p["ProgramArguments"][-1] == "--minimized" and autostart.is_enabled()
    autostart.set_enabled(False)
    assert not autostart.is_enabled()


def test_drive_letter():
    assert features.free_drive_letter(set()) == "Z"
    assert features.free_drive_letter({"Z", "Y"}) == "X"


def test_rdp_and_android_uris():
    rdp = features.build_rdp_file("rmm.firma.de", 55001)
    assert "full address:s:rmm.firma.de:55001" in rdp and rdp.endswith("\r\n")
    assert features.android_screen_uri("vnc", "h", 5) == "vnc://h:5"
    assert features.android_screen_uri("rdp", "h", 5).startswith("rdp://full%20address=s:h:5")
    assert features.linux_screen_candidates("rdp", "h", 9)[0][1] == "/v:h:9"


def test_store_token_file(tmp_path, monkeypatch):
    monkeypatch.setattr(Store, "_keyring", staticmethod(lambda: None))   # without a keyring -> file
    st = Store(tmp_path)
    st.set(server="https://x", username="anna")
    assert st.save_token("abc.def") == "file"
    assert Store(tmp_path).load_token() == "abc.def"
    if os.name != "nt":
        assert oct(st._token_file().stat().st_mode & 0o777) == "0o600"
    st.clear_token()
    assert st.load_token() == ""


def test_dashboard_url():
    from bytera_client import __version__
    a = Api("https://rmm.firma.de", token="T.O.K")
    assert a.dashboard_url() == f"https://rmm.firma.de/#client-token=T.O.K&client-app={__version__}"
    assert a.dashboard_url("terminal", "c1") == \
        f"https://rmm.firma.de/?solo=terminal&client=c1#client-token=T.O.K&client-app={__version__}"


def test_launch_link_and_ssh():
    from bytera_client import features, launcher
    assert launcher.parse("bytera-rmm://launch?s=https%3A%2F%2Frmm.firma.de&t=abc") == ("https://rmm.firma.de", "abc")
    for bad in ("bytera-rmm://evil?s=x&t=y", "https://rmm.firma.de", "bytera-rmm://launch?s=x"):
        with pytest.raises(ValueError):
            launcher.parse(bad)
    assert features.build_ssh_command("127.0.0.1", 4022, "root", "rmm-ssh-a.firma.de") == \
        ["ssh", "-p", "4022", "-o", "HostKeyAlias=rmm-ssh-a.firma.de", "root@127.0.0.1"]


@pytest.mark.skipif(not os.environ.get("RMM_TEST_SERVER"), reason="no test backend given")
def test_end_to_end(tmp_path):
    srv = os.environ["RMM_TEST_SERVER"]
    api = Api(srv)
    api.login(os.environ["RMM_TEST_USER"], os.environ["RMM_TEST_PASS"])
    reg = api.register_device("Pytest device")
    token = reg["device_token"]
    api2 = Api(srv)
    api2.session(token)
    assert api2.config()["server"]
    devs = api2.devices()
    me = [d for d in devs if d["id"] == reg["device"]["id"]][0]
    assert me["current"] is True
    api2.remove_device(reg["device"]["id"])
    with pytest.raises(ApiError) as e:
        Api(srv).session(token)
    assert e.value.status == 401


def test_browser_command(tmp_path):
    from bytera_client import browser
    cmd = browser.build_command(("/usr/bin/chromium", "chromium"), "https://x/#client-token=T", tmp_path)
    assert cmd[1] == "--app=https://x/#client-token=T" and f"--user-data-dir={tmp_path}" in cmd
    assert browser.build_command(("/usr/bin/firefox", "firefox"), "https://x/", tmp_path) == ["/usr/bin/firefox", "--new-window", "https://x/"]


def test_packages_built():
    """The shipped packages must cover all formats (build_installers.py)."""
    rel = Path(__file__).resolve().parents[1] / "release"
    names = " ".join(p.name for p in rel.iterdir()) if rel.is_dir() else ""
    for ext in (".exe", ".msi", ".zip", ".deb", ".tar.gz", ".tar", ".apk"):
        assert ext in names, f"{ext} missing in release/"
