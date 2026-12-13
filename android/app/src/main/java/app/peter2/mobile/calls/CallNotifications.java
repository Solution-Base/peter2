package app.peter2.mobile.calls;

import android.annotation.SuppressLint;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.Person;

import java.util.Map;

import app.peter2.mobile.MainActivity;
import app.peter2.mobile.R;

/** The phone's notifications for WhatsApp calls. */
public final class CallNotifications {
    static final String CHANNEL_INCOMING = "calls.incoming";
    static final String CHANNEL_ONGOING = "calls.ongoing";
    static final int ID_INCOMING = 4101;
    static final int ID_ONGOING = 4102;

    public static final String ACTION_SHOW_CALL = "app.peter2.mobile.calls.SHOW";
    public static final String ACTION_ANSWER = "app.peter2.mobile.calls.ANSWER";
    public static final String EXTRA_CALL_ID = "call_id";

    private CallNotifications() {}

    static void ensureChannels(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return;

        NotificationChannel incoming = new NotificationChannel(
            CHANNEL_INCOMING,
            context.getString(R.string.calls_channel_incoming),
            NotificationManager.IMPORTANCE_HIGH
        );
        Uri ringtone = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE);
        incoming.setSound(
            ringtone,
            new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()
        );
        incoming.enableVibration(true);
        incoming.setVibrationPattern(new long[] { 0, 1000, 1000 });
        incoming.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        manager.createNotificationChannel(incoming);

        NotificationChannel ongoing = new NotificationChannel(
            CHANNEL_ONGOING,
            context.getString(R.string.calls_channel_ongoing),
            NotificationManager.IMPORTANCE_LOW
        );
        ongoing.setSound(null, null);
        manager.createNotificationChannel(ongoing);
    }

    /** Rings the phone and shows the call, over the lock screen if allowed. */
    @SuppressLint("MissingPermission") // notify() fails quietly without it, caught below
    static void showIncoming(Context context, Map<String, String> data) {
        String callId = data.get("call_id");
        if (callId == null || callId.isEmpty()) return;
        ensureChannels(context);

        String name = firstNonEmpty(data.get("caller_name"), data.get("caller_phone"), context.getString(R.string.calls_unknown_caller));
        Person caller = new Person.Builder().setName(name).setImportant(true).build();

        PendingIntent show = activityIntent(context, ACTION_SHOW_CALL, callId, 1);
        PendingIntent answer = activityIntent(context, ACTION_ANSWER, callId, 2);
        Intent declineIntent = new Intent(context, CallActionReceiver.class)
            .setAction(CallActionReceiver.ACTION_DECLINE)
            .putExtra(EXTRA_CALL_ID, callId);
        PendingIntent decline = PendingIntent.getBroadcast(
            context,
            requestCode(callId, 3),
            declineIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_INCOMING)
            .setSmallIcon(android.R.drawable.sym_call_incoming)
            .setContentTitle(name)
            .setContentText(context.getString(R.string.calls_incoming))
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setAutoCancel(true)
            .setContentIntent(show)
            .setFullScreenIntent(show, true)
            .setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE))
            .setStyle(NotificationCompat.CallStyle.forIncomingCall(caller, decline, answer));

        long expiresAt = parseLong(data.get("expires_at"));
        long left = expiresAt - System.currentTimeMillis();
        if (expiresAt > 0) builder.setTimeoutAfter(Math.max(left, 1_000L));

        Notification notification = builder.build();
        notification.flags |= Notification.FLAG_INSISTENT;
        try {
            NotificationManagerCompat.from(context).notify(callId, ID_INCOMING, notification);
        } catch (SecurityException ignored) {
            // Notifications are off for the app; the settings page says so.
        }
    }

    static void cancelIncoming(Context context, String callId) {
        if (callId == null) return;
        NotificationManagerCompat.from(context).cancel(callId, ID_INCOMING);
    }

    static Notification ongoing(Context context, String name) {
        ensureChannels(context);
        Person caller = new Person.Builder()
            .setName(firstNonEmpty(name, context.getString(R.string.calls_unknown_caller)))
            .setImportant(true)
            .build();
        Intent hangUpIntent = new Intent(context, CallActionReceiver.class).setAction(CallActionReceiver.ACTION_HANG_UP);
        PendingIntent hangUp = PendingIntent.getBroadcast(
            context,
            ID_ONGOING,
            hangUpIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        Intent open = new Intent(context, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent content = PendingIntent.getActivity(
            context,
            ID_ONGOING,
            open,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        return new NotificationCompat.Builder(context, CHANNEL_ONGOING)
            .setSmallIcon(android.R.drawable.stat_sys_phone_call)
            .setContentTitle(context.getString(R.string.calls_ongoing))
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setOngoing(true)
            .setUsesChronometer(true)
            .setContentIntent(content)
            .setStyle(NotificationCompat.CallStyle.forOngoingCall(caller, hangUp))
            .build();
    }

    private static PendingIntent activityIntent(Context context, String action, String callId, int salt) {
        Intent intent = new Intent(context, MainActivity.class)
            .setAction(action)
            .putExtra(EXTRA_CALL_ID, callId)
            .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return PendingIntent.getActivity(
            context,
            requestCode(callId, salt),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    private static int requestCode(String callId, int salt) {
        return callId.hashCode() * 31 + salt;
    }

    private static String firstNonEmpty(String... values) {
        for (String value : values) if (value != null && !value.trim().isEmpty()) return value;
        return "";
    }

    private static long parseLong(String value) {
        try {
            return value == null ? 0 : Long.parseLong(value);
        } catch (NumberFormatException e) {
            return 0;
        }
    }
}
