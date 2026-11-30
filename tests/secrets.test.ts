/**
 * The secret scan (#890), over the real-format tokens `secret-fixtures.ts`
 * makes when the test runs, and over placeholders that must not read as one.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { entropy, ENTROPY_FLOOR, findSecrets, foundIn } from "../shared/secrets.js";
import { SUBPROCESS_TIMEOUT } from "../vitest.config.js";
import { BASE64, pem, randomBody, REAL, token } from "./secret-fixtures.js";

describe("findSecrets", () => {
  it.each(REAL.map(([detector, value], i) => [i, detector, value] as const))("reads real-format token %i, by its detector: %s", (_i, detector, value) => {
    expect(findSecrets(`Before.\nconst key = "${value}";\nAfter.`)).toEqual([{ detector, line: 2 }]);
  });

  it.each(["\u2061", "\u2062", "\u2063", "\u2064", "\u200b", "\u{E0041}", "\u202e", "\u00ad"])(
    "reads a token split by an invisible %j whole",
    (invisible) => {
      const value = token(["gh", "p_"], randomBody(36, 20));
      const split = [...value].join(invisible);
      expect(findSecrets(`one\ntwo ${split}`)).toEqual([{ detector: "GitHub token", line: 2 }]);
    },
  );

  it.each([
    ["a repeated body", token(["gh", "p_"], "a".repeat(36))],
    ["a short body", token(["gh", "s_"], "0123456789abcdefABCDEF")],
    ["a body of two characters", token(["gh", "p_"], "ab".repeat(18))],
    ["a short Anthropic placeholder", token(["sk-", "ant-oat01-"], "Abc_def-123456789")],
    ["a repeated Anthropic body", token(["sk-", "ant-api03-"], "x".repeat(93))],
    ["AWS's documented example", token(["AK", "IA"], "IOSFODNN7EXAMPLE")],
    ["a repeated AWS id", token(["AK", "IA"], "A".repeat(16))],
    ["a repeated Stripe key", token(["sk", "_test_"], "0".repeat(24))],
    ["a repeated npm token", token(["np", "m_"], "x".repeat(36))],
    ["a private key with a placeholder body", pem("key")],
    ["a private key with a short body", pem(randomBody(40, 21, BASE64))],
    ["a private key with a repeated body", pem("A".repeat(256))],
    ["a PEM public key", pem(randomBody(256, 22, BASE64)).replaceAll("PRIVATE", "PUBLIC")],
  ])("does not read %s as a secret", (_case, value) => {
    expect(findSecrets(`const key = "${value}";`)).toEqual([]);
  });

  it("reads each detector once per line, in the order the text holds them", () => {
    const [, github = ""] = REAL[0] ?? [];
    const [, npm = ""] = REAL[9] ?? [];
    expect(findSecrets(`${npm}\n\n${github} ${github}\n${npm}`)).toEqual([
      { detector: "npm token", line: 1 },
      { detector: "GitHub token", line: 3 },
      { detector: "npm token", line: 4 },
    ]);
  });

  it("holds a real token's body over the entropy floor, and a placeholder's under it", () => {
    expect(entropy(randomBody(36, 2))).toBeGreaterThanOrEqual(ENTROPY_FLOOR);
    expect(entropy("ab".repeat(18))).toBeLessThan(ENTROPY_FLOOR);
    expect(entropy("")).toBe(0);
  });

  /**
   * Every synthetic token the repository already holds, in tests and
   * anywhere else, passes: the scan runs on every line an agent's commits
   * add, so a fixture that read as a secret would refuse the loop's own
   * pushes, and no path is exempt.
   */
  it("reads no secret in any file the repository tracks", () => {
    const root = path.resolve(import.meta.dirname, "..");
    const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", timeout: SUBPROCESS_TIMEOUT, maxBuffer: 64 * 1024 * 1024 })
      .split("\0")
      .filter((file) => file !== "" && fs.existsSync(path.join(root, file)) && fs.statSync(path.join(root, file)).isFile());
    expect(files.length).toBeGreaterThan(100);
    const found = files.flatMap((file) => findSecrets(fs.readFileSync(path.join(root, file), "utf8")).map((secret) => `${file}:${secret.line} ${secret.detector}`));
    expect(found).toEqual([]);
  });
});

describe("foundIn", () => {
  it("names each detector and place, and counts past five", () => {
    expect(foundIn([{ detector: "npm token", where: "`a.ts` line 1" }])).toBe("npm token (`a.ts` line 1)");
    expect(foundIn([{ detector: "npm token", where: "x" }, { detector: "private key", where: "y" }])).toBe("npm token (x) and private key (y)");
    const seven = Array.from({ length: 7 }, (_, i) => ({ detector: "GitHub token", where: `line ${i + 1}` }));
    expect(foundIn(seven)).toBe(
      "GitHub token (line 1), GitHub token (line 2), GitHub token (line 3), GitHub token (line 4), GitHub token (line 5) and 2 more",
    );
  });
});
