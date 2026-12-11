"""Only active when the sub-feature 'crash_demo' is switched on."""

from fastapi import APIRouter, Depends

from app.auth import get_current_user

router = APIRouter()


@router.get("/api/example/crash")
def crash(user: dict = Depends(get_current_user)):
    raise RuntimeError("Intentional crash of the example module (crash demo)")
