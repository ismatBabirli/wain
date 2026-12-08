# Running test apps on a Mac

Use `wain browser` for ordinary web checks. The shell sandbox can make Chrome and Playwright's WebKit abort while registering with macOS, even in headless mode. It can also block CoreSimulator. When a test requires those tools from a restricted shell, request per-command approval before launch. If approval is unavailable or denied, report the blocked test and keep the session's permission mode.

Give the test runner cleanup on completion, failure, Ctrl-C and SIGTERM. In a Wain task terminal, run it in the foreground and wait for exit so stopping the turn can reach it. Use a temporary Chrome profile and close the browser over its own DevTools connection. Keep Chrome in a separate process group so terminal Ctrl-C reaches the runner while the browser can still process its close command. For Playwright, await `browser.close()` on the browser the runner launched. For Apple Simulator, boot a disposable device and shut down its UDID with `simctl shutdown`. Use only resources from this run and verify they have stopped.

When a test app exits unexpectedly, record its exit code or signal and keep its crash report. An abort in LaunchServices registration during startup is different from a failure during cleanup. Leave macOS crash reporting enabled.
