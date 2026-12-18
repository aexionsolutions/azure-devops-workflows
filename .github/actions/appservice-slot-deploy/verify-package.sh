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
if ! curl -fsS --connect-timeout 10 --max-time 30 "$VURL" |
    node -e '
      let body;
      try { body = JSON.parse(require("node:fs").readFileSync(0, "utf8")); }
      catch { process.exit(1); }
      if (body?.packageVersion !== process.env.EXPECT || body.version !== process.env.EXPECT) process.exit(1);
    '; then
  echo "The running API did not confirm package $EXPECT." >&2
  exit 1
fi
echo "Running API package verified: $EXPECT."
