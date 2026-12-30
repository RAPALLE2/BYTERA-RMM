# hs_routes.py (Modul "headless-screen")
#   GET /api/headless-screen/driver.zip   driver package - for the AGENT (X-Agent-Token)
#                                         OR a signed-in admin (browser test)
#   GET /api/headless-screen/status       state of the package provisioning
import hmac

from fastapi import APIRouter, Depends, Header, HTTPException
from fastapi.responses import FileResponse

from app.auth import get_current_user
from app.config import AGENT_TOKEN, agent_token_ok

from . import vdriver

router = APIRouter(prefix="/api/headless-screen", tags=["headless-screen"])


@router.get("/status")
def status(user: dict = Depends(get_current_user)):
    return vdriver.status()


@router.get("/driver.zip")
def driver_zip(x_agent_token: str | None = Header(default=None),
               authorization: str | None = Header(default=None), dl: str | None = None):
    # The agent downloads with the agent token or the download ticket in the path.
    from app import dltickets
    agent_ok = dltickets.agent_download_ok(x_agent_token, dl, "/api/headless-screen/driver.zip")
    if not agent_ok and not authorization:
        raise HTTPException(403, "Agent token missing or wrong")
    if not vdriver.have_local():
        raise HTTPException(404, "No driver package stored on the server")
    return FileResponse(str(vdriver.ZIP), media_type="application/zip",
                        filename="bytera-vdisplay.zip")
