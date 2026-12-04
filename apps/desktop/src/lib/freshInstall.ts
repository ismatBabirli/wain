/// Whether this webview had never run Wain before this launch.
///
/// A webview that never ran Wain holds no keys at all, which is the one reading
/// that tells a fresh install from an older one meeting a new feature. Read
/// once, at module load, and kept: the first write anywhere ends the reading,
/// so every module asking imports this answer rather than looking again.
export const freshInstall: boolean = (() => {
  try {
    return localStorage.length === 0;
  } catch {
    // No store at all: nothing to compare against, so nothing is new.
    return false;
  }
})();
