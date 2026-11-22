// Harness-injected markers only count at the start of a message. A marker
// quoted within legitimate dialogue and agent-authored relay pings are kept.
export const harnessMessageMarkerPatterns: readonly RegExp[] = [
  /^\s*<task-notification>/,
  /^\s*<local-command-caveat>/,
  /^\s*<command-name>/,
  /^\s*<command-message>/,
  /^\s*<system-reminder>/,
];

export function hasLeadingHarnessMessageMarker(content: string): boolean {
  return harnessMessageMarkerPatterns.some(pattern => pattern.test(content));
}
