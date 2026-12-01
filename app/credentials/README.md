# Store keys

This folder holds the key files that send builds to the App Store and Google Play. Nothing
in it is committed except this note: `app/.gitignore` keeps everything else out, whatever
the files are called.

## The simple way: let EAS keep the key

```
eas submit --platform ios --profile production
```

The first time, it asks you to sign in to Apple and offers to make an App Store Connect key
and keep it for you. Then there is nothing to store here and nothing to write in `eas.json`.

## Your own key file

Use one when builds must be sent without signing in to Apple, for example from a build
server.

1. Make the key in App Store Connect: Users and Access, Integrations, App Store Connect API.
   It can be downloaded only once.
2. Put it in this folder as `AuthKey_<key id>.p8`.
3. In your own copy of `eas.json`, under `submit.production.ios`, add four lines:
   - `ascAppId`: the app's number in App Store Connect (App Information calls it Apple ID).
   - `ascApiKeyPath`: the file, as `./credentials/AuthKey_<key id>.p8`.
   - `ascApiKeyId`: the key id, the part of the file name after `AuthKey_`.
   - `ascApiKeyIssuerId`: the Issuer ID, shown on the page where the key was made.

## Android

The Google Play service account file goes in this folder too. Name it in your `eas.json`
under `submit.production.android.serviceAccountKeyPath`.

## Before you edit eas.json

`eas.json` is part of what a build is. After an edit the next release has to be a new store
build, not an over-the-air update, so edit it when you are making a new build anyway.
`node scripts/ota.js --check` shows whether an update can still go out.

## Not here

The server's keys, the Apple Maps key among them, live with the server. App Store Connect
rejects them.

## A lost key file

It cannot be downloaded again. Revoke it in App Store Connect and make a new one.
