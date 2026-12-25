import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "pia-complete-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function run(cmd: string[]) {
  const proc = Bun.spawnSync(cmd, {
    env: { HOME: home, PIA_HOME: home, PI_OFFLINE: "1", PATH: `${home}:${process.env.PATH}` },
    timeout: 5000,
  });
  if (!proc.success) throw Error(proc.stderr.toString() || "command failed");
  return proc.stdout.toString().trim();
}
const cli = (...args: string[]) => run([process.execPath, "--no-env-file", "src/cli.ts", ...args]);

test("dynamic candidates are local, filtered, and don't initialize an empty home", () => {
  expect(cli("__complete", "models")).toBe("");
  for (const file of ["models-store.json", "auth.json", "mcp.json"])
    expect(existsSync(join(home, file))).toBe(false);
  writeFileSync(
    join(home, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        docs: { url: "https://example.invalid/private", enabled: false },
        search: { command: "never-run", headers: { token: "secret" } },
      },
    }),
  );
  expect(cli("__complete", "enable")).toBe("docs\nagent-browser\nexa\ntavily\nbrave");
  expect(cli("__complete", "disable")).toBe("search");
  expect(cli("__complete", "remove")).toBe("docs\nsearch");
  writeFileSync(
    join(home, "models.json"),
    JSON.stringify({
      providers: {
        demo: {
          api: "openai-completions",
          apiKey: "secret",
          baseUrl: "http://127.0.0.1:1/v1",
          models: [{ id: "org/v2" }, { id: "$(bad)" }],
        },
      },
    }),
  );
  expect(cli("__complete", "models")).toBe("demo/org/v2");
  expect(cli("__complete", "custom-models")).toBe("demo/org/v2");
});

for (const shell of ["bash", "zsh", "fish"]) {
  test.skipIf(!Bun.which(shell))(
    `${shell} loads generated completions and dispatches only dynamic slots`,
    () => {
      const script = join(home, shell === "zsh" ? "_pia" : "completion");
      writeFileSync(script, `${cli("completion", shell)}\n`);
      const trace = join(home, "calls");
      writeFileSync(
        join(home, "pia"),
        `#!/bin/sh
echo "$*" >> "$HOME/calls"
echo example/org/large
`,
        { mode: 0o700 },
      );
      const output =
        shell === "bash"
          ? run([
              "bash",
              "--norc",
              "-c",
              `
source "$HOME/completion"
check() {
  COMP_WORDS=(pia "$@")
  COMP_CWORD=$#
  _pia
  printf '%s\\n' "\${COMPREPLY[@]}"
}
check m
check channel qq l
check logs --utc --si
check model use --channel q
check model set example/org/large thi
check model use e
`,
            ])
          : shell === "zsh"
            ? run([
                "zsh",
                "-f",
                "-c",
                `
fpath=("$HOME" $fpath)
autoload -Uz _pia
compadd() { shift; print -l -- "$@"; }
check() {
  words=(pia "$@")
  CURRENT=$#words PREFIX=$words[-1]
  _pia
}
check m
check channel qq l
check logs --utc --si
check model use --channel q
check model set example/org/large thi
check model use e
`,
              ])
            : run([
                "fish",
                "--no-config",
                "-c",
                `
source "$HOME/completion"
complete -C 'pia m'
complete -C 'pia channel qq l'
complete -C 'pia logs --utc --si'
complete -C 'pia model use --channel q'
complete -C 'pia model set example/org/large thi'
complete -C 'pia model use e'
`,
              ]);
      for (const word of [
        "model",
        "mcp",
        "mcp-tools",
        "login",
        "qq",
        "--since",
        "thinkingLevelMap",
        "example/org/large",
      ])
        expect(output.split("\n")).toContain(word);
      expect(readFileSync(trace, "utf8")).toBe("__complete models\n");
    },
  );
}
