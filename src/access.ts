/** Public onboarding never grants access to the supervised call pilot. */
export function setupAvailable(enabled: boolean, projects: ReadonlySet<string>): boolean {
  return enabled || projects.size > 0;
}
export function setupAllowed(enabled: boolean, projects: ReadonlySet<string>, projectId: string): boolean {
  return enabled || projects.has(projectId);
}
export function callsAllowed(enabled: boolean, projects: ReadonlySet<string>, projectId: string): boolean {
  return enabled && projects.has(projectId);
}
