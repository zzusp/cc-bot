export interface Turn {
  objective: string;
  message: string;
  evidence?: readonly string[];
}

const encode = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function formatTurn({ objective, message, evidence = [] }: Turn): string {
  return [
    `<objective>${encode(objective)}</objective>`,
    `<message>${encode(message)}</message>`,
    ...evidence.map(value => `<reference>${encode(value)}</reference>`)
  ].join("\n");
}
