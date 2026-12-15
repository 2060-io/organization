// Resolves, tags and publishes stable and dev releases from git tags and conventional commits.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseVersionFiles, releaseFileChanges } from './files.mjs';
import {
  compareVersions,
  formatVersion,
  highestStable,
  isBumpType,
  isReleasable,
  nextDevNumber,
  nextVersion,
  parseCommit,
  parseTag,
  parseVersion,
  renderNotes,
  truncateBody,
} from './version.mjs';

const PR_BRANCH_PREFIX = 'release-pr/';
const BOT = { name: 'github-actions[bot]', email: '41898282+github-actions[bot]@users.noreply.github.com' };
const API_TIMEOUT_MS = 30_000;
const DEV_TAG_ATTEMPTS = 5;
// GitHub rejects pull request bodies over 65536 characters and release bodies over 125000.
const PR_BODY_LIMIT = 60_000;
const RELEASE_BODY_LIMIT = 120_000;
const IGNORED_INPUTS = {
  'config-file': 'release-please-config.json',
  'manifest-file': '.release-please-manifest.json',
  'bump-minor-pre-major': 'true',
};

const env = process.env;
const repo = env.GITHUB_REPOSITORY ?? '';
const apiUrl = env.GITHUB_API_URL || 'https://api.github.com';
const repoUrl = `${env.GITHUB_SERVER_URL || 'https://github.com'}/${repo}`;

const input = (name, fallback = '') => (env[`INPUT_${name.toUpperCase()}`] ?? fallback).trim();
const escapeCommand = (text) => String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const quote = (text) => JSON.stringify(String(text));
const log = (message) => console.log(escapeCommand(message));
const warn = (message) => console.log(`::warning::${escapeCommand(message)}`);

function git(args, { stdin, extraEnv, raw = false } = {}) {
  const out = execFileSync('git', args, {
    encoding: 'utf8',
    input: stdin,
    env: extraEnv ? { ...env, ...extraEnv } : env,
    maxBuffer: 512 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  return raw ? out : out.trimEnd();
}

async function api(method, path, body) {
  const response = await fetch(`${apiUrl}${path}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${input('token')}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'resolve-version',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { message: text.slice(0, 200) };
  }
  return { ok: response.ok, status: response.status, data };
}

function must(result, action) {
  if (!result.ok) throw new Error(`${action} failed: HTTP ${result.status} ${result.data?.message ?? ''}`.trim());
  return result.data;
}

async function listAll(path) {
  const items = [];
  for (let page = 1; ; page++) {
    const data = must(await api('GET', `${path}&per_page=100&page=${page}`), `GET ${path}`);
    items.push(...data);
    if (data.length < 100) return items;
  }
}

function listTags(merged) {
  const args = ['for-each-ref', '--format=%(refname:strip=2)%00%(objectname)%00%(*objectname)'];
  if (merged) args.push('--merged', 'HEAD');
  return git([...args, 'refs/tags'])
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [name, object, peeled] = line.split('\0');
      return { name, sha: peeled || object };
    });
}

function commitsIn(revisions) {
  return git(['log', '--format=%x1e%H%x00%B', ...revisions, '--'], { raw: true })
    .split('\x1e')
    .filter(Boolean)
    .map((record) => {
      const split = record.indexOf('\0');
      return parseCommit(record.slice(0, split), record.slice(split + 1).trim());
    });
}

function readAtHead(path) {
  const entry = git(['ls-tree', 'HEAD', '--', path]);
  if (!entry) return null;
  const [mode, type, sha] = entry.split('\t')[0].split(' ');
  return type === 'blob' ? { mode, content: git(['cat-file', 'blob', sha], { raw: true }) } : null;
}

// Builds the release commit on a temporary index, so the working tree never enters it.
function createReleaseCommit(changes, modes, message) {
  const dir = mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), 'release-index-'));
  const extraEnv = {
    GIT_INDEX_FILE: join(dir, 'index'),
    GIT_AUTHOR_NAME: BOT.name,
    GIT_AUTHOR_EMAIL: BOT.email,
    GIT_COMMITTER_NAME: BOT.name,
    GIT_COMMITTER_EMAIL: BOT.email,
  };
  try {
    git(['read-tree', 'HEAD'], { extraEnv });
    for (const [path, content] of changes) {
      const blob = git(['hash-object', '-w', '--stdin'], { stdin: content });
      git(['update-index', '--add', '--cacheinfo', `${modes.get(path) ?? '100644'},${blob},${path}`], { extraEnv });
    }
    const tree = git(['write-tree'], { extraEnv });
    return git(['commit-tree', tree, '-p', 'HEAD', '-m', message], { extraEnv });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function readInputs() {
  for (const [name, fallback] of Object.entries(IGNORED_INPUTS)) {
    if (input(name, fallback) !== fallback) warn(`Input ${name} is deprecated and ignored.`);
  }
  const prefix = input('tag-prefix', 'v');
  if (!/^[A-Za-z0-9._@/-]*$/.test(prefix) || prefix.includes('..')) throw new Error(`Invalid tag-prefix ${quote(prefix)}`);
  const initialVersion = parseVersion(input('initial-version', '0.0.1'));
  if (!initialVersion) throw new Error(`initial-version must be X.Y.Z, got ${quote(input('initial-version'))}`);
  const breakingType = input('breaking-release-type', 'auto');
  const featType = input('feat-release-type', 'auto');
  for (const [name, value] of [['breaking-release-type', breakingType], ['feat-release-type', featType]]) {
    if (!isBumpType(value)) throw new Error(`${name} must be auto, major, minor or patch, got ${quote(value)}`);
  }
  return {
    prefix,
    initialVersion,
    breakingType,
    featType,
    versionFiles: parseVersionFiles(input('version-files')),
    prereleaseBranch: input('prerelease-branch', 'main'),
    createPreRelease: input('create-pre-release') === 'true',
    generateNotes: input('generate-notes') === 'true',
    releaseTitle: input('release-title'),
  };
}

function setOutputs(outputs) {
  const lines = Object.entries(outputs).map(([key, value]) => {
    if (/[\r\n]/.test(String(value))) throw new Error(`Output ${key} holds a line break`);
    return `${key}=${value}`;
  });
  appendFileSync(env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
}

const releaseOutputs = (type, tag) => ({
  version: tag.name,
  type,
  published: 'true',
  major: tag.version.major,
  minor: tag.version.minor,
  patch: tag.version.patch,
});

// Commits of the push, so a re-run can find the releases its first attempt published.
function pushedCommits(head) {
  let before = '';
  try {
    before = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')).before ?? '';
  } catch {
    before = '';
  }
  if (!/^[0-9a-f]{40}$/.test(before) || /^0+$/.test(before)) return new Set([head]);
  try {
    return new Set(git(['rev-list', 'HEAD', `^${before}`, '--']).split('\n').filter(Boolean));
  } catch {
    return new Set([head]);
  }
}

// Closes the release pull requests that Release Please left open for this branch.
async function closeReleasePleasePrs(branch) {
  const legacyHead = `release-please--branches--${branch}`;
  try {
    const pulls = await listAll(`/repos/${repo}/pulls?state=open&base=${encodeURIComponent(branch)}`);
    for (const pr of pulls) {
      const ref = pr.head?.ref ?? '';
      if (pr.user?.login !== 'github-actions[bot]' || pr.head?.repo?.full_name !== repo) continue;
      if (ref !== legacyHead && !ref.startsWith(`${legacyHead}--components--`)) continue;
      must(
        await api('POST', `/repos/${repo}/issues/${pr.number}/comments`, {
          body: `Closed by resolve-version: Release Please no longer manages releases. The release pull request is now \`${PR_BRANCH_PREFIX}${branch}\`.`,
        }),
        `Commenting on #${pr.number}`,
      );
      must(await api('PATCH', `/repos/${repo}/pulls/${pr.number}`, { state: 'closed' }), `Closing #${pr.number}`);
      log(`Closed the Release Please pull request #${pr.number}`);
    }
  } catch (error) {
    warn(`Could not close the Release Please pull requests: ${error.message}`);
  }
}

async function main() {
  const opts = readInputs();
  const branch = env.GITHUB_REF_NAME ?? '';
  if (env.GITHUB_REF_TYPE !== 'branch' || branch.startsWith(PR_BRANCH_PREFIX)) {
    log(`Ref ${quote(branch)} is not a release branch; nothing to do`);
    setOutputs({ type: 'none', published: 'false' });
    return;
  }
  if (!existsSync('.git')) throw new Error('Run this action from the root of a full clone (fetch-depth: 0)');

  const head = git(['rev-parse', 'HEAD']);
  const prBranch = `${PR_BRANCH_PREFIX}${branch}`;
  const own = (tags) => tags.flatMap((t) => {
    const parsed = parseTag(t.name, opts.prefix);
    return parsed ? [{ ...parsed, sha: t.sha }] : [];
  });
  const allTags = listTags(false);
  let ownTags = own(allTags);
  const mergedNames = new Set(listTags(true).map((t) => t.name));
  let base = highestStable(ownTags.filter((t) => mergedNames.has(t.name)));
  const knobs = { branch, breakingType: opts.breakingType, featType: opts.featType, initialVersion: opts.initialVersion };
  const isLatest = (version) => ownTags.every((t) => t.dev !== null || compareVersions(t.version, version) <= 0);
  const notesFor = (plan, tagName, date) =>
    renderNotes({
      version: formatVersion(plan.version),
      tag: tagName,
      previousTag: base?.name ?? null,
      date,
      commits: plan.commits,
      notes: plan.notes,
      repoUrl,
    });
  const today = new Date().toISOString().slice(0, 10);

  async function publishRelease({ tag, sha, notes, prerelease }) {
    const found = await api('GET', `/repos/${repo}/releases/tags/${encodeURIComponent(tag.name)}`);
    if (found.ok) {
      log(`Release ${quote(tag.name)} already exists`);
      return;
    }
    if (found.status !== 404) must(found, `Looking up release ${tag.name}`);
    must(
      await api('POST', `/repos/${repo}/releases`, {
        tag_name: tag.name,
        target_commitish: sha,
        name: opts.releaseTitle ? `${opts.releaseTitle} ${tag.name}` : tag.name,
        body: opts.generateNotes ? '' : truncateBody(notes, RELEASE_BODY_LIMIT, 'See CHANGELOG.md for the full list.'),
        generate_release_notes: opts.generateNotes,
        prerelease,
        make_latest: !prerelease && isLatest(tag.version) ? 'true' : 'false',
      }),
      `Creating release ${tag.name}`,
    );
    log(`Published release ${quote(tag.name)}`);
  }

  if (!base) {
    const example = allTags
      .flatMap((t) => {
        const version = parseVersion(/(?:^|[^0-9.])(\d+\.\d+\.\d+)$/.exec(t.name)?.[1] ?? '');
        return version ? [{ name: t.name, version }] : [];
      })
      .sort((a, b) => compareVersions(a.version, b.version))
      .pop();
    if (example) {
      warn(
        `No stable tag with prefix ${quote(opts.prefix)} is merged into ${quote(branch)}, but tags such as ${quote(example.name)} exist. ` +
          `The first release will be ${formatVersion(opts.initialVersion)}. Set tag-prefix or initial-version if that is wrong.`,
      );
    }
    const dev = ownTags.filter((t) => t.dev !== null).sort((a, b) => compareVersions(a.version, b.version)).pop();
    if (dev && compareVersions(dev.version, opts.initialVersion) > 0) {
      warn(
        `No stable tag with prefix ${quote(opts.prefix)} is merged into ${quote(branch)}, but dev tag ${quote(dev.name)} is above initial-version ${formatVersion(opts.initialVersion)}. Set initial-version.`,
      );
    }
  }
  log(`Branch ${quote(branch)}, last release ${base ? quote(base.name) : 'none'}`);

  // 1. Publish the release pull requests merged since the last release.
  let outputs = null;
  const candidates = git(['log', '--reverse', '--format=%H%x00%s', 'HEAD', ...(base ? [`^${base.sha}`] : []), '--'])
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      const [sha, subject] = line.split('\0');
      const titlePrefix = `chore(${branch}): release `;
      if (!subject.startsWith(titlePrefix)) return [];
      const version = subject.slice(titlePrefix.length).replace(/ \(#\d+\)$/, '');
      return parseVersion(version) ? [{ sha, version }] : [];
    });
  if (candidates.length === 0) {
    const pulls = await api('GET', `/repos/${repo}/commits/${head}/pulls`);
    if (pulls.ok && pulls.data.some((p) => p.head?.ref === prBranch && p.base?.ref === branch && p.merged_at)) {
      candidates.push({ sha: head, version: null });
    }
  }
  for (const candidate of candidates) {
    const commits = commitsIn([candidate.sha, ...(base ? [`^${base.sha}`] : [])]);
    const plan = nextVersion({ base: base?.version ?? null, commits, ...knobs });
    const expected = plan ? formatVersion(plan.version) : null;
    if (!plan || (candidate.version && candidate.version !== expected)) {
      warn(
        `Commit ${candidate.sha.slice(0, 7)} is titled as release ${quote(candidate.version)}, but its commits give ${expected ?? 'no release'}. It is not released.`,
      );
      continue;
    }
    const tag = { ...parseTag(`${opts.prefix}${expected}`, opts.prefix), sha: candidate.sha };
    const clash = ownTags.find((t) => t.name === tag.name);
    if (clash && clash.sha !== candidate.sha) {
      throw new Error(`Tag ${quote(tag.name)} already exists on commit ${clash.sha.slice(0, 7)}`);
    }
    plan.notes.forEach(warn);
    await publishRelease({ tag, sha: candidate.sha, notes: notesFor(plan, tag.name, today), prerelease: false });
    if (!clash) ownTags.push(tag);
    base = tag;
    outputs = releaseOutputs('stable', tag);
  }

  // 2. A re-run reports the releases its first attempt already published.
  if (!outputs && Number(env.GITHUB_RUN_ATTEMPT ?? '1') > 1) {
    const pushed = pushedCommits(head);
    const stable = highestStable(ownTags.filter((t) => t.dev === null && pushed.has(t.sha)));
    const dev = ownTags.filter((t) => t.dev !== null && t.sha === head).sort((a, b) => b.dev - a.dev)[0];
    if (stable || dev) {
      outputs = releaseOutputs(stable ? 'stable' : 'dev', stable ?? dev);
      log(`Re-run: reporting release ${quote(outputs.version)} again`);
    }
  }

  // 3. Keep the release pull request in step with the commits since the last release.
  // A run whose HEAD is no longer the branch tip, such as a re-run of an old run, leaves the pull
  // request and the dev tags to the run of the tip.
  const tip = git(['ls-remote', '--heads', 'origin', `refs/heads/${branch}`]).split('\t')[0];
  const behind = tip !== head;
  if (behind) log(`HEAD is not the tip of ${quote(branch)} on the remote; the release pull request and dev releases are left to the newer run`);
  const plan = behind
    ? null
    : nextVersion({ base: base?.version ?? null, commits: commitsIn(['HEAD', ...(base ? [`^${base.sha}`] : [])]), ...knobs });
  if (plan) {
    const version = formatVersion(plan.version);
    const tagName = `${opts.prefix}${version}`;
    const clash = allTags.find((t) => t.name === tagName);
    if (clash) {
      throw new Error(
        `The next version ${version} is already tagged as ${quote(tagName)} on commit ${clash.sha.slice(0, 7)}. ` +
          'Push a commit with a "Release-As: X.Y.Z" footer that names a free version above it.',
      );
    }
    plan.notes.forEach(warn);
    log(`Next release ${quote(tagName)}`);

    const notes = notesFor(plan, tagName, today);
    const modes = new Map();
    const read = (path) => {
      const entry = readAtHead(path);
      if (entry) modes.set(path, entry.mode);
      return entry?.content ?? null;
    };
    const changes = releaseFileChanges({ read, version, versionFiles: opts.versionFiles, changelog: notes });
    const title = `chore(${branch}): release ${version}`;
    const commit = createReleaseCommit(changes, modes, title);
    git(['push', '--force', 'origin', `${commit}:refs/heads/${prBranch}`]);
    const footer = `\n---\nMerge this pull request to publish ${tagName}. Squash, merge and rebase all work; keep the title if you squash.\n`;
    const body =
      `Release ${tagName} of branch \`${branch}\`. Changed files: ${[...changes.keys()].map((p) => `\`${p}\``).join(', ')}.\n\n` +
      `${truncateBody(notes, PR_BODY_LIMIT, 'The full list is in CHANGELOG.md of this pull request.')}${footer}`;
    const owner = repo.split('/')[0];
    const open = must(
      await api('GET', `/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${prBranch}`)}`),
      'Looking up the release pull request',
    );
    if (open.length) {
      must(await api('PATCH', `/repos/${repo}/pulls/${open[0].number}`, { title, body }), 'Updating the release pull request');
      log(`Updated release pull request #${open[0].number}`);
    } else {
      const created = await api('POST', `/repos/${repo}/pulls`, { title, head: prBranch, base: branch, body });
      if (!created.ok) {
        throw new Error(
          `Creating the release pull request failed: HTTP ${created.status} ${created.data?.message ?? ''}. ` +
            'Check that the repository allows GitHub Actions to create pull requests.',
        );
      }
      log(`Opened release pull request #${created.data.number}`);
    }
  }
  if (plan || outputs?.type === 'stable') await closeReleasePleasePrs(branch);

  // 4. Dev release: only on the prerelease branch, and only for commits no tag covers yet.
  if (!outputs && plan && branch === opts.prereleaseBranch) {
    const covered = ownTags.filter((t) => mergedNames.has(t.name)).map((t) => `^${t.sha}`);
    if (commitsIn(['HEAD', ...covered]).some(isReleasable)) {
      for (let attempt = 1; ; attempt++) {
        const n = nextDevNumber(ownTags, plan.version);
        const tag = { ...parseTag(`${opts.prefix}${formatVersion(plan.version)}-dev.${n}`, opts.prefix), sha: head };
        const created = await api('POST', `/repos/${repo}/git/refs`, { ref: `refs/tags/${tag.name}`, sha: head });
        if (created.ok) {
          log(`Tagged dev release ${quote(tag.name)}`);
          if (opts.createPreRelease) {
            await publishRelease({ tag, sha: head, notes: notesFor(plan, tag.name, today), prerelease: true });
          }
          outputs = releaseOutputs('dev', tag);
          break;
        }
        if (created.status !== 422 || attempt >= DEV_TAG_ATTEMPTS) must(created, `Creating tag ${tag.name}`);
        const remote = git(['ls-remote', '--tags', '--refs', 'origin'])
          .split('\n')
          .filter(Boolean)
          .map((line) => line.split('\t')[1].replace(/^refs\/tags\//, ''));
        ownTags = own(remote.map((name) => ({ name, sha: '' })).concat(ownTags.map((t) => ({ name: t.name, sha: t.sha }))));
      }
    } else {
      log('No releasable commit since the last tag; no dev release');
    }
  }

  setOutputs(outputs ?? { type: 'none', published: 'false' });
}

try {
  await main();
} catch (error) {
  console.log(`::error::${escapeCommand(error.message)}`);
  process.exitCode = 1;
}
