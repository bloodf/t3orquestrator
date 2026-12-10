// Compatibility facade. Domain rules and locked persistence keep separate dependencies.
export { FINAL, initialUnit, emptyState, unitOf, doneUnits, apply, reduce } from './domain/lifecycle/state.mjs';
export { assertNotArchiving, readState, readStateLocked, commitLocked, commit } from './infrastructure/ledger.mjs';
export { authorsOf } from './authors.mjs';
