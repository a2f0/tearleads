package com.tearleads.app;

import android.content.pm.PackageInfo;
import android.util.DisplayMetrics;
import android.view.View;
import android.webkit.WebView;
import androidx.annotation.NonNull;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsAnimationCompat;
import androidx.core.view.WindowInsetsCompat;
import com.getcapacitor.Bridge;
import java.util.List;

/**
 * Coordinates Android {@code DecorView} IME padding and JS keyboard lifecycle
 * events using {@link WindowInsetsAnimationCompat} and
 * {@link AndroidImeInsetsState}.
 */
final class AndroidImeInsetsCoordinator {
  // Matches Capacitor SystemBars: WebView 140+ exposes env(safe-area-inset-*)
  // natively when viewport-fit=cover is set (packages/app-capacitor/index.html).
  private static final int WEBVIEW_VERSION_WITH_SAFE_AREA_FIX = 140;
  private static final String EVENT_KB_WILL_SHOW = "keyboardWillShow";
  private static final String EVENT_KB_DID_SHOW = "keyboardDidShow";
  private static final String EVENT_KB_WILL_HIDE = "keyboardWillHide";
  private static final String EVENT_KB_DID_HIDE = "keyboardDidHide";

  private final AppCompatActivity activity;
  private final Bridge bridge;
  private final View decorView;
  private final boolean passthroughInsets;
  private final AndroidImeInsetsState state = new AndroidImeInsetsState();

  private AndroidImeInsetsCoordinator(
    AppCompatActivity activity,
    Bridge bridge,
    View decorView
  ) {
    this.activity = activity;
    this.bridge = bridge;
    this.decorView = decorView;
    this.passthroughInsets =
      getWebViewMajorVersion() >= WEBVIEW_VERSION_WITH_SAFE_AREA_FIX;
  }

  /**
   * Installs the coordinator after Capacitor's plugin load queue drains so it
   * runs on the UI thread after {@code SystemBars} and {@code KeyboardPlugin}.
   */
  static void install(AppCompatActivity activity, Bridge bridge) {
    if (bridge == null) {
      return;
    }
    bridge.execute(() ->
      activity.runOnUiThread(() -> {
        if (activity.isFinishing() || activity.isDestroyed()) {
          return;
        }
        View decorView = activity.getWindow().getDecorView();
        AndroidImeInsetsCoordinator coordinator =
          new AndroidImeInsetsCoordinator(activity, bridge, decorView);
        coordinator.attach();
      })
    );
  }

  private void attach() {
    ViewCompat.setOnApplyWindowInsetsListener(decorView, this::onApplyWindowInsets);
    ViewCompat.setWindowInsetsAnimationCallback(
      decorView,
      new WindowInsetsAnimationCompat.Callback(
        WindowInsetsAnimationCompat.Callback.DISPATCH_MODE_CONTINUE_ON_SUBTREE
      ) {
        @Override
        public void onPrepare(@NonNull WindowInsetsAnimationCompat animation) {
          if (isImeAnimation(animation)) {
            state.onImeAnimationPrepare();
          }
        }

        @NonNull
        @Override
        public WindowInsetsAnimationCompat.BoundsCompat onStart(
          @NonNull WindowInsetsAnimationCompat animation,
          @NonNull WindowInsetsAnimationCompat.BoundsCompat bounds
        ) {
          if (isImeAnimation(animation)) {
            WindowInsetsCompat rootInsets = ViewCompat.getRootWindowInsets(decorView);
            if (rootInsets != null) {
              boolean imeVisible = rootInsets.isVisible(WindowInsetsCompat.Type.ime());
              state.onImeAnimationStart(imeVisible);
              if (imeVisible) {
                emitKeyboardHeightEvent(
                  EVENT_KB_WILL_SHOW,
                  rootInsets.getInsets(WindowInsetsCompat.Type.ime()).bottom
                );
              } else {
                bridge.triggerWindowJSEvent(EVENT_KB_WILL_HIDE);
              }
            }
          }
          return super.onStart(animation, bounds);
        }

        @NonNull
        @Override
        public WindowInsetsCompat onProgress(
          @NonNull WindowInsetsCompat insets,
          @NonNull List<WindowInsetsAnimationCompat> runningAnimations
        ) {
          return insets;
        }

        @Override
        public void onEnd(@NonNull WindowInsetsAnimationCompat animation) {
          super.onEnd(animation);
          if (!isImeAnimation(animation)) {
            return;
          }
          WindowInsetsCompat rootInsets = ViewCompat.getRootWindowInsets(decorView);
          boolean imeVisible =
            rootInsets != null &&
            rootInsets.isVisible(WindowInsetsCompat.Type.ime());
          AndroidImeInsetsState.EndDecision decision =
            state.onImeAnimationEnd(imeVisible);
          if (rootInsets == null) {
            return;
          }
          if (decision.flushDeferredInsets) {
            ViewCompat.dispatchApplyWindowInsets(decorView, rootInsets);
          }
          if (decision.imeVisible) {
            emitKeyboardHeightEvent(
              EVENT_KB_DID_SHOW,
              rootInsets.getInsets(WindowInsetsCompat.Type.ime()).bottom
            );
          } else {
            bridge.triggerWindowJSEvent(EVENT_KB_DID_HIDE);
          }
        }
      }
    );
    ViewCompat.requestApplyInsets(decorView);
  }

  private WindowInsetsCompat onApplyWindowInsets(
    View view,
    WindowInsetsCompat insets
  ) {
    Insets systemBarsInsets = insets.getInsets(
      WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout()
    );
    Insets imeInsets = insets.getInsets(WindowInsetsCompat.Type.ime());
    boolean imeVisible = insets.isVisible(WindowInsetsCompat.Type.ime());

    AndroidImeInsetsState.ApplyDecision decision =
      state.onApplyWindowInsets(imeVisible, imeInsets.bottom);

    int bottomPadding = AndroidImeInsetsState.resolveDecorBottomPadding(
      passthroughInsets,
      systemBarsInsets.bottom,
      decision.appliedImeBottom
    );

    if (passthroughInsets) {
      view.setPadding(0, 0, 0, bottomPadding);
    } else {
      view.setPadding(
        systemBarsInsets.left,
        systemBarsInsets.top,
        systemBarsInsets.right,
        bottomPadding
      );
    }

    if (decision.immediateVisibilityEvent != null) {
      if (decision.immediateVisibilityEvent) {
        emitKeyboardHeightEvent(EVENT_KB_WILL_SHOW, imeInsets.bottom);
        emitKeyboardHeightEvent(EVENT_KB_DID_SHOW, imeInsets.bottom);
      } else {
        bridge.triggerWindowJSEvent(EVENT_KB_WILL_HIDE);
        bridge.triggerWindowJSEvent(EVENT_KB_DID_HIDE);
      }
    }

    WindowInsetsCompat.Builder builder = new WindowInsetsCompat.Builder(insets)
      // Zero IME insets passed to WebView so Chromium never double-subtracts
      // the keyboard height while DecorView manages IME resizing.
      .setInsets(WindowInsetsCompat.Type.ime(), Insets.NONE);

    if (passthroughInsets) {
      builder.setInsets(
        WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout(),
        Insets.of(
          systemBarsInsets.left,
          systemBarsInsets.top,
          systemBarsInsets.right,
          decision.appliedImeBottom > 0 ? 0 : systemBarsInsets.bottom
        )
      );
    } else {
      // Explicitly zero rather than returning CONSUMED so Chromium continues
      // recalculating safe-area insets across orientation and IME changes.
      builder.setInsets(
        WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout(),
        Insets.NONE
      );
    }

    return builder.build();
  }

  private void emitKeyboardHeightEvent(String eventName, int heightPx) {
    DisplayMetrics metrics = activity.getResources().getDisplayMetrics();
    float density = metrics.density > 0f ? metrics.density : 1f;
    int heightDp = Math.round(heightPx / density);
    bridge.triggerWindowJSEvent(eventName, "{ 'keyboardHeight': " + heightDp + " }");
  }

  private static boolean isImeAnimation(WindowInsetsAnimationCompat animation) {
    return (animation.getTypeMask() & WindowInsetsCompat.Type.ime()) != 0;
  }

  private static int getWebViewMajorVersion() {
    PackageInfo info = WebView.getCurrentWebViewPackage();
    if (info != null && info.versionName != null) {
      String[] segments = info.versionName.split("\\.");
      if (segments.length > 0) {
        try {
          return Integer.parseInt(segments[0]);
        } catch (NumberFormatException ignored) {
          return 0;
        }
      }
    }
    return 0;
  }
}
