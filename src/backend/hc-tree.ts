import { type HcAppLayoutNode } from "./hc-types.js";

export interface HcLeafInfo {
  paneId: string;
  terminalId?: string;
  label?: string;
  node: HcAppLayoutNode;
}

export function getNodeTerminal(
  node: HcAppLayoutNode | undefined,
): string | undefined {
  if (!node) return undefined;
  return node.content?.terminal ?? node.terminalId ?? node.terminal;
}

export function isContainerNode(node: HcAppLayoutNode | undefined): boolean {
  if (!node) return false;
  if (
    (node.type === "row" || node.type === "column") &&
    Array.isArray(node.children) &&
    node.children.length > 0
  ) {
    return true;
  }
  return Boolean(
    (node.type === "split" || node.first || node.second) &&
    (node.first || node.second),
  );
}

/**
 * Checks whether a leaf node matches `targetPaneId`, comparing `node.id`,
 * the leaf's terminal address, and any synthesized fallback ID (`${tabId}:p0`).
 */
export function leafMatchesPaneId(
  node: HcAppLayoutNode,
  targetPaneId: string,
  fallbackId?: string,
): boolean {
  if (node.id && node.id === targetPaneId) return true;
  const term = getNodeTerminal(node);
  if (term && term === targetPaneId) return true;
  if (fallbackId && fallbackId === targetPaneId) return true;
  return false;
}

/** Collects every leaf in a tab layout tree in visual order. */
export function collectLeafNodes(
  node: HcAppLayoutNode | undefined,
  fallbackId: string,
): HcLeafInfo[] {
  if (!node) return [];
  if (
    (node.type === "row" || node.type === "column") &&
    Array.isArray(node.children) &&
    node.children.length > 0
  ) {
    const out: HcLeafInfo[] = [];
    node.children.filter(Boolean).forEach((child, idx) => {
      out.push(...collectLeafNodes(child, `${fallbackId}:${idx}`));
    });
    return out;
  }
  if (node.type === "split" || node.first || node.second) {
    const out: HcLeafInfo[] = [];
    if (node.first)
      out.push(...collectLeafNodes(node.first, `${fallbackId}:0`));
    if (node.second)
      out.push(...collectLeafNodes(node.second, `${fallbackId}:1`));
    return out;
  }
  const terminalId = getNodeTerminal(node);
  const paneId = node.id || terminalId || fallbackId;
  return [
    {
      paneId,
      ...(terminalId ? { terminalId } : {}),
      ...(node.label ? { label: node.label } : {}),
      node,
    },
  ];
}

export function findLeafTerminal(
  node: HcAppLayoutNode | undefined,
  targetPaneId?: string,
  fallbackId = "tab:p0",
): string | undefined {
  const leaves = collectLeafNodes(node, fallbackId);
  if (!targetPaneId) return leaves[0]?.terminalId;
  return leaves.find((leaf) =>
    leafMatchesPaneId(leaf.node, targetPaneId, leaf.paneId),
  )?.terminalId;
}

export function collectLeafTerminals(
  node: HcAppLayoutNode | undefined,
  out: string[] = [],
): string[] {
  for (const leaf of collectLeafNodes(node, "tab:p0")) {
    if (leaf.terminalId) out.push(leaf.terminalId);
  }
  return out;
}

/** Ensures a tab's root node is always a valid row/column/split container. */
export function normalizeTabRoot(
  node: HcAppLayoutNode,
  tabId: string,
): HcAppLayoutNode {
  if (isContainerNode(node)) {
    const copy: HcAppLayoutNode = { ...node };
    delete copy.size;
    if (!copy.id) copy.id = tabId;
    return copy;
  }
  const leafCopy: HcAppLayoutNode = { ...node };
  delete leafCopy.size;
  return {
    id: tabId,
    type: "row",
    children: [leafCopy],
  };
}

export function splitLeafInTree(
  node: HcAppLayoutNode | undefined,
  targetPaneId: string,
  direction: "right" | "down",
  newPaneId: string,
  newTerminalId: string,
  fallbackId = "tab:p0",
): { updated: HcAppLayoutNode; split: boolean } {
  const newLeaf: HcAppLayoutNode = {
    id: newPaneId,
    size: { weight: 1 },
    content: { terminal: newTerminalId },
  };
  const wantType = direction === "right" ? "row" : "column";

  if (!node) {
    return {
      updated: {
        type: wantType,
        children: [newLeaf],
      },
      split: true,
    };
  }

  if (
    (node.type === "row" || node.type === "column") &&
    Array.isArray(node.children) &&
    node.children.length > 0
  ) {
    const nextChildren: HcAppLayoutNode[] = [];
    let didSplit = false;
    node.children.filter(Boolean).forEach((child, idx) => {
      const childFallback = `${fallbackId}:${idx}`;
      if (
        !didSplit &&
        !isContainerNode(child) &&
        leafMatchesPaneId(child, targetPaneId, childFallback)
      ) {
        didSplit = true;
        if (node.type === wantType) {
          const halfWeight = Math.max(0.1, Number(child.size?.weight ?? 1) / 2);
          nextChildren.push(
            { ...child, size: { ...child.size, weight: halfWeight } },
            { ...newLeaf, size: { weight: halfWeight } },
          );
        } else {
          nextChildren.push({
            type: wantType,
            size: child.size ?? { weight: 1 },
            children: [
              { ...child, size: { weight: 1 } },
              { ...newLeaf, size: { weight: 1 } },
            ],
          });
        }
        return;
      }
      if (!didSplit) {
        const sub = splitLeafInTree(
          child,
          targetPaneId,
          direction,
          newPaneId,
          newTerminalId,
          childFallback,
        );
        if (sub.split) {
          didSplit = true;
          nextChildren.push(sub.updated);
          return;
        }
      }
      nextChildren.push(child);
    });
    return {
      updated: didSplit ? { ...node, children: nextChildren } : node,
      split: didSplit,
    };
  }

  if (node.type === "split" || node.first || node.second) {
    if (node.first) {
      const subFirst = splitLeafInTree(
        node.first,
        targetPaneId,
        direction,
        newPaneId,
        newTerminalId,
        `${fallbackId}:0`,
      );
      if (subFirst.split) {
        return {
          updated: { ...node, first: subFirst.updated },
          split: true,
        };
      }
    }
    if (node.second) {
      const subSecond = splitLeafInTree(
        node.second,
        targetPaneId,
        direction,
        newPaneId,
        newTerminalId,
        `${fallbackId}:1`,
      );
      if (subSecond.split) {
        return {
          updated: { ...node, second: subSecond.updated },
          split: true,
        };
      }
    }
    return { updated: node, split: false };
  }

  if (leafMatchesPaneId(node, targetPaneId, fallbackId)) {
    return {
      updated: {
        type: wantType,
        size: node.size ?? { weight: 1 },
        children: [
          { ...node, size: { weight: 1 } },
          { ...newLeaf, size: { weight: 1 } },
        ],
      },
      split: true,
    };
  }

  return { updated: node, split: false };
}

export function removeLeafFromTree(
  node: HcAppLayoutNode | undefined,
  targetPaneId: string,
  fallbackId = "tab:p0",
): { updated: HcAppLayoutNode | undefined; removed: boolean } {
  if (!node) return { updated: undefined, removed: false };

  if (
    (node.type === "row" || node.type === "column") &&
    Array.isArray(node.children) &&
    node.children.length > 0
  ) {
    const kept: HcAppLayoutNode[] = [];
    let removed = false;
    node.children.filter(Boolean).forEach((child, idx) => {
      if (!removed) {
        const sub = removeLeafFromTree(
          child,
          targetPaneId,
          `${fallbackId}:${idx}`,
        );
        if (sub.removed) {
          removed = true;
          if (sub.updated) kept.push(sub.updated);
          return;
        }
      }
      kept.push(child);
    });
    if (!removed) return { updated: node, removed: false };
    if (kept.length === 0) return { updated: undefined, removed: true };
    if (kept.length === 1) {
      const only = kept[0]!;
      return {
        updated: node.size ? { ...only, size: node.size } : only,
        removed: true,
      };
    }
    return { updated: { ...node, children: kept }, removed: true };
  }

  if (node.type === "split" || node.first || node.second) {
    if (node.first) {
      const subFirst = removeLeafFromTree(
        node.first,
        targetPaneId,
        `${fallbackId}:0`,
      );
      if (subFirst.removed) {
        if (!subFirst.updated) {
          const promoted = node.second;
          return {
            updated:
              promoted && node.size
                ? { ...promoted, size: node.size }
                : promoted,
            removed: true,
          };
        }
        return {
          updated: { ...node, first: subFirst.updated },
          removed: true,
        };
      }
    }
    if (node.second) {
      const subSecond = removeLeafFromTree(
        node.second,
        targetPaneId,
        `${fallbackId}:1`,
      );
      if (subSecond.removed) {
        if (!subSecond.updated) {
          const promoted = node.first;
          return {
            updated:
              promoted && node.size
                ? { ...promoted, size: node.size }
                : promoted,
            removed: true,
          };
        }
        return {
          updated: { ...node, second: subSecond.updated },
          removed: true,
        };
      }
    }
    return { updated: node, removed: false };
  }

  if (leafMatchesPaneId(node, targetPaneId, fallbackId)) {
    return { updated: undefined, removed: true };
  }

  return { updated: node, removed: false };
}

function swapLeafContents(a: HcAppLayoutNode, b: HcAppLayoutNode): void {
  const termA = getNodeTerminal(a);
  const termB = getNodeTerminal(b);
  const contentA = a.content
    ? { ...a.content }
    : termA
      ? { terminal: termA }
      : undefined;
  const contentB = b.content
    ? { ...b.content }
    : termB
      ? { terminal: termB }
      : undefined;
  const labelA = a.label;
  const labelB = b.label;

  delete a.terminalId;
  delete a.terminal;
  delete b.terminalId;
  delete b.terminal;

  if (contentB) a.content = contentB;
  else delete a.content;
  if (contentA) b.content = contentA;
  else delete b.content;

  if (labelB !== undefined) a.label = labelB;
  else delete a.label;
  if (labelA !== undefined) b.label = labelA;
  else delete b.label;
}

export function swapLeavesInTree(
  node: HcAppLayoutNode | undefined,
  paneA: string,
  paneB: string,
  fallbackId = "tab:p0",
): boolean {
  const leaves = collectLeafNodes(node, fallbackId);
  const leafA = leaves.find((l) => leafMatchesPaneId(l.node, paneA, l.paneId));
  const leafB = leaves.find((l) => leafMatchesPaneId(l.node, paneB, l.paneId));
  if (!leafA || !leafB || leafA.node === leafB.node) return false;
  swapLeafContents(leafA.node, leafB.node);
  return true;
}

export function swapNeighborInTree(
  node: HcAppLayoutNode | undefined,
  paneId: string,
  direction: "left" | "right" | "up" | "down",
  fallbackId = "tab:p0",
): boolean {
  const leaves = collectLeafNodes(node, fallbackId);
  if (leaves.length < 2) return false;
  const idx = leaves.findIndex((l) =>
    leafMatchesPaneId(l.node, paneId, l.paneId),
  );
  if (idx < 0) return false;
  const step = direction === "left" || direction === "up" ? -1 : 1;
  const neighborIdx = (idx + step + leaves.length) % leaves.length;
  if (neighborIdx === idx) return false;
  swapLeafContents(leaves[idx]!.node, leaves[neighborIdx]!.node);
  return true;
}

/**
 * Adjusts split weights or ratio for `targetPaneId` in `direction`.
 * `right`/`down` grows the pane when it is before the divider (or shrinks when
 * after); `left`/`up` moves the divider toward left/top.
 */
export function resizeLeafInTree(
  node: HcAppLayoutNode | undefined,
  targetPaneId: string,
  direction: "left" | "right" | "up" | "down",
  amount = 0.1,
  fallbackId = "tab:p0",
): boolean {
  if (!node) return false;
  const wantAxis =
    direction === "left" || direction === "right" ? "row" : "column";
  const positiveMove = direction === "right" || direction === "down";

  if (
    (node.type === "row" || node.type === "column") &&
    Array.isArray(node.children) &&
    node.children.length > 0
  ) {
    const children = node.children.filter(Boolean);
    for (let i = 0; i < children.length; i++) {
      if (
        resizeLeafInTree(
          children[i],
          targetPaneId,
          direction,
          amount,
          `${fallbackId}:${i}`,
        )
      ) {
        return true;
      }
    }
    if (node.type === wantAxis && children.length >= 2) {
      const childIndex = children.findIndex((child, idx) =>
        collectLeafNodes(child, `${fallbackId}:${idx}`).some((leaf) =>
          leafMatchesPaneId(leaf.node, targetPaneId, leaf.paneId),
        ),
      );
      if (childIndex >= 0) {
        const dividerIdx =
          childIndex < children.length - 1 ? childIndex : childIndex - 1;
        const leftChild = children[dividerIdx]!;
        const rightChild = children[dividerIdx + 1]!;
        const wLeft = Math.max(0.1, Number(leftChild.size?.weight ?? 1) || 1);
        const wRight = Math.max(0.1, Number(rightChild.size?.weight ?? 1) || 1);
        const total = wLeft + wRight;
        const delta = (positiveMove ? 1 : -1) * Math.max(0.02, amount) * total;
        const nextLeft = Math.min(total - 0.1, Math.max(0.1, wLeft + delta));
        const nextRight = Math.max(0.1, total - nextLeft);
        leftChild.size = {
          ...leftChild.size,
          weight: Number(nextLeft.toFixed(3)),
        };
        rightChild.size = {
          ...rightChild.size,
          weight: Number(nextRight.toFixed(3)),
        };
        return true;
      }
    }
    return false;
  }

  if (node.type === "split" || node.first || node.second) {
    if (
      node.first &&
      resizeLeafInTree(
        node.first,
        targetPaneId,
        direction,
        amount,
        `${fallbackId}:0`,
      )
    ) {
      return true;
    }
    if (
      node.second &&
      resizeLeafInTree(
        node.second,
        targetPaneId,
        direction,
        amount,
        `${fallbackId}:1`,
      )
    ) {
      return true;
    }
    const splitAxis = node.direction === "down" ? "column" : "row";
    if (splitAxis === wantAxis && node.first && node.second) {
      const inFirst = collectLeafNodes(node.first, `${fallbackId}:0`).some(
        (leaf) => leafMatchesPaneId(leaf.node, targetPaneId, leaf.paneId),
      );
      const inSecond = collectLeafNodes(node.second, `${fallbackId}:1`).some(
        (leaf) => leafMatchesPaneId(leaf.node, targetPaneId, leaf.paneId),
      );
      if (inFirst || inSecond) {
        const cur = Math.min(
          0.9,
          Math.max(0.1, Number(node.ratio ?? 0.5) || 0.5),
        );
        const delta = (positiveMove ? 1 : -1) * Math.max(0.02, amount);
        node.ratio = Number(
          Math.min(0.9, Math.max(0.1, cur + delta)).toFixed(3),
        );
        return true;
      }
    }
    return false;
  }

  return false;
}
