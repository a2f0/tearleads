package com.tearleads.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class AndroidImeInsetsStateTest {
  @Test
  public void defersPositiveImePaddingDuringShowAnimationAndFlushesOnEnd() {
    AndroidImeInsetsState state = new AndroidImeInsetsState();

    state.onImeAnimationPrepare();
    assertEquals(AndroidImeInsetsState.Phase.PREPARING, state.getPhase());

    AndroidImeInsetsState.ApplyDecision duringShow =
      state.onApplyWindowInsets(true, 1008);
    assertTrue(duringShow.deferred);
    assertEquals(0, duringShow.appliedImeBottom);
    assertNull(duringShow.immediateVisibilityEvent);
    assertEquals(AndroidImeInsetsState.Phase.DEFERRING_SHOW, state.getPhase());

    state.onImeAnimationStart(true);

    AndroidImeInsetsState.EndDecision end = state.onImeAnimationEnd(true);
    assertTrue(end.flushDeferredInsets);
    assertTrue(end.imeVisible);
    assertEquals(AndroidImeInsetsState.Phase.IDLE, state.getPhase());

    AndroidImeInsetsState.ApplyDecision flushed =
      state.onApplyWindowInsets(true, 1008);
    assertFalse(flushed.deferred);
    assertEquals(1008, flushed.appliedImeBottom);
    assertNull(flushed.immediateVisibilityEvent);
  }

  @Test
  public void clearsImePaddingImmediatelyWhenHiding() {
    AndroidImeInsetsState state = new AndroidImeInsetsState();

    state.onApplyWindowInsets(true, 1008);
    assertEquals(1008, state.getAppliedImeBottom());

    state.onImeAnimationPrepare();
    AndroidImeInsetsState.ApplyDecision hiding =
      state.onApplyWindowInsets(false, 0);
    assertFalse(hiding.deferred);
    assertEquals(0, hiding.appliedImeBottom);
    assertEquals(AndroidImeInsetsState.Phase.IDLE, state.getPhase());

    state.onImeAnimationStart(false);
    AndroidImeInsetsState.EndDecision end = state.onImeAnimationEnd(false);
    assertFalse(end.flushDeferredInsets);
    assertFalse(end.imeVisible);
  }

  @Test
  public void overlappingHideCancelsDeferredShowWithoutFlushingStalePadding() {
    AndroidImeInsetsState state = new AndroidImeInsetsState();

    state.onImeAnimationPrepare();
    state.onApplyWindowInsets(true, 1008);
    state.onImeAnimationStart(true);
    assertEquals(AndroidImeInsetsState.Phase.DEFERRING_SHOW, state.getPhase());

    // User dismisses mid-show before the show animation finishes.
    state.onImeAnimationPrepare();
    AndroidImeInsetsState.ApplyDecision cancelHide =
      state.onApplyWindowInsets(false, 0);
    assertFalse(cancelHide.deferred);
    assertEquals(0, cancelHide.appliedImeBottom);
    state.onImeAnimationStart(false);

    AndroidImeInsetsState.EndDecision firstEnd = state.onImeAnimationEnd(false);
    assertFalse(firstEnd.flushDeferredInsets);
    AndroidImeInsetsState.EndDecision secondEnd = state.onImeAnimationEnd(false);
    assertFalse(secondEnd.flushDeferredInsets);
    assertEquals(AndroidImeInsetsState.Phase.IDLE, state.getPhase());
    assertEquals(0, state.getAppliedImeBottom());
  }

  @Test
  public void appliesAndReportsImmediatelyWhenSystemAnimationsAreDisabled() {
    AndroidImeInsetsState state = new AndroidImeInsetsState();

    AndroidImeInsetsState.ApplyDecision shown =
      state.onApplyWindowInsets(true, 960);
    assertFalse(shown.deferred);
    assertEquals(960, shown.appliedImeBottom);
    assertEquals(Boolean.TRUE, shown.immediateVisibilityEvent);

    AndroidImeInsetsState.ApplyDecision hidden =
      state.onApplyWindowInsets(false, 0);
    assertFalse(hidden.deferred);
    assertEquals(0, hidden.appliedImeBottom);
    assertEquals(Boolean.FALSE, hidden.immediateVisibilityEvent);
  }

  @Test
  public void resolvesDecorBottomPaddingForPassthroughAndLegacyWebViews() {
    assertEquals(0, AndroidImeInsetsState.resolveDecorBottomPadding(true, 72, 0));
    assertEquals(
      1008,
      AndroidImeInsetsState.resolveDecorBottomPadding(true, 72, 1008)
    );
    assertEquals(
      72,
      AndroidImeInsetsState.resolveDecorBottomPadding(false, 72, 0)
    );
    assertEquals(
      1008,
      AndroidImeInsetsState.resolveDecorBottomPadding(false, 72, 1008)
    );
  }
}
