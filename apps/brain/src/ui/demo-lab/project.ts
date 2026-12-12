/**
 * The project the Demo Lab files into is kept only in page memory, so a reload forgets it and a
 * failing store order would wait for someone to pick it again. This picks it back from what Jira
 * already holds: the project of the newest demo issue, or the only project the person can create
 * issues in. It never guesses between several projects.
 */
export function rememberedProject(projects: readonly { readonly key: string }[], issues: readonly { readonly issueKey: string }[]): string {
  const allowed = new Set(projects.map((project) => project.key));
  const newest = issues.at(-1)?.issueKey.split('-')[0];
  if (newest !== undefined && allowed.has(newest)) return newest;
  return projects.length === 1 ? (projects[0]?.key ?? '') : '';
}
