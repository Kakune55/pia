import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export const channelNames = ["telegram", "wechat", "qq"] as const;
export type ChannelName = (typeof channelNames)[number];
export const marker = (home: string) => join(home, "state", "layout-v2");
export const modern = (home: string) => existsSync(marker(home));
export const pending = (home: string) => join(home, "state", "migrating");

// The new CLI can be installed while a 0.1 service is still using the old tree.
export function paths(home: string, v2 = modern(home)) {
  const channel = (name: ChannelName) => (v2 ? join(home, "channels", name) : home);
  const state = v2 ? join(home, "state") : home;
  const tool = join(home, v2 ? "tools/agent-browser" : "agent-browser");
  return {
    channel,
    account: (name: ChannelName) =>
      join(channel(name), name === "telegram" ? "telegram.env" : `${name}.json`),
    database: (name: ChannelName, id?: number) =>
      join(channel(name), name === "telegram" ? `telegram-${id}.sqlite` : `${name}.sqlite`),
    print: join(state, "usage-cli.jsonl"),
    check: join(state, "update-check.json"),
    index: join(home, v2 ? "cache/usage-index.sqlite" : "usage-index.sqlite"),
    tool,
    browser: v2 ? join(home, "browser") : tool,
    backups: join(home, "backups"),
    socket: (name: string) =>
      v2
        ? join(home, "run", `${name}.sock`)
        : join(home, name === "telegram" ? "" : name, "run", "admin.sock"),
  };
}

export function privateDir(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077)
    throw Error(`请检查目录所有者和权限（700）：${path}`);
}
