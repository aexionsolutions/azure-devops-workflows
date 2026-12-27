const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// A healthy site with the right version setting can still show an earlier release's pages: Next keeps
// finished pages on disk, and files it writes itself survive a deployment. Every page built by Next
// carries its build ID, so ask for the pages as a visitor does and compare that with the package.

// What the package says it contains: pages finished at build time, and pages built on request.
function released(root) {
  const read = file => fs.readFileSync(path.join(root, '.next', file), 'utf8');
  const build = read('BUILD_ID').trim();
  if (!/^[A-Za-z0-9_-]{6,}$/.test(build)) throw new Error('The package has no usable build ID.');
  const finished = Object.keys(JSON.parse(read('prerender-manifest.json')).routes);
  const html = route => ['app', 'pages'].map(kind => path.join(root, '.next', 'server', kind, (route === '/' ? '/index' : route) + '.html')).find(fs.existsSync);
  const fixed = finished.filter(html);
  const unmarked = fixed.filter(route => !fs.readFileSync(html(route), 'utf8').includes(build));
  if (unmarked.length) throw new Error(`The package's own pages do not carry its build ID, so this check cannot read them: ${unmarked.slice(0, 5).join(', ')}`);
  const onRequest = Object.entries(JSON.parse(read('app-path-routes-manifest.json')))
    .filter(([source, route]) => source.endsWith('/page') && !route.includes('[') && !finished.includes(route)).map(([, route]) => route);
  if (!fixed.length && !onRequest.length) throw new Error('The package lists no page that can be checked.');
  return { build, fixed: fixed.sort(), onRequest: [...new Set(onRequest)].sort() };
}

// 'released', 'other' (another build's page), 'redirect' (no page shown) or 'unknown'. Only the first is a yes.
function judge(reply, build) {
  if (reply.body.includes(build)) return { is: 'released' };
  const mark = /\\?"(?:b|buildId)\\?":\\?"([A-Za-z0-9_-]{15,})\\?"/.exec(reply.body);
  if (mark) return { is: 'other', detail: `build ${mark[1].slice(0, 7)}` };
  if (reply.status >= 300 && reply.status < 400) return { is: 'redirect' };
  return { is: 'unknown', detail: reply.error || `HTTP ${reply.status} without a build ID` };
}

async function verify(pages, io, { seconds = 300, pause = 10, atOnce = 4 } = {}) {
  const deadline = io.now() + seconds * 1000;
  const verdicts = new Map();
  let open = [...pages.fixed, ...pages.onRequest];
  for (;;) {
    const queue = [...open];
    await Promise.all(Array.from({ length: atOnce }, async () => {
      for (let route = queue.shift(); route !== undefined; route = queue.shift()) verdicts.set(route, judge(await io.get(route), pages.build));
    }));
    // A container that is still being replaced can answer for a moment; an old page on disk stays.
    open = open.filter(route => ['other', 'unknown'].includes(verdicts.get(route).is));
    if (!open.length || io.now() + pause * 1000 >= deadline) break;
    io.log(`${open.length} page(s) do not show this release yet (${open.slice(0, 5).join(', ')}). Checking them again in ${pause} seconds.`);
    await io.sleep(pause * 1000);
  }
  const problems = open.map(route => `${route}: ${verdicts.get(route).detail}`);
  const count = routes => routes.filter(route => verdicts.get(route).is === 'released').length;
  for (const [kind, routes] of [['finished at build time', pages.fixed], ['built on request', pages.onRequest]]) {
    io.log(`Pages ${kind}: ${count(routes)} of ${routes.length} show build ${pages.build.slice(0, 7)}.`);
    if (routes.length && !count(routes)) problems.push(`no page ${kind} was confirmed`);
  }
  return problems;
}

async function main(env) {
  if (!env.PACKAGE || !env.WARM) throw new Error('This check needs the package and the site\'s health URL.');
  const origin = new URL(env.WARM).origin;
  const root = fs.mkdtempSync(path.join(env.RUNNER_TEMP || os.tmpdir(), 'released-pages-'));
  try {
    // 11: one of the patterns matched nothing; released() reports a file that is really missing.
    const unzip = spawnSync('unzip', ['-q', '-o', env.PACKAGE, '.next/BUILD_ID', '.next/prerender-manifest.json',
      '.next/app-path-routes-manifest.json', '.next/server/*.html', '-d', root], { encoding: 'utf8', timeout: 120000 });
    if (unzip.error || ![0, 11].includes(unzip.status)) throw new Error('The package could not be read.');
    const problems = await verify(released(root), {
      now: Date.now, log: console.log, sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
      get: async route => {
        try {
          const reply = await fetch(origin + route, { redirect: 'manual', signal: AbortSignal.timeout(30000) });
          return { status: reply.status, body: await reply.text() };
        } catch (error) { return { status: 0, body: '', error: error.name === 'TimeoutError' ? 'no answer in 30 seconds' : 'no connection' }; }
      },
    });
    if (problems.length) throw new Error(`The site does not show this release everywhere:\n  ${problems.join('\n  ')}`);
    console.log('Every page that could be asked for shows this release.');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

module.exports = { released, judge, verify };
if (require.main === module) main(process.env).catch(error => { console.error(error.message); process.exitCode = 1; });
