import { fitImageToRamProfile, RAM_LIMITS, resolveRamProfile, type RamProfile } from './ram-profile';
import type { SegmentArtifact, StepMaskArtifact } from './reconstruction-artifacts';

/** Safe, deterministic repairs shared by Steps 1–5. It never changes engine algorithms. */
export type AutoFixIssue = { code: string; message: string; fixed: boolean };
export type AutoFixReport = { ok: boolean; issues: AutoFixIssue[] };

export async function fitStepOneInput(file: File, profile: RamProfile): Promise<{ file: File; report: AutoFixReport }> {
  const selected = resolveRamProfile(profile);
  const limits = RAM_LIMITS[selected];
  const fitted = await fitImageToRamProfile(file, limits, file.name);
  const changed = fitted.size !== file.size;
  return { file: fitted, report: { ok: true, issues: changed ? [{ code: 'PIXEL_LIMIT', message: `Fitted to ${selected} RAM profile.`, fixed: true }] : [] } };
}

export function validateMask(source: File, artifact: StepMaskArtifact | undefined): AutoFixReport {
  if (!artifact) return { ok: false, issues: [{ code: 'MASK_MISSING', message: 'Step 2 mask is missing.', fixed: false }] };
  if (artifact.source !== source) return { ok: false, issues: [{ code: 'SOURCE_IDENTITY', message: 'Mask source identity does not match the fitted source.', fixed: false }] };
  if (artifact.width * artifact.height !== artifact.binary.length || artifact.binary.length !== artifact.soft.length)
    return { ok: false, issues: [{ code: 'MASK_DIMENSIONS', message: 'Binary and soft masks are not aligned.', fixed: false }] };
  if (!artifact.binary.some(value => value > 0)) return { ok: false, issues: [{ code: 'EMPTY_MASK', message: 'Mask contains no foreground pixels.', fixed: false }] };
  return { ok: true, issues: [] };
}

export function validateSegments(source: File, artifact: SegmentArtifact | undefined): AutoFixReport {
  if (!artifact) return { ok: false, issues: [{ code: 'SEGMENTS_MISSING', message: 'Step 3 segment map is missing.', fixed: false }] };
  if (artifact.source !== source || artifact.maskFile === null) return { ok: false, issues: [{ code: 'SEGMENT_IDENTITY', message: 'Segment source or mask identity is invalid.', fixed: false }] };
  const pixels = artifact.width * artifact.height;
  if (artifact.segmentMap.length !== pixels || artifact.binary.length !== pixels || artifact.soft.length !== pixels)
    return { ok: false, issues: [{ code: 'SEGMENT_DIMENSIONS', message: 'Segment map and masks are not aligned.', fixed: false }] };
  if (!artifact.segmentMap.some(id => id > 0)) return { ok: false, issues: [{ code: 'EMPTY_SEGMENTS', message: 'Segment map contains no foreground segment.', fixed: false }] };
  return { ok: true, issues: [] };
}

/** Reserved extension point for the future Linux connector. */
export function linuxPortHook(_payload: unknown): AutoFixReport {
  return { ok: false, issues: [{ code: 'LINUX_PORT_RESERVED', message: 'Linux connector port is reserved and not connected.', fixed: false }] };
}
