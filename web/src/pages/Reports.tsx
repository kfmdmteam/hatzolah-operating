import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, mut, useQ } from '../api.ts';
import { Table, Err, Field, Loading, daysAgo, fmtDate, fmtDateTime, fmtDur, today, useAction } from '../ui.tsx';

type Row = { label: string | number; n: number };

// Ranked magnitudes: one hue, value printed beside every bar (so it doubles as the table view).
function BarList({ title, rows, max = 12 }: { title: string; rows: Row[]; max?: number }) {
  const top = Math.max(1, ...rows.map((r) => r.n));
  const total = rows.reduce((a, r) => a + r.n, 0);
  return (
    <section className="card">
      <h2>{title}</h2>
      {!rows.length && <p className="muted">No data in this period.</p>}
      <ul className="bars">
        {rows.slice(0, max).map((r) => (
          <li key={r.label} title={`${r.label}: ${r.n} (${Math.round((100 * r.n) / total)}%)`}>
            <span className="lbl">{r.label}</span>
            <span className="track"><span className="bar" style={{ width: `${(100 * r.n) / top}%` }} /></span>
            <span className="val">{r.n}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

// Distribution over an ordered axis (hour of day, weekday, date). Hover or focus a column for its value.
function Columns({ title, rows, every = 1 }: { title: string; rows: { label: string; n: number; tip?: string }[]; every?: number }) {
  const top = Math.max(1, ...rows.map((r) => r.n));
  return (
    <section className="card">
      <h2>{title} <span className="muted small">peak {top === 1 && !rows.some((r) => r.n) ? 0 : top}</span></h2>
      <div className="columns" role="img" aria-label={`${title}: ${rows.map((r) => `${r.label} ${r.n}`).join(', ')}`}>
        {rows.map((r, i) => (
          <div key={r.label} className="col" tabIndex={0} data-tip={`${r.tip ?? r.label}: ${r.n}`}>
            <span className="bar" style={{ height: `${(100 * r.n) / top}%` }} />
            <span className="tick">{i % every === 0 ? r.label : ''}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

const Tile = ({ label, value, sub }: { label: string; value: string | number; sub?: string }) => (
  <div className="tile"><span className="muted">{label}</span><strong>{value}</strong>{sub && <small className="muted">{sub}</small>}</div>
);
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function Reports() {
  const [tab, setTab] = useState<'summary' | 'members' | 'compliance'>('summary');
  const [from, setFrom] = useState(daysAgo(30)), [to, setTo] = useState(today());
  const valid = /^\d{4}-\d\d-\d\d$/.test(from) && /^\d{4}-\d\d-\d\d$/.test(to) && from <= to;
  const ok = valid ? { from, to } : 'skip' as const;
  const summary = useQ(api.stats.summary, tab === 'summary' ? ok : 'skip');
  const members = useQ(api.stats.members, tab === 'members' ? ok : 'skip');
  const compliance = useQ(api.stats.compliance, tab === 'compliance' ? {} : 'skip');
  const cur = tab === 'summary' ? summary : tab === 'members' ? members : compliance;
  const d: any = cur.data;
  const error = cur.error || (!valid && tab !== 'compliance' ? 'Choose a valid date range' : '');
  const exp = useAction();
  const download = () => exp.run(async () => {
    const { rows, truncated } = await mut(api.stats.exportCalls, { from, to });
    const cols = ['call_number', 'date', 'time', 'priority', 'nature', 'zone', 'status', 'disposition', 'hospital', 'seconds_to_enroute', 'seconds_to_on_scene', 'seconds_total', 'als_requested', 'alarms'];
    const cell = (v: unknown) => { let t = v === null || v === undefined ? '' : String(v); if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`; return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
    const lines = rows.map((r: any) => { const at = new Date(r.created_at); return cols.map((c) => cell(c === 'date' ? at.toLocaleDateString('en-CA') : c === 'time' ? at.toTimeString().slice(0, 8) : r[c])).join(','); });
    const url = URL.createObjectURL(new Blob([[cols.join(','), ...lines].join('\r\n')], { type: 'text/csv' }));
    Object.assign(document.createElement('a'), { href: url, download: `calls_${from}_${to}.csv` }).click();
    URL.revokeObjectURL(url);
    if (truncated) throw new Error('The export was cut off at 5,000 calls. Choose a shorter date range for the rest.');
  });
  const preset = (n: number) => { setFrom(daysAgo(n)); setTo(today()); };
  return (
    <div className="stack">
      <div className="bar">
        <h1>Statistics</h1>
        <div className="tabs" aria-label="View options">
          {(['summary', 'members', 'compliance'] as const).map((t) => <button key={t} aria-pressed={tab === t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>{{ summary: 'Calls', members: 'Members', compliance: 'Compliance' }[t]}</button>)}
        </div>
      </div>
      {tab === 'members' && <p className="muted small">Member figures are kept by calendar month: the range below is widened to whole months.</p>}
      {tab !== 'compliance' && (
        <div className="filters">
          <Field label="From"><input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} /></Field>
          <Field label="To"><input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} /></Field>
          <button onClick={() => preset(7)}>7 days</button><button onClick={() => preset(30)}>30 days</button><button onClick={() => preset(90)}>90 days</button>
          <button onClick={() => { setFrom(`${today().slice(0, 4)}-01-01`); setTo(today()); }}>This year</button>
          {valid && <button disabled={exp.busy} onClick={download}>Download CSV</button>}
        </div>
      )}
      <Err msg={error || exp.error} />
      {!d ? !error && <Loading /> : tab === 'summary' ? (
        <>
          <div className="tiles">
            <Tile label="Calls" value={d.totals.calls} sub={`${d.totals.cancelled} cancelled`} />
            <Tile label="ALS requested" value={d.totals.als} />
            <Tile label="Deadline alarms" value={d.totals.alarms} sub="missed an assignment, en-route or on-scene deadline" />
            <Tile label="Transported" value={d.totals.transported} sub={d.totals.calls ? `${Math.round((100 * d.totals.transported) / d.totals.calls)}% of calls` : undefined} />
            <Tile label="Median time to on scene" value={fmtDur(d.times.scene_median)} sub={`90th percentile ${fmtDur(d.times.scene_p90)} · ${d.times.measured} calls measured · to the nearest ${d.times.resolution} s`} />
            <Tile label="Median time to en route" value={fmtDur(d.times.roll_median)} sub={`90th percentile ${fmtDur(d.times.roll_p90)}`} />
            <Tile label="Median call length" value={fmtDur(d.times.total_median)} />
          </div>
          <p className="muted small">Times are measured from when the call was created. Patient-level breakdowns come from approved reports only and contain no identifying details.</p>
          <div className="chartgrid">
            <Columns title="Calls per day" rows={d.daily.map((r: any) => ({ label: r.label.slice(5), n: r.n, tip: fmtDate(r.label) }))} every={Math.ceil(d.daily.length / 10)} />
            <Columns title="Calls by hour of day" every={3}
              rows={Array.from({ length: 24 }, (_, h) => ({ label: String(h).padStart(2, '0'), tip: `${String(h).padStart(2, '0')}:00–${String(h).padStart(2, '0')}:59`, n: d.byHour.find((r: Row) => r.label === h)?.n ?? 0 }))} />
            <Columns title="Calls by day of week" rows={DOW.map((label, i) => ({ label, n: d.byDow.find((r: Row) => r.label === i)?.n ?? 0 }))} />
            <BarList title="Nature of call" rows={d.byNature} />
            <BarList title="Call disposition" rows={d.byDisposition} />
            <BarList title="Zone" rows={d.byZone} />
            <BarList title="Priority" rows={[...d.byPriority].sort((a: Row, b: Row) => String(a.label).localeCompare(String(b.label)))} />
            <BarList title="Destination hospital" rows={d.hospitals} />
            <BarList title="Primary impression (from reports)" rows={d.impressions} />
            <BarList title="Patient age group (from reports)" rows={d.ages} />
            <BarList title="Patient outcome (from reports)" rows={d.outcomes} />
          </div>
        </>
      ) : tab === 'members' ? (
        <div className="tablewrap">
          <Table>
            <thead><tr><th>Unit</th><th>Name</th><th>Level</th><th className="num">Calls</th><th className="num">Arrived on scene</th><th className="num">Median dispatch → scene</th><th className="num">Reports filed</th><th>Last call</th></tr></thead>
            <tbody>
              {d.members.map((m: any) => (
                <tr key={m.id}><td><b>{m.unit_number}</b></td><td>{m.name}</td><td>{m.cert_level}</td><td className="num">{m.calls}</td><td className="num">{m.arrived}</td>
                  <td className="num">{fmtDur(m.scene_median)}</td><td className="num">{m.pcrs}</td><td>{fmtDate(m.last_call)}</td></tr>
              ))}
            </tbody>
          </Table>
        </div>
      ) : (
        <div className="stack">
          <div className="tiles">
            <Tile label="Reports awaiting review" value={d.review.n} sub={d.review.oldest ? `oldest submitted ${fmtDateTime(d.review.oldest)}` : undefined} />
            <Tile label="Calls with no report (90 days)" value={d.missingPcr.length} />
            <Tile label="Unfinished drafts over 24h" value={d.staleDrafts.length} />
            <Tile label="Certifications expiring ≤ 60 days" value={d.certs.length} />
          </div>
          <section className="card">
            <h2>Certifications expired or expiring within 60 days</h2>
            <Table><thead><tr><th>Unit</th><th>Name</th><th>Level</th><th>Certification expires</th><th>CPR expires</th></tr></thead>
              <tbody>
                {d.certs.map((m: any) => <tr key={m.id}><td><b>{m.unit_number}</b></td><td>{m.name}</td><td>{m.cert_level}</td>
                  <td className={m.cert_expires && m.cert_expires < today() ? 'errtext' : ''}>{fmtDate(m.cert_expires)}</td>
                  <td className={m.cpr_expires && m.cpr_expires < today() ? 'errtext' : ''}>{fmtDate(m.cpr_expires)}</td></tr>)}
                {!d.certs.length && <tr><td colSpan={5} className="muted">All certifications are current.</td></tr>}
              </tbody></Table>
          </section>
          <section className="card">
            <h2>Other certificates expired or expiring within 60 days</h2>
            <Table><thead><tr><th>Unit</th><th>Name</th><th>Certificate</th><th>Number</th><th>Expires</th></tr></thead>
              <tbody>
                {d.credentials.map((c: any) => <tr key={c.id}><td><b>{c.unit_number}</b></td><td>{c.name}</td><td>{c.kind}</td><td>{c.number || '—'}</td><td className={c.expires_on < today() ? 'errtext' : ''}>{fmtDate(c.expires_on)}</td></tr>)}
                {!d.credentials.length && <tr><td colSpan={5} className="muted">None.</td></tr>}
              </tbody></Table>
          </section>
          <section className="card">
            <h2>Closed calls with no patient care report</h2>
            <Table><thead><tr><th>Call #</th><th>Time</th><th>Nature</th><th>Disposition</th><th>Units</th></tr></thead>
              <tbody>
                {d.missingPcr.map((c: any) => <tr key={c.id}><td><Link to={`/calls/${c.id}`}>{c.call_number}</Link></td><td>{fmtDateTime(c.created_at)}</td><td>{c.nature}</td><td>{c.disposition}</td><td>{c.units ?? '—'}</td></tr>)}
                {!d.missingPcr.length && <tr><td colSpan={5} className="muted">Every call has a report.</td></tr>}
              </tbody></Table>
          </section>
          <section className="card">
            <h2>Drafts untouched for more than 24 hours</h2>
            <Table><thead><tr><th>Call #</th><th>Author</th><th>Status</th><th>Last edited</th></tr></thead>
              <tbody>
                {d.staleDrafts.map((p: any) => <tr key={p.id}><td><Link to={`/pcrs/${p.id}`}>{p.call_number}</Link></td><td>{p.unit_number}</td><td>{p.status}</td><td>{fmtDateTime(p.updated_at)}</td></tr>)}
                {!d.staleDrafts.length && <tr><td colSpan={4} className="muted">None.</td></tr>}
              </tbody></Table>
          </section>
        </div>
      )}
    </div>
  );
}
