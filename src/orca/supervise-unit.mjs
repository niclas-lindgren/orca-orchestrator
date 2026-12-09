// Renders (never installs) a systemd user service and timer that run one `orca supervise` wake.
// The operator reviews and enables them; nothing here starts a process, edits a unit directory or
// grants custody. Inputs are validated to a strict alphabet so they cannot inject unit directives.
import { resolve } from "node:path";

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function renderSuperviseUnit({ issue, owner, runId, everyMin = 10, ttlMin = 30, repoRoot, cli }) {
  if (!Number.isInteger(issue) || issue <= 0) return { ok: false, code: "INVALID_ARGS", error: "--issue must be a positive integer" };
  if (!ID.test(owner ?? "") || !ID.test(runId ?? "")) return { ok: false, code: "INVALID_ARGS", error: "--owner and --run must match [A-Za-z0-9._-] (max 64)" };
  if (!Number.isInteger(everyMin) || everyMin < 1 || everyMin > 30) return { ok: false, code: "INVALID_ARGS", error: "--every-min must be 1-30 so renewal stays inside the lease TTL" };
  if (!Number.isInteger(ttlMin) || ttlMin <= everyMin || ttlMin > 60) return { ok: false, code: "INVALID_ARGS", error: "--ttl-min must exceed --every-min and be at most 60" };
  const root = resolve(repoRoot);
  const bin = resolve(cli);
  for (const p of [root, bin]) if (/[\s"'%$\\]/.test(p)) return { ok: false, code: "INVALID_ARGS", error: "paths containing whitespace, quotes, % or $ are not supported in a generated unit" };
  const name = `orca-supervise-${issue}`;
  const service = `[Unit]\nDescription=Orca lease supervision wake for issue ${issue}\n\n[Service]\nType=oneshot\nWorkingDirectory=${root}\nExecStart=${process.execPath} ${bin} orca supervise --issue ${issue} --owner ${owner} --run ${runId} --ttl-min ${ttlMin}\n`;
  const timer = `[Unit]\nDescription=Run ${name} every ${everyMin} minutes\n\n[Timer]\nOnBootSec=${everyMin}min\nOnUnitActiveSec=${everyMin}min\nAccuracySec=30s\nPersistent=false\n\n[Install]\nWantedBy=timers.target\n`;
  return { ok: true, name, files: { [`${name}.service`]: service, [`${name}.timer`]: timer },
    install: [`# review, then place the two files in ~/.config/systemd/user/`, `systemctl --user daemon-reload`, `systemctl --user enable --now ${name}.timer`],
    remove: [`systemctl --user disable --now ${name}.timer`],
    notes: "Rendered only. The timer renews at most once per wake and only for verified live custody (see `orca supervise`); disable it when the run ends. It never starts, adopts or releases anything." };
}
