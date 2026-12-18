#!/usr/bin/env bash
set -euo pipefail

# Before the swap only staging can attest to the new package.
if [ "$STAGING" = true ]; then
  WARM="$STAGING_WARM"
  VURL=""
fi
if [ -z "$VURL" ] && [[ "${WARM%%\?*}" == */healthz ]]; then
  base=${WARM%%\?*}
  VURL="${base%/healthz}/_meta"
fi
if [ -z "$VURL" ] || [ -z "$EXPECT" ]; then
  echo 'Immutable API verification needs an expected version and a metadata endpoint for this target.' >&2
  exit 1
fi

# A healthy old process can read the new BUILD_VERSION. Only a matching
# assembly version proves it is serving the requested release.
deadline=$((SECONDS + 180))
for ((attempt = 1; attempt <= 13; attempt++)); do
  remaining=$((deadline - SECONDS))
  if (( remaining <= 0 )); then break; fi
  if curl -fsS --connect-timeout 10 --max-time "$((remaining < 30 ? remaining : 30))" "$VURL" |
      node -e '
        let body;
        try { body = JSON.parse(require("node:fs").readFileSync(0, "utf8")); }
        catch { process.exit(1); }
        if (body?.packageVersion !== process.env.EXPECT || body.version !== process.env.EXPECT) process.exit(1);
      '; then
    echo "Running API package verified: $EXPECT."
    exit 0
  fi
  if (( attempt == 13 || SECONDS + 10 >= deadline )); then break; fi
  echo "Waiting for the running API to report package $EXPECT. Retrying in 10 seconds."
  sleep 10
done
echo "The running API did not confirm package $EXPECT. Both version and packageVersion must match." >&2
exit 1
