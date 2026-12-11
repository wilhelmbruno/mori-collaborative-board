/**
 * Mermaid flowchart import (a practical subset).
 *
 * Supported:
 *   flowchart TD | TB | BT | LR | RL   (graph is accepted as a synonym)
 *   A[Label]  A(Label)  A((Label))  A{Label}  A["quoted label"]
 *   A --> B    A --- B    A -.-> B    A ==> B    A -->|label| B
 *   chains:    A --> B --> C
 *   A standalone node declaration on its own line.
 *
 * Ignored (rather than rejected) so real-world diagrams still import:
 * `subgraph`/`end`, `classDef`, `class`, `style`, `linkStyle`, `click`,
 * `direction`, accessibility lines, `%%` comments, and `&` fan-out (only the
 * nearest node takes part in the edge).
 */

import type {
  DiagramContainerSpec,
  DiagramDirection,
  DiagramEdgeSpec,
  DiagramNodeSpec,
  DiagramShape,
  DiagramSpec,
} from './diagram.js';

export interface ParsedMermaid extends DiagramSpec {
  direction: DiagramDirection;
  nodes: DiagramNodeSpec[];
  edges: DiagramEdgeSpec[];
  containers: DiagramContainerSpec[];
}

const HEADER = /^(?:graph|flowchart)\s+(TB|TD|BT|RL|LR)\b/i;
const IGNORED =
  /^(?:subgraph|end\b|classDef|class\s|style\s|linkStyle|click\s|direction\s|accTitle|accDescr)/;

/** `node`, `edge operator`, or `|label|`. Node keys start alphanumeric so `---` is never a node. */
const TOKEN =
  /([A-Za-z0-9_][A-Za-z0-9_.-]*(?:[ \t]*(?:\[\[[^\]]*\]\]|\[[^\]]*\]|\(\([^)]*\)\)|\([^)]*\)|\{[^}]*\}))?)|(-{2,3}>|-{2,3}|-\.+->|={2,3}>|={2,3}|--[ox])|\|([^|]*)\|/g;

const NODE =
  /^([A-Za-z0-9_][A-Za-z0-9_.-]*)\s*(?:\(\(([^)]*)\)\)|\(([^)]*)\)|\[\[([^\]]*)\]\]|\[([^\]]*)\]|\{([^}]*)\})?$/;

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseNode(token: string): { key: string; label: string; shape: DiagramShape } {
  const text = token.trim();
  const match = NODE.exec(text);
  if (!match) return { key: text, label: text, shape: 'rectangle' };
  const key = match[1] ?? text;
  const round = match[2] ?? match[3];
  const square = match[5];
  const label = unquote(round ?? match[4] ?? square ?? match[6] ?? key);
  return { key, label: label || key, shape: round !== undefined ? 'ellipse' : 'rectangle' };
}

/** Parse a Mermaid flowchart. Throws when no nodes can be found. */
export function parseMermaid(source: string): ParsedMermaid {
  let direction: DiagramDirection = 'down';
  const nodes = new Map<string, DiagramNodeSpec>();
  const edges: DiagramEdgeSpec[] = [];

  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('%%')) continue;

    const header = HEADER.exec(line);
    if (header) {
      const value = (header[1] ?? 'TD').toUpperCase();
      direction = value === 'LR' || value === 'RL' ? 'right' : 'down';
      continue;
    }
    if (IGNORED.test(line)) continue;

    let pendingFrom: string | null = null;
    let pendingLabel: string | undefined;
    let pendingArrow = true;
    let last: string | null = null;

    for (const match of line.matchAll(TOKEN)) {
      if (match[1] !== undefined) {
        const node = parseNode(match[1]);
        const existing = nodes.get(node.key);
        if (!existing) {
          nodes.set(node.key, node);
        } else if (node.label !== node.key) {
          existing.label = node.label; // `A[Label]` refines a previously bare reference
          existing.shape = node.shape;
        }
        last = node.key;
        if (pendingFrom) {
          edges.push({
            from: pendingFrom,
            to: node.key,
            ...(pendingLabel ? { label: pendingLabel } : {}),
            arrow: pendingArrow,
          });
          pendingFrom = null;
          pendingLabel = undefined;
          pendingArrow = true;
        }
      } else if (match[2] !== undefined) {
        if (last) {
          pendingFrom = last;
          pendingArrow = match[2].includes('>') || match[2] === '--x' || match[2] === '--o';
          pendingLabel = undefined;
        }
      } else if (match[3] !== undefined) {
        pendingLabel = unquote(match[3]) || undefined;
      }
    }
  }

  if (nodes.size === 0) {
    throw new Error('no Mermaid nodes found — expected `flowchart TD` plus `A[Label] --> B[Label]` lines');
  }
  return { direction, nodes: [...nodes.values()], edges, containers: [] };
}
