# module.py (Modul "client")
# --------------------------
# Client app for Windows, Linux and Android (source: src/client).
# - When enabling/at start: prepare the build environment for the client packages (buildenv.py,
#   in Docker mode the build image with all tools) - in the background.
# - When disabling: remove the build image again (contains no data).
# - If a user is deleted, their devices disappear as well.

from . import buildenv, devices


def on_startup(ctx):
    # startup runs when enabling AND at every backend start: if the build image is missing
    # (e.g. after "docker image prune"), it is created again. Blocks nothing.
    try:
        if buildenv.prepare_async():
            ctx.log("The build environment for the client packages is being prepared (background)")
    except Exception as e:      # noqa: BLE001 - building is an extra, must not stop the module
        ctx.log(f"Build environment not prepared: {e}")


def on_disable(ctx):
    # In the background: deleting a big image takes a few seconds
    buildenv.remove_image_async()
    ctx.log("The build image of the client packages is being removed")


def on_user_deleted(ctx, data: dict):
    uid = (data or {}).get("user_id")
    if uid:
        n = devices.remove_for_user(uid)
        if n:
            ctx.log(f"{n} device(s) of the deleted user signed out")
