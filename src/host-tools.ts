import { statfsSync } from "node:fs";
import { loadavg, uptime } from "node:os";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { compactionTool } from "./compaction";
import type { Inbox } from "./inbox";
import { version } from "./resources";
import { currentDebounce, wakeEnabled } from "./settings";
import { textResult as result } from "./tool-utils";

function diskStatus(path: string) {
  const disk = statfsSync(path);
  const used = disk.blocks - disk.bfree;
  return {
    availableBytes: disk.bavail * disk.bsize,
    totalBytes: disk.blocks * disk.bsize,
    usedPercent: (100 * used) / (used + disk.bavail),
  };
}

function serviceConfig(home: string) {
  try {
    return { debounceSeconds: currentDebounce(home), wakeEnabled: wakeEnabled(home) };
  } catch {
    return { error: "无法读取当前配置，请检查 settings.json。" };
  }
}

function serviceStatus(inbox: Inbox) {
  const home = inbox.home;
  return {
    version,
    uptimeSeconds: Math.floor(process.uptime()),
    rssBytes: process.memoryUsage.rss(),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    connection: inbox.connectionStatus(),
    queues: inbox.queueStatus(),
    config: home ? serviceConfig(home) : undefined,
    attachments: inbox.limits,
    dataDisk: home ? diskStatus(home) : undefined,
  };
}

export function hostTools(inbox: Inbox): ExtensionFactory {
  return (pi) => {
    compactionTool(pi);
    let userTurn = false;
    let legacyCheck = false;
    pi.on("before_agent_start", (event) => {
      userTurn = event.messageType !== "custom";
      legacyCheck = event.messageType === "custom" && event.message.customType === "pia:scheduled";
    });
    function control() {
      if (!userTurn || !inbox.models) throw Error("仅当前私聊可用");
      return inbox.models;
    }
    pi.registerTool({
      name: "system_status",
      label: "查看系统状态",
      description:
        "查询当前渠道、模型、思考等级、上下文占用、会话累计 Token、磁盘和负载。service=true 另查运行版本、进程、时区、连接、队列、下一次 Wake、配置和数据盘。models 传关键词或空串列出至多 20 个可用模型。",
      parameters: Type.Object({
        models: Type.Optional(Type.String({ maxLength: 200 })),
        service: Type.Optional(Type.Boolean()),
      }),
      async execute(_, args) {
        return result(
          JSON.stringify({
            session: legacyCheck ? undefined : inbox.models?.status(args.models),
            service: !legacyCheck && args.service ? serviceStatus(inbox) : undefined,
            root: diskStatus("/"),
            loadAverage: loadavg(),
            uptimeSeconds: uptime(),
          }),
        );
      },
    });
    pi.registerTool({
      name: "set_thinking",
      label: "调整思考等级",
      description:
        "调整本渠道主助理会话的思考等级，从下一次模型请求起持续生效，保留模型。可选等级见 system_status。",
      parameters: Type.Object({ level: Type.String({ minLength: 1 }) }),
      async execute(_, { level }) {
        return result(`思考等级：${control().thinking(level)}`);
      },
    });
    pi.registerTool({
      name: "set_model",
      label: "回复后切换模型",
      description:
        "仅用户明确要求时使用。成功回复后切换本渠道模型，结果另行通知。默认 assistant 保留对话；worker 和 wake 设置新任务与新唤醒的默认模型，auto 分别跟随 Pi 默认和 Worker。换供应商前确认用户授权发送相关上下文。",
      parameters: Type.Object({
        role: Type.Optional(
          Type.Union([Type.Literal("assistant"), Type.Literal("worker"), Type.Literal("wake")]),
        ),
        model: Type.String({ minLength: 3, maxLength: 512 }),
      }),
      async execute(_, { model, role = "assistant" }) {
        control().requestSwitch(model, role);
        return result(
          `已安排回复后将 ${role} 切换到 ${model}，尚未切换。同一角色以本轮最后一次设置为准。`,
        );
      },
    });
    pi.registerTool({
      name: "self_restart",
      label: "请求用户确认重启",
      description:
        "仅用户要求重启 pia 时调用。本轮成功回复后由宿主向本人单独询问，确认后检查所有渠道，忙时取消。不能代用户确认。更新完成后宿主会自动询问，无须重复请求。",
      parameters: Type.Object({}),
      async execute() {
        const models = control();
        if (!inbox.restart) throw Error("当前服务不支持自助重启，请管理员检查 systemd 服务。");
        models.restartRequested = true;
        return result("已安排询问，尚未确认或重启。");
      },
    });
    pi.registerTool({
      name: "self_update",
      label: "回复后安装 pia 更新",
      description:
        "仅用户明确要求安装 pia 最新正式版时使用。成功回复入队后后台安装，全渠道共用，不重启服务。结果另行汇报。",
      parameters: Type.Object({}),
      async execute() {
        const models = control();
        if (!["user", "system"].includes(process.env.PIA_SERVICE_SCOPE ?? ""))
          throw Error("请由原安装账户执行 pia update，不要尝试提权。");
        models.updateRequested = true;
        return result("已安排回复后检查并安装最新正式版，尚未执行。不会重启服务。");
      },
    });
    pi.registerTool({
      name: "self_reload",
      label: "回复后重载",
      description: "本轮成功回复后重载当前渠道的 Pi 配置、已发现的资源和 MCP。结果另行通知。",
      parameters: Type.Object({}),
      async execute() {
        control().reloadRequested = true;
        return result("已安排，尚未重载。");
      },
    });
  };
}
