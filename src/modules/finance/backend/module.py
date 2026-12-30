# module.py (module "finance") - cost & payment tracker (overview only)
def on_startup(ctx):
    from rmm_mod_finance import finance_routes
    ctx.spawn("finance-autobook", finance_routes.reminder_loop)
    ctx.log("finance ready")
