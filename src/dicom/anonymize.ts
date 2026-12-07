import dcmjs from 'dcmjs';
import type { AnonOptions } from './anon-options';
import { TS } from './parse';

export { burnedInRisk, DEFAULT_OPTIONS, type AnonOptions } from './anon-options';

const { DicomMessage, DicomMetaDictionary } = dcmjs.data;

export interface AnonContext {
  options: AnonOptions;
  /** Original UID → new UID, shared by every file in one export so references stay consistent. */
  uids: Map<string, string>;
  patients: Map<string, { name: string; id: string }>;
  /** Days added to every date (negative), when dates are shifted. */
  dayShift: number;
}

export function createContext(options: AnonOptions, random = Math.random): AnonContext {
  return {
    options,
    uids: new Map(),
    patients: new Map(),
    // Between ~1 month and ~10 years back, so intervals inside the export are preserved.
    dayShift: -(30 + Math.floor(random() * 3620)),
  };
}

/** Header fields removed outright. */
const REMOVE = [
  'PatientBirthTime', 'OtherPatientIDs', 'OtherPatientIDsSequence', 'OtherPatientNames', 'PatientBirthName',
  'PatientMotherBirthName', 'PatientAddress', 'PatientTelephoneNumbers', 'MilitaryRank', 'BranchOfService',
  'MedicalRecordLocator', 'PatientReligiousPreference', 'Occupation', 'EthnicGroup', 'PatientComments',
  'AdditionalPatientHistory', 'PatientInsurancePlanCodeSequence', 'IssuerOfPatientID', 'CountryOfResidence',
  'RegionOfResidence', 'PatientState', 'ResponsiblePerson', 'ResponsibleOrganization', 'MedicalAlerts', 'Allergies',
  'PregnancyStatus', 'LastMenstrualDate', 'SmokingStatus', 'SpecialNeeds', 'PatientTransportArrangements',
  'InstitutionName', 'InstitutionAddress', 'InstitutionalDepartmentName', 'InstitutionCodeSequence',
  'ReferringPhysicianAddress', 'ReferringPhysicianTelephoneNumbers', 'ReferringPhysicianIdentificationSequence',
  'PhysiciansOfRecord', 'PhysiciansOfRecordIdentificationSequence', 'PerformingPhysicianName',
  'PerformingPhysicianIdentificationSequence', 'NameOfPhysiciansReadingStudy',
  'PhysiciansReadingStudyIdentificationSequence', 'OperatorsName', 'OperatorIdentificationSequence',
  'RequestingPhysician', 'StationName', 'DeviceSerialNumber', 'PlateID', 'CassetteID', 'GantryID',
  'AdmittingDiagnosesDescription', 'AdmittingDiagnosesCodeSequence', 'AdmissionID', 'IssuerOfAdmissionIDSequence',
  'ReferencedPatientSequence', 'ReferencedStudySequence', 'ReferencedPatientAliasSequence',
  'RequestAttributesSequence', 'PerformedProcedureStepID', 'ScheduledProcedureStepID', 'RequestedProcedureID',
  'PerformedLocation', 'ScheduledStudyLocation', 'CurrentPatientLocation', 'PatientInstitutionResidence',
  'ImageComments', 'FrameComments', 'StudyComments', 'InterpretationText', 'AcquisitionComments',
  'DerivationDescription', 'OriginalAttributesSequence', 'ModifiedAttributesSequence', 'DigitalSignaturesSequence',
  'IssuerOfAccessionNumberSequence', 'ReasonForTheRequestedProcedure', 'RequestedProcedureComments',
  'ImagingServiceRequestComments', 'TextString', 'TextComments', 'TopicAuthor', 'Authorization',
  'VerifyingObserverName', 'VerifyingObserverSequence', 'PersonName', 'PersonAddress', 'PersonTelephoneNumbers',
  'StudyIDIssuer', 'ScheduledPerformingPhysicianName', 'PerformingPhysicianName', 'ContentCreatorName',
  'SourceApplicationEntityTitle', 'SendingApplicationEntityTitle', 'ReceivingApplicationEntityTitle',
  'InstanceCreatorUID',
];

/** Fields kept but emptied (they are required to be present in many IODs). */
const EMPTY = ['PatientBirthDate', 'AccessionNumber', 'StudyID', 'ReferringPhysicianName'];

const CHARACTERISTICS = ['PatientSex', 'PatientAge', 'PatientSize', 'PatientWeight', 'PatientSexNeutered'];

const DESCRIPTIONS = [
  'StudyDescription', 'SeriesDescription', 'ProtocolName', 'PerformedProcedureStepDescription',
  'RequestedProcedureDescription', 'BodyPartExamined', 'ProcedureCodeSequence',
];

const tagOf = (keyword: string): string | undefined => {
  const entry = (DicomMetaDictionary.nameMap as Record<string, { tag: string }>)[keyword];
  return entry ? DicomMetaDictionary.unpunctuateTag(entry.tag) : undefined;
};
const tags = (keywords: string[]) => new Set(keywords.map(tagOf).filter((t): t is string => !!t));
const REMOVE_TAGS = tags(REMOVE);
const EMPTY_TAGS = tags(EMPTY);
const CHARACTERISTIC_TAGS = tags(CHARACTERISTICS);
const DESCRIPTION_TAGS = tags(DESCRIPTIONS);
const PATIENT_NAME = '00100010';
const PATIENT_ID = '00100020';

interface Element {
  vr: string;
  Value?: unknown[];
}
type Dict = Record<string, Element>;

export function newUID(): string {
  const hex = crypto.randomUUID().replace(/-/g, '');
  return `2.25.${BigInt(`0x${hex}`).toString()}`;
}

function remapUID(ctx: AnonContext, uid: string): string {
  // Well-known DICOM UIDs (SOP classes, transfer syntaxes, coding schemes) are not identifying.
  if (!uid || uid.startsWith('1.2.840.10008.')) return uid;
  let next = ctx.uids.get(uid);
  if (!next) {
    next = newUID();
    ctx.uids.set(uid, next);
  }
  return next;
}

export function shiftDA(da: string, days: number): string {
  const m = /^(\d{4})(\d{2})(\d{2})/.exec(da.trim());
  if (!m) return '';
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (Number.isNaN(d.getTime())) return '';
  d.setUTCDate(d.getUTCDate() + days);
  const y = d.getUTCFullYear().toString().padStart(4, '0');
  return `${y}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
}

const isPrivate = (tag: string) => parseInt(tag.slice(0, 4), 16) % 2 === 1;
const isCurveOrOverlay = (tag: string) => {
  const group = tag.slice(0, 2);
  const element = tag.slice(4);
  return group === '50' || (group === '60' && (element === '3000' || element === '4000'));
};

function cleanDataset(dict: Dict, ctx: AnonContext, patient?: { name: string; id: string }) {
  const o = ctx.options;
  for (const tag of Object.keys(dict)) {
    const el = dict[tag];
    if (o.removePrivateTags && isPrivate(tag)) { delete dict[tag]; continue; }
    if (isCurveOrOverlay(tag) || REMOVE_TAGS.has(tag)) { delete dict[tag]; continue; }
    if (CHARACTERISTIC_TAGS.has(tag) && !o.keepPatientCharacteristics) { delete dict[tag]; continue; }
    if (DESCRIPTION_TAGS.has(tag) && !o.keepDescriptions) { delete dict[tag]; continue; }
    if (EMPTY_TAGS.has(tag)) { el.Value = []; continue; }
    if (patient && tag === PATIENT_NAME) { el.Value = [{ Alphabetic: patient.name }]; continue; }
    if (patient && tag === PATIENT_ID) { el.Value = [patient.id]; continue; }

    switch (el.vr) {
      case 'PN': // any other person's name, anywhere
        el.Value = [];
        break;
      case 'UI':
        el.Value = (el.Value ?? []).map((v) => remapUID(ctx, String(v ?? '')));
        break;
      case 'DA':
        if (o.dates === 'remove') el.Value = [];
        else if (o.dates === 'shift') el.Value = (el.Value ?? []).map((v) => shiftDA(String(v ?? ''), ctx.dayShift));
        break;
      case 'DT':
        if (o.dates === 'remove') el.Value = [];
        else if (o.dates === 'shift') {
          el.Value = (el.Value ?? []).map((v) => {
            const s = String(v ?? '');
            const date = shiftDA(s.slice(0, 8), ctx.dayShift);
            return date ? date + s.slice(8) : '';
          });
        }
        break;
      case 'TM':
        if (o.dates === 'remove') el.Value = [];
        break;
      case 'SQ':
        for (const item of (el.Value ?? []) as Dict[]) cleanDataset(item, ctx);
        break;
    }
  }
}

function patientFor(ctx: AnonContext, dict: Dict): { name: string; id: string } {
  const name = JSON.stringify(dict[PATIENT_NAME]?.Value ?? []);
  const id = String(dict[PATIENT_ID]?.Value?.[0] ?? '');
  const key = `${id}|${name}`;
  let p = ctx.patients.get(key);
  if (!p) {
    const n = ctx.patients.size + 1;
    const suffix = n === 1 ? '' : `-${n}`;
    p = { name: ctx.options.patientName + suffix, id: ctx.options.patientID + suffix };
    ctx.patients.set(key, p);
  }
  return p;
}

/** De-identifies one DICOM file. Pixel data is copied through unchanged. */
export function anonymizeFile(buffer: ArrayBuffer, ctx: AnonContext): ArrayBuffer {
  const message = DicomMessage.readFile(buffer);
  const dict = message.dict as Dict;
  const meta = message.meta as Dict;
  const patient = patientFor(ctx, dict);
  cleanDataset(dict, ctx, patient);

  const o = ctx.options;
  dict['00120062'] = { vr: 'CS', Value: ['YES'] }; // PatientIdentityRemoved
  dict['00120063'] = { vr: 'LO', Value: ['DICOM PS3.15 E.1 Basic Profile (in-browser subset)'] };
  dict['00280303'] = { vr: 'CS', Value: [o.dates === 'keep' ? 'UNMODIFIED' : o.dates === 'shift' ? 'MODIFIED' : 'REMOVED'] };

  for (const tag of Object.keys(meta)) {
    if (meta[tag].vr === 'UI') meta[tag].Value = (meta[tag].Value ?? []).map((v) => remapUID(ctx, String(v ?? '')));
  }
  delete meta['00020016']; // Source AE title
  // dcmjs writes deflated files uncompressed; say so in the header.
  if (meta['00020010']?.Value?.[0] === TS.deflatedLE) meta['00020010'].Value = [TS.explicitLE];
  return message.write();
}
