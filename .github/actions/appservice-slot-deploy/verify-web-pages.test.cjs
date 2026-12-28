const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { builds, released, verify, main } = require('./verify-web-pages.cjs');

const NEW = '7GnCw5gTestBuildNumber';
const OLD = 'u-X61IWTestBuildNumber';
// How Next itself writes the build into a page of the App Router: in the root row of the page's data, which it may cut
// into several pieces. `text` is what a visitor could have put there: a name, an address, a message.
const page = (build, text = 'Hello') => {
  const rows = `1:"$Sreact.fragment"\n0:${JSON.stringify({ P: null, b: build, c: ['', 'signin'], f: [text] })}\n2:{"b":"another-row-of-this-page"}\n`;
  const push = piece => `<script>self.__next_f.push(${JSON.stringify([1, piece]).replaceAll('<', '\\u003c')})</script>`;
  return `<!DOCTYPE html><html><body>${text}<script>(self.__next_f=self.__next_f||[]).push([0])</script>${push(rows.slice(0, 40))}${push(rows.slice(40))}</body></html>`;
};

function sitePackage(t, change = () => {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'web-pages-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = {
    '.next/BUILD_ID': NEW,
    '.next/prerender-manifest.json': { routes: {
      '/': { srcRoute: '/' }, '/signin': { srcRoute: '/signin' }, '/orders/list': { srcRoute: '/orders/list' }, '/help/prices': { srcRoute: '/help/[topic]' },
      '/_not-found': { srcRoute: '/_not-found' }, '/_global-error': { srcRoute: '/_global-error' },
      '/favicon.ico': { srcRoute: '/favicon.ico', dataRoute: null } } },
    '.next/app-path-routes-manifest.json': {
      '/(public)/page': '/', '/signin/page': '/signin', '/orders/list/page': '/orders/list', '/help/[topic]/page': '/help/[topic]',
      '/_not-found/page': '/_not-found', '/_global-error/page': '/_global-error', '/admin/orders/page': '/admin/orders',
      '/admin/settings/page': '/admin/settings', '/t/[tenant]/page': '/t/[tenant]', '/api/me/route': '/api/me', '/favicon.ico/route': '/favicon.ico' },
    '.next/routes-manifest.json': { redirects: [{ source: '/:path+/', destination: '/:path+', statusCode: 308 }] },
    '.next/server/pages-manifest.json': { '/404': 'pages/404.html', '/500': 'pages/500.html' },
    '.next/server/app/index.html': page(NEW), '.next/server/app/signin.html': page(NEW), '.next/server/app/orders/list.html': page(NEW),
    '.next/server/app/help/prices.html': page(NEW), '.next/server/app/signin.meta': { headers: {} },
    '.next/server/app/_not-found.html': page(NEW), '.next/server/app/_global-error.html': page(NEW), '.next/server/app/_global-error.meta': { status: 500 },
  };
  change(files);
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return root;
}
const FIXED = ['/', '/_global-error', '/_not-found', '/help/prices', '/orders/list', '/signin'];
const ON_REQUEST = ['/admin/orders', '/admin/settings'];

// Time that passes only when everything waits for it, so a slow site costs the test nothing.
function clock() {
  let now = 0;
  const waiting = [];
  return {
    now: () => now,
    sleep: ms => new Promise(wake => waiting.push({ at: now + ms, wake })),
    async until(work) {
      let done = false;
      const finished = Promise.resolve(work).finally(() => { done = true; });
      for (;;) {
        await new Promise(setImmediate);
        if (done) return finished;
        waiting.sort((a, b) => a.at - b.at);
        const next = waiting.shift();
        if (next) { now = Math.max(now, next.at); next.wake(); }
      }
    },
  };
}

// A site that answers with this release, except where a test says otherwise.
async function run(pages, answers = {}) {
  const asked = [];
  const log = [];
  const time = clock();
  const status = Object.fromEntries(pages.pages.map(({ route, status: expected }) => [route, expected]));
  const io = {
    origin: 'https://site.example', now: time.now, sleep: time.sleep, log: line => log.push(line),
    get: async (route, ms) => {
      asked.push(route);
      const answer = answers[route] ?? answers['*'] ?? {};
      const reply = typeof answer === 'function' ? answer(asked.filter(x => x === route).length) : answer;
      if (reply.after !== undefined) { await time.sleep(Math.min(reply.after, ms)); if (reply.after > ms) return { error: 'no answer' }; }
      return { status: status[route], body: page(NEW), ...reply };
    },
  };
  const problems = await time.until(verify(pages, io));
  return { problems, asked, log, waited: time.now() };
}

test('reads from the package what a visitor gets', t => {
  const { build, pages } = released(sitePackage(t));
  assert.equal(build, NEW);
  assert.deepEqual(pages.filter(p => p.fixed).map(p => p.route), FIXED);
  assert.deepEqual(pages.filter(p => !p.fixed).map(p => p.route), ON_REQUEST);
  assert.deepEqual(pages.filter(p => p.status !== 200).map(p => [p.route, p.status]), [['/_global-error', 500], ['/_not-found', 404]]);
});

test('reads a package of the Pages Router too', t => {
  const { pages } = released(sitePackage(t, files => {
    files['.next/server/pages-manifest.json'] = { '/_app': 'pages/_app.js', '/404': 'pages/404.html', '/api/me': 'pages/api/me.js', '/old': 'pages/old.html', '/older': 'pages/older.js', '/past/[id]': 'pages/past/[id].js' };
    files['.next/server/pages/old.html'] = `<script id="__NEXT_DATA__" type="application/json">{"props":{},"buildId":"${NEW}"}</script>`;
  }));
  assert.deepEqual(pages.filter(p => p.route.startsWith('/old')).map(p => [p.route, p.fixed]), [['/old', true], ['/older', false]]);
  assert.equal(pages.length, FIXED.length + ON_REQUEST.length + 2);
});

test('the not-found page has its own status when it is built on request too', t => {
  const { pages } = released(sitePackage(t, files => { delete files['.next/prerender-manifest.json'].routes['/_not-found']; }));
  assert.deepEqual(pages.filter(p => p.route === '/_not-found').map(p => [p.fixed, p.status]), [[false, 404]]);
});

test('a finished page without its file is named, wherever the package lists it', t => {
  for (const route of ['/signin', '/help/prices', '/_not-found']) {
    assert.throws(() => released(sitePackage(t, files => { delete files[`.next/server/app${route}.html`]; })), new RegExp(`hold.* no file for them: ${route}$`));
  }
});

test('a package it cannot read is never a yes', t => {
  const without = file => files => { delete files[file]; };
  for (const [change, reason] of [
    ...['BUILD_ID', 'prerender-manifest.json', 'app-path-routes-manifest.json', 'routes-manifest.json', 'server/pages-manifest.json'].map(file => [without('.next/' + file), /ENOENT/]),
    [files => { files['.next/BUILD_ID'] = ''; }, /no usable build ID/],
    // The Pages Router's own data without its build: named, never a crash of the check.
    [files => { files['.next/server/app/signin.html'] = '<script id="__NEXT_DATA__" type="application/json">{"props":{}}</script>'; }, /cannot read them: \/signin$/],
    // A future Next that writes the ID elsewhere must stop the check, not satisfy it.
    [files => { files['.next/server/app/signin.html'] = `<html>${NEW}</html>`; }, /cannot read them: \/signin$/],
    [files => { files['.next/server/app/signin.html'] = page(OLD, NEW); }, /cannot read them: \/signin$/],
    [files => { files['.next/prerender-manifest.json'].routes['/news'] = { srcRoute: '/news' }; }, /lists \/news without saying what it is/],
    [files => { files['.next/prerender-manifest.json'] = { routes: {} }; files['.next/app-path-routes-manifest.json'] = {}; }, /no page that can be checked/],
  ]) assert.throws(() => released(sitePackage(t, change)), reason);
});

test('reads the build only where Next writes it', () => {
  assert.deepEqual(builds(page(NEW)), [NEW]);
  assert.deepEqual(builds(page(OLD, `"b":"${NEW}" <b>${NEW}</b>`)), [OLD]);
  assert.deepEqual(builds(`<script id="__NEXT_DATA__" type="application/json">{"props":{"b":"${NEW}"},"buildId":"${OLD}"}</script>`), [OLD]);
  assert.deepEqual(builds(page(OLD) + page(OLD)), [OLD]);
  assert.deepEqual(builds(page(NEW) + `<script id="__NEXT_DATA__">{"buildId":"${OLD}"}</script>`).sort(), [NEW, OLD].sort());
  for (const nothing of ['', `<html>${NEW}</html>`, `<script>const b = {"b":"${NEW}"}</script>`, `<script>self.__next_f.push([1,"broken)</script>${page(NEW)}`, page(''),
    page(undefined), page(null), page(1234567), page([NEW]),
    ...['{"props":{}}', '{"buildId":null}', '{"buildId":1234567}', `{"buildId":["${NEW}"]}`, 'null', '{'].map(data => `<script id="__NEXT_DATA__" type="application/json">${data}</script>`),
  ]) assert.deepEqual(builds(nothing), [], nothing);
});

test('every page showing this release passes at once, each asked for one time', async t => {
  const { problems, asked, waited, log } = await run(released(sitePackage(t)));
  assert.deepEqual(problems, []);
  assert.deepEqual(asked.sort(), [...FIXED, ...ON_REQUEST].sort());
  assert.equal(waited, 0);
  assert.deepEqual(log, ['Pages finished at build time: 6 of 6 show build 7GnCw5g.', 'Pages built on request: 2 of 2 show build 7GnCw5g.']);
});

for (const route of ['/', '/signin', '/orders/list', '/admin/settings']) test(`an earlier release's ${route} is reported by name after a bounded wait`, async t => {
  const { problems, asked, waited } = await run(released(sitePackage(t)), { [route]: { body: page(OLD) } });
  assert.deepEqual(problems, [`${route}: build u-X61IW`]);
  assert.equal(waited, 290000, 'another pause would end when the time does');
  assert.equal(asked.filter(x => x !== route).length, 7, 'pages already confirmed are not asked for again');
});

test('a container that is still being replaced may answer first', async t => {
  const { problems, waited } = await run(released(sitePackage(t)), { '/': times => ({ body: page(times < 3 ? OLD : NEW) }), '/signin': times => times < 2 ? { status: 503 } : {} });
  assert.deepEqual(problems, []);
  assert.equal(waited, 20000);
});

// The site around it is right each time, and the first case is right altogether.
for (const [name, route, answer, problem] of [
  ['the page itself', '/signin', {}, null],
  ['this release\'s error page', '/signin', { status: 503 }, 'HTTP 503, expected 200'],
  ['this release\'s not-found page', '/admin/orders', { status: 404 }, 'HTTP 404, expected 200'],
  ['an earlier release\'s error page', '/signin', { status: 500, body: page(OLD) }, 'HTTP 500, expected 200, build u-X61IW'],
  ['a page where the not-found page belongs', '/_not-found', { status: 200 }, 'HTTP 200, expected 404'],
  ['an earlier page that mentions this build', '/signin', { body: page(OLD, `"b":"${NEW}"`) }, 'build u-X61IW'],
  ['a page that names two builds', '/signin', { body: page(NEW) + page(OLD) }, 'conflicting build IDs 7GnCw5g and u-X61IW'],
  ['a page that only mentions this build', '/signin', { body: `<html>${NEW}</html>` }, 'HTTP 200 without a readable build ID'],
  ['Azure\'s own start page', '/signin', { body: '<html>Your app is up and running</html>' }, 'HTTP 200 without a readable build ID'],
  ['a page of the older router without its build', '/signin', { body: '<script id="__NEXT_DATA__" type="application/json">{"props":{}}</script>' }, 'HTTP 200 without a readable build ID'],
  ['no connection', '/signin', { error: 'no connection' }, 'no connection'],
  ['a redirect nobody declared', '/signin', { status: 307, location: '/maintenance?token=secret' }, 'an unexpected redirect to /maintenance'],
  ['a redirect to another site', '/signin', { status: 302, location: 'https://other.example/x' }, 'an unexpected redirect to https://other.example/x'],
  ['a redirect to nowhere', '/signin', { status: 307 }, 'HTTP 307 without a destination'],
  ['a redirect to an address that is none', '/signin', { status: 307, location: 'https://' }, 'HTTP 307 without a destination'],
  ['an answer that nothing changed', '/signin', { status: 304, location: '/signin' }, 'HTTP 304, expected 200'],
]) test(`${name} is ${problem ? 'not ' : ''}a yes`, async t => {
  assert.deepEqual((await run(released(sitePackage(t)), { [route]: answer })).problems, problem ? [`${route}: ${problem}`] : []);
});

test('a redirect counts only where it is expected and goes where it should', async t => {
  const pages = released(sitePackage(t, files => {
    // Declared in the site's configuration, and by a page that was finished as a redirect.
    files['.next/routes-manifest.json'].redirects.push({ source: '/orders/list', destination: '/signin', statusCode: 308 },
      { source: '/admin/settings', destination: '/signin', statusCode: 307, has: [{ type: 'cookie', key: 'old' }] });
    files['.next/server/app/help/prices.meta'] = { status: 307, headers: { location: '/' } };
    delete files['.next/server/app/help/prices.html'];
  }), '\n  /admin/orders   /signin\r\n');
  const right = { '/orders/list': { status: 308, location: '/signin' }, '/help/prices': { status: 307, location: '/' }, '/admin/orders': { status: 302, location: 'https://site.example/signin?returnUrl=%2Fadmin' } };
  const good = await run(pages, right);
  assert.deepEqual(good.problems, []);
  assert.ok(good.log.includes('Expected redirects: /admin/orders to /signin, /help/prices to /, /orders/list to /signin.'), good.log.join());
  assert.ok(good.log.includes('Pages finished at build time: 4 of 6 show build 7GnCw5g.'), 'a redirect does not count as a page that was seen');

  for (const [route, answer, problem] of [
    ['/orders/list', { status: 308, location: '/' }, 'HTTP 308 to /, not the expected redirect'],
    ['/orders/list', { status: 307, location: '/signin' }, 'HTTP 307 to /signin, not the expected redirect'],
    ['/admin/orders', { status: 302, location: 'https://other.example/signin' }, 'HTTP 302 to https://other.example/signin, not the expected redirect'],
    ['/admin/orders', {}, 'HTTP 200 instead of the expected redirect'],
    // From /admin/orders a browser takes "signin" to /admin/signin, and stays where it is for a 304.
    ['/admin/orders', { status: 307, location: 'signin' }, 'HTTP 307 to /admin/signin, not the expected redirect'],
    ['/admin/orders', { status: 307, location: '//other.example/signin' }, 'HTTP 307 to https://other.example/signin, not the expected redirect'],
    ...[300, 304, 305, 306].map(status => ['/admin/orders', { status, location: '/signin' }, `HTTP ${status} instead of the expected redirect`]),
    ['/admin/settings', { status: 307, location: '/signin' }, 'an unexpected redirect to /signin'],
  ]) assert.deepEqual((await run(pages, { ...right, [route]: answer })).problems, [`${route}: ${problem}`]);
});

test('each way of redirecting counts, and an address relative to the page is read as a browser reads it', async t => {
  const pages = released(sitePackage(t), '/admin/orders /signin');
  for (const status of [301, 302, 303, 307, 308]) assert.deepEqual((await run(pages, { '/admin/orders': { status, location: '/signin' } })).problems, []);
  for (const location of ['../signin', '../signin?returnUrl=%2Fadmin%2Forders', 'https://site.example/signin']) {
    assert.deepEqual((await run(pages, { '/admin/orders': { status: 307, location } })).problems, [], location);
  }
  const beside = released(sitePackage(t), '/admin/orders /admin/settings');
  assert.deepEqual((await run(beside, { '/admin/orders': { status: 307, location: 'settings' } })).problems, []);
});

test('a query the rule names is meant exactly, one it does not name is the site\'s, and no value reaches the log', async t => {
  const answer = async (to, location) => {
    const { problems, log } = await run(released(sitePackage(t), `/admin/orders ${to}`), { '/admin/orders': { status: 307, location } });
    assert.doesNotMatch([...problems, ...log].join(), /private|tenant|returnUrl/);
    return problems;
  };
  const other = ['/admin/orders: HTTP 307 to /signin with another query than expected'];
  assert.deepEqual(await answer('/signin', '/signin?tenant=private-a&returnUrl=%2Fadmin'), []);
  assert.deepEqual(await answer('/signin?tenant=private-a', '/signin?tenant=private-a'), []);
  assert.deepEqual(await answer('/signin?tenant=private-a&from=x', '/signin?from=x&tenant=private%2Da'), []);
  for (const query of ['?tenant=private-b', '', '?tenant=private-a&tenant=private-b', '?Tenant=private-a', '?tenant=private-a&returnUrl=x']) {
    assert.deepEqual(await answer('/signin?tenant=private-a', '/signin' + query), other, query);
  }
  assert.deepEqual(await answer('/signin?tenant=private-a', '/other?tenant=private-a'), ['/admin/orders: HTTP 307 to /other, not the expected redirect']);
});

test('the query of a redirect the package itself declares is meant exactly too', async t => {
  const pages = released(sitePackage(t, files => {
    files['.next/routes-manifest.json'].redirects.push({ source: '/orders/list', destination: '/signin?from=orders', statusCode: 308 });
    files['.next/server/app/help/prices.meta'] = { status: 307, headers: { location: '/?from=help' } };
    delete files['.next/server/app/help/prices.html'];
  }));
  const right = { '/orders/list': { status: 308, location: '/signin?from=orders' }, '/help/prices': { status: 307, location: '/?from=help' } };
  assert.deepEqual((await run(pages, right)).problems, []);
  for (const [route, location] of [['/orders/list', '/signin?from=help'], ['/help/prices', '/']]) {
    assert.equal((await run(pages, { ...right, [route]: { ...right[route], location } })).problems.length, 1, route);
  }
});

test('an expected redirect has to be one of the package\'s pages, written as a pair', t => {
  for (const [text, reason] of [['/gone /signin', /does not have: \/gone/], ['/signin', /\/from \/to/], ['signin /', /\/from \/to/], ['/signin / 307', /\/from \/to/], ['/admin/orders signin', /\/from \/to/]]) {
    assert.throws(() => released(sitePackage(t), text), reason);
  }
});

test('a site that only redirects was not seen', async t => {
  const pages = released(sitePackage(t, files => {
    files['.next/prerender-manifest.json'] = { routes: {} };
    files['.next/app-path-routes-manifest.json'] = { '/admin/orders/page': '/admin/orders' };
  }), '/admin/orders /signin');
  assert.deepEqual((await run(pages, { '*': { status: 307, location: '/signin' } })).problems, ['every page redirects, so none was confirmed']);
});

test('the time limit holds while nothing answers, and names the pages it never reached', async t => {
  const many = Array.from({ length: 80 }, (_, i) => `/page-${String(i).padStart(2, '0')}`);
  const pages = released(sitePackage(t, files => {
    files['.next/prerender-manifest.json'] = { routes: {} };
    files['.next/app-path-routes-manifest.json'] = Object.fromEntries(many.map(route => [route + '/page', route]));
  }));
  const healthy = await run(pages, { '*': { after: 1000 } });
  assert.deepEqual([healthy.problems, healthy.waited], [[], 20000]);

  const silent = await run(pages, { '*': { after: 3600000 } });
  assert.equal(silent.waited, 300000);
  assert.equal(silent.asked.length, 40);
  assert.deepEqual(silent.problems, many.map((route, i) => `${route}: ${i < 40 ? 'no answer' : 'not verified, the time ran out'}`));

  // The last requests get only the time that is left.
  const slow = await run(pages, { '*': { after: 29000, status: 503 } });
  assert.equal(slow.waited, 300000);
});

// Before a swap only staging holds the new release; afterwards, or without slots, visitors get production.
test('the action asks staging before a swap and the visitors\' site after it', () => {
  const action = fs.readFileSync(path.join(__dirname, 'action.yml'), 'utf8').replaceAll('\r\n', '\n');
  const step = name => { const at = action.indexOf(`\n    - name: ${name}`); assert.ok(at > 0, name); return { at, text: action.slice(at + 1, action.indexOf('\n    - name: ', at + 1) >>> 0) }; };
  const staging = step('Verify released web pages on staging');
  const visitors = step('Verify released web pages (post warm-up)');
  assert.ok(staging.text.includes("if: inputs.clean-node-runtime == 'true' && inputs.use-slot == 'true'\n"));
  assert.ok(staging.text.includes('WARM: ${{ inputs.warmup-url-staging }}\n'));
  assert.ok(step('Warm up staging').at < staging.at && staging.at < step('Swap slots').at);
  assert.ok(visitors.text.includes("if: inputs.clean-node-runtime == 'true' && (inputs.use-slot != 'true' || inputs.skip-swap != 'true')\n"));
  assert.ok(visitors.text.includes('WARM: ${{ inputs.warmup-url-prod }}\n'));
  assert.ok(step('Final warm up production').at < visitors.at && step('Fail if warm-up failed').at < visitors.at);
  for (const { text } of [staging, visitors]) for (const line of ['PACKAGE: ${{ inputs.package }}\n', 'PAGE_REDIRECTS: ${{ inputs.page-redirects }}\n', '/verify-web-pages.cjs"']) assert.ok(text.includes(line), line);
  const workflow = fs.readFileSync(path.join(__dirname, '../../workflows/deploy-template-web.yml'), 'utf8');
  assert.equal(workflow.split("page-redirects: ${{ inputs['page-redirects'] }}").length, 3, 'both deployment jobs pass the expected redirects on');
});

const tools = ['zip', 'unzip'].every(tool => !spawnSync(tool, ['-v']).error);
test('the whole check against a real package and a real site', { skip: !tools && 'needs zip and unzip' }, async t => {
  const root = sitePackage(t, files => { files['.next/server/app/help/prices.meta'] = { status: 307, headers: { location: '/' } }; });
  assert.equal(spawnSync('zip', ['-q', '-r', 'web.zip', '.next'], { cwd: root }).status, 0);
  let signin = NEW;
  const site = http.createServer((request, response) => {
    const to = { '/admin/orders': '/signin', '/help/prices': '/' }[request.url];
    if (to) { response.writeHead(307, { location: to }).end(); return; }
    response.statusCode = { '/_not-found': 404, '/_global-error': 500 }[request.url] ?? 200;
    response.end(page(request.url === '/signin' ? signin : NEW));
  }).listen(0, '127.0.0.1');
  t.after(() => site.close());
  await new Promise(resolve => site.once('listening', resolve));
  const settings = { RUNNER_TEMP: root, PACKAGE: path.join(root, 'web.zip'), WARM: `http://127.0.0.1:${site.address().port}/healthz?deep=true`, PAGE_REDIRECTS: '/admin/orders /signin' };
  const check = env => new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(__dirname, 'verify-web-pages.cjs')], { env: { ...process.env, ...settings, ...env } });
    let out = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { out += data; });
    child.on('close', status => resolve({ status, out }));
  });
  const good = await check({});
  assert.equal(good.status, 0, good.out);
  assert.match(good.out, /Expected redirects: \/admin\/orders to \/signin, \/help\/prices to \/\.\nEvery page that could be asked for shows this release/);
  for (const env of [{ WARM: '' }, { PACKAGE: 'missing.zip' }]) assert.equal((await check(env)).status, 1);
  // The same, with less patience than a deployment has.
  const short = env => main({ ...settings, ...env }, { seconds: 1, pause: 1 });
  await short({});
  await assert.rejects(short({ PAGE_REDIRECTS: '' }), /everywhere:\n  \/admin\/orders: an unexpected redirect to \/signin$/);
  signin = OLD;
  await assert.rejects(short({}), /everywhere:\n  \/signin: build u-X61IW$/);
  assert.deepEqual(fs.readdirSync(root).filter(name => name.startsWith('released-pages-')), []);
});
