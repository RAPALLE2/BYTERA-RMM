"""
REST API of BYTERA RMM (/api/v1).

This folder is NOT loaded by the core. The module "api"
(src/modules/api/backend) mounts the routers when it is enabled:
  routes.router        /api/v1/...     the actual API
  routes.admin_router  /api/apimod/... administration (tokens, log) for the module settings

Files:
  security.py  operating modes (open | user | secure), tokens/sessions, user per request
  bridge.py    bridge to ALL dashboard routes (same permission check as in the dashboard)
  store.py     tables api_tokens / api_log, settings, IP allow list
"""
