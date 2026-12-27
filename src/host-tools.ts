import { statfsSync } from "node:fs";
import { loadavg, uptime } from "node:os";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { compactionTool } from "./compaction";
import type { Inbox } from "./inbox";
import { textResult as result } from "./tool-utils";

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
        "查询当前渠道、模型、思考等级、上下文占用、会话累计 Token、磁盘和负载。可选 models 传关键词或空串列出至多 20 个可用模型。",
      parameters: Type.Object({ models: Type.Optional(Type.String({ maxLength: 200 })) }),
      async execute(_, args) {
        const disk = statfsSync("/");
        const used = disk.blocks - disk.bfree;
        return result(
          JSON.stringify({
            session: legacyCheck ? undefined : inbox.models?.status(args.models),
            root: {
              availableBytes: disk.bavail * disk.bsize,
              totalBytes: disk.blocks * disk.bsize,
              usedPercent: (100 * used) / (used + disk.bavail),
            },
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
      label: "回复后切换主模型",
      description:
        "仅用户明确要求时使用。成功回复后切换当前私聊主模型，保留历史，结果另行通知。换供应商会将后续上下文发给新供应商，先确认授权。",
      parameters: Type.Object({ model: Type.String({ minLength: 3, maxLength: 512 }) }),
      async execute(_, { model }) {
        control().requestSwitch(model);
        return result(`已安排回复后切换到 ${model}，尚未切换。`);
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
