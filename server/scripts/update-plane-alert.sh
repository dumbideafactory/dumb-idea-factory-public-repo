#!/usr/bin/env bash
# Refresh the bundled plane-alert-db classification datasets.
# These are point-in-time snapshots (military / police / government aircraft,
# matched by ICAO hex). Run occasionally to pick up new entries.
#
# Source: https://github.com/sdr-enthusiasts/plane-alert-db  (ODbL 1.0)
set -e
cd "$(dirname "$0")/../data"
BASE="https://raw.githubusercontent.com/sdr-enthusiasts/plane-alert-db/main"
for f in plane-alert-mil plane-alert-pol plane-alert-gov; do
  echo "Updating ${f}.csv ..."
  curl -fsSL "${BASE}/${f}.csv" -o "${f}.csv"
  echo "  $(wc -l < "${f}.csv") rows"
done
echo "Done. Restart the server to load the refreshed data."
