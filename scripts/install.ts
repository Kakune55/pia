import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import * as ui from "@clack/prompts";
import { offerHelpers } from "../src/dependencies";

function run(cmd: string[]) {
  return Bun.spawnSync(cmd, { stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exitCode;
}
function fail(message: string): never {
  ui.cancel(message);
  process.exit(1);
}
function cancel(): never {
  ui.cancel("已取消。");
  process.exit(0);
}
const args = Bun.argv.slice(2);
const interactive = process.stdin.isTTY && process.stdout.isTTY;
const skip = args.includes("--no-setup");
const explicit = args.includes("--current") || args.includes("--pia");
if (
  args.some((a) => !["--current", "--pia", "--no-setup"].includes(a)) ||
  (args.includes("--current") && args.includes("--pia")) ||
  (!interactive && (!skip || !explicit))
)
  fail(
    "用法：sh deploy/install.sh [--current | --pia] [--no-setup]。非交互安装请指定账户和 --no-setup。",
  );
const root = process.getuid?.() === 0;
if (process.platform !== "linux") fail("安装向导需要 Linux 和 systemd。");
if (process.env.PIA_HOME && process.env.PIA_HOME !== join(homedir(), ".pia"))
  fail("安装服务使用目标账户的 ~/.pia。请先取消自定义 PIA_HOME 再安装。");
ui.intro("pia · 安装");
const target = args.includes("--current")
  ? "current"
  : args.includes("--pia")
    ? "pia"
    : await ui.select({
        message: "安装到哪个账户？",
        options: [
          {
            value: "current",
            label: `当前用户 · ${userInfo().username}`,
            hint: root ? "系统服务，拥有 root 权限" : "用户服务，无需 sudo",
          },
          { value: "pia", label: "专用用户 · pia", hint: "独立主目录和系统服务，需要管理员权限" },
        ],
      });
if (ui.isCancel(target)) cancel();
const dedicated = target === "pia";
const user = !root && !dedicated;
const ctl = user ? ["systemctl", "--user"] : ["systemctl"];
const prefix = dedicated && !root ? ["sudo", "-H", "--"] : [];
const launcher = user ? join(homedir(), ".local/bin/pia") : "/usr/local/bin/pia";
if (!skip) {
  ui.log.info(
    `入口：${launcher}\n数据：${dedicated ? "/home/pia" : homedir()}/.pia\n${user ? "用户服务随登录启动，退出登录后持续运行需启用 linger。" : dedicated ? "创建专用系统账户，复制应用和 Bun，不迁移当前账户数据。" : "pia 将以 root 身份运行，请仅在专用环境使用。"}`,
  );
  if ((await ui.confirm({ message: "确认安装？", initialValue: !root || dedicated })) !== true)
    cancel();
}
const linger =
  user &&
  !skip &&
  Bun.which("loginctl") &&
  Bun.spawnSync(["loginctl", "show-user", userInfo().username, "-p", "Linger", "--value"])
    .stdout.toString()
    .trim() !== "yes"
    ? await ui.confirm({
        message: "允许此账户的用户服务在开机后、退出登录后继续运行？（启用 linger，需 sudo）",
        initialValue: false,
      })
    : false;
if (ui.isCancel(linger)) cancel();
if ((prefix.length || linger) && (!Bun.which("sudo") || run(["sudo", "-v"]) !== 0))
  fail("缺少 sudo 权限，安装已终止。");
if (linger && run(["sudo", "--", "loginctl", "enable-linger", userInfo().username]) !== 0)
  fail("无法启用 linger，安装已终止。");
// The dedicated service account cannot administer packages.
if (dedicated && !skip && !(await offerHelpers(root ? "all" : "system"))) cancel();
if (run([...prefix, "/bin/sh", "deploy/provision.sh", target, process.execPath]) !== 0)
  fail("安装已终止，请检查上面的错误。");
ui.log.success(`已安装 ${launcher}`);
ui.log.info(
  `已安装 Bash、Zsh 和 Fish 补全。Bash 需启用 bash-completion。${user ? "Zsh 请在 compinit 前将用户数据目录下的 zsh/site-functions 加入 fpath。" : ""}`,
);
if (user && !process.env.PATH?.split(":").includes(join(homedir(), ".local/bin")))
  ui.log.warn("请将 $HOME/.local/bin 加入 PATH。");
if (!skip) {
  const result = run([launcher, "setup", "--install"]);
  if (result !== 0 && result !== 2) fail("初始化未完成，可重新运行 pia setup。");
  if (
    result === 0 &&
    (await ui.confirm({
      message: user ? "登录时自动启动并立即启用服务？" : "开机自动启动并立即启用服务？",
      initialValue: false,
    })) === true
  ) {
    if (run([...prefix, ...ctl, "enable", "--now", "pia.service"]) !== 0)
      fail("启用失败，请检查 systemd 权限。");
    if (run([...ctl, "is-active", "pia.service"]) !== 0) fail("服务未运行，请检查 pia logs。");
    ui.log.info(
      "服务已启动，渠道连接请用 pia doctor 或渠道 status 核对。已运行的服务不会自动重启。",
    );
  }
}
ui.outro(`配置：pia setup · 服务：${[...prefix, ...ctl].join(" ")} status pia`);
