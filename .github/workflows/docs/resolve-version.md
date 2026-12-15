# Stable Versioning Workflow

## Overview

The **Stable Versioning** workflow (`resolve-version-call.yml`) gives a repository stable releases and
development prereleases from one set of rules. It needs no configuration file: the only state is the
git tags of the repository.

The work is done by the [`actions/release`](../../../actions/release) tool of this repository. It uses
Node.js built-ins only: nothing is installed at run time. The workflow checks the tool out at the same
commit as the workflow file (`job.workflow_sha`), so a caller that pins the workflow to a commit runs
the tool of that commit.

On every push to a branch the workflow:

1. Finds the **last release**: the highest stable tag with the `tag-prefix` that is merged into the branch.
2. Publishes a **stable release** if the release pull request of the branch was merged since then.
3. Computes the **next version** from the commits after the last release, and opens or updates the
   **release pull request** `release-pr/<branch>` with that version.
4. On the `prerelease-branch`, tags a **dev prerelease** `<next version>-dev.N` when there are new
   releasable commits.

Stable and dev versions come from the same computation, so they cannot disagree.

---

## Versioning rules

### Releasable commits

Commits follow [Conventional Commits](https://www.conventionalcommits.org/). These produce a release:

| Commit | Bump |
| ------ | ---- |
| Breaking change: `type!:` header, or a `BREAKING CHANGE:` / `BREAKING-CHANGE:` footer | `breaking-release-type` |
| `feat:` (or `feature:`) | `feat-release-type` |
| `fix:`, `perf:`, `revert:`, `refactor:`, `build:` | patch |

All other types (`chore:`, `docs:`, `ci:`, `test:`, `style:` …) and non-conventional commits produce no
release. Commit types are not case-sensitive. The highest bump among the commits after the last release
wins.

### Bump levels

With `breaking-release-type` and `feat-release-type` left at `auto`, the organization standard applies:

| Last release | Breaking change | `feat` | `fix`, `perf`, `revert`, `refactor`, `build` |
| ------------ | --------------- | ------ | -------------------------------------------- |
| `>= 1.0.0` | major (`1.4.2 → 2.0.0`) | minor (`1.4.2 → 1.5.0`) | patch |
| `0.x.y` | minor (`0.3.2 → 0.4.0`) | patch (`0.3.2 → 0.3.3`) | patch |

Set either input to `major`, `minor` or `patch` to override that rule in every version range.

### Forcing a version: `Release-As`

A commit with a `Release-As: X.Y.Z` footer forces the next version, for example to move to `1.0.0` or to
open `2.0.0`:

```
chore: open the 1.0 line

Release-As: 1.0.0
```

The newest `Release-As` after the last release wins. It must be higher than the last release and inside
the line of the branch (see below); otherwise the job fails with a clear error.

### First release

When no stable tag with `tag-prefix` is merged into the branch, the next version is exactly
`initial-version` (default `0.0.1`). A repository that already has a version but no tag for it, passes
the version it wants to publish first:

```yaml
with:
  initial-version: 1.1.0
```

If the repository has stable tags with another prefix, the job emits a warning that names one of them,
since starting at `initial-version` is then probably wrong. Set `tag-prefix` to adopt them.

### Dev prereleases

On the branch named by `prerelease-branch` (default `main`), every push with at least one releasable
commit that no tag covers yet creates the tag `<tag-prefix><next version>-dev.N`. `N` is one more than
the highest existing dev number for that version, so existing tags (including the ones Semantic Release
created) keep their order. A push with only `chore:`/`docs:`/`ci:` commits, or a re-run, publishes
nothing.

Example, with `v1.4.2` as the last release:

| Push | Dev release | Release pull request |
| ---- | ----------- | -------------------- |
| `fix: a` | `v1.4.3-dev.1` | `chore(main): release 1.4.3` |
| `docs: b` | none | unchanged version |
| `feat: c` | `v1.5.0-dev.1` | `chore(main): release 1.5.0` |
| `refactor: d` | `v1.5.0-dev.2` | `chore(main): release 1.5.0` |

To publish dev versions on every branch the workflow runs on, pass
`prerelease-branch: ${{ github.ref_name }}`.

---

## Stable releases

### The release pull request

Each branch has one release pull request, from the branch `release-pr/<branch>`, titled
`chore(<branch>): release X.Y.Z`. The tool rebuilds it on every push from the head of the branch. Its
single commit updates:

* `package.json` (`version`), when the file has one;
* `package-lock.json` (`version` and `packages[""].version`), when present;
* `pom.xml` (the `<version>` of `<project>`, never the one of `<parent>`);
* every entry of `version-files`;
* `CHANGELOG.md`, with the new section on top (created when missing).

The pull request description holds the same notes. GitHub limits the size of pull request and release
bodies, so a very long list (a first release over a long history) is cut there with a pointer to
`CHANGELOG.md`, which always keeps the full list. The tool builds the commit on a temporary index, so
nothing else of the working tree can enter it.

### Publishing

Merge the release pull request. The next run finds the release commit after the last release and
creates the tag and the GitHub release in one API call, on that commit. Squash, merge and rebase all
work: the commit keeps the title (`chore(main): release 1.5.0`, with ` (#12)` added by a squash). If
you change the title before you squash, the run still recognises the pull request through the GitHub
API, but only when the merge commit is the head of the push.

The version in the title must equal the version that the commits before it give. Otherwise, for
example when the pull request was merged before the tool could update it, the job warns and does not
release. The next release pull request then carries the right version.

The release is marked **Latest** only when it is the highest stable version of the repository, so a
maintenance release never takes Latest from the current line.

### Recovery

* The tag and the release are created together. If the call fails, nothing is created, and the next run
  or a re-run retries.
* A re-run (`Re-run all jobs`) of a run that already published reports the same release again
  (`new-release-published: true`), so the jobs after it can build it again.
* Runs of the same branch are queued (`concurrency`), and dev tags are created atomically with a retry,
  so two close pushes cannot take the same number.
* A run whose commit is no longer the tip of the branch (an older run, or a re-run of one) still
  publishes a merged release pull request and reports its outputs, but leaves the release pull request
  and dev releases to the run of the tip.

---

## Several branches

Each branch works from the tags merged into it, so `main` can be on `2.x` while `v1` continues `1.x`,
each with its own release pull request and dev tags.

A branch named `vN`, `vN.M`, `vN.x`, `vN.M.x` (also after a prefix such as `release/v2`) belongs to a
**line**: `v1` accepts only `1.x.y`, `v1.11` only `1.11.y`. Other branches (`main`, `develop`,
`release/foo`) accept any version.

On a line branch, a bump that would leave the line falls back to the next bump that fits, with a note in
the release pull request, in the changelog and release notes, and a workflow warning:

* a breaking change on `v1` is released as a minor bump (as a `feat`);
* a `feat` or a breaking change on `v1.11` is released as a patch bump.

A branch whose last release is **below** its line opens that line: `v2` cut from a history whose last
release is `1.13.2` releases `2.0.0` (dev `2.0.0-dev.N`), and `v2.3` after `2.2.5` releases `2.3.0`. A
last release **above** the line (`v1` with `2.0.0` merged into it) and a `Release-As` outside the line
fail the job.

A version that is already tagged anywhere in the repository fails the job too, and the error asks for a
commit with a `Release-As: X.Y.Z` footer that names a free version. When you cut a maintenance branch
`v2`, move `main` to `3.0.0` with `Release-As`.

Example (`vs-agent`): `main` is at `v2.0.0`, `v1` at `v1.13.2`, `v1.11` at `v1.11.1`.

| Branch | Commit | Release pull request | Dev (with `prerelease-branch: ${{ github.ref_name }}`) | Latest |
| ------ | ------ | -------------------- | ------------------------------------------------------ | ------ |
| `main` | `feat:` | `2.1.0` | `v2.1.0-dev.1` | yes, when released |
| `v1` | `fix:` | `1.13.3` | `v1.13.3-dev.1` | no |
| `v1` | `feat!:` | `1.14.0`, with a note | `v1.14.0-dev.1` | no |
| `v1.11` | `feat:` | `1.11.2`, with a note | `v1.11.2-dev.1` | no |
| `v3` cut from `v1` | `fix:` | `3.0.0` | `v3.0.0-dev.1` | yes, when it is the highest |

---

## Inputs

| Input | Type | Default | Description |
| ----- | ---- | ------- | ----------- |
| `tag-prefix` | `string` | `v` | Prefix of the release tags. Only tags with this prefix count for the last release, dev numbers, duplicates and Latest. |
| `initial-version` | `string` | `0.0.1` | First stable version when no tag with `tag-prefix` is merged into the branch. |
| `version-files` | `string` | `""` | Extra files that hold the version, one per line (see below). |
| `prerelease-branch` | `string` | `main` | Branch that publishes dev prereleases. |
| `breaking-release-type` | `string` | `auto` | Bump for breaking changes: `major`, `minor`, `patch` or `auto`. |
| `feat-release-type` | `string` | `auto` | Bump for `feat` commits: `major`, `minor`, `patch` or `auto`. |
| `generate-notes` | `boolean` | `false` | Use GitHub's generated "What's Changed" notes for stable and dev releases instead of the changelog section. |
| `create-pre-release` | `boolean` | `false` | Create a GitHub pre-release for each dev version. Without it, a dev version is only a tag. |
| `release-title` | `string` | `""` | Prefix of the GitHub release title: `<release-title> <tag>`. |
| `config-file` | `string` | `release-please-config.json` | **Deprecated, ignored.** Warns when set. |
| `manifest-file` | `string` | `.release-please-manifest.json` | **Deprecated, ignored.** Warns when set. |
| `bump-minor-pre-major` | `boolean` | `true` | **Deprecated, ignored.** Use `feat-release-type`. Warns when set to `false`. |

### `version-files`

Two forms, one entry per line:

```yaml
with:
  version-files: |
    charts/Chart.yaml
    docs/api/openapi.json:$.info.version
```

* `path`: every line of the file that contains `x-release-please-version` gets its version replaced,
  for example `version: 1.1.0 # x-release-please-version`.
* `path:$.a.b`: the JSON string at that path is replaced.

A listed file that is missing, or has no marked line or no string at the path, fails the job.

### Tag prefix

Use `tag-prefix` when the repository tags its releases with another prefix, for example
`tag-prefix: 2060-io-website-v` for tags like `2060-io-website-v2.17.2`. Dev tags use the same prefix
(`2060-io-website-v2.17.3-dev.1`). Tags with other prefixes are ignored.

---

## Outputs

| Output | Description |
| ------ | ----------- |
| `release-version` | Tag name of the release: `<tag-prefix>X.Y.Z` or `<tag-prefix>X.Y.Z-dev.N` (e.g. `v1.3.0`, `2060-io-website-v2.17.3`). Empty when nothing is published. |
| `release-type` | `stable`, `dev` or `none` |
| `new-release-published` | `true` when this run published a release |
| `release-major` | Major version component |
| `release-minor` | Minor version component |
| `release-patch` | Patch version component (a number, also for dev versions) |

---

## Permissions and repository settings

```yaml
permissions:
  contents: write       # tags, releases and the release-pr branch
  pull-requests: write  # the release pull request
```

The repository must allow GitHub Actions to create pull requests (*Settings → Actions → General →
Workflow permissions*). Commits and tags made with the default `GITHUB_TOKEN` do not trigger other
workflows, so checks do not run on the release pull request.

---

## Migrating from Release Please and Semantic Release

* Existing tags keep working: the last `v` tag is the last release, and dev numbers continue after the
  Semantic Release ones.
* A repository whose manifest holds a version that was never tagged must pass `initial-version` with the
  version it wants to publish first.
* A repository with component-style tags (`my-app-v1.2.3`) must pass `tag-prefix`.
* After the tool opened its own release pull request, it closes the release pull requests that Release
  Please left open for the branch (`release-please--branches--<branch>*`, opened by
  `github-actions[bot]`), with a comment.
* `release-please-config.json`, `.release-please-manifest.json`, the `release` branch and the
  `refs/notes/semantic-release*` refs are no longer used and can be deleted. Any other workflow that
  still runs Release Please must be removed, or it keeps releasing in parallel.

---

## How to Call This Workflow

```yaml
name: Continuous Deployment

on:
  push:
    branches: [main, 'v[0-9]*']

permissions:
  contents: write
  pull-requests: write

jobs:
  versioning:
    uses: 2060-io/organization/.github/workflows/resolve-version-call.yml@main
    with:
      prerelease-branch: ${{ github.ref_name }}  # dev versions on main and on maintenance branches
      create-pre-release: true                   # a GitHub pre-release for each dev version
      generate-notes: true                       # GitHub's "What's Changed" notes
      release-title: "My App"                    # "My App v1.2.0" or "My App v1.2.0-dev.1"

  build:
    runs-on: ubuntu-latest
    needs: versioning
    if: needs.versioning.outputs.new-release-published == 'true'
    steps:
      - run: echo "Version: ${{ needs.versioning.outputs.release-version }}"
      - run: echo "Type: ${{ needs.versioning.outputs.release-type }}"
```

---

## Security Note: Pin Third-Party Actions by SHA

Third-party actions are pinned to a **full commit SHA** instead of a mutable tag (e.g.
`actions/checkout@9c091bb…` instead of `actions/checkout@v7`). A tag can be moved or republished by its
maintainer, so pinning to an immutable SHA protects the pipeline against a compromised action. The
trailing comment (`# v7.0.0`) records the human-readable version.

> First-party references to this org's own reusable workflows and actions
> (`2060-io/...@main`) are intentionally kept on `@main`.
