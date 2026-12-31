# notes_merge.py (module "collab", feature "notepad")
# ----------------------------------------------------
# Several people write in the same note at the same time. Nothing is locked: whoever saves
# sends the state they started from ("base"). If somebody else has saved meanwhile, both
# changes are merged (three-way merge: first line by line, inside a line word by word).
# Only if both changed the very same words, both variants stay in the text - nothing is
# ever thrown away silently.

from __future__ import annotations

import hashlib
import re
import threading
import time
from collections import OrderedDict
from difflib import SequenceMatcher

_TOKEN = re.compile(r"<[^>]*>|\w+|\s+|[^\w\s]")


def rev(text: str) -> str:
    return hashlib.sha1(text.encode("utf-8", "surrogatepass")).hexdigest()[:16]


def _changes(base: list, new: list) -> list[tuple[int, int, list]]:
    sm = SequenceMatcher(None, base, new, autojunk=False)
    return [(a1, a2, new[b1:b2]) for tag, a1, a2, b1, b2 in sm.get_opcodes() if tag != "equal"]


def _merge(base: list, mine: list, theirs: list, conflict) -> list:
    a, b = _changes(base, mine), _changes(base, theirs)
    out: list = []
    pos = i = j = 0
    while i < len(a) or j < len(b):
        # Next group of changes that touch each other.
        lo = min(a[i][0] if i < len(a) else 1 << 60, b[j][0] if j < len(b) else 1 << 60)
        hi, ga, gb = lo, [], []
        grown = True
        while grown:
            grown = False
            if i < len(a) and (a[i][0] < hi or a[i][0] == lo):
                ga.append(a[i]); hi = max(hi, a[i][1]); i += 1; grown = True
            if j < len(b) and (b[j][0] < hi or b[j][0] == lo):
                gb.append(b[j]); hi = max(hi, b[j][1]); j += 1; grown = True
        out += base[pos:lo]

        def side(group):
            res, p = [], lo
            for s, e, new in group:
                res += base[p:s] + new
                p = e
            return res + base[p:hi]
        ma, mb = side(ga), side(gb)
        if not gb or ma == mb:
            out += ma
        elif not ga:
            out += mb
        else:
            out += conflict(base[lo:hi], ma, mb)
        pos = hi
    return out + base[pos:]


def merge(base: str, mine: str, theirs: str) -> str:
    if mine == theirs or base == theirs:
        return mine
    if base == mine:
        return theirs

    def words(b, m, t):
        # Same number of lines on all sides: compare line by line, inside word by word.
        if len(b) == len(m) == len(t):
            res = []
            for lb, lm, lt in zip(b, m, t):
                if lm == lb or lm == lt:
                    res.append(lt)
                elif lt == lb:
                    res.append(lm)
                else:
                    bad = []
                    r = _merge(_TOKEN.findall(lb), _TOKEN.findall(lm), _TOKEN.findall(lt),
                               # both inserted at the same place: keep both one after the other
                               lambda x, y, z: z + y if not x else (bad.append(1) or y))
                    res += [lt, lm] if bad else ["".join(r)]
            return res
        return t + [x for x in m if x not in t]
    return "\n".join(_merge(base.split("\n"), mine.split("\n"), theirs.split("\n"), words))


# ------------------------------------------------------------------ known states
# The last states of all open notes (memory only). If one is missing (backend restarted),
# the browser sends its base text along again.
_states: "OrderedDict[str, str]" = OrderedDict()
_lock = threading.RLock()


def remember(text: str) -> str:
    r = rev(text)
    with _lock:
        _states[r] = text
        _states.move_to_end(r)
        while len(_states) > 300:
            _states.popitem(last=False)
    return r


def recall(r: str | None) -> str | None:
    with _lock:
        return _states.get(r or "")


# ------------------------------------------------------------------ who is in the note?
_here: dict[str, dict[str, tuple[str, float]]] = {}


def present(key: str, user: dict) -> list[str]:
    """Report "I have this note open" and get the names of the others."""
    now = time.time()
    with _lock:
        room = _here.setdefault(key, {})
        room[user["id"]] = (user.get("display_name") or user["username"], now)
        for uid in [u for u, (_, ts) in room.items() if now - ts > 12]:
            del room[uid]
        for k in [k for k, v in _here.items() if not v]:
            del _here[k]
        return sorted(n for u, (n, _) in room.items() if u != user["id"])
