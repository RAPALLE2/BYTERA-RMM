"""BYTERA RMM Client - the dashboard as an app of its own (Windows, Linux, Android)."""
# 1.8.1: scroll area no longer blocks buttons, loading bar no longer breaks actions (TclError)
# 1.7.1: MSI wizard (with/without administrator rights), the .exe creates a desktop shortcut
# 1.7.0: admin rights once at start (VPN then without questions, refused = VPN off), "Always start as administrator"
# 1.6.9: old RMM tunnels with the same address are removed before the start (cause "object already exists")
# 1.6.8: the start check waits for StartPending, fallback plain-text file, admin output/diagnostics into vpn.log
# 1.6.7: tunnel start only after the WireGuard manager, no parallel sync of manual tunnels, log on error
# 1.6.6: never set up a running tunnel again, remove orphaned adapters, ignore double requests
# 1.6.5: agent + own access on the same PC detected ("via agent"), the tunnel start is checked
# 1.6.4: VPN area in the main window (real time), only ONE place sets up tunnels, Android -> WireGuard app
# 1.6.3: VPN tunnels without "already exists"/"object already exists" (lock, DPAPI, clean re-setup)
# 1.6.2: no more WireGuard error windows ("no installed service"), tunnels reliable in the app
# 1.6.1: WireGuard tunnels visible in the WireGuard app, "DLL not found" fixed
# 1.6.0: RDP/SSH/VNC + VPN directly from the dashboard, activate a WireGuard file, network drive Windows 11
__version__ = "1.9.0"
