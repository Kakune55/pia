import * as ui from "@clack/prompts";

// Keep package operations out of doctor and the long-running service.
export async function offerRipgrep() {
  if (Bun.which("rg")) return true;
  const manager = ["apt-get", "dnf", "apt"].find((name) => Bun.which(name));
  const root = process.getuid?.() === 0;
  if (!manager || process.env.PIA_SERVICE_SCOPE === "dedicated") {
    ui.log.warn(
      `缺少 ripgrep，记忆搜索不可用。请让管理员安装 ripgrep${manager ? `（${manager} install ripgrep）` : ""}。`,
    );
    return true;
  }
  const command = [...(root ? [] : ["sudo", "--"]), manager, "install", "-y", "ripgrep"];
  const confirmed = await ui.confirm({
    message: `缺少 ripgrep，是否安装以启用记忆搜索？\n${command.join(" ")}`,
    active: "安装",
    inactive: "跳过",
    initialValue: false,
  });
  if (ui.isCancel(confirmed)) return false;
  if (!confirmed) return true;
  const run = (args: string[]) =>
    Bun.spawnSync(args, { stdin: "inherit", stdout: "inherit", stderr: "inherit" }).success;
  if (!root && (!Bun.which("sudo") || !run(["sudo", "-v"]))) {
    ui.cancel("缺少 sudo 权限，安装已终止。可重新运行向导并跳过 ripgrep。");
    process.exit(1);
  }
  if (run(command) && Bun.which("rg")) ui.log.success("ripgrep 已安装，记忆搜索可用。");
  else
    ui.log.warn(
      `未能安装 ripgrep。请检查软件源和权限，稍后可重试。${root ? "" : "若缺少 sudo 权限，请联系管理员。"}`,
    );
  return true;
}
