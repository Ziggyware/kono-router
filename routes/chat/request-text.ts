/** Bounded text projections used to classify and steer a chat request. */
export function userTextContext(messages: Array<{ role: string; content: unknown }>): { latest: string; corpus: string } {
  const texts = messages.filter((message) => message.role === "user")
    .map((message) => typeof message.content === "string" ? message.content : "");
  return { latest: texts.at(-1) ?? "", corpus: texts.join("\n").slice(-4_000) };
}
