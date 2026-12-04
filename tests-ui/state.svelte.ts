/** Reactive props for a component mounted from a plain test file. */
export function reactive<T extends object>(initial: T): T {
  const value = $state(initial);
  return value;
}
