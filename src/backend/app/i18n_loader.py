# i18n_loader.py - collect language files from all "lang" folders
# ------------------------------------------------------------------
# Searches:
#   backend/lang/<locale>.json                   (core translations, shipped)
#   backend/data/lang/<locale>.json              (custom / old installs, read first)
#   modules/backend/<module>/lang/<locale>.json  (per module)
#   modules/frontend/<module>/lang/<locale>.json (per module)
# A locale is determined by the file name: "de_DE", "en_US", "zb_ZB", ...
# Available languages = union of all file names found. The dropdown shows them.
#
# Merging per locale: core first, then modules (modules may override/extend core
# keys). "_label" (display name) is NOT treated as a translation key but kept
# separately.
#
# Display name of a locale: "_label" from a file (core first, then modules) ->
# otherwise the table (de_DE->Deutsch ...) -> otherwise the file name itself.
from __future__ import annotations

import json
import re
import threading

from app.paths import BACKEND_DIR, MODULES_DIR

# Core translations ship with the code in backend/lang. They used to live in
# backend/data/lang - but the self-updater never touches backend/data (database,
# configuration), so translation changes never reached updated installations:
# new code showed raw keys (client_logins …) and new phrases stayed English.
# backend/data/lang is still read FIRST (custom languages, old installs); the
# shipped files are read after it and win for the same key.
CORE_LANG_DIR = BACKEND_DIR / "lang"
LEGACY_LANG_DIR = BACKEND_DIR / "data" / "lang"
_LOCALE_RE = re.compile(r"^[a-zA-Z]{2,3}([_-][a-zA-Z0-9]{2,8})?$")

# Known display names (fallback when a file does not provide a "_label")
KNOWN_LABELS = {
    "de_DE": "Deutsch", "en_US": "English", "en_GB": "English (UK)",
    "fr_FR": "Français", "es_ES": "Español", "it_IT": "Italiano",
    "nl_NL": "Nederlands", "pl_PL": "Polski", "pt_PT": "Português",
    "pt_BR": "Português (BR)", "ru_RU": "Русский", "tr_TR": "Türkçe",
    "cs_CZ": "Čeština", "uk_UA": "Українська", "zh_CN": "中文",
    "ja_JP": "日本語", "ko_KR": "한국어",
}

_cache: dict = {"locales": None, "data": {}, "phrases": {}}   # data: locale -> merged dict (without _label)
_labels: dict = {}
_lock = threading.RLock()


def _lang_dirs() -> list:
    """All lang folders: core first, then modules (backend + frontend + node).

    Current layout is modules/<id>/{backend,frontend,node}/lang. The old layout
    modules/{backend,frontend,node}/<id>/lang is still read, so nothing is lost
    on installations that were not migrated yet. Before this fix only the old
    layout was searched - every module string (tk_*, ai_*, sso_* …) was missing
    and the dialogs showed the raw keys."""
    dirs = []
    seen = set()
    def _add(ld):
        try:
            key = ld.resolve()
        except OSError:
            key = ld
        if ld.is_dir() and key not in seen:
            seen.add(key)
            dirs.append(ld)
    _add(LEGACY_LANG_DIR)
    _add(CORE_LANG_DIR)
    if MODULES_DIR.is_dir():
        for mod in sorted(MODULES_DIR.iterdir()):
            if not mod.is_dir():
                continue
            for area in ("backend", "frontend", "node"):
                _add(mod / area / "lang")
    for area in ("backend", "frontend", "node"):           # old layout
        base = MODULES_DIR / area
        if not base.is_dir():
            continue
        for mod in sorted(base.iterdir()):
            _add(mod / "lang")
    return dirs


def _scan() -> None:
    """Read all language files and merge them per locale."""
    locales: dict[str, dict] = {}
    labels: dict[str, str] = {}
    for d in _lang_dirs():
        for f in sorted(d.glob("*.json")):
            loc = f.stem
            if not _LOCALE_RE.match(loc):
                continue
            try:
                raw = json.loads(f.read_text(encoding="utf-8"))
            except (OSError, ValueError) as e:
                print(f"[i18n] skipped (invalid): {f} - {e}")
                continue
            if not isinstance(raw, dict):
                continue
            label = raw.pop("_label", None)
            bucket = locales.setdefault(loc, {})
            bucket.update({k: v for k, v in raw.items() if isinstance(v, str)})
            if label and loc not in labels:        # first _label found wins (core first)
                labels[loc] = str(label)
    # Phrase dictionaries: lang/phrases/<locale>.json = {"English UI text": "translation"}.
    # They translate texts that are written directly in English in the source
    # (module apps, backend messages) - applied at runtime by frontend autotrans.js.
    # Placeholders {0}, {1} … stand for variable parts (numbers, names).
    phrases: dict[str, dict] = {}
    for d in _lang_dirs():
        pd = d / "phrases"
        if not pd.is_dir():
            continue
        for f in sorted(pd.glob("*.json")):
            if not _LOCALE_RE.match(f.stem):
                continue
            try:
                raw = json.loads(f.read_text(encoding="utf-8"))
            except (OSError, ValueError) as e:
                print(f"[i18n] skipped phrases (invalid): {f} - {e}")
                continue
            if isinstance(raw, dict):
                phrases.setdefault(f.stem, {}).update(
                    {k: v for k, v in raw.items() if isinstance(k, str) and isinstance(v, str) and v and not k.startswith("_")})
    for loc in locales:
        if loc not in labels:
            labels[loc] = KNOWN_LABELS.get(loc, loc)
    with _lock:
        _cache["locales"] = sorted(locales.keys())
        _cache["data"] = locales
        _cache["phrases"] = phrases
        _labels.clear()
        _labels.update(labels)


def _ensure() -> None:
    if _cache["locales"] is None:
        _scan()


def reload() -> None:
    _scan()


def available() -> list[dict]:
    """[{code, label}] of all languages found (for the dropdown)."""
    _ensure()
    return [{"code": c, "label": _labels.get(c, c)} for c in _cache["locales"]]


def strings(locale: str) -> dict:
    """All translations of a locale (merged, without _label)."""
    _ensure()
    return dict(_cache["data"].get(locale, {}))


def has(locale: str) -> bool:
    _ensure()
    return locale in (_cache["locales"] or [])


def phrases(locale: str) -> dict:
    """Phrase dictionary of a locale (English UI text -> translation)."""
    _ensure()
    return dict(_cache["phrases"].get(locale, {}))
