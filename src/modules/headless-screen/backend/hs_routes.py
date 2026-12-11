# hs_routes.py (Modul "headless-screen")
#   GET /api/headless-screen/driver.zip   driver package - for the AGENT (X-Agent-Token)
#                                         OR a signed-in admin (browser test)
#   GET /api/headless-screen/status       state of the package provisioning
import hmac

from fastapi import APIRouter, Depends, Header, HTTPException
from fastapi.responses import FileResponse

from app.auth import get_current_user
from app.config import AGENT_TOKEN

from . import vdriver

router = APIRouter(prefix="/api/headless-screen", tags=["headless-screen"])


@router.get("/status")
def status(user: dict = Depends(get_current_user)):
    return vdriver.status()


@router.get("/driver.zip")
def driver_zip(x_agent_token: str | None = Header(default=None),
               authorization: str | None = Header(default=None)):
    # The agent downloads with the agent token (it is not signed in as a user).
    agent_ok = bool(x_agent_token) and hmac.compare_digest(x_agent_token, AGENT_TOKEN)
    if not agent_ok and not authorization:
        raise HTTPException(403, "Agent token missing or wrong")
    if not vdriver.have_local():
        raise HTTPException(404, "No driver package stored on the server")
    return FileResponse(str(vdriver.ZIP), media_type="application/zip",
                        filename="bytera-vdisplay.zip")
