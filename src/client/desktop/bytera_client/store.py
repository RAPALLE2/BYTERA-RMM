# store.py - settings and stored login ("save login")
# -----------------------------------------------------------------------
# Settings (server, user name, TLS check, drive) -> settings.json
# im Datenordner (Windows: %APPDATA%\ByteraClient, Linux: ~/.config/bytera-client).
# The DEVICE TOKEN is stored in the system's secure storage if possible
# (secrets_store.py: Windows credentials or the Linux keyring).
# Without a keyring the token is stored in device.token (mode 0600).
# A password is NEVER stored.

from __future__ import annotations

import json
import os
from pathlib import Path

SERVICE = "BYTERA RMM Client"


class Store:
    def __init__(self, data_dir: Path | str):
        self.dir = Path(data_dir)
        self.dir.mkdir(parents=True, exist_ok=True)
        self.file = self.dir / "settings.json"
        self.settings = self._load()

    # ------------------------------------------------------------- settings
    def _load(self) -> dict:
        try:
            d = json.loads(self.file.read_text(encoding="utf-8"))
            return d if isinstance(d, dict) else {}
        except Exception:
            return {}

    def get(self, key: str, default=None):
        return self.settings.get(key, default)

    def reload(self) -> None:
        """Read again (another app process - e.g. the link starter - may have changed it)."""
        fresh = self._load()
        if fresh:
            self.settings = fresh

    def set(self, **kw) -> None:
        self.settings.update(kw)
        tmp = self.file.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.settings, indent=1), encoding="utf-8")
        tmp.replace(self.file)

    # ------------------------------------------------------------- Geraetetoken
    def _account(self) -> str:
        return f"{self.get('server', '')}|{self.get('username', '')}"

    @staticmethod
    def _keyring():
        from . import secrets_store
        return secrets_store if secrets_store.available() else None

    def save_token(self, token: str) -> str:
        """-> 'keyring' or 'file' (where the token ended up)."""
        kr = self._keyring()
        if kr and kr.set_secret(self._account(), token):
            self._token_file().unlink(missing_ok=True)
            return "keyring"
        f = self._token_file()
        f.write_text(token, encoding="utf-8")
        try:
            os.chmod(f, 0o600)
        except OSError:
            pass
        return "file"

    def load_token(self) -> str:
        kr = self._keyring()
        if kr:
            tok = kr.get_secret(self._account())
            if tok:
                return tok
        try:
            return self._token_file().read_text(encoding="utf-8").strip()
        except Exception:
            return ""

    def clear_token(self) -> None:
        kr = self._keyring()
        if kr:
            kr.delete_secret(self._account())
        self._token_file().unlink(missing_ok=True)
        self.set(device_id="")

    def _token_file(self) -> Path:
        return self.dir / "device.token"


def default_data_dir() -> Path:
    if os.name == "nt":
        base = Path(os.environ.get("APPDATA") or Path.home())
        new, old = base / "ByteraClient", base / "RapalleClient"
    else:
        base = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
        new, old = base / "bytera-client", base / "rapalle-client"
    migrate_legacy_dir(old, new)
    return new


def migrate_legacy_dir(old: Path, new: Path) -> None:
    """Rename RAPALLE.net -> BYTERA: take over the data folder of the old app.
    Missing files move into the new folder (existing ones stay), settings.json
    is merged (new values win - e.g. the server address preset by the
    installer), then the old folder is removed."""
    if not old.is_dir():
        return
    import shutil
    try:
        new.mkdir(parents=True, exist_ok=True)
        for src in old.rglob("*"):
            dst = new / src.relative_to(old)
            if src.is_dir():
                dst.mkdir(parents=True, exist_ok=True)
            elif src.name == "settings.json" and dst.exists() and src.parent == old:
                try:
                    merged = {**json.loads(src.read_text(encoding="utf-8")),
                              **json.loads(dst.read_text(encoding="utf-8"))}
                    dst.write_text(json.dumps(merged, indent=2, ensure_ascii=False), encoding="utf-8")
                except Exception:
                    pass
            elif not dst.exists():
                shutil.copy2(src, dst)
        shutil.rmtree(old, ignore_errors=True)
    except Exception:
        pass
