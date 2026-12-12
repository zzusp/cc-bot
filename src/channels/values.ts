import type { InboundMessage } from "./types.ts";

export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

export function fields(value: unknown): Record<string, unknown> { return record(value) ?? {}; }

export function text(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string" && value.length > 0);
}

export function timestamp(...values: unknown[]): number {
  for (const value of values) {
    if (typeof value !== "string" && typeof value !== "number") continue;
    const number = Number(value);
    if (Number.isFinite(number) && number > 0) return number < 10 ** 11 ? number * 1000 : number;
    const parsed = Date.parse(String(value));
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

export function localReplyTo(message: InboundMessage | undefined): string | undefined {
  return message && (message.replyToConversationId === undefined || message.replyToConversationId === message.conversationId)
    ? message.replyTo : undefined;
}
