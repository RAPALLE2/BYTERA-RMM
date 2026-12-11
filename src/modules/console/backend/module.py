# module.py (module "console") - start/stop the SSH server according to the setting
from . import sshd


async def on_startup(ctx):
    sshd.begin()


async def on_shutdown(ctx):
    await sshd.end()


async def on_disable(ctx):
    await sshd.end()
