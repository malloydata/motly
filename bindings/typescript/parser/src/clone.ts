import { MOTLYNode, MOTLYValue, isEnvRef, emptyProperties } from "../../interface/src/types";

/** Deep clone a MOTLYNode exactly, deleted markers and locations included. */
export function cloneNode(value: MOTLYNode): MOTLYNode {
  const result: MOTLYNode = {};

  if (value.deleted) result.deleted = true;

  if (value.eq !== undefined) {
    result.eq = Array.isArray(value.eq) ? value.eq.map(cloneNode) : cloneScalar(value.eq);
  }

  if (value.properties) {
    const props = emptyProperties();
    for (const key of Object.keys(value.properties)) {
      props[key] = cloneNode(value.properties[key]);
    }
    result.properties = props;
  }

  if (value.location) {
    result.location = {
      parseId: value.location.parseId,
      begin: { ...value.location.begin },
      end: { ...value.location.end },
    };
  }

  return result;
}

/**
 * Deep copy a live node as a reference copies it: deleted nodes are left out
 * at any depth, and every node keeps its location.
 */
export function copyLiveNode(node: MOTLYNode): MOTLYNode {
  const result: MOTLYNode = {};
  const eq = copyLiveValue(node.eq);
  if (eq !== undefined) result.eq = eq;

  if (node.properties) {
    const props = emptyProperties();
    for (const key of Object.keys(node.properties)) {
      const child = node.properties[key];
      if (!child.deleted) props[key] = copyLiveNode(child);
    }
    result.properties = props;
  }

  if (node.location) result.location = node.location;
  return result;
}

/** Deep copy a value as a reference copies it. */
export function copyLiveValue(eq: MOTLYValue | undefined): MOTLYValue | undefined {
  if (eq === undefined) return undefined;
  if (Array.isArray(eq)) return eq.map(copyLiveNode);
  return cloneScalar(eq);
}

function cloneScalar(eq: Exclude<MOTLYValue, MOTLYNode[]>): Exclude<MOTLYValue, MOTLYNode[]> {
  if (eq instanceof Date) return new Date(eq.getTime());
  if (isEnvRef(eq)) return { env: eq.env };
  return eq;
}
