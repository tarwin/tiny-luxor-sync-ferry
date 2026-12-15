#!/bin/sh
# Run a second Ferry on this Mac, as if it were another desktop: its own app id, data folder and keychain entry.
# Usage (from ferry/): sh scripts/second-copy.sh   → opens "Ferry B" next to your normal Ferry.
set -e
here="$(cd "$(dirname "$0")/.." && pwd)"
copy="$here/../.ferry-b"
mkdir -p "$copy"
rsync -a --delete --exclude .build --exclude scripts "$here/" "$copy/"
sed -i '' -e 's/"title": "Ferry"/"title": "Ferry B"/' -e 's/"id": "app.tinysync.ferry"/"id": "app.tinysync.ferry.b"/' "$copy/tinyjs.json"
cd "$copy" && exec tinyjs dev
