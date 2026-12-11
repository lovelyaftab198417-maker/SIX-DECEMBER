export type MaskRaster = {
  width: number;
  height: number;
  binary: Uint8Array;
  soft: Uint8Array;
};

export type StepMaskArtifact = MaskRaster & {
  source: File;
  file: File;
};

export type SegmentArtifact = MaskRaster & {
  source: File;
  maskFile: File | null;
  segmentMap: Uint32Array;
};

export type ViewArtifacts<T> = Readonly<Record<string, T | undefined>>;
