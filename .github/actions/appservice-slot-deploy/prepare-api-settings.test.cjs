const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { desired } = require('./prepare-api-settings.cjs');

test('plans exactly the settings of a mounted package, and the release label only when it is complete', () => {
  const mounted = { WEBSITE_RUN_FROM_PACKAGE: '1', SCM_DO_BUILD_DURING_DEPLOYMENT: 'false' };
  assert.deepEqual(desired({ API_ENVIRONMENT: 'dev', EXPECT_VERSION: '1.2.3', B2C_AUTHORITY: 'a website setting' }),
    { settings: { ...mounted, BUILD_VERSION: '1.2.3', ENV: 'dev' }, remove: [] });
  for (const env of [{}, { API_ENVIRONMENT: 'dev' }, { EXPECT_VERSION: '1.2.3' }]) assert.deepEqual(desired(env), { settings: mounted, remove: [] });
});

// The real script with a pretend Azure. A settings write queues a replacement of the SCM process that
// arrives only after REPLACED_AFTER further looks; time runs a hundred times faster.
function prepare(t, { current = {}, replacedAfter = 3, env = {}, scm = 'ok' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prepare-api-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = name => path.join(root, name);
  fs.writeFileSync(file('settings.json'), JSON.stringify(current));
  fs.writeFileSync(file('fast.cjs'), `const start = Date.now(), now = Date.now, later = setTimeout;
Date.now = () => start + (now() - start) * 100;
globalThis.setTimeout = (run, ms, ...rest) => later(run, ms / 100, ...rest);`);
  const tool = (name, code) => fs.writeFileSync(file(name), `#!${process.execPath}
const fs = require('node:fs'); const args = process.argv.slice(2); const all = args.join(' ');
const read = (name, or) => fs.existsSync('${root}/' + name) ? fs.readFileSync('${root}/' + name, 'utf8') : or;
const write = (name, text) => fs.writeFileSync('${root}/' + name, String(text)); const log = text => fs.appendFileSync('${root}/calls', text + '\\n');
${code}`, { mode: 0o755 });
  tool('az', `
const settings = JSON.parse(read('settings.json'));
if (all.includes('list-publishing-credentials')) console.log(JSON.stringify({ publishingUserName: 'fixture-user', publishingPassword: 'fixture-password' }));
else if (all.includes('appsettings list')) { log('read' + (all.includes('--slot staging') ? ' staging' : '')); console.log(JSON.stringify(Object.entries(settings).map(([name, value]) => ({ name, value })))); }
else if (all.includes('appsettings set')) {
  const pairs = args.slice(args.indexOf('--settings') + 1, args.indexOf('--output'));
  for (const pair of pairs) settings[pair.split('=')[0]] = pair.slice(pair.indexOf('=') + 1);
  write('settings.json', JSON.stringify(settings)); write('queued', 0); log('set ' + pairs.map(pair => pair.split('=')[0]).sort().join(','));
} else { log('unexpected az ' + all); process.exit(9); }`);
  tool('curl', `
const request = JSON.parse(fs.readFileSync(0, 'utf8'));
log('look ' + request.dir + ' ' + args.at(-1));
if ('${scm}' === 'down') process.exit(7);
let process_ = 100; const queued = read('queued', null);
if (queued !== null) { write('queued', Number(queued) + 1); if (Number(queued) >= ${replacedAfter}) process_ = 200; }
console.log(JSON.stringify({ ExitCode: 0, Error: '', Output: 'SCM_PROCESS:' + process_ + ':12345\\n' }));`);
  const result = spawnSync(process.execPath, ['--require', file('fast.cjs'), path.join(__dirname, 'prepare-api-settings.cjs')], {
    cwd: root, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, PATH: `${root}${path.delimiter}${process.env.PATH}`, RUNNER_TEMP: root, RG: 'qa-rg', APP: 'qa-api', SLOT: '', API_ENVIRONMENT: 'dev', EXPECT_VERSION: '1.2.3', ...env },
  });
  return { ...result, calls: fs.existsSync(file('calls')) ? fs.readFileSync(file('calls'), 'utf8').trim().split('\n') : [], settings: JSON.parse(fs.readFileSync(file('settings.json'), 'utf8')), files: fs.readdirSync(root) };
}
const released = { WEBSITE_RUN_FROM_PACKAGE: '1', SCM_DO_BUILD_DURING_DEPLOYMENT: 'false', ENV: 'dev' };
const posix = { skip: process.platform === 'win32' && 'needs executable scripts' };

test('writes only what differs, then waits for the replacement of the SCM process', posix, t => {
  const { status, stdout, stderr, calls, settings, files } = prepare(t, { current: { ...released, BUILD_VERSION: '1.2.2', OTHER: 'kept' } });
  assert.equal(status, 0, stderr);
  assert.equal(calls.filter(call => call.startsWith('set')).join(), 'set BUILD_VERSION');
  assert.deepEqual(settings, { ...released, BUILD_VERSION: '1.2.3', OTHER: 'kept' });
  // One look before the write, three at the old process, then the new one until it has been there for ten seconds.
  const looks = calls.slice(calls.indexOf('set BUILD_VERSION')).filter(call => call.startsWith('look'));
  assert.ok(looks.length >= 5, calls.join('\n'));
  assert.ok(calls.findIndex(call => call.startsWith('look')) < calls.indexOf('set BUILD_VERSION'));
  assert.ok(looks.every(call => call === 'look /home https://qa-api.scm.azurewebsites.net/api/command'));
  assert.match(stdout, /API settings prepared for production \(changed\)/);
  assert.equal(files.some(name => name.endsWith('settings-ready')), false, 'the later start check stays in place');
});

test('a second attempt with the same release writes nothing', posix, t => {
  const { status, stdout, calls } = prepare(t, { current: { ...released, BUILD_VERSION: '1.2.3' } });
  assert.equal(status, 0);
  assert.deepEqual(calls, ['read', 'look /home https://qa-api.scm.azurewebsites.net/api/command']);
  assert.match(stdout, /\(unchanged\)/);
});

test('asks the slot that is about to be deployed', posix, t => {
  const { status, calls } = prepare(t, { env: { SLOT: 'staging' }, replacedAfter: 0 });
  assert.equal(status, 0);
  assert.equal(calls[0], 'read staging');
  assert.ok(calls.filter(call => call.startsWith('look')).every(call => call.includes('https://qa-api-staging.scm.')));
});

test('no replacement within ten minutes blocks the upload', posix, t => {
  const { status, stderr } = prepare(t, { replacedAfter: 1e9 });
  assert.equal(status, 1);
  assert.match(stderr, /SCM did not confirm a stable replacement after settings changed; package upload is blocked/);
});

test('an SCM that cannot be asked stops before anything is written', posix, t => {
  const { status, stderr, calls } = prepare(t, { scm: 'down' });
  assert.equal(status, 1);
  assert.match(stderr, /SCM is unavailable before settings preparation/);
  assert.equal(calls.some(call => call.startsWith('set')), false);
});

test('a missing or unsafe target is refused', () => {
  for (const env of [{ RG: '', APP: 'qa-api' }, { RG: 'qa-rg', APP: '' }, { RG: 'qa-rg', APP: 'x.invalid/' }]) {
    const result = spawnSync(process.execPath, [path.join(__dirname, 'prepare-api-settings.cjs')], { encoding: 'utf8', timeout: 10000, env: { ...process.env, SLOT: '', ...env } });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Missing or invalid deployment environment/);
  }
});
