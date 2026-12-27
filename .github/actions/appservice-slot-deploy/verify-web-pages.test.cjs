const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { released, judge, verify } = require('./verify-web-pages.cjs');

const NEW = '7GnCw5gTestBuildNumber';
const OLD = 'u-X61IWTestBuildNumber';
// How Next itself writes the build ID into a page of the App Router.
const page = build => `<!DOCTYPE html><html><body>Hello<script>self.__next_f.push([1,"0:{\\"P\\":null,\\"b\\":\\"${build}\\",\\"c\\":[\\"\\"]}"])</script></body></html>`;

function sitePackage(t, change = () => {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'web-pages-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = {
    '.next/BUILD_ID': NEW,
    '.next/prerender-manifest.json': JSON.stringify({ routes: { '/': {}, '/signin': {}, '/orders/list': {}, '/favicon.ico': {} } }),
    '.next/app-path-routes-manifest.json': JSON.stringify({
      '/(public)/page': '/', '/signin/page': '/signin', '/admin/orders/page': '/admin/orders', '/admin/settings/page': '/admin/settings',
      '/t/[tenant]/page': '/t/[tenant]', '/api/me/route': '/api/me', '/favicon.ico/route': '/favicon.ico',
    }),
    '.next/server/app/index.html': page(NEW), '.next/server/app/signin.html': page(NEW), '.next/server/app/orders/list.html': page(NEW),
  };
  change(files);
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
}

// A site that answers with this release, except where a test says otherwise.
function run(t, answers = {}) {
  const asked = [];
  const log = [];
  let clock = 0;
  const io = {
    now: () => clock, sleep: async ms => { clock += ms; }, log: line => log.push(line),
    get: async route => {
      asked.push(route);
      const answer = answers[route] ?? { body: page(NEW) };
      const reply = typeof answer === 'function' ? answer(asked.filter(x => x === route).length) : answer;
      return { status: 200, body: '', ...reply };
    },
  };
  return verify(released(sitePackage(t)), io).then(problems => ({ problems, asked, log, waited: clock }));
}

test('reads the pages that can be asked for from the package', t => {
  assert.deepEqual(released(sitePackage(t)), { build: NEW, fixed: ['/', '/orders/list', '/signin'], onRequest: ['/admin/orders', '/admin/settings'] });
});

test('a package it cannot read is never a yes', t => {
  const without = file => files => { delete files[file]; };
  for (const change of [without('.next/BUILD_ID'), without('.next/prerender-manifest.json'), without('.next/app-path-routes-manifest.json'),
    files => { files['.next/BUILD_ID'] = ''; },
    // A future Next that no longer writes the ID into its pages must stop the check, not satisfy it.
    files => { files['.next/server/app/signin.html'] = '<html>no mark</html>'; },
    files => { files['.next/prerender-manifest.json'] = '{"routes":{}}'; files['.next/app-path-routes-manifest.json'] = '{}'; },
  ]) assert.throws(() => released(sitePackage(t, change)));
});

test('every page showing this release passes at once, each asked for one time', async t => {
  const { problems, asked, waited, log } = await run(t);
  assert.deepEqual(problems, []);
  assert.deepEqual(asked.sort(), ['/', '/admin/orders', '/admin/settings', '/orders/list', '/signin']);
  assert.equal(waited, 0);
  assert.ok(log.includes('Pages finished at build time: 3 of 3 show build 7GnCw5g.'));
  assert.ok(log.includes('Pages built on request: 2 of 2 show build 7GnCw5g.'));
});

for (const route of ['/', '/signin', '/orders/list', '/admin/settings']) test(`an earlier release's ${route} is reported by name after a bounded wait`, async t => {
  const { problems, asked, waited } = await run(t, { [route]: { body: page(OLD) } });
  assert.deepEqual(problems, [`${route}: build u-X61IW`]);
  assert.ok(waited > 0 && waited <= 300000, String(waited));
  assert.equal(asked.filter(x => x !== route).length, 4, 'pages already confirmed are not asked for again');
});

test('a container that is still being replaced may answer first', async t => {
  const { problems, waited } = await run(t, { '/': times => ({ body: page(times < 3 ? OLD : NEW) }), '/signin': times => times < 2 ? { status: 503 } : { body: page(NEW) } });
  assert.deepEqual(problems, []);
  assert.equal(waited, 20000);
});

test('no answer, an error or a page without a build ID is not a yes', async t => {
  for (const [answer, detail] of [[{ status: 0, error: 'no connection' }, 'no connection'], [{ status: 502, body: 'Bad gateway' }, 'HTTP 502 without a build ID'],
    [{ status: 200, body: '<html>Your app is up and running</html>' }, 'HTTP 200 without a build ID']]) {
    assert.deepEqual((await run(t, { '/signin': answer })).problems, [`/signin: ${detail}`]);
  }
});

test('a redirect shows no page, so it neither fails nor counts as confirmed', async t => {
  assert.deepEqual((await run(t, { '/admin/orders': { status: 307 } })).problems, []);
  assert.deepEqual((await run(t, { '/admin/orders': { status: 307 }, '/admin/settings': { status: 307 } })).problems, ['no page built on request was confirmed']);
});

test('an error page of this release counts, whatever its status', () => {
  assert.equal(judge({ status: 404, body: page(NEW) }, NEW).is, 'released');
  assert.deepEqual(judge({ status: 200, body: `<script id="__NEXT_DATA__">{"buildId":"${OLD}"}</script>` }, NEW), { is: 'other', detail: 'build u-X61IW' });
});

// Before a swap only staging holds the new release; afterwards, or without slots, visitors get production.
test('the action asks the target that was just deployed', () => {
  const action = fs.readFileSync(path.join(__dirname, 'action.yml'), 'utf8').replaceAll('\r\n', '\n');
  const step = action.split('\n    - name: ').find(text => text.startsWith('Verify released web pages'));
  assert.ok(step.includes("if: inputs.clean-node-runtime == 'true'"));
  assert.ok(step.includes("WARM: ${{ inputs.use-slot == 'true' && inputs.skip-swap == 'true' && inputs.warmup-url-staging || inputs.warmup-url-prod }}"));
  assert.ok(action.indexOf('name: Fail if warm-up failed') < action.indexOf('name: Verify released web pages'));
});

const tools = ['zip', 'unzip'].every(tool => !spawnSync(tool, ['-v']).error);
test('the whole check against a real package and a real site', { skip: !tools && 'needs zip and unzip' }, async t => {
  const root = sitePackage(t);
  assert.equal(spawnSync('zip', ['-q', '-r', 'web.zip', '.next'], { cwd: root }).status, 0);
  let signin = NEW;
  const site = http.createServer((request, response) => response.end(page(request.url === '/signin' ? signin : NEW))).listen(0, '127.0.0.1');
  t.after(() => site.close());
  await new Promise(resolve => site.once('listening', resolve));
  const check = env => new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(__dirname, 'verify-web-pages.cjs')], { cwd: root, env: { ...process.env, RUNNER_TEMP: root, PACKAGE: 'web.zip', WARM: `http://127.0.0.1:${site.address().port}/healthz?deep=true`, ...env } });
    let out = '';
    child.stdout.on('data', data => { out += data; if (/Checking them again/.test(out)) child.kill(); });
    child.stderr.on('data', data => { out += data; });
    child.on('close', status => resolve({ status, out }));
  });
  const good = await check({});
  assert.equal(good.status, 0, good.out);
  assert.match(good.out, /Every page that could be asked for shows this release/);
  signin = OLD;
  const old = await check({});
  assert.notEqual(old.status, 0);
  assert.match(old.out, /1 page\(s\) do not show this release yet \(\/signin\)/);
  for (const env of [{ WARM: '' }, { PACKAGE: 'missing.zip' }]) assert.equal((await check(env)).status, 1);
  assert.deepEqual(fs.readdirSync(root).filter(name => name.startsWith('released-pages-') && old.status === 1), []);
});
