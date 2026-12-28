# azure-devops-workflows

**Reusable GitHub Actions workflows for Azure-based .NET + React/Next.js applications**

[![License](https://img.shields.io/badge/license-Internal-blue.svg)](LICENSE)
[![Status](https://img.shields.io/badge/status-Active-success.svg)]()

## 🎯 Purpose

This repository provides battle-tested, reusable CI/CD workflows for Azure deployments, eliminating duplication across projects and ensuring consistency.

**Currently used by**:
- [TEMS](https://github.com/aexionsolutions/tems)
- [RavenXpress](https://github.com/aexionsolutions/ravenxpress)

---

## ⚠️ Important: Required Inputs (No Defaults)

**All repo-specific paths MUST be explicitly provided** - there are NO fallback defaults to prevent silent failures.

### Why No Defaults?
- **Fail-safe**: Missing configuration fails immediately with clear errors
- **Self-documenting**: Calling workflows explicitly show their structure
- **Multi-repo safe**: Works with any project structure (TEMS, RavenXpress, etc.)
- **No hidden behavior**: No assumptions about your repository layout

### What You Must Provide:
- ✅ `js_lcov_path` - Path to lcov.info (e.g., `web/tems-portal/coverage/lcov.info`)
- ✅ `sonar_exclusions` - Files to exclude from SonarCloud analysis
- ✅ `sonar_coverage_exclusions` - Files to exclude from coverage
- ✅ `concurrency_group` - Unique build concurrency group name
- ✅ `web_directory` / `api_project` - Project paths

---

## 🚀 Quick Start

### 1. Prerequisites

- Azure subscription with OIDC configured
- GitHub repository secrets configured
- Bicep templates for infrastructure (if using infra workflows)

### 2. Use in Your Workflow

#### Example: .NET CI with SonarCloud

```yaml
name: PR CI

on:
  pull_request:
    branches: [main, dev]

jobs:
  ci:
    uses: aexionsolutions/azure-devops-workflows/.github/workflows/dotnet-ci.yml@v4.8.8
    with:
      solution: Ems.sln
      web_working_directory: web/tems-portal
      run_web_unit_tests: true
      
      # Required: Explicit lcov path (no defaults!)
      js_lcov_path: web/tems-portal/coverage/lcov.info
      
      # Required: SonarCloud exclusions (customize for your repo)
      sonar_exclusions: '**/bin/**,**/obj/**,**/node_modules/**,**/.next/**,**/coverage/**,**/.github/workflows/**,**/Program.cs'
      sonar_coverage_exclusions: '**/*.g.cs,**/*.generated.cs,**/Migrations/**,web/tems-portal/next-env.d.ts,**/*.d.ts,**/*.css,web/tems-portal/*.config.{ts,js,mjs},web/tems-portal/vitest.{config,setup}.ts,web/tems-portal/tests/**'
      sonar_infra_exclusions: 'infra/tems-infra/azure/modules/**/*.bicep,docs/tools/**'
      
      pr_number: ${{ github.event.pull_request.number }}
      pr_head: ${{ github.head_ref }}
      pr_base: ${{ github.base_ref }}
    secrets:
      SONAR_TOKEN: ${{ secrets.SONAR_TOKEN }}
      SONAR_ORG: ${{ secrets.SONAR_ORG }}
      SONAR_PROJECT_KEY: ${{ secrets.SONAR_PROJECT_KEY }}
```

#### Example: Web Deployment

```yaml
name: Build Web

on:
  push:
    tags: ['v*']

jobs:
  build:
    uses: aexionsolutions/azure-devops-workflows/.github/workflows/web-deploy.yml@v4.8.8
    with:
      web_directory: web/tems-portal           # Required: No defaults
      concurrency_group: tems-web-build        # Required: Unique per repo
```

#### Example: API Deployment

```yaml
name: Build API

on:
  push:
    tags: ['v*']

jobs:
  build:
    uses: aexionsolutions/azure-devops-workflows/.github/workflows/api-deploy.yml@v4.8.8
    with:
      api_project: backend/src/Ems.Api/Ems.Api.csproj
      unit_test_project: tests/Ems.UnitTests/Ems.UnitTests.csproj
      concurrency_group: tems-api-build        # Required: Unique per repo
```

---

## 📚 Available Workflows

For branded App Service hostnames, use the
[platform custom-domain rollout runbook](docs/platform-domain-rollout.md).

### Scheduled environment stop guard

Use the shared composite guard before automatically stopping a non-production
environment. It handles daylight-saving cron overlap with a bounded local-time
window and skips shutdown while a Start Environment or release promotion is
queued or running.

```yaml
permissions:
  actions: read

steps:
  - id: stop_guard
    uses: aexionsolutions/azure-devops-workflows/.github/actions/scheduled-stop-guard@v4.8.8
    with:
      github-token: ${{ secrets.GITHUB_TOKEN }}
      target-time: ${{ vars.AUTO_STOP_TIME_DEV || '19:00' }}
      timezone: ${{ vars.AUTO_STOP_TIMEZONE || 'Europe/London' }}

  - name: Stop dev
    if: steps.stop_guard.outputs.should_stop == 'true'
    run: ./stop-dev.sh
```

The caller job must grant `actions: read`. The default protected workflows are
`env-start.yml` and `promote-release.yml`.

| Workflow | Purpose | Required Inputs | Status |
|----------|---------|----------------|--------|
| [dotnet-ci.yml](.github/workflows/dotnet-ci.yml) | .NET build, test, coverage, SonarCloud | `js_lcov_path`, `sonar_exclusions`, `sonar_coverage_exclusions` | ✅ Ready |
| [web-ci.yml](.github/workflows/web-ci.yml) | React/Next.js lint, test | - | ✅ Ready |
| [web-e2e-ci.yml](.github/workflows/web-e2e-ci.yml) | E2E tests with Docker services (PR validation) | `solution`, `api_project`, `web_directory` | ✅ Ready |
| [web-e2e-deployed.yml](.github/workflows/web-e2e-deployed.yml) | E2E tests against deployed environments with deployed-safe Reqnroll filtering and bounded Playwright setup | `web_url`, `api_url` | ✅ Ready |
| [web-deploy.yml](.github/workflows/web-deploy.yml) | Next.js build & package | `web_directory`, `concurrency_group` | ✅ Ready |
| [api-deploy.yml](.github/workflows/api-deploy.yml) | .NET API build & package | `api_project`, `concurrency_group` | ✅ Ready |
| [deploy-template-web.yml](.github/workflows/deploy-template-web.yml) | Deploy packaged web apps to App Service with slot verification, B2C web auth settings, and diagnostics | `environment`, `app-name`, package or artifact | ✅ Ready |
| [appservice-slot-deploy.yml](.github/workflows/appservice-slot-deploy.yml) | Generic App Service ZIP deployment, warm-up, optional slot swap, and failure diagnostics | `environment`, `resource-group`, `app-name`, package or artifact | ✅ Ready |
| [azure-infra-deploy.yml](.github/workflows/azure-infra-deploy.yml) | Deploy Bicep infrastructure | `environment`, `resource_group`, `name_prefix` | ✅ Ready |

---

## 🔧 Configuration Guide

### SonarCloud Configuration

All SonarCloud paths are **required** and must match your repo structure:

#### Base Exclusions (Common for all repos)
```yaml
sonar_exclusions: '**/bin/**,**/obj/**,**/node_modules/**,**/.next/**,**/coverage/**,**/dist/**,**/out/**,**/.github/workflows/**,**/Program.cs'
```

#### Coverage Exclusions (Customize paths!)
```yaml
# TEMS Example:
sonar_coverage_exclusions: '**/*.g.cs,**/*.generated.cs,**/Migrations/**,web/tems-portal/next-env.d.ts,**/*.d.ts,**/*.css,web/tems-portal/*.config.{ts,js,mjs},web/tems-portal/vitest.{config,setup}.ts,web/tems-portal/tests/**'

# RavenXpress Example:
sonar_coverage_exclusions: '**/*.g.cs,**/*.generated.cs,**/Migrations/**,rx-web/next-env.d.ts,**/*.d.ts,**/*.css,rx-web/*.config.{ts,js,mjs},rx-web/vitest.{config,setup}.ts,rx-web/tests/**'
```

#### Infrastructure Exclusions (Optional, repo-specific)
```yaml
# TEMS:
sonar_infra_exclusions: 'infra/tems-infra/azure/modules/**/*.bicep,docs/tools/**'

# RavenXpress:
sonar_infra_exclusions: 'infra/ravenxpress-infra/**/*.bicep'

# None:
sonar_infra_exclusions: ''
```

### Concurrency Groups

Prevent concurrent builds by specifying unique concurrency groups:

```yaml
# TEMS:
concurrency_group: tems-web-build
concurrency_group: tems-api-build

# RavenXpress:
concurrency_group: ravenxpress-web-build
concurrency_group: ravenxpress-api-build
```

---

## 📖 Complete Input Reference

### dotnet-ci.yml

| Input | Required | Description | Example |
|-------|----------|-------------|---------|
| `solution` | ✅ | Path to .sln file | `Ems.sln` |
| `web_working_directory` | ❌ | Web tests directory | `web/tems-portal` |
| `run_web_unit_tests` | ❌ | Enable web tests. They run with coverage in their own `Web unit tests` job, in parallel with `API build and unit tests` | `true` |
| `js_lcov_path` | ✅ | Path to lcov.info | `web/tems-portal/coverage/lcov.info` |
| `sonar_exclusions` | ✅ | File exclusions | See examples above |
| `sonar_coverage_exclusions` | ✅ | Coverage exclusions | See examples above |
| `sonar_infra_exclusions` | ❌ | Infra exclusions | `infra/**/*.bicep` |
| `pr_number` | ❌ | PR number | `${{ github.event.pull_request.number }}` |
| `pr_head` | ❌ | PR head branch | `${{ github.head_ref }}` |
| `pr_base` | ❌ | PR base branch | `${{ github.base_ref }}` |
| `coverage_exclude_by_file` | ❌ | Files the coverage collector never instruments (coverlet `ExcludeByFile`, comma-separated globs), in the unit and integration runs | `**/Migrations/*.cs` |
| `node_version` | ❌ | Node.js version for `Web unit tests` and Sonar | `'20'` (default) |
| `job_timeout_minutes` | ❌ | Timeout for each long-running job (build and unit tests, web unit tests, each integration shard, Sonar) | `45` (default) |
| `integration_build_once` | ❌ | Pilot: build the integration test project once and have every shard run the shared build instead of building the solution itself | `false` (default) |

### web-ci.yml

| Input | Required | Description | Example |
|-------|----------|-------------|---------|
| `working_directory` | ❌ | Web project path | `rx-web` |
| `run_tests` | ❌ | Run the unit tests (`npm test`). No browsers are installed | `true` |
| `node_version` | ❌ | Node.js version | `20` |
| `job_timeout_minutes` | ❌ | Job timeout | `30` (default) |

### web-e2e-ci.yml and web-e2e-parallel-ci.yml

Two entry points to the same full-stack E2E setup (shared as composite actions), with the same inputs:

Browser jobs in both entry points and `web-e2e-deployed.yml` use `ubuntu-24.04`.
The moving `ubuntu-latest` image can advance before a caller's pinned .NET
Playwright supports it; 1.59.0 refuses Chromium installation on Ubuntu 26.04.
Build/planning jobs can still use the latest image. The action CI installs and
launches the pinned .NET browser on 24.04 to check the actual bootstrap path.

- **`web-e2e-ci.yml`**: every suite in one `Reqnroll and Playwright` job, Reqnroll first, then Playwright.
- **`web-e2e-parallel-ci.yml`**: a `Reqnroll` job and one `Playwright N of M` job per shard, each with
  its own database, API and web. Takes `playwright_shards` (1-8).

Each runs only its own jobs, so neither shows the other's jobs as skipped. (Until v5.0.0 one workflow did both, chosen
with `parallel_suites`; that input is gone: call `web-e2e-parallel-ci.yml` instead of passing `parallel_suites: true`.)

> **⚠️ IMPORTANT:** Use `repo_preset: 'tems'` for TEMS (auto-configures ports 5000/3000, database 'Tems_test'). RavenXpress can omit preset or use `repo_preset: 'ravenxpress'`.

| Input | Required | Description | Example | TEMS Preset |
|-------|----------|-------------|---------|-------------|
| `repo_preset` | ❌ | Auto-configure for known repos | `'tems'`, `'ravenxpress'` | `'tems'` ✅ |
| `solution` | ✅ | Path to .sln file | `RavenXpress.sln` | `Ems.sln` |
| `api_project` | ✅ | API .csproj path | `rx-platform/src/RavenXpress.Api/RavenXpress.Api.csproj` | `backend/Ems.Api/Ems.Api.csproj` |
| `web_directory` | ✅ | Web project path | `rx-web` | `web/tems-portal` |
| `e2e_project` | ❌ | E2E test .csproj (Reqnroll) | `tests/RavenXpress.E2E/RavenXpress.E2E.csproj` | `tests/Ems.E2E/Ems.E2E.csproj` |
| `node_version` | ❌ | Node.js version | `20` | - |
| `run_smoke_only` | ❌ | Run smoke tests only | `true` (default) | - |
| `test_filter` | ❌ | Reqnroll test filter | `@smoke`, `@regression` | - |
| `e2e_retry_attempts` | ❌ | Retry attempts for flaky tests | `1` (no retry) | - |
| `e2e_enable_video` | ❌ | Capture video recordings | `false` (default) | - |
| `enable_azurite` | ❌ | Enable Azurite emulator | `true` (default) | - |
| `seed_data_script` | ❌ | SQL seed file path | `tests/seed-data.sql` | - |
| `run_playwright_tests` | ❌ | Run Playwright tests | `true` (default) | - |
| `playwright_shards` | ❌ | `web-e2e-parallel-ci.yml` only: split Playwright across N parallel jobs (`--shard=i/N`), 1-8 | `1` (default) | - |
| `playwright_max_failures` | ❌ | Stop Playwright once N tests are still failing after their retries (`--max-failures`; per Playwright job, so per shard; tests already running finish). `0` disables | `10` (default) | - |
| `job_timeout_minutes` | ❌ | Timeout for each E2E job | `45` (default) | - |
| `postgres_db` | ❌ | Database name (override preset) | `e2e_test` | Auto: `Tems_test` |
| `api_port` | ❌ | API port (override preset) | `5100` | Auto: `5000` |
| `web_port` | ❌ | Web port (override preset) | `3100` | Auto: `3000` |

**Example: E2E tests in PR workflow**

```yaml
name: PR CI

on:
  pull_request:
    branches: [main]

jobs:
  # RavenXpress example (uses workflow defaults)
  web-e2e-rx:
    uses: aexionsolutions/azure-devops-workflows/.github/workflows/web-e2e-ci.yml@v4.8.8
    with:
      solution: RavenXpress.sln
      api_project: rx-platform/src/RavenXpress.Api/RavenXpress.Api.csproj
      web_directory: rx-web
      e2e_project: tests/RavenXpress.E2E/RavenXpress.E2E.csproj
      repo_preset: 'ravenxpress'  # Optional: Explicit preset
      run_smoke_only: true
      test_filter: '@smoke'
    secrets:
      E2E_JWT_SIGNING_KEY: ${{ secrets.E2E_JWT_SIGNING_KEY }}

  # TEMS example (use preset for auto-configuration)
  web-e2e-tems:
    uses: aexionsolutions/azure-devops-workflows/.github/workflows/web-e2e-ci.yml@v4.8.8
    with:
      solution: Ems.sln
      api_project: backend/Ems.Api/Ems.Api.csproj
      web_directory: web/tems-portal
      e2e_project: tests/Ems.E2E/Ems.E2E.csproj
      repo_preset: 'tems'  # ✅ Auto-configures ports 5000/3000, database 'Tems_test'
      run_smoke_only: true
      test_filter: '@smoke'
```

**Example: Full E2E suite on deployment**

```yaml
name: Deploy to Staging

on:
  push:
    tags: ['v*']

jobs:
  e2e-full:
    uses: aexionsolutions/azure-devops-workflows/.github/workflows/web-e2e-ci.yml@v4.8.8
    with:
      solution: RavenXpress.sln
      api_project: rx-platform/src/RavenXpress.Api/RavenXpress.Api.csproj
      web_directory: rx-web
      e2e_project: tests/RavenXpress.E2E/RavenXpress.E2E.csproj
      run_smoke_only: false  # Full test suite
      e2e_retry_attempts: 2  # Retry flaky tests
      e2e_enable_video: true  # Capture videos for debugging
      seed_data_script: tests/e2e-seed-data.sql  # Custom seed data
    secrets:
      E2E_JWT_SIGNING_KEY: ${{ secrets.E2E_JWT_SIGNING_KEY }}
```

### web-e2e-deployed.yml

| Input | Required | Description | Example |
|-------|----------|-------------|---------|
| `git_ref` | ❌ | Git ref (tag/branch/SHA) | `${{ inputs.release_tag }}` |
| `web_url` | ✅ | Deployed web URL | `https://tems-dev-web.azurewebsites.net` |
| `api_url` | ✅ | Deployed API URL | `https://tems-dev-api.azurewebsites.net` |
| `e2e_project` | ❌ | E2E test .csproj (Reqnroll) | `tests/Ems.E2E/Ems.E2E.csproj` |
| `web_directory` | ❌ | Web project path (for Playwright) | `web/tems-portal` |
| `test_filter` | ❌ | Reqnroll test filter. Defaults to deployed-safe tests. Simple tags match both NUnit `Category` and `TestCategory`; advanced VSTest filters are passed through. | `@deployed-smoke` (default) |
| `run_playwright_tests` | ❌ | Run Playwright tests | `true` (default) |
| `playwright_config` | ❌ | Playwright config file for deployed tests | `playwright.prod.config.ts` |
| `playwright_project` | ❌ | Playwright project | `chromium`, `firefox` |
| `e2e_retry_attempts` | ❌ | Retry attempts | `3` (default for deployed) |
| `playwright_retry_attempts` | ❌ | Playwright retry attempts | `2` (default) |
| `playwright_max_failures` | ❌ | Stop Playwright once N tests are still failing after their retries (`--max-failures`; tests already running finish). `0` disables | `10` (default) |
| `playwright_install_timeout_minutes` | ❌ | Maximum time for Playwright browser/system dependency install | `15` (default) |
| `e2e_enable_video` | ❌ | Capture video recordings | `false` (default) |
| `health_check_enabled` | ❌ | Health checks before tests | `true` (default) |
| `health_check_timeout` | ❌ | Health check timeout (seconds) | `300` (default) |
| `node_version` | ❌ | Node.js version | `20` (default) |
| `dotnet_version` | ❌ | .NET version | `10.0.x` (default) |
| `api_key` | ❌ | API key for deployed env | - |

**Example: Post-deployment smoke tests**

```yaml
name: Deploy to Staging

on:
  push:
    tags: ['v*']

jobs:
  deploy-api:
    # ... your API deployment
  
  deploy-web:
    needs: deploy-api
    # ... your web deployment
  
  e2e-smoke:
    name: E2E Smoke Tests
    needs: [deploy-api, deploy-web]
    uses: aexionsolutions/azure-devops-workflows/.github/workflows/web-e2e-deployed.yml@v4.8.8
    with:
      git_ref: ${{ github.ref_name }}  # ✅ Use release tag to match deployed code
      e2e_project: tests/Ems.E2E/Ems.E2E.csproj
      web_url: https://tems-staging-web.azurewebsites.net
      api_url: https://tems-staging-api.azurewebsites.net
      web_directory: web/tems-portal
      test_filter: '(Category=smoke|Category=critical|TestCategory=smoke|TestCategory=critical)'
      playwright_install_timeout_minutes: 15
      e2e_retry_attempts: 3
    secrets:
      B2C_TEST_USER_EMAIL: ${{ secrets.STAGING_E2E_TEST_USER_EMAIL }}
      B2C_TEST_USER_PASSWORD: ${{ secrets.STAGING_E2E_TEST_USER_PASSWORD }}
```

**See [web-e2e-deployed-guide.md](docs/web-e2e-deployed-guide.md) for complete documentation including:**
- **Using `git_ref` to ensure test version matches deployed code**
- Test artifact strategy (packaging tests during release)
- Health check configuration
- Post-deployment validation patterns
- Production monitoring with scheduled tests
- Comparison with CI workflow

### web-deploy.yml

| Input | Required | Description | Example |
|-------|----------|-------------|---------|
| `web_directory` | ✅ | Web project path | `web/tems-portal` |
| `concurrency_group` | ✅ | Build group name | `tems-web-build` |
| `release_tag` | ❌ | Release tag | `v1.2.3` |
| `allow_override` | ❌ | Replace existing asset | `false` |

### deploy-template-web.yml

Use this workflow during release promotion after `web.zip` has already been built. It deploys to a staging slot when supported, verifies the deployed web app with Playwright, then swaps or warms production.

| Input/Secret | Required | Description | Example |
|--------------|----------|-------------|---------|
| `environment` | ✅ | GitHub/Azure environment name | `uat` |
| `app-name` | ✅ | App Service name | `tems-uat-web` |
| `resource-group` | ❌ | Resource group. If empty, environment resource group secrets can resolve it. | `tems-uat-rg` |
| `artifact-name` or `package` | ✅ | Artifact name to download or local ZIP path | `web` / `web.zip` |
| `warmup-url-staging` | ❌ | Staging health URL used before verification | `https://tems-uat-web-staging.azurewebsites.net/healthz` |
| `warmup-url-prod` | ❌ | Production health URL used after swap/direct deploy | `https://tems-uat-web.azurewebsites.net/healthz` |
| `warmup-timeout-minutes` | ❌ | Per-phase HTTP readiness budget, 1–60 minutes; default 20. No warm-up restarts. | `20` |
| `clean-node-runtime` | ❌ | Set for a complete Linux Next standalone package: cleans generated Next caches/Oryx files before the upload and checks afterwards that visitors get the package's pages; default false. | `true` |
| `page-redirects` | ❌ | With `clean-node-runtime`: pages that redirect on purpose when asked for without signing in, one `/from /to` per line. | `/account /signin` |
| `expect-version` | ❌ | Version string to set and verify after warm-up | `1.2.3` |
| `version-url` | ❌ | Explicit version endpoint. If omitted and warm-up ends in `/healthz`, `/_meta` is tried. | `https://tems-uat-web.azurewebsites.net/_meta` |
| `b2c_authority` | ❌ | B2C authority used for web runtime auth settings | `https://tenant.b2clogin.com/...` |
| `b2c_client_id` | ❌ | Fallback web client ID when `secrets.b2c_web_client_id` is not set | `00000000-0000-0000-0000-000000000000` |
| `b2c_scope` | ❌ | API scope used by the web app | `https://tenant.onmicrosoft.com/api/access_as_user` |
| `secrets.b2c_web_client_id` | ❌ | Preferred web app B2C client ID. Keeps smoke/client IDs separate from runtime web auth. | GitHub secret |
| `secrets.b2c_client_secret` | ❌ | B2C client secret used by deployed auth smoke verification | GitHub secret |

When any B2C web auth setting is supplied, `b2c_authority`, `b2c_scope`, and either `secrets.b2c_web_client_id` or `b2c_client_id` must all be present. The deployment writes both server-side and `NEXT_PUBLIC_` auth settings for production, and for staging when slots are used.

App Service package deployment is bounded by the composite action's 40-minute default timeout. If upload, Kudu/OneDeploy completion, warm-up, or verification fails, the workflow uploads `appservice-logs-<app-name>` with App Service state, deploy settings, Kudu deployment metadata/logs, and App Service log downloads where available.

Linux ZipDeploy supplies the container restart; the action does not restart a
warming container again. Package files always overwrite timestamp-matched
copies. This does not by itself remove runtime-created files. For a prebuilt
Next standalone package, `clean-node-runtime: true` removes only `.next/cache`,
`.next/server/route-cache` (copies of finished pages that Next 16.3.8 and later
writes while the site runs, named after the page and not the build), legacy `oryx-manifest.toml` / `node_modules.tar.*` files, and an old `node_modules`
symlink, within the fixed `/home/site/wwwroot` root. Compiled pages, uploads and
real module directories remain. If a generated cache stays nonempty or reappears
during removal, cleanup rechecks the path and retries after 1, 2 and 3 seconds.
Startup files are removed only after both cache removals succeed.
Incomplete packages, non-Node runtimes, unsafe
cache paths or cleanup failures stop deployment. Kudu command execution uses the
same deployment credentials as ZipDeploy. Cleanup is not enabled for existing
consumers unless they opt in. Cleanup must return its explicit completion marker;
an exit code of zero alone is insufficient.

The web workflow now batches actual settings differences and avoids unchanged
writes. For Linux targets, changed settings must be followed by an observed,
stable replacement SCM executor before upload; the gate has a ten-minute limit.
Starting a stopped target happens before that gate. No settings/start operations
are issued by the composite afterwards. See [the SCM follow-up](docs/kudu-settings-recycle.md)
for the command protocol, regression tests and remaining live acceptance limits.

See [the cold-deployment investigation](docs/appservice-cold-deployment.md) for
evidence, limits and tests.

After warm-up the same option asks the deployed target for every page the package
lists without address parameters, finished at build time or built on request.
Each has to answer with its own status (200, or what the package declares, such
as 404 for `/_not-found`) and carry the package's build ID in the field where
Next writes it. Anything else is asked for again and then fails the deployment
by name, five minutes at most in all. With a slot, staging is checked before the
swap and production after it. A page the package lists without holding its file
stops the check. A matching version setting is not evidence for the pages.

A redirect counts only when it is expected, goes to its expected destination and
is listed separately. Redirects in the site's configuration and pages finished as
a redirect are read from the package. A page that redirects while it answers,
for example to a sign-in, needs a line in `page-redirects`. The destination is
worked out from the page's address, as a browser does, and only 301, 302, 303, 307
and 308 count. A destination without a query allows the site to add one, such as
where to return to; a query you write is meant exactly.

### api-deploy.yml

| Input | Required | Description | Example |
|-------|----------|-------------|---------|
| `api_project` | ✅ | API csproj path | `backend/src/Ems.Api/Ems.Api.csproj` |
| `unit_test_project` | ✅ | Test project path | `tests/Ems.UnitTests/Ems.UnitTests.csproj` |
| `concurrency_group` | ✅ | Build group name | `tems-api-build` |
| `release_tag` | ❌ | Release tag | `v1.2.3` |

---

## 🔐 Required Secrets

### Repository Secrets (one-time)
```
AZURE_CLIENT_ID          # Service principal application ID
AZURE_TENANT_ID          # Azure AD tenant ID  
AZURE_SUBSCRIPTION_ID    # Azure subscription ID
SONAR_TOKEN             # SonarCloud token
SONAR_ORG               # SonarCloud organization key
SONAR_PROJECT_KEY       # SonarCloud project key
```

### Environment Secrets (per environment)
```
POSTGRES_ADMIN_PASSWORD  # PostgreSQL admin password (optional — auto-generated if not set)
```

---

## 🔄 Versioning

This repository uses **fully automated versioning** based on [Conventional Commits](https://www.conventionalcommits.org/) and [Semantic Versioning](https://semver.org/).

### How It Works

1. **Create PR** → Pre-release tag automatically generated (e.g., `v4.1.0-pr.3.abc123`)
2. **Test pre-release** → Use pre-release tag in calling repos for validation
3. **Merge to main** → Stable tag automatically created (e.g., `v4.1.0`)

### 🔒 Version Immutability

When you reference a workflow at a specific tag (e.g., `@v4.1.0`), **the workflow definition is immutable**.

Because reusable workflows execute in the *calling repo's* workspace, internal composite actions from this repo are resolved via a **dual-checkout** pattern:

- The calling repo is checked out into `caller/` (this is where build/test commands run)
- This repo is checked out into `shared/` at the same `@ref` the caller pinned in `uses: ...@ref` (passed explicitly as `shared_ref`)
- Composite actions are invoked from `./shared/.github/actions/...`

This keeps the reusable workflow + its internal actions locked to the same tag/branch without needing any workflow-file rewriting.

**Important:** GitHub does not provide the `uses: ...@ref` value to the called workflow at runtime. If you pin to a tag (stable or prerelease), pass `with: shared_ref: <same ref>`.

### Version Bump Rules

Commit messages determine the version bump:

- `feat!:` or `BREAKING CHANGE:` → **Major** version bump (v3.0.0 → v4.0.0)
- `feat:` → **Minor** version bump (v3.0.0 → v3.1.0)
- `fix:`, `chore:`, `refactor:`, `perf:` → **Patch** version bump (v3.0.0 → v3.0.1)
- Other commits → **No version bump**

### Version Pinning Strategies

```yaml
# ✅ Production: Pin to stable version
uses: aexionsolutions/azure-devops-workflows/.github/workflows/dotnet-ci.yml@v4.1.0

# 🧪 Testing: Use pre-release tag from PR comment
uses: aexionsolutions/azure-devops-workflows/.github/workflows/dotnet-ci.yml@v4.1.0-pr.3.abc123

# ✅ Safe: Latest patch version (v4.1.x)
uses: aexionsolutions/azure-devops-workflows/.github/workflows/dotnet-ci.yml@v4.1

# ✅ Moderate risk: Latest minor version (v4.x.x)
uses: aexionsolutions/azure-devops-workflows/.github/workflows/dotnet-ci.yml@v4

# ⚠️ Not recommended for production: Always latest (may break without warning)
uses: aexionsolutions/azure-devops-workflows/.github/workflows/dotnet-ci.yml@main
```

### Testing Pre-releases

When you create a PR in this repo, a bot comment provides the pre-release tag:

```
## 📦 Pre-release Tag Created

**Tag:** `v4.1.0-pr.3.abc123`
**Next Version:** `v4.1.0`
**Bump Type:** `minor`

### 🧪 Test this pre-release in calling repos:

uses: aexionsolutions/azure-devops-workflows/.github/workflows/dotnet-ci.yml@v4.1.0-pr.3.abc123
```

Copy the tag to your calling repo's workflow to test before merging.

## 🛠️ Development

### Making Changes

1. **Create feature branch**:
   ```bash
   git checkout -b feature/my-change
   ```

2. **Make changes** using conventional commits:
   ```bash
   git commit -m "feat: add new deployment workflow"
   git commit -m "fix: resolve SonarCloud coverage issue"
   git commit -m "feat!: remove deprecated workflow_ref parameter"
   ```

3. **Create PR** → Pre-release tag auto-generated (e.g., `v4.1.0-pr.3.abc123`)

4. **Test pre-release** in calling repos:
   ```yaml
   # In TEMS/.github/workflows/pr-ci.yml
   uses: aexionsolutions/azure-devops-workflows/.github/workflows/dotnet-ci.yml@v4.1.0-pr.3.abc123
   ```

5. **Merge to main** → Stable tag auto-created (e.g., `v4.1.0`)

6. **Update calling repos** to use stable tag:
   ```yaml
   uses: aexionsolutions/azure-devops-workflows/.github/workflows/dotnet-ci.yml@v4.1.0
   ```

### Contributing

1. ✅ Use [Conventional Commits](https://www.conventionalcommits.org/) for all commit messages
2. ✅ Follow existing workflow patterns and naming conventions
3. ✅ Document all inputs, secrets, and outputs
4. ✅ Test pre-release tags in calling repos (TEMS/RavenXpress) before merging
6. ✅ Update [CHANGELOG.md](CHANGELOG.md) when releasing new versions
7. ❌ **Never manually create version tags** - automation handles this

## 📊 Adoption Status

| Project | Status | Version | Migration Date |
|---------|--------|---------|----------------|
| TEMS | 🚧 In Progress | - | January 2026 |
| RavenXpress | 📋 Planned | - | TBD |

## 🎯 Benefits

### Before (Inline Workflows)
- 🔄 Duplicate workflow code across projects
- ⚠️ Manual synchronization required
- 🐛 Bugs fixed in one place, forgotten in another
- ⏰ Time-consuming updates across multiple repos

### After (Shared Workflows)
- ✅ Single source of truth
- ✅ Update once, benefit everywhere
- ✅ No drift between projects
- ✅ Faster onboarding for new projects

## 🆘 Support

**Having issues?**
1. Check [documentation](docs/)
2. Search [existing issues](https://github.com/aexionsolutions/azure-devops-workflows/issues)
3. Open a [new issue](https://github.com/aexionsolutions/azure-devops-workflows/issues/new)

## 📝 License

Internal use only - AexionSolutions Ltd © 2026

## 🔗 Related Resources

- [GitHub Reusable Workflows](https://docs.github.com/en/actions/using-workflows/reusing-workflows)
- [Azure OIDC with GitHub Actions](https://learn.microsoft.com/azure/developer/github/connect-from-azure)
- [Bicep Documentation](https://learn.microsoft.com/azure/azure-resource-manager/bicep/)
- [GitHub Actions Security](https://docs.github.com/en/actions/security-guides/security-hardening-for-github-actions)
