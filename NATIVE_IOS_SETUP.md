# SEEN native iOS haptics

The existing GitHub Pages site remains a web app. iPhone Safari and the Add to Home Screen PWA do not expose a supported API for triggering the Taptic Engine. The native iOS wrapper is what makes the subtle navigation impact possible.

## Native implementation

- Capacitor 9.2.1 wraps the existing SEEN HTML/CSS/JavaScript screens in WKWebView.
- `@capacitor/haptics` 9.0.0 invokes the native iOS impact generator.
- Bottom navigation triggers `ImpactStyle.Light` only inside a native Capacitor build.
- The local Capacitor origin `capacitor://localhost` is included in the API's default CORS allowlist so the app can sign in and make API requests.
- The web site continues to use its original icon navigation; this adds no page swiping or navigation animation.

## Build the iOS project on a Mac

Requires Node.js 22 or later, Xcode 27, and iOS 16 or later.

```bash
npm install
npm run cap:add:ios
npm run cap:open:ios
```

For later web or plugin changes:

```bash
npm run cap:sync:ios
```

In Xcode, select the App target, open **Signing & Capabilities**, choose your Apple development Team, connect an iPhone, and run the app. The app must be installed as this native build for the haptic tap to work. A normal Safari tab or existing Add to Home Screen website remains unable to trigger the Taptic Engine.

## Automated Xcode project

The **Build SEEN iOS project** GitHub Actions workflow generates the Xcode project, syncs the native plugin, and builds the Simulator target on an Xcode 27 runner. It publishes a `SEEN-iOS-Xcode-Project` artifact. That artifact is an unsigned project, not an installable signed IPA; installing on a physical iPhone requires Xcode signing with an Apple development Team or a separately configured signing pipeline.

## Bundle identifier

The initial bundle identifier is `com.lifestylejunkie.seen`. Confirm that this ID is available and use the same ID in Apple signing/App Store setup before distributing the app.
