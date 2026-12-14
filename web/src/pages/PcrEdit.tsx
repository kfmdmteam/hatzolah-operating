import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { DISCLOSURE_PURPOSES, PCR_OUTCOMES } from '../../../shared.ts';
import { api, mut, useQ } from '../api.ts';
import { Table, Err, Field, Loading, Restricted, Status, fmtDate, fmtDateTime, has, today, useAction, useAuth, useOpened } from '../ui.tsx';
import { useLookups } from './Board.tsx';

const VITALS: [string, string, boolean][] = [
  ['time', 'Time', false], ['bp', 'BP', false], ['pulse', 'Pulse', true], ['resp', 'Resp', true], ['spo2', 'SpO₂ %', true],
  ['glucose', 'Glucose', true], ['temp', 'Temp', true], ['pain', 'Pain 0-10', true], ['gcs', 'GCS', true],
];
const nowHM = () => new Date().toTimeString().slice(0, 5);
const blankVitals = () => ({ time: nowHM(), bp: '', pulse: null, resp: null, spo2: null, glucose: null, temp: null, pain: null, gcs: null });
const blankTx = () => ({ time: nowHM(), kind: 'Procedure', name: '', dose: '', route: '', by: '', response: '' });

function Disclosures({ pcrId }: { pcrId: string }) {
  const { data, error } = useQ(api.privacy.disclosures, { pcr_id: pcrId as any });
  const blank = { disclosed_on: today(), purpose: '', recipient: '', recipient_address: '', description: '' };
  const [f, setF] = useState(blank);
  const [open, setOpen] = useState(false);
  const act = useAction();
  const set = (k: string) => (e: any) => setF({ ...f, [k]: e.target.value });
  return (
    <section className="card stack noprint">
      <h2>Disclosures of this record</h2>
      <p className="muted small">Record every time this report (or information from it) is released outside the organization. Entries are permanent and available to the patient on request for six years.</p>
      <Err msg={error || act.error} />
      <ul className="plain">
        {data?.rows.map((r: any) => <li key={r.id}><b>{fmtDate(r.disclosed_on)}</b> · {r.purpose} · to {r.recipient}{r.recipient_address && `, ${r.recipient_address}`}<br />{r.description} <span className="muted small">(recorded by {r.recorded_by})</span></li>)}
        {data && !data.rows.length && <li className="muted">No disclosures recorded.</li>}
      </ul>
      {!open ? <div className="actions left"><button onClick={() => setOpen(true)}>Record a disclosure</button></div> : (
        <form className="grid" onSubmit={(e) => { e.preventDefault(); act.run(async () => { await mut(api.privacy.addDisclosure, { pcr_id: pcrId as any, ...f }); setF(blank); setOpen(false); }); }}>
          <Field label="Date disclosed"><input type="date" value={f.disclosed_on} max={today()} onChange={set('disclosed_on')} required /></Field>
          <Field label="Purpose"><select value={f.purpose} onChange={set('purpose')} required><option value="">Choose…</option>{DISCLOSURE_PURPOSES.map((p) => <option key={p}>{p}</option>)}</select></Field>
          <Field label="Released to (person / organization)"><input value={f.recipient} onChange={set('recipient')} required /></Field>
          <Field label="Their address"><input value={f.recipient_address} onChange={set('recipient_address')} /></Field>
          <Field label="What was released" wide><input value={f.description} onChange={set('description')} required placeholder="e.g. full report, certified copy" /></Field>
          <div className="actions wide"><button type="button" className="ghost" onClick={() => setOpen(false)}>Cancel</button><button className="primary" disabled={act.busy}>Save disclosure</button></div>
        </form>
      )}
    </section>
  );
}

export function PcrEdit() {
  const { id } = useParams();
  const nav = useNavigate();
  const { hospitals } = useLookups();
  const { me } = useAuth();
  const opened = useOpened('pcr', id);
  const pid = id as any;
  const loaded = useQ(api.pcr.get, opened.state === 'ok' ? { id: pid } : 'skip');
  const [d, setD] = useState<any>();
  const [saved, setSaved] = useState<'saved' | 'dirty' | 'saving' | 'error'>('saved');
  const [saveErr, setSaveErr] = useState('');
  const version = useRef(0), latest = useRef<any>(null), saving = useRef<Promise<void> | null>(null);
  const [note, setNote] = useState(''), [addendum, setAddendum] = useState('');
  const act = useAction();
  const doc = loaded.data as any;
  const loadedId = useRef('');

  useEffect(() => {
    // The report is a live subscription, but the editor adopts server content only on first load and when the report
    // changes hands (submit / review) - never while the author is typing.
    if (!doc) return;
    const key = `${doc.id}:${doc.status}`;
    if (loadedId.current === key) return;
    loadedId.current = key;
    setD(doc.data); latest.current = doc.data; version.current = doc.version; setSaved('saved');
  }, [doc]);

  // Saves are serialised so two in-flight saves can never race the version counter.
  const save = (): Promise<void> => {
    const run = async () => {
      await saving.current?.catch(() => {});
      const snapshot = latest.current;
      setSaved('saving');
      try {
        version.current = (await mut(api.pcr.save, { id: pid, version: version.current, data: snapshot })).version;
        setSaveErr('');
        setSaved(latest.current === snapshot ? 'saved' : 'dirty');
      } catch (e: any) {
        setSaveErr(e.message); setSaved('error');
        throw e;
      }
    };
    return (saving.current = run());
  };
  useEffect(() => {
    if (saved !== 'dirty') return;
    const t = setTimeout(() => save().catch(() => {}), 1500);
    return () => clearTimeout(t);
  });
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (saved !== 'saved') e.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [saved]);

  if (loaded.error && !doc) return <Err msg={loaded.error} />;
  if (opened.state === 'restricted') return <Restricted entity="pcr" id={id!} onGranted={opened.retry} />;
  if (opened.state === 'error') return <Err msg={opened.error} />;
  if (!doc || !d) return <Loading />;
  const ro = !doc.canEdit;
  const change = (next: any) => { latest.current = next; setD(next); setSaved('dirty'); };
  const set = (sec: string, k: string, v: any) => change({ ...d, [sec]: { ...d[sec], [k]: v } });
  const txt = (sec: string, k: string, extra: object = {}) => ({ value: d[sec][k] ?? '', onChange: (e: any) => set(sec, k, e.target.value), ...extra });
  const numv = (v: string) => (v === '' || Number.isNaN(Number(v)) ? null : Number(v));
  const row = (list: 'vitals' | 'treatments', i: number, k: string, v: any) => change({ ...d, [list]: d[list].map((r: any, j: number) => (j === i ? { ...r, [k]: v } : r)) });
  const drop = (list: 'vitals' | 'treatments', i: number) => change({ ...d, [list]: d[list].filter((_: any, j: number) => j !== i) });
  const submit = () => act.run(async () => {
    if (saved !== 'saved') await save();
    await mut(api.pcr.submit, { id: pid });
  });

  return (
    <div className="stack pcr">
      <div className="bar noprint">
        <h1>Patient care report <Status s={doc.status} /></h1>
        <div className="actions">
          {!ro && <span className={`savestate ${saved}`} role="status">{{ saved: 'All changes saved', dirty: 'Unsaved changes…', saving: 'Saving…', error: 'NOT SAVED' }[saved]}</span>}
          {!ro && <button disabled={saved === 'saving'} onClick={() => save().catch(() => {})}>Save</button>}
          {!ro && <button className="primary" disabled={act.busy} onClick={submit}>Submit for review</button>}
          {ro && <button disabled={act.busy} onClick={() => act.run(async () => { await mut(api.pcr.printed, { id: pid }); window.print(); })}>Print</button>}
          {doc.status === 'draft' && doc.canEdit && (
            <button className="danger" disabled={act.busy} onClick={() => { if (confirm('Delete this draft report? This cannot be undone.')) act.run(async () => { await mut(api.pcr.remove, { id: pid }); nav('/pcrs'); }); }}>Delete draft</button>
          )}
        </div>
      </div>
      <p className="muted">Call <Link to={`/calls/${doc.call_id}`}>#{doc.call_number}</Link> · {doc.nature} · {fmtDateTime(doc.call_at)} · Author {doc.author_unit}
        {doc.submitted_at && ` · Submitted ${fmtDateTime(doc.submitted_at)}`}{doc.reviewed_at && ` · Reviewed ${fmtDateTime(doc.reviewed_at)}`}</p>
      <Err msg={saveErr && `Your latest changes are NOT saved: ${saveErr}`} />
      <Err msg={act.error} />
      {doc.review_note && <div className={doc.status === 'returned' ? 'alert error' : 'alert'}><b>Reviewer note:</b> {doc.review_note}</div>}

      <nav className="section-nav noprint" aria-label="Report sections">{["Patient", "History", "Assessment", "Vital signs", "Treatments and medications", "Narrative", "Disposition", "Signatures"].map((title) => <a key={title} href={`#pcr-${title.toLowerCase().replaceAll(" ", "-")}`}>{title}</a>)}</nav>
      <fieldset disabled={ro} className="stack">
        <section className="card grid">
          <h2 className="wide" id="pcr-patient">Patient</h2>
          <Field label="First name"><input {...txt('patient', 'first_name')} /></Field>
          <Field label="Last name"><input {...txt('patient', 'last_name')} /></Field>
          <Field label="Date of birth"><input type="date" {...txt('patient', 'dob')} /></Field>
          <Field label="Age (years)"><input type="number" min={0} max={130} value={d.patient.age ?? ''} onChange={(e) => set('patient', 'age', numv(e.target.value))} /></Field>
          <Field label="Sex">
            <select {...txt('patient', 'sex')}><option value="">—</option><option>M</option><option>F</option><option>Other / unknown</option></select>
          </Field>
          <Field label="Weight (kg)"><input type="number" min={0} value={d.patient.weight_kg ?? ''} onChange={(e) => set('patient', 'weight_kg', numv(e.target.value))} /></Field>
          <Field label="Home address"><input {...txt('patient', 'address')} /></Field>
          <Field label="Phone"><input {...txt('patient', 'phone')} /></Field>
        </section>

        <section className="card grid">
          <h2 className="wide" id="pcr-history">History</h2>
          <Field label="Chief complaint" wide><input {...txt('history', 'chief_complaint')} /></Field>
          <Field label="History of present illness" wide><textarea rows={3} {...txt('history', 'hpi')} /></Field>
          <Field label="Past medical history"><textarea rows={2} {...txt('history', 'pmh')} /></Field>
          <Field label="Current medications"><textarea rows={2} {...txt('history', 'medications')} /></Field>
          <Field label="Allergies" wide><input {...txt('history', 'allergies')} /></Field>
        </section>

        <section className="card grid">
          <h2 className="wide" id="pcr-assessment">Assessment</h2>
          <Field label="Level of consciousness">
            <select {...txt('assessment', 'loc')}><option value="">—</option><option>Alert</option><option>Verbal</option><option>Pain</option><option>Unresponsive</option></select>
          </Field>
          <Field label="Skin"><input {...txt('assessment', 'skin')} placeholder="e.g. warm, pink, dry" /></Field>
          <Field label="Pupils"><input {...txt('assessment', 'pupils')} placeholder="e.g. PERRL" /></Field>
          <Field label="Primary impression"><input {...txt('assessment', 'impression')} /></Field>
          <Field label="Physical exam findings" wide><textarea rows={3} {...txt('assessment', 'exam')} /></Field>
        </section>

        <section className="card">
          <h2 id="pcr-vital-signs">Vital signs</h2>
          <div className="tablewrap">
            <Table className="entry">
              <thead><tr>{VITALS.map(([, l]) => <th key={l}>{l}</th>)}<th /></tr></thead>
              <tbody>
                {d.vitals.map((v: any, i: number) => (
                  <tr key={i}>
                    {VITALS.map(([k, l, isNum]) => (
                      <td key={k}>
                        <input aria-label={l} type={k === 'time' ? 'time' : isNum ? 'number' : 'text'} min={0} step="any" value={v[k] ?? ''}
                          onChange={(e) => row('vitals', i, k, isNum ? numv(e.target.value) : e.target.value)} placeholder={k === 'bp' ? '120/80' : ''} />
                      </td>
                    ))}
                    <td><button type="button" className="ghost small noprint" onClick={() => drop('vitals', i)} aria-label="Remove row">✕</button></td>
                  </tr>
                ))}
                {!d.vitals.length && <tr><td colSpan={10} className="muted">No vitals recorded</td></tr>}
              </tbody>
            </Table>
          </div>
          <button type="button" className="noprint" onClick={() => change({ ...d, vitals: [...d.vitals, blankVitals()] })}>+ Add vitals set</button>
        </section>

        <section className="card">
          <h2 id="pcr-treatments-and-medications">Treatments and medications</h2>
          <div className="tablewrap">
            <Table className="entry">
              <thead><tr><th>Time</th><th>Type</th><th>Treatment / drug</th><th>Dose</th><th>Route</th><th>By (unit)</th><th>Response</th><th /></tr></thead>
              <tbody>
                {d.treatments.map((t: any, i: number) => (
                  <tr key={i}>
                    <td><input aria-label="Time" type="time" value={t.time} onChange={(e) => row('treatments', i, 'time', e.target.value)} /></td>
                    <td><select aria-label="Type" value={t.kind} onChange={(e) => row('treatments', i, 'kind', e.target.value)}><option>Procedure</option><option>Medication</option></select></td>
                    {(['name', 'dose', 'route', 'by', 'response'] as const).map((k) => (
                      <td key={k} className={k === 'name' || k === 'response' ? 'grow' : ''}><input aria-label={k} value={t[k]} onChange={(e) => row('treatments', i, k, e.target.value)} /></td>
                    ))}
                    <td><button type="button" className="ghost small noprint" onClick={() => drop('treatments', i)} aria-label="Remove row">✕</button></td>
                  </tr>
                ))}
                {!d.treatments.length && <tr><td colSpan={8} className="muted">None recorded</td></tr>}
              </tbody>
            </Table>
          </div>
          <button type="button" className="noprint" onClick={() => change({ ...d, treatments: [...d.treatments, blankTx()] })}>+ Add treatment</button>
        </section>

        <section className="card">
          <h2 id="pcr-narrative">Narrative</h2>
          <textarea rows={8} aria-label="Narrative" value={d.narrative} onChange={(e) => change({ ...d, narrative: e.target.value })} />
        </section>

        <section className="card grid">
          <h2 className="wide" id="pcr-disposition">Disposition</h2>
          <Field label="Outcome">
            <select {...txt('disposition', 'outcome')}><option value="">Choose…</option>{PCR_OUTCOMES.map((o) => <option key={o}>{o}</option>)}</select>
          </Field>
          {d.disposition.outcome === 'Transported' && (
            <>
              <Field label="Destination hospital">
                <select value={d.disposition.hospital_id ?? ''} onChange={(e) => set('disposition', 'hospital_id', e.target.value || null)}>
                  <option value="">Choose…</option>
                  {hospitals.filter((h: any) => h.active || h.id === d.disposition.hospital_id).map((h: any) => <option key={h.id} value={h.id}>{h.name}</option>)}
                </select>
              </Field>
              <Field label="Care handed to (name / title)"><input {...txt('disposition', 'received_by')} /></Field>
            </>
          )}
          {d.disposition.outcome === 'RMA / refusal' && (
            <>
              <label className="check wide"><input type="checkbox" checked={d.disposition.refusal_capacity} onChange={(e) => set('disposition', 'refusal_capacity', e.target.checked)} /> Patient is alert, oriented and has decision-making capacity</label>
              <label className="check wide"><input type="checkbox" checked={d.disposition.refusal_risks} onChange={(e) => set('disposition', 'refusal_risks', e.target.checked)} /> Risks of refusing care/transport were explained and understood</label>
              <Field label="Witness name"><input {...txt('disposition', 'refusal_witness')} /></Field>
            </>
          )}
        </section>

        <section className="card grid">
          <h2 className="wide" id="pcr-signatures">Signatures</h2>
          <Field label="Crew member (type full name)" hint="Typing your name attests that this report is accurate."><input {...txt('signatures', 'crew')} /></Field>
          <Field label="Patient / guardian (typed name)"><input {...txt('signatures', 'patient')} /></Field>
          <Field label="If no patient signature, why" wide><input {...txt('signatures', 'patient_unable_reason')} /></Field>
        </section>
      </fieldset>

      {doc.addenda.length > 0 && (
        <section className="card">
          <h2>Addenda</h2>
          <ul className="plain">{doc.addenda.map((a: any) => <li key={a.id}><b>{a.unit_number}</b> · {fmtDateTime(a.at)}<br />{a.text}</li>)}</ul>
        </section>
      )}
      {doc.status !== 'draft' && has(me, 'admin', 'supervisor', 'privacy') && <Disclosures pcrId={id!} />}
      {doc.canAddendum && (
        <form className="card stack noprint" onSubmit={(e) => { e.preventDefault(); act.run(async () => { await mut(api.pcr.addAddendum, { id: pid, text: addendum }); setAddendum(''); }); }}>
          <h2>Add an addendum</h2>
          <p className="muted small">This report is approved and locked. Corrections are added here and become a permanent part of the record.</p>
          <textarea rows={3} value={addendum} onChange={(e) => setAddendum(e.target.value)} required aria-label="Addendum" />
          <button disabled={act.busy}>Add addendum</button>
        </form>
      )}
      {doc.canReview && (
        <section className="card stack noprint">
          <h2>Review</h2>
          <Field label="Note to author (required when returning)"><textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
          <div className="actions">
            <button disabled={act.busy} onClick={() => act.run(async () => { await mut(api.pcr.review, { id: pid, decision: 'return', note }); })}>Return for correction</button>
            <button className="primary" disabled={act.busy} onClick={() => act.run(async () => { await mut(api.pcr.review, { id: pid, decision: 'approve', note }); })}>Approve and lock</button>
          </div>
        </section>
      )}
    </div>
  );
}
