// Compare the full solver outputs, including optional fit data and transforms keyed by fragment.
export function compareRpmPlans(native, wasm) {
  let maxDelta = 0;
  let mismatch = null;

  function visit(left, right, path, key) {
    if (typeof left === 'number' && typeof right === 'number') {
      if (!Number.isFinite(left) || !Number.isFinite(right)) {
        mismatch ??= `${path}: non-finite value (${left} / ${right})`;
        return;
      }
      maxDelta = Math.max(maxDelta, Math.abs(left - right));
      if (/(?:Count|Index)$/.test(key) && left !== right) {
        mismatch ??= `${path}: ${left} / ${right}`;
      }
      return;
    }

    if (left instanceof Map && right instanceof Map) {
      for (const id of new Set([...left.keys(), ...right.keys()])) {
        const entryPath = `${path}[${JSON.stringify(id)}]`;
        if (!left.has(id) || !right.has(id)) mismatch ??= `${entryPath}: missing map entry`;
        else visit(left.get(id), right.get(id), entryPath, '');
      }
      return;
    }

    if (Array.isArray(left) && Array.isArray(right)) {
      if (left.length !== right.length) mismatch ??= `${path}: array lengths ${left.length} / ${right.length}`;
      for (let i = 0; i < Math.min(left.length, right.length); i++) {
        visit(left[i], right[i], `${path}[${i}]`, '');
      }
      return;
    }

    if (left && right && Object.getPrototypeOf(left) === Object.prototype && Object.getPrototypeOf(right) === Object.prototype) {
      for (const field of new Set([...Object.keys(left), ...Object.keys(right)])) {
        if (path === 'rpm' && field === 'solveMs') continue;
        const fieldPath = `${path}.${field}`;
        if (!Object.hasOwn(left, field) || !Object.hasOwn(right, field)) mismatch ??= `${fieldPath}: missing field`;
        else visit(left[field], right[field], fieldPath, field);
      }
      return;
    }

    if (left !== right) mismatch ??= `${path}: ${String(left)} / ${String(right)}`;
  }

  visit(native, wasm, 'rpm', '');
  return { maxDelta, mismatch };
}
