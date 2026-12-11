#!/usr/bin/env python3
"""
src/backend/app/unblock_routes.py
-----------------------
Releases HTTP endpoints from the event loop that block it needlessly.

Das Problem
-----------
Almost all endpoints of the backend are written as 'async def'. That sounds
right, but here it often is not: whoever writes 'async def' runs DIRECTLY
in the one event loop that at the same time serves all agent connections,
the health check and every other request.

As long as such a function only contains 'await' on real concurrency,
that is exactly right. But if there is no 'await' at all, only
synchronous work - above all SQLite access -, the whole
loop stands still for the duration of that work. With few devices you do
not notice. With many it becomes exactly the picture we had: the
health check runs into its time limit, the reverse proxy reports a
timeout, agents get dropped - and the process itself is completely
healthy.

The solution is built into FastAPI: an endpoint written as a plain
'def' is automatically run in a worker thread.
The loop stays free. So you only have to remove one keyword -
but only where it is really safe.

What this tool does
-------------------
It reads the routers with the syntax tree (not with a text search) and converts a
function ONLY if ALL conditions are met:

  * It is an endpoint (decorator @router.get/post/...).
  * It contains no 'await', no 'async with', no 'async for'.
  * It touches nothing that is bound to the loop: asyncio, sio,
    create_task, ensure_future, run_in_executor, send_to_agent, the
    socket state.

If even one of these does not apply, the function stays unchanged.
Better one blocking endpoint too many than a broken one.

Usage
-----
    python src/backend/app/unblock_routes.py --dry-run     # only show
    python src/backend/app/unblock_routes.py --apply       # convert
"""

from __future__ import annotations

import argparse
import ast
import pathlib
import sys

ROUTE_DECORATORS = {"get", "post", "put", "patch", "delete", "head",
                    "options", "api_route"}

# Everything that is bound to the event loop. If one of these names appears
# in the function, it is NOT touched - even if there is no 'await'
# in it. Example: a call of asyncio.ensure_future() needs a
# running loop and would fail in a worker thread.
LOOP_BOUND = {
    "asyncio", "sio", "ensure_future", "create_task", "get_event_loop",
    "new_event_loop", "run_coroutine_threadsafe", "run_in_executor",
    "send_to_agent", "gather", "wait_for", "Future", "state",
    "request_exec", "websocket", "StreamingResponse",
    # 'emit' without 'await' is already suspicious today - such a function
    # certainly does not move to a worker thread.
    "emit", "notifier", "broadcast", "UploadFile", "BackgroundTasks",
}


def route_kind(fn: ast.AsyncFunctionDef) -> str | None:
    for deco in fn.decorator_list:
        node = deco.func if isinstance(deco, ast.Call) else deco
        if isinstance(node, ast.Attribute) and node.attr in ROUTE_DECORATORS:
            return node.attr
    return None


def blockers(fn: ast.AsyncFunctionDef) -> set[str]:
    """What speaks against converting this function?"""
    found: set[str] = set()
    for node in ast.walk(fn):
        if isinstance(node, ast.Await):
            found.add("await")
        elif isinstance(node, (ast.AsyncWith, ast.AsyncFor)):
            found.add("async-with/for")
        elif isinstance(node, ast.Name) and node.id in LOOP_BOUND:
            found.add(node.id)
        elif isinstance(node, ast.Attribute) and node.attr in LOOP_BOUND:
            found.add(node.attr)
    return found


def process(path: pathlib.Path, apply: bool) -> tuple[int, int, list[str]]:
    source = path.read_text(encoding="utf-8")
    try:
        tree = ast.parse(source)
    except SyntaxError as e:
        print(f"  ! {path.name}: not readable ({e})")
        return 0, 0, []

    lines = source.splitlines(keepends=True)
    changes: list[tuple[int, str]] = []
    names: list[str] = []
    total = 0

    for fn in ast.walk(tree):
        if not isinstance(fn, ast.AsyncFunctionDef):
            continue
        if not route_kind(fn):
            continue
        total += 1
        if blockers(fn):
            continue
        idx = fn.lineno - 1
        line = lines[idx]
        stripped = line.lstrip()
        if not stripped.startswith("async def "):
            continue      # multi-line decorator or similar - hands off
        indent = line[:len(line) - len(stripped)]
        changes.append((idx, indent + stripped[len("async "):]))
        names.append(fn.name)

    if apply and changes:
        for idx, new_line in changes:
            lines[idx] = new_line
        path.write_text("".join(lines), encoding="utf-8")

    return total, len(changes), names


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--dir", default="router")
    args = ap.parse_args()
    apply = args.apply and not args.dry_run

    root = pathlib.Path(args.dir)
    if not root.is_dir():
        print(f"Directory {root} not found - please call from backend/.")
        return 2

    grand_total = grand_changed = 0
    for path in sorted(root.glob("*.py")):
        total, changed, names = process(path, apply)
        grand_total += total
        grand_changed += changed
        if changed:
            print(f"  {path.name}: {changed}/{total} endpoints "
                  f"{'converted' if apply else 'convertible'}")

    print()
    print(f"Endpoints total         : {grand_total}")
    print(f"{'Converted' if apply else 'Convertible'}             : {grand_changed}")
    print(f"Stay on the loop: {grand_total - grand_changed} "
          f"(they need it)")
    if not apply:
        print("\nNothing changed. Use --apply to convert.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
