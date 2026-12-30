// The notice for a newer release offers Don't show again. The release it was pressed for is kept in this window's
// storage and its notice is not shown again; a newer release has a notice again. Updates still shows the release.
const HIDDEN = 'veacom:update-notice-hidden';

/** Whether the reader asked not to see the notice for `version` again. */
export function updateNoticeHidden(version: string): boolean {
  try { return localStorage.getItem(HIDDEN) === version; } catch { return false; }
}

/** Shows the notice for `version` no more. */
export function hideUpdateNotice(version: string): void {
  try { localStorage.setItem(HIDDEN, version); } catch { /* Storage may be disabled by the host. */ }
}
