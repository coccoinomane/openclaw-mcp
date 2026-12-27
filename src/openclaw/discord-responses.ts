type Result = {
  runId?: string;
  terminalReply?: { disposition?: string; text?: string };
  payloads?: unknown;
  result?: { payloads?: unknown };
};
function finalText(result: Result) {
  const terminal = result.terminalReply;
  if (terminal && terminal.disposition !== 'visible') return;
  const payloads = result.result?.payloads ?? result.payloads;
  const parts = Array.isArray(payloads)
    ? payloads
        .filter(
          (p) =>
            typeof p?.text === 'string' &&
            !p.isReasoning &&
            !p.isError &&
            !p.isToolResult &&
            !p.isProgress
        )
        .map((p) => p.text as string)
        .filter((t) => t.trim() && t.trim() !== 'NO_REPLY')
    : [];
  const text = parts.length ? parts.join('\n\n') : terminal?.text;
  if (typeof text === 'string' && text.trim() && text.trim() !== 'NO_REPLY') return text;
}

// Keep answer bodies out of the durable operation journal and status-only reads.
export class DiscordResponses {
  private entries = new Map<
    string,
    { run: string; owner: string; text: string; ttl: NodeJS.Timeout }
  >();
  private remove(id: string) {
    const entry = this.entries.get(id);
    if (entry) clearTimeout(entry.ttl);
    this.entries.delete(id);
  }
  capture(id: string, run: string, owner: string, result: Result) {
    if (result.runId !== run) return;
    const text = finalText(result);
    if (!text || Buffer.byteLength(text) > 512 * 1024) return;
    this.remove(id);
    if (this.entries.size >= 128) this.remove(this.entries.keys().next().value!);
    const ttl = setTimeout(() => this.remove(id), 60 * 60 * 1000);
    ttl.unref();
    this.entries.set(id, { run, owner, text, ttl });
  }
  get(id: string, run: string, owner: string) {
    const entry = this.entries.get(id);
    return entry?.owner === owner && entry.run === run ? entry.text : undefined;
  }
}
