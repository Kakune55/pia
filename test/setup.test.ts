import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { parse } from "jsonc-parser";
import type { Update } from "../src/channel";
import { loadEnv } from "../src/env";
import { credentialPath } from "../src/guard";
import { Inbox } from "../src/inbox";
import { enterLayout } from "../src/layout";
import { paths } from "../src/paths";
import { readSettings, setProxy } from "../src/settings";
import { telegramFile, waitForPair } from "../src/telegram";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "pia-setup-"));
  writeFileSync(join(home, "rg"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  writeFileSync(join(home, "uv"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));
function env() {
  return {
    HOME: home,
    PIA_HOME: home,
    PI_OFFLINE: "1",
    TERM: "xterm-256color",
    PATH: home,
  };
}
test("debounce CLI reads, validates and resets without losing unrelated settings", () => {
  const run = (...args: string[]) =>
    Bun.spawnSync([process.execPath, "--no-env-file", "src/cli.ts", "debounce", ...args], {
      env: env(),
    });
  const file = join(home, "settings.json");
  writeFileSync(
    file,
    '{\n// keep\n"defaultModel":"demo",\n"pia":{"attachments":{"maxSendMiB":25},"checkForUpdates":false},\n}',
  );
  expect(run().stdout.toString()).toContain("末条消息后等 5 秒");
  expect(run("12").stdout.toString()).toContain("12 秒");
  expect(run("1.5").success).toBe(true);
  const text = readFileSync(file, "utf8");
  expect(parse(text, [], { allowTrailingComma: true }).pia).toEqual({
    attachments: { maxSendMiB: 25 },
    checkForUpdates: false,
    messageDebounce: 1.5,
  });
  expect(text).toContain("// keep");
  expect(text).toContain("demo");
  expect(run("61").success).toBe(false);
  expect(run("5", "8").success).toBe(false);
  expect(readFileSync(file, "utf8")).toBe(text);
  expect(run("reset").success).toBe(true);
  expect(readFileSync(file, "utf8")).not.toContain("messageDebounce");
  expect(run().stdout.toString()).toContain("末条消息后等 5 秒");
  writeFileSync(file, '{"messageDebounce":{"seconds":12},"pia":{"messageDebounce":0}}');
  expect(run().stdout.toString()).toContain("不等待");
  expect(run("reset").success).toBe(true);
  expect(run().stdout.toString()).toContain("末条消息后等 5 秒");
  writeFileSync(file, "{}");
  expect(run("3").success).toBe(true);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ pia: { messageDebounce: 3 } });
  writeFileSync(file, '{"pia":false}');
  expect(run("3").success).toBe(false);
  expect(readFileSync(file, "utf8")).toBe('{"pia":false}');
}, 15000);
test("pia.env is optional, private, literal and loaded before CLI model discovery", () => {
  const file = join(home, "pia.env");
  const vars: NodeJS.ProcessEnv = { KEEP: "", EXISTING: "shell" };
  loadEnv(home, vars);
  writeFileSync(
    file,
    `KEEP=other\nEXISTING=file\nPIA_HOME=/wrong\nPIA_VERSION=v9.9.9\nNOTE="hello # $KEEP"\nOPENAI_API_KEY=fake-secret\n`,
    { mode: 0o600 },
  );
  loadEnv(home, vars);
  expect(vars).toEqual({
    KEEP: "",
    EXISTING: "shell",
    NOTE: "hello # $KEEP",
    OPENAI_API_KEY: "fake-secret",
  });
  expect(credentialPath(home, file)).toBe(true);
  expect(credentialPath(home, `${file}.test.tmp`)).toBe(true);
  const run = () =>
    Bun.spawnSync([process.execPath, "--no-env-file", "src/cli.ts", "model", "list"], {
      env: env(),
    });
  const result = run();
  expect(result.success).toBe(true);
  expect(result.stdout.toString()).toContain("openai/");
  expect(result.stdout.toString()).not.toContain("fake-secret");
  chmodSync(file, 0o644);
  const rejected = run();
  expect(rejected.success).toBe(false);
  expect(rejected.stderr.toString()).toContain("600");
  expect(rejected.stderr.toString()).not.toContain("fake-secret");
  rmSync(file);
  symlinkSync(join(home, "rg"), file);
  expect(() => loadEnv(home, vars)).toThrow("pia.env");
});
test("logs scopes journal queries to pia and preserves time bounds as individual arguments", () => {
  const run = (args: string[], scope = "system") =>
    Bun.spawnSync([process.execPath, "--no-env-file", "src/cli.ts", "logs", ...args], {
      env: { ...env(), PIA_SERVICE_SCOPE: scope, TZ: "Asia/Shanghai" },
    });
  expect(run(["--help"]).stdout.toString()).toContain("--since");
  expect(run([]).stderr.toString()).toContain("journalctl");
  writeFileSync(
    join(home, "journalctl"),
    `#!/bin/sh
printf '%s\\n' "$TZ" "$@"
`,
    { mode: 0o700 },
  );
  const fixed = ["-u", "pia", "--no-pager", "--output=short-iso", "-g", "^pia: ", "-n"];
  const lines = (args: string[], scope?: string) => {
    const result = run(args, scope);
    expect(result.success).toBe(true);
    return result.stdout.toString().trimEnd().split("\n");
  };
  expect(lines([])).toEqual(["Asia/Shanghai", ...fixed, "80"]);
  expect(lines(["-f"], "user")).toEqual(["Asia/Shanghai", "--user", ...fixed, "80", "-f"]);
  expect(lines(["--since", "-10min", "-n", "200"])).toEqual([
    "Asia/Shanghai",
    ...fixed,
    "200",
    "--since=-10min",
  ]);
  expect(
    lines([
      "--utc",
      "--since",
      "2026-12-25 01:39:48",
      "--until=2026-12-25 01:40:01",
      "--lines=all",
    ]),
  ).toEqual([
    "UTC",
    ...fixed,
    "all",
    "--since=2026-12-25 01:39:48",
    "--until=2026-12-25 01:40:01",
    "--utc",
  ]);
  for (const args of [
    ["-n", "-1"],
    ["--since"],
    ["--until", ""],
    ["--since=--unit=other"],
    ["-u", "other"],
    ["--follow", "--until", "today"],
    ["other"],
  ]) {
    const result = run(args);
    expect(result.success).toBe(false);
    expect(result.stdout.toString()).toBe("");
  }
  writeFileSync(join(home, "pia.env"), "PRIVATE=fake-secret");
  chmodSync(join(home, "pia.env"), 0o644);
  const result = run(["--lines", "0", "--follow"]);
  expect(result.success).toBe(true);
  expect(result.stderr.toString()).toContain("600");
  expect(result.stderr.toString()).not.toContain("fake-secret");
}, 15000);

test("proxy edits preserve JSONC and refuse to overwrite a concurrent settings change", () => {
  const file = join(home, "settings.json");
  writeFileSync(file, '{\n// keep\n"pia":{"messageDebounce":2},\n}');
  const initial = readSettings(home);
  setProxy(initial, "http://127.0.0.1:1234");
  expect(() => setProxy(initial, "http://127.0.0.1:9876")).toThrow("配置已变化");
  const current = readSettings(home);
  expect(current.settings.httpProxy).toBe("http://127.0.0.1:1234");
  expect(current.raw).toContain("// keep");
  expect(current.pia.messageDebounce).toBe(2);
});

async function dialog(
  steps: [string, string][],
  command = "src/cli.ts",
  args = ["setup"],
  exitCode = 0,
) {
  const decoder = new TextDecoder();
  let all = "",
    current = "";
  const preload = join(home, "mock.ts");
  const proc = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      ...(existsSync(preload) ? ["--preload", preload] : []),
      command,
      ...args,
    ],
    {
      env: { ...env(), PIA_HOME: command === "src/cli.ts" ? home : undefined },
      timeout: 7500,
      terminal: {
        cols: 125,
        rows: 38,
        data(term, bytes) {
          const text = decoder.decode(bytes, { stream: true });
          all += text;
          current += text;
          const code = all.match(/\/start ([a-f0-9]{24})/);
          if (code && existsSync(preload))
            writeFileSync(join(home, "challenge"), code[1] as string);
          const step = steps[0];
          if (step && current.includes(step[0])) {
            steps.shift();
            current = "";
            term.write(step[1]);
          }
        },
      },
    },
  );
  try {
    const code = await proc.exited;
    expect(all).not.toContain("fake-secret");
    expect(steps.map((s) => s[0])).toEqual([]);
    expect(code).toBe(exitCode);
    return all;
  } finally {
    proc.terminal?.close();
  }
}
test("terminal model menus search display names, route Worker and thinking changes and cancel safely", async () => {
  const run = (args: string[], steps: [string, string][]) => dialog(steps, "src/cli.ts", args);
  writeFileSync(
    join(home, "models.json"),
    JSON.stringify({
      providers: {
        fixture: {
          api: "openai-completions",
          apiKey: "fake-secret",
          baseUrl: "http://model.invalid/v1",
          models: [{ id: "a" }, { id: "org/b", name: "Banana" }],
        },
      },
    }),
  );
  await run(
    ["model"],
    [
      ["模型管理", "\r"],
      ["输入关键词搜索", "Banana\r"],
    ],
  );
  const settings = () => JSON.parse(readFileSync(join(home, "settings.json"), "utf8"));
  expect(settings().defaultModel).toBe("org/b");
  await run(["model", "default"], [["输入关键词搜索", "\x1b"]]);
  expect(settings().defaultModel).toBe("org/b");
  const commands: string[] = [];
  await run(
    ["mcp"],
    [
      ["联网搜索 ·", "\r"],
      ["EXA_API_KEY", "\r"],
      ["启用 MCP", " \r"],
    ],
  );
  const servers = ["wechat", "qq"].map((name) => {
    return Bun.serve({
      unix: join(home, "run", `${name}.sock`),
      async fetch(req) {
        const command = await req.text();
        commands.push(`${name}:${command}`);
        return Response.json({
          ok: true,
          text: "测试渠道",
          levels: ["low", "high"],
          current: "low",
        });
      },
    });
  });
  try {
    await run(
      ["model", "use", "--role", "worker"],
      [
        ["选择要调整的渠道", "\x1b[B\r"],
        ["输入关键词搜索", "Banana\r"],
      ],
    );
    await run(
      ["model"],
      [
        ["模型管理", "\x1b[B\x1b[B\r"],
        ["选择要调整的渠道", "\r"],
        ["输入关键词搜索", "Banana\r"],
      ],
    );
    await run(
      ["model"],
      [
        ["模型管理", "\x1b[B\x1b[B\x1b[B\r"],
        ["选择要调整的渠道", "\r"],
        ["选择思考等级", "\x1b[B\r"],
      ],
    );
    expect(commands).toEqual([
      "qq:/model status",
      "qq:/model worker fixture/org/b",
      "wechat:/model status",
      "wechat:/model wake fixture/org/b",
      "wechat:/thinking",
      "wechat:/thinking high",
    ]);
    await run(["channel", "qq"], [["选择操作", "\x1b"]]);
    expect(
      JSON.parse(readFileSync(join(home, "mcp.json"), "utf8")).mcpServers.context7.enabled,
    ).toBe(true);
  } finally {
    for (const server of servers) server.stop(true);
  }
}, 30000);
test("serve resumes three independent sessions, keeps events on Telegram and shuts down cleanly", () => {
  enterLayout(home).close();
  const files = paths(home);
  writeFileSync(
    files.account("qq"),
    JSON.stringify({ appId: "123", appSecret: "fake-secret", userOpenid: "owner" }),
    { mode: 0o600 },
  );
  writeFileSync(
    files.account("wechat"),
    JSON.stringify({
      bot: "bot",
      owner: "owner",
      token: "fake-secret",
      base: "https://ilinkai.weixin.qq.com",
    }),
    { mode: 0o600 },
  );
  mkdirSync(join(home, "extensions"));
  writeFileSync(
    join(home, "extensions/faux.ts"),
    "export default pi => pi.registerProvider(globalThis.testProvider)",
  );
  writeFileSync(
    join(home, "settings.json"),
    JSON.stringify({ defaultProvider: "faux", defaultModel: "faux-1" }),
  );
  const sessions = Object.entries({ Telegram: "telegram-42-72", 微信: "wechat", QQ: "qq" }).map(
    ([label, dir]) => {
      const manager = SessionManager.create(join(home, "workspace"), join(home, "sessions", dir));
      manager.appendMessage(fauxAssistantMessage("earlier"));
      return `${label} 主会话 ${manager.getSessionId()}`;
    },
  );
  const result = Bun.spawnSync([process.execPath, "--no-env-file", "test/fixtures/channels.ts"], {
    env: {
      ...env(),
      PIA_NO_MCP: "1",
      PIA_EVENT_PORT: "0",
      PIA_TELEGRAM_TOKEN: "42:fake-secret",
      PIA_TELEGRAM_OWNER: "72",
      PIA_TELEGRAM_OFFSET: "101",
    },
    timeout: 10000,
  });
  expect(result.stderr.toString()).not.toContain("fake-secret");
  expect(result.exitCode).toBe(0);
  const text = result.stdout.toString();
  expect(text).not.toContain("fake-secret");
  for (const session of sessions) expect(text).toContain(session);
  for (const name of ["telegram", "wechat", "qq"] as const) {
    const db = new Database(files.database(name, 42), { readonly: true });
    try {
      expect(db.query("SELECT owner,offset FROM channel").get()).toEqual(
        name === "telegram" ? { owner: 72, offset: 101 } : { owner: 1, offset: 0 },
      );
      expect(!!db.query("SELECT 1 FROM sqlite_schema WHERE name='event_rules'").get()).toBe(
        name === "telegram",
      );
    } finally {
      db.close();
    }
  }
}, 15000);

test("channel CLI pauses without logging in and unbind archives only the selected channel offline", async () => {
  const run = (...args: string[]) =>
    Bun.spawnSync([process.execPath, "--no-env-file", "src/cli.ts", ...args], {
      env: env(),
      timeout: 4000,
    });
  expect(run("migrate").success).toBe(true);
  const root = join(home, "channels/qq");
  const account = join(root, "qq.json");
  writeFileSync(account, "invalid-for-network", { mode: 0o600 });
  const db = new Inbox(join(root, "qq.sqlite"), 1, "qq", 0, home);
  db.notify("old reply");
  db.close();
  await Bun.write(join(home, "sessions/qq/test.jsonl"), "private");
  await Bun.write(join(home, "sessions/wechat/test.jsonl"), "other");
  expect(run("channel", "qq", "disable").success).toBe(true);
  expect(run("channel", "list").stdout.toString()).toContain("QQ · 已暂停");
  expect(run("serve").success).toBe(true);
  expect(run("channel", "qq", "enable").success).toBe(true);
  expect(run("channel", "list").stdout.toString()).toContain("QQ · 已启用");
  const unbind = (answer: string) =>
    dialog([["确认解除 QQ 绑定", answer]], "src/cli.ts", ["channel", "qq", "unbind"]);
  await unbind("n");
  expect(existsSync(account)).toBe(true);
  const lock = enterLayout(home);
  try {
    await dialog(
      [
        ["选择操作", "\x1b[B\x1b[B\r"],
        ["确认解除 QQ 绑定", "y"],
        ["请先停止 pia 服务", "\x1b"],
      ],
      "src/cli.ts",
      ["channel", "qq"],
    );
    expect(existsSync(account)).toBe(true);
  } finally {
    lock.close();
  }
  await unbind("y");
  expect(existsSync(account)).toBe(false);
  expect(existsSync(join(root, "qq.sqlite"))).toBe(false);
  expect(existsSync(join(home, "sessions/qq"))).toBe(false);
  expect(existsSync(join(home, "sessions/wechat/test.jsonl"))).toBe(true);
  const archives = join(home, "channels/archive");
  const dest = join(archives, readdirSync(archives)[0] ?? "");
  expect(readFileSync(join(dest, "session-qq/test.jsonl"), "utf8")).toBe("private");
  expect(existsSync(join(dest, "qq.sqlite"))).toBe(true);
  expect(existsSync(join(dest, "qq.json"))).toBe(false);
  expect(readdirSync(join(home, "backups"))).toHaveLength(1);
}, 20000);
test("setup manages shared mail and returns to the dashboard after cancellation", async () => {
  const file = join(home, "mail.json");
  writeFileSync(
    file,
    JSON.stringify({
      address: "demo@example.invalid",
      user: "demo",
      password: "fake-secret",
      imap: { host: "example.invalid", port: 993 },
    }),
    { mode: 0o600 },
  );
  const mail = "\x1b[B\x1b[B\r";
  const text = await dialog([
    ["共享邮箱 · 只读", mail],
    ["共享邮箱 · 选择操作", "\r"],
    ["检测到已有配置", "\r"],
    ["共享邮箱 · 选择操作", "\x1b[B\x1b[B\r"],
    ["邮箱地址", "\r"],
    ["IMAP 服务器", "\r"],
    ["IMAP 端口", "\r"],
    ["启用 SMTP 发送", "\r"],
    ["登录用户名", "\r"],
    ["密码或应用授权码", "\x1b"],
    ["检测到已有配置", "\r"],
    ["共享邮箱 · 选择操作", "\x1b[B\x1b[B\x1b[B\r"],
    ["删除本地邮箱配置", "y"],
    ["共享邮箱 · 未配置", "\r"],
    ["邮箱地址", "\x1b"],
    ["检测到已有配置", "\x1b"],
  ]);
  expect(text).toContain("demo@example.invalid");
  expect(text).toContain("重启 pia serve");
  expect(text).not.toContain("fake-secret");
  expect(existsSync(file)).toBe(false);
}, 12000);
test("setup pauses Wake and retains the selected row when returning", async () => {
  writeFileSync(join(home, "settings.json"), "{}");
  await dialog([
    ["检测到已有配置", `${"\x1b[B".repeat(6)}\r`],
    ["允许所有渠道自主唤醒", "n"],
    ["自主唤醒 · 已暂停", "\r"],
    ["允许所有渠道自主唤醒", "\x1b"],
    ["检测到已有配置", "\x1b"],
  ]);
  expect(JSON.parse(readFileSync(join(home, "settings.json"), "utf8")).pia.wake).toBe(false);
});
test("setup dashboard refreshes after changing debounce and pausing a channel", async () => {
  enterLayout(home).close();
  await Bun.write(join(home, "channels/qq/qq.json"), "{}");
  const down = "\x1b[B";
  const text = await dialog([
    ["检测到已有配置", `${down.repeat(5)}\r`],
    ["连续消息等待秒数", "\x7f2\r"],
    ["消息防抖 · 2 秒", `${"\x1b[A".repeat(4)}\r`],
    ["选择渠道", `${down.repeat(2)}\r`],
    ["QQ · 选择操作", `${down}\r`],
    ["选择操作 · 已暂停", "\x1b"],
    ["选择渠道", "\x1b"],
    ["检测到已有配置", "\x1b"],
  ]);
  expect(text).toContain("重启服务生效");
  expect(JSON.parse(readFileSync(join(home, "settings.json"), "utf8")).pia).toEqual({
    messageDebounce: 2,
    disabledChannels: ["qq"],
  });
}, 12000);
test("interactive cleanup confirms deletion and archives personal files before removal", async () => {
  const init = Bun.spawnSync([process.execPath, "--no-env-file", "src/cli.ts", "migrate"], {
    env: env(),
  });
  expect(init.success).toBe(true);
  const file = join(home, "workspace/exports/test.txt");
  await Bun.write(file, "old");
  const { utimesSync, readdirSync } = await import("node:fs");
  utimesSync(file, 1, 1);
  const run = (answer: string) =>
    dialog(
      [
        ["选择清理范围", " \r"],
        ["确认删除 1 个文件", answer],
      ],
      "src/cli.ts",
      ["clean"],
    );
  await run("n");
  expect(existsSync(file)).toBe(true);
  await run("y");
  expect(existsSync(file)).toBe(false);
  const dir = join(home, "backups");
  const [archive] = readdirSync(dir);
  expect(archive).toEndWith(".tar.gz");
  expect(
    Bun.spawnSync([
      "/usr/bin/tar",
      "xOf",
      join(dir, archive ?? ""),
      "./workspace/exports/test.txt",
    ]).stdout.toString(),
  ).toBe("old");
}, 18000);
test("Escape walks back through first setup and nested menus without saving secrets", async () => {
  await dialog([
    ["网络代理（可选）", "\r"],
    ["现在配置模型", "n"],
    ["添加聊天渠道", "\r"],
    ["联网搜索 ·", "\x1b"],
    ["添加聊天渠道", " \r"],
    ["BotFather", "\x1b"],
    ["添加聊天渠道", "\x1b"],
    ["现在配置模型", "y"],
    ["接入方式", "\x1b[B\r"],
    ["搜索并选择供应商", "\x1b"],
    ["接入方式", "\x1b"],
    ["现在配置模型", "\x1b"],
    ["网络代理（可选）", "\x1b"],
    ["检测到已有配置", "\x1b[B\x1b[B\x1b[B\r"],
    ["联网搜索 · 空格多选", "\x1b"],
    ["检测到已有配置", "\x1b"],
  ]);
  expect(existsSync(join(home, "telegram.env"))).toBe(false);
});

test("setup proxy reaches Pi model requests and can be cleared without losing settings", async () => {
  const requests: string[] = [];
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      requests.push(req.url);
      return new Response(
        `data: ${JSON.stringify({ id: "mock", object: "chat.completion.chunk", created: 1, model: "demo", choices: [{ index: 0, delta: { role: "assistant", content: "proxied" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        { headers: { "Content-Type": "text/event-stream" } },
      );
    },
  });
  const file = join(home, "settings.json");
  writeFileSync(
    file,
    JSON.stringify({ theme: "dark", defaultProvider: "fixture", defaultModel: "demo" }),
  );
  try {
    await dialog([
      ["检测到已有配置", `${"\x1b[B".repeat(7)}\r`],
      ["网络代理（可选）", `${proxy.url.origin}\r`],
      ["检测到已有配置", "\x1b"],
    ]);
    expect(JSON.parse(readFileSync(file, "utf8")).httpProxy).toBe(proxy.url.origin);
    writeFileSync(
      join(home, "models.json"),
      JSON.stringify({
        providers: {
          fixture: {
            api: "openai-completions",
            apiKey: "fictional",
            baseUrl: "http://model.invalid/v1",
            models: [{ id: "demo" }],
          },
        },
      }),
    );
    const proc = Bun.spawn([process.execPath, "--no-env-file", "src/cli.ts", "-p", "test"], {
      env: { ...env(), PIA_NO_MCP: "1", http_proxy: "http://127.0.0.1:1" },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 6000,
    });
    expect(await new Response(proc.stdout).text()).toContain("proxied");
    expect(await proc.exited).toBe(0);
    expect(requests).toContain("http://model.invalid/v1/chat/completions");
    const log = readFileSync(join(home, "state/usage-cli.jsonl"), "utf8");
    expect(log).toContain("fixture");
    expect(log).not.toContain("proxied");
    await dialog([
      ["检测到已有配置", `${"\x1b[B".repeat(7)}\r`],
      ["网络代理（可选）", "off\r"],
      ["检测到已有配置", "\x1b"],
    ]);
    const settings = JSON.parse(readFileSync(file, "utf8"));
    expect(settings.httpProxy).toBeUndefined();
    expect(settings.theme).toBe("dark");
  } finally {
    proxy.stop(true);
  }
}, 12000);

test("Ctrl+C exits setup directly", async () => {
  const text = await dialog([
    ["网络代理（可选）", "\r"],
    ["现在配置模型", "n"],
    ["添加聊天渠道", "\x03"],
  ]);
  expect(text).not.toContain("检测到已有配置");
});

test("installer distinguishes cancellation from a ready setup and skips configured models", async () => {
  await dialog([["网络代理（可选）", "\x03"]], "src/cli.ts", ["setup", "--install"], 2);
  writeFileSync(join(home, "pia.env"), "OPENAI_API_KEY=fake-secret\n", { mode: 0o600 });
  writeFileSync(join(home, "channels/qq/qq.json"), "{}", { mode: 0o600 });
  const text = await dialog(
    [
      ["检测到已有配置", "\r"],
      ["网络代理（可选）", "\r"],
      ["添加聊天渠道", "\r"],
      ["联网搜索 ·", " \r"],
      ["启用 MCP", "\r"],
    ],
    "src/cli.ts",
    ["setup", "--install"],
  );
  expect(text).not.toContain("现在配置模型");
  expect(text).toContain("配置完成。");
}, 15000);

test("managed setup offers restart after proxy edits and checks the live process after consent", async () => {
  const data = join(home, ".pia");
  enterLayout(data).close();
  writeFileSync(join(data, "pia.env"), "OPENAI_API_KEY=fake-secret\n", { mode: 0o600 });
  writeFileSync(join(data, "channels/qq/qq.json"), "{}", { mode: 0o600 });
  writeFileSync(
    join(home, "mock.ts"),
    `
    process.env.PIA_HOME = process.env.HOME + "/.pia";
    process.env.PIA_SERVICE_SCOPE = "user";
  `,
  );
  writeFileSync(
    join(home, "systemctl"),
    `#!/bin/sh
test "$1" = --user || exit 1
case "$2" in
  show) if test -e "$HOME/restarted"; then echo 1235; else echo 1234; fi ;;
  try-restart) echo "$*" > "$HOME/restarted" ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 },
  );
  mkdirSync(join(data, "run"), { recursive: true, mode: 0o700 });
  const requests: string[] = [];
  let busy = true;
  const server = Bun.serve({
    unix: paths(data).socket("qq"),
    async fetch(req) {
      requests.push(new URL(req.url).pathname);
      if (req.method === "POST" && (await req.text()) === "/reload")
        return Response.json({ ok: true, text: "已重载测试会话" });
      return Response.json({ pid: 1234, blocked: busy ? "其他渠道有任务" : null });
    },
  });
  const menu = "检测到已有配置";
  const select = (n: number) => `${"\x1b[B".repeat(n)}\r`;
  try {
    writeFileSync(join(data, "mail.json"), "{}", { mode: 0o600 });
    const removed = await dialog(
      [
        ["删除本地邮箱配置", "y"],
        ["现在重启 pia 服务", "n"],
      ],
      "src/cli.ts",
      ["mail", "remove"],
    );
    expect(removed).toContain("systemctl --user restart pia");
    expect(existsSync(join(data, "mail.json"))).toBe(false);
    expect(requests).toEqual([]);
    const output = await dialog([
      [menu, select(7)],
      ["网络代理（可选）", "http://localhost:7890\r"],
      ["现在重启 pia 服务", "n"],
      [menu, "\r"],
      ["网络代理（可选）", "\r"],
      [menu, select(2)],
      ["后台服务运行中", select(1)],
      ["现在重启 pia 服务", "y"],
      [menu, "\x1b"],
    ]);
    expect(output).toContain("其他渠道有任务");
    expect(requests).toEqual(["/restart-check"]);
    expect(existsSync(join(home, "restarted"))).toBe(false);
    busy = false;
    const reload = await dialog([
      [menu, select(4)],
      ["启用 MCP", " \r"],
      ["现在重载各渠道会话", "y"],
      [menu, "\x1b[A\r"],
      ["联网搜索 ·", "\r"],
      ["EXA_API_KEY", "sample-key\r"],
      ["现在重启 pia 服务", "n"],
      [menu, "\x1b[A\x1b[A\r"],
      ["选择渠道", select(2)],
      ["QQ · 选择操作", select(1)],
      ["QQ · 选择操作", "\x1b"],
      ["选择渠道", "\x1b"],
      ["现在停止 pia 后台服务", "n"],
      [menu, "\x1b"],
    ]);
    expect(reload).toContain("已重载测试会话");
    expect(requests).toEqual(["/restart-check", "/model"]);
    expect(existsSync(join(home, "restarted"))).toBe(false);
    const result = await dialog([
      [menu, select(1)],
      ["选择渠道", select(2)],
      ["QQ · 选择操作", select(1)],
      ["QQ · 选择操作", "\x1b"],
      ["选择渠道", "\x1b"],
      ["现在重启 pia 服务", "y"],
      [menu, "\x1b"],
    ]);
    expect(result).toContain("后台服务已重启");
    expect(readFileSync(join(home, "restarted"), "utf8").trim()).toBe(
      "--user try-restart pia.service",
    );
  } finally {
    await server.stop(true);
  }
}, 18000);

test("search selection masks, cancels, reuses and rotates keys", async () => {
  const run = (move: string, secret: string, last = "\r") =>
    dialog(
      [
        ["联网搜索 ·", `${move}\r`],
        ["EXA_API_KEY", move ? "fake-exa\r" : "\r"],
        ["TAVILY_API_KEY", `${secret}\r`],
        ["启用 MCP", last],
      ],
      "src/cli.ts",
      ["mcp"],
    );
  const file = join(home, "pia.env");
  const config = () => readFileSync(join(home, "mcp.json"), "utf8");
  await run("\x1b[B ", "fake-cancel", "\x1b");
  expect(existsSync(file)).toBe(false);
  expect(await run("\x1b[B ", "fake-token")).not.toContain("fake-token");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(config()).not.toContain("fake-token");
  expect(JSON.parse(config()).mcpServers.exa.enabled).toBe(true);
  expect(JSON.parse(config()).mcpServers.exa.headers).toEqual({ "x-api-key": `\${EXA_API_KEY}` });
  expect(JSON.parse(config()).mcpServers.tavily.enabled).toBe(true);
  await run("", "");
  expect(readFileSync(file, "utf8")).toBe("EXA_API_KEY=fake-exa\nTAVILY_API_KEY=fake-token\n");
  await run("", "replacement");
  expect(readFileSync(file, "utf8")).toBe("EXA_API_KEY=fake-exa\nTAVILY_API_KEY=replacement\n");
}, 20000);
test("setup can skip channels and models, disable Exa, and resume without replacing secrets", async () => {
  await dialog([
    ["网络代理（可选）", "\r"],
    ["现在配置模型", "n"],
    ["添加聊天渠道", "\r"],
    ["联网搜索 ·", " \r"],
    ["启用 MCP", "\r"],
  ]);
  const path = join(home, "mcp.json");
  const conf = JSON.parse(readFileSync(path, "utf8"));
  expect(conf.mcpServers.exa.enabled).toBe(false);
  const file = join(home, "channels/telegram/telegram.env");
  const data = "PIA_TELEGRAM_TOKEN=123:fake-secret\nPIA_TELEGRAM_OWNER=99\n";
  writeFileSync(file, data, { mode: 0o600 });
  await dialog([
    ["检测到已有配置", `${"\x1b[B".repeat(4)}\r`],
    ["启用 MCP", " \r"],
    ["检测到已有配置", "\x1b"],
  ]);
  expect(readFileSync(file, "utf8")).toBe(data);
  expect(JSON.parse(readFileSync(path, "utf8")).mcpServers.context7.enabled).toBe(true);
}, 18000);
for (const manager of ["apt-get", "dnf"]) {
  test(`setup installs selected helpers with ${manager} and verifies each command`, async () => {
    rmSync(join(home, "rg"));
    writeFileSync(
      join(home, "sudo"),
      `#!/bin/sh
if [ "$1" = -v ];then exit 0;fi
shift
exec "$@"
`,
      { mode: 0o700 },
    );
    writeFileSync(
      join(home, manager),
      `#!/bin/sh
echo "$*" > "$HOME/invocation"
/bin/cp "$0" "$HOME/rg"
/bin/cp "$0" "$HOME/fdfind"
`,
      { mode: 0o700 },
    );
    const text = await dialog([
      ["安装缺少的辅助工具", manager === "dnf" ? "\x1b[B\x1b[B \r" : "\r"],
      ["确认安装所选辅助工具", "y"],
      ["网络代理（可选）", "\r"],
      ["现在配置模型", "n"],
      ["添加聊天渠道", "\r"],
      ["联网搜索 ·", "\r"],
      ["EXA_API_KEY", "\r"],
      ["启用 MCP", "\r"],
    ]);
    expect(readFileSync(join(home, "invocation"), "utf8").trim()).toBe(
      `install -y ripgrep fd-find${manager === "dnf" ? "" : " jq"} git unzip`,
    );
    expect(text).toContain("ripgrep 已安装");
    expect(text).toContain("fd-find 已安装");
    expect(text).toContain("仍未找到 git");
    expect(text.includes("仍未找到 jq")).toBe(manager !== "dnf");
  }, 10000);
}
test("skipping the package prompt does not invoke apt and doctor uses color in a terminal", async () => {
  rmSync(join(home, "rg"));
  rmSync(join(home, "uv"));
  writeFileSync(join(home, "sudo"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  writeFileSync(join(home, "fdfind"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  writeFileSync(join(home, "apt-get"), '#!/bin/sh\necho ran > "$HOME/invocation"\n', {
    mode: 0o700,
  });
  writeFileSync(join(home, "auth.json"), "{}", { mode: 0o600 });
  const text = await dialog([
    ["检测到已有配置", `${"\x1b[B".repeat(9)}\r`],
    ["安装缺少的辅助工具", "\r"],
    ["确认安装所选辅助工具", "n"],
    ["检测到已有配置", "\x1b"],
  ]);
  expect(existsSync(join(home, "invocation"))).toBe(false);
  expect(text).toContain("astral.sh/uv/");
  expect(text).not.toContain("fd-find");
  expect(text).toContain("fdfind");
  for (const marker of ["32m✓ 正常", "33m○ 可选", "31m! 警告"]) expect(text).toContain(marker);
}, 10000);
test.skipIf(process.getuid?.() === 0)(
  "doctor finds user uv while preferring an existing command on PATH",
  () => {
    const managed = join(home, ".local/bin/uv");
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    writeFileSync(managed, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const report = () =>
      Bun.spawnSync([process.execPath, "--no-env-file", "src/cli.ts", "doctor"], {
        env: env(),
      }).stdout.toString();
    expect(report()).toContain(join(home, "uv"));
    rmSync(join(home, "uv"));
    expect(report()).toContain(managed);
  },
);
test("uv installation never executes a partial script after curl fails", async () => {
  rmSync(join(home, "uv"));
  writeFileSync(
    join(home, "curl"),
    '#!/bin/sh\necho "$*" > "$HOME/request"\necho invalid\nexit 18\n',
    {
      mode: 0o700,
    },
  );
  writeFileSync(join(home, "sh"), '#!/bin/sh\necho ran > "$HOME/ran"\n', { mode: 0o700 });
  symlinkSync("/usr/bin/sha256sum", join(home, "sha256sum"));
  writeFileSync(join(home, "auth.json"), "{}", { mode: 0o600 });
  const text = await dialog([
    ["检测到已有配置", `${"\x1b[B".repeat(9)}\r`],
    ["安装缺少的辅助工具", "\r"],
    ["确认安装所选辅助工具", "y"],
    ["检测到已有配置", "\x1b"],
  ]);
  expect(text).toContain("uv 安装失败");
  expect(readFileSync(join(home, "request"), "utf8")).toContain("https://astral.sh/uv/install.sh");
  expect(existsSync(join(home, "ran"))).toBe(false);
  expect(existsSync(join(home, ".local/bin/uv"))).toBe(false);
  expect(existsSync(join(home, ".local/bin/uvx"))).toBe(false);
}, 10000);
test.skipIf(process.getuid?.() === 0)(
  "uv uses the official installer without replacing existing uvx",
  async () => {
    rmSync(join(home, "uv"));
    symlinkSync("/bin/sh", join(home, "sh"));
    symlinkSync("/usr/bin/sha256sum", join(home, "sha256sum"));
    const bin = join(home, ".local/bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "uvx"), "keep", { mode: 0o755 });
    writeFileSync(
      join(home, "curl"),
      `#!/bin/sh
/bin/cat <<'SCRIPT'
set -eu
test -n "$UV_UNMANAGED_INSTALL"
echo installed > "$UV_UNMANAGED_INSTALL/uv"
echo replacement > "$UV_UNMANAGED_INSTALL/uvx"
SCRIPT
`,
      { mode: 0o700 },
    );
    writeFileSync(join(home, "auth.json"), "{}", { mode: 0o600 });
    const text = await dialog([
      ["检测到已有配置", `${"\x1b[B".repeat(9)}\r`],
      ["安装缺少的辅助工具", "\r"],
      ["确认安装所选辅助工具", "y"],
      ["检测到已有配置", "\x1b"],
    ]);
    expect(text).toContain("uv 已安装");
    expect(readFileSync(join(bin, "uv"), "utf8").trim()).toBe("installed");
    expect(readFileSync(join(bin, "uvx"), "utf8")).toBe("keep");
    expect(readdirSync(bin).sort()).toEqual(["uv", "uvx"]);
  },
  10000,
);
test("setup verifies a private Telegram challenge before writing a masked, owner-only binding", async () => {
  writeFileSync(
    join(home, "mock.ts"),
    `
    globalThis.fetch=async url=>{
      if(url==="https://api.telegram.org/bot42:fake-secret/getMe"||url==="https://api.telegram.org/bot42:replacement/getMe")
        return Response.json({ok:true,result:{id:42,username:"fixture_bot"}});
      if(url!=="https://api.telegram.org/bot42:fake-secret/getUpdates")throw Error("unexpected request");
      const file=Bun.file(process.env.HOME+"/challenge");
      while(!await file.exists())await Bun.sleep(5);
      return Response.json({ok:true,result:[{update_id:100,message:{message_id:1,chat:{type:"private",id:72},from:{id:72,is_bot:false},text:"/start "+await file.text()}}]});
    };
  `,
  );
  await dialog([
    ["网络代理（可选）", "\r"],
    ["现在配置模型", "n"],
    ["添加聊天渠道", " \r"],
    ["BotFather 提供", "42:fake-secret\r"],
    ["确认 Telegram 账号 72", "y"],
    ["联网搜索 ·", "\r"],
    ["EXA_API_KEY", "\r"],
    ["启用 MCP", "\r"],
  ]);
  expect(telegramFile(home)?.PIA_TELEGRAM_OWNER).toBe("72");
  expect(telegramFile(home)?.PIA_TELEGRAM_OFFSET).toBe("101");
  const output = await dialog(
    [
      ["BotFather 提供", "42:replacement\r"],
      ["确认更新同一 Telegram Bot", "y"],
    ],
    "src/cli.ts",
    ["channel", "telegram", "login"],
  );
  expect(output).not.toContain("42:replacement");
  expect(telegramFile(home)).toMatchObject({
    PIA_TELEGRAM_TOKEN: "42:replacement",
    PIA_TELEGRAM_OWNER: "72",
    PIA_TELEGRAM_OFFSET: "101",
  });
  expect(statSync(join(home, "channels/telegram/telegram.env")).mode & 0o777).toBe(0o600);
}, 10000);
test("installer cancels before provisioning and never requests sudo for cancellation", async () => {
  await dialog(
    [
      ["安装到哪个账户", "\x1b[B\r"],
      ["确认安装", "n"],
    ],
    "scripts/install.ts",
    [],
  );
  expect(existsSync(join(home, ".pia"))).toBe(false);
}, 10000);
test.skipIf(process.getuid?.() === 0)(
  "dedicated install stops before provisioning without sudo",
  () => {
    const child = Bun.spawnSync(
      [process.execPath, "--no-env-file", "scripts/install.ts", "--pia", "--no-setup"],
      { env: { HOME: home, PATH: home } },
    );
    expect(child.exitCode).toBe(1);
    expect(child.stdout.toString() + child.stderr.toString()).toContain("缺少 sudo 权限");
    expect(existsSync(join(home, ".pia"))).toBe(false);
  },
);
test("pairing only accepts a direct private challenge, and the cursor is applied once", async () => {
  const msg = (id: number, overrides: Partial<NonNullable<Update["message"]>> = {}): Update => ({
    update_id: id,
    message: {
      message_id: id,
      chat: { type: "private", id: 42 },
      from: { id: 42, is_bot: false },
      text: "/start fixture",
      ...overrides,
    },
  });
  const offsets: number[] = [];
  const result = await waitForPair(
    {
      async poll(offset) {
        offsets.push(offset);
        return offset
          ? [msg(7), msg(8, { text: "next" })]
          : [
              msg(1, { from: { id: 42, is_bot: true } }),
              msg(2, { forward_origin: {} }),
              msg(3, { chat: { type: "group", id: 42 } }),
              msg(4, { from: { id: 9, is_bot: false } }),
              msg(5, { text: "wrong" }),
              msg(6, { reply_to_message: { message_id: 1 } }),
            ];
      },
    },
    "fixture",
    AbortSignal.timeout(1000),
  );
  expect(result).toEqual({ owner: 42, offset: 8 });
  expect(offsets).toEqual([0, 7]);
  const file = join(home, "bot.sqlite");
  const inbox = new Inbox(file, 42, "telegram", result.offset);
  try {
    inbox.accept([msg(7), msg(8, { text: "next" })], 0);
    expect(inbox.nextBatch(10000)).toMatchObject({ id: 8, text: "[#8] next" });
  } finally {
    inbox.close();
  }
  const reopened = new Inbox(file, 42, "telegram", 100);
  try {
    expect(reopened.offset).toBe(9);
  } finally {
    reopened.close();
  }
  const envFile = join(home, "telegram.env");
  writeFileSync(envFile, "PIA_TELEGRAM_OWNER=42\n", { mode: 0o600 });
  expect(telegramFile(home)?.PIA_TELEGRAM_OWNER).toBe("42");
  chmodSync(envFile, 0o644);
  expect(() => telegramFile(home)).toThrow("600");
});
test("user provision uses only the user manager and refuses to overwrite unmanaged files", () => {
  const bin = join(home, "stub");
  mkdirSync(bin);
  for (const [name, body] of Object.entries({
    id: "echo 1001",
    getent: 'echo "user:x:1001:1001::$HOME:/bin/sh"',
    systemctl: 'test "$1" = --user || exit 1\necho "$*" >> "$HOME/calls"',
  }))
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  const run = () =>
    Bun.spawnSync(["/bin/sh", "deploy/provision.sh", "current", process.execPath], {
      env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
    });
  expect(run().success).toBe(true);
  expect(readFileSync(join(home, "calls"), "utf8")).toContain("--user daemon-reload");
  const unit = join(home, ".config/systemd/user/pia.service");
  expect(readFileSync(unit, "utf8")).toContain("WantedBy=default.target");
  const bash = join(home, ".local/share/bash-completion/completions/pia");
  expect(readFileSync(bash, "utf8")).toContain("complete -F _pia pia");
  expect(readFileSync(join(home, ".local/share/zsh/site-functions/_pia"), "utf8")).toStartWith(
    "#compdef pia",
  );
  expect(readFileSync(join(home, ".config/fish/completions/pia.fish"), "utf8")).toContain(
    "complete -c pia",
  );
  expect(run().success).toBe(true);
  writeFileSync(bash, "custom");
  expect(run().success).toBe(false);
  expect(readFileSync(bash, "utf8")).toBe("custom");
  rmSync(bash);
  writeFileSync(unit, "custom");
  expect(run().success).toBe(false);
  expect(readFileSync(unit, "utf8")).toBe("custom");
});

test("bootstrap installs missing unzip before Bun on minimal Debian without consuming piped input", () => {
  const bin = join(home, "bin");
  mkdirSync(bin);
  for (const name of ["bash", "grep", "mkdir", "mktemp", "flock", "rm", "cat", "chmod"]) {
    const executable = Bun.which(name);
    if (!executable) throw Error(name);
    symlinkSync(executable, join(bin, name));
  }
  for (const [name, script] of Object.entries({
    id: 'echo "$MOCK_UID"',
    sudo: 'echo sudo >> "$HOME/calls"\nexec "$@"',
    "apt-get": `echo "$*" >> "$HOME/calls"
      if [ "$1" = install ]; then
        echo '#!/bin/sh' > "$HOME/bin/unzip"
        chmod +x "$HOME/bin/unzip"
      fi`,
    curl: `case "$*" in
      *bun.sh/install*) command -v unzip >/dev/null && echo ready >> "$HOME/calls"; exit 1;;
      */VERSION) echo v1.0.0;;
      *SHA256SUMS*) echo '${"0".repeat(64)}  pia.tar.gz' > SHA256SUMS;;
      *) : > pia.tar.gz;;
    esac`,
    sha256sum: "cat >/dev/null",
    tar: "echo v1.0.0 > VERSION",
  }))
    writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o700 });
  for (const uid of ["0", "1001"]) {
    writeFileSync(join(home, "calls"), "");
    rmSync(join(bin, "unzip"), { force: true });
    const run = Bun.spawnSync(["/bin/sh", "deploy/bootstrap.sh"], {
      env: { HOME: home, PATH: bin, MOCK_UID: uid },
    });
    expect(run.success).toBe(false); // Stop at the stubbed Bun download.
    const prefix = uid === "0" ? "" : "sudo\n";
    expect(readFileSync(join(home, "calls"), "utf8")).toBe(
      `${prefix}update\n${prefix}install -y --no-install-recommends unzip\nready\n`,
    );
  }
});

test("update checks, verifies and switches releases without setup or restart", () => {
  const bin = join(home, "stub");
  mkdirSync(bin);
  const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin` };
  for (const [name, body] of Object.entries({
    id: "echo 1001",
    getent: 'echo "user:x:1001:1001::$HOME:/bin/sh"',
    systemctl: 'test "$1" = --user || exit 1\necho "$*" >> "$HOME/calls"',
    bun: `if [ "$1" = install ]; then test "$2" = --production; fi`,
    curl: `while [ "$#" -gt 0 ]; do
      case "$1" in
        */VERSION) cat "$HOME/VERSION"; exit ;;
        */SHA256SUMS|*/pia.tar.gz) cp "$HOME/\${1##*/}" "$3"; exit ;;
      esac
      shift
    done
    exit 1`,
  }))
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  const run = (...cmd: string[]) => Bun.spawnSync(cmd, { env });
  expect(run("sh", "deploy/provision.sh", "current", join(bin, "bun")).success).toBe(true);
  const launcher = join(home, ".local/bin/pia");
  const settings = join(home, ".pia/settings.json");
  writeFileSync(settings, "preserve");
  const version = () => run(launcher, "--version").stdout.toString().trim();
  const pack = (v: string) => {
    writeFileSync(join(home, "VERSION"), v);
    expect(
      run(
        "tar",
        "czf",
        join(home, "pia.tar.gz"),
        "deploy",
        "src/completions",
        "-C",
        home,
        "VERSION",
      ).success,
    ).toBe(true);
    const hash = run("sha256sum", join(home, "pia.tar.gz")).stdout.toString().split(" ")[0];
    writeFileSync(join(home, "SHA256SUMS"), `${hash}  pia.tar.gz\n`);
  };
  pack("v1.2.3");
  expect(run(launcher, "update", "--check").success).toBe(true);
  expect(version()).toBe("pia source");
  writeFileSync(join(home, "pia.tar.gz"), "corrupt");
  expect(run(launcher, "update").success).toBe(false);
  expect(version()).toBe("pia source");
  pack("v1.2.3");
  expect(run(launcher, "update").success).toBe(true);
  expect(version()).toBe("pia v1.2.3");
  expect(run(launcher, "update", "../bad").success).toBe(false);
  pack("v1.0.0");
  expect(run(launcher, "update").success).toBe(false);
  expect(run(launcher, "update", "v1.0.0").success).toBe(true);
  expect(version()).toBe("pia v1.0.0");
  mkdirSync(join(home, ".pia/state"), { recursive: true });
  writeFileSync(join(home, ".pia/state/layout-v2"), "");
  pack("v0.1.4");
  expect(run(launcher, "update", "v0.1.4").success).toBe(false);
  expect(version()).toBe("pia v1.0.0");
  expect(readFileSync(settings, "utf8")).toBe("preserve");
  expect(readFileSync(join(home, "calls"), "utf8")).not.toContain("restart");
});

test("managed uninstall cancels, keeps data by default and requires explicit confirmation to purge", async () => {
  const stub = join(home, "mock-bin");
  mkdirSync(stub);
  const env = {
    HOME: home,
    TERM: "xterm-256color",
    PI_OFFLINE: "1",
    PATH: `${stub}:/usr/bin:/bin`,
  };
  const launcher = join(home, ".local/bin/pia");
  const unit = join(home, ".config/systemd/user/pia.service");
  const data = join(home, ".pia");
  for (const [name, body] of Object.entries({
    id: "echo 1001",
    getent: 'echo "user:x:1001:1001::$HOME:/bin/sh"',
    systemctl: `test "$1" = --user || exit 1
case "$*" in
*FragmentPath*) echo "$HOME/.config/systemd/user/pia.service";;
*ActiveState*) echo inactive;;
*disable*) echo stopped >> "$HOME/stops"; [ ! -e "$HOME/refuse" ];;
esac`,
  }))
    writeFileSync(join(stub, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  function install() {
    expect(
      Bun.spawnSync(["/bin/sh", "deploy/provision.sh", "current", process.execPath], { env })
        .success,
    ).toBe(true);
  }
  async function remove(steps: [string, string][], expected = 0) {
    const decoder = new TextDecoder();
    let current = "";
    const p = Bun.spawn([launcher, "uninstall"], {
      env,
      timeout: 4500,
      terminal: {
        rows: 40,
        cols: 125,
        data(term, bytes) {
          current += decoder.decode(bytes, { stream: true });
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
      expect(await p.exited).toBe(expected);
      expect(steps).toHaveLength(0);
    } finally {
      p.terminal?.close();
    }
  }
  install();
  const secret = join(data, "auth.json");
  const fish = join(home, ".config/fish/completions/pia.fish");
  writeFileSync(fish, "custom");
  writeFileSync(secret, "preserve");
  await remove([
    ["可选清理", " \r"],
    ["输入 DELETE", "no\r"],
  ]);
  expect(existsSync(join(home, "stops"))).toBe(false);
  expect(existsSync(launcher)).toBe(true);
  await remove([
    ["可选清理", "\r"],
    ["确认卸载并保留", "y"],
  ]);
  expect(existsSync(launcher)).toBe(false);
  expect(existsSync(unit)).toBe(false);
  expect(existsSync(join(home, ".local/share/bash-completion/completions/pia"))).toBe(false);
  expect(existsSync(join(home, ".local/share/zsh/site-functions/_pia"))).toBe(false);
  expect(readFileSync(fish, "utf8")).toBe("custom");
  rmSync(fish);
  expect(readFileSync(secret, "utf8")).toBe("preserve");
  install();
  writeFileSync(join(home, "refuse"), "");
  await remove(
    [
      ["可选清理", " \r"],
      ["输入 DELETE", "DELETE\r"],
    ],
    1,
  );
  expect(existsSync(secret)).toBe(true);
  expect(existsSync(unit)).toBe(true);
  rmSync(join(home, "refuse"));
  await remove([
    ["可选清理", " \r"],
    ["输入 DELETE", "DELETE\r"],
  ]);
  expect(existsSync(data)).toBe(false);
  expect(existsSync(launcher)).toBe(false);
  expect(existsSync(unit)).toBe(false);
}, 21000);
