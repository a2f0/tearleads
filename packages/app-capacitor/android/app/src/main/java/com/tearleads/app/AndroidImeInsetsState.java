package com.tearleads.app;

/**
 * Explicit state machine coordinating Android IME window insets and
 * {@code WindowInsetsAnimationCompat} lifecycles.
 *
 * <p>Capacitor's built-in {@code SystemBars} listener applies the full IME
 * bottom padding to {@code DecorView} immediately in {@code onApplyWindowInsets},
 * before Android's IME show animation starts. That shrinks the WebView early
 * and exposes an empty band of {@code windowBackground} while the software
 * keyboard is still sliding in. Deferring positive IME bottom-padding growth
 * until {@code onEnd} keeps the full-screen WebView painted behind the rising
 * keyboard, then resizes it invisibly once the opaque keyboard covers that
 * band. Hiding restores full height immediately behind the sliding-out
 * keyboard.
 */
final class AndroidImeInsetsState {
  enum Phase {
    IDLE,
    PREPARING,
    DEFERRING_SHOW,
    HIDING,
  }

  static final class ApplyDecision {
    final int appliedImeBottom;
    final boolean deferred;
    /** Non-null when an un-animated inset change toggled IME visibility. */
    final Boolean immediateVisibilityEvent;

    ApplyDecision(
      int appliedImeBottom,
      boolean deferred,
      Boolean immediateVisibilityEvent
    ) {
      this.appliedImeBottom = appliedImeBottom;
      this.deferred = deferred;
      this.immediateVisibilityEvent = immediateVisibilityEvent;
    }
  }

  static final class EndDecision {
    final boolean flushDeferredInsets;
    final boolean imeVisible;

    EndDecision(boolean flushDeferredInsets, boolean imeVisible) {
      this.flushDeferredInsets = flushDeferredInsets;
      this.imeVisible = imeVisible;
    }
  }

  private Phase phase = Phase.IDLE;
  private int activeImeAnimations = 0;
  private int appliedImeBottom = 0;
  private boolean lastReportedVisible = false;

  Phase getPhase() {
    return phase;
  }

  int getAppliedImeBottom() {
    return appliedImeBottom;
  }

  void onImeAnimationPrepare() {
    activeImeAnimations += 1;
    if (phase == Phase.IDLE || phase == Phase.HIDING) {
      phase = Phase.PREPARING;
    }
  }

  ApplyDecision onApplyWindowInsets(boolean imeVisible, int rawImeBottom) {
    int imeBottom = imeVisible ? Math.max(0, rawImeBottom) : 0;
    boolean shouldDefer =
      (phase == Phase.PREPARING || phase == Phase.DEFERRING_SHOW) &&
      imeVisible &&
      imeBottom > appliedImeBottom;

    if (shouldDefer) {
      phase = Phase.DEFERRING_SHOW;
      return new ApplyDecision(appliedImeBottom, true, null);
    }

    appliedImeBottom = imeBottom;
    if (!imeVisible) {
      phase = activeImeAnimations > 0 ? Phase.HIDING : Phase.IDLE;
    }

    Boolean immediateVisibility = null;
    if (phase == Phase.IDLE && activeImeAnimations == 0 && imeVisible != lastReportedVisible) {
      lastReportedVisible = imeVisible;
      immediateVisibility = imeVisible;
    }

    return new ApplyDecision(appliedImeBottom, false, immediateVisibility);
  }

  void onImeAnimationStart(boolean imeVisible) {
    lastReportedVisible = imeVisible;
  }

  EndDecision onImeAnimationEnd(boolean imeVisible) {
    activeImeAnimations = Math.max(0, activeImeAnimations - 1);
    boolean wasDeferring = phase == Phase.DEFERRING_SHOW;
    if (activeImeAnimations == 0) {
      phase = Phase.IDLE;
    }
    lastReportedVisible = imeVisible;
    boolean shouldFlush = activeImeAnimations == 0 && wasDeferring && imeVisible;
    return new EndDecision(shouldFlush, imeVisible);
  }

  static int resolveDecorBottomPadding(
    boolean passthroughInsets,
    int systemBarsBottom,
    int appliedImeBottom
  ) {
    if (passthroughInsets) {
      return appliedImeBottom;
    }
    return appliedImeBottom > 0 ? appliedImeBottom : systemBarsBottom;
  }
}
