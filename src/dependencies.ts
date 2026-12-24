import { chmodSync, linkSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as ui from "@clack/prompts";

const root = process.getuid?.() === 0;
const uvBin = root ? "/usr/local/bin" : join(homedir(), ".local/bin");
const uvVersion = "0.14.0";
const uvTargets = {
  x64: ["x86_64", "faea6f7a44be208b108a0356a889cad02491e558920276c8622cf8c9d2caca08"],
  arm64: ["aarch64", "b2e6fd5c9810c7a510850c23d53b673c46c38cbdf88c20c20a4e2f2fcc6c699c"],
} as const;

async function installUv([arch, hash]: readonly [string, string]) {
  const target = `uv-${arch}-unknown-linux-musl`;
  const res = await fetch(
    `https://github.com/astral-sh/uv/releases/download/${uvVersion}/${target}.tar.gz`,
    { signal: AbortSignal.timeout(120000) },
  );
  if (!res.ok) throw Error();
  const bytes = await res.arrayBuffer();
  if (Bun.SHA256.hash(bytes, "hex") !== hash) throw Error();
  const files = await new Bun.Archive(bytes).files();
  if (mkdirSync(uvBin, { recursive: true }) && root) chmodSync(uvBin, 0o755);
  for (const name of ["uv", "uvx"]) {
    if (Bun.which(name)) continue;
    const binary = files.get(`${target}/${name}`);
    if (!binary) throw Error();
    const tmp = join(uvBin, crypto.randomUUID());
    try {
      writeFileSync(tmp, new Uint8Array(await binary.arrayBuffer()), { flag: "wx" });
      chmodSync(tmp, 0o755);
      linkSync(tmp, join(uvBin, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      ui.log.warn(`保留已有文件：${join(uvBin, name)}`);
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  if (!Bun.which("uv")) ui.log.warn(`请确认 ${uvBin} 已加入 PATH。`);
}

const helpers = [
  {
    name: "rg",
    pkg: "ripgrep",
    usage: "搜索记忆内容；缺少时 memory_search 不可用，仍可直接读文件",
    locate: () => Bun.which("rg"),
  },
  {
    name: "fd",
    pkg: "fd-find",
    usage: "按文件名或路径快速查找；也可用系统 find",
    locate: () => Bun.which("fd") ?? Bun.which("fdfind"),
  },
  { name: "jq", pkg: "jq", usage: "筛选和转换 JSON 数据", locate: () => Bun.which("jq") },
  {
    name: "uv",
    pkg: "uv",
    usage: "隔离运行 Python 脚本、管理依赖",
    locate: () => Bun.which("uv") ?? Bun.which("uv", { PATH: uvBin }),
  },
  { name: "git", pkg: "git", usage: "克隆仓库、查看版本和改动", locate: () => Bun.which("git") },
  { name: "unzip", pkg: "unzip", usage: "列出和解压 ZIP 附件", locate: () => Bun.which("unzip") },
];

export function helperStatus() {
  return helpers.map((tool) => ({ ...tool, path: tool.locate() }));
}

// Keep package operations out of doctor and the long-running service.
export async function offerHelpers(scope: "all" | "system" | "uv" = "all") {
  const missing = helperStatus().filter(
    (tool) => !tool.path && (scope === "all" || (tool.name === "uv") === (scope === "uv")),
  );
  if (!missing.length) return true;
  const manager = ["apt-get", "dnf", "apt"].find((name) => Bun.which(name));
  const canInstall =
    manager && process.env.PIA_SERVICE_SCOPE !== "dedicated" && (root || Bun.which("sudo"));
  const target =
    process.platform === "linux" && (process.arch === "x64" || process.arch === "arm64")
      ? uvTargets[process.arch]
      : undefined;
  const options: { value: string; label: string }[] = [];
  for (const { name, pkg, usage } of missing) {
    const label = `${name === pkg ? name : `${name}（${pkg}）`} · ${usage}`;
    if (name === "uv" ? target : canInstall) options.push({ value: pkg, label });
    else if (name !== "uv" && manager)
      ui.log.info(`${label}。可请管理员运行：${manager} install ${pkg}`);
    else ui.log.info(`${label}。可手动安装，跳过不影响聊天。`);
  }
  if (!options.length) return true;
  const selected = await ui.multiselect({
    message: "安装缺少的辅助工具 · 默认全选，空格切换，回车查看安装计划",
    options,
    initialValues: options.map((option) => option.value),
    required: false,
  });
  if (ui.isCancel(selected)) return false;
  if (!selected.length) return true;
  const packages = selected.filter((pkg) => pkg !== "uv");
  const command =
    manager && packages.length
      ? [...(root ? [] : ["sudo", "--"]), manager, "install", "-y", ...packages]
      : [];
  const uv = selected.includes("uv");
  const plan = [
    command.join(" "),
    uv
      ? `从 GitHub astral-sh/uv 下载 uv ${uvVersion}，校验 SHA-256 后安装 uv 和 uvx 到 ${uvBin}，保留已有命令`
      : "",
  ].filter(Boolean);
  const confirmed = await ui.confirm({
    message: `确认安装所选辅助工具？\n${plan.join("\n")}`,
    active: "安装",
    inactive: "跳过",
    initialValue: false,
  });
  if (ui.isCancel(confirmed)) return false;
  if (!confirmed) return true;
  if (uv && target) {
    try {
      await installUv(target);
    } catch {
      ui.log.warn("uv 安装失败，请检查 GitHub 连接、下载校验和目标目录。");
    }
  }
  const run = (args: string[]) =>
    Bun.spawnSync(args, { stdin: "inherit", stdout: "inherit", stderr: "inherit" }).success;
  if (command.length) {
    if (!root && !run(["sudo", "-v"])) ui.log.warn("未获得 sudo 权限，已跳过系统软件包安装。");
    else if (!run(command)) ui.log.warn("软件包安装未顺利完成，请检查软件源和权限。");
  }
  for (const tool of missing) {
    if (!selected.includes(tool.pkg)) continue;
    const path = tool.locate();
    if (path) ui.log.success(`${tool.pkg} 已安装 · ${path}`);
    else ui.log.warn(`仍未找到 ${tool.name}（${tool.pkg}）。可稍后在 pia setup → 环境检查中重试。`);
  }
  return true;
}
