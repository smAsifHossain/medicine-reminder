# Med Check

Med Check is a web and native Android medication tracker. Android can speak reminders from a previously synced schedule even when the phone is offline. The server checks for unconfirmed doses and creates alerts for guardians approved by the patient.

A dose report records what the patient says happened. An unconfirmed dose means the server has not received a report. Alerts ask guardians to check in with the patient. The app does not recommend treatment or calculate a new dose.

## What you can do

- Register and sign in with Google. Web sessions use an opaque, server-side session and a Secure, HttpOnly, SameSite cookie. Android uses a one-time browser connection and an encrypted local session.
- Enter fixed daily or selected-day schedules with a labeled strength, prescribed quantity, time zone and response window. Schedule edits apply to future doses. Use the web dashboard to edit a schedule and invite, change or remove guardians.
- Hear a chime and spoken reminder on Android. Enable **Schedule alarms on this phone**, grant precise alarms, and choose whether speech includes medication details. The private mode is the default.
- Report a dose taken, taken in a different amount, or skipped. Android queues offline reports and shows sync conflicts. Snoozing does not extend the guardian response window.
- Accept a guardian invitation on the invited Google account. Enable push on your guardian Android and queue a test alert. Open the Android or web inbox to acknowledge an alert and record a check-in.
- Sign out or delete your cloud account from the web dashboard. A sign-in following a deletion creates a new account with no previous cloud records.

## Development

Requirements: Node 24 or later, JDK 17, Gradle 8.11.1, Android SDK 35, and the Android 35.0.0 build tools.

    npm ci
    npm test
    npx wrangler d1 migrations apply medicine-reminder --local
    npm run dev
    gradle -p android lintDebug assembleDebug

The web dashboard is served by the Worker. Google sign-in requires Firebase configuration and an authorized web origin. The Node tests exercise the Worker against a SQLite database using synthetic accounts, with no cloud credentials. The debug APK is intended for developer testing and allows entering your own HTTPS Worker URL.

## Deploy on the free plans

1. Create a D1 database on Cloudflare Workers Free and set its ID in wrangler.jsonc. The checked-in ID belongs to the original deployment. Replace it when deploying to another account.
2. Create a Firebase Spark project. Enable Google sign-in, add the web app and authorize its deployed Worker hostname under Authentication settings. Register the Android app ID org.medcheck.reminder. Add the project’s web configuration to FIREBASE_WEB_CONFIG and the Android configuration (appId, apiKey, projectId and messagingSenderId) to FIREBASE_ANDROID_CONFIG as JSON strings. These are client config values.
3. Enable the Firebase Cloud Messaging HTTP v1 API. Provide a service account with send permission as the Worker secret FCM_SERVICE_ACCOUNT using Wrangler. Store the JSON in secret storage. The service account key must never be checked into Git.
4. Set PUBLIC_ORIGIN to the deployed HTTPS origin. Run the remote D1 migration, deploy with Wrangler, and check /api/health after the scheduled task has run. The Worker checks once a minute. Scheduling and push delivery can be delayed by the platform.
5. Test sign-in, Android pairing, a locked-screen offline spoken alarm, an invite and push on a separate guardian device, one unconfirmed dose, one confirmed dose and a late correction. Confirm a removed guardian loses access. Use synthetic schedules for these checks.
6. Create a stable release signing key and a protected backup. Set repository secrets ANDROID_KEYSTORE_BASE64, ANDROID_KEYSTORE_PASSWORD, ANDROID_KEY_ALIAS and ANDROID_KEY_PASSWORD. Push the reviewed tag, then run **Publish signed Android APK** with the tag and deployment URL. The workflow checks the signature and attaches an APK and SHA-256 checksum to a draft GitHub release. Publish it after the deployed two-device check passes. Register the package and signing key for compatible installs where Android developer verification applies. A paid Play Console account is outside the free deployment.

## Behavior to test on real phones

- Reboot and app updates rebuild pending alarms after unlock. Force stop, revoked permissions, muted channels, idle behavior and device manufacturer restrictions can interrupt reminders. Reopen the app and run a test alarm after changing settings.
- A saved schedule can become stale offline. The app switches to generic speech after 24 hours without a successful sync, and it has about one week of future doses. Open the app after editing, stopping or changing time zones.
- A repeated local time is scheduled once, at its first occurrence. A skipped clock hour produces no occurrence. Review times around daylight saving changes.
- When an offline report arrives after escalation, the inbox updates to show the reported outcome. Dismissing, snoozing or acknowledging an alert leaves the intake unchanged.
- Guardian push requires permission and compatible Google Play services. One Android push device is registered per account at a time. The web inbox remains available. An accepted push means Firebase took the request, while acknowledgment requires a person to interact with the app.
- Keep a small cohort on the free plans. Check Cloudflare usage and scheduler health before inviting more users. Android access expires after 30 days and requires reconnecting the same Google account. Use push and check-in status as a convenience alongside your normal care arrangements.
