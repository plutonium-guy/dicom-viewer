import { decodeFrame, type Frame } from '../dicom/pixels';
import type { Slice } from '../dicom/series';

const BUDGET = 384 * 1024 * 1024;

/** Decoded frames, least recently used evicted first once the byte budget is exceeded. */
export class FrameCache {
  private entries = new Map<string, { promise: Promise<Frame>; bytes: number }>();
  private total = 0;

  private key(slice: Slice) {
    return `${slice.inst.sopInstanceUID}#${slice.frame}`;
  }

  get(slice: Slice): Promise<Frame> {
    const key = this.key(slice);
    const hit = this.entries.get(key);
    if (hit) {
      this.entries.delete(key);
      this.entries.set(key, hit);
      return hit.promise;
    }
    const entry = { promise: decodeFrame(slice.inst, slice.frame), bytes: 0 };
    this.entries.set(key, entry);
    entry.promise.then(
      (frame) => {
        entry.bytes = frame.data.byteLength;
        this.total += entry.bytes;
        this.evict();
      },
      () => this.entries.delete(key),
    );
    return entry.promise;
  }

  /** Resolved frame if already decoded, without starting work. */
  has(slice: Slice): boolean {
    return this.entries.has(this.key(slice));
  }

  clear() {
    this.entries.clear();
    this.total = 0;
  }

  private evict() {
    for (const [key, entry] of this.entries) {
      if (this.total <= BUDGET) break;
      this.entries.delete(key);
      this.total -= entry.bytes;
    }
  }
}
