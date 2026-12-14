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

export const ROLES = ['member', 'dispatcher', 'service', 'supervisor', 'board', 'privacy', 'admin'] as const;
export type Role = (typeof ROLES)[number];
export const ROLE_INFO: Record<Role, [string, string]> = {
  member: ['Regular member', 'Responds to calls and writes patient care reports for calls they were on.'],
  dispatcher: ['Dispatcher', 'Takes calls, assigns units and runs the board. Cannot read patient care reports.'],
  service: ['Service member', 'Looks after vehicles, equipment and supplies. No access to calls or patient information.'],
  supervisor: ['Supervisor / QA', 'Reviews and approves patient care reports; sees statistics and compliance.'],
  board: ['Board member', 'Oversight: statistics, compliance and the roster. No access to patient information.'],
  privacy: ['Privacy / security officer', 'Audit log, emergency-access review, disclosures and incident log.'],
  admin: ['Administrator', 'Manages members, roles and settings; full access.'],
};
// Roles that can open patient records broadly must use two-step verification.
export const PRIVILEGED_ROLES: Role[] = ['admin', 'supervisor', 'privacy'];

export const POLICY_VERSION = 1;
export const POLICY_TEXT = [
  'I will access patient information only when I need it to do my job for this organization - for a call I am on, or a duty I have been assigned.',
  'I will not look up calls or patients out of curiosity, including family, neighbors, friends or public figures.',
  'I will not share patient information with anyone outside the care team - not by conversation, text, photo, social media or any other way - unless the law and our privacy officer allow it.',
  'I will keep my password and authenticator to myself, never share my sign-in, and sign out or lock my device when I step away.',
  'I understand every view, change and export in this system is recorded under my name and reviewed.',
  'I will report any lost device, mistaken disclosure or suspected misuse to the privacy officer right away.',
  'I understand that violating this agreement can lead to removal from the organization and legal penalties.',
];
export const DISCLOSURE_PURPOSES = [
  'Patient or personal representative request', 'Legal process / subpoena', 'Law enforcement', 'Public health authority',
  'Health oversight agency', 'Insurance / billing', 'Receiving facility (continuity of care)', 'Other',
] as const;
export const VEHICLE_LOG_KINDS = ['check', 'issue', 'maintenance', 'restock', 'fuel'] as const;
export const CERT_LEVELS = ['EMT', 'AEMT', 'Paramedic', 'Driver', 'None'] as const;
export const STOCK_REASONS = ['restock', 'used', 'expired', 'count', 'transfer', 'damaged'] as const;
export const CREDENTIAL_KINDS = ['State EMT card', 'Paramedic license', 'CPR / BLS', 'ACLS', 'PALS', 'EVOC / CEVO (driver)', "Driver's license", 'HIPAA training', 'Infection control / OSHA', 'Other'] as const;
export const CME_CATEGORIES = ['Airway / respiratory', 'Cardiology', 'Trauma', 'Medical', 'Pediatrics / OB', 'Operations', 'Skills / practical', 'General'] as const;
// Starting points only (the NREMT national model: hours per two-year cycle). Supervisors set the real numbers under Training > Requirements.
export const CME_DEFAULTS: Record<string, { cycle_months: number; total_hours: number }> = {
  EMT: { cycle_months: 24, total_hours: 40 }, AEMT: { cycle_months: 24, total_hours: 50 }, Paramedic: { cycle_months: 24, total_hours: 60 },
};
