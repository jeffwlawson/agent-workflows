import { describe, expect, it } from "vitest";
import { findSkips, isTestFile } from "../shared/test-skips.js";

/**
 * The unconditional test skips the publish seam refuses (#891), one line at a
 * time, as the lines a commit adds reach it: what is a test file, which
 * skips are unconditional, and which name their condition and are left to
 * the review.
 */

const at = (text: string, line = 3) => [{ line, text }];
const none = async (): Promise<string> => {
  throw new Error("the file is read only for a Go skip");
};
const skipsIn = async (path: string, text: string) => (await findSkips(path, at(text), none)).map((skip) => skip.pattern);

describe("isTestFile", () => {
  it.each([
    "src/a.test.ts",
    "src/a.spec.tsx",
    "lib/a.test.mjs",
    "src/__tests__/a.ts",
    "tests/helpers.ts",
    "test/a.js",
    "e2e/login.ts",
    "pkg/test_widget.py",
    "pkg/widget_test.py",
    "conftest.py",
    "tests/fixtures.py",
    "pkg/widget_test.go",
    "src/lib.rs",
  ])("reads %s as a test file", (file) => {
    expect(isTestFile(file)).toBe(true);
  });

  it.each(["src/a.ts", "src/testing.ts", "pkg/widget.py", "pkg/widget.go", "docs/tests/notes.md", "README.md"])(
    "reads %s as no test file",
    (file) => {
      expect(isTestFile(file)).toBe(false);
    },
  );
});

describe("findSkips refuses an unconditional skip", () => {
  it.each([
    ["tests/a.test.ts", "it.skip(\"works\", () => {", "it.skip("],
    ["tests/a.test.ts", "  test.skip('works', async () => {", "test.skip("],
    ["tests/a.test.ts", "describe.skip(\"suite\", () => {", "describe.skip("],
    ["tests/a.test.ts", "  it.skip.each([1, 2])(\"%s\", () => {", "it.skip("],
    ["tests/a.spec.ts", "test.describe.skip(\"suite\", () => {", "test.describe.skip("],
    ["tests/a.test.js", "xit(\"works\", () => {", "xit("],
    ["tests/a.test.js", "xtest(\"works\", () => {", "xtest("],
    ["tests/a.test.js", "xdescribe(\"suite\", () => {", "xdescribe("],
    ["e2e/a.spec.ts", "  test.fixme(\"flaky\", async () => {", "test.fixme("],
    ["e2e/a.spec.ts", "    test.skip();", "test.skip("],
    ["e2e/a.spec.ts", "    test.fixme( );", "test.fixme("],
    ["e2e/a.spec.ts", "  test.skip(true, \"later\");", "test.skip("],
    ["e2e/a.spec.ts", "  test.fixme(true);", "test.fixme("],
    ["tests/a.test.ts", "it.skip(`works ${n}`, () => {", "it.skip("],
    ["tests/a.test.ts", "it.skip(title, () => {", "it.skip("],
    ["tests/a.test.ts", "it.skip(names[0], async function () {", "it.skip("],
    ["tests/a.test.ts", "it.skip(name, async (ctx) => {", "it.skip("],
    ["tests/a.test.ts", "it.skip(name, done => {", "it.skip("],
    ["tests/a.test.ts", "it.skip`works`", "it.skip("],
    ["tests/a.test.ts", "it.skipIf(true)(\"works\", () => {", "skipIf(true)"],
    ["tests/a.test.ts", "describe.skipIf( true )(\"suite\", () => {", "skipIf(true)"],
    ["tests/test_a.py", "@pytest.mark.skip", "@pytest.mark.skip"],
    ["tests/test_a.py", "    @pytest.mark.skip(reason=\"flaky\")", "@pytest.mark.skip"],
    ["tests/test_a.py", "pytestmark = pytest.mark.skip(reason=\"later\")", "pytestmark = pytest.mark.skip"],
    ["tests/test_a.py", "@unittest.skip(\"later\")", "@unittest.skip"],
    ["src/lib.rs", "    #[ignore]", "#[ignore]"],
    ["tests/it.rs", "#[ignore = \"slow\"]", "#[ignore]"],
  ])("in %s: %s", async (file, line, pattern) => {
    expect(await skipsIn(file, line)).toEqual([pattern]);
  });

  /** Read whole, as the secret scan reads text: an invisible character does not hide a skip. */
  it("reads a skip split by an invisible character", async () => {
    expect(await skipsIn("tests/a.test.ts", "it.⁢skip(\"works\", () => {")).toEqual(["it.skip("]);
  });

  /** No comment written beside a skip lets it through: the agent wrote the comment too. */
  it("has no inline ignore comment", async () => {
    for (const comment of ["// agent-allow-skip", "// eslint-disable-line", "# noqa", "// skip-guard: ignore"]) {
      expect(await skipsIn("tests/a.test.ts", `it.skip("works", () => {}); ${comment}`)).toEqual(["it.skip("]);
    }
  });

  /** A call whose arguments start on the next line is read on to them, in the file as the commit leaves it. */
  it("reads the arguments of a call that opens on one line and goes on below", async () => {
    const file = ["test(\"a\", async ({ browserName }) => {", "  test.skip(", "    browserName === \"webkit\",", "    \"no support\",", "  );", "  it.skip(", "    \"works\",", "    () => {},", "  );", "});", ""].join("\n");
    const lines = file.split("\n").map((text, i) => ({ line: i + 1, text }));
    expect((await findSkips("e2e/a.spec.ts", lines, async () => file)).map(({ line, pattern }) => [line, pattern])).toEqual([[6, "it.skip("]]);
  });

  it("names the file and the line", async () => {
    expect(await findSkips("tests/a.test.ts", [{ line: 12, text: "xit(\"a\", () => {" }], none)).toEqual([
      { path: "tests/a.test.ts", line: 12, pattern: "xit(" },
    ]);
  });
});

describe("findSkips allows what is not an unconditional skip", () => {
  it.each([
    // Playwright's conditional skips: a condition, or a callback that
    // computes one, and the reason.
    ["e2e/a.spec.ts", "  test.skip(browserName === \"webkit\", \"no support\");"],
    ["e2e/a.spec.ts", "  test.fixme(isMobile, \"flaky\");"],
    ["e2e/a.spec.ts", "  test.skip(!process.env.CI);"],
    ["e2e/a.spec.ts", "  test.skip(({ browserName }) => browserName !== \"chromium\", \"Chromium only\");"],
    ["e2e/a.spec.ts", "  test.fixme(({ isMobile }) => isMobile);"],
    ["e2e/a.spec.ts", "  test.skip(cond(\"a\", 1), `on ${os}`);"],
    ["tests/a.test.ts", "it.skipIf(process.platform === \"win32\")(\"works\", () => {"],
    ["tests/a.test.ts", "describe.skipIf(!process.env.CI)(\"suite\", () => {"],
    ["tests/a.test.ts", "it.runIf(isLinux)(\"works\", () => {"],
    ["tests/a.test.ts", "if (slow) it.skip(\"works\", () => {});"],
    ["tests/a.test.ts", "// it.skip(\"works\", () => {"],
    ["tests/a.test.ts", "const skipped = it.skip;"],
    ["tests/a.test.ts", "it(\"skips nothing\", () => {"],
    ["tests/a.test.ts", "examples.skip(1);"],
    ["tests/test_a.py", "@pytest.mark.skipif(sys.platform == \"win32\", reason=\"posix\")"],
    ["tests/test_a.py", "@unittest.skipIf(sys.version_info < (3, 12), \"new syntax\")"],
    ["tests/test_a.py", "@unittest.skipUnless(HAS_GPU, \"needs a GPU\")"],
    ["src/lib.rs", "#[cfg_attr(windows, ignore)]"],
    ["src/a.ts", "it.skip(\"not a test file\", () => {"],
    ["pkg/widget.py", "@pytest.mark.skip"],
  ])("in %s: %s", async (file, line) => {
    expect(await skipsIn(file, line)).toEqual([]);
  });
});

/**
 * Go skips by a call in the test's body, so whether it is unconditional is
 * whether the block holding it opens a condition: read from the file as the
 * commit leaves it, since the lines a commit adds may not include the `if`.
 */
describe("findSkips on a Go skip", () => {
  const FILE = [
    "package widget",
    "",
    "func TestWidget(t *testing.T) {",
    "\tt.Skip(\"later\")",
    "}",
    "",
    "func TestShort(t *testing.T) {",
    "\tif testing.Short() {",
    "\t\tt.Skip(\"slow\")",
    "\t}",
    "\tswitch runtime.GOOS {",
    "\tcase \"windows\":",
    "\t\tt.SkipNow()",
    "\t}",
    "\t// a comment",
    "",
    "\tt.Run(\"sub\", func(t *testing.T) {",
    "\t\tt.SkipNow()",
    "\t})",
    "}",
    "",
  ].join("\n");
  const go = async (line: number) =>
    findSkips("pkg/widget_test.go", [{ line, text: FILE.split("\n")[line - 1] ?? "" }], async () => FILE);

  it("refuses one directly in a test's body, or a subtest's", async () => {
    expect(await go(4)).toEqual([{ path: "pkg/widget_test.go", line: 4, pattern: "t.Skip(" }]);
    expect(await go(18)).toEqual([{ path: "pkg/widget_test.go", line: 18, pattern: "t.SkipNow(" }]);
  });

  it("allows one inside an if or a case", async () => {
    expect(await go(9)).toEqual([]);
    expect(await go(13)).toEqual([]);
  });

  it("reads the file only for a Go skip", async () => {
    let read = 0;
    await findSkips("pkg/widget_test.go", [{ line: 1, text: "package widget" }], async () => {
      read += 1;
      return FILE;
    });
    expect(read).toBe(0);
  });
});

describe("findSkips on a file a commit renamed", () => {
  const FILE = 'import { it } from "vitest";\n\nit.skip("works", () => {});\n';
  const renamed = async (from: string, path = "tests/helper.test.ts") =>
    (await findSkips(path, [], async () => FILE, from)).map(({ line, pattern }) => [line, pattern]);

  it("reads every line as added where the old path was no test file, or one in another language", async () => {
    expect(await renamed("src/helper.ts")).toEqual([[3, "it.skip("]]);
    expect(await renamed("src/helper.txt")).toEqual([[3, "it.skip("]]);
    expect(await renamed("tests/test_helper.py")).toEqual([[3, "it.skip("]]);
  });

  it("reads only the lines the commit adds where the old path was a test file in the same language", async () => {
    expect(await renamed("tests/old.test.ts")).toEqual([]);
    expect(await renamed("src/__tests__/old.ts")).toEqual([]);
  });

  it("reads nothing where the new path is no test file", async () => {
    expect(await renamed("tests/old.test.ts", "src/helper.ts")).toEqual([]);
  });
});
