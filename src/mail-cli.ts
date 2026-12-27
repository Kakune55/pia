import { rmSync } from "node:fs";
import { join } from "node:path";
import * as ui from "@clack/prompts";
import { type ChannelName, channelLabels, channelNames } from "./channel";
import { addressPattern, connected, type MailAccount, mailAccount, smtp } from "./mail";

async function verify(a: MailAccount) {
  await connected(a, undefined, async (c) => {
    await c.mailboxOpen("INBOX", { readOnly: true });
    console.log(`IMAP 登录成功 · ${c.capabilities.has("IDLE") ? "支持 IDLE" : "每 5 分钟轮询"}`);
  });
  if (a.smtp) {
    await smtp(a).verify();
    console.log("SMTP 登录成功，未发送邮件。");
  }
}
export async function mailCLI(home: string, args: string[]) {
  const cmd = args[0];
  if (args.length !== 1 || !cmd || !["setup", "status", "test", "remove"].includes(cmd)) {
    console.log("pia mail setup | status | test | remove");
    if (cmd && cmd !== "--help") process.exitCode = 1;
    return;
  }
  if (cmd === "remove" || cmd === "setup") {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      console.error("请在交互终端中配置邮箱。");
      process.exitCode = 1;
      return;
    }
  }
  if (cmd === "remove") {
    const confirmed = await ui.confirm({
      message: "删除本地邮箱配置？服务器邮件不受影响。",
      initialValue: false,
    });
    if (ui.isCancel(confirmed)) return "cancelled";
    if (confirmed) {
      rmSync(join(home, "mail.json"), { force: true });
      console.log("已移除配置，请重启服务生效。");
      return "changed";
    }
    return;
  }
  const { account, save } = mailAccount(home);
  if (cmd !== "setup") {
    if (!account) {
      console.log("未配置邮箱。");
      if (cmd === "test") process.exitCode = 1;
    } else if (cmd === "test") await verify(account);
    else
      console.log(
        `${account.address} · IMAP ${account.imap.host}:${account.imap.port} · ${account.smtp ? `SMTP ${account.smtp.host}:${account.smtp.port}` : "只读"} · ${account.channel && !account.paused ? channelLabels[account.channel] : "不监听"}`,
      );
    return;
  }
  const cancelled = Symbol();
  async function ask<T>(prompt: Promise<T | symbol>) {
    const answer = await prompt;
    if (ui.isCancel(answer)) throw cancelled;
    return answer as Exclude<T, symbol>;
  }
  const text = (message: string, initialValue?: string) =>
    ask(ui.text({ message, initialValue, validate: (v) => (!v?.trim() ? "不能为空" : undefined) }));
  async function server(protocol: string, port: number, previous?: MailAccount["imap"]) {
    const host = await text(`${protocol} 服务器`, previous?.host);
    const n = await ask(
      ui.text({
        message: `${protocol} 端口`,
        initialValue: String(previous?.port ?? port),
        validate: (v) =>
          !v || !/^\d+$/.test(v) || Number(v) < 1 || Number(v) > 65535 ? "端口无效" : undefined,
      }),
    );
    return { host: host.trim(), port: Number(n) };
  }
  try {
    const address = await ask(
      ui.text({
        message: "邮箱地址",
        initialValue: account?.address,
        validate: (v) => (!v || !addressPattern.test(v) ? "请输入邮箱地址" : undefined),
      }),
    );
    const previous = account?.address === address ? account : undefined;
    const imap = await server("IMAP", 993, previous?.imap);
    const outgoing = (await ask(
      ui.confirm({
        message: "启用 SMTP 发送？",
        initialValue: !!previous?.smtp,
        active: "启用",
        inactive: "只读",
      }),
    ))
      ? await server("SMTP", 465, previous?.smtp)
      : undefined;
    const user = await text("登录用户名", previous?.user ?? address);
    const password = await ask(
      ui.password({ message: "密码或应用授权码", validate: (v) => (!v ? "不能为空" : undefined) }),
    );
    const channel = await ask(
      ui.select<ChannelName | "off">({
        message: "新邮件事件投递渠道（规则在聊天中设置）",
        initialValue: previous?.paused ? "off" : (previous?.channel ?? "off"),
        options: [
          { value: "off" as const, label: "不监听" },
          ...channelNames.map((value) => ({ value, label: channelLabels[value] })),
        ],
      }),
    );
    const next = {
      address,
      user,
      password,
      imap,
      smtp: outgoing,
      channel: channel === "off" ? undefined : channel,
    };
    await verify(next);
    save(next);
    console.log("邮箱配置已保存，请重启服务生效。");
    if (next.channel)
      console.log(
        `重启后可在${channelLabels[next.channel]}里设置通知规则，例如「有新邮件就通知我」。`,
      );
    return "changed";
  } catch (e) {
    if (e !== cancelled) throw e;
    return "cancelled";
  }
}
