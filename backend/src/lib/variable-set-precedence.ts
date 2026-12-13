type VariableSet = Readonly<{
  id: string;
  name: string;
  priority: boolean | null;
  global: boolean | null;
  parentProjectId: string | null;
}>;

// Low to high; callers overlay later entries. HCP's priority order reverses
// scope AND ownership. https://developer.hashicorp.com/terraform/cloud-docs/variables#precedence
const scopeRank = {
  global: 0,
  organizationProject: 1,
  organizationWorkspace: 2,
  projectProject: 3,
  projectWorkspace: 4,
};

export function compareVariableSets(
  left: VariableSet,
  right: VariableSet,
  // eslint-disable-next-line @typescript-eslint/prefer-readonly-parameter-types -- Set has no rule-verifiable readonly form; the allow-lists are only read here
  workspaceSetIds: ReadonlySet<string>,
  // eslint-disable-next-line @typescript-eslint/prefer-readonly-parameter-types -- Set has no rule-verifiable readonly form; the allow-lists are only read here
  projectSetIds: ReadonlySet<string>,
): number {
  const rank = (set: VariableSet): number => {
    const projectScope = !workspaceSetIds.has(set.id) || (set.priority === true && projectSetIds.has(set.id));
    const scope =
      set.global === true
        ? "global"
        : set.parentProjectId === null
          ? projectScope
            ? "organizationProject"
            : "organizationWorkspace"
          : projectScope
            ? "projectProject"
            : "projectWorkspace";
    const ordinary = scopeRank[scope];
    return set.priority === true ? 10 - ordinary : ordinary;
  };
  // UTF-8 byte ordering matches Unicode code-point ordering, unlike localeCompare
  // or UTF-16 string comparison for supplementary characters.
  return rank(left) - rank(right) || compareCodePoints(right.name, left.name) || compareCodePoints(right.id, left.id);
}

/**
 * Deterministic code-point string comparison (issue #704). UTF-8 byte
 * ordering matches Unicode code-point ordering on every host, unlike
 * localeCompare, whose result depends on the runtime locale. Use this for
 * every precedence tie-break so workers, the agent payload and the UI
 * agree regardless of host locale.
 */
export function compareCodePoints(left: string, right: string): number {
  if (left === right) return 0;
  // IDs and ordinary names have identical UTF-16 and UTF-8 ordering. Only
  // surrogate code units require the full byte comparison during a sort.
  if (/[\uD800-\uDFFF]/.test(left) || /[\uD800-\uDFFF]/.test(right)) {
    return Buffer.compare(Buffer.from(left), Buffer.from(right));
  }
  return left < right ? -1 : 1;
}
