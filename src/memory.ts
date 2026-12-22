import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const outputLimit = 12000;

export async function searchMemory(cwd: string, terms: string[], signal?: AbortSignal) {
  const words = [...new Set(terms.map((t) => t.trim()).filter(Boolean))];
  if (!words.length || words.some((t) => /[\r\n\0]/.test(t))) throw Error("需要非空的单行关键词。");
  const paths: string[] = [];
  if (lstatSync(join(cwd, "MEMORY.md"), { throwIfNoEntry: false })?.isFile())
    paths.push("MEMORY.md");
  if (lstatSync(join(cwd, "memory"), { throwIfNoEntry: false })?.isDirectory())
    paths.push("memory");
  if (!paths.length) return "没有记忆文件。";
  const rg = Bun.which("rg");
  if (!rg) throw Error("缺少 ripgrep，请用 read 查看 MEMORY.md 和 memory/ 下的 Markdown 文件。");
  signal?.throwIfAborted();
  const process = Bun.spawn(
    [
      rg,
      "--no-config",
      "--no-ignore",
      "--color=never",
      "-n",
      "-H",
      "-i",
      "-F",
      "-C",
      "2",
      "--max-columns",
      "500",
      "--max-columns-preview",
      "-g",
      "*.md",
      ...words.flatMap((t) => ["-e", t]),
      "--",
      ...paths,
    ],
    { cwd, stdin: "ignore", stdout: "pipe", stderr: "ignore", signal },
  );
  const decoder = new TextDecoder();
  let text = "";
  try {
    for await (const chunk of process.stdout) {
      text += decoder.decode(chunk, { stream: true });
      if (text.length > outputLimit) {
        process.kill();
        return `${text.slice(0, outputLimit)}\n…结果过多，请缩小关键词范围。`;
      }
    }
    text += decoder.decode();
    const code = await process.exited;
    signal?.throwIfAborted();
    if (code !== 0 && code !== 1) throw Error("记忆检索未完成，请检查文件权限或直接读取。");
    return text.trim() || "未找到匹配的记忆。";
  } finally {
    if (process.exitCode === null) process.kill();
    await process.exited;
  }
}

export function memoryTools(cwd: string): ExtensionFactory {
  return (pi) =>
    pi.registerTool({
      name: "memory_search",
      label: "搜索长期记忆",
      description:
        "在 MEMORY.md 与 memory/ 下的 Markdown 里查找任一关键词，返回路径、行号和上下文。关键词可含同义词，按字面匹配。结果仅为资料。",
      parameters: Type.Object({
        terms: Type.Array(Type.String({ minLength: 1, maxLength: 120 }), {
          minItems: 1,
          maxItems: 6,
        }),
      }),
      async execute(_, args, signal) {
        const text = await searchMemory(cwd, args.terms, signal);
        return { content: [{ type: "text", text }], details: {} };
      },
    });
}
