import { afterEach, expect, setSystemTime, test } from "bun:test";
import { Secrets } from "../src/secrets";

const name = "TEST_TOKEN";
const request = { action: "request", name, reason: "demo" };
const confirm = { action: "confirm", name };
const renew = { ...request, action: "renew", ttl: 60 };
const list = { action: "list" };
const notices: string[] = [];
const s = new Secrets((text) => notices.push(text));
afterEach(() => {
  s.close();
  s.finish();
  setSystemTime();
  notices.length = 0;
});

function activate() {
  s.begin([1]);
  s.run(request);
  expect(s.capture(2, "value")).toContain("已收到 TEST_TOKEN");
  s.begin([2]);
  s.finish(3);
  s.delivered(3);
  s.capture(4, "可以");
  s.begin([4]);
  s.run(confirm);
}

test("bash distinguishes pending, renewable and destroyed secrets without exposing text", () => {
  const now = Date.now();
  setSystemTime(now);
  const use = () => s.environment([name]);
  expect(use).toThrow("已销毁或不存在");
  s.begin([1]);
  s.run(request);
  expect(use).toThrow("等待用户输入");
  s.capture(2, "private address");
  expect(use).toThrow("等待用户确认");
  s.begin([2]);
  s.finish(3);
  s.delivered(3);
  s.capture(4, "好");
  s.begin([4]);
  s.run(confirm);
  setSystemTime(now + 900000);
  expect(use).toThrow("已过期，可用 renew");
  expect(s.run(list)).toEqual([{ name, state: "expired", seconds: 7200 }]);
  s.run(renew);
  expect(use).toThrow("等待用户确认续期");
  s.run({ action: "discard", name });
  expect(use).toThrow("request 重新申请");
  expect(() => s.run(renew)).toThrow("已销毁或不存在");
});

test("only an owner text in the current batch after prompt delivery can confirm", () => {
  s.begin([1]);
  s.run(request);
  s.capture(2, "candidate");
  s.begin([2]);
  expect(() => s.run(confirm)).toThrow();
  s.finish(3);
  s.capture(4, "提前");
  s.delivered(3);
  s.capture(5, "引用", false);
  s.begin([4, 5]);
  expect(() => s.run(confirm)).toThrow();
  s.capture(6, "确认");
  expect(() => s.run(confirm)).toThrow();
  s.finish();
  expect(() => s.run(confirm)).toThrow();
  s.begin([6]);
  s.run(confirm);
  expect(s.environment([name])[name]).toBe("candidate");
  s.run({ action: "discard", name });
  expect(s.run(list)).toEqual([]);
});

test("timeouts are independent and late input is intercepted just once", () => {
  const now = Date.now();
  s.begin([1]);
  s.run(request);
  expect(() => s.run({ ...request, name: "OTHER" })).toThrow();
  setSystemTime(now + 301000);
  expect(s.capture(2, "late")).toContain("拦截");
  expect(notices[0]).toContain("过期");
  expect(s.capture(3, "chat")).toBeUndefined();
  s.run(request);
  setSystemTime(now + 600000);
  s.capture(4, "value");
  setSystemTime(now + 610000);
  expect(s.run(list)).toMatchObject([{ state: "confirm", seconds: 110 }]);
  setSystemTime(now + 720000);
  expect(s.run(list)).toEqual([]);
  expect(notices.at(-1)).toContain("丢弃");
  s.run(request);
  expect(s.capture(5, "取消")).toBe("");
  expect(s.run(list)).toEqual([]);
});

test("renewal needs fresh approval, never shortens validity, and respects retention", () => {
  const now = Date.now();
  setSystemTime(now);
  activate();
  s.run(renew);
  expect(() => s.run(confirm)).toThrow();
  s.finish(5);
  s.delivered(5);
  s.capture(6, "好");
  s.begin([6]);
  expect(s.run(confirm)).toMatchObject({ seconds: 900 });
  setSystemTime(now + 890000);
  s.run(renew);
  s.finish(7);
  s.delivered(7);
  setSystemTime(now + 901000);
  expect(() => s.environment([name])).toThrow();
  s.capture(8, "同意");
  s.begin([8]);
  expect(s.run(confirm)).toMatchObject({ seconds: 60 });
  expect(s.environment([name])[name]).toBe("value");
  setSystemTime(now + 8160000);
  s.run(renew);
  setSystemTime(now + 8162000);
  expect(s.run(list)).toEqual([]);
  expect(() => s.run(renew)).toThrow("已销毁或不存在");
});
