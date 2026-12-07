/**
 * De-identification modelled on the DICOM PS3.15 Annex E Basic Application Level Confidentiality
 * Profile, with the Retain Longitudinal (date shift), Retain Patient Characteristics and Retain
 * Descriptors options exposed as switches. It cleans the header only: text burned into the
 * pixels is not touched, which is why `burnedInRisk` exists.
 */
export interface AnonOptions {
  /** Replacement patient name and ID. With several patients, later ones get "-2", "-3"… */
  patientName: string;
  patientID: string;
  dates: 'shift' | 'remove' | 'keep';
  keepPatientCharacteristics: boolean;
  keepDescriptions: boolean;
  removePrivateTags: boolean;
}

export const DEFAULT_OPTIONS: AnonOptions = {
  patientName: 'ANONYMOUS',
  patientID: 'ANON-0001',
  dates: 'shift',
  keepPatientCharacteristics: false,
  keepDescriptions: true,
  removePrivateTags: true,
};

const BURNED_IN_MODALITIES = new Set(['US', 'SC', 'XC', 'ES', 'OT', 'SM', 'GM', 'DOC', 'XA', 'RF']);

/** True when the pixels themselves may show names or dates (screenshots, ultrasound, scanned film). */
export function burnedInRisk(modality: string, burnedInAnnotation: boolean): boolean {
  return burnedInAnnotation || BURNED_IN_MODALITIES.has(modality.toUpperCase());
}

