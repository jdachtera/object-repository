/**
 * Call a hook of the application's that is only told of something: an error, a slow query. That it fails itself, at once
 * or, being async, later (a log that is down, or that can't store what a client sent), changes no answer; and a rejection
 * nobody handles would end the process.
 */
export function notify(hook: () => unknown): void {
  try {
    Promise.resolve(hook()).catch(() => {});
  } catch {
    // it was told
  }
}
