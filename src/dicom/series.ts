import type { Instance } from './parse';

/** One displayable image: a frame of an instance. */
export interface Slice {
  inst: Instance;
  frame: number;
}

export interface Series {
  uid: string;
  studyUID: string;
  number: number;
  description: string;
  modality: string;
  instances: Instance[];
  slices: Slice[];
}

export interface Study {
  uid: string;
  patientName: string;
  patientID: string;
  date: string;
  description: string;
  series: Series[];
}

function normal(o: NonNullable<Instance['orientation']>): [number, number, number] {
  const [a, b, c, d, e, f] = o;
  return [b * f - c * e, c * d - a * f, a * e - b * d];
}

/** Orders a series' instances along the scan axis, falling back to InstanceNumber, then file name. */
export function sortInstances(instances: Instance[]): Instance[] {
  const ref = instances.find((i) => i.orientation && i.position)?.orientation;
  const n = ref ? normal(ref) : undefined;
  const sameOrientation = !!n && instances.every((i) => i.position && i.orientation && i.orientation.every((v, k) => Math.abs(v - ref![k]) < 1e-3));
  const key = (i: Instance) => (sameOrientation ? i.position![0] * n![0] + i.position![1] * n![1] + i.position![2] * n![2] : 0);
  const byPosition = sameOrientation && new Set(instances.map((i) => key(i).toFixed(3))).size === instances.length;
  return [...instances].sort((a, b) => {
    if (byPosition) {
      // Head first: the slice furthest along the normal comes first in a typical axial stack.
      const d = key(b) - key(a);
      if (Math.abs(d) > 1e-6) return d;
    }
    if (a.instanceNumber !== b.instanceNumber) return a.instanceNumber - b.instanceNumber;
    return a.name.localeCompare(b.name, undefined, { numeric: true });
  });
}

/** Groups instances by study and series; instances without an image are ignored. */
export function groupStudies(instances: Instance[]): Study[] {
  const studies = new Map<string, Study>();
  const seriesMap = new Map<string, Series>();
  for (const inst of instances) {
    if (!inst.hasPixels) continue;
    let study = studies.get(inst.studyUID);
    if (!study) {
      study = {
        uid: inst.studyUID,
        patientName: inst.patientName,
        patientID: inst.patientID,
        date: inst.studyDate,
        description: inst.studyDescription,
        series: [],
      };
      studies.set(inst.studyUID, study);
    }
    const key = `${inst.studyUID}|${inst.seriesUID}`;
    let series = seriesMap.get(key);
    if (!series) {
      series = {
        uid: inst.seriesUID,
        studyUID: inst.studyUID,
        number: inst.seriesNumber,
        description: inst.seriesDescription,
        modality: inst.modality,
        instances: [],
        slices: [],
      };
      seriesMap.set(key, series);
      study.series.push(series);
    }
    // The same file dropped twice keeps one copy.
    if (!series.instances.some((i) => i.sopInstanceUID === inst.sopInstanceUID)) series.instances.push(inst);
  }
  for (const series of seriesMap.values()) {
    series.instances = sortInstances(series.instances);
    series.slices = series.instances.flatMap((inst) => Array.from({ length: inst.frames }, (_, frame) => ({ inst, frame })));
  }
  for (const study of studies.values()) study.series.sort((a, b) => a.number - b.number);
  return [...studies.values()];
}

/** "20240131" → "2024-01-31". */
export function formatDate(da: string): string {
  return /^\d{8}$/.test(da) ? `${da.slice(0, 4)}-${da.slice(4, 6)}-${da.slice(6, 8)}` : da;
}
