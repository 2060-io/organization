// Version file and changelog edits as pure string transforms.

const MARKER = 'x-release-please-version';
const SEMVER_IN_TEXT = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?/;

function stringifyLike(original, value) {
  const indent = /^[ \t]+(?=")/m.exec(original)?.[0] ?? (original.trim().includes('\n') ? 2 : undefined);
  return JSON.stringify(value, null, indent) + (original.endsWith('\n') ? '\n' : '');
}

// Sets the string at `path` (array of keys). Returns null when the path holds no string.
export function updateJson(text, path, version) {
  const data = JSON.parse(text);
  let node = data;
  for (const key of path.slice(0, -1)) {
    node = node?.[key];
    if (node === null || typeof node !== 'object') return null;
  }
  const last = path[path.length - 1];
  if (typeof node[last] !== 'string') return null;
  node[last] = version;
  return stringifyLike(text, data);
}

export function updatePackageLock(text, version) {
  const data = JSON.parse(text);
  let changed = false;
  if (typeof data.version === 'string') {
    data.version = version;
    changed = true;
  }
  if (typeof data.packages?.['']?.version === 'string') {
    data.packages[''].version = version;
    changed = true;
  }
  return changed ? stringifyLike(text, data) : null;
}

// Replaces the <version> that is a direct child of <project>, never the one of <parent>.
export function updatePomXml(text, version) {
  const masked = text.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>/g, (s) => ' '.repeat(s.length));
  const stack = [];
  for (const m of masked.matchAll(/<(\/?)([A-Za-z_][\w.:-]*)[^>]*?(\/?)>/g)) {
    const [whole, closing, name, selfClosing] = m;
    if (closing) {
      stack.pop();
    } else if (!selfClosing) {
      stack.push(name);
      if (name === 'version' && stack.length === 2 && stack[0] === 'project') {
        const start = m.index + whole.length;
        const end = masked.indexOf('</version>', start);
        return end < 0 ? null : text.slice(0, start) + version + text.slice(end);
      }
    }
  }
  return null;
}

export function updateMarkedLines(text, version) {
  let changed = false;
  const lines = text.split('\n').map((line) => {
    if (!line.includes(MARKER) || !SEMVER_IN_TEXT.test(line)) return line;
    changed = true;
    return line.replace(SEMVER_IN_TEXT, version);
  });
  return changed ? lines.join('\n') : null;
}

export function prependChangelog(text, section) {
  if (text === null) return `# Changelog\n\n${section}`;
  const heading = /^# .*\n+/.exec(text);
  if (!heading) return `${section}\n${text}`;
  return `${heading[0].trimEnd()}\n\n${section}\n${text.slice(heading[0].length)}`;
}

// Parses the version-files input: one entry per line, `path` or `path:$.json.path`.
export function parseVersionFiles(input) {
  return input
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const colon = line.indexOf(':');
      const path = colon < 0 ? line : line.slice(0, colon).trim();
      const jsonPath = colon < 0 ? null : line.slice(colon + 1).trim().replace(/^\$\./, '').split('.');
      if (!path || path.startsWith('/') || path.split('/').includes('..') || path.includes('\\')) {
        throw new Error(`version-files entry "${line}" must be a relative path inside the repository`);
      }
      if (jsonPath && jsonPath.some((key) => !key)) throw new Error(`version-files entry "${line}" has an empty JSON key`);
      return { path, jsonPath };
    });
}

// Returns a Map of path -> new content. `read(path)` returns the content at HEAD, or null.
export function releaseFileChanges({ read, version, versionFiles, changelog }) {
  const changes = new Map();
  const current = (path) => (changes.has(path) ? changes.get(path) : read(path));
  const apply = (path, update) => {
    const text = current(path);
    let next = null;
    try {
      next = text === null ? null : update(text);
    } catch (error) {
      throw new Error(`Cannot update ${path}: ${error.message}`);
    }
    if (next !== null) changes.set(path, next);
    return next !== null;
  };

  apply('package.json', (t) => updateJson(t, ['version'], version));
  apply('package-lock.json', (t) => updatePackageLock(t, version));
  apply('pom.xml', (t) => updatePomXml(t, version));
  for (const { path, jsonPath } of versionFiles) {
    const updated = apply(path, (t) => (jsonPath ? updateJson(t, jsonPath, version) : updateMarkedLines(t, version)));
    if (!updated) {
      const what = jsonPath ? `a string at $.${jsonPath.join('.')}` : `a line marked ${MARKER}`;
      throw new Error(`version-files: "${path}" is missing or has no ${what}`);
    }
  }
  changes.set('CHANGELOG.md', prependChangelog(current('CHANGELOG.md'), changelog));
  return changes;
}
