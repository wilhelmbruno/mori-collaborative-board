/**
 * Structural scoring for the MCP eval harness.
 *
 * Everything here reads the board *as stored by the server*. The model's own
 * claims ("done", "I connected A to B") never count. A task passes when the
 * expected nodes and edges exist, every edge is bound at both ends, the layout
 * is sane, and nothing extra was left behind.
 */

/** Trim, collapse whitespace, lowercase — the comparison form for labels. */
export function normalizeLabel(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().replace(/\s+/g, ' ').toLowerCase();
  return normalized || null;
}

/** A shape's label (server form is `{ text }`, older boards may use a string). */
export function elementLabel(element) {
  const raw = element?.text;
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object' && typeof raw.text === 'string') return raw.text;
  return null;
}

/** Bounding box of a rectangle, ellipse, text, or connector. */
export function elementBounds(element) {
  const number = (value, fallback = 0) =>
    typeof value === 'number' && Number.isFinite(value) ? value : fallback;

  if (Array.isArray(element?.points) && element.points.length > 0) {
    const xs = element.points.map((point) => number(point.x));
    const ys = element.points.map((point) => number(point.y));
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
  }
  if (element?.type === 'text') {
    const size = number(element.fontSize, 20);
    const lines = String(element.text ?? '').split('\n');
    return {
      x: number(element.x),
      y: number(element.y),
      width: number(element.width, Math.max(40, Math.max(...lines.map((line) => line.length)) * size * 0.55)),
      height: number(element.height, Math.max(size * 1.5, lines.length * size * 1.25)),
    };
  }
  if (element?.type === 'rectangle' || element?.type === 'ellipse') {
    return {
      x: number(element.x),
      y: number(element.y),
      width: number(element.width),
      height: number(element.height),
    };
  }
  return null;
}

function centerOf(element) {
  const bounds = elementBounds(element);
  if (!bounds) return null;
  return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
}

function isNodeShape(element) {
  return element?.type === 'rectangle' || element?.type === 'ellipse';
}

function countBy(items) {
  const counts = new Map();
  for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1);
  return counts;
}

function renderEdge(spec) {
  return `${spec.from} → ${spec.to}${spec.label ? ` (${spec.label})` : ''}`;
}

function overlapPairs(shapes) {
  const pairs = [];
  for (let i = 0; i < shapes.length; i += 1) {
    const a = shapes[i];
    const ab = elementBounds(a);
    if (!ab) continue;
    for (let j = i + 1; j < shapes.length; j += 1) {
      const b = shapes[j];
      const bb = elementBounds(b);
      if (!bb) continue;
      const ix = Math.min(ab.x + ab.width, bb.x + bb.width) - Math.max(ab.x, bb.x);
      const iy = Math.min(ab.y + ab.height, bb.y + bb.height) - Math.max(ab.y, bb.y);
      if (ix < 8 || iy < 8) continue;
      const smaller = Math.min(ab.width * ab.height, bb.width * bb.height);
      if (smaller <= 0) continue;
      // Ignore a small graze; flag real overlap (at least 10% of the smaller box).
      if ((ix * iy) / smaller < 0.1) continue;
      pairs.push(
        `${elementLabel(a) ?? a.id ?? '?'} × ${elementLabel(b) ?? b.id ?? '?'}`,
      );
    }
  }
  return pairs;
}

/**
 * Score one board against a task.
 *
 * `seedIds` are elements the harness created before the model ran; they are
 * excluded from node/edge/count checks but included in overlap checks, so a
 * diagram has to avoid pre-existing content.
 */
export function scoreBoard(board, task, { seedIds = [] } = {}) {
  const seed = new Set(seedIds);
  const all = Array.isArray(board?.elements) ? board.elements : [];
  const seeded = all.filter((element) => seed.has(element.id));
  const elements = all.filter((element) => !seed.has(element.id));
  const nodes = elements.filter(isNodeShape);
  const lines = elements.filter((element) => element?.type === 'line');

  // A task may name annotations it accepts (e.g. a text label for a group), so
  // a legitimate label is not counted as stray content. Text is never a node
  // or a connector, so this only affects the element count.
  const allowedText = new Set(
    (task.allowedTextLabels ?? []).map((label) => normalizeLabel(label)).filter(Boolean),
  );
  const ignoredText = elements.filter(
    (element) =>
      element?.type === 'text' &&
      (allowedText.has(normalizeLabel(elementLabel(element))) ||
        element.meta?.kind === 'diagram-container-label'),
  );
  const countedElements = elements.filter((element) => !ignoredText.includes(element));

  const labelsById = new Map();
  for (const node of nodes) {
    const label = normalizeLabel(elementLabel(node));
    if (label) labelsById.set(node.id, label);
  }

  /* -------------------------------- nodes -------------------------------- */

  const expectedLabels = (task.expectNodes ?? [])
    .map((label) => normalizeLabel(label))
    .filter(Boolean);
  const expectedCounts = countBy(expectedLabels);
  const actualLabels = nodes
    .map((node) => normalizeLabel(elementLabel(node)))
    .filter(Boolean);
  const actualCounts = countBy(actualLabels);

  const missingNodes = [];
  const duplicateNodes = [];
  for (const [label, expected] of expectedCounts) {
    const actual = actualCounts.get(label) ?? 0;
    if (actual < expected) missingNodes.push(`${label} (${actual}/${expected})`);
    else if (actual > expected) duplicateNodes.push(`${label} (${actual}/${expected})`);
  }
  const unexpectedNodes = [...actualCounts]
    .filter(([label]) => !expectedCounts.has(label))
    .map(([label, actual]) => `${label} (${actual})`);
  const unlabeledNodes = nodes.filter((node) => !normalizeLabel(elementLabel(node))).length;

  /* -------------------------------- edges -------------------------------- */

  const expectedEdges = (task.expectEdges ?? []).map(([from, to, label]) => ({
    from: normalizeLabel(from),
    to: normalizeLabel(to),
    label: normalizeLabel(label),
  }));

  const bindingLabel = (binding) =>
    binding && typeof binding.elementId === 'string'
      ? labelsById.get(binding.elementId) ?? null
      : null;
  const validBinding = (binding) => bindingLabel(binding) !== null;

  const matched = new Set();
  const missingEdges = [];
  for (const spec of expectedEdges) {
    const line = lines.find(
      (candidate) =>
        !matched.has(candidate.id) &&
        bindingLabel(candidate.startBinding) === spec.from &&
        bindingLabel(candidate.endBinding) === spec.to &&
        (!spec.label || normalizeLabel(elementLabel(candidate)) === spec.label),
    );
    if (line) matched.add(line.id);
    else missingEdges.push(renderEdge(spec));
  }

  const unbound = lines.filter(
    (line) => !validBinding(line.startBinding) || !validBinding(line.endBinding),
  );
  const describeEndpoint = (binding) => {
    if (!binding?.elementId) return 'unbound';
    return labelsById.get(binding.elementId) ?? 'unknown';
  };
  const extraLines = lines.filter((line) => !matched.has(line.id));
  const extraEdges = [
    ...new Set(
      extraLines.map(
        (line) => `${describeEndpoint(line.startBinding)} → ${describeEndpoint(line.endBinding)}`,
      ),
    ),
  ];

  /* ------------------------------ direction ------------------------------ */

  const firstCenterByLabel = new Map();
  for (const node of nodes) {
    const label = normalizeLabel(elementLabel(node));
    if (label && !firstCenterByLabel.has(label)) firstCenterByLabel.set(label, centerOf(node));
  }
  const directionFailures = [];
  if (task.expectDirection === 'right' || task.expectDirection === 'down') {
    for (const spec of expectedEdges) {
      const from = firstCenterByLabel.get(spec.from);
      const to = firstCenterByLabel.get(spec.to);
      if (!from || !to) continue; // missing nodes are reported separately
      if (task.expectDirection === 'right' && !(to.x > from.x + 10)) {
        directionFailures.push(`${spec.from} → ${spec.to} is not left-to-right`);
      }
      if (task.expectDirection === 'down' && !(to.y > from.y + 10)) {
        directionFailures.push(`${spec.from} → ${spec.to} is not top-to-bottom`);
      }
    }
  }

  /* -------------------------------- groups ------------------------------- */

  const groupFailures = [];
  for (const group of task.expectGroups ?? []) {
    const wanted = group.map((label) => normalizeLabel(label));
    const ids = wanted
      .map((label) => nodes.find((node) => normalizeLabel(elementLabel(node)) === label))
      .filter(Boolean)
      .map((node) => node.id);
    if (ids.length !== new Set(wanted).size) {
      groupFailures.push(`group [${group.join(', ')}] has missing nodes`);
      continue;
    }
    const groupIds = new Set(
      ids.map((id) => all.find((element) => element.id === id)?.groupId ?? null),
    );
    if (groupIds.size !== 1 || [...groupIds][0] === null) {
      groupFailures.push(`group [${group.join(', ')}] does not share a groupId`);
    }
  }

  /* --------------------------- counts / overlaps ------------------------- */

  const expectedCount = expectedLabels.length + expectedEdges.length;
  const actualCount = countedElements.length;
  const countOk = task.exactCount === false || actualCount === expectedCount;
  const overlaps = overlapPairs(all.filter(isNodeShape));

  const checks = {
    nodes: {
      ok:
        missingNodes.length === 0 &&
        duplicateNodes.length === 0 &&
        unexpectedNodes.length === 0 &&
        unlabeledNodes === 0,
      missing: missingNodes,
      duplicate: duplicateNodes,
      unexpected: unexpectedNodes,
      unlabeled: unlabeledNodes,
    },
    edges: {
      ok: missingEdges.length === 0 && unbound.length === 0 && extraLines.length === 0,
      missing: missingEdges,
      unbound: unbound.length,
      extra: extraEdges,
    },
    direction: { ok: directionFailures.length === 0, failures: directionFailures },
    layout: { ok: overlaps.length === 0, overlaps },
    groups: { ok: groupFailures.length === 0, failures: groupFailures },
    count: { ok: countOk, expected: expectedCount, actual: actualCount },
  };

  const failures = [];
  if (missingNodes.length) failures.push(`missing nodes: ${missingNodes.join(', ')}`);
  if (duplicateNodes.length) failures.push(`duplicate nodes: ${duplicateNodes.join(', ')}`);
  if (unexpectedNodes.length) failures.push(`unexpected nodes: ${unexpectedNodes.join(', ')}`);
  if (unlabeledNodes) failures.push(`${unlabeledNodes} unlabeled shape(s)`);
  if (missingEdges.length) failures.push(`missing edges: ${missingEdges.join(', ')}`);
  if (unbound.length) failures.push(`${unbound.length} unbound edge(s)`);
  if (extraEdges.length) {
    failures.push(`${extraLines.length} unexpected edge(s): ${extraEdges.slice(0, 4).join(', ')}`);
  }
  if (directionFailures.length) failures.push(`layout direction: ${directionFailures.join(', ')}`);
  if (overlaps.length) failures.push(`overlapping shapes: ${overlaps.join(', ')}`);
  if (groupFailures.length) failures.push(...groupFailures);
  if (!countOk) failures.push(`element count ${actualCount}, expected ${expectedCount}`);

  return {
    pass: Object.values(checks).every((check) => check.ok),
    checks,
    failures,
    stats: {
      elements: actualCount,
      allowedText: ignoredText.length,
      seeded: seeded.length,
      nodes: nodes.length,
      lines: lines.length,
      unboundEdges: unbound.length,
      extraEdges: extraLines.length,
      overlaps: overlaps.length,
      duplicateNodes: duplicateNodes.length,
      directionFailures: directionFailures.length,
    },
  };
}
