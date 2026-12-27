#!/usr/bin/env bash
set -euo pipefail

RG="${RG:-}"
APP="${APP:-}"
SLOT="${SLOT:-}"
PACKAGE="${PACKAGE:-}"
DEPLOY_TIMEOUT_MINUTES="${DEPLOY_TIMEOUT_MINUTES:-10}"
SCM_SETTLE_SECONDS="${SCM_SETTLE_SECONDS:-45}"
CLEAN_NODE_RUNTIME="${CLEAN_NODE_RUNTIME:-false}"
RUN_FROM_PACKAGE="${RUN_FROM_PACKAGE:-false}"
action_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)

if [ -f "$RUNNER_TEMP/deploy_fail.txt" ]; then
  echo 'Skipping upload because deployment preparation failed.'
  exit 0
fi

if [ -z "$RG" ] || [ -z "$APP" ] || [ -z "$PACKAGE" ]; then
  echo "Missing RG/APP/PACKAGE environment variables" >&2
  echo "deploy missing-inputs" > "$RUNNER_TEMP/deploy_fail.txt"
  exit 0
fi

case "$DEPLOY_TIMEOUT_MINUTES" in
  ''|*[!0-9]*) DEPLOY_TIMEOUT_MINUTES=10 ;;
esac
if [ "$DEPLOY_TIMEOUT_MINUTES" -lt 1 ]; then
  DEPLOY_TIMEOUT_MINUTES=1
fi
case "$SCM_SETTLE_SECONDS" in
  ''|*[!0-9]*) SCM_SETTLE_SECONDS=45 ;;
esac

if [ ! -f "$PACKAGE" ]; then
  echo "Package not found: $PACKAGE" >&2
  echo "deploy package-not-found" > "$RUNNER_TEMP/deploy_fail.txt"
  exit 0
fi

if [ "$CLEAN_NODE_RUNTIME" = true ]; then
  # Never clear runtime artifacts for a source-only, incomplete or non-Next zip.
  mkdir -p _logs
  if ! unzip -Z1 "$PACKAGE" > _logs/package-files.txt ||
     ! grep -Fxq '.next/BUILD_ID' _logs/package-files.txt ||
     ! grep -q '^node_modules/' _logs/package-files.txt ||
     ! grep -Eq '^(next-server|server)\.js$' _logs/package-files.txt; then
    echo 'Runtime cleanup requires a complete prebuilt Next standalone package.' >&2
    echo 'deploy invalid-next-package' > "$RUNNER_TEMP/deploy_fail.txt"
    exit 0
  fi
fi

target="production"
slot_args=()
if [ -n "$SLOT" ]; then
  target="slot-$SLOT"
  slot_args=(--slot "$SLOT")
fi

mkdir -p _logs
timeout_seconds=$((DEPLOY_TIMEOUT_MINUTES * 60))
poll_interval_seconds=10
az_timeout_ms=$((timeout_seconds * 1000))
start_log_file="_logs/deploy-${target}-start.log"
kudu_latest_file="_logs/${target}-kudu-latest.json"
kudu_log_file="_logs/${target}-kudu-latest-log.json"
package_size_bytes=$(stat -c%s "$PACKAGE" 2>/dev/null || wc -c < "$PACKAGE" | tr -d ' ')

user=$(az webapp deployment list-publishing-credentials -g "$RG" -n "$APP" "${slot_args[@]}" --query publishingUserName -o tsv 2>"_logs/${target}-publishing-user.err" || true)
pass=$(az webapp deployment list-publishing-credentials -g "$RG" -n "$APP" "${slot_args[@]}" --query publishingPassword -o tsv 2>"_logs/${target}-publishing-password.err" || true)
linux_fx_version=$(az webapp config show -g "$RG" -n "$APP" "${slot_args[@]}" --query linuxFxVersion -o tsv 2>"_logs/${target}-linuxfx.err" || true)
deploy_mode="onedeploy"
if [ -n "$linux_fx_version" ]; then
  deploy_mode="zipdeploy"
fi
if [ "$CLEAN_NODE_RUNTIME" = true ] && [[ "$linux_fx_version" != NODE\|* ]]; then
  echo 'Runtime cleanup is only supported for a confirmed Linux Node app.' >&2
  echo 'deploy invalid-cleanup-runtime' > "$RUNNER_TEMP/deploy_fail.txt"
  exit 0
fi
if [ "$RUN_FROM_PACKAGE" != true ] && [ "$RUN_FROM_PACKAGE" != false ]; then
  echo 'run-from-package must be true or false.' >&2
  echo 'deploy invalid-package-mode' > "$RUNNER_TEMP/deploy_fail.txt"
  exit 0
fi
if [ "$RUN_FROM_PACKAGE" = true ] && [ "$deploy_mode" = zipdeploy ] && { [[ "$linux_fx_version" != DOTNETCORE\|* ]] || [ "$CLEAN_NODE_RUNTIME" = true ]; }; then
  echo 'Immutable package deployment requires a confirmed Linux .NET app without Node runtime cleanup.' >&2
  echo 'deploy invalid-immutable-runtime' > "$RUNNER_TEMP/deploy_fail.txt"
  exit 0
fi

if [ -n "$user" ] && [ -n "$pass" ]; then
  echo "::add-mask::$user"
  echo "::add-mask::$pass"
fi

kudu_base="https://${APP}.scm.azurewebsites.net"
if [ -n "$SLOT" ]; then
  kudu_base="https://${APP}-${SLOT}.scm.azurewebsites.net"
fi

# Configure only the upload target. Swapping or warming it later must not
# rewrite the settings or trigger another recycle.
package_settings=(WEBSITE_RUN_FROM_PACKAGE=1)
if [ -n "${API_ENVIRONMENT:-}" ] && [ -n "${EXPECT_VERSION:-}" ]; then
  package_settings+=("BUILD_VERSION=$EXPECT_VERSION" "ENV=$API_ENVIRONMENT")
fi

# Parse the same Kudu fields on hosted runners and in local checks, including
# when no provisioningState is returned. Only a boolean true means complete.
read_deployment() {
  node -e '
    try {
      const row = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
      for (const field of [row.id, row.status, row.provisioningState, row.complete === true, row.status_text]) {
        console.log(String(field ?? "").replace(/[\r\n]/g, " "));
      }
    } catch { process.exit(1); }
  ' "$1"
}

previous_deployment_id=""
if [ -n "$user" ] && [ -n "$pass" ]; then
  before_file="_logs/${target}-kudu-before.json"
  before_http=""
  if before_http=$(curl -fsS --connect-timeout 10 --max-time 30 -w '%{http_code}' -u "$user:$pass" "$kudu_base/api/deployments/latest" -o "$before_file" 2>"_logs/${target}-kudu-before.err"); then
    mapfile -t before < <(read_deployment "$before_file")
    previous_deployment_id="${before[0]:-}"
  fi
  if [ -n "$previous_deployment_id" ]; then
    echo "Previous Kudu deployment id: $previous_deployment_id"
  elif [ "$RUN_FROM_PACKAGE" = true ] && [ "$deploy_mode" = zipdeploy ] && [ "$before_http" != 404 ]; then
    # A first deployment has no history. A transient error must not let
    # the previous successful deployment stand in for this one.
    echo "deploy baseline-failed $target" > "$RUNNER_TEMP/deploy_fail.txt"
    exit 0
  fi
fi

if [ "$RUN_FROM_PACKAGE" = true ] && [ "$deploy_mode" = zipdeploy ]; then
  # Outside the captured upload log, so that the runner masks the SCM credentials.
  if ! node "$action_dir/prepare-api-settings.cjs"; then
    echo "deploy settings-preparation-failed $target" > "$RUNNER_TEMP/deploy_fail.txt"
    exit 0
  fi
fi

echo "Starting async package deployment for $PACKAGE to $APP ($target)."
echo "Package size: ${package_size_bytes} bytes. Upload + completion timeout: ${DEPLOY_TIMEOUT_MINUTES}m ..."
echo "Detected App Service runtime: ${linux_fx_version:-<windows/unknown>}; deploy mode: $deploy_mode."
deadline=$((SECONDS + timeout_seconds))
set +e
if [ "$deploy_mode" = "zipdeploy" ]; then
  if [ -z "$user" ] || [ -z "$pass" ]; then
    echo "Linux zipdeploy requires publishing credentials, but none were returned." >"$start_log_file"
    status=1
  else
    (
      set -e
      settings_marker="$RUNNER_TEMP/appservice-${APP}-${SLOT:-production}-settings-ready"
      if [ "$RUN_FROM_PACKAGE" = true ]; then
        # Kudu stores the ZIP in SitePackages and switches the mounted package.
        # Never overwrite DLLs still being lazily read by the running process.
        echo 'Using an immutable Linux .NET package; wwwroot is read-only.'
      elif [ -f "$settings_marker" ]; then
        echo 'Web settings and SCM replacement were prepared before deployment; no further settings writes.'
      else
      echo "Linux App Service detected; clearing run-from-package so Kudu extracts the zip into wwwroot."
      az webapp config appsettings delete -g "$RG" -n "$APP" "${slot_args[@]}" --setting-names WEBSITE_RUN_FROM_PACKAGE --output none || true
      # A runtime-generated file can have the same timestamp as an artifact.
      # Force package files to replace those copies; this does not delete
      # application-created files outside the deployment manifest.
      az webapp config appsettings set -g "$RG" -n "$APP" "${slot_args[@]}" --settings \
        SCM_DO_BUILD_DURING_DEPLOYMENT=false SCM_ZIPDEPLOY_DONOT_PRESERVE_FILETIME=1 --output none
      if [ "$SCM_SETTLE_SECONDS" -gt 0 ]; then
        echo "Waiting ${SCM_SETTLE_SECONDS}s for App Service/SCM configuration changes to settle before zipdeploy."
        sleep "$SCM_SETTLE_SECONDS"
      fi
      fi
      if [ "$CLEAN_NODE_RUNTIME" = true ]; then
        # The command's working directory and the script's direct entry point
        # both fix the remote scope to /home/site/wwwroot. No uploads or compiled
        # pages are deleted. Zipdeploy will perform the one required restart.
        node "$action_dir/kudu-command.cjs" request "$action_dir/clean-node-runtime.sh" > "_logs/${target}-cleanup-request.json"
        curl -fsS --connect-timeout 15 --max-time 120 -u "$user:$pass" \
          -H 'Content-Type: application/json' --data-binary @"_logs/${target}-cleanup-request.json" \
          "$kudu_base/api/command" -o "_logs/${target}-cleanup-result.json"
        if ! node "$action_dir/kudu-command.cjs" result "_logs/${target}-cleanup-result.json" cleanup; then
          echo 'Generated runtime cleanup failed; not uploading the package.' >&2
          exit 1
        fi
      fi
      echo "Posting package to Kudu zipdeploy endpoint (immutable package: $RUN_FROM_PACKAGE)."
      curl -fsS --connect-timeout 30 --max-time "$timeout_seconds" -u "$user:$pass" -X POST "$kudu_base/api/zipdeploy?isAsync=true" \
        --data-binary @"$PACKAGE" \
        -D "_logs/${target}-zipdeploy-headers.txt"
    ) >"$start_log_file" 2>&1
    status=$?
  fi
else
  if [ "$RUN_FROM_PACKAGE" = true ] && [ -n "${API_ENVIRONMENT:-}" ]; then
    if ! az webapp config appsettings set -g "$RG" -n "$APP" "${slot_args[@]}" --settings "${package_settings[@]}" --output none; then
      echo "deploy settings-failed $target" > "$RUNNER_TEMP/deploy_fail.txt"
      exit 0
    fi
  fi
  timeout "${timeout_seconds}s" az webapp deploy \
    --resource-group "$RG" \
    --name "$APP" \
    "${slot_args[@]}" \
    --src-path "$PACKAGE" \
    --type zip \
    --restart true \
    --async true \
    --timeout "$az_timeout_ms" \
    --output json >"$start_log_file" 2>&1
  status=$?
fi
set -e

if [ "$status" -eq 124 ]; then
  echo "Package upload/deployment timed out after ${DEPLOY_TIMEOUT_MINUTES} minutes for $APP ($target)." >&2
  echo "deploy upload-timeout $target" > "$RUNNER_TEMP/deploy_fail.txt"
  tail -n 160 "$start_log_file" || true
  exit 0
elif [ "$status" -ne 0 ]; then
  echo "Package deployment failed for $APP ($target) with exit code $status." >&2
  echo "deploy failed $target" > "$RUNNER_TEMP/deploy_fail.txt"
  tail -n 160 "$start_log_file" || true
  exit 0
fi

echo "Async package deployment accepted for $APP ($target)."
tail -n 80 "$start_log_file" || true

if [ -z "$user" ] || [ -z "$pass" ]; then
  echo "Publishing credentials unavailable; cannot poll Kudu deployment status. Continuing to warm-up checks."
  exit 0
fi

echo "Polling Kudu deployment status at $kudu_base ..."
last_status=""
while [ "$SECONDS" -lt "$deadline" ]; do
  if curl -fsS --connect-timeout 10 --max-time 30 -u "$user:$pass" "$kudu_base/api/deployments/latest" -o "$kudu_latest_file" 2>"_logs/${target}-kudu-latest.err"; then
    mapfile -t latest < <(read_deployment "$kudu_latest_file")
    if [ "${#latest[@]}" -lt 5 ]; then
      sleep "$poll_interval_seconds"
      continue
    fi
    deployment_id="${latest[0]}"
    status_value="${latest[1]}"
    provisioning_state="${latest[2]}"
    complete="${latest[3]}"
    status_text="${latest[4]}"

    current="id=${deployment_id} status=${status_value} provisioningState=${provisioning_state} complete=${complete} ${status_text}"
    if [ "$current" != "$last_status" ]; then
      echo "Kudu deployment: $current"
      last_status="$current"
    fi

    if [ -n "$previous_deployment_id" ] && [ "$deployment_id" = "$previous_deployment_id" ]; then
      echo "Waiting for the new deployment to register in Kudu..."
      sleep "$poll_interval_seconds"
      continue
    fi

    if [ "$RUN_FROM_PACKAGE" = true ] && [ "$deploy_mode" = zipdeploy ]; then
      # Kudu can advertise success before the final completion record.
      if [ "$status_value" = 3 ] || [ "$provisioning_state" = Failed ]; then
        echo "deploy kudu-failed $target" > "$RUNNER_TEMP/deploy_fail.txt"
        exit 0
      fi
      if [ -z "$deployment_id" ] || [ "$deployment_id" = '<unknown>' ] || [ "$status_value" != 4 ] || [ "$complete" != true ]; then
        sleep "$poll_interval_seconds"
        continue
      fi
      # A settings recycle before zipdeploy mounted the previous pointer.
      # Restart once after Kudu has switched SitePackages, before any health probe.
      if ! az webapp restart -g "$RG" -n "$APP" "${slot_args[@]}" --output none; then
        echo "deploy restart-failed $target" > "$RUNNER_TEMP/deploy_fail.txt"
        exit 0
      fi
    fi

    if [ "$status_value" = "4" ] || [ "$provisioning_state" = "Succeeded" ]; then
      curl -fsS -u "$user:$pass" "$kudu_base/api/deployments/$deployment_id/log" -o "$kudu_log_file" 2>"_logs/${target}-kudu-latest-log.err" || true
      # Extracted Linux zipdeploy already restarts the container. Restarting it again
      # here cancels an in-progress cold start (observed on rx-dev-web).
      echo "Package deployment completed for $APP ($target)."
      exit 0
    fi

    if [ "$status_value" = "3" ] || [ "$provisioning_state" = "Failed" ]; then
      curl -fsS -u "$user:$pass" "$kudu_base/api/deployments/$deployment_id/log" -o "$kudu_log_file" 2>"_logs/${target}-kudu-latest-log.err" || true
      echo "Package deployment failed according to Kudu for $APP ($target)." >&2
      echo "deploy kudu-failed $target" > "$RUNNER_TEMP/deploy_fail.txt"
      exit 0
    fi
  else
    echo "Kudu latest deployment endpoint is not ready yet."
  fi

  sleep "$poll_interval_seconds"
done

curl -fsS -u "$user:$pass" "$kudu_base/api/deployments/${deployment_id:-latest}/log" -o "$kudu_log_file" 2>"_logs/${target}-kudu-latest-log.err" || true
echo "Package deployment did not complete within ${DEPLOY_TIMEOUT_MINUTES} minutes for $APP ($target)." >&2
echo "deploy completion-timeout $target" > "$RUNNER_TEMP/deploy_fail.txt"
exit 0
