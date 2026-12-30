"""
dltickets.py - short-lived download tickets for agents (Core)
=============================================================

Agents download files over plain HTTP(S) (node package, software installers,
virtual-display driver ...). These routes used to accept ONLY the shared
AGENT_TOKEN. Since agents authenticate with their own rotating key
(app/agentkeys.py) and fresh installations get a random AGENT_TOKEN, an agent
whose stored token differs from the backend's got "HTTP 403: Forbidden" -
although it was connected and allowed to do the job.

Now the backend puts a one-off ticket into the download PATH it sends to the
connected agent (".../package?dl=<ticket>"). Every agent version simply fetches
the path it got, so this works without an agent update. A ticket is bound to
one path prefix, valid for 15 minutes and only for the client it was made for.
"""

import secrets
import time

TTL = 15 * 60
_tickets: dict[str, tuple[str, str, float]] = {}     # ticket -> (client_id, path prefix, expires)


def issue(client_id: str, path_prefix: str, ttl: int = TTL) -> str:
    now = time.time()
    for k, (_, _, exp) in list(_tickets.items()):
        if exp < now:
            _tickets.pop(k, None)
    t = secrets.token_urlsafe(24)
    _tickets[t] = (str(client_id or ""), path_prefix, now + ttl)
    return t


def with_ticket(client_id: str, path: str) -> str:
    """Path + '?dl=<ticket>' (or '&dl=')."""
    prefix = path.split("?", 1)[0]
    sep = "&" if "?" in path else "?"
    return f"{path}{sep}dl={issue(client_id, prefix)}"


def check(ticket: str | None, path: str) -> str | None:
    """client_id if the ticket is valid for this path, otherwise None."""
    if not ticket:
        return None
    ent = _tickets.get(str(ticket))
    if not ent:
        return None
    cid, prefix, exp = ent
    if exp < time.time():
        _tickets.pop(str(ticket), None)
        return None
    if not path.startswith(prefix):
        return None
    return cid or "?"


def agent_download_ok(token: str | None, ticket: str | None, path: str) -> bool:
    """Shared agent token (old way) OR a valid download ticket."""
    from app.config import agent_token_ok
    return agent_token_ok(token) or check(ticket, path) is not None
