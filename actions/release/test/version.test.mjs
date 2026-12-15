import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatVersion,
  highestStable,
  lineOf,
  nextDevNumber,
  nextVersion,
  parseCommit,
  parseTag,
  parseVersion,
  renderNotes,
  truncateBody,
} from '../version.mjs';

const commit = (message, hash = 'abcdef1234567890') => parseCommit(hash, message);

function next(base, messages, options = {}) {
  const plan = nextVersion({
    base: base === null ? null : parseVersion(base),
    commits: messages.map((m) => commit(m)),
    branch: 'main',
    breakingType: 'auto',
    featType: 'auto',
    initialVersion: parseVersion('0.0.1'),
    ...options,
  });
  return plan && { version: formatVersion(plan.version), notes: plan.notes };
}

describe('parseCommit', () => {
  it('reads type, scope and subject', () => {
    assert.deepEqual(commit('feat(api): add a route'), {
      hash: 'abcdef1234567890',
      type: 'feat',
      scope: 'api',
      subject: 'add a route',
      breaking: false,
      releaseAs: null,
    });
  });

  it('marks a breaking change by ! and by footer', () => {
    assert.equal(commit('fix(db)!: drop a column').breaking, true);
    assert.equal(commit('fix: a\n\nBREAKING CHANGE: gone').breaking, true);
    assert.equal(commit('fix: a\n\nBREAKING-CHANGE: gone').breaking, true);
    assert.equal(commit('fix: a\n\nnot a BREAKING CHANGE: footer').breaking, false);
  });

  it('ignores the body of a non-conventional commit', () => {
    const c = commit('Merge pull request #1\n\nBREAKING CHANGE: x\nRelease-As: 9.0.0');
    assert.equal(c.type, null);
    assert.equal(c.breaking, false);
    assert.equal(c.releaseAs, null);
  });

  it('reads a Release-As footer', () => {
    assert.equal(commit('chore: x\n\nRelease-As: 1.0.0').releaseAs, '1.0.0');
    assert.equal(commit('chore: x\n\nrelease-as: 2.0.0').releaseAs, '2.0.0');
  });
});

describe('nextVersion bumps', () => {
  it('applies the 1.x standard', () => {
    assert.equal(next('1.4.2', ['feat!: a']).version, '2.0.0');
    assert.equal(next('1.4.2', ['feat: a']).version, '1.5.0');
    assert.equal(next('1.4.2', ['fix: a']).version, '1.4.3');
  });

  it('applies the 0.x standard', () => {
    assert.equal(next('0.3.2', ['feat!: a']).version, '0.4.0');
    assert.equal(next('0.3.2', ['fix: a\n\nBREAKING CHANGE: b']).version, '0.4.0');
    assert.equal(next('0.3.2', ['feat: a']).version, '0.3.3');
  });

  it('releases a patch for every patch type', () => {
    for (const type of ['fix', 'perf', 'revert', 'refactor', 'build']) {
      assert.equal(next('1.0.0', [`${type}: a`])?.version, '1.0.1', type);
    }
  });

  it('treats feature and upper-case types as releasable', () => {
    assert.equal(next('1.0.0', ['feature: a']).version, '1.1.0');
    assert.equal(next('1.0.0', ['Feat: a']).version, '1.1.0');
  });

  it('releases nothing for other types', () => {
    for (const type of ['chore', 'docs', 'ci', 'test', 'style']) {
      assert.equal(next('1.0.0', [`${type}: a`]), null, type);
    }
    assert.equal(next('1.0.0', ['Merge branch main', 'update readme']), null);
  });

  it('takes the highest bump among the commits', () => {
    assert.equal(next('1.0.0', ['fix: a', 'feat: b', 'chore: c']).version, '1.1.0');
    assert.equal(next('1.0.0', ['fix: a', 'refactor!: b']).version, '2.0.0');
  });

  it('applies explicit knobs in every range', () => {
    assert.equal(next('0.3.2', ['feat: a'], { featType: 'minor' }).version, '0.4.0');
    assert.equal(next('0.3.2', ['feat!: a'], { breakingType: 'major' }).version, '1.0.0');
    assert.equal(next('1.4.2', ['feat: a'], { featType: 'patch' }).version, '1.4.3');
    assert.equal(next('1.4.2', ['feat!: a'], { breakingType: 'minor' }).version, '1.5.0');
  });

  it('governs a breaking feat by the breaking rule only', () => {
    assert.equal(next('0.3.2', ['feat!: a'], { breakingType: 'patch', featType: 'minor' }).version, '0.3.3');
  });
});

describe('Release-As and initial-version', () => {
  it('forces the newest Release-As', () => {
    assert.equal(next('0.9.0', ['chore: b\n\nRelease-As: 1.0.0', 'chore: a\n\nRelease-As: 0.9.5']).version, '1.0.0');
  });

  it('rejects a Release-As that is not above the base or not X.Y.Z', () => {
    assert.throws(() => next('1.2.0', ['chore: a\n\nRelease-As: 1.2.0']), /not above 1\.2\.0/);
    assert.throws(() => next('1.2.0', ['chore: a\n\nRelease-As: 1.1.0']), /not above/);
    assert.throws(() => next('1.2.0', ['chore: a\n\nRelease-As: 2.0']), /not X\.Y\.Z/);
  });

  it('rejects a Release-As outside the branch line', () => {
    assert.throws(() => next('1.2.0', ['chore: a\n\nRelease-As: 2.0.0'], { branch: 'v1' }), /only accepts 1\.x/);
  });

  it('starts at initial-version when there is no base', () => {
    assert.equal(next(null, ['fix: a']).version, '0.0.1');
    assert.equal(next(null, ['feat!: a'], { initialVersion: parseVersion('1.1.0') }).version, '1.1.0');
    assert.equal(next(null, ['chore: a']), null);
  });

  it('rejects an initial-version outside the branch line', () => {
    assert.throws(() => next(null, ['fix: a'], { branch: 'v1' }), /initial-version/);
  });

  it('parses only plain X.Y.Z versions', () => {
    for (const bad of ['1.0', 'v1.0.0', '01.0.0', '1.0.0-rc.1', ' 1.0.0', '']) assert.equal(parseVersion(bad), null, bad);
  });
});

describe('branch lines', () => {
  it('derives the line from the branch name', () => {
    assert.deepEqual(lineOf('v1'), { major: 1, minor: null });
    assert.deepEqual(lineOf('v1.11'), { major: 1, minor: 11 });
    assert.deepEqual(lineOf('v1.x'), { major: 1, minor: null });
    assert.deepEqual(lineOf('v1.11.x'), { major: 1, minor: 11 });
    assert.deepEqual(lineOf('release/v2'), { major: 2, minor: null });
  });

  it('gives no line to other branches', () => {
    for (const name of ['main', 'develop', 'release/foo', 'v1.11.2', 'dev1', 'v01', 'feat/v1-thing', 'v1-hotfix']) {
      assert.equal(lineOf(name), null, name);
    }
  });

  it('clamps a breaking change on vN to the feat bump, with a note', () => {
    const plan = next('1.13.2', ['feat!: a'], { branch: 'v1' });
    assert.equal(plan.version, '1.14.0');
    assert.match(plan.notes[0], /Breaking changes are released as a minor bump.*"v1".*1\.x/);
  });

  it('clamps feat and breaking changes on vN.M to a patch, with notes', () => {
    assert.equal(next('1.11.1', ['feat: a'], { branch: 'v1.11' }).version, '1.11.2');
    assert.match(next('1.11.1', ['feat: a'], { branch: 'v1.11' }).notes[0], /Features are released as a patch bump/);
    const plan = next('1.11.1', ['feat!: a', 'feat: b'], { branch: 'v1.11' });
    assert.equal(plan.version, '1.11.2');
    assert.equal(plan.notes.length, 2);
  });

  it('adds no note when the bump fits the line', () => {
    assert.deepEqual(next('1.13.2', ['feat: a'], { branch: 'v1' }), { version: '1.14.0', notes: [] });
    assert.deepEqual(next('2.0.0', ['feat!: a'], { branch: 'main' }), { version: '3.0.0', notes: [] });
  });

  it('fails when the last release is above the line', () => {
    assert.throws(() => next('2.0.0', ['fix: a'], { branch: 'v1' }), /Last release/);
    assert.throws(() => next('1.12.0', ['fix: a'], { branch: 'v1.11' }), /Last release/);
  });

  it('opens a new line at its first version when the last release is below it', () => {
    assert.equal(next('1.13.2', ['fix: a'], { branch: 'v2' }).version, '2.0.0');
    assert.equal(next('1.13.2', ['feat!: a'], { branch: 'v2' }).version, '2.0.0');
    assert.equal(next('2.2.5', ['fix: a'], { branch: 'v2.3' }).version, '2.3.0');
    assert.equal(next('1.13.2', ['chore: a'], { branch: 'v2' }), null);
    assert.equal(next('1.13.2', ['chore: a\n\nRelease-As: 2.1.0'], { branch: 'v2' }).version, '2.1.0');
  });
});

describe('tags', () => {
  const names = [
    'v2.0.0',
    'v2.0.0-dev.142',
    'v2.0.0-dev.3',
    'v2.1.0-dev.1',
    'v1.3',
    'v3',
    'dev',
    'site-v9.9.9',
    'site-v2.0.0-dev.900',
    'generic-verifier@v0.0.1',
  ];

  it('keeps only the tags of the prefix', () => {
    assert.deepEqual(
      names.map((n) => parseTag(n, 'v')).filter(Boolean).map((t) => t.name),
      ['v2.0.0', 'v2.0.0-dev.142', 'v2.0.0-dev.3', 'v2.1.0-dev.1'],
    );
    assert.deepEqual(
      names.map((n) => parseTag(n, 'site-v')).filter(Boolean).map((t) => t.name),
      ['site-v9.9.9', 'site-v2.0.0-dev.900'],
    );
    assert.equal(parseTag('1.2.3', '')?.name, '1.2.3');
    assert.equal(parseTag('v1.2.3', ''), null);
  });

  it('numbers dev versions after the highest legacy number of the same version', () => {
    const tags = names.map((n) => parseTag(n, 'v')).filter(Boolean);
    assert.equal(nextDevNumber(tags, parseVersion('2.0.0')), 143);
    assert.equal(nextDevNumber(tags, parseVersion('2.1.0')), 2);
    assert.equal(nextDevNumber(tags, parseVersion('2.2.0')), 1);
  });

  it('finds the highest stable tag by version, not by name', () => {
    const tags = ['v1.9.0', 'v1.10.0', 'v1.10.0-dev.5', 'v1.2.0'].map((n) => parseTag(n, 'v'));
    assert.equal(highestStable(tags).name, 'v1.10.0');
    assert.equal(highestStable([parseTag('v1.0.0-dev.1', 'v')]), null);
  });
});

describe('renderNotes', () => {
  it('groups releasable commits by section, with notes first', () => {
    const notes = renderNotes({
      version: '1.1.0',
      tag: 'v1.1.0',
      previousTag: 'v1.0.0',
      date: '2026-12-15',
      commits: ['feat(api): a', 'fix: b', 'feat!: c', 'refactor: d'].map((m) => commit(m)),
      notes: ['clamped'],
      repoUrl: 'https://github.com/o/r',
    });
    assert.match(notes, /^## \[1\.1\.0\]\(https:\/\/github\.com\/o\/r\/compare\/v1\.0\.0\.\.\.v1\.1\.0\) \(2026-12-15\)/);
    const order = ['### Notes', '### BREAKING CHANGES', '### Features', '### Bug Fixes', '### Code Refactoring'];
    const positions = order.map((h) => notes.indexOf(h));
    assert.ok(positions.every((p, i) => p > 0 && (i === 0 || p > positions[i - 1])), notes);
    assert.match(notes, /\* \*\*api:\*\* a \(\[abcdef1\]/);
  });

  it('has a plain title without a previous tag', () => {
    const notes = renderNotes({ version: '0.0.1', tag: 'v0.0.1', previousTag: null, date: 'd', commits: [], notes: [], repoUrl: 'u' });
    assert.equal(notes, '## 0.0.1 (d)\n');
  });
});

describe('truncateBody', () => {
  it('keeps a body under the limit', () => {
    assert.equal(truncateBody('a\nb\n', 10, 'see CHANGELOG.md'), 'a\nb\n');
  });

  it('cuts at a line end and adds the pointer within the limit', () => {
    const body = Array.from({ length: 2000 }, (_, i) => `* entry ${i}`).join('\n');
    const out = truncateBody(body, 1000, 'See CHANGELOG.md.');
    assert.ok(out.length <= 1000, String(out.length));
    assert.ok(out.endsWith('See CHANGELOG.md._\n'));
    assert.match(out, /\* entry \d+\n\n_The list is truncated/);
    assert.ok(body.startsWith(out.slice(0, out.indexOf('\n\n_The list'))));
  });
});
