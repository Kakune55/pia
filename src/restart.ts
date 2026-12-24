import type { Inbox } from "./inbox";

// Shared by all channels in this process. Approval is deliberately not persisted.
export class Restarts {
  private checks = new Map<Inbox, () => string | undefined>();
  constructor(private stop: () => void) {}

  register(inbox: Inbox, check: () => string | undefined) {
    this.checks.set(inbox, check);
    inbox.restart = new RestartApproval(inbox, this);
    inbox.db.transaction(() => {
      if (inbox.db.query("DELETE FROM restart_notice RETURNING id").get())
        inbox.notify(`pia 已重新启动，当前版本 ${process.env.PIA_VERSION ?? "source"}。`);
    })();
    return () => {
      this.checks.delete(inbox);
      inbox.restart = undefined;
    };
  }

  blocked() {
    for (const [inbox, check] of this.checks) {
      const reason = check();
      if (reason) return `${inbox.channel} ${reason}，本次不重启。请空闲后重新确认。`;
    }
  }

  commit(inbox: Inbox) {
    const reason = this.blocked();
    if (reason) return inbox.notify(reason);
    inbox.db.run("INSERT OR IGNORE INTO restart_notice VALUES (1)");
    this.stop();
  }
}

export class RestartApproval {
  private question?: number;
  private ack?: number;
  private expires = 0;
  private confirmed = false;
  constructor(
    private inbox: Inbox,
    private service: Restarts,
  ) {}

  blocked() {
    return this.service.blocked();
  }

  ask() {
    this.expires = 0;
    this.ack = undefined;
    this.question = this.inbox.notify(
      "现在重启 pia 吗？所有渠道会短暂断开，忙时取消。请在 2 分钟内单独回复「可以」或「确认重启」，其他回复取消本次请求。",
    )[0];
  }

  delivered(id: number, now = Date.now()) {
    this.expires = 0;
    if (id === this.question) {
      this.question = undefined;
      this.expires = now + 120000;
    } else if (id === this.ack) {
      this.ack = undefined;
      this.service.commit(this.inbox);
    }
  }

  // Called only after the adapter and Inbox have verified the private peer.
  accept(text: string, direct: boolean) {
    const active = this.expires > Date.now();
    this.expires = 0;
    this.confirmed = false;
    this.ack = undefined;
    if (
      !direct ||
      !/^(?:确认重启|可以重启|现在重启|重启吧|可以|好的|好|行|确认|同意)(?:\s*pia)?[。！!]?$/i.test(
        text,
      )
    )
      return false;
    if (!active) {
      if (text.startsWith("确认重启")) {
        this.inbox.notify("没有有效的重启请求。请先让助理安排重启。");
        return true;
      }
      return false;
    }
    this.confirmed = true;
    return true;
  }

  // Check after the complete batch has committed, then again after delivery.
  flush() {
    if (!this.confirmed) return;
    this.confirmed = false;
    const reason = this.blocked();
    if (reason) this.inbox.notify(reason);
    else this.ack = this.inbox.notify("已确认，准备重启 pia。启动后会在这里通知。")[0];
  }
}
