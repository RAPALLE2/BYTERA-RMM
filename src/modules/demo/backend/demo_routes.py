"""Public information about the demo mode (no login needed)."""
from fastapi import APIRouter

from app import modules

router = APIRouter()


@router.get("/api/demo/info")
def demo_info():
    """The dashboard banner reads this. Contains nothing secret."""
    s = lambda k, d=None: modules.setting("demo", k, d)
    return {
        "enabled": True,
        "banner": s("banner", ""),
        "instant_screen": bool(s("instant_screen", True)),
        "allow_terminal": bool(s("allow_terminal", False)),
        "allow_files": bool(s("allow_files", False)),
        "allow_processes": bool(s("allow_processes", False)),
        "allow_screen_control": bool(s("allow_screen_control", False)),
    }
