import { setTimeout as pause } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { ImapFlow } from "imapflow";
import type { ChannelName } from "./channel";
import { type Events, mailEvent } from "./events";
import type { Inbox } from "./inbox";
import { imap, type MailAccount, MailError, mailAccount, mailboxKey, summary } from "./mail";

type Target = { events: Events; inbox: Inbox };
type Cursor = { validity: string; uid: number };

export class MailWatch {
  private targets = new Map<ChannelName, Target>();
  private stop?: AbortController;
  private state = "未监听";
  private key: string;
  constructor(
    private home: string,
    private account: MailAccount,
    private client = imap,
  ) {
    this.key = mailboxKey(account);
  }
  status() {
    const { address, channel, paused, smtp } = this.account;
    return {
      address,
      readOnly: !smtp,
      channel: paused ? "off" : (channel ?? "off"),
      state: this.state,
      available: [...this.targets.keys()],
    };
  }
  private get target() {
    return this.account.channel ? this.targets.get(this.account.channel) : undefined;
  }
  events() {
    if (!this.target) throw new MailError("先用 mail_manage 的 channel 指定已连接的投递渠道。");
    return this.target.events;
  }
  rules() {
    return this.target?.events.list().filter((r) => r.name === mailEvent) ?? [];
  }
  register(channel: ChannelName, inbox: Inbox, events: Events) {
    inbox.db.exec(
      `CREATE TABLE IF NOT EXISTS mail_cursor(account TEXT PRIMARY KEY,validity TEXT,uid INTEGER);
       CREATE TABLE IF NOT EXISTS mail_binding(id INTEGER PRIMARY KEY, account TEXT NOT NULL)`,
    );
    const target = { inbox, events };
    this.reconcile(target, channel === this.account.channel ? "active" : "inactive");
    this.targets.set(channel, target);
    if (channel === this.account.channel) this.start();
    return () => {
      this.targets.delete(channel);
      if (channel === this.account.channel) this.start();
    };
  }
  // mail.json is the commit point. On either side of a crash only the
  // configured channel may keep a rule, regardless of registration order.
  private reconcile(t: Target, mode: "active" | "inactive" | "prepare") {
    const db = t.inbox.db;
    db.transaction(() => {
      const bound = db
        .query<{ account: string }, []>("SELECT account FROM mail_binding WHERE id=1")
        .get();
      if (
        (mode !== "active" || bound?.account !== this.key) &&
        t.events.list().some((r) => r.name === mailEvent)
      ) {
        t.events.remove(mailEvent);
        if (mode === "active")
          t.inbox.notify(
            "邮箱账号已变化或旧规则缺少账号标识，已停用原邮件规则。请重新确认新邮件处理方式。",
          );
      }
      if (mode !== "inactive")
        db.run("INSERT OR REPLACE INTO mail_binding VALUES(1,?)", [this.key]);
      else db.run("DELETE FROM mail_binding");
    })();
  }
  route(channel: ChannelName | "off") {
    const old = this.target;
    const next = channel === "off" ? undefined : this.targets.get(channel);
    if (channel !== "off" && !next) throw new MailError("目标渠道未连接。");
    const stored = mailAccount(this.home);
    if (!isDeepStrictEqual(stored.account, this.account))
      throw new MailError("邮箱配置已变化，请重启服务。");
    const updated = {
      ...this.account,
      channel: channel === "off" ? this.account.channel : channel,
      paused: channel === "off",
    };
    if (next && !old && this.account.channel && this.account.channel !== channel)
      throw new MailError("原渠道未连接，无法迁移规则。请恢复连接或通过 pia mail setup 修改。");
    if (next && old && old !== next) {
      const rule = old.events.list().find((r) => r.name === mailEvent);
      if (rule?.action === "resume" && !rule.consumed)
        throw new MailError("续做任务绑定原渠道，请先处理等待规则。");
      if (
        old.inbox.db.query("SELECT 1 FROM arrivals WHERE name=? AND state='pending'").get(mailEvent)
      )
        throw new MailError("还有邮件事件等待分发，请稍后切换。");
      next.inbox.db.transaction(() => {
        this.reconcile(next, "prepare");
        const cursor = this.cursor(old);
        if (cursor) this.save(next, cursor);
        else next.inbox.db.run("DELETE FROM mail_cursor WHERE account=?", [this.key]);
        if (rule && !rule.consumed)
          next.events.create(mailEvent, rule.action, rule.instructions, false);
      })();
    } else if (next && !old) this.reconcile(next, "prepare");
    try {
      stored.save(updated);
    } catch (error) {
      if (next && next !== old) this.reconcile(next, "inactive");
      throw error;
    }
    this.account = updated;
    this.start();
    if (next && old && old !== next) {
      try {
        this.reconcile(old, "inactive");
      } catch {
        console.warn("pia: 邮件投递已切换，旧规则将在重新连接时清理。");
      }
    }
    return this.status();
  }
  private cursor(t: Target) {
    return t.inbox.db
      .query<Cursor, [string]>("SELECT validity,uid FROM mail_cursor WHERE account=?")
      .get(this.key);
  }
  private save(t: Target, cur: Cursor) {
    t.inbox.db.run("INSERT OR REPLACE INTO mail_cursor VALUES(?,?,?)", [
      this.key,
      cur.validity,
      cur.uid,
    ]);
  }
  private start() {
    this.stop?.abort();
    const t = this.target;
    this.state =
      this.account.paused || !this.account.channel ? "未监听" : t ? "连接中" : "等待渠道上线";
    if (!t || this.account.paused) return;
    this.stop = new AbortController();
    void this.listen(t, this.stop.signal).catch(() =>
      console.warn("pia: 邮箱监听停止，请检查邮箱配置。"),
    );
  }
  private async listen(t: Target, signal: AbortSignal) {
    let retry = 5000;
    while (!signal.aborted) {
      const c = this.client(this.account);
      const close = () => c.close();
      signal.addEventListener("abort", close, { once: true });
      try {
        await c.connect();
        await c.mailboxOpen("INBOX", { readOnly: true });
        let wake: () => void = () => {};
        let changed = false;
        const change = () => {
          changed = true;
          wake();
        };
        c.on("exists", change);
        c.on("close", change);
        while (!signal.aborted && c.usable) {
          changed = false;
          const ok = await this.sync(t, c, signal);
          if (signal.aborted) return;
          retry = 5000;
          this.state = ok ? (c.capabilities.has("IDLE") ? "IDLE" : "轮询") : "等待队列";
          if (!c.usable || (changed && ok)) continue;
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, ok ? 300000 : 60000);
            wake = () => {
              clearTimeout(timer);
              resolve();
            };
            // STATUS breaks IDLE after EXISTS or the periodic catch-up check.
            if (ok && c.capabilities.has("IDLE")) void c.idle().catch(close);
          });
        }
      } catch (e) {
        if (signal.aborted) return;
        if ((e as { authenticationFailed?: boolean })?.authenticationFailed) {
          this.state = "认证失败";
          t.inbox.notify(
            "邮箱认证失败，已暂停监听。请检查授权码并运行 pia mail test，修正后重启服务。",
          );
          return;
        }
      } finally {
        signal.removeEventListener("abort", close);
        close();
      }
      if (signal.aborted) return;
      this.state = "等待重连";
      await pause(retry, undefined, { signal }).catch(() => {});
      retry = Math.min(retry * 2, 300000);
    }
  }
  async sync(t: Target, c: ImapFlow, signal: AbortSignal) {
    const emit = t.events.receiver(mailEvent);
    const status = await c.status("INBOX", { uidValidity: true, uidNext: true });
    signal.throwIfAborted();
    if (status === false || !status.uidNext || !status.uidValidity) throw Error("无效邮箱进度");
    if (c.mailbox && c.mailbox.uidValidity !== status.uidValidity)
      throw Error("收件箱编号变化，需要重连。");
    const validity = String(status.uidValidity),
      last = status.uidNext - 1;
    const prev = this.cursor(t);
    if (!prev || prev.validity !== validity) {
      if (prev) t.inbox.notify("收件箱 UIDVALIDITY 已变更，已重新建立监听起点，请核查近期邮件。");
      this.save(t, { validity, uid: last });
      return true;
    }
    if (last <= prev.uid) return true;
    if (emit) {
      const ids = await c.search({ uid: `${prev.uid + 1}:${last}` }, { uid: true });
      signal.throwIfAborted();
      if (!ids) throw Error("邮箱同步失败");
      const batch = ids.sort((a, b) => a - b).slice(0, 30);
      if (batch.length) {
        const messages = await c.fetchAll(
          batch,
          { uid: true, envelope: true, size: true, internalDate: true },
          { uid: true },
        );
        signal.throwIfAborted();
        if (messages.length !== batch.length) throw Error("邮件列表已变化，请重新同步。");
        for (const m of messages.sort((a, b) => a.uid - b.uid)) {
          const ok = t.inbox.db.transaction(() => {
            const accepted = emit(
              summary(this.account, "INBOX", validity, m),
              `mail:${this.key}:${validity}:${m.uid}`,
            );
            if (accepted !== true) return accepted;
            this.save(t, { validity, uid: m.uid });
            return true;
          })();
          if (ok === "retired") {
            // Drop the entire observed window, including later IMAP batches.
            this.save(t, { validity, uid: last });
            return true;
          }
          if (!ok) return false;
        }
        if (ids.length > batch.length) return false;
      }
    }
    this.save(t, { validity, uid: last });
    return true;
  }
}
