# Mobile Store Review Packet

Pre-submission reviewer guidance, store-console declarations, and manual QA
checklists for shipping Tearleads to the Apple App Store (`com.tearleads.app`)
and Google Play (`com.tearleads.app`).

## Apple App Store Review Packet

### App Access and Passwordless Onboarding

- Tearleads does not use email/password sign-in. First launch generates an
  on-device cryptographic identity after asking for a display name, or lets the
  user restore an existing identity via recovery passphrase or QR code.
- In App Store Connect **App Review Information**, note that no static
  username/password demo account is required: reviewers can tap through first
  launch immediately to create a fresh device identity, start a free sync trial
  in **Org Manager → Billing**, or exercise In-App Purchases in the App Store
  sandbox.
- Confirm production builds ship with `VITE_SHOW_TEST_SYSTEM_WARNING=false` so
  the pre-GA test-system warning banner is never shown (Guidelines 2.1 / 2.2),
  and confirm **Org Manager → Billing** omits any web or browser purchase
  steering copy on iOS (Guideline 3.1.1).

### Background Modes (`UIBackgroundModes`)

[`ios/App/App/Info.plist`](../ios/App/App/Info.plist) declares three
background modes:

| Mode | Identifier / API | Reviewer Rationale |
| --- | --- | --- |
| `audio` | `AVPlayer` (`BackgroundAudioPlugin.swift`) | Continues user-initiated playback of encrypted audio files when the device locks or the user switches apps, with Lock Screen / Control Center media controls. |
| `fetch` | `$(PRODUCT_BUNDLE_IDENTIFIER).bg-sync.refresh` (`BGAppRefreshTask`) | Opt-in background encrypted sync catch-up via `BGTaskScheduler` so shared folders and notes stay current without reopening the app. |
| `processing` | `$(PRODUCT_BUNDLE_IDENTIFIER).bg-sync.processing` (`BGProcessingTask`) | Longer-running opt-in background encrypted sync drain when the device is idle or charging. |

### Camera and Photo Library Permissions

[`ios/App/App/Info.plist`](../ios/App/App/Info.plist) declares purpose
strings for three device permissions:

- `NSCameraUsageDescription`: scans identity recovery QR codes during device
  restore and captures optional contact avatar photos.
- `NSPhotoLibraryUsageDescription`: selects an existing photo as a contact
  avatar.
- `NSPhotoLibraryAddUsageDescription`: saves newly captured contact avatar
  photos to the photo library when requested.

### Export Compliance Status

[`ios/App/App/Info.plist`](../ios/App/App/Info.plist) currently sets
`ITSAppUsesNonExemptEncryption` to `false`. However, Tearleads implements
strong end-to-end and at-rest cryptography across its Rust core and native
storage:

- **Key encapsulation:** ML-KEM-1024 (FIPS 203)
- **Digital signatures:** ML-DSA-87 (FIPS 204)
- **Symmetric encryption:** AES-256-GCM (content keys, blobs, and manifests)
- **Local database encryption:** SQLite3MultipleCiphers (ChaCha20)

Before submitting to the App Store, release owners must verify export-control
eligibility (EAR Category 5 Part 2 publicly available / open-source or
mass-market exemption, BIS self-classification and annual reporting obligations,
and any French ANSSI / country-specific encryption declarations) and confirm
that `ITSAppUsesNonExemptEncryption` matches the App Store Connect export
compliance answers.

### Physical-Device Demo Recording Checklist (iOS)

Capture a short screen recording on a physical iPhone (iOS 18+) demonstrating:

1. Cold launch through passwordless identity creation (no login wall and no
   test-system warning banner).
2. Creating an encrypted note and playing an audio attachment with the screen
   locked / app backgrounded (demonstrating `UIBackgroundModes: audio`).
3. Opening the camera scanner or avatar capture flow so the system permission
   prompt and in-app use are clearly shown.
4. Enabling opt-in background sync in settings (`fetch` / `processing`).
5. Opening **Org Manager → Billing** on a personal organization (StoreKit
   purchase sheet and restore) and on a custom organization (confirming no
   external web/browser steering copy).
6. Resetting device storage cleanly via **Identity Manager**.

## Google Play Console Packet

### Store Listing, Data Safety, and App Access

[`fastlane/lanes/android.rb`](../fastlane/lanes/android.rb) uploads binaries
with `skip_upload_metadata: true`, `skip_upload_changelogs: true`,
`skip_upload_images: true`, and `skip_upload_screenshots: true`. Maintain all
Play Console metadata manually before promoting beyond the `internal` track:

- **Store listing:** title, short/full descriptions, feature graphic, phone and
  tablet screenshots (generated without the test-system warning strip), support
  contact, and live privacy policy URL.
- **Data Safety form:** align every declared data type, linkage, and purpose
  with [`ios/App/App/PrivacyInfo.xcprivacy`](../ios/App/App/PrivacyInfo.xcprivacy)
  and the published privacy policy (User ID, Device ID, Purchase History,
  encrypted User Content, optional Crash and Diagnostic data when telemetry is
  opted in, and connection metadata; no third-party ad tracking).
- **App Access:** declare that all app functionality is accessible without
  special credentials via first-launch passwordless onboarding, and note how to
  exercise Play Billing on a personal organization.

### Foreground Service (`FOREGROUND_SERVICE_MEDIA_PLAYBACK`) and Notifications

[`android/app/src/main/AndroidManifest.xml`](../android/app/src/main/AndroidManifest.xml)
declares `FOREGROUND_SERVICE` and `FOREGROUND_SERVICE_MEDIA_PLAYBACK` for
`BackgroundAudioService` (`MediaSessionService` with
`android:foregroundServiceType="mediaPlayback"`):

- **Play Console declaration:** explain that `BackgroundAudioService` runs only
  during user-initiated audio playback of encrypted media attachments, stops
  automatically when playback ends or the task is removed while idle, and
  exposes standard Media3 Lock Screen / Quick Settings transport controls.
  Attach a short physical-device screen recording showing playback starting and
  continuing in the background.
- **Android 13+ (`POST_NOTIFICATIONS`) review:** `AndroidManifest.xml` does not
  request `android.permission.POST_NOTIFICATIONS`. On Android 13+ (API 33+),
  verify on a physical device that Media3 `MediaSessionService` media controls
  remain visible in Quick Settings / lock screen while audio plays in the
  background and that Play Console review raises no foreground-service
  notification issues.

### `targetSdk = 37` Play Upload Check

[`android/variables.gradle`](../android/variables.gradle) pins
`compileSdkVersion = 37` and `targetSdkVersion = 37`. Before promoting an AAB
to production, verify with `validate_only:true` (or an internal track upload)
that Google Play Console accepts API 37 target binaries without rejecting a
preview SDK level.

## Pre-Submission Artifact and Accessibility QA Checklist

Complete every check before submitting a production release (tracking issues:
`#2248` and `#4528`):

### Archive, IPA, and AAB Verification

- [ ] Production web bundle built with `VITE_SHOW_TEST_SYSTEM_WARNING=false`
  and verified free of the pre-GA test-system warning banner.
- [ ] Release Capacitor config (`capacitor.config.json`) has no `server.url`
  live-reload entry and matches `com.tearleads.app`.
- [ ] iOS archive (`./scripts/release/buildIosRelease.sh`) succeeds with
  committed `Package.resolved` pins, bundled `PrivacyInfo.xcprivacy`, and
  verified `tearleads_native_*` Mach-O exports in `Tearleads.ipa`.
- [ ] Android bundle (`./scripts/release/buildAndroidRelease.sh`) stamps
  `tearleadsVersionCode` automatically via `build_release`; export
  `ANDROID_VERSION_NAME=<x.y.z>` (or pass `-PtearleadsVersionName=<x.y.z>` to
  Gradle) when overriding the default `"1.0"` `versionName`. Confirm the bundle
  signs with `tearleads-upload.keystore` (never
  `-PtearleadsAllowDebugSigning=true`) and passes 16 KB page alignment,
  `arm64-v8a`/`x86_64` native library, `mapping.txt`, and
  `native-debug-symbols.zip` verification on `app-release.aab`.

### VoiceOver (iOS) and TalkBack (Android) QA

- [ ] First-launch onboarding, main Explorer navigation, bottom launcher sheet,
  and tablet rail are reachable in logical swipe order with clear accessible
  names and roles.
- [ ] Dialogs and sheets trap focus while open, close cleanly via escape/back
  or close button, and return focus to the invoking control.
- [ ] Interactive controls meet 44x44 pt (iOS) / 48x48 dp (Android) touch
  target guidelines and remain legible at Dynamic Type / large font scales.
- [ ] **Org Manager → Billing** announces plan prices, active status, and
  restore/manage actions cleanly under VoiceOver and TalkBack, with zero
  external web/browser purchase prompts on iOS.
- [ ] Recovery key backup, QR scanning fallback (passphrase entry), and device
  reset flows are operable end to end with assistive technologies enabled.
