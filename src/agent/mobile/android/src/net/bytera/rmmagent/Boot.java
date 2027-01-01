// Boot.java - starts the agent after a restart of the device and after an update of the app.
package net.bytera.rmmagent;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

public class Boot extends BroadcastReceiver {
    @Override
    public void onReceive(Context c, Intent i) {
        String a = i.getAction();
        if (Intent.ACTION_BOOT_COMPLETED.equals(a) || Intent.ACTION_MY_PACKAGE_REPLACED.equals(a)) Agent.start(c);
        else if (Update.DONE.equals(a)) Update.result(c, i);
    }
}
