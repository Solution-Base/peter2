package app.peter2.mobile.calls;

import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

import androidx.core.app.ServiceCompat;

/**
 * Runs while the app is on a call, so the phone keeps the microphone
 * and the call's audio when the app goes to the background or the
 * screen turns off.
 */
public class OngoingCallService extends Service {
    static final String EXTRA_NAME = "name";

    private static volatile boolean running;

    public static boolean isRunning() {
        return running;
    }

    static void start(Context context, String name) {
        Intent intent = new Intent(context, OngoingCallService.class).putExtra(EXTRA_NAME, name);
        androidx.core.content.ContextCompat.startForegroundService(context, intent);
    }

    static void stop(Context context) {
        context.stopService(new Intent(context, OngoingCallService.class));
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String name = intent != null ? intent.getStringExtra(EXTRA_NAME) : null;
        int type = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R ? ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE : 0;
        try {
            ServiceCompat.startForeground(this, CallNotifications.ID_ONGOING, CallNotifications.ongoing(this, name), type);
            running = true;
        } catch (RuntimeException e) {
            // Android refuses a microphone service started from the
            // background; the call still works while the app is open.
            stopSelf();
        }
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        running = false;
        super.onDestroy();
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        // Swiping the app away ends the call's audio, so drop the notice.
        stopSelf();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
