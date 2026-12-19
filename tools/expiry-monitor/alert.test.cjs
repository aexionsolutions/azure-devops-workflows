const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

// Run the actual github-script step with an in-memory issue list and no GitHub client.
for (const [filename, subject] of [
  ['expiry-monitor.yml', 'Public TLS'],
  ['azure-expiry-monitor.yml', 'Azure dev'],
]) {
  const workflow = readFileSync(join(__dirname, '../../.github/workflows', filename), 'utf8');
  const alert = workflow.split(/\n +- name: /).find(step => step.startsWith('Maintain expiry alert'));
  const script = alert.split('script: |')[1];
  const title = `[expiry-monitor] ${subject} needs attention`;
  const cases = [
    // Job status, scan output, existing alert, expected issue action.
    ['success', 'true', false, 'create'],
    ['success', 'true', true, 'update'],
    ['success', 'false', true, 'close'],
    ['success', 'false', false, 'none'],
    ['failure', 'true', true, 'update'],
    ['failure', 'false', true, 'update'],
    ['failure', undefined, false, 'create'],
  ];
  if (subject === 'Public TLS') {
    cases.push(['success', '', true, 'update', true], ['success', 'invalid', false, 'create', true]);
  }

  for (const [status, attention, existing, expected, shouldFail = false] of cases) {
    test(`${subject} - ${status}, attention=${attention}, existing=${existing} should ${expected}`, async () => {
      const issues = [{ title, number: 1, pull_request: {} }, { title: 'Unrelated', number: 2 }];
      if (existing) issues.push({ title, number: 3 });
      const calls = [];
      const api = {
        listForRepo() {},
        create(data) {
          assert.equal(data.title, title);
          calls.push('create');
        },
        update(data) {
          assert.equal(data.issue_number, 3);
          calls.push(data.state === 'closed' ? 'close' : 'update');
        },
      };
      let failed = false;
      await runInNewContext(`(async () => {\n${script}\n})()`, {
        github: {
          rest: { issues: api },
          async paginate(route, options) {
            assert.equal(route, api.listForRepo);
            assert.equal(options.state, 'open');
            assert.equal(options.creator, 'github-actions[bot]');
            return issues;
          },
        },
        context: { repo: { owner: 'owner', repo: 'repo' }, runId: 1 },
        process: { env: { MONITOR_STATUS: status, NEEDS_ATTENTION: attention, MONITOR_ENV: 'dev' } },
        core: { setFailed() { failed = true; } },
      });
      assert.deepEqual(calls, expected === 'none' ? [] : [expected]);
      assert.equal(failed, shouldFail);
    });
  }
}
