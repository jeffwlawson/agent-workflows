import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { SUBPROCESS_TIMEOUT } from "../../vitest.config.js";
import { copyDeployTree } from "./tree.js";

/**
 * `deploy/host/unraid/check-unraid.sh`, run whole against an Unraid stubbed as
 * install-unraid.sh leaves it, so every check passes but those a test breaks.
 * `curl` answers each `/health` 200 but the status door's where
 * FAKE_STATUS_DOOR_DOWN is set; `tailscale serve status` answers the Funnel's
 * block and whatever `state/serve` holds, as the real one lists both.
 */

const SERVICE_ENV = [
  "GITHUB_APP_ID=12345",
  "GITHUB_WEBHOOK_SECRET=the-webhook-secret",
  "GITHUB_APP_PRIVATE_KEY_FILE=/app/app.pem",
  "WORKER_URL=http://192.168.250.11:8787/jobs",
  "WORKER_SECRET=the-shared-secret",
  "STATE_FILE=/state/dispatcher.json",
  "STATUS_PORT=8792",
];
const DROPS = ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16", "224.0.0.0/4", "240.0.0.0/4"];
const FUNNEL = "https://unraid.example:10000 (Funnel on)\n|-- / proxy http://127.0.0.1:8790\n";
const SERVED = "https://unraid.example:8792 (tailnet only)\n|-- / proxy http://127.0.0.1:8792\n";

const STUBS: Record<string, string> = {
  id: `echo 0`,
  iptables: `
if [ "$3" = -S ]; then
  echo "-N AGENT-EGRESS"
  echo "-A AGENT-EGRESS -d 192.168.250.1/32 -p tcp -m tcp --dport 8791 -j RETURN"
  for net in ${DROPS.join(" ")}; do echo "-A AGENT-EGRESS -d $net -j DROP"; done
fi`,
  ip6tables: ``,
  virsh: `
case "$1" in
  domstate) echo running ;;
  dominfo) echo "Autostart:      disable" ;;
  domiflist) printf ' Interface  Type  Source  Model  MAC\\n vnet0  bridge  agentnet  virtio  52:54:00:aa:bb:cc\\n' ;;
  net-dumpxml) echo "    <host mac='52:54:00:aa:bb:cc' name='agent-box' ip='192.168.250.11'/>" ;;
esac`,
  curl: `
url=\${*: -1}
case "$url" in
  *:8792/health) if [ -n "\${FAKE_STATUS_DOOR_DOWN:-}" ]; then printf 000; exit 7; fi ;;
esac
printf 200`,
  docker: `
case "$1" in
  inspect)
    [ "$2" = agent-dispatcher ] && exit 0
    [ "$2" = -f ] && [ "$4" = agent-dispatcher ] || exit 1
    case "$3" in
      *StartedAt*) echo 2026-11-30T00:00:00Z ;;
      *State.Running*) echo true ;;
      *RestartPolicy*) echo unless-stopped ;;
      *NetworkMode*) echo host ;;
      *Config.Cmd*) echo "node /app/pkg/node_modules/@jeffwlawson/agent-workflows/dist/cli.js dispatcher" ;;
      *Config.User*) echo 99:100 ;;
      *Config.Env*) printf 'HOME=/tmp\\nTZ=UTC\\n'; cat "$FAKE/appdata/service.env" ;;
      *Mounts*) printf '/app false\\n/state true\\n' ;;
    esac ;;
  exec) echo v24.14.0 ;;
  logs) echo "dispatcher 1.2.2 listening" ;;
esac`,
  // root's and the dispatcher's user's, as the install leaves them.
  stat: `case "$2" in *%U*) echo "600 root" ;; *) echo "600 99" ;; esac`,
  tailscale: `
case "$1 $2" in
  "funnel status") printf '${FUNNEL.replaceAll("\n", "\\n")}' ;;
  "serve status") printf '${FUNNEL.replaceAll("\n", "\\n")}'; if [ -f "$FAKE/state/serve" ]; then printf '\\n'; cat "$FAKE/state/serve"; fi ;;
esac`,
};

const scratches: string[] = [];
afterAll(() => {
  for (const dir of scratches.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

interface Setup {
  /** agent-service.conf's lines beyond the paths. */
  readonly conf?: readonly string[];
  /** What `tailscale serve status` lists after the Funnel's block; unset, the status door on :8792. */
  readonly serve?: string;
}

const setUp = (setup: Setup = {}): string => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "check-unraid-"));
  scratches.push(root);
  copyDeployTree(path.join(root, "svc"));
  for (const dir of ["bin", "state", "firewall", "appdata/pkg/node_modules/@jeffwlawson/agent-workflows"]) fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.writeFileSync(path.join(root, "svc", "agent-service.conf"), [`APPDATA=${root}/appdata`, `FIREWALL_DIR=${root}/firewall`, ...(setup.conf ?? []), ""].join("\n"));
  fs.writeFileSync(path.join(root, "appdata", "service.env"), `${SERVICE_ENV.join("\n")}\n`);
  fs.writeFileSync(path.join(root, "appdata", "app.pem"), "the App's key\n");
  fs.writeFileSync(path.join(root, "appdata/pkg/node_modules/@jeffwlawson/agent-workflows/package.json"), '{\n  "version": "1.2.2"\n}\n');
  fs.writeFileSync(
    path.join(root, "firewall", "script"),
    ["iptables -t mangle -A $CH -d 192.168.250.1 -p tcp --dport 8791 -j RETURN", "iptables -t mangle -A $CH -d $net -j DROP", ""].join("\n"),
  );
  if (setup.serve !== "") fs.writeFileSync(path.join(root, "state", "serve"), setup.serve ?? SERVED);
  for (const [name, body] of Object.entries(STUBS)) {
    const stub = path.join(root, "bin", name);
    fs.writeFileSync(stub, `#!/usr/bin/env bash\necho "${name} $*" >>"$FAKE/state/calls"\n${body}\n`);
    fs.chmodSync(stub, 0o755);
  }
  return root;
};

const check = (root: string, env: Record<string, string> = {}) => {
  const result = spawnSync("bash", [path.join(root, "svc", "host", "unraid", "check-unraid.sh")], {
    encoding: "utf8",
    timeout: SUBPROCESS_TIMEOUT,
    env: { PATH: `${path.join(root, "bin")}:${process.env["PATH"] ?? ""}`, FAKE: root, ...env },
  });
  const calls = fs.existsSync(path.join(root, "state", "calls")) ? fs.readFileSync(path.join(root, "state", "calls"), "utf8").trim().split("\n") : [];
  return { status: result.status, output: `${result.stdout}${result.stderr}`, calls };
};

/** The check's "The status door" section, up to the next. */
const doorSection = (output: string): string => output.split("\n== ").find((section) => section.startsWith("The status door")) ?? "";

describe("check-unraid.sh's status door (#886)", () => {
  it("passes with the door answering /health and Serve publishing :8792 to it, every other check passing too", () => {
    const { status, output, calls } = check(setUp());

    expect(output).not.toContain("FAIL");
    expect(status).toBe(0);
    expect(doorSection(output)).toContain("PASS  the status door answers 200");
    expect(doorSection(output)).toContain("PASS  tailscale serve publishes :8792 to the status door, on the tailnet alone");
    expect(calls).toContain("curl -sS -o /dev/null -w %{http_code} --max-time 10 http://127.0.0.1:8792/health");
  });

  it("fails, naming the door's address, where /health does not answer", () => {
    const { status, output } = check(setUp(), { FAKE_STATUS_DOOR_DOWN: "1" });

    expect(status).toBe(1);
    expect(doorSection(output)).toContain("FAIL  the status door, 127.0.0.1:8792, answered 000");
  });

  it.each([
    ["no Serve on :8792", "", "FAIL  tailscale serve does not publish :8792 (an upgrade or install-unraid.sh does, or: tailscale serve --bg --https=8792 http://127.0.0.1:8792)"],
    ["a Serve to another port", "https://unraid.example:8792 (tailnet only)\n|-- / proxy http://127.0.0.1:9999\n", "FAIL  tailscale serve publishes :8792, but not to the status door, http://127.0.0.1:8792"],
    ["the door on the Funnel", "https://unraid.example:8792 (Funnel on)\n|-- / proxy http://127.0.0.1:8792\n", "FAIL  :8792 is on the Funnel, so the status door, which has no login, is public: tailscale funnel --https=8792 off"],
  ])("fails clearly with %s", (_, serve, said) => {
    const { status, output } = check(setUp({ serve }));

    expect(status).toBe(1);
    expect(doorSection(output)).toContain(said);
  });

  it("fails a SERVE_PORT that is the Funnel's, never advising the Funnel be turned off", () => {
    const { status, output } = check(setUp({ conf: ["SERVE_PORT=10000"] }));

    expect(status).toBe(1);
    expect(doorSection(output)).toContain("FAIL  SERVE_PORT is 10000, the Funnel's port, which is the webhook door's and public: set another in agent-service.conf");
    expect(output).not.toContain("funnel --https=10000 off");
  });

  it("reads the ports agent-service.conf names", () => {
    const root = setUp({ conf: ["STATUS_PORT=8800", "SERVE_PORT=8443"], serve: "https://unraid.example:8443 (tailnet only)\n|-- / proxy http://127.0.0.1:8800\n" });
    const { status, output, calls } = check(root);

    expect(status).toBe(0);
    expect(doorSection(output)).toContain("PASS  tailscale serve publishes :8443 to the status door");
    expect(calls).toContain("curl -sS -o /dev/null -w %{http_code} --max-time 10 http://127.0.0.1:8800/health");
  });

  it('skips the door cleanly where agent-service.conf sets STATUS_PORT=""', () => {
    const root = setUp({ conf: ['STATUS_PORT=""'], serve: "" });
    fs.writeFileSync(path.join(root, "appdata", "service.env"), `${SERVICE_ENV.filter((line) => !line.startsWith("STATUS_PORT=")).join("\n")}\n`);
    const { status, output, calls } = check(root);

    expect(output).not.toContain("FAIL");
    expect(status).toBe(0);
    expect(doorSection(output)).toContain("INFO  off: STATUS_PORT is empty in agent-service.conf");
    expect(calls.filter((call) => call.includes("8792") || call.startsWith("tailscale serve"))).toEqual([]);
  });
});
