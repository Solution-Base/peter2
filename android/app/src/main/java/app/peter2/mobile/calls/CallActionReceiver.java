package app.peter2.mobile.calls;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Decline and Hang up, pressed in the phone's notifications. */
public class CallActionReceiver extends BroadcastReceiver {
    static final String ACTION_DECLINE = "app.peter2.mobile.calls.DECLINE";
    static final String ACTION_HANG_UP = "app.peter2.mobile.calls.HANG_UP";

    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent.getAction();
        if (ACTION_DECLINE.equals(action)) {
            // Silences this phone only; the rest of the team keeps ringing.
            CallNotifications.cancelIncoming(context, intent.getStringExtra(CallNotifications.EXTRA_CALL_ID));
        } else if (ACTION_HANG_UP.equals(action)) {
            if (!CallPushPlugin.emitAction("hangup", "")) {
                // The app is gone, and the call with it.
                OngoingCallService.stop(context);
            }
        }
    }
}
