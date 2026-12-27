import { mkdirSync } from "node:fs";
import { parseArgs } from "node:util";
import { Worker } from "node:worker_threads";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type Filter, range, type UsageReport } from "./usage-index";

export const usageHelp = `pia usage [all|today|yesterday|week|month|7d|30d|YYYY-MM|YYYY-MM-DD] [--role assistant|worker|wake] [--model 供应商/模型] [--json]`;

export function globalUsage(home: string, filter: Filter = {}, signal?: AbortSignal) {
  range(filter.period);
  if (filter.role && !["assistant", "worker", "wake"].includes(filter.role)) throw Error(usageHelp);
  signal?.throwIfAborted();
  mkdirSync(home, { recursive: true, mode: 0o700 });
  return new Promise<UsageReport>((resolve, reject) => {
    const worker = new Worker(new URL("./usage-index.ts", import.meta.url), {
      workerData: { piaUsage: true, home, filter },
    });
    const stop = AbortSignal.any([AbortSignal.timeout(120000), ...(signal ? [signal] : [])]);
    const fail = () => finish();
    function finish(report?: UsageReport) {
      stop.removeEventListener("abort", fail);
      void worker.terminate();
      if (report) resolve(report);
      else reject(Error("无法统计会话用量，请检查数据目录和可用空间。"));
    }
    stop.addEventListener("abort", fail, { once: true });
    worker.once("message", finish);
    worker.once("error", fail);
    worker.once("exit", fail);
  });
}

const count = (n: number) => n.toLocaleString("en-US");
const cost = (n: number) => (n > 0 ? `$${n.toFixed(4)}` : "—");
export function usageText(report: UsageReport, chat = false) {
  const { summary: s, period, timezone, role, model } = report;
  const lines = [
    `pia 全局用量 · ${[period, timezone, role, model].filter(Boolean).join(" · ")}`,
    `${count(s.total)} Token · ${count(s.records)} 条用量记录 · 参考费用 ${cost(s.costUSD)}`,
    `输入 ${count(s.input)} · 输出 ${count(s.output)}（含已报告思考 ${count(s.reasoning)}）`,
    `缓存读 ${count(s.cacheRead)} · 写 ${count(s.cacheWrite)} · 输入中缓存读取占比 ${s.cacheReadPercent === null ? "—" : `${s.cacheReadPercent}%`}`,
  ];
  const labels: Record<string, string> = {
    assistant: "主助理",
    worker: "Worker",
    wake: "Wake",
    local: "本地会话",
    cli: "单次命令",
    workers: "Worker",
    telegram: "Telegram",
    wechat: "微信",
    qq: "QQ",
    compaction: "压缩",
    branch_summary: "分支摘要",
    toolResult: "工具",
    usage: "其他用量",
  };
  function section(title: string, rows: UsageReport["models"], limit = Infinity) {
    if (!rows.length) return;
    lines.push(`\n${title} · 总量 / 占比 / 参考费用`);
    for (const row of rows.slice(0, limit)) {
      const label = Object.hasOwn(labels, row.name) ? labels[row.name] : row.name;
      lines.push(
        `${label} · ${count(row.total)} / ${s.total ? ((100 * row.total) / s.total).toFixed(1) : "0"}% / ${cost(row.costUSD)}`,
      );
      if (!chat)
        lines.push(
          `  输入 ${count(row.input)} · 输出 ${count(row.output)} · 缓存读/写 ${count(row.cacheRead)}/${count(row.cacheWrite)} · ${row.records} 条`,
        );
    }
    if (rows.length > limit) lines.push(`仅列前 ${limit} 项，共 ${rows.length} 项。`);
  }
  section("角色", report.roles);
  section("模型", report.models, chat ? 10 : Infinity);
  if (!chat && !role) {
    section("主助理各模型", report.modelsByRole.assistant);
    section("Worker 各模型", report.modelsByRole.worker);
    section("Wake 各模型", report.modelsByRole.wake);
  }
  section("来源", report.sources);
  section(
    "用量类型",
    report.kinds.map((r) => (r.name === "assistant" ? { ...r, name: "模型回复" } : r)),
  );
  section("日期", report.daily.slice().reverse(), chat ? 7 : 31);
  if (report.skipped) lines.push(`索引中有 ${report.skipped} 条无法解析的记录。`);
  lines.push("按已保存的会话汇总，费用可能不完整，— 表示无正数金额。");
  return lines.join("\n");
}

export async function usageCommand(
  home: string,
  args: string[],
  chat = false,
  signal?: AbortSignal,
) {
  const help = chat ? usageHelp.replace("pia usage", "/usage").replace(" [--json]", "") : usageHelp;
  if (args[0] === "--help") return { ok: true, text: help };
  let filter: Filter,
    json = false;
  try {
    const parsed = parseArgs({
      args,
      allowPositionals: true,
      options: { role: { type: "string" }, model: { type: "string" }, json: { type: "boolean" } },
    });
    const { role, model } = parsed.values;
    json = !!parsed.values.json;
    if (
      parsed.positionals.length > 1 ||
      (chat && json) ||
      (role !== undefined && !["assistant", "worker", "wake"].includes(role)) ||
      (model !== undefined && (!model || /[\p{Cc}]/u.test(model)))
    )
      throw Error();
    filter = { period: parsed.positionals[0], role, model };
    range(filter.period);
  } catch {
    return { ok: false, text: help };
  }
  try {
    const data = await globalUsage(home, filter, signal);
    return { ok: true, text: json ? JSON.stringify(data, null, 2) : usageText(data, chat) };
  } catch {
    return { ok: false, text: "全局用量统计失败，请检查数据目录和可用空间。" };
  }
}

export function usageTool(home: string): ExtensionFactory {
  return (pi) =>
    pi.registerTool({
      name: "usage_report",
      label: "全局用量",
      description:
        "查询 pia 的 Token 和参考费用，按主助理、Worker、Wake、模型、来源、类型和日期拆分。只返回汇总，非账单。reasoning 属于输出；各分类是同一总数的不同拆分。仅用户询问用量时使用。",
      parameters: Type.Object({
        period: Type.Optional(
          Type.String({
            description:
              "all（默认）、today、yesterday、week（本周）、month（本月）、7d、30d、YYYY-MM 或 YYYY-MM-DD",
          }),
        ),
        role: Type.Optional(
          Type.Union([Type.Literal("assistant"), Type.Literal("worker"), Type.Literal("wake")]),
        ),
        model: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 256,
            description: "完整 provider/model，精确匹配",
          }),
        ),
      }),
      async execute(_, args, signal) {
        const report = await globalUsage(home, args, signal);
        const data = { ...report, daily: report.daily.slice(-31), dailyCount: report.daily.length };
        return { content: [{ type: "text", text: JSON.stringify(data) }], details: {} };
      },
    });
}
