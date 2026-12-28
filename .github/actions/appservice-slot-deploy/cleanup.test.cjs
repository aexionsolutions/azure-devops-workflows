const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { result: kuduResult } = require('./kudu-command.cjs');
const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash';
const unix = value => value.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_, drive) => '/' + drive.toLowerCase());

// Where Next 16.3.8 and later copies the pages it has served, under the page's name and not the build's.
const keptPages = '.next/server/route-cache/APP_PAGE/0487e3/$';

function fixture(check, options = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'appservice-cleanup-test-'));
  const root = path.join(temp, 'site', 'wwwroot');
  try {
    for (const folder of ['.next/cache', keptPages, '.next/server/app', 'uploads', 'node_modules']) {
      fs.mkdirSync(path.join(root, folder), { recursive: true });
    }
    for (const file of ['.next/cache/generated', keptPages + '/index.html', '.next/server/app/page.html',
      'uploads/keep.txt', 'node_modules/current.js', 'oryx-manifest.toml', 'node_modules.tar.zst']) {
      fs.writeFileSync(path.join(root, file), 'fixture');
    }
    options.setup?.(root, temp);
    const script = path.join(temp, 'run.sh');
    // Git Bash exposes Windows' temp directory through both /c/... and /tmp.
    // Use this shell's physical cwd for the positive fixture, as Kudu does.
    const parameter = options.wrongDirectory || options.wrongRoot ? '"$RUNTIME_TEST_ROOT"' : '"$(pwd -P)"';
    fs.writeFileSync(script, `source "${unix(path.join(__dirname, 'clean-node-runtime.sh'))}"\n${options.before || ''}\nclean_node_runtime ${parameter}\n`);
    const result = spawnSync(bash, [unix(script)], {
      cwd: options.wrongDirectory ? temp : root,
      env: { ...process.env, RUNTIME_TEST_ROOT: unix(options.wrongRoot ? temp : root) },
      encoding: 'utf8', windowsHide: true, timeout: 15000,
    });
    check(result, root, temp);
  } finally {
    assert.ok(path.resolve(temp).startsWith(path.resolve(os.tmpdir()) + path.sep));
    assert.ok(path.basename(temp).startsWith('appservice-cleanup-test-'));
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

test('clears generated caches, pages kept from an earlier release and Oryx archives while preserving pages, modules and uploads', () => {
  fixture((result, root) => {
    assert.equal(result.status, 0, result.stderr + result.stdout);
    for (const file of ['.next/cache', '.next/server/route-cache', 'oryx-manifest.toml', 'node_modules.tar.zst']) {
      assert.equal(fs.existsSync(path.join(root, file)), false, file);
    }
    for (const file of ['.next/server/app/page.html', 'uploads/keep.txt', 'node_modules/current.js']) {
      assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), 'fixture', file);
    }
  });
});

// Model a directory entry appearing between rm's last unlink and rmdir. Use a
// file for the counter because the cleanup captures stderr in a subshell.
function duringRemoval(effect) {
  return `
sleep() { echo "$1" >> waits; }
rm() {
  if [ "$*" != '-rf -- .next/server/route-cache' ]; then command rm "$@"; return; fi
  echo attempt >> attempts
  command rm "$@"
  ${effect}
}
busy() {
  mkdir -p .next/server/route-cache/APP_PAGE
  touch .next/server/route-cache/APP_PAGE/late
  echo "rm: cannot remove '.next/server/route-cache/APP_PAGE': Directory not empty" >&2
  return 1
}`;
}

test('a transient nonempty page directory recovers without stderr that would fail Kudu', () => {
  fixture((result, root) => {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.match(result.stdout, /APP_SERVICE_NODE_CLEANUP_COMPLETE\s*$/);
    assert.equal(fs.readFileSync(path.join(root, 'attempts'), 'utf8'), 'attempt\nattempt\n');
    assert.equal(fs.existsSync(path.join(root, '.next/server/route-cache')), false);
    assert.equal(fs.readFileSync(path.join(root, 'uploads/keep.txt'), 'utf8'), 'fixture');
  }, { before: duringRemoval('if [ ! -f waits ]; then busy; fi') });
});

test('a continually populated cache stops the upload after bounded retries and preserves startup files', () => {
  fixture((result, root) => {
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^Next cache still busy after four attempts\./);
    assert.match(result.stderr, /Directory not empty/);
    assert.throws(() => kuduResult({ ExitCode: result.status, Output: result.stdout, Error: result.stderr }, 'cleanup'), /cache stayed busy/);
    assert.doesNotMatch(result.stdout, /APP_SERVICE_NODE_CLEANUP_COMPLETE/);
    assert.equal(fs.readFileSync(path.join(root, 'waits'), 'utf8'), '1\n2\n3\n');
    assert.equal(fs.existsSync(path.join(root, 'node_modules.tar.zst')), true);
  }, { before: duringRemoval('busy') });
});

test('a cache recreated just after successful removal is cleaned again', () => {
  fixture((result, root) => {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(path.join(root, '.next/server/route-cache')), false);
    assert.equal(fs.readFileSync(path.join(root, 'waits'), 'utf8'), '1\n');
  }, { before: duringRemoval('if [ ! -f waits ]; then mkdir .next/server/route-cache; fi') });
});

test('a successful exit with an unexpected warning cannot become success', () => {
  fixture((result, root) => {
    assert.equal(result.status, 1);
    assert.match(result.stderr, /unexpected warning/);
    assert.equal(fs.existsSync(path.join(root, 'waits')), false);
    assert.doesNotMatch(result.stdout, /APP_SERVICE_NODE_CLEANUP_COMPLETE/);
  }, { before: duringRemoval('echo "unexpected warning" >&2') });
});

test('other removal errors are never retried, even with a nonempty directory error', () => {
  fixture((result, root) => {
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Permission denied/);
    assert.equal(fs.existsSync(path.join(root, 'waits')), false);
    assert.doesNotMatch(result.stdout, /APP_SERVICE_NODE_CLEANUP_COMPLETE/);
  }, { before: duringRemoval('echo "rm: Permission denied" >&2; busy') });
});

test('a parent replaced with a symlink between attempts cannot redirect the retry', { skip: process.platform === 'win32' }, () => {
  fixture((result, root) => {
    assert.equal(result.status, 1);
    assert.equal(fs.readFileSync(path.join(root, 'uploads/route-cache/keep'), 'utf8'), 'preserve\n');
    assert.equal(fs.readFileSync(path.join(root, 'attempts'), 'utf8'), 'attempt\n');
    assert.doesNotMatch(result.stdout, /APP_SERVICE_NODE_CLEANUP_COMPLETE/);
  }, { before: duringRemoval(`
    mkdir uploads/route-cache
    echo preserve > uploads/route-cache/keep
    mv .next/server .next/previous
    ln -s ../uploads .next/server
    echo "rm: cannot remove '.next/server/route-cache/APP_PAGE': Directory not empty" >&2
    return 1`) });
});

for (const option of ['wrongDirectory', 'wrongRoot']) test(`refuses ${option} before deleting anything`, () => {
  fixture((result, root) => {
    assert.equal(result.status, 1);
    assert.equal(fs.existsSync(path.join(root, 'oryx-manifest.toml')), true);
    assert.equal(fs.existsSync(path.join(root, '.next/cache/generated')), true);
    assert.equal(fs.existsSync(path.join(root, keptPages, 'index.html')), true);
  }, { [option]: true });
});

for (const cache of ['.next/cache', '.next/server/route-cache', '.next/server']) test(`refuses a symlink at ${cache} before deleting any artifacts`, { skip: process.platform === 'win32' }, () => {
  fixture((result, root, temp) => {
    assert.equal(result.status, 1);
    assert.equal(fs.existsSync(path.join(root, 'oryx-manifest.toml')), true);
    assert.equal(fs.readFileSync(path.join(temp, 'outside/keep'), 'utf8'), 'keep');
  }, { setup(root, temp) {
    fs.mkdirSync(path.join(temp, 'outside'));
    fs.mkdirSync(path.join(temp, 'outside/route-cache'));
    fs.writeFileSync(path.join(temp, 'outside/keep'), 'keep');
    fs.rmSync(path.join(root, cache), { recursive: true });
    fs.symlinkSync(path.join(temp, 'outside'), path.join(root, cache));
  } });
});

test('refuses a file where a cache folder belongs before deleting any artifacts', () => {
  fixture((result, root) => {
    assert.equal(result.status, 1);
    assert.equal(fs.existsSync(path.join(root, 'oryx-manifest.toml')), true);
    assert.equal(fs.existsSync(path.join(root, '.next/cache/generated')), true);
  }, { setup(root) {
    fs.rmSync(path.join(root, '.next/server/route-cache'), { recursive: true });
    fs.writeFileSync(path.join(root, '.next/server/route-cache'), 'not a folder');
  } });
});

test('removes the old modules symlink without following it', { skip: process.platform === 'win32' }, () => {
  fixture((result, root, temp) => {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(path.join(root, 'node_modules')), false);
    assert.equal(fs.readFileSync(path.join(temp, 'outside/keep'), 'utf8'), 'keep');
  }, { setup(root, temp) {
    fs.mkdirSync(path.join(temp, 'outside'));
    fs.writeFileSync(path.join(temp, 'outside/keep'), 'keep');
    fs.unlinkSync(path.join(root, 'node_modules/current.js'));
    fs.rmdirSync(path.join(root, 'node_modules'));
    fs.symlinkSync(path.join(temp, 'outside'), path.join(root, 'node_modules'));
  } });
});
