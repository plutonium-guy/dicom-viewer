import dcmjs from 'dcmjs';
import { TS } from './parse';

const { DicomDict, DicomMetaDictionary } = dcmjs.data;

export interface SampleFile {
  name: string;
  bytes: Uint8Array;
}

interface Ellipsoid {
  c: [number, number, number];
  r: [number, number, number];
  hu: number;
  /** Rotation about the scan axis, in degrees. */
  a?: number;
}

/**
 * A synthetic head in normalised coordinates (x right, y anterior→posterior, z inferior→superior),
 * painted in order so later shapes sit inside earlier ones.
 */
const HEAD: Ellipsoid[] = [
  { c: [0, 0.02, 0], r: [0.76, 0.93, 0.9], hu: 45 }, // scalp
  { c: [0, 0.02, 0], r: [0.71, 0.88, 0.86], hu: 1200 }, // skull
  { c: [0, 0.03, 0.02], r: [0.65, 0.82, 0.8], hu: 38 }, // gray matter
  { c: [0, 0.05, 0.08], r: [0.5, 0.66, 0.6], hu: 28 }, // white matter
  { c: [-0.12, -0.02, 0.14], r: [0.06, 0.3, 0.16], hu: 6, a: -14 }, // lateral ventricles
  { c: [0.12, -0.02, 0.14], r: [0.06, 0.3, 0.16], hu: 6, a: 14 },
  { c: [0, 0.14, 0.04], r: [0.02, 0.1, 0.12], hu: 6 }, // third ventricle
  { c: [0, -0.62, -0.55], r: [0.22, 0.16, 0.16], hu: -950 }, // frontal sinus
  { c: [-0.3, -0.86, -0.45], r: [0.13, 0.11, 0.12], hu: 18 }, // eyes
  { c: [0.3, -0.86, -0.45], r: [0.13, 0.11, 0.12], hu: 18 },
  { c: [-0.3, -0.9, -0.45], r: [0.05, 0.04, 0.05], hu: 70 }, // lenses
  { c: [0.3, -0.9, -0.45], r: [0.05, 0.04, 0.05], hu: 70 },
  { c: [0.34, 0.3, 0.3], r: [0.09, 0.09, 0.09], hu: 72 }, // hyperdense lesion
  { c: [-0.36, 0.38, -0.16], r: [0.06, 0.07, 0.06], hu: 12 }, // hypodense lesion
];

function huAt(x: number, y: number, z: number): number {
  let hu = -1000;
  for (const e of HEAD) {
    let dx = x - e.c[0];
    let dy = y - e.c[1];
    if (e.a) {
      const t = (e.a * Math.PI) / 180;
      [dx, dy] = [dx * Math.cos(t) + dy * Math.sin(t), -dx * Math.sin(t) + dy * Math.cos(t)];
    }
    const q = (dx / e.r[0]) ** 2 + (dy / e.r[1]) ** 2 + ((z - e.c[2]) / e.r[2]) ** 2;
    if (q <= 1) hu = e.hu;
  }
  return hu;
}

/** Deterministic noise so the sample (and tests) are reproducible. */
function rng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

export interface SampleOptions {
  size?: number;
  slices?: number;
  patientName?: string;
}

/** Builds a CT series of a head phantom as standard DICOM files (Explicit VR Little Endian). */
export function makeSampleSeries({ size = 256, slices = 40, patientName = 'PHANTOM^HEAD' }: SampleOptions = {}): SampleFile[] {
  const spacing = 230 / size;
  const thickness = 4;
  const studyUID = '2.25.276153849620184237102857634172309458821';
  const seriesUID = '2.25.276153849620184237102857634172309458822';
  const frameOfReference = '2.25.276153849620184237102857634172309458823';
  const noise = rng(42);
  const files: SampleFile[] = [];

  for (let s = 0; s < slices; s++) {
    // Slice 1 is the top of the head.
    const z = 1 - ((s + 0.5) / slices) * 2;
    const px = new Uint16Array(size * size);
    const step = 2 / size;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        // 2×2 supersampling softens edges like a real scanner's partial-volume effect.
        let hu = 0;
        for (const oy of [0.25, 0.75]) for (const ox of [0.25, 0.75]) hu += huAt((x + ox) * step - 1, (y + oy) * step - 1, z);
        hu /= 4;
        hu += hu > -900 ? (noise() + noise() - 1) * 7 : 0;
        px[y * size + x] = Math.max(0, Math.round(hu + 1024));
      }
    }
    const sop = `2.25.27615384962018423710285763417230945${(9000 + s).toString()}`;
    const zmm = (slices / 2 - s) * thickness;
    const dataset = {
      SpecificCharacterSet: 'ISO_IR 100',
      ImageType: ['ORIGINAL', 'PRIMARY', 'AXIAL'],
      SOPClassUID: '1.2.840.10008.5.1.4.1.1.2',
      SOPInstanceUID: sop,
      StudyDate: '20240315',
      SeriesDate: '20240315',
      AcquisitionDate: '20240315',
      ContentDate: '20240315',
      StudyTime: '101500',
      SeriesTime: '101700',
      ContentTime: '101700',
      AccessionNumber: 'ACC123456',
      Modality: 'CT',
      Manufacturer: 'Synthetic',
      InstitutionName: 'Phantom General Hospital',
      ReferringPhysicianName: 'Example^Referrer',
      StationName: 'CT-DEMO-1',
      StudyDescription: 'Head phantom (synthetic)',
      SeriesDescription: 'Axial 4mm',
      OperatorsName: 'Example^Operator',
      PatientName: patientName,
      PatientID: 'SAMPLE-001',
      PatientBirthDate: '19700101',
      PatientSex: 'O',
      PatientAge: '054Y',
      BodyPartExamined: 'HEAD',
      SliceThickness: thickness,
      KVP: 120,
      StudyInstanceUID: studyUID,
      SeriesInstanceUID: seriesUID,
      StudyID: '1',
      SeriesNumber: 2,
      InstanceNumber: s + 1,
      ImagePositionPatient: [-115, -115, zmm],
      ImageOrientationPatient: [1, 0, 0, 0, 1, 0],
      FrameOfReferenceUID: frameOfReference,
      SliceLocation: zmm,
      SamplesPerPixel: 1,
      PhotometricInterpretation: 'MONOCHROME2',
      Rows: size,
      Columns: size,
      PixelSpacing: [spacing, spacing],
      BitsAllocated: 16,
      BitsStored: 12,
      HighBit: 11,
      PixelRepresentation: 0,
      WindowCenter: 40,
      WindowWidth: 80,
      RescaleIntercept: -1024,
      RescaleSlope: 1,
      RescaleType: 'HU',
      PixelData: [px.buffer],
      _vrMap: { PixelData: 'OW' },
    };
    const meta = {
      FileMetaInformationVersion: new Uint8Array([0, 1]).buffer,
      MediaStorageSOPClassUID: dataset.SOPClassUID,
      MediaStorageSOPInstanceUID: sop,
      TransferSyntaxUID: TS.explicitLE,
      ImplementationClassUID: '2.25.80302813137786398554742050926734630921',
      ImplementationVersionName: 'DICOMVIEWER1',
    };
    const dict = new DicomDict(DicomMetaDictionary.denaturalizeDataset(meta));
    dict.dict = DicomMetaDictionary.denaturalizeDataset(dataset);
    // A private block, so the anonymizer has vendor data to strip.
    dict.dict['00090010'] = { vr: 'LO', Value: ['DEMO VENDOR'] };
    dict.dict['00091001'] = { vr: 'LO', Value: ['Scanner note: Phantom HEAD'] };
    files.push({ name: `IM${String(s + 1).padStart(4, '0')}.dcm`, bytes: new Uint8Array(dict.write()) });
  }
  return files;
}
