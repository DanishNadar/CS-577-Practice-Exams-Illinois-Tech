// newest copy of each attempt wins, so progress from any device or tab survives a sync
export function mergeStates(base, incoming) {
  const attempts = { ...(base?.attempts || {}) };
  for (const [id, attempt] of Object.entries(incoming?.attempts || {})) {
    if (!attempts[id] || (attempt.updatedAt || 0) > (attempts[id].updatedAt || 0)) attempts[id] = attempt;
  }
  return { version: 1, attempts };
}
