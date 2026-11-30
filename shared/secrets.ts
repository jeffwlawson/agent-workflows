/**
 * The secret scan at the publish seam (#890): what in a piece of text reads as
 * a provider's credential, by the detector that read it and the line it is on,
 * and never the value. Pure: the hand-over reader (`shared/hand-over.ts`) runs
 * it on every free-text file, and the bundle check (`shared/bundle.ts`) on
 * every line the agent's commits add and every message they carry, both
 * before the first write.
 *
 * **High precision over recall.** A detector is a provider's own token shape,
 * prefix and length, and its payload has to clear an entropy floor, so a
 * placeholder in a test (`ghs_` and a short or repeated body, a PEM block
 * whose body is `key`) does not read as a secret. There is no path exemption
 * and no inline ignore comment: both are written by whoever wrote the secret,
 * which here is the agent. What the scan cannot see it cannot refuse, so a
 * secret in a shape no detector knows is #392's model pass, not this one's.
 *
 * Text is read as `visible` reads it first, so a token split by invisible
 * characters (`U+2061`-`U+2064`, `U+200B`, a Unicode tag) is read whole.
 */
import { visible } from "./clean.js";

/** One thing that reads as a secret: what read it, and the line of the text it starts on, from 1. Never the value. */
export interface Secret {
  readonly detector: string;
  readonly line: number;
}

/** The floor a payload's Shannon entropy has to reach, in bits per character, to be read as a secret. */
export const ENTROPY_FLOOR = 3;

/**
 * The shortest body a private key block has to have, in base64 characters,
 * to be read as a key: shorter than any real key, and longer than any
 * placeholder.
 */
const PEM_BODY_MIN = 64;

interface Detector {
  readonly name: string;
  /** Global, with a `payload` group: the random part the entropy floor is measured on. */
  readonly pattern: RegExp;
  /** The payload as the floor reads it, or `undefined` where it is not one. Defaults to the group itself. */
  readonly payload?: (group: string) => string | undefined;
}

const DETECTORS: readonly Detector[] = [
  { name: "GitHub token", pattern: /\bgh[pousr]_(?<payload>[A-Za-z0-9]{36,251})\b/g },
  { name: "GitHub token", pattern: /\bgithub_pat_(?<payload>[A-Za-z0-9]{22}_[A-Za-z0-9]{59})\b/g },
  { name: "Anthropic API key", pattern: /\bsk-ant-(?:api|admin|oat|ort)\d{2}-(?<payload>[A-Za-z0-9_-]{80,})/g },
  { name: "OpenAI API key", pattern: /\bsk-(?:(?:proj|svcacct|admin)-)?(?<payload>[A-Za-z0-9_-]{20,}T3BlbkFJ[A-Za-z0-9_-]{20,})/g },
  {
    name: "AWS access key ID",
    pattern: /\b(?:AKIA|ASIA|ABIA|ACCA)(?<payload>[A-Z0-9]{16})\b/g,
    // AWS's own documentation marks its sample keys so.
    payload: (group) => (group.includes("EXAMPLE") ? undefined : group),
  },
  { name: "Stripe key", pattern: /\b(?:sk|rk)_(?:live|test)_(?<payload>[A-Za-z0-9]{24,})\b/g },
  { name: "Slack token", pattern: /\bxox[abposr]-(?<payload>[0-9]{6,}-[A-Za-z0-9-]{16,})/g },
  { name: "Slack webhook", pattern: /hooks\.slack\.com\/services\/(?<payload>T[A-Z0-9]{8,}\/B[A-Z0-9]{8,}\/[A-Za-z0-9]{24,})/g },
  { name: "npm token", pattern: /\bnpm_(?<payload>[A-Za-z0-9]{36})\b/g },
  { name: "PyPI token", pattern: /\bpypi-AgEIcHlwaS5vcmc(?<payload>[A-Za-z0-9_-]{50,})/g },
  {
    name: "private key",
    pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----(?<payload>[\s\S]*?)(?:-----END|$)/g,
    // The body's base64 lines, a header such as `Proc-Type:` left out.
    payload: (group) => {
      const body = group
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => /^[A-Za-z0-9+/=]+$/.test(line))
        .join("");
      return body.length >= PEM_BODY_MIN ? body : undefined;
    },
  },
];

/** Shannon entropy of `text`, in bits per character. */
export const entropy = (text: string): number => {
  const counts = new Map<string, number>();
  for (const character of text) counts.set(character, (counts.get(character) ?? 0) + 1);
  const length = [...text].length;
  let bits = 0;
  for (const count of counts.values()) {
    const p = count / length;
    bits -= p * Math.log2(p);
  }
  return bits;
};

/**
 * Everything in `text` that reads as a secret, once per detector and line,
 * in the order the text holds them. The line is `text`'s own: removing
 * invisible characters removes no newline.
 */
export const findSecrets = (text: string): readonly Secret[] => {
  const read = visible(text);
  const found = new Map<string, Secret & { readonly at: number }>();
  for (const detector of DETECTORS) {
    for (const match of read.matchAll(detector.pattern)) {
      const group = match.groups?.["payload"] ?? "";
      const payload = detector.payload === undefined ? group : detector.payload(group);
      if (payload === undefined || entropy(payload) < ENTROPY_FLOOR) continue;
      const line = read.slice(0, match.index).split("\n").length;
      found.set(`${detector.name}\n${line}`, { detector: detector.name, line, at: match.index });
    }
  }
  return [...found.values()].sort((a, b) => a.at - b.at).map(({ detector, line }) => ({ detector, line }));
};

/** At most this many places are named in a refusal; the rest are counted. */
const NAMED = 5;

/**
 * What a refusal says was found: each detector, with where, as
 * `GitHub token (\`a.ts\` line 3)`, joined, the rest counted. Built from
 * the detectors' names and the places alone, so it holds no value.
 */
export const foundIn = (places: readonly { readonly detector: string; readonly where: string }[]): string => {
  const named = places.slice(0, NAMED).map(({ detector, where }) => `${detector} (${where})`);
  const more = places.length - named.length;
  const all = more > 0 ? [...named, `${more} more`] : named;
  return all.length <= 1 ? all.join("") : `${all.slice(0, -1).join(", ")} and ${all.at(-1)}`;
};

/**
 * A refusal over something that reads as a secret: thrown before the first
 * write, so nothing holding it is pushed or posted. Its own type, so a
 * command tells it apart from a bundle that is damaged or does not build on
 * the right commit. The message names detectors and places only.
 */
export class SecretFound extends Error {
  constructor(
    message: string,
    /** What was found, as `foundIn` says it, for a sentence of the command's own. */
    readonly found: string,
  ) {
    super(message);
    this.name = "SecretFound";
  }
}

/** The sentence a refusal ends with, after what was found and what was not done. */
export const NOT_REPEATED = "The value is not repeated here: remove it, and revoke it if it is real.";
