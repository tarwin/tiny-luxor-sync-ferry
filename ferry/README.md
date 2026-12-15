# Ferry

A TinyJS desktop app for notes and images that syncs between your desktops through a Luxor Sandbox.

- Each desktop keeps everything in its own SQLite file; images are files named by their SHA-256.
- A sync starts a small Luxor Sandbox with your space's storage volume attached, pushes this desktop's changes,
  merges them into the cloud SQLite file, pulls everyone else's, swaps any missing images, and shuts down.
- When two desktops edit the same note, the later edit wins on every copy.
- Your Luxor API key is stored in the system keychain. Nothing else is needed: no server, no hub.

## Run

```sh
tinyjs dev                    # your Ferry
sh scripts/second-copy.sh     # "Ferry B": a second desktop on the same Mac, with its own data
```

Open Settings in each, paste your Luxor key, and keep the same space name. Ferry syncs when you change something,
when the window gains focus, every two minutes while focused, and when you click the sync status.

## How it talks to Luxor

TinyJS backends run on txiki.js, which has `fetch` but no Node HTTP/2 module, so Ferry does not use the Luxor SDK.
`src/backend/sync/luxor.js` calls Luxor's API with the Connect protocol over plain `fetch`, including the streaming
`Run` call (Connect puts the final status in the body, so no HTTP trailers are needed).

## Files

| file | what |
|---|---|
| `src/backend/main.js` | the app's API: add, edit, delete, images, settings, sync |
| `src/backend/sync/core.js` | last-writer-wins sync core; runs on txiki.js here and on Node in the sandbox |
| `src/backend/sync/agent.js` | the cloud side: one merge per sync, inside the sandbox |
| `src/backend/sync/engine.js` | one sync, start to finish |
| `src/backend/sync/luxor.js` | Luxor client on plain `fetch` |
| `src/backend/sync/agent-src.js` | generated; run `node scripts/gen-agent.mjs` after editing `core.js` or `agent.js` |
| `test/engine-live.mjs` | live two-desktop test against real Luxor |

Live test (uses Luxor credits, leaves a `ferry-test-…` volume to delete):

```sh
node --env-file=../.env ../scripts/with-env.mjs tjs run test/engine-live.mjs
```
