// Constants shared by the server (validation) and the web client (pick lists).
export const NATURES = [
  'Abdominal pain', 'Allergic reaction', 'Altered mental status', 'Back pain', 'Bleeding', 'Breathing difficulty',
  'Burn', 'Cardiac arrest', 'Chest pain', 'Choking', 'Diabetic emergency', 'Fall', 'Fever', 'Head injury',
  'Maternity / OB', 'MVA', 'Overdose / poisoning', 'Pediatric emergency', 'Psychiatric', 'Seizure', 'Sick person',
  'Stroke / CVA', 'Syncope / fainting', 'Trauma / injury', 'Unconscious', 'Standby / event', 'Other',
] as const;

export const DISPOSITIONS = [
  'Transported', 'RMA / refusal', 'Treated and released', 'Care transferred (ALS / other agency)',
  'No patient found', 'Pronounced on scene', 'Cancelled en route', 'False alarm',
] as const;

export const RESPONDER_STATUSES = ['dispatched', 'enroute', 'on_scene', 'transporting', 'at_hospital', 'cleared'] as const;
export type ResponderStatus = (typeof RESPONDER_STATUSES)[number];

export const STATUS_LABEL: Record<string, string> = {
  pending: 'Pending', dispatched: 'Dispatched', enroute: 'En route', on_scene: 'On scene', transporting: 'Transporting',
  at_hospital: 'At hospital', cleared: 'Cleared', closed: 'Closed', cancelled: 'Cancelled',
};

export const PCR_OUTCOMES = [
  'Transported', 'RMA / refusal', 'Treated and released', 'Care transferred (ALS / other agency)', 'Pronounced on scene',
] as const;

export const ROLES = ['admin', 'supervisor', 'dispatcher', 'member'] as const;
export const CERT_LEVELS = ['EMT', 'AEMT', 'Paramedic', 'Driver', 'None'] as const;
