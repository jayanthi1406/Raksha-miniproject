package com.zertech.raksha;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

public class SosShortcutPinReceiver extends BroadcastReceiver {
    static final String ACTION_PIN_CONFIRMED = "com.zertech.raksha.SOS_SHORTCUT_PIN_CONFIRMED";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (ACTION_PIN_CONFIRMED.equals(intent.getAction())) {
            context.getSharedPreferences("raksha_emergency_settings", Context.MODE_PRIVATE)
                .edit().putBoolean("shortcut_pinned", true).apply();
        }
    }
}
