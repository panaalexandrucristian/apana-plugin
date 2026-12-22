// The Jev client of android-navigate: one POST of {model, state, questions} to Jev (TypeSafe's judgment model) over its direct API,
// with the user's own key. Provider: TypeSafe (the default) or OpenRouter, the key from TYPESAFE_API_KEY / OPENROUTER_API_KEY or the
// macOS Keychain (services claude-code-jev-typesafe / claude-code-jev-openrouter); JEV_PROVIDER and JEV_MODEL override. A body that
// looks like it carries a secret is refused before it is sent.
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

export const GO_MIN = 0.6; // the chosen option needs at least this probability...
export const GO_MARGIN = 0.2; // ...and this lead over the runner-up
export const YES_MIN = 0.7; // a statement is true at or above this
export const MAX_REQUEST_CHARS = 24_000;
const TIMEOUT_MS = 20_000;
const ATTEMPTS = 3;

export const PROVIDERS = {
  typesafe: { env: "TYPESAFE_API_KEY", service: "claude-code-jev-typesafe", url: (env) => `${(env.TYPESAFE_BASE_URL || "https://api.typesafe.ai").replace(/\/$/, "")}/v1/systemone` },
  openrouter: { env: "OPENROUTER_API_KEY", service: "claude-code-jev-openrouter", url: () => "https://openrouter.ai/api/alpha/decisions" },
};
// jev-1.14 and ~typesafe/jev-latest are blocked by the OpenRouter guardrail of this account (2026-10-25); 1.13 answers on both providers.
export const DEFAULT_MODEL = "typesafe/jev-1.13";

const SECRETS = [
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
  ["API key (sk-)", /\bsk-[A-Za-z0-9_-]{20,}/],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{30,}/],
  ["Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["password assignment", /\b(password|passwd|secret|api_?key|token)\s*[:=]\s*["'][^\s"']{8,}["']/i],
];

export class Refused extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/** A refusal reason when the serialized body looks like it carries a secret or is too long, else null. */
export function screen(body, key = "") {
  const text = JSON.stringify(body);
  if (text.length > MAX_REQUEST_CHARS) return { code: 3, message: `the request has ${text.length} characters (limit ${MAX_REQUEST_CHARS}): summarize the state` };
  if (key && text.includes(key)) return { code: 3, message: "the request contains the API key itself" };
  for (const [kind, re] of SECRETS) if (re.test(text)) return { code: 3, message: `the request looks like it contains a secret (${kind}): remove it` };
  return null;
}

function keychain(service) {
  if (process.platform !== "darwin") return "";
  try {
    return execFileSync("security", ["find-generic-password", "-a", process.env.USER ?? "", "-s", service, "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

/** The provider to use, its key and where the key came from; null when no key is found. */
export function resolveProvider(env = process.env, readKeychain = keychain) {
  const wanted = env.JEV_PROVIDER ? [env.JEV_PROVIDER] : ["typesafe", "openrouter"];
  for (const name of wanted) {
    const provider = PROVIDERS[name];
    if (!provider) throw new Refused(2, `JEV_PROVIDER must be typesafe or openrouter, not "${name}"`);
    if (env[provider.env]) return { name, key: env[provider.env], source: `$${provider.env}`, url: provider.url(env), model: env.JEV_MODEL || DEFAULT_MODEL };
    const key = readKeychain(provider.service);
    if (key) return { name, key, source: `Keychain ${provider.service}`, url: provider.url(env), model: env.JEV_MODEL || DEFAULT_MODEL };
  }
  return null;
}

const retryable = (status) => status === 408 || status === 409 || status === 429 || (status >= 500 && status <= 599);

/** POST {model, state, questions}; retries network errors, 408/409/429 and 5xx. Returns {answers, ms}. */
export async function ask(provider, body, fetchImpl = fetch, { signal } = {}) {
  const started = Date.now();
  let last = "no attempt";
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    signal?.throwIfAborted();
    let response;
    try {
      const timeout = AbortSignal.timeout(TIMEOUT_MS);
      response = await fetchImpl(provider.url, {
        method: "POST",
        headers: { Authorization: `Bearer ${provider.key}`, "Content-Type": "application/json", Accept: "application/json", "X-Title": "android-navigate" },
        body: JSON.stringify({ model: provider.model, ...body }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      signal?.throwIfAborted();
      last = `request failed (${error?.name === "TimeoutError" ? "timeout" : "network"})`;
      if (attempt < ATTEMPTS) await delay(400 * attempt, undefined, { signal });
      continue;
    }
    const text = await response.text();
    if (response.ok) {
      let parsed;
      try { parsed = JSON.parse(text); } catch { throw new Refused(4, "Jev answered with something that is not JSON"); }
      if (!parsed?.answers || typeof parsed.answers !== "object") throw new Refused(4, "Jev answered without answers");
      return { answers: parsed.answers, ms: Date.now() - started, model: parsed.model || provider.model };
    }
    let message = "";
    try { message = JSON.parse(text)?.error?.message ?? ""; } catch {}
    last = `HTTP ${response.status}${message ? `: ${String(message).split(provider.key).join("[redacted]").split("\n")[0].slice(0, 160)}` : ""}`;
    if (!retryable(response.status) || attempt === ATTEMPTS) break;
    await delay(400 * attempt, undefined, { signal });
  }
  throw new Refused(4, `${provider.name} ${provider.model}: ${last}`);
}
