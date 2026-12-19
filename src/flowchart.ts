/** Accept only a small Mermaid grammar. No free-form directives, links, entities or markup. */
export function plainFlowchart(value?: string): string | undefined {
  if (!value || value.length > 4096) return;
  const [header, ...lines] = value.trim().split(/\r?\n/).map(line => line.trim());
  if (!/^flowchart +(TD|TB|BT|LR|RL)$/.test(header ?? "")) return;
  const nodes = new Set<string>();
  let edges = 0;
  for (const line of lines) {
    if (!line) continue;
    const parts = line.split(/ *--> */);
    edges += parts.length - 1;
    for (const part of parts) {
      const node = /^([A-Za-z][A-Za-z0-9_]*)(?:\[(?:"[\p{L}\p{N} ,_-]+"|[\p{L}\p{N} ,_-]+)\])?$/u.exec(part);
      if (!node || /^(?:end|click|style|class|classDef|linkStyle|subgraph|direction|flowchart|graph)$/i.test(node[1]!)) return;
      nodes.add(node[1]!);
      if (nodes.size > 12) return;
    }
  }
  return edges ? value.trim() : undefined;
}
