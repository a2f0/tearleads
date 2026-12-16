import { Capacitor } from "@capacitor/core";
import { Keyboard } from "@capacitor/keyboard";
import type { SubscribeKeyboardVisibilityFn } from "app/host/AppHostConfig";

const ANDROID_SHOW_EVENTS = ["keyboardWillShow", "keyboardDidShow"] as const;
const ANDROID_HIDE_EVENTS = ["keyboardWillHide", "keyboardDidHide"] as const;

export const subscribeCapacitorKeyboardVisibility: SubscribeKeyboardVisibilityFn =
  (listener) => {
    let subscribed = true;
    let lastVisible: boolean | null = null;
    const notify = (visible: boolean) => {
      if (!subscribed || lastVisible === visible) {
        return;
      }
      lastVisible = visible;
      listener(visible);
    };

    // Android's AndroidImeInsetsCoordinator dispatches window keyboard events
    // synced to WindowInsetsAnimationCompat: reacting on WillShow/WillHide lets
    // the launcher sheet glide smoothly in step with the keyboard instead of
    // stalling ~300ms for DidShow/DidHide. iOS stays on DidShow/DidHide via
    // @capacitor/keyboard because ResizeNative delays its WebView frame resize.
    if (Capacitor.getPlatform() === "android") {
      if (typeof window === "undefined") {
        return () => {
          subscribed = false;
        };
      }
      const onShow = () => notify(true);
      const onHide = () => notify(false);
      for (const eventName of ANDROID_SHOW_EVENTS) {
        window.addEventListener(eventName, onShow);
      }
      for (const eventName of ANDROID_HIDE_EVENTS) {
        window.addEventListener(eventName, onHide);
      }
      return () => {
        subscribed = false;
        for (const eventName of ANDROID_SHOW_EVENTS) {
          window.removeEventListener(eventName, onShow);
        }
        for (const eventName of ANDROID_HIDE_EVENTS) {
          window.removeEventListener(eventName, onHide);
        }
      };
    }

    const handlePromises = [
      Keyboard.addListener("keyboardDidShow", () => notify(true)),
      Keyboard.addListener("keyboardDidHide", () => notify(false)),
    ];

    return () => {
      subscribed = false;
      for (const handlePromise of handlePromises) {
        void handlePromise.then((handle) => handle.remove()).catch(() => {});
      }
    };
  };
