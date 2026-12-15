// Pure release logic: no git, no network, no file system.

const LEVELS = ['patch', 'minor', 'major'];
const BUMP_TYPES = ['auto', ...LEVELS];
const PATCH_TYPES = new Set(['fix', 'perf', 'revert', 'refactor', 'build']);
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const TAG_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-dev\.([1-9]\d*))?$/;
const HEADER = /^(\w+)(?:\(([^()\r\n]*)\))?(!)?: (.+)$/;
const SECTIONS = [
  ['breaking', 'BREAKING CHANGES'],
  ['feat', 'Features'],
  ['fix', 'Bug Fixes'],
  ['perf', 'Performance Improvements'],
  ['revert', 'Reverts'],
  ['refactor', 'Code Refactoring'],
  ['build', 'Build System'],
];

export function parseVersion(text) {
  const m = SEMVER.exec(text);
  return m ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) } : null;
}

export const formatVersion = (v) => `${v.major}.${v.minor}.${v.patch}`;

export const compareVersions = (a, b) => a.major - b.major || a.minor - b.minor || a.patch - b.patch;

export function bumpVersion(v, level) {
  if (level === 'major') return { major: v.major + 1, minor: 0, patch: 0 };
  if (level === 'minor') return { major: v.major, minor: v.minor + 1, patch: 0 };
  return { major: v.major, minor: v.minor, patch: v.patch + 1 };
}

export function isBumpType(value) {
  return BUMP_TYPES.includes(value);
}

// Returns { name, version, dev } for a tag owned by this prefix, else null.
export function parseTag(name, prefix) {
  if (!name.startsWith(prefix)) return null;
  const m = TAG_VERSION.exec(name.slice(prefix.length));
  if (!m) return null;
  return {
    name,
    version: { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) },
    dev: m[4] ? Number(m[4]) : null,
  };
}

export function highestStable(tags) {
  return tags
    .filter((t) => t.dev === null)
    .reduce((best, t) => (!best || compareVersions(t.version, best.version) > 0 ? t : best), null);
}

export function nextDevNumber(tags, version) {
  return (
    tags
      .filter((t) => t.dev !== null && compareVersions(t.version, version) === 0)
      .reduce((max, t) => Math.max(max, t.dev), 0) + 1
  );
}

export function parseCommit(hash, message) {
  const [header = '', ...rest] = message.split(/\r?\n/);
  const m = HEADER.exec(header.trim());
  if (!m) return { hash, type: null, scope: null, subject: header, breaking: false, releaseAs: null };
  const body = rest.join('\n');
  return {
    hash,
    type: m[1].toLowerCase(),
    scope: m[2] || null,
    subject: m[4],
    breaking: Boolean(m[3]) || /^BREAKING[ -]CHANGE: /m.test(body),
    releaseAs: /^Release-As:[ \t]*(\S+)[ \t]*$/im.exec(body)?.[1] ?? null,
  };
}

function kindOf(commit) {
  if (commit.breaking) return 'breaking';
  if (commit.type === 'feat' || commit.type === 'feature') return 'feat';
  if (PATCH_TYPES.has(commit.type)) return 'patch';
  return null;
}

export const isReleasable = (commit) => Boolean(kindOf(commit) || commit.releaseAs);

// A branch named v1, v1.11, v1.x or release/v2 only accepts versions of that line.
export function lineOf(branch) {
  const m = /^(?:.*\/)?v(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?(?:\.x)?$/.exec(branch);
  if (!m) return null;
  return { major: Number(m[1]), minor: m[2] === undefined ? null : Number(m[2]) };
}

const inLine = (v, line) => !line || (v.major === line.major && (line.minor === null || v.minor === line.minor));

const describeLine = (line) => (line.minor === null ? `${line.major}.x` : `${line.major}.${line.minor}.x`);

// Computes the next stable version from the commits after the base release, newest first.
// Returns null when no commit is releasable.
export function nextVersion({ base, commits, branch, breakingType, featType, initialVersion }) {
  const releasable = commits.filter(isReleasable);
  if (releasable.length === 0) return null;
  const line = lineOf(branch);
  const outOfLine = (v) =>
    `${formatVersion(v)} does not belong to branch "${branch}", which only accepts ${describeLine(line)} versions`;

  const forced = releasable.find((c) => c.releaseAs);
  if (forced) {
    const version = parseVersion(forced.releaseAs);
    if (!version) throw new Error(`Commit ${forced.hash.slice(0, 7)} has "Release-As: ${forced.releaseAs}", which is not X.Y.Z`);
    if (base && compareVersions(version, base) <= 0) {
      throw new Error(`Commit ${forced.hash.slice(0, 7)} asks for ${forced.releaseAs}, which is not above ${formatVersion(base)}`);
    }
    if (!inLine(version, line)) throw new Error(`Commit ${forced.hash.slice(0, 7)} has Release-As, but ${outOfLine(version)}`);
    return { version, notes: [], commits: releasable };
  }

  if (!base) {
    if (!inLine(initialVersion, line)) throw new Error(`initial-version: ${outOfLine(initialVersion)}`);
    return { version: initialVersion, notes: [], commits: releasable };
  }
  if (!inLine(base, line)) {
    // A release below the line means this branch opens the line, for example v2 cut after 1.13.2.
    const start = { major: line.major, minor: line.minor ?? 0, patch: 0 };
    if (compareVersions(base, start) < 0) return { version: start, notes: [], commits: releasable };
    throw new Error(`Last release: ${outOfLine(base)}`);
  }

  const auto = base.major === 0 ? { breaking: 'minor', feat: 'patch' } : { breaking: 'major', feat: 'minor' };
  const breaking = breakingType === 'auto' ? auto.breaking : breakingType;
  const feat = featType === 'auto' ? auto.feat : featType;
  const kinds = new Set(releasable.map(kindOf));
  const notes = [];
  // A bump that leaves the branch line falls back to the next smaller bump that fits.
  const fit = (label, candidates) => {
    const level = candidates.find((l) => inLine(bumpVersion(base, l), line));
    if (level !== candidates[0]) {
      notes.push(
        `${label} are released as a ${level} bump, because branch "${branch}" only accepts ${describeLine(line)} versions.`,
      );
    }
    return level;
  };
  const levels = [];
  if (kinds.has('breaking')) levels.push(fit('Breaking changes', [breaking, feat, 'patch']));
  if (kinds.has('feat')) levels.push(fit('Features', [feat, 'patch']));
  if (kinds.has('patch')) levels.push('patch');
  const level = levels.reduce((a, b) => (LEVELS.indexOf(b) > LEVELS.indexOf(a) ? b : a), 'patch');
  return { version: bumpVersion(base, level), notes, commits: releasable };
}

// Cuts a body at a line end so that it stays under `max` characters, and ends it with `pointer`.
export function truncateBody(text, max, pointer) {
  if (text.length <= max) return text;
  const tail = `\n\n_The list is truncated. ${pointer}_\n`;
  const cut = text.lastIndexOf('\n', max - tail.length);
  return `${text.slice(0, Math.max(cut, 0))}${tail}`;
}

export function renderNotes({ version, tag, previousTag, date, commits, notes, repoUrl }) {
  const title = previousTag
    ? `## [${version}](${repoUrl}/compare/${previousTag}...${tag}) (${date})`
    : `## ${version} (${date})`;
  const parts = [title];
  if (notes.length) parts.push(`### Notes\n\n${notes.map((n) => `* ${n}`).join('\n')}`);
  for (const [key, heading] of SECTIONS) {
    const entries = commits
      .filter((c) => (c.breaking ? 'breaking' : c.type === 'feature' ? 'feat' : c.type) === key)
      .map((c) => `* ${c.scope ? `**${c.scope}:** ` : ''}${c.subject} ([${c.hash.slice(0, 7)}](${repoUrl}/commit/${c.hash}))`);
    if (entries.length) parts.push(`### ${heading}\n\n${entries.join('\n')}`);
  }
  return `${parts.join('\n\n')}\n`;
}
