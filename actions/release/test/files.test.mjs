import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  parseVersionFiles,
  prependChangelog,
  releaseFileChanges,
  updateJson,
  updateMarkedLines,
  updatePackageLock,
  updatePomXml,
} from '../files.mjs';

const POM = `<?xml version="1.0"?>
<project>
  <!-- <version>0.0.0</version> -->
  <parent>
    <groupId>g</groupId>
    <version>3.2.1</version>
  </parent>
  <artifactId>app</artifactId>
  <version>1.3.0</version>
  <dependencies>
    <dependency><version>2.0.12</version></dependency>
  </dependencies>
</project>
`;

describe('package files', () => {
  it('changes only the version of package.json and keeps the indent', () => {
    const text = '{\n    "name": "x",\n    "version": "1.0.0",\n    "dependencies": { "a": "1.0.0" }\n}\n';
    const out = updateJson(text, ['version'], '1.1.0');
    assert.equal(out, '{\n    "name": "x",\n    "version": "1.1.0",\n    "dependencies": {\n        "a": "1.0.0"\n    }\n}\n');
    assert.equal(updateJson('{"name":"x"}', ['version'], '1.1.0'), null);
  });

  it('keeps a one-line JSON file on one line', () => {
    assert.equal(updateJson('{"version":"1.0.0"}', ['version'], '2.0.0'), '{"version":"2.0.0"}');
  });

  it('updates both versions of package-lock.json', () => {
    const lock = `${JSON.stringify({ name: 'x', version: '1.0.0', packages: { '': { version: '1.0.0' }, 'node_modules/a': { version: '1.0.0' } } }, null, 2)}\n`;
    const out = JSON.parse(updatePackageLock(lock, '1.1.0'));
    assert.equal(out.version, '1.1.0');
    assert.equal(out.packages[''].version, '1.1.0');
    assert.equal(out.packages['node_modules/a'].version, '1.0.0');
    assert.equal(updatePackageLock('{"lockfileVersion":3}', '1.1.0'), null);
  });

  it('updates the project version of pom.xml, not the parent nor a comment', () => {
    const out = updatePomXml(POM, '1.4.0');
    assert.equal(out, POM.replace('<version>1.3.0</version>', '<version>1.4.0</version>'));
    assert.equal(updatePomXml('<project><parent><version>1</version></parent></project>', '2.0.0'), null);
  });
});

describe('version-files', () => {
  it('parses both forms and skips comments', () => {
    assert.deepEqual(parseVersionFiles('charts/Chart.yaml\n\n# note\ndocs/api/openapi.json:$.info.version\n'), [
      { path: 'charts/Chart.yaml', jsonPath: null },
      { path: 'docs/api/openapi.json', jsonPath: ['info', 'version'] },
    ]);
    assert.deepEqual(parseVersionFiles('a.json:info.version'), [{ path: 'a.json', jsonPath: ['info', 'version'] }]);
  });

  it('rejects paths outside the repository', () => {
    for (const bad of ['../x.yaml', 'a/../../x', '/etc/passwd', 'a\\b']) {
      assert.throws(() => parseVersionFiles(bad), /relative path/, bad);
    }
    assert.throws(() => parseVersionFiles('a.json:$.info..version'), /empty JSON key/);
  });

  it('replaces the version on marked lines only', () => {
    const chart = 'version: 1.1.0 # x-release-please-version\nappVersion: "1.1.0" # x-release-please-version\nkubeVersion: 1.28.0\n';
    assert.equal(
      updateMarkedLines(chart, '2.1.0'),
      'version: 2.1.0 # x-release-please-version\nappVersion: "2.1.0" # x-release-please-version\nkubeVersion: 1.28.0\n',
    );
    assert.equal(updateMarkedLines('version: 1.0.0\n', '2.0.0'), null);
  });

  it('replaces a JSON string at a path', () => {
    const out = updateJson('{\n  "info": {\n    "version": "1.0.0"\n  }\n}\n', ['info', 'version'], '1.1.0');
    assert.equal(JSON.parse(out).info.version, '1.1.0');
    assert.equal(updateJson('{"info":{}}', ['info', 'version'], '1.1.0'), null);
  });
});

describe('CHANGELOG', () => {
  it('creates the file when missing', () => {
    assert.equal(prependChangelog(null, '## 1.0.0\n'), '# Changelog\n\n## 1.0.0\n');
  });

  it('inserts the section under the title', () => {
    assert.equal(prependChangelog('# Changelog\n\n## 0.9.0\n', '## 1.0.0\n'), '# Changelog\n\n## 1.0.0\n\n## 0.9.0\n');
  });

  it('prepends when there is no title', () => {
    assert.equal(prependChangelog('## 0.9.0\n', '## 1.0.0\n'), '## 1.0.0\n\n## 0.9.0\n');
  });
});

describe('releaseFileChanges', () => {
  const repo = (files) => (path) => files[path] ?? null;

  it('detects package.json, package-lock.json and pom.xml, and always writes CHANGELOG.md', () => {
    const changes = releaseFileChanges({
      read: repo({
        'package.json': '{\n  "version": "1.0.0"\n}\n',
        'package-lock.json': '{\n  "version": "1.0.0",\n  "packages": {\n    "": {\n      "version": "1.0.0"\n    }\n  }\n}\n',
        'pom.xml': POM,
      }),
      version: '1.1.0',
      versionFiles: [],
      changelog: '## 1.1.0\n',
    });
    assert.deepEqual([...changes.keys()], ['package.json', 'package-lock.json', 'pom.xml', 'CHANGELOG.md']);
  });

  it('skips a package.json without version', () => {
    const changes = releaseFileChanges({ read: repo({ 'package.json': '{"name":"x"}' }), version: '1.1.0', versionFiles: [], changelog: 'c' });
    assert.deepEqual([...changes.keys()], ['CHANGELOG.md']);
  });

  it('fails on a missing or unmarked version file', () => {
    const run = (files, entry) => () =>
      releaseFileChanges({ read: repo(files), version: '1.1.0', versionFiles: parseVersionFiles(entry), changelog: 'c' });
    assert.throws(run({}, 'charts/Chart.yaml'), /"charts\/Chart\.yaml" is missing or has no a line marked/);
    assert.throws(run({ 'charts/Chart.yaml': 'version: 1.0.0\n' }, 'charts/Chart.yaml'), /no a line marked/);
    assert.throws(run({ 'o.json': '{}' }, 'o.json:$.info.version'), /\$\.info\.version/);
  });

  it('names the file that holds invalid JSON', () => {
    assert.throws(
      () => releaseFileChanges({ read: repo({ 'package.json': '{oops' }), version: '1.1.0', versionFiles: [], changelog: 'c' }),
      /Cannot update package\.json/,
    );
  });
});
