package app.peter2.mobile.calls;

import android.Manifest;
import android.app.NotificationManager;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import androidx.core.app.NotificationManagerCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.google.firebase.messaging.FirebaseMessaging;

import org.json.JSONObject;

import app.peter2.mobile.MainActivity;

/**
 * The bridge between the app's web code (src/lib/mobile/call-push.ts)
 * and the phone: the push token the server rings, the phone's
 * notification settings, and Answer or Hang up pressed in a
 * notification.
 */
@CapacitorPlugin(
    name = "CallPush",
    permissions = { @Permission(alias = CallPushPlugin.NOTIFICATIONS, strings = { Manifest.permission.POST_NOTIFICATIONS }) }
)
public class CallPushPlugin extends Plugin {
    static final String NOTIFICATIONS = "notifications";

    private static volatile CallPushPlugin instance;
    private static JSObject pendingAction;

    @Override
    public void load() {
        instance = this;
        CallNotifications.ensureChannels(getContext());
    }

    @Override
    protected void handleOnDestroy() {
        if (instance == this) instance = null;
    }

    /** Called by MainActivity for every intent it receives. */
    public static void handleIntent(Intent intent) {
        if (intent == null || !CallNotifications.ACTION_ANSWER.equals(intent.getAction())) return;
        String callId = intent.getStringExtra(CallNotifications.EXTRA_CALL_ID);
        CallPushPlugin plugin = instance;
        if (plugin != null) CallNotifications.cancelIncoming(plugin.getContext(), callId);
        // Handle the press once, even if the activity is recreated.
        intent.setAction(CallNotifications.ACTION_SHOW_CALL);
        emitAction("answer", callId);
    }

    /** Sends an action to the web code, or keeps it until the page asks. */
    static synchronized boolean emitAction(String action, String callId) {
        JSObject data = new JSObject();
        data.put("action", action);
        data.put("callId", callId == null ? "" : callId);
        CallPushPlugin plugin = instance;
        if (plugin != null && plugin.hasListeners("callAction")) {
            plugin.notifyListeners("callAction", data);
            return true;
        }
        pendingAction = data;
        return plugin != null;
    }

    static void onNewToken(String token) {
        CallPushPlugin plugin = instance;
        if (plugin == null) return;
        JSObject data = new JSObject();
        data.put("token", token);
        plugin.notifyListeners("tokenChanged", data);
    }

    @PluginMethod
    public void getToken(PluginCall call) {
        FirebaseMessaging messaging;
        try {
            messaging = FirebaseMessaging.getInstance();
        } catch (IllegalStateException e) {
            // No google-services.json in this build.
            JSObject result = new JSObject();
            result.put("token", JSONObject.NULL);
            result.put("reason", "not_configured");
            call.resolve(result);
            return;
        }
        messaging.getToken().addOnCompleteListener(task -> {
            JSObject result = new JSObject();
            if (task.isSuccessful() && task.getResult() != null) {
                result.put("token", task.getResult());
            } else {
                result.put("token", JSONObject.NULL);
                result.put("reason", "failed");
            }
            call.resolve(result);
        });
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        call.resolve(status());
    }

    @PluginMethod
    public void requestNotifications(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && getPermissionState(NOTIFICATIONS) != PermissionState.GRANTED) {
            requestPermissionForAlias(NOTIFICATIONS, call, "notificationsResult");
            return;
        }
        if (!NotificationManagerCompat.from(getContext()).areNotificationsEnabled()) openAppNotificationSettings();
        call.resolve(status());
    }

    @PermissionCallback
    private void notificationsResult(PluginCall call) {
        call.resolve(status());
    }

    @PluginMethod
    public void openFullScreenSettings(PluginCall call) {
        Intent intent;
        if (Build.VERSION.SDK_INT >= 34) {
            intent = new Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, Uri.parse("package:" + getContext().getPackageName()));
        } else {
            intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, getContext().getPackageName());
        }
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(intent);
        call.resolve();
    }

    @PluginMethod
    public void startOngoing(PluginCall call) {
        OngoingCallService.start(getContext(), call.getString("name", ""));
        call.resolve();
    }

    @PluginMethod
    public void endOngoing(PluginCall call) {
        OngoingCallService.stop(getContext());
        if (getActivity() instanceof MainActivity) {
            MainActivity activity = (MainActivity) getActivity();
            activity.runOnUiThread(() -> activity.showOverLockScreen(false));
        }
        call.resolve();
    }

    @PluginMethod
    public void cancelIncoming(PluginCall call) {
        CallNotifications.cancelIncoming(getContext(), call.getString("callId"));
        call.resolve();
    }

    @PluginMethod
    public void takePendingAction(PluginCall call) {
        JSObject action;
        synchronized (CallPushPlugin.class) {
            action = pendingAction;
            pendingAction = null;
        }
        call.resolve(action != null ? action : new JSObject());
    }

    private void openAppNotificationSettings() {
        Intent intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
            .putExtra(Settings.EXTRA_APP_PACKAGE, getContext().getPackageName())
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(intent);
    }

    private JSObject status() {
        JSObject result = new JSObject();
        boolean enabled = NotificationManagerCompat.from(getContext()).areNotificationsEnabled();
        String notifications;
        if (enabled) {
            notifications = "granted";
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && getPermissionState(NOTIFICATIONS) == PermissionState.PROMPT) {
            notifications = "prompt";
        } else {
            notifications = "denied";
        }
        result.put("notifications", notifications);
        boolean fullScreen = true;
        if (Build.VERSION.SDK_INT >= 34) {
            NotificationManager manager = getContext().getSystemService(NotificationManager.class);
            fullScreen = manager != null && manager.canUseFullScreenIntent();
        }
        result.put("fullScreen", fullScreen);
        return result;
    }
}
