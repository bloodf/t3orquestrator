// Read-only evidence for retained allocations. Absence never supplies completion proof.
import { readGateArtifact, artifactRetentionReason } from '../artifacts.mjs';

export function inspectGateArtifact(repo, dir) {
  const reason = artifactRetentionReason(repo, dir);
  try {
    const record = readGateArtifact(repo, dir);
    return { ...record, status: record.state.phase === 'disposed' ? 'DISPOSED' : 'UNKNOWN',
      reason, missingProof: record.state.phase === 'disposed' ? [] : [
        'Original allocation owner and authority are required for disposal.',
        'Observed normal foreground completion or an exact scope verifier is required.',
        'Every reader must be released; directory identity, HEAD and all checkout data must be verified.',
      ] };
  } catch (error) {
    return { status: 'UNKNOWN', reason, missingProof: [error.message] };
  }
}
