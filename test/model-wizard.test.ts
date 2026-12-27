import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendModel,
  configText,
  discover,
  endpoint,
  modelFields,
  saveCustom,
} from "../src/model-wizard";
import { catalog } from "../src/models";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "pia-wizard-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));
const token = "dummy-wizard-secret";
const down = "\x1b[B";
async function wizard(steps: [string, string][]) {
  const decoder = new TextDecoder();
  let all = "",
    current = "";
  const child = Bun.spawn([process.execPath, "--no-env-file", "src/cli.ts", "model", "add"], {
    env: {
      HOME: home,
      PIA_HOME: home,
      PI_OFFLINE: "1",
      TERM: "xterm-256color",
      PATH: process.env.PATH,
    },
    timeout: 7500,
    terminal: {
      cols: 120,
      rows: 36,
      data(term, bytes) {
        const text = decoder.decode(bytes, { stream: true });
        all += text;
        current += text;
        const step = steps[0];
        if (step && current.includes(step[0])) {
          steps.shift();
          current = "";
          term.write(step[1]);
        }
      },
    },
  });
  try {
    const code = await child.exited;
    expect(all).not.toContain(token);
    expect(steps.map((s) => s[0])).toEqual([]);
    expect(code).toBe(0);
    return all;
  } finally {
    child.terminal?.close();
  }
}
test("wizard discovers local chat models, masks the key, and stores it separately with Pi", async () => {
  let auth = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      auth =
        req.headers.get("authorization") === `Bearer ${token}` &&
        new URL(req.url).pathname === "/v1/models";
      return Response.json({
        data: [{ id: "org/large" }, { id: "org/large" }, { id: "unsafe\x1b[2J" }],
      });
    },
  });
  try {
    await wizard([
      ["接入方式", `${down + down}\r`],
      ["供应商 ID", "demo\r"],
      ["基础地址", `http://127.0.0.1:${server.port}/v1/\r`],
      ["接口协议", "\r"],
      ["API Key（", `${token}\r`],
      ["/models？", "\r"],
      ["搜索模型", "\t\r"],
      ["上下文长度", "65536\r"],
      ["共同支持", " \r"],
      ["保存以上配置", "\r"],
      ["新会话的默认", "y"],
    ]);
    expect(auth).toBe(true);
    const text = configText(home);
    expect(text).not.toContain(token);
    expect(JSON.parse(text).providers.demo.models).toEqual([
      { id: "org/large", input: ["text", "image"], contextWindow: 65536, reasoning: false },
    ]);
    expect(statSync(join(home, "models.json")).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, "settings.json")).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(home, "settings.json"), "utf8"))).toMatchObject({
      defaultProvider: "demo",
      defaultModel: "org/large",
    });
    expect((await catalog(home, "list", "demo/")).text).toContain("demo/org/large");
    await wizard([
      ["接入方式", `${down}${down}\r`],
      ["选择兼容接口", `${down}\r`],
      ["/models？", "n"],
      ["模型 ID（", "org/other\r"],
      ["上下文长度", "\r"],
      ["共同支持", "\r"],
      ["保存以上配置", "\r"],
      ["新会话的默认", "\r"],
    ]);
    expect(JSON.parse(configText(home)).providers.demo.models).toMatchObject([
      { id: "org/large", contextWindow: 65536 },
      { id: "org/other", contextWindow: 128000 },
    ]);
    expect(JSON.parse(readFileSync(join(home, "settings.json"), "utf8")).defaultModel).toBe(
      "org/large",
    );
  } finally {
    await server.stop(true);
  }
}, 12000);

test("Codex can cancel before authorization and API key login uses Pi without changing defaults", async () => {
  await wizard([
    ["接入方式", "\r"],
    ["搜索并选择供应商", "openai-codex\r"],
    ["Select OpenAI Codex login method", "\x03"],
  ]);
  expect(existsSync(join(home, "models.json"))).toBe(false);
  await wizard([
    ["接入方式", `${down}\r`],
    ["搜索并选择供应商", "anthropic\r"],
    ["Enter Anthropic API key", `${token}\r`],
    ["新会话的默认", "\r"],
  ]);
  const auth = JSON.parse(readFileSync(join(home, "auth.json"), "utf8"));
  expect(Object.keys(auth)).toEqual(["anthropic"]);
  expect(auth.anthropic.type).toBe("api_key");
  expect(existsSync(join(home, "settings.json"))).toBe(false);
}, 18000);

test("noninteractive model add reuses an existing provider without changing credentials or defaults", async () => {
  writeFileSync(
    join(home, "models.json"),
    `{ // keep
    "providers":{"demo":{"baseUrl":"https://example.invalid/v1","api":"openai-responses","apiKey":"$TEST_KEY","models":[{"id":"first","name":"old"}]}}}`,
  );
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "src/cli.ts",
      "model",
      "add",
      "demo/org/new",
      '{"reasoning":true,"maxTokens":8192}',
    ],
    { env: { HOME: home, PIA_HOME: home, PI_OFFLINE: "1", PATH: process.env.PATH } },
  );
  expect(await child.exited).toBe(0);
  expect(await new Response(child.stdout).text()).not.toContain("TEST_KEY");
  expect((await appendModel(home, "demo/plain")).ok).toBe(true);
  const saved = configText(home);
  for (const part of ["// keep", "$TEST_KEY", "old", "org/new", "8192", "plain"])
    expect(saved).toContain(part);
  expect((await appendModel(home, "demo/plain")).ok).toBe(false);
  expect((await appendModel(home, "missing/new")).ok).toBe(false);
  expect((await appendModel(home, "demo/other", '{"apiKey":"dummy"}')).ok).toBe(false);
  expect(configText(home)).toBe(saved);
  expect(existsSync(join(home, "auth.json"))).toBe(false);
  expect(existsSync(join(home, "settings.json"))).toBe(false);
});

test("appending models preserves comments and metadata, rejects duplicates and stale writes", async () => {
  const original = `{\n // keep\n "providers":{"demo":{"baseUrl":"https://example.invalid/v1","api":"openai-responses","apiKey":"$TEST_KEY","models":[{"id":"a","name":"keep"}]}}}`;
  writeFileSync(join(home, "models.json"), original, { mode: 0o600 });
  const entry = { id: "b", contextWindow: 8192, input: ["text"], reasoning: false };
  await saveCustom(home, original, "demo", undefined, [entry]);
  const saved = configText(home);
  expect(saved).toContain("// keep");
  expect(saved).toContain("$TEST_KEY");
  expect(saved).toContain('"keep"');
  await expect(saveCustom(home, saved, "demo", undefined, [entry])).rejects.toThrow("重复");
  await expect(
    saveCustom(home, original, "demo", undefined, [{ ...entry, id: "c" }]),
  ).rejects.toThrow("修改");
  expect(configText(home)).toBe(saved);
});

test("model CLI only exposes explicit safe fields and merges thinking levels", () => {
  const file = join(home, "models.json");
  const cli = (...args: string[]) => {
    const p = Bun.spawnSync([process.execPath, "--no-env-file", "src/cli.ts", "model", ...args], {
      env: { HOME: home, PIA_HOME: home, PI_OFFLINE: "1", PATH: process.env.PATH },
    });
    const output = p.stdout.toString() + p.stderr.toString();
    expect(output).not.toMatch(/dummy-wizard-secret|example\.invalid|Authorization/);
    expect(p.success).toBe(true);
    return output;
  };
  writeFileSync(
    file,
    `{
    // keep provider
    "providers":{"demo":{"baseUrl":"https://example.invalid/v1","api":"openai-completions",
    "apiKey":"${token}","models":[{"id":"org/a","reasoning":true,
    "headers":{"Authorization":"${token}"},
    "thinkingLevelMap":{"minimal":"low","max":null}},{"id":"b","reasoning":false}]}}}`,
  );
  cli("set", "demo/org/a", "thinkingLevelMap", '{"medium":"high","minimal":"minimal"}');
  expect(JSON.parse(cli("inspect", "demo/org/a"))).toEqual({
    model: "demo/org/a",
    reasoning: true,
    thinkingLevelMap: { minimal: "minimal", medium: "high", max: null },
  });
  const saved = configText(home);
  expect(saved).toContain("// keep provider");
  expect(saved.split(token)).toHaveLength(3);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(existsSync(join(home, "auth.json"))).toBe(false);
  expect(JSON.parse(cli("inspect", "demo/b"))).toEqual({ model: "demo/b", reasoning: false });
});

test("model updates validate each field and leave protected settings untouched", async () => {
  const file = join(home, "models.json");
  const id = "demo/a";
  writeFileSync(
    file,
    `{"providers":{"demo":{"api":"openai-completions","baseUrl":"https://example.invalid/v1","apiKey":"${token}","models":[{"id":"a"}]}}}`,
  );
  const values = {
    contextWindow: 128000,
    maxTokens: 8192,
    reasoning: true,
    input: ["text", "image"],
    thinkingLevelMap: { medium: "high" },
  };
  for (const [field, value] of Object.entries(values))
    expect((await modelFields(home, id, [field, JSON.stringify(value)])).ok).toBe(true);
  expect(JSON.parse((await modelFields(home, id)).text)).toEqual({ model: id, ...values });
  const saved = configText(home);
  for (const change of [
    ["apiKey", `"${token}"`],
    ["baseUrl", '"https://example.invalid"'],
    ["headers", "{}"],
    ["thinkingLevelMap.medium", '"high"'],
    ["__proto__", "{}"],
    ["input", '["text","audio"]'],
    ["reasoning", "1"],
    ["maxTokens", "0"],
    ["contextWindow", "1.5"],
    ["thinkingLevelMap", '{"unknown":"low"}'],
    ["thinkingLevelMap", '{"high":{"apiKey":"secret"}}'],
    ["thinkingLevelMap", "{}"],
    ["thinkingLevelMap", token],
  ] satisfies [string, string][]) {
    const result = await modelFields(home, id, change);
    expect(result.ok).toBe(false);
    expect(result.text).not.toContain(token);
  }
  expect((await modelFields(home, "demo/missing", ["reasoning", "true"])).ok).toBe(false);
  expect(configText(home)).toBe(saved);
  const broken = saved.replace('"a"', `"a","maxTokens":-1,"headers":{"bad":42}`);
  writeFileSync(file, broken);
  expect((await modelFields(home, id, ["reasoning", "false"])).ok).toBe(false);
  expect(configText(home)).toBe(broken);
});

test("discovery refuses unsafe URLs and redirects without forwarding credentials", async () => {
  for (const url of [
    "http://example.invalid/v1",
    "file:///tmp/test",
    "https://key@example.invalid",
    "https://example.invalid/?key=x",
  ])
    expect(() => endpoint(url)).toThrow();
  let calls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      calls++;
      return new Response(null, { status: 302, headers: { location: "/other" } });
    },
  });
  try {
    await expect(discover(server.url.href, token, new AbortController().signal)).rejects.toThrow();
    expect(calls).toBe(1);
  } finally {
    await server.stop(true);
  }
});
