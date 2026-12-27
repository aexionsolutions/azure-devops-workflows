const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash';
const unix = value => value.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_, drive) => '/' + drive.toLowerCase());

// The settings step has its own tests (prepare-api-settings.test.cjs); here it only succeeds or refuses.
function deploy(mode, runtime = 'DOTNETCORE|10.0', failSettings = false, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'immutable-package-contract-'));
  try {
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'az'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FIXTURE_ROOT/az.calls"
case "$*" in
  *'webapp restart'*)
    [ -f "$FIXTURE_ROOT/complete" ] || exit 99
    [ "$SCENARIO" != restart-failed ] || exit 17;;
  *'webapp deploy '*) touch "$FIXTURE_ROOT/upload";;
  *publishingUserName*) echo fixture-user;;
  *publishingPassword*) echo fixture-password;;
  *linuxFxVersion*) echo "$FIXTURE_RUNTIME";;
  *'appsettings set'*) if [ "$FAIL_SETTINGS" = true ]; then exit 13; fi;;
esac
`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'node'), `#!/usr/bin/env bash
if [[ "$1" == *prepare-api-settings.cjs ]]; then
  echo "prepare $RG $APP [$SLOT] $API_ENVIRONMENT $EXPECT_VERSION" >> "$FIXTURE_ROOT/order"
  if [ "$FAIL_SETTINGS" = true ]; then echo 'package upload is blocked' >&2; exit 1; fi
  exit 0
fi
exec "${unix(process.execPath)}" "$@"
`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'curl'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FIXTURE_ROOT/curl.calls"
if [[ "$*" == *'/api/zipdeploy?'* ]]; then
  [ "$SCENARIO" != upload-failed ] || exit 22
  echo upload >> "$FIXTURE_ROOT/order"
  touch "$FIXTURE_ROOT/upload"
fi
destination=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = '-o' ]; then destination="$2"; shift; fi
  shift
done
if [ -n "$destination" ]; then
  id=new
  case "$destination" in
    *before.json)
      if [ "$SCENARIO" = baseline-failed ]; then echo 503; exit 22; fi
      if [ "$SCENARIO" = first-upload ]; then echo 404; exit 22; fi
      id=old;;
    *latest.json)
      [ -f "$FIXTURE_ROOT/upload" ] || exit 1
      if [ "$SCENARIO" = kudu-failed ]; then
        echo '{"id":"new","status":3,"provisioningState":"Failed","complete":true}' > "$destination"
        exit 0
      fi
      if [ "$SCENARIO" = delayed ] && [ ! -e "$FIXTURE_ROOT/old" ]; then
        touch "$FIXTURE_ROOT/old"
        id=old
      elif [ "$SCENARIO" = delayed ] && [ ! -e "$FIXTURE_ROOT/partial" ]; then
        touch "$FIXTURE_ROOT/partial"
        echo '{"id":"new","status":4,"provisioningState":"Succeeded","complete":false}' > "$destination"
        exit 0
      else
        touch "$FIXTURE_ROOT/complete"
      fi;;
  esac
  printf '{"id":"%s","status":4,"provisioningState":"Succeeded","complete":true}' "$id" > "$destination"
fi
`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'sleep'), '#!/usr/bin/env bash\necho "sleep $1" >> "$FIXTURE_ROOT/order"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(root, 'package.zip'), 'fixture package; upload is intercepted');
    const runner = path.join(root, 'run.sh');
    fs.writeFileSync(runner, `#!/usr/bin/env bash
export PATH="${unix(bin)}:$PATH"
exec bash "${unix(path.join(__dirname, 'deploy-package.sh'))}"
`);
    const result = spawnSync(bash, [unix(runner)], {
      cwd: root, encoding: 'utf8', timeout: 20000, windowsHide: true,
      env: { ...process.env, RG: 'qa-rg', APP: 'qa-app', PACKAGE: unix(path.join(root, 'package.zip')),
        RUNNER_TEMP: unix(root), FIXTURE_ROOT: unix(root), FIXTURE_RUNTIME: runtime,
        RUN_FROM_PACKAGE: mode, CLEAN_NODE_RUNTIME: 'false', 
        DEPLOY_TIMEOUT_MINUTES: '1', FAIL_SETTINGS: String(failSettings), SLOT: '', SCENARIO: '',
        API_ENVIRONMENT: 'dev', EXPECT_VERSION: '1.2.3', ...overrides },
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const read = file => fs.existsSync(path.join(root, file)) ? fs.readFileSync(path.join(root, file), 'utf8') : '';
    return { az: read('az.calls'), curl: read('curl.calls'), failure: read('deploy_fail.txt'), order: read('order').trim().split('\n'), output: result.stdout };
  } finally {
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    assert.ok(path.basename(root).startsWith('immutable-package-contract-'));
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('Linux .NET opt-in keeps run-from-package mounted through successful upload', () => {
  const result = deploy('true');
  assert.equal(result.failure, '');
  assert.match(result.curl, /api\/zipdeploy\?isAsync=true/);
  // Settings first, then the upload at once: no fixed wait and no other settings write.
  assert.deepEqual(result.order, ['prepare qa-rg qa-app [] dev 1.2.3', 'upload']);
  assert.doesNotMatch(result.az, /appsettings (set|delete)/);
  assert.equal(result.az.match(/webapp restart/g)?.length, 1);
  assert.doesNotMatch(result.az, /--slot/);
});

test('staging waits out both the previous deployment and incomplete success before one targeted restart', () => {
  const result = deploy('true', 'DOTNETCORE|10.0', false, { SLOT: 'staging', SCENARIO: 'delayed' });
  assert.equal(result.failure, '');
  assert.match(result.az, /webapp restart .*--slot staging/);
  assert.deepEqual(result.order.slice(0, 2), ['prepare qa-rg qa-app [staging] dev 1.2.3', 'upload']);
  assert.equal(result.az.match(/webapp restart/g)?.length, 1);
  assert.equal(result.curl.match(/deployments\/latest/g)?.length, 4);
});

for (const scenario of ['baseline-failed', 'upload-failed', 'kudu-failed', 'restart-failed']) {
  test('immutable deployment fails closed on ' + scenario, () => {
    const result = deploy('true', 'DOTNETCORE|10.0', false, { SCENARIO: scenario });
    assert.match(result.failure, /deploy .*failed/);
    if (scenario === 'baseline-failed') assert.deepEqual(result.order, [''], 'nothing is written or uploaded');
    if (scenario !== 'restart-failed') assert.doesNotMatch(result.az, /webapp restart/);
    else assert.match(result.failure, /restart-failed/);
  });
}

test('an empty Kudu history permits the first upload', () => {
  const result = deploy('true', 'DOTNETCORE|10.0', false, { SCENARIO: 'first-upload' });
  assert.equal(result.failure, '');
  assert.match(result.az, /webapp restart/);
});

test('existing extracted Node deployment retains its original behaviour', () => {
  const result = deploy('false', 'NODE|24-lts');
  assert.equal(result.failure, '');
  assert.match(result.az, /appsettings delete .*WEBSITE_RUN_FROM_PACKAGE/);
  assert.match(result.az, /SCM_ZIPDEPLOY_DONOT_PRESERVE_FILETIME=1/);
  assert.deepEqual(result.order, ['sleep 45', 'upload']);
});

test('unconfirmed settings or SCM readiness cannot proceed to upload', () => {
  const result = deploy('true', 'DOTNETCORE|10.0', true);
  assert.match(result.failure, /deploy settings-preparation-failed production/);
  assert.doesNotMatch(result.curl, /api\/zipdeploy/);
  assert.doesNotMatch(result.az, /webapp restart/);
});

for (const runtime of ['NODE|24-lts', 'PYTHON|3.12']) {
  test(`immutable opt-in refuses unsupported or unconfirmed runtime ${runtime}`, () => {
    const result = deploy('true', runtime);
    assert.match(result.failure, /invalid-immutable-runtime/);
    assert.doesNotMatch(result.curl, /api\/zipdeploy/);
  });
}

test('existing Windows OneDeploy remains supported when package mode is requested', () => {
  const result = deploy('true', '');
  assert.equal(result.failure, '');
  assert.match(result.az, /webapp deploy .*--restart true/);
  assert.equal(result.order.some(line => line.startsWith('prepare')), false);
  assert.match(result.az, /appsettings set .*WEBSITE_RUN_FROM_PACKAGE=1 BUILD_VERSION=1.2.3 ENV=dev/);
  assert.doesNotMatch(result.az, /webapp restart/);
  assert.doesNotMatch(result.az, /appsettings delete/);
});

test('malformed mode fails closed instead of silently extracting DLLs', () => {
  assert.match(deploy('yes').failure, /invalid-package-mode/);
});
