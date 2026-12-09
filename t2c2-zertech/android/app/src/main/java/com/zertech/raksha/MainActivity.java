package com.zertech.raksha;

import android.content.Intent;
import android.os.Bundle;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.WebViewListener;

public class MainActivity extends BridgeActivity {
    static final String OPEN_EMERGENCY_EXTRA = "com.zertech.raksha.OPEN_EMERGENCY";
    static final String START_SOS_EXTRA = "com.zertech.raksha.START_SOS";
    private boolean pendingEmergencyAccess;
    private int emergencyDispatchAttempts;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(RakshaEmergencyPlugin.class);
        pendingEmergencyAccess = hasSosIntent(getIntent());
        super.onCreate(savedInstanceState);
        if (getBridge() != null) {
            getBridge().addWebViewListener(new WebViewListener() {
                @Override
                public void onPageLoaded(WebView webView) {
                    dispatchEmergencyAccess();
                }
            });
        }
        dispatchEmergencyAccess();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (hasSosIntent(intent)) {
            pendingEmergencyAccess = true;
            emergencyDispatchAttempts = 0;
            dispatchEmergencyAccess();
        }
    }

    private boolean hasSosIntent(Intent intent) {
        return intent != null && (intent.getBooleanExtra(OPEN_EMERGENCY_EXTRA, false) ||
            intent.getBooleanExtra(START_SOS_EXTRA, false));
    }

    private void dispatchEmergencyAccess() {
        if (!pendingEmergencyAccess || getBridge() == null || getBridge().getWebView() == null) return;
        WebView webView = getBridge().getWebView();
        webView.post(() -> webView.evaluateJavascript(
            "(function(){if(typeof window.triggerSosCountdown!=='function')return false;window.triggerSosCountdown('native');return true;})()",
            result -> {
                if ("true".equals(result)) {
                    pendingEmergencyAccess = false;
                } else if (++emergencyDispatchAttempts < 40 && pendingEmergencyAccess) {
                    webView.postDelayed(this::dispatchEmergencyAccess, 250);
                } else {
                    pendingEmergencyAccess = false;
                }
            }
        ));
    }
}
