// Read-only feature detection from `orca status --json` (`runtime.capabilities`). Orca advertises what the
// connected runtime can do; this turns a stale or mismatched server into a concrete diagnosis instead of a
// generic tab-list failure. It decides nothing and changes nothing.
export const UPDATE_ADVICE = "Update the Orca server from the desktop: Settings → Remote Orca Servers → the server's “…” → Update Orca (see docs/troubleshooting.md).";

/**
 * @param {{ runtime?: { appVersion?: string, capabilities?: unknown, degradations?: unknown, remoteUpdateSupport?: { installMode?: string } } } | null | undefined} status
 *   the `result` of `orca status --json`
 */
export function browserCapabilityReport(status) {
  const runtime = status?.runtime;
  if (!runtime) return { known: false, advice: ["Orca status was unreadable; capabilities are unknown."] };
  const all = Array.isArray(runtime.capabilities) ? runtime.capabilities.filter((c) => typeof c === "string") : null;
  if (all === null) return { known: false, appVersion: runtime.appVersion ?? null, advice: ["This runtime does not report capabilities; it is likely an old build."] };
  const browser = all.filter((c) => c.startsWith("browser.")).sort();
  const has = (c) => all.includes(c);
  const degraded = Array.isArray(runtime.degradations) && runtime.degradations.length > 0;
  const report = {
    known: true,
    appVersion: runtime.appVersion ?? null,
    installMode: runtime.remoteUpdateSupport?.installMode ?? null,
    browserCapabilities: browser,
    expectUrl: has("browser.expect-url.v1"),
    desktopBridge: has("browser.desktopBridge.v1"),
    clientHost: has("browser.clientHost.v1"),
    advice: [],
  };
  if (!report.expectUrl) report.advice.push("This runtime lacks browser.expect-url.v1, so exact-URL guards cannot be honored and sensitive review actions fail closed.");
  if (!report.desktopBridge && !report.clientHost && degraded) {
    report.advice.push(`This runtime reports a browser backend problem and has no desktop browser bridge (browser.desktopBridge.v1). ${UPDATE_ADVICE}`);
  } else if (!report.desktopBridge && !report.clientHost) {
    report.advice.push("This runtime has no desktop browser bridge (browser.desktopBridge.v1). A desktop-hosted review browser needs a newer server unless a local browser backend is configured.");
  }
  return report;
}
