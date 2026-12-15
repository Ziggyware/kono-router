/** Source-before-tests creation order (agent workflow policy).
 *
 * The operator's rule: create source files before tests. A test
 * written against nothing encodes guesses; the source defines the
 * real surface first, then tests verify it. Enforced at fs_write
 * (creating a test file in a workspace with no source yet is
 * refused with the directive) and reviewed by the build gate
 * (first-changed file of a run was a test, source followed). */

export const TEST_PATH_RE =
  /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[a-z0-9]+$/i;
export const SOURCE_PATH_RE =
  /\.(html?|m?js|cjs|jsx|tsx?|mts|cts|css|scss|vue|svelte|py|cs|go|rs|java|rb|php|swift|kt|c|cpp|h|hpp|svg)$/i;

export const isTestPath = (path: string): boolean => TEST_PATH_RE.test(path);
export const isSourcePath = (path: string): boolean =>
  SOURCE_PATH_RE.test(path) && !isTestPath(path);

/** Refusal message when creating `path` would put tests before any
 *  source exists, else null. `existingPaths` = workspace file paths. */
export function testBeforeSourceRefusal(
  path: string,
  existingPaths: readonly string[],
): string | null {
  if (!isTestPath(path)) return null;
  if (existingPaths.some(isSourcePath)) return null;
  return `source-before-tests: ${path} is a test file and this workspace has no source files yet. ` +
    `Create the source files first (the app/module under test), then write tests against the real surface. ` +
    `Nothing was written.`;
}

/** Gate review: files changed this run, oldest first. Returns a
 *  message when the run started with tests and source followed. */
export function orderViolation(
  changed: Array<{ path: string; mtime: number }>,
): string | null {
  if (changed.length < 2) return null;
  const sorted = [...changed].sort((a, b) => a.mtime - b.mtime);
  const firstTest = sorted.findIndex((f) => isTestPath(f.path));
  const firstSource = sorted.findIndex((f) => isSourcePath(f.path));
  if (firstTest === -1 || firstSource === -1 || firstSource < firstTest) return null;
  return `This run created tests before source (${sorted[firstTest].path} before ${sorted[firstSource].path}). ` +
    `Workflow order is source files first, then tests against the real surface. ` +
    `Confirm the tests match the source as built (not the guesses they were written against), rerun app_test, then answer.`;
}
