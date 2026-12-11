// init.js (module "api") - registers the module so that e.g. the user template
// "API user" is offered when creating an account (getModuleApi("api")).
import { registerModuleApi } from "/js/app/modules.js";

export function init() {
  registerModuleApi("api", { available: true });
}
