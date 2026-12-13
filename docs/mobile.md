# Mobile app (Android and iOS)

The mobile app is this same Next.js app, exported as static files and
wrapped with [Capacitor](https://capacitorjs.com). The screens run on the
phone; all data comes from your deployed website's API, and sign-in and
realtime go straight to Supabase, as on the website.

## How it works

- `npm run mobile:build` copies the project to `.mobile-build/`, leaves
  out what needs a server (`src/app/api`, the `/r` and `/join` pages,
  the link-preview image, middleware and instrumentation), and runs
  `next build` there as a static export into `.mobile-build/out`.
- The app calls `/api/...` on `MOBILE_API_BASE_URL` and sends the
  signed-in user's Supabase access token as `Authorization: Bearer`.
  The website accepts that token on its API, and answers the app's
  origins (`capacitor://localhost`, `https://localhost`,
  `http://localhost`) with CORS headers. Webhooks and cron routes are
  untouched.
- The session is kept in the app's local storage instead of cookies.
- The language is chosen on the phone, with the same language menu in
  the header, and kept on the phone.
- Pages for one broadcast, flow or automation take the id as `?id=`
  (`/broadcasts/view?id=…`), because a static export can't hold a page
  per id. Old links like `/broadcasts/<id>` redirect on the website.
- Embedded Signup (connecting WhatsApp with Facebook) can't run in the
  app. When the website has it set up, Settings → WhatsApp shows
  "Connect on the website", which opens the website's WhatsApp settings
  in the phone's browser window (`@capacitor/browser`). The app reloads
  the connection when that window closes or the app comes back.
- Offline: every read from Supabase that succeeds is also kept on the
  phone (Cache Storage, the 200 most recent, up to 2 MB each; see
  `src/lib/mobile/offline-cache.ts`). With no connection, the saved
  copy of the same read is shown and a bar at the top of every page
  says so, with a Retry button. Writes are never saved or faked: sending
  a message offline fails as before. Saved copies belong to the user
  who read them and are cleared on sign-out.

## Not in the app yet

- Invite links (`/join/...`) and short links (`/r/...`): they open on
  the website.
- Sending while offline (a send queue).

## WhatsApp calls on the phone

Calls are answered in the app the same way as on the website. On
Android the phone also rings when the app is closed or the phone is
locked, with Answer and Decline on the lock screen, and keeps the
call's audio when the app goes to the background.

- **Ring this phone for calls** in Settings > Calls turns ringing on
  or off for that phone only. It's on by default for owners, admins,
  agents and repliers; viewers never ring.
- Decline on the phone's notification silences that phone only. The
  rest of the team keeps ringing until someone answers or the caller
  hangs up.
- iPhones don't ring while the app is closed. That needs Apple's VoIP
  push, which needs a paid Apple Developer account. The app still
  answers calls while it's open.

Ringing uses Firebase Cloud Messaging, which is free:

1. In the [Firebase console](https://console.firebase.google.com),
   create a project and add an Android app with the app id
   (`app.peter2.mobile`, or your own).
2. Download `google-services.json` into `android/app/`, then build the
   app again. Without it the app works but never rings.
3. In the Firebase project's settings, under Service accounts, make a
   new private key. Put the whole JSON file in the website's
   `FIREBASE_SERVICE_ACCOUNT` environment variable, as it is or
   base64-encoded, and redeploy.
4. Run `supabase/migrations/081_push_devices.sql`.

On Android 14 and later, the phone may ask to allow full-screen
notifications before a call can show on the lock screen. Settings >
Calls in the app links to that setting when it's off.

## Build

Needs Node 22 or later for the Capacitor CLI, plus Android Studio for
Android and Xcode on a Mac for iOS.

1. Deploy the website as usual, with Vercel's deployment protection
   turned off for the production address (the app can't pass it).
2. Set these in your shell or `.env.local`:

   ```sh
   MOBILE_API_BASE_URL=https://crm.example.com
   NEXT_PUBLIC_SUPABASE_URL=https://your-project.supabase.co
   NEXT_PUBLIC_SUPABASE_ANON_KEY=your-anon-key
   ```

   `NEXT_PUBLIC_APP_LOCALE` sets the app's first language, as on the
   website.

3. Build the web files and copy them into the native projects:

   ```sh
   npm run mobile:sync
   ```

4. Open and run:

   ```sh
   npx cap open android   # Android Studio
   npx cap open ios       # Xcode
   ```

Run `npm run mobile:sync` again after every change to the app code.

## Before publishing

- Change the app id (now `app.peter2.mobile`) to your own
  reverse-domain id in three places: `appId` in `capacitor.config.ts`,
  `applicationId` in `android/app/build.gradle`, and the
  Bundle Identifier in Xcode. Stores tie the id to the app for good.
- Add your icons and splash screens (for example with
  `@capacitor/assets`).
- Permissions already set: microphone, notifications, full-screen
  call notifications and a microphone foreground service for calls on
  Android, and microphone, camera and
  photo library descriptions on iOS (`Info.plist`).

## Capacitor version

The projects use Capacitor 8. Capacitor 9 needs Node 24; to move to
it, run `npx cap migrate` with Node 24 installed.
