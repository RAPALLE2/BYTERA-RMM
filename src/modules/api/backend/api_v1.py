# api_v1.py (module "api") - mounts the REST API from src/backend/api.
# The API code deliberately does NOT live in the module but in src/backend/api;
# the core never loads it itself - only this module, when it is active.
from api.routes import router  # noqa: F401
