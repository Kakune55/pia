import { marked, type Token } from "marked";

export interface Entity {
  type: "bold" | "italic" | "strikethrough" | "code" | "pre" | "text_link";
  offset: number;
  length: number;
  url?: string;
  language?: string;
}

// Telegram and JS strings both measure offsets in UTF-16 code units.
export function formatReply(source: string, plain = false) {
  let text = "";
  const entities: Entity[] = [];
  function span(type: Entity["type"], content: () => void, extra: Partial<Entity> = {}) {
    const offset = text.length;
    content();
    const length = text.slice(offset).trimEnd().length;
    if (plain) {
      if (type === "text_link" && extra.url && text.slice(offset).trim() !== extra.url)
        text += `（${extra.url}）`;
      return;
    }
    if (length) entities.push({ type, offset, length, ...extra });
  }
  function render(tokens: Token[], depth = 0) {
    if (depth > 24) throw Error("Markdown nesting limit");
    for (const token of tokens) {
      const inner = () => render("tokens" in token ? (token.tokens ?? []) : [], depth + 1);
      switch (token.type) {
        case "paragraph":
        case "text":
          if (token.tokens) inner();
          else text += token.text;
          break;
        case "heading":
          if (plain) {
            text += "【";
            inner();
            text += "】";
            break;
          }
          span("bold", inner);
          break;
        case "strong":
          span("bold", inner);
          break;
        case "em":
          span("italic", inner);
          break;
        case "del":
          span("strikethrough", inner);
          break;
        case "codespan":
          span("code", () => {
            text += token.text;
          });
          break;
        case "code":
          span(
            "pre",
            () => {
              text += token.text;
            },
            { language: token.lang?.split(/\s/)[0] ?? "" },
          );
          break;
        case "link":
          if (/^https?:\/\//i.test(token.href) && URL.canParse(token.href))
            span("text_link", inner, { url: token.href });
          else text += token.raw;
          break;
        case "br":
          text += "\n";
          break;
        case "list": {
          let index = Number(token.start);
          for (const item of token.items) {
            if (text && !text.endsWith("\n")) text += "\n";
            text += token.ordered ? `${index++}. ` : "• ";
            render(item.tokens, depth + 1);
          }
          break;
        }
        case "table":
          if (plain && token.rows.length) {
            const headers = token.header.map((cell: { text: string }) => cell.text);
            for (const row of token.rows) {
              if (text && !text.endsWith("\n")) text += "\n";
              for (const [i, cell] of row.entries()) {
                text += i ? " · " : "• ";
                if (headers[i]) text += `${headers[i]}：`;
                render(cell.tokens, depth + 1);
              }
            }
            break;
          }
          span("pre", () => {
            text += token.raw.trimEnd();
          });
          break;
        default:
          text += token.raw;
          continue;
      }
      if (token.raw.endsWith("\n") && !text.endsWith("\n")) text += "\n";
    }
  }
  try {
    render(marked.lexer(source));
    if (!text.trim()) return { text: source, entities: [] };
    entities.sort((a, b) => a.offset - b.offset || b.length - a.length);
    return { text, entities };
  } catch {
    return { text: source, entities: [] };
  }
}

export function sliceEntities(entities: Entity[], start: number, end: number) {
  return entities
    .flatMap((e) => {
      const left = Math.max(e.offset, start);
      const right = Math.min(e.offset + e.length, end);
      return left < right ? [{ ...e, offset: left - start, length: right - left }] : [];
    })
    .slice(0, 100);
}
