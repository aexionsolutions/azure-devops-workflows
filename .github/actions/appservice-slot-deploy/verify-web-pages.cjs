const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// A healthy site with the right version setting can still show an earlier release's pages: Next keeps
// finished pages on disk, and files it writes itself survive a deployment. So ask for every page the
// package contains, as a visitor does, and require the right status and the package's build in it.

const BUILD = /^[A-Za-z0-9_-]{6,}$/;
const isBuild = id => typeof id === 'string' && BUILD.test(id);
// The only answers a browser follows. Any other 3xx, such as 304, leaves the visitor where they are, whatever it names.
const REDIRECTS = [301, 302, 303, 307, 308];

// The build IDs in the field Next itself writes: "b" in the App Router's root row, "buildId" in the
// Pages Router's data. An ID anywhere else in the page says nothing about which build made it.
function builds(html) {
  const found = new Set();
  const note = (text, key) => { try { const id = JSON.parse(text)[key]; if (isBuild(id)) found.add(id); } catch { /* unreadable is not a build */ } };
  for (const [, data] of html.matchAll(/<script\b[^>]*\bid="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/g)) note(data, 'buildId');
  let flight = '';
  for (const [, push] of html.matchAll(/<script\b[^>]*>self\.__next_f\.push\((\[1,[\s\S]*?\])\)<\/script>/g)) {
    try { flight += JSON.parse(push)[1]; } catch { return []; }
  }
  for (const [, row] of flight.matchAll(/(?:^|\n)0:(\{.*)/g)) note(row, 'b');
  return [...found];
}

// "/from /to" on each line: redirects the site decides while it answers, which no package can declare. A destination
// without a query allows the site to add one, such as where to return to; one with a query is meant exactly.
function declaredRedirects(text) {
  return new Map(text.split('\n').map(line => line.trim()).filter(Boolean).map(line => {
    const [from, to, more] = line.split(/\s+/);
    if (!from.startsWith('/') || !/^(\/|https?:\/\/)/.test(to ?? '') || more) throw new Error('Each expected page redirect needs one page and one destination: /from /to');
    return [from, { to }];
  }));
}

// What the package says a visitor gets: each page whose address has no parameter, whether it was finished
// at build time or is built on request, and the status or redirect it answers with.
function released(root, expectedRedirects = '') {
  const next = path.join(root, '.next');
  const read = file => fs.readFileSync(path.join(next, file), 'utf8');
  const json = file => JSON.parse(read(file));
  const build = read('BUILD_ID').trim();
  if (!isBuild(build)) throw new Error('The package has no usable build ID.');

  const prerendered = json('prerender-manifest.json').routes;
  const app = Object.entries(json('app-path-routes-manifest.json'));
  const appPages = new Set(app.filter(([source]) => source.endsWith('/page')).map(([, route]) => route));
  const endpoints = new Set(app.filter(([source]) => source.endsWith('/route')).map(([, route]) => route));
  // The Pages Router's own frame, its error documents and its API are not pages that can be asked for.
  const older = Object.fromEntries(Object.entries(json('server/pages-manifest.json'))
    .filter(([route]) => !['/404', '/500', '/_app', '/_document', '/_error'].includes(route) && !/^\/api(\/|$)/.test(route)));

  const kinds = new Map();
  const askable = route => !/[[(]/.test(route);
  for (const route of appPages) if (askable(route)) kinds.set(route, 'app');
  for (const route of Object.keys(older)) if (askable(route)) kinds.set(route, 'pages');
  for (const [route, { srcRoute }] of Object.entries(prerendered)) {
    const source = srcRoute ?? route;
    if (appPages.has(source)) kinds.set(route, 'app');
    else if (source in older) kinds.set(route, 'pages');
    else if (!endpoints.has(source)) throw new Error(`The package lists ${route} without saying what it is.`);
  }

  const fixedRedirects = new Map(json('routes-manifest.json').redirects
    .filter(rule => !rule.has && !rule.missing).map(rule => [rule.source, { to: rule.destination, status: rule.statusCode }]));
  const declared = declaredRedirects(expectedRedirects);
  const unknown = [...declared.keys()].filter(route => !kinds.has(route));
  if (unknown.length) throw new Error(`A redirect is expected for a page the package does not have: ${unknown.join(', ')}`);

  const missing = [];
  const unreadable = [];
  const pages = [...kinds].sort(([a], [b]) => (a < b ? -1 : 1)).map(([route, kind]) => {
    const file = path.join(next, 'server', kind, route === '/' ? 'index' : route);
    const fixed = route in prerendered || !!older[route]?.endsWith('.html');
    const page = { route, fixed, status: { '/_not-found': 404, '/_global-error': 500 }[route] ?? 200 };
    if (fixed) {
      const meta = fs.existsSync(file + '.meta') ? JSON.parse(fs.readFileSync(file + '.meta', 'utf8')) : {};
      page.status = meta.status ?? page.status;
      if (REDIRECTS.includes(page.status)) page.redirect = { to: meta.headers?.location, status: page.status };
      else if (!fs.existsSync(file + '.html')) missing.push(route);
      else if (String(builds(fs.readFileSync(file + '.html', 'utf8'))) !== build) unreadable.push(route);
    }
    page.redirect = fixedRedirects.get(route) ?? page.redirect ?? declared.get(route);
    return page;
  });
  if (missing.length) throw new Error(`The package lists these pages as finished but holds no file for them: ${missing.join(', ')}`);
  if (unreadable.length) throw new Error(`These pages of the package do not carry its build ID where Next writes it, so this check cannot read them: ${unreadable.join(', ')}`);
  if (!pages.length) throw new Error('The package lists no page that can be checked.');
  return { build, pages };
}

// Where a visitor who asked for `route` ends up: as the browser works it out, from the address that was asked for.
const target = (location, route, origin) => { try { return new URL(location, origin + route); } catch { return null; } };
// For the log: never the query, which can hold a person's address or a token.
const shown = (to, origin) => (to.origin === origin ? '' : to.origin) + to.pathname;
// The same names with the same values; the order of different names says nothing.
const query = to => JSON.stringify([...to.searchParams].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

// What is wrong with an answered redirect, or nothing.
function redirectProblem(to, status, page, origin) {
  if (!page.redirect) return `an unexpected redirect to ${shown(to, origin)}`;
  const expected = page.redirect.to ? target(page.redirect.to, page.route, origin) : null;
  if (!expected || shown(to, origin) !== shown(expected, origin) || ![undefined, status].includes(page.redirect.status)) {
    return `HTTP ${status} to ${shown(to, origin)}, not the expected redirect`;
  }
  return expected.search && query(to) !== query(expected) ? `HTTP ${status} to ${shown(to, origin)} with another query than expected` : '';
}

// 'released' and 'redirect' (an expected one, to its expected destination) are the only good answers.
function judge(reply, page, build, origin) {
  if (reply.error) return { is: 'unknown', detail: reply.error };
  const found = builds(reply.body);
  const other = found.length === 1 && found[0] !== build ? `build ${found[0].slice(0, 7)}` : '';
  if (REDIRECTS.includes(reply.status)) {
    const to = reply.location ? target(reply.location, page.route, origin) : null;
    if (!to) return { is: 'wrong', detail: `HTTP ${reply.status} without a destination` };
    const problem = redirectProblem(to, reply.status, page, origin);
    return problem ? { is: 'wrong', detail: problem } : { is: 'redirect', detail: shown(to, origin) };
  }
  if (page.redirect) return { is: 'wrong', detail: `HTTP ${reply.status} instead of the expected redirect` };
  if (reply.status !== page.status) return { is: 'wrong', detail: [`HTTP ${reply.status}, expected ${page.status}`, other].filter(Boolean).join(', ') };
  if (other) return { is: 'wrong', detail: other };
  if (found.length > 1) return { is: 'wrong', detail: `conflicting build IDs ${found.map(id => id.slice(0, 7)).join(' and ')}` };
  return found.length ? { is: 'released' } : { is: 'wrong', detail: `HTTP ${reply.status} without a readable build ID` };
}

async function verify({ build, pages }, io, { seconds = 300, pause = 10, atOnce = 4, each = 30 } = {}) {
  const deadline = io.now() + seconds * 1000;
  const verdicts = new Map();
  const good = page => ['released', 'redirect'].includes(verdicts.get(page.route)?.is);
  let open = pages;
  for (;;) {
    const queue = [...open];
    await Promise.all(Array.from({ length: atOnce }, async () => {
      for (;;) {
        const left = deadline - io.now();
        if (!queue.length || left <= 0) return;
        const page = queue.shift();
        verdicts.set(page.route, judge(await io.get(page.route, Math.min(left, each * 1000)), page, build, io.origin));
      }
    }));
    // A container that is still being replaced can answer for a moment; an old page on disk stays.
    open = open.filter(page => !good(page));
    if (!open.length || io.now() + pause * 1000 >= deadline) break;
    io.log(`${open.length} page(s) do not show this release yet (${open.slice(0, 5).map(page => page.route).join(', ')}). Checking them again in ${pause} seconds.`);
    await io.sleep(pause * 1000);
  }
  for (const [kind, fixed] of [['finished at build time', true], ['built on request', false]]) {
    const all = pages.filter(page => page.fixed === fixed);
    io.log(`Pages ${kind}: ${all.filter(page => verdicts.get(page.route)?.is === 'released').length} of ${all.length} show build ${build.slice(0, 7)}.`);
  }
  const redirects = pages.filter(page => verdicts.get(page.route)?.is === 'redirect');
  if (redirects.length) io.log(`Expected redirects: ${redirects.map(page => `${page.route} to ${verdicts.get(page.route).detail}`).join(', ')}.`);
  const problems = open.map(page => `${page.route}: ${verdicts.get(page.route)?.detail ?? 'not verified, the time ran out'}`);
  if (redirects.length === pages.length) problems.push('every page redirects, so none was confirmed');
  return problems;
}

async function main(env, limits) {
  if (!env.PACKAGE || !env.WARM) throw new Error('This check needs the package and the health URL of the site that was deployed.');
  const { origin } = new URL(env.WARM);
  const root = fs.mkdtempSync(path.join(env.RUNNER_TEMP || os.tmpdir(), 'released-pages-'));
  try {
    // 11: one of the patterns matched nothing; released() reports a file that is really missing.
    const unzip = spawnSync('unzip', ['-q', '-o', env.PACKAGE, '.next/BUILD_ID', '.next/prerender-manifest.json', '.next/routes-manifest.json',
      '.next/app-path-routes-manifest.json', '.next/server/pages-manifest.json', '.next/server/*.html', '.next/server/*.meta', '-d', root], { encoding: 'utf8', timeout: 120000 });
    if (unzip.error || ![0, 11].includes(unzip.status)) throw new Error('The package could not be read.');
    const problems = await verify(released(root, env.PAGE_REDIRECTS), {
      origin, now: Date.now, log: console.log, sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
      get: async (route, ms) => {
        try {
          const reply = await fetch(origin + route, { redirect: 'manual', signal: AbortSignal.timeout(ms) });
          return { status: reply.status, location: reply.headers.get('location'), body: await reply.text() };
        } catch (error) { return { error: error.name === 'TimeoutError' ? `no answer in ${Math.ceil(ms / 1000)} seconds` : 'no connection' }; }
      },
    }, limits);
    if (problems.length) throw new Error(`The site does not show this release everywhere:\n  ${problems.join('\n  ')}`);
    console.log('Every page that could be asked for shows this release.');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

module.exports = { builds, released, verify, main };
if (require.main === module) main(process.env).catch(error => { console.error(error.message); process.exitCode = 1; });
