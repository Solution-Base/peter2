package app.peter2.mobile.calls;

import androidx.annotation.NonNull;

import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;

import java.util.Map;

import app.peter2.mobile.MainActivity;

/**
 * Receives the server's call pushes (src/lib/calls/ring.ts). They are
 * data-only and high priority, so they arrive even when the app is
 * closed or the phone is asleep.
 */
public class CallMessagingService extends FirebaseMessagingService {
    @Override
    public void onMessageReceived(@NonNull RemoteMessage message) {
        Map<String, String> data = message.getData();
        String type = data.get("type");
        if ("call.incoming".equals(type)) {
            String expiresAt = data.get("expires_at");
            try {
                if (expiresAt != null && System.currentTimeMillis() > Long.parseLong(expiresAt)) return;
            } catch (NumberFormatException ignored) {
                // Ring anyway; the notification times out on its own.
            }
            // The app's own screen already rings and shows the call.
            if (MainActivity.isVisible()) return;
            CallNotifications.showIncoming(this, data);
        } else if ("call.ended".equals(type)) {
            CallNotifications.cancelIncoming(this, data.get("call_id"));
        }
    }

    @Override
    public void onNewToken(@NonNull String token) {
        CallPushPlugin.onNewToken(token);
    }
}
