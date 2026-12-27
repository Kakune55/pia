import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export function requestKey({ sessionManager }: ExtensionContext, callId: string) {
  return `${sessionManager.getSessionId()}:${sessionManager.getLeafId()}:${callId}`;
}

export function jsonResult(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }], details: data };
}

export const textResult = (text: string) => ({
  content: [{ type: "text" as const, text }],
  details: {},
});
