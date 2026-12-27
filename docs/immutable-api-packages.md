# Immutable Linux .NET API deployment

The API workflow previously set `WEBSITE_RUN_FROM_PACKAGE=1` when requested,
but its composite action deleted that setting before Linux ZIP upload. Thus
an opted-in API still extracted its new DLLs over the running application's
files. Preserve the setting and let Kudu mount the completed ZIP instead.

RavenXpress Dev provides a concrete investigation lead: invalid executable/DLL
metadata errors surfaced while formatting exception stacks during several API
promotions (4, 5 and 7 November 2026). On 7 November they occurred at
09:18:18–09:18:23 UTC, within promotion 42358916300 and before the explicit
09:18:34 restart. These are correlated observations, not a controlled
reproduction proving that every intermittent timeout has this cause.

Microsoft documents why extracted deployment can expose partially updated files:
https://learn.microsoft.com/en-us/azure/app-service/deploy-run-package

## Caller and operational requirements

- Opt in with `run-from-package: 'true'` on the API reusable workflow and pin
  `shared_ref` and the reusable workflow reference to the same reviewed version.
- Linux opt-in requires a confirmed `DOTNETCORE` runtime and no Node cleanup.
  Existing Windows OneDeploy remains supported; Node defaults to extraction.
- API application files become read-only. Keep uploads, keys and generated
  output outside `wwwroot` (for example, the existing blob storage/key services).
- Supply `expect-version` as the release label without its leading `v`. Provide
  a production `version-url` or a health URL ending in `/healthz`. For a slot,
  provide the staging health URL ending in `/healthz` too. The verifier derives
  the slot's own `/_meta` URL so production cannot certify staging.

## What counts as a successful deployment

On Linux, the upload step compares the package settings with the target and
writes only the differences, in one write. Such a write makes Azure replace
the SCM container some time later; an upload in progress is then stopped. The
step therefore waits until a different SCM process has answered for ten seconds,
for at most ten minutes. Unchanged settings, as on a second attempt with the same
release, are not written and need no replacement. Without a confirmed replacement
nothing is uploaded; when the SCM cannot be asked at all, nothing is written
either. A first deployment can have no Kudu
history (HTTP 404). A failed baseline lookup stops the upload. After upload,
the action waits for a new deployment ID, status 4 and `complete: true`.
It then explicitly restarts that target once before warm-up. The later
traffic step leaves settings alone. Node extraction and Windows OneDeploy
keep their own restart behaviour.

With package mode and an expected version, return JSON such as
`{"version":"1.2.3","packageVersion":"1.2.3"}`. The API reads `version` from
`BUILD_VERSION` and derives `packageVersion` from the published assembly's
informational version, preserving prerelease suffixes and omitting build
metadata. Both strings must match exactly. Staging must pass before a swap.
Production must pass after warm-up, including deployments without a slot.
During restart a healthy old process can still answer. The verifier polls the
same target up to 13 times with a 10-second pause and a three-minute budget.
It never repeats an upload, restart or swap. A sustained mismatch fails the job.
The API preprod parity check uses both fields too. A healthy endpoint or an
app setting alone cannot establish which release is serving requests.

Before upgrading, confirm the caller and intended rollback packages expose
both fields. A legacy package without `packageVersion` fails verification.
Keep the earlier workflow pin available for rollback and independently
verify the running build if a legacy rollback is necessary. On plans with
no staging slot, a failed verification stops the workflow after deployment.
It cannot undo that deployment automatically.

The local Linux tests simulate Kudu, application settings, restart failures
and mismatched metadata. Validate the actual mount and version on a
non-production target before wider rollout.
