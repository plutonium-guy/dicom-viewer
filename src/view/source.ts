import type { Frame } from '../dicom/pixels';
import { formatDate, type Series, type Slice } from '../dicom/series';
import type { FrameCache } from './cache';
import type { Window } from './render';

/** How to display and label one image of a source. */
export interface ImageInfo {
  /** Stable id for per-image state such as measurements. */
  key: string;
  slope: number;
  intercept: number;
  inverted: boolean;
  /** [row spacing, column spacing] in mm. */
  spacing?: [number, number];
  window?: Window;
  /** Suffix for values under the cursor, e.g. " HU". */
  unit: string;
  text: { tl: string[]; tr: string[]; br: string[] };
}

/** Per-pixel label ids with an RGBA colour table (alpha 0 = transparent). */
export interface Overlay {
  labels: Uint8Array;
  colors: Uint8Array;
}

/** A scrollable stack of images: an original series, or a reformatted plane of a volume. */
export interface ImageSource {
  readonly count: number;
  /** Index to start at. */
  readonly initial: number;
  frame(i: number): Promise<Frame>;
  info(i: number): ImageInfo;
  prefetch?(i: number): void;
  /** Optional label overlay for image i. */
  overlay?(i: number): Overlay | null;
}

/** The images of a series as stored in the files. */
export class SeriesSource implements ImageSource {
  constructor(readonly series: Series, private cache: FrameCache) {}

  get count() {
    return this.series.slices.length;
  }

  get initial() {
    return Math.floor((this.count - 1) / 2);
  }

  slice(i: number): Slice {
    return this.series.slices[i];
  }

  frame(i: number) {
    return this.cache.get(this.slice(i));
  }

  prefetch(i: number) {
    for (const d of [1, -1, 2, -2, 3, -3]) {
      const s = this.series.slices[i + d];
      if (s && !this.cache.has(s)) this.cache.get(s).catch(() => {});
    }
  }

  info(i: number): ImageInfo {
    const { inst, frame } = this.slice(i);
    return {
      key: `${inst.sopInstanceUID}#${frame}`,
      slope: inst.slope,
      intercept: inst.intercept,
      inverted: inst.photometric.toUpperCase() === 'MONOCHROME1',
      spacing: inst.pixelSpacing,
      window: inst.windowCenter !== undefined && inst.windowWidth !== undefined ? { center: inst.windowCenter, width: inst.windowWidth } : undefined,
      unit: inst.modality === 'CT' ? ' HU' : '',
      text: {
        tl: [inst.patientName || 'Unnamed', inst.patientID && `ID ${inst.patientID}`, formatDate(inst.studyDate)].filter(Boolean) as string[],
        tr: [inst.modality + (inst.seriesDescription ? ` · ${inst.seriesDescription}` : ''), ...(inst.frames > 1 ? [`Frame ${frame + 1}`] : [])],
        br: [inst.position && inst.orientation ? `Loc ${inst.position[2].toFixed(1)} mm` : '', inst.sliceThickness ? `Thk ${inst.sliceThickness} mm` : ''].filter(Boolean),
      },
    };
  }
}
