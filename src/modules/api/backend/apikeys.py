# apikeys.py (module "api") - make the API keys reachable for the core
# (users_routes gets them via modules.use("api", "apikeys") when creating an API account).
from api.keys import accounts, ensure_table, generate, is_api_account, revoke_user, verify  # noqa: F401
