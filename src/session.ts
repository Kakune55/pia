import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  type CreateAgentSessionOptions,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  type ExtensionFactory,
  getAgentDir,
  loadSkills,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { attachmentContext } from "./attachments";
import { localTime } from "./calendar";
import { guard } from "./guard";
import { browserEnabled, usableMcp } from "./mcp";
import { memoryTools } from "./memory";
import { usageTool } from "./usage";
import { visionTools } from "./vision";

export function prepareHome(home: string) {
  const cwd = join(home, "workspace");
  const sessions = join(home, "sessions");
  for (const dir of [
    home,
    cwd,
    sessions,
    join(home, "skills"),
    join(home, "extensions"),
    join(cwd, "memory"),
    join(cwd, "exports"),
  ]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const todo = join(cwd, "TODO.md");
  if (!lstatSync(todo, { throwIfNoEntry: false }))
    writeFileSync(todo, "", { flag: "wx", mode: 0o600 });
  return { cwd, sessions };
}

// Pass individual files to Pi: its recursive directory discovery follows links.
function resourceFiles(home: string, kind: "skills" | "extensions") {
  const root = join(home, kind);
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter(
      (entry) =>
        !entry.name.startsWith(".") &&
        (kind === "skills"
          ? entry.isDirectory()
          : entry.isFile() && /\.(?:js|ts)$/.test(entry.name) && !entry.name.endsWith(".d.ts")),
    )
    .map((entry) =>
      kind === "skills" ? join(root, entry.name, "SKILL.md") : join(root, entry.name),
    )
    .filter((file) => lstatSync(file, { throwIfNoEntry: false })?.isFile())
    .sort();
}

interface SessionOptions {
  home: string;
  role: "assistant" | "worker" | "wake";
  manager: SessionManager;
  model?: CreateAgentSessionOptions["model"];
  tools?: string[];
  extensions?: ExtensionFactory[];
  channel?: string;
}

export function openRuntime({
  home,
  role,
  manager,
  model,
  tools,
  extensions,
  channel,
}: SessionOptions) {
  const systemPrompt = [role, "shared"]
    .map((file) => readFileSync(new URL(`../prompts/${file}.md`, import.meta.url), "utf8"))
    .join("\n");
  const contextFiles = role === "worker" ? [] : ["AGENTS.md", "MEMORY.md", "TODO.md"];
  const loadContext = () =>
    contextFiles
      .map((name) => join(home, "workspace", name))
      .filter(existsSync)
      .map((path) => {
        const content = readFileSync(path, "utf8");
        if (content.length <= 12000 || path.endsWith("AGENTS.md")) return { path, content };
        const hint = path.endsWith("TODO.md")
          ? "待办较长，按需读取 TODO.md 后续内容。"
          : role === "assistant"
            ? "长期记忆摘要过长，仅显示开头。请用 memory_search 或 read 查询完整文件。"
            : "长期记忆摘要过长，按需读取 MEMORY.md 后续内容。";
        return { path, content: `${content.slice(0, 12000)}\n[${hint}]` };
      });
  const refresh: ExtensionFactory = (pi) => {
    const guides = new Map<string, string>();
    pi.on("before_agent_start", async (event) => {
      event.systemPromptOptions.contextFiles = loadContext();
      if (channel)
        event.systemPromptOptions.appendSystemPrompt += `\n当前渠道：${channel} 私聊。任务和提醒回到当前渠道，主动消息受平台权限和会话有效期限制。`;
      if (role === "assistant") {
        if (event.messageType === "custom")
          event.systemPromptOptions.appendSystemPrompt +=
            "\n本轮处理后台消息。结合最近对话，只汇报新增结果。用户在等的答复、待决问题和失败要及时说明。夜间非紧急消息仅在已确认有后续安排时延后。无需通知时单独回复 [silent]，本轮即结束，不会自动补发。";
        const active = pi.getActiveTools();
        for (const [file, ...required] of [
          ["messaging", "task_create", "terminal_read", "schedule_create"],
          ["follow-up", "wake"],
          ["secrets", "secret", "bash"],
          ["attachments", "send_file"],
          ["events", "event_create"],
          ["webhook", "event_create", "event_rotate"],
        ] as const) {
          if (!required.every((tool) => active.includes(tool))) continue;
          if (!guides.has(file))
            guides.set(
              file,
              readFileSync(new URL(`../prompts/${file}.md`, import.meta.url), "utf8"),
            );
          event.systemPromptOptions.appendSystemPrompt += `\n${guides.get(file)}`;
        }
      }
      if (!tools)
        event.systemPromptOptions.appendSystemPrompt += `\npia 数据目录：${home}。${process.env.PIA_NO_EXTENSIONS === "1" ? "当前禁用外部扩展。" : ""}`;
      event.systemPromptOptions.appendSystemPrompt += `\n当前时间：${localTime(Date.now())}（${Intl.DateTimeFormat().resolvedOptions().timeZone}）。`;
    });
  };
  return createAgentSessionRuntime(
    async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted: false }),
        resourceLoaderOptions: {
          systemPrompt,
          appendSystemPrompt: [],
          noContextFiles: true,
          agentsFilesOverride: () => ({
            agentsFiles: loadContext(),
          }),
          noExtensions: true,
          noSkills: true,
          skillsOverride: (base) => {
            if (
              tools ||
              process.env.PIA_NO_MCP === "1" ||
              getAgentDir() !== home ||
              base.skills.some((s) => s.name === "agent-browser") ||
              !browserEnabled(home)
            )
              return base;
            const extra = loadSkills({
              cwd,
              agentDir,
              includeDefaults: false,
              skillPaths: [join(import.meta.dir, "../prompts/agent-browser/SKILL.md")],
            });
            return {
              skills: [...base.skills, ...extra.skills],
              diagnostics: [...base.diagnostics, ...extra.diagnostics],
            };
          },
          additionalSkillPaths: tools
            ? []
            : [
                join(import.meta.dir, "../prompts/pia-self/SKILL.md"),
                ...resourceFiles(home, "skills"),
              ],
          additionalExtensionPaths:
            tools || process.env.PIA_NO_EXTENSIONS === "1" ? [] : resourceFiles(home, "extensions"),
          noPromptTemplates: true,
          noThemes: true,
          extensionFactories: [
            guard(home),
            ...(role === "assistant" ? [attachmentContext] : []),
            ...(!tools ? [visionTools(home)] : []),
            refresh,
            ...(!tools &&
            process.env.PIA_NO_MCP !== "1" &&
            getAgentDir() === home &&
            usableMcp(home)
              ? [
                  createCodemodeExtension(),
                  createToolSearchExtension(),
                  createMcpExtension({ startupWaitMs: 1200 }),
                ]
              : []),
            ...(role === "assistant" && !tools
              ? [memoryTools(join(home, "workspace")), usageTool(home)]
              : []),
            ...(extensions ?? []),
          ],
        },
      });
      try {
        const failures = services.resourceLoader.getExtensions().errors.length;
        if (failures)
          console.warn(
            `pia: ${failures} extension(s) failed to load; check extensions/ or set PIA_NO_EXTENSIONS=1`,
          );
        // Pi restores the branch from its auth snapshot. Await pending extension
        // availability before it chooses a fallback for an existing conversation.
        if (!model) {
          const previous = sessionManager.buildSessionContext().model;
          const provider = previous?.provider ?? services.settingsManager.getDefaultProvider();
          if (provider && !services.modelRuntime.hasConfiguredAuth(provider))
            await services.modelRuntime.getAvailable(undefined, {
              signal: AbortSignal.timeout(5000),
            });
        }
        const result = await createAgentSessionFromServices({
          services,
          sessionManager,
          sessionStartEvent,
          model,
          tools,
        });
        return { ...result, services, diagnostics: services.diagnostics };
      } catch (error) {
        services.modelRuntime.dispose();
        throw error;
      }
    },
    { cwd: manager.getCwd(), agentDir: home, sessionManager: manager },
  );
}

export function localSession(home: string) {
  const { cwd, sessions } = prepareHome(home);
  // Only the local TUI owns this directory. Worker history must never be selected here.
  return SessionManager.continueRecent(cwd, join(sessions, "local"));
}
