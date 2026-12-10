const idsOf = (units) => units.map((u) => u.id);

export function literalPrefix(glob) {
  const i = glob.search(/[*?]/);
  return i < 0 ? glob : glob.slice(0, i);
}

function globsOverlap(a, b) {
  const [pa, pb] = [literalPrefix(a), literalPrefix(b)];
  // ponytail: prefix comparison over-reports overlap (e.g. src/a/*.js vs src/a/*.css); exact glob intersection if it blocks real plans.
  return pa.startsWith(pb) || pb.startsWith(pa);
}

export function findCycle(units) {
  const deps = new Map(units.map((u) => [u.id, (u.deps ?? []).filter((d) => idsOf(units).includes(d))]));
  const state = new Map();
  const stack = [];
  const visit = (id) => {
    if (state.get(id) === 'done') return null;
    if (state.get(id) === 'open') return stack.slice(stack.indexOf(id));
    state.set(id, 'open');
    stack.push(id);
    for (const d of deps.get(id)) {
      const c = visit(d);
      if (c) return c;
    }
    stack.pop();
    state.set(id, 'done');
    return null;
  };
  for (const id of deps.keys()) {
    const c = visit(id);
    if (c) return c;
  }
  return null;
}

function ancestors(units, id) {
  const byId = new Map(units.map((u) => [u.id, u]));
  const seen = new Set();
  const walk = (x) => (byId.get(x)?.deps ?? []).forEach((d) => { if (!seen.has(d)) { seen.add(d); walk(d); } });
  walk(id);
  return seen;
}

// done: ids of units the ledger has integrated or dropped; they run no more, so they hold no paths
export function overlapErrors(units, done) {
  const errs = [];
  const anc = new Map(units.map((u) => [u.id, ancestors(units, u.id)]));
  units.forEach((a, i) => units.slice(i + 1).forEach((b) => {
    if (done.has(a.id) || done.has(b.id) || anc.get(a.id).has(b.id) || anc.get(b.id).has(a.id)) return;
    for (const ga of a.paths ?? []) {
      const gb = (b.paths ?? []).find((g) => globsOverlap(ga, g));
      if (gb !== undefined) { errs.push(`units ${a.id} and ${b.id} may run in parallel but their paths overlap (${ga} vs ${gb})`); return; }
    }
  }));
  return errs;
}

export function topoOrder(units) {
  const order = [];
  const left = [...units];
  while (left.length) {
    const i = left.findIndex((u) => (u.deps ?? []).every((d) => order.includes(d)));
    order.push(left.splice(i, 1)[0].id);
  }
  return order;
}

export function readyUnits(plan, doneIds) {
  const done = new Set(doneIds);
  return plan.units
    .filter((u) => !done.has(u.id) && (u.deps ?? []).every((d) => done.has(d)))
    .map((u) => u.id);
}
