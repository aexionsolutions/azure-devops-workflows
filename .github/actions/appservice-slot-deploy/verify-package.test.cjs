const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash';
const unix = value => value.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_, drive) => '/' + drive.toLowerCase());
const expected = { version: '1.2.3', packageVersion: '1.2.3' };

function verify(t, body, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-mounted-api-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'curl'), [
    '#!/usr/bin/env bash',
    'if [ ! -f calls ] && [ -n "${FIRST_BODY:-}" ]; then BODY="$FIRST_BODY"; fi',
    'echo "$*" >> calls',
    'echo "$BODY"',
    'exit "$CURL_EXIT"',
  ].join('\n'), { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'sleep'), '#!/usr/bin/env bash\necho "$1" >> delays\n', { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'az'), '#!/usr/bin/env bash\ntouch fallback\necho 1.2.3\n', { mode: 0o755 });
  const result = spawnSync(bash, ['-c', 'export PATH="$PWD:$PATH"; bash "$SCRIPT"'], {
    cwd: root, encoding: 'utf8', windowsHide: true, timeout: 20000,
    env: { ...process.env, EXPECT: '1.2.3', BODY: JSON.stringify(body), CURL_EXIT: '0', STAGING: 'false',
      SCRIPT: unix(path.join(__dirname, 'verify-package.sh')), VURL: 'https://prod.invalid/_meta',
      STAGING_WARM: 'https://staging.invalid/healthz?deep=true', WARM: 'https://other.invalid/healthz', ...overrides },
  });
  assert.equal(result.error, undefined);
  assert.equal(fs.existsSync(path.join(root, 'fallback')), false);
  const calls = fs.existsSync(path.join(root, 'calls')) ? fs.readFileSync(path.join(root, 'calls'), 'utf8') : '';
  const delays = fs.existsSync(path.join(root, 'delays')) ? fs.readFileSync(path.join(root, 'delays'), 'utf8') : '';
  return { ...result, calls, delays };
}

test('verifies the actual target before and after swap', t => {
  for (const [host, options] of [['staging', { STAGING: 'true' }], ['prod', {}], ['other', { VURL: '' }]]) {
    const result = verify(t, expected, options);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.delays, '');
    assert.ok(result.calls.includes('https://' + host + '.invalid/_meta'));
  }
});

test('a healthy old process can drain before the same target passes', t => {
  for (const [target, staging] of [['staging', 'true'], ['prod', 'false']]) {
    const result = verify(t, expected, {
      STAGING: staging, FIRST_BODY: JSON.stringify({ ...expected, packageVersion: '1.2.2' }),
    });
    assert.equal(result.status, 0, result.stderr);
    const calls = result.calls.trim().split('\n');
    assert.equal(calls.length, 2);
    assert.ok(calls.every(call => call.endsWith('https://' + target + '.invalid/_meta')));
    assert.equal(result.delays, '10\n');
  }
});

test('persistent mismatch and transport failure stop after a bounded wait', t => {
  for (const result of [verify(t, { ...expected, version: '1.2.2' }), verify(t, expected, { CURL_EXIT: '28' })]) {
    assert.equal(result.status, 1);
    assert.equal(result.calls.trim().split('\n').length, 13);
    assert.equal(result.delays, '10\n'.repeat(12));
    assert.match(result.stderr, /did not confirm package 1\.2\.3/);
  }
});

test('a matching setting never rescues a missing, stale, malformed or unreachable package', t => {
  for (const packageVersion of [undefined, null, 123, '1.2.2', '1.2.30', '1x2x3', '1.2.3-rc']) {
    assert.equal(verify(t, { ...expected, packageVersion }).status, 1);
  }
  assert.equal(verify(t, { ...expected, version: '1.2.0' }).status, 1);
  assert.equal(verify(t, expected, { CURL_EXIT: '22' }).status, 1);
  const malformed = verify(t, expected, { BODY: '<html>private response</html>' });
  assert.equal(malformed.status, 1);
  assert.doesNotMatch(malformed.stderr, /private response/);
  assert.equal(verify(t, expected, { STAGING: 'true', STAGING_WARM: '' }).status, 1);
});

test('staging is verified before any swap and production before the deployment can pass', () => {
  const action = fs.readFileSync(path.join(__dirname, 'action.yml'), 'utf8');
  const [beforeSwap, afterSwap] = action.split('    - name: Swap slots (staging -> production)');
  const stage = beforeSwap.split('    - name: Verify staging package before swap')[1];
  assert.match(stage, /inputs.run-from-package == 'true' && inputs.use-slot == 'true'/);
  assert.match(stage, /STAGING: 'true'/);
  assert.match(stage, /verify-package.sh/);
  assert.ok(afterSwap.indexOf('verify-package.sh') > afterSwap.indexOf('Final warm up production'));
  assert.ok(afterSwap.includes("inputs.run-from-package == 'true' && (inputs.use-slot != 'true' || inputs.skip-swap != 'true')"));
  assert.match(afterSwap, /STAGING: 'false'/);
  assert.match(afterSwap, /inputs.expect-version != '' && inputs.run-from-package != 'true'/);
  const workflow = fs.readFileSync(path.resolve(__dirname, '../../workflows/deploy-template-api.yml'), 'utf8');
  assert.match(workflow, /Preprod parity check failed.*version and packageVersion.*\$EXPECT/);
  const [upload, swap] = workflow.split('  route-traffic:');
  assert.match(upload, /api-environment: .*inputs.environment/);
  assert.match(upload, /skip-swap: 'true'/);
  assert.match(swap, /skip-deploy: 'true'/);
  assert.doesNotMatch(swap, /appsettings set/);
});
