package app.peter2.mobile;

import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.WindowManager;

import com.getcapacitor.BridgeActivity;

import app.peter2.mobile.calls.CallNotifications;
import app.peter2.mobile.calls.CallPushPlugin;
import app.peter2.mobile.calls.OngoingCallService;

public class MainActivity extends BridgeActivity {
    /** How long the app stays over the lock screen for a call nobody answered here. */
    private static final long LOCK_SCREEN_GRACE_MS = 90_000;

    private static volatile boolean visible;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable leaveLockScreen = () -> {
        if (!OngoingCallService.isRunning()) showOverLockScreen(false);
    };

    /** Whether the app is on screen, so a call rings in the app itself. */
    public static boolean isVisible() {
        return visible;
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(CallPushPlugin.class);
        // BridgeActivity passes the launch intent to onNewIntent too.
        super.onCreate(savedInstanceState);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleCallIntent(intent);
    }

    @Override
    public void onResume() {
        super.onResume();
        visible = true;
    }

    @Override
    public void onPause() {
        visible = false;
        super.onPause();
    }

    private void handleCallIntent(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        boolean forCall = CallNotifications.ACTION_SHOW_CALL.equals(action) || CallNotifications.ACTION_ANSWER.equals(action);
        if (!forCall) return;
        // Show the call over the lock screen, as the phone's own calls do,
        // and only for the call: the inbox stays behind the lock otherwise.
        showOverLockScreen(true);
        handler.removeCallbacks(leaveLockScreen);
        handler.postDelayed(leaveLockScreen, LOCK_SCREEN_GRACE_MS);
        CallPushPlugin.handleIntent(intent);
    }

    /** Lets a call show over the lock screen, or puts the lock back. */
    public void showOverLockScreen(boolean show) {
        if (!show) handler.removeCallbacks(leaveLockScreen);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(show);
            setTurnScreenOn(show);
        } else {
            int flags = WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON;
            if (show) getWindow().addFlags(flags);
            else getWindow().clearFlags(flags);
        }
    }

    @Override
    public void onDestroy() {
        handler.removeCallbacks(leaveLockScreen);
        super.onDestroy();
    }
}
