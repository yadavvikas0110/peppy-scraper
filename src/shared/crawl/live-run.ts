/** What every command that sends live requests by hand needs: src/crawl-trial and src/crawl-local. */

/** Name/version plus a way to reach us: "ExampleBot/1.0 (+https://example.com/bot)" or "... (bot@example.com)", or both: "(+https://example.com/bot; contact: bot@example.com)". No browser names. */
const USER_AGENT = /^([A-Za-z][A-Za-z0-9_-]*)\/\d+(?:\.\d+)* \((?:\+https:\/\/[^\s();]+\.[^\s();]+(?:; (?:contact: )?[^\s();@]+@[^\s();@]+\.[^\s();@]+)?|[^\s()@]+@[^\s()@]+\.[^\s()@]+)\)$/;
const BROWSER = /^(mozilla|chrome|safari|firefox|edge|opera|googlebot|bingbot|applebot)$/i;

/** The product token of a valid user agent, else null */
export function productToken(userAgent: string | undefined): string | null {
  const token = USER_AGENT.exec(userAgent?.trim() ?? '')?.[1];
  return token && !BROWSER.test(token) ? token : null;
}

/** Points at a document, message or ticket: 8-200 plain characters with at least one digit (a number or date) */
export const AUTHORIZATION = /^(?=.*\d)(?=.*[A-Za-z])[\w .,:#/()-]{8,200}$/;

const SECRET_NAME = /TOKEN|SECRET|PASSWORD|PASS$|KEY(?!_PREFIX$)|AUTH$|URI$|PROXY_URL$/i;

/** Last barrier before anything is printed or saved: removes the value of every secret this process knows. */
export function redact(text: string, env: NodeJS.ProcessEnv): string {
  const secrets = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (!value || !SECRET_NAME.test(name)) continue;
    secrets.add(value);
    try {
      const { username, password } = new URL(value);
      for (const part of [username, password]) secrets.add(part);
      for (const part of [username, password]) secrets.add(decodeURIComponent(part));
    } catch { /* not a URL */ }
  }
  let out = text;
  // Longest first, so a value that contains another one is removed whole. Very short ones would garble the report.
  for (const s of [...secrets].filter(v => v.length >= 6).sort((a, b) => b.length - a.length)) {
    for (const form of new Set([s, JSON.stringify(s).slice(1, -1), encodeURIComponent(s)])) out = out.split(form).join('[redacted]');
  }
  return out;
}
