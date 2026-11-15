/** Minimal, careful `.env` editing for the tray app's settings menu: one key at a time, nothing else touched. */

export const TRAY_SETTINGS = ["AH_POLL_MINUTES", "AH_HOUSES"] as const;
export type TraySetting = (typeof TRAY_SETTINGS)[number];
const DEFAULTS: Record<TraySetting, string> = { AH_POLL_MINUTES: "15", AH_HOUSES: "auto" };

const esc = (k: string) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const active = (key: string) => new RegExp(`^\\s*(?:export\\s+)?${esc(key)}\\s*=`);
const commented = (key: string) => new RegExp(`^\\s*#\\s*${esc(key)}\\s*=`);
const stripBom = (t: string) => (t.charCodeAt(0) === 0xfeff ? t.slice(1) : t);

/** The value of the last active `KEY=value` line, trimmed and unquoted. */
export function readEnvValue(text: string, key: string): string | undefined {
  let out: string | undefined;
  for (const line of stripBom(text).split(/\r?\n/)) {
    if (!active(key).test(line)) continue;
    let v = line.slice(line.indexOf("=") + 1).trim();
    if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v.at(-1) === v[0]) v = v.slice(1, -1);
    out = v;
  }
  return out;
}

/**
 * Sets one key: replaces the first active line (dropping later duplicates), else the first commented-out
 * `# KEY=` line, else appends. Keeps the file's line endings (CRLF if any line has one) and drops a BOM.
 */
export function setEnvValue(text: string, key: string, value: string): string {
  const body = stripBom(text);
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const lines = body === "" ? [] : body.split(/\r?\n/);
  if (lines.length && lines.at(-1) === "") lines.pop(); // the final newline
  const entry = `${key}=${value}`;
  const out: string[] = [];
  let done = false;
  for (const line of lines) {
    if (active(key).test(line)) {
      if (!done) out.push(entry);
      done = true;
    } else out.push(line);
  }
  if (!done) {
    const i = out.findIndex((l) => commented(key).test(l));
    if (i >= 0) out[i] = entry;
    else out.push(entry);
  }
  return out.join(eol) + eol;
}

/** Effective values of the settings the tray menu shows (defaults when unset). Never includes other keys. */
export function traySettings(text: string | undefined): Record<TraySetting, string> {
  const out = { ...DEFAULTS };
  for (const k of TRAY_SETTINGS) {
    const v = text === undefined ? undefined : readEnvValue(text, k);
    if (v) out[k] = v;
  }
  return out;
}
