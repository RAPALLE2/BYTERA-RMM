# boot.py - first Python file inside "BYTERA RMM.app" (started by launcher.c).
# Makes the app look like any other finished program to the client: sys.frozen, sys.executable = the app.
import os
import runpy
import sys

os.environ.pop("PYTHONHOME", None)               # must not reach programs the client starts
sys.executable = os.environ.pop("BYTERA_APP_EXE", sys.executable)
sys.frozen = True
_here = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [_here, os.path.join(os.path.dirname(_here), "site")]
_main = os.path.join(_here, "bytera-client.py")
sys.argv[0] = _main
runpy.run_path(_main, run_name="__main__")
