import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider, fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { startAdmin } from "../src/admin";
import { credentialPath } from "../src/guard";
import { Inbox } from "../src/inbox";
import { browserEnabled, initMcp, mcpChoices, mcpCLI } from "../src/mcp";
import { ModelControl } from "../src/models";
import { localSession, openRuntime } from "../src/session";
import { TaskManager } from "../src/tasks";
import { Terminal } from "../src/terminal";

let home: string, file: string;
const old = process.env.PI_CODING_AGENT_DIR;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "pia-mcp-"));
  file = join(home, "mcp.json");
  process.env.PI_CODING_AGENT_DIR = home;
});
afterEach(() => {
  if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = old;
  rmSync(home, { recursive: true, force: true });
});
const read = () => JSON.parse(readFileSync(file, "utf8"));
test("import validates a whole fragment, protects existing entries and inspects names only", async () => {
  const path = join(home, "fragment.json");
  const load = (mcpServers: unknown, ...args: string[]) => {
    writeFileSync(path, JSON.stringify({ mcpServers }));
    return mcpCLI(home, ["import", path, ...args]);
  };
  const demo = {
    command: "uvx",
    args: ["private-argument"],
    env: { KEY: "private-value" },
    exposure: "direct",
  };
  const web = {
    url: "https://example.invalid/?key=private-query",
    headers: { Authorization: "private-header" },
  };
  expect((await load({ "some-demo": demo, web })).ok).toBe(true);
  expect(read().mcpServers["some-demo"]).toEqual(demo);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const info = (await mcpCLI(home, ["inspect", "some-demo"])).text;
  expect(info).toContain("uvx");
  expect(info).toContain("KEY");
  const http = (await mcpCLI(home, ["inspect", "web"])).text;
  expect(http).toContain("Authorization");
  expect(info + http).not.toContain("private");
  const original = readFileSync(file, "utf8");
  for (const invalid of [
    { some_demo: web },
    { web: demo },
    { new: demo, bad: { command: "x", args: [1] } },
    { bad: { ...demo, exposure: "invalid" } },
    { bad: { ...demo, toolExposure: { x: false } } },
  ]) {
    expect((await load(invalid)).ok).toBe(false);
  }
  expect((await load({ web: demo, new: demo }, "--replace", "web")).ok).toBe(false);
  expect(readFileSync(file, "utf8")).toBe(original);
  expect((await load({ web: demo }, "--replace", "web")).ok).toBe(true);
  expect(read().mcpServers.web).toEqual(demo);
  expect(read().mcpServers.exa.enabled).toBe(true);
});

test("live Pi MCP diagnostics and targeted reconnect use no chat or model calls", async () => {
  const script = join(home, "private-fixture.js");
  writeFileSync(
    file,
    JSON.stringify({
      mcpServers: {
        demo: { command: process.execPath, args: ["--no-env-file", script], exposure: "direct" },
        badbin: { command: "pia-nonexistent-private-binary" },
        noenv: { command: process.execPath, env: { KEY: `\${PIA_TEST_MISSING_VAR}` } },
        invalid: { command: "unused", exposure: "wrong" },
        off: { command: "unused", enabled: false },
      },
    }),
  );
  const { rt, faux } = await runtime("assistant");
  const inbox = new Inbox(join(home, "test.sqlite"), 42);
  const tasks = new TaskManager(home, inbox),
    terminal = new Terminal(inbox, home);
  const stop = startAdmin(home, rt.session, inbox, tasks, terminal);
  const cli = (...args: string[]) => mcpCLI(home, args);
  try {
    const status = (await cli("status")).text;
    expect(status).toContain("找不到启动程序");
    expect(status).toContain("缺少环境变量 PIA_TEST_MISSING_VAR");
    expect(status).toContain("invalid · 配置错误");
    expect(status).toContain("off · disabled");
    expect(status).not.toContain("private");
    const failed = await cli("reconnect", "demo");
    expect(failed.ok).toBe(false);
    expect(failed.text).not.toContain("private");
    writeFileSync(
      script,
      `for await(const line of console){
      const {id,method}=JSON.parse(line);
      if(id===undefined)continue;
      const result=method==="initialize"?{protocolVersion:"2025-03-26",capabilities:{tools:{}},serverInfo:{name:"fake",version:"1"}}:{tools:[{name:"check",inputSchema:{type:"object",properties:{}}}]};
      console.log(JSON.stringify({id,jsonrpc:"2.0",result}));
    }`,
    );
    const other = startAdmin(
      { home, name: "qq" },
      { model: undefined, sessionId: "other" },
      inbox,
      tasks,
      terminal,
    );
    try {
      expect((await cli("reconnect", "demo")).text).toContain("--channel");
      expect((await cli("reconnect", "demo", "--channel", "telegram")).ok).toBe(true);
    } finally {
      await other();
    }
    const result = await cli("status", "demo");
    expect(result.text).toContain("demo · connected · 1 个工具");
    expect(result.text).toContain("mcp__demo__check");
    expect(result.text).not.toContain("badbin");
    expect(rt.session.getActiveToolNames()).toContain("mcp__demo__check");
    expect(faux.state.callCount).toBe(0);
    expect(rt.session.messages).toHaveLength(0);
  } finally {
    await stop();
    inbox.close();
    await rt.dispose();
  }
});
test("Brave coexists with Exa and preserves a custom Tavily", async () => {
  initMcp(home);
  const conf = read();
  conf.mcpServers.tavily = { url: "https://example.invalid/custom" };
  writeFileSync(file, JSON.stringify(conf));
  await Bun.write(
    join(home, "tools/brave/node_modules/@brave/brave-search-mcp-server/dist/index.js"),
    "// fixture",
  );
  const choices = mcpChoices(home);
  expect(choices.options.find((o) => o.value === "tavily")?.search).toBe(false);
  await choices.save(["tavily", "brave"]);
  const { brave, exa, tavily } = read().mcpServers;
  expect(exa.enabled).toBe(false);
  expect(brave.env.BRAVE_API_KEY).toBe(`\${BRAVE_API_KEY}`);
  expect(tavily).toEqual(conf.mcpServers.tavily);
  expect((await mcpCLI(home, ["enable", "exa"])).ok).toBe(true);
  expect(read().mcpServers.brave.enabled).toBe(true);
});
test("MCP presets and CLI preserve custom entries and never print credentials", async () => {
  const cli = (...args: string[]) => mcpCLI(home, args);
  expect((await cli("list")).text).toBe(
    "exa           · 启用 · HTTP  · 直接加载\ncontext7      · 停用 · HTTP  · 按需发现\nagent-browser · 停用 · stdio · 按需发现",
  );
  expect(read().mcpServers.exa.enabled).toBe(true);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(credentialPath(home, file)).toBe(true);
  const conf = read();
  conf.mcpServers.local = { command: "example", enabled: false };
  writeFileSync(file, JSON.stringify(conf));
  expect((await cli("status")).text).toStartWith(
    "exa           · 启用 · HTTP  · 直接加载\ncontext7      · 停用 · HTTP  · 按需发现\nagent-browser · 停用 · stdio · 按需发现\nlocal         · 停用 · stdio · 代码调用\n",
  );
  conf.mcpServers.exa.headers = { "x-api-key": "private-key" };
  conf.extra = 123;
  writeFileSync(file, JSON.stringify(conf));
  expect((await cli("disable", "exa")).ok).toBe(true);
  expect(read().mcpServers.exa.enabled).toBe(false);
  expect((await cli("enable", "context7")).ok).toBe(true);
  expect(read().mcpServers.context7.enabled).toBe(true);
  expect((await cli("add", "my-docs", "https://example.invalid/mcp")).ok).toBe(true);
  expect((await cli("add", "my_docs", "https://example.invalid/mcp")).ok).toBe(false);
  expect((await cli("remove", "context7")).ok).toBe(true);
  initMcp(home);
  expect(read().mcpServers.context7).toBeUndefined();
  expect(read().extra).toBe(123);
  expect(read().mcpServers.exa.headers).toEqual(conf.mcpServers.exa.headers);
  expect((await cli("status")).text).not.toContain("private-key");
  writeFileSync(file, "{private-key");
  expect((await cli("remove", "exa")).ok).toBe(false);
  expect(readFileSync(file, "utf8")).toBe("{private-key");
});
test("optional browser preserves old configurations and custom servers, failed setup stays disabled", async () => {
  const original = JSON.stringify({ mcpServers: {} });
  writeFileSync(file, original);
  const choices = mcpChoices(home);
  expect(choices.options[0]).toMatchObject({
    value: "agent-browser",
    enabled: false,
    virtual: true,
  });
  await choices.save([]);
  expect(readFileSync(file, "utf8")).toBe(original);
  writeFileSync(join(home, "agent-browser"), "occupied");
  await expect(mcpChoices(home).save(["agent-browser"])).rejects.toThrow("安装失败");
  expect((await mcpCLI(home, ["enable", "agent-browser"])).ok).toBe(false);
  expect(readFileSync(file, "utf8")).toBe(original);
  writeFileSync(
    file,
    JSON.stringify({ mcpServers: { "agent-browser": { command: "custom", enabled: false } } }),
  );
  expect((await mcpCLI(home, ["enable", "agent-browser"])).ok).toBe(true);
  expect(browserEnabled(home)).toBe(false);
  expect(read().mcpServers["agent-browser"].command).toBe("custom");
});
async function runtime(role: "assistant" | "worker", tools?: string[]) {
  const faux = fauxProvider({ tokensPerSecond: 100000 });
  const rt = await openRuntime({
    home,
    role,
    manager: localSession(home),
    model: faux.getModel(),
    tools,
    extensions: [(pi) => pi.registerProvider(faux.provider)],
  });
  await rt.session.bindExtensions({});
  return { rt, faux };
}
test("browser skill follows the preset across reloads for both roles", async () => {
  initMcp(home);
  const config = read();
  config.mcpServers.exa.enabled = false;
  const browser = config.mcpServers["agent-browser"];
  expect(browser.enabled).toBe(false);
  await Bun.write(
    browser.args[1],
    `
    for await (const line of console) {
      const {id,method}=JSON.parse(line);
      if(id===undefined)continue;
      const result=method==="initialize"?{protocolVersion:"2025-03-26",capabilities:{tools:{}},serverInfo:{name:"fake",version:"1"}}:{tools:[]};
      console.log(JSON.stringify({id,jsonrpc:"2.0",result}));
    }`,
  );
  for (const role of ["assistant", "worker"] as const) {
    browser.enabled = true;
    writeFileSync(file, JSON.stringify(config));
    const { rt } = await runtime(role);
    try {
      const names = () => rt.session.resourceLoader.getSkills().skills.map((s) => s.name);
      expect(names()).toContain("agent-browser");
      expect((await mcpCLI(home, ["disable", "agent-browser"])).ok).toBe(true);
      await rt.session.reload();
      expect(names()).not.toContain("agent-browser");
    } finally {
      await rt.dispose();
    }
  }
});
test("native MCP discovers and calls tools for both roles, skips disabled and restricted sessions", async () => {
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      requests.push(`${path} ${req.method}`);
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const { id, method, params } = await req.json();
      requests.push(`${path} ${method}`);
      if (id === undefined) return new Response(null, { status: 202 });
      const result =
        method === "initialize"
          ? {
              protocolVersion: "2025-06-18",
              serverInfo: { name: "fixture", version: "1" },
              capabilities: { tools: {} },
            }
          : method === "tools/list"
            ? {
                tools: [
                  {
                    name: "find",
                    description: "look up",
                    inputSchema: { type: "object", properties: { q: { type: "string" } } },
                  },
                ],
              }
            : { content: [{ type: "text", text: `found ${params.arguments.q}` }] };
      return Response.json(
        { jsonrpc: "2.0", id, result },
        { headers: method === "initialize" ? { "Mcp-Session-Id": "test" } : {} },
      );
    },
  });
  try {
    const url = server.url.href;
    writeFileSync(
      file,
      JSON.stringify({
        mcpServers: {
          demo: { url: `${url}demo`, exposure: "direct" },
          off: { url: `${url}off`, enabled: false },
          docs: { url: `${url}docs`, exposure: "deferred" },
        },
      }),
    );
    for (const role of ["assistant", "worker"] as const) {
      const { rt, faux } = await runtime(role);
      try {
        faux.setResponses([
          reply(fauxToolCall("mcp__demo__find", { q: "sample" }), { stopReason: "toolUse" }),
          reply("done"),
        ]);
        await rt.session.prompt("lookup");
        expect(rt.session.getActiveToolNames()).toContain("mcp__demo__find");
        expect(rt.session.getActiveToolNames()).toContain("tool_search");
        expect(JSON.stringify(rt.session.messages)).toContain("found sample");
        if (role === "assistant") {
          const inbox = new Inbox(join(home, "test.sqlite"), 42);
          try {
            const control = new ModelControl(rt.session, inbox);
            const original = readFileSync(file, "utf8");
            writeFileSync(file, "{");
            expect((await control.run("/reload")).ok).toBe(false);
            expect(rt.session.getActiveToolNames()).toContain("mcp__demo__find");
            writeFileSync(file, original);
            await mcpCLI(home, ["disable", "demo"]);
            expect((await control.run("/reload")).ok).toBe(true);
            expect(rt.session.getAllTools().map((t) => t.name)).not.toContain("mcp__demo__find");
            await mcpCLI(home, ["enable", "demo"]);
            expect((await control.run("/reload")).ok).toBe(true);
            faux.setResponses([reply("back")]);
            await rt.session.prompt("again");
            expect(rt.session.getActiveToolNames()).toContain("mcp__demo__find");
            expect(JSON.stringify(rt.session.messages)).toContain("found sample");
          } finally {
            inbox.close();
          }
        }
      } finally {
        await rt.dispose();
      }
    }
    expect(requests.filter((s) => s === "/demo tools/call")).toHaveLength(2);
    expect(requests.some((s) => s.startsWith("/off"))).toBe(false);
    expect(requests).toContain("/demo DELETE");
    const count = requests.length;
    const { rt, faux } = await runtime("worker", ["read"]);
    try {
      faux.setResponses([reply("ok")]);
      await rt.session.prompt("hello");
      expect(requests.length).toBe(count);
    } finally {
      await rt.dispose();
    }
  } finally {
    await server.stop(true);
  }
});
test("an unresponsive direct MCP cannot indefinitely block ordinary chat", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) =>
      new Promise<Response>((resolve) =>
        req.signal.addEventListener("abort", () => resolve(new Response(null, { status: 503 }))),
      ),
  });
  try {
    writeFileSync(
      file,
      JSON.stringify({ mcpServers: { slow: { url: server.url.href, exposure: "direct" } } }),
    );
    const { rt, faux } = await runtime("assistant");
    try {
      faux.setResponses([reply("ok")]);
      await rt.session.prompt("hello");
      expect(rt.session.getLastAssistantText()).toBe("ok");
    } finally {
      await rt.dispose();
    }
  } finally {
    await server.stop(true);
  }
});

test("interactive MCP add confirms origin and saves a deferred server without connecting", async () => {
  const steps: [string, string][] = [
    ["服务名称", "docs\r"],
    ["服务 URL", "https://example.invalid/mcp\r"],
    ["工具加载方式", "\r"],
    ["信任 https://example.invalid", "y"],
  ];
  let output = "";
  const decoder = new TextDecoder();
  const proc = Bun.spawn([process.execPath, "--no-env-file", "src/cli.ts", "mcp", "add"], {
    timeout: 6000,
    env: { HOME: home, PIA_HOME: home, PATH: process.env.PATH, TERM: "xterm-256color" },
    terminal: {
      cols: 120,
      rows: 32,
      data(term, chunk) {
        output += decoder.decode(chunk, { stream: true });
        const step = steps[0];
        if (step && output.includes(step[0])) {
          steps.shift();
          output = "";
          term.write(step[1]);
        }
      },
    },
  });
  try {
    expect(await proc.exited).toBe(0);
    expect(steps).toHaveLength(0);
    expect(read().mcpServers.docs).toEqual({
      url: "https://example.invalid/mcp",
      exposure: "deferred",
      enabled: true,
    });
  } finally {
    proc.terminal?.close();
  }
}, 9000);
