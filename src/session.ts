import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type CreateAgentSessionOptions,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  type ExtensionFactory,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { guard } from "./guard";
import { memoryTools } from "./memory";
import { localTime } from "./schedules";

export function prepareHome(home: string) {
  const cwd = join(home, "workspace");
  const sessions = join(home, "sessions");
  for (const dir of [
    home,
    cwd,
    sessions,
    join(home, "skills"),
    join(cwd, "memory"),
    join(cwd, "exports"),
  ]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return { cwd, sessions };
}

// Pass individual files to Pi: its recursive directory discovery follows links.
function skillFiles(home: string) {
  const root = join(home, "skills");
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => join(root, entry.name, "SKILL.md"))
    .filter((file) => lstatSync(file, { throwIfNoEntry: false })?.isFile())
    .sort();
}

interface SessionOptions {
  home: string;
  role: "assistant" | "worker";
  manager: SessionManager;
  model?: CreateAgentSessionOptions["model"];
  tools?: string[];
  extensions?: ExtensionFactory[];
}

export function openRuntime({ home, role, manager, model, tools, extensions }: SessionOptions) {
  const systemPrompt = readFileSync(new URL(`../prompts/${role}.md`, import.meta.url), "utf8");
  const contextFiles = role === "assistant" ? ["AGENTS.md", "MEMORY.md"] : [];
  const loadContext = () =>
    contextFiles
      .map((name) => join(home, "workspace", name))
      .filter(existsSync)
      .map((path) => {
        const content = readFileSync(path, "utf8");
        if (path.endsWith("MEMORY.md") && content.length > 12000)
          return {
            path,
            content: `${content.slice(0, 12000)}\n[长期记忆摘要过长，仅显示开头。请用 memory_search 或 read 查询完整文件。]`,
          };
        return { path, content };
      });
  const refresh: ExtensionFactory = (pi) => {
    pi.on("before_agent_start", async (event) => {
      event.systemPromptOptions.contextFiles = loadContext();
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
          additionalSkillPaths: skillFiles(home),
          noPromptTemplates: true,
          noThemes: true,
          extensionFactories: [
            guard(home),
            refresh,
            ...(role === "assistant" && !tools ? [memoryTools(join(home, "workspace"))] : []),
            ...(extensions ?? []),
          ],
        },
      });
      try {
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
