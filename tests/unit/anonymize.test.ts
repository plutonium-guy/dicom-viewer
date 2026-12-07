import dcmjs from 'dcmjs';
import { describe, expect, it } from 'vitest';
import { anonymizeFile, burnedInRisk, createContext, DEFAULT_OPTIONS, shiftDA, type AnonOptions } from '../../src/dicom/anonymize';
import { parseInstance, TS } from '../../src/dicom/parse';
import { decodeFrame } from '../../src/dicom/pixels';
import { encode, sample, useDiskWasm, withCompressedPixels } from './helpers';

const { DicomMessage, DicomMetaDictionary } = dcmjs.data;

const run = (bytes: Uint8Array, options: Partial<AnonOptions> = {}, ctx = createContext({ ...DEFAULT_OPTIONS, ...options }, () => 0.5)) =>
  new Uint8Array(anonymizeFile(bytes.slice().buffer, ctx));

const read = (bytes: Uint8Array) => {
  const msg = DicomMessage.readFile(bytes.slice().buffer);
  return { meta: DicomMetaDictionary.naturalizeDataset(msg.meta), ds: DicomMetaDictionary.naturalizeDataset(msg.dict), raw: msg.dict };
};

describe('anonymizeFile', () => {
  const original = sample()[0].bytes;

  it('replaces patient identity and removes people, places and private tags', () => {
    const { ds, raw } = read(run(original));
    expect(ds.PatientName).toEqual({ Alphabetic: 'ANONYMOUS' });
    expect(ds.PatientID).toBe('ANON-0001');
    expect(ds.PatientBirthDate ?? '').toBe('');
    expect(ds.AccessionNumber ?? '').toBe('');
    expect(ds.InstitutionName).toBeUndefined();
    expect(ds.StationName).toBeUndefined();
    expect(ds.OperatorsName).toBeUndefined();
    expect(ds.ReferringPhysicianName ?? '').toBe('');
    expect(ds.PatientSex).toBeUndefined();
    expect(ds.PatientAge).toBeUndefined();
    expect(raw['00090010']).toBeUndefined();
    expect(raw['00091001']).toBeUndefined();
    expect(ds.PatientIdentityRemoved).toBe('YES');
    // Descriptions are kept by default; the identifying text in the sample is in the private tag.
    expect(ds.SeriesDescription).toBe('Axial 4mm');
  });

  it('remaps UIDs consistently across files and keeps well-known UIDs', () => {
    const ctx = createContext(DEFAULT_OPTIONS);
    const [a, b] = sample().slice(0, 2).map((f) => read(run(f.bytes, {}, ctx)));
    const orig = read(original).ds;
    expect(a.ds.StudyInstanceUID).not.toBe(orig.StudyInstanceUID);
    expect(a.ds.StudyInstanceUID).toMatch(/^2\.25\.\d+$/);
    expect(a.ds.StudyInstanceUID).toBe(b.ds.StudyInstanceUID);
    expect(a.ds.SeriesInstanceUID).toBe(b.ds.SeriesInstanceUID);
    expect(a.ds.SOPInstanceUID).not.toBe(b.ds.SOPInstanceUID);
    expect(a.meta.MediaStorageSOPInstanceUID).toBe(a.ds.SOPInstanceUID);
    expect(a.ds.SOPClassUID).toBe('1.2.840.10008.5.1.4.1.1.2');
  });

  it('shifts, removes or keeps dates', () => {
    const shifted = read(run(original)).ds;
    expect(shifted.StudyDate).toBe(shiftDA('20240315', -(30 + Math.floor(0.5 * 3620))));
    expect(shifted.LongitudinalTemporalInformationModified).toBe('MODIFIED');
    const removed = read(run(original, { dates: 'remove' })).ds;
    expect(removed.StudyDate ?? '').toBe('');
    expect(removed.StudyTime ?? '').toBe('');
    expect(read(run(original, { dates: 'keep' })).ds.StudyDate).toBe('20240315');
  });

  it('honours the keep-characteristics and drop-descriptions options', () => {
    const ds = read(run(original, { keepPatientCharacteristics: true, keepDescriptions: false })).ds;
    expect(ds.PatientSex).toBe('O');
    expect(ds.PatientAge).toBe('054Y');
    expect(ds.SeriesDescription).toBeUndefined();
    expect(ds.StudyDescription).toBeUndefined();
  });

  it('numbers distinct patients', () => {
    const ctx = createContext(DEFAULT_OPTIONS);
    const one = read(run(sample()[0].bytes, {}, ctx)).ds;
    const two = read(run(sample({ patientName: 'OTHER^PERSON' })[0].bytes, {}, ctx)).ds;
    expect(one.PatientID).toBe('ANON-0001');
    expect(two.PatientID).toBe('ANON-0001-2');
  });

  it('leaves pixel data untouched, including compressed frames', async () => {
    useDiskWasm();
    const before = await decodeFrame(parseInstance(original, 'a'));
    const after = await decodeFrame(parseInstance(run(original), 'b'));
    expect(Array.from(after.data)).toEqual(Array.from(before.data));

    const px = Uint16Array.from(before.data as Uint16Array);
    const jls = withCompressedPixels(original, TS.jpegLS, await encode('jpegls', px, 32, 32));
    const out = parseInstance(run(jls), 'c');
    expect(out.transferSyntax).toBe(TS.jpegLS);
    expect(Array.from((await decodeFrame(out)).data)).toEqual(Array.from(px));
  });
});

describe('helpers', () => {
  it('shiftDA crosses month and leap-year boundaries', () => {
    expect(shiftDA('20240301', -1)).toBe('20240229');
    expect(shiftDA('20230101', -1)).toBe('20221231');
    expect(shiftDA('bad', 1)).toBe('');
  });

  it('flags modalities that often carry burned-in text', () => {
    expect(burnedInRisk('US', false)).toBe(true);
    expect(burnedInRisk('CT', false)).toBe(false);
    expect(burnedInRisk('CT', true)).toBe(true);
  });
});
