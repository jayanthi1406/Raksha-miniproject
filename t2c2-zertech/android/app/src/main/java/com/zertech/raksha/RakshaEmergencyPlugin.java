package com.zertech.raksha;

import android.Manifest;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ShortcutInfo;
import android.content.pm.ShortcutManager;
import android.graphics.drawable.Icon;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "RakshaEmergency")
public class RakshaEmergencyPlugin extends Plugin {
    private static final String PREFS = "raksha_emergency_settings";

    @PluginMethod
    public void getStatus(PluginCall call) {
        Context context = getContext();
        android.content.SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        android.hardware.SensorManager sensors = (android.hardware.SensorManager) context.getSystemService(Context.SENSOR_SERVICE);
        boolean notificationsAllowed = Build.VERSION.SDK_INT < 33 ||
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == android.content.pm.PackageManager.PERMISSION_GRANTED;
        JSObject result = new JSObject();
        result.put("nativeAvailable", true);
        result.put("shakeEnabled", prefs.getBoolean("shake_enabled", false));
        result.put("bubbleEnabled", prefs.getBoolean("bubble_enabled", false));
        result.put("alarmEnabled", prefs.getBoolean("alarm_enabled", true));
        result.put("sensitivity", prefs.getInt("shake_sensitivity", 3));
        result.put("accelerometerAvailable", sensors.getDefaultSensor(android.hardware.Sensor.TYPE_ACCELEROMETER) != null);
        result.put("overlayGranted", Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(context));
        result.put("notificationsAllowed", notificationsAllowed);
        result.put("shortcutPinned", prefs.getBoolean("shortcut_pinned", false));
        result.put("backgroundMonitoring", prefs.getBoolean("shake_enabled", false) || prefs.getBoolean("bubble_enabled", false));
        call.resolve(result);
    }

    @PluginMethod
    public void setOptions(PluginCall call) {
        Context context = getContext();
        boolean shake = call.getBoolean("shakeEnabled", false);
        boolean bubble = call.getBoolean("bubbleEnabled", false);
        boolean alarm = call.getBoolean("alarmEnabled", true);
        int sensitivity = call.getInt("sensitivity", 3);

        if (shake) {
            android.hardware.SensorManager sensors = (android.hardware.SensorManager) context.getSystemService(Context.SENSOR_SERVICE);
            if (sensors.getDefaultSensor(android.hardware.Sensor.TYPE_ACCELEROMETER) == null) {
                call.resolve(new JSObject().put("saved", false).put("accelerometerUnavailable", true));
                return;
            }
        }

        if (bubble && Build.VERSION.SDK_INT >= 23 && !Settings.canDrawOverlays(context)) {
            JSObject result = new JSObject();
            result.put("saved", false);
            result.put("needsOverlayPermission", true);
            call.resolve(result);
            return;
        }
        if ((shake || bubble) && Build.VERSION.SDK_INT >= 33 &&
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            JSObject result = new JSObject();
            result.put("saved", false);
            result.put("needsNotificationPermission", true);
            call.resolve(result);
            return;
        }

        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putBoolean("shake_enabled", shake)
            .putBoolean("bubble_enabled", bubble)
            .putBoolean("alarm_enabled", alarm)
            .putInt("shake_sensitivity", Math.max(1, Math.min(3, sensitivity)))
            .apply();
        if (shake || bubble) {
            if (Build.VERSION.SDK_INT >= 33 && context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                getActivity().requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 9901);
            }
            startNativeService(RakshaEmergencyService.ACTION_CONFIGURE);
        } else {
            context.stopService(new Intent(context, RakshaEmergencyService.class));
        }
        JSObject result = new JSObject();
        result.put("saved", true);
        call.resolve(result);
    }

    @PluginMethod
    public void requestNotificationPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT < 33 || getContext().checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == android.content.pm.PackageManager.PERMISSION_GRANTED) {
            call.resolve(new JSObject().put("granted", true));
            return;
        }
        getActivity().requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 9901);
        call.resolve(new JSObject().put("requested", true));
    }

    @PluginMethod
    public void openOverlaySettings(PluginCall call) {
        if (Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(getContext())) {
            call.resolve(new JSObject().put("granted", true));
            return;
        }
        Intent intent = new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
            Uri.parse("package:" + getContext().getPackageName()));
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(intent);
        call.resolve(new JSObject().put("opened", true));
    }

    @PluginMethod
    public void pinSosShortcut(PluginCall call) {
        if (Build.VERSION.SDK_INT < 26) {
            call.resolve(new JSObject().put("supported", false));
            return;
        }
        ShortcutManager manager = getContext().getSystemService(ShortcutManager.class);
        if (manager == null || !manager.isRequestPinShortcutSupported()) {
            call.resolve(new JSObject().put("supported", false));
            return;
        }
        Intent launch = new Intent(getContext(), MainActivity.class);
        launch.setAction(Intent.ACTION_VIEW);
        launch.putExtra(MainActivity.START_SOS_EXTRA, true);
        ShortcutInfo shortcut = new ShortcutInfo.Builder(getContext(), "raksha_sos_pinned")
            .setShortLabel("RAKSHA SOS")
            .setLongLabel("Start a five-second RAKSHA SOS countdown")
            .setIcon(Icon.createWithResource(getContext(), R.drawable.ic_sos_access))
            .setIntent(launch)
            .build();
        Intent callback = new Intent(getContext(), SosShortcutPinReceiver.class)
            .setAction(SosShortcutPinReceiver.ACTION_PIN_CONFIRMED);
        PendingIntent pending = PendingIntent.getBroadcast(getContext(), 9912, callback,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        boolean requested = manager.requestPinShortcut(shortcut, pending.getIntentSender());
        JSObject result = new JSObject();
        result.put("supported", true);
        result.put("confirmationRequested", requested);
        result.put("pinned", false);
        call.resolve(result);
    }

    @PluginMethod
    public void startAlarm(PluginCall call) {
        if (!getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean("alarm_enabled", true)) {
            call.resolve(new JSObject().put("started", false).put("reason", "disabled"));
            return;
        }
        startNativeService(RakshaEmergencyService.ACTION_ALARM_START);
        call.resolve(new JSObject().put("started", true));
    }

    @PluginMethod
    public void stopAlarm(PluginCall call) {
        startNativeService(RakshaEmergencyService.ACTION_ALARM_STOP);
        call.resolve(new JSObject().put("stopped", true));
    }

    @PluginMethod
    public void openDialer(PluginCall call) {
        try {
            Intent intent = new Intent(Intent.ACTION_DIAL, Uri.parse("tel:112"));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve(new JSObject().put("opened", true));
        } catch (Exception error) {
            call.reject("The phone dialler could not be opened.", error);
        }
    }

    private void startNativeService(String action) {
        Intent intent = new Intent(getContext(), RakshaEmergencyService.class).setAction(action);
        ContextCompat.startForegroundService(getContext(), intent);
    }
}
