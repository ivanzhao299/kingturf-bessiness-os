/** Explicit boundary for repositories intentionally missing all methods in route tests. */
export const repositoryWithoutMethods = <T extends object>(implementation: Partial<T> = {}): T =>
  implementation as unknown as T;
