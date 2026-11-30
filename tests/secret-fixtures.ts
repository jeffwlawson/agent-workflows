/**
 * Real-format secrets for the secret scan's tests (#890), made when a test
 * runs: each from a prefix written apart from its body, so no line of this
 * file reads as a secret itself. The scan has no `tests/` exemption, and this
 * file is pushed through it like any other.
 */

/** A deterministic body of `length` characters from `alphabet`, as random as a real token's. */
export const randomBody = (length: number, seed = 1, alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"): string => {
  // mulberry32: every bit of its output is as good as the next, so a body uses the whole alphabet.
  let state = seed;
  let body = "";
  for (let i = 0; i < length; i++) {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    body += alphabet[((t ^ (t >>> 14)) >>> 0) % alphabet.length];
  }
  return body;
};

export const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
export const URL_SAFE = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
export const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** `prefix` and `body` joined, so the source holds neither as one token. */
export const token = (prefix: readonly string[], body: string): string => `${prefix.join("")}${body}`;

export const pem = (body: string, kind = "RSA "): string => {
  const lines = body.match(/.{1,64}/g) ?? [];
  return [`-----BEGIN ${kind}${"PRIVATE"} KEY-----`, ...lines, `-----END ${kind}${"PRIVATE"} KEY-----`].join("\n");
};

/** One real-format token per detector, by its name. */
export const REAL: readonly (readonly [string, string])[] = [
  ["GitHub token", token(["gh", "p_"], randomBody(36, 2))],
  ["GitHub token", token(["gh", "s_"], randomBody(36, 3))],
  ["GitHub token", token(["github", "_pat_"], `${randomBody(22, 4)}_${randomBody(59, 5)}`)],
  ["Anthropic API key", token(["sk-", "ant-api03-"], randomBody(93, 6, URL_SAFE))],
  ["OpenAI API key", token(["sk-", "proj-"], `${randomBody(40, 7, URL_SAFE)}${"T3Blbk"}FJ${randomBody(40, 8, URL_SAFE)}`)],
  ["AWS access key ID", token(["AK", "IA"], randomBody(16, 9, UPPER))],
  ["Stripe key", token(["sk", "_live_"], randomBody(24, 10))],
  ["Slack token", token(["xo", "xb-"], `123456789012-1234567890123-${randomBody(24, 11)}`)],
  ["Slack webhook", `https://hooks.slack.com/services/${"T"}${randomBody(10, 12, UPPER)}/B${randomBody(10, 13, UPPER)}/${randomBody(24, 14)}`],
  ["npm token", token(["np", "m_"], randomBody(36, 15))],
  ["PyPI token", token(["py", "pi-AgEIcHlwaS5vcmc"], randomBody(60, 16, URL_SAFE))],
  ["private key", pem(randomBody(256, 17, BASE64))],
  ["private key", pem(randomBody(256, 18, BASE64), "OPENSSH ")],
  ["private key", pem(randomBody(256, 19, BASE64), "")],
];
