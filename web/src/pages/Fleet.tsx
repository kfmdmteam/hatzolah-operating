import { useState } from 'react';
import { STOCK_REASONS, VEHICLE_LOG_KINDS } from '../../../shared.ts';
import { api, get, post } from '../api.ts';
import { Err, Field, Loading, Modal, daysAgo, fmtDate, fmtDateTime, has, today, useAction, useAuth, useLoad } from '../ui.tsx';

function LogForm({ vehicle, onClose }: { vehicle: any; onClose: () => void }) {
  const [f, setF] = useState({ kind: 'check', ok: true, odometer: '', notes: '' });
  const act = useAction();
  return (
    <Modal title={`${vehicle.call_sign}: add log entry`} onClose={onClose}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); act.run(async () => { await post(`/api/vehicles/${vehicle.id}/logs`, { ...f, odometer: f.odometer ? Number(f.odometer) : null }); onClose(); }); }}>
        <Err msg={act.error} />
        <Field label="Type">
          <select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value, ok: e.target.value !== 'issue' })}>
            {VEHICLE_LOG_KINDS.map((k) => <option key={k} value={k}>{{ check: 'Rig check', issue: 'Problem / defect', maintenance: 'Maintenance done', restock: 'Restocked', fuel: 'Fuel' }[k]}</option>)}
          </select>
        </Field>
        {f.kind === 'check' && <label className="check"><input type="checkbox" checked={f.ok} onChange={(e) => setF({ ...f, ok: e.target.checked })} /> Everything checked and in order</label>}
        <Field label="Odometer"><input type="number" min={0} value={f.odometer} onChange={(e) => setF({ ...f, odometer: e.target.value })} /></Field>
        <Field label={f.ok ? 'Notes' : 'What is wrong?'}><textarea rows={3} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} required={!f.ok} /></Field>
        <div className="actions"><button type="button" className="ghost" onClick={onClose}>Cancel</button><button className="primary" disabled={act.busy}>Save</button></div>
      </form>
    </Modal>
  );
}

function Vehicles() {
  const { me } = useAuth();
  const { data, error, reload } = useLoad(() => get('/api/fleet'), [], ['fleet']);
  const [logFor, setLogFor] = useState<any>();
  const act = useAction();
  if (!data) return error ? <Err msg={error} /> : <Loading />;
  const manager = has(me, 'admin', 'service');
  const canLog = has(me, 'admin', 'service', 'member', 'supervisor');
  const issues = data.logs.filter((l: any) => !l.ok && !l.resolved_at);
  return (
    <div className="stack">
      <Err msg={act.error} />
      <div className="tiles">
        {data.vehicles.map((v: any) => {
          const stale = !v.last_check || v.last_check < new Date(Date.now() - 7 * 86_400_000).toISOString();
          return (
            <div className="tile" key={v.id}>
              <span className="muted">{v.kind}{v.station && ` · ${v.station}`}</span>
              <strong>{v.call_sign}</strong>
              <span className={v.in_service ? '' : 'errtext'}>{v.in_service ? 'In service' : 'OUT OF SERVICE'}</span>
              <small className={stale ? 'errtext' : 'muted'}>Last rig check: {v.last_check ? fmtDateTime(v.last_check) : 'never'}</small>
              {v.open_issues > 0 && <small className="errtext">{v.open_issues} open problem{v.open_issues > 1 ? 's' : ''}</small>}
              <div className="actions left">
                {canLog && <button className="small" onClick={() => setLogFor(v)}>Add entry</button>}
                {manager && <button className="small" disabled={act.busy} onClick={() => act.run(async () => { await api('PATCH', `/api/vehicles/${v.id}`, { ...v, in_service: !v.in_service }); await reload(); })}>{v.in_service ? 'Take out of service' : 'Return to service'}</button>}
              </div>
            </div>
          );
        })}
        {!data.vehicles.length && <p className="muted">No vehicles yet. An administrator or service member can add them under Admin → Vehicles.</p>}
      </div>
      <section className="card">
        <h2>Open problems</h2>
        <ul className="plain">
          {issues.map((l: any) => (
            <li key={l.id}><b>{l.call_sign}</b> · {fmtDateTime(l.at)} · {l.unit_number}<br />{l.notes}{' '}
              {manager && <button className="small" disabled={act.busy} onClick={() => act.run(async () => { await post(`/api/vehicle-logs/${l.id}/resolve`); await reload(); })}>Mark fixed</button>}</li>
          ))}
          {!issues.length && <li className="muted">None.</li>}
        </ul>
      </section>
      <div className="tablewrap">
        <table>
          <thead><tr><th>When</th><th>Vehicle</th><th>Type</th><th>By</th><th className="num">Odometer</th><th>Notes</th></tr></thead>
          <tbody>
            {data.logs.map((l: any) => <tr key={l.id}><td>{fmtDateTime(l.at)}</td><td>{l.call_sign}</td><td>{l.kind}{!l.ok && (l.resolved_at ? ' (fixed)' : ' (open)')}</td><td>{l.unit_number}</td><td className="num">{l.odometer ?? '—'}</td><td>{l.notes}</td></tr>)}
            {!data.logs.length && <tr><td colSpan={6} className="muted">No entries in the last 60 days.</td></tr>}
          </tbody>
        </table>
      </div>
      {logFor && <LogForm vehicle={logFor} onClose={() => { setLogFor(undefined); reload(); }} />}
    </div>
  );
}

function MoveForm({ item, location, level, manager, onClose }: { item: any; location: any; level?: any; manager: boolean; onClose: () => void }) {
  const [mode, setMode] = useState(manager ? 'restock' : 'used');
  const [n, setN] = useState(''), [note, setNote] = useState('');
  const [min, setMin] = useState(String(level?.min_qty ?? 0)), [exp, setExp] = useState(level?.expires_on ?? '');
  const act = useAction();
  const qty = level?.qty ?? 0;
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const num = Number(n);
    const body: any = { item_id: item.id, location_id: location.id, reason: mode, note };
    if (mode === 'count') body.set_qty = num; else if (mode === 'settings') body.reason = 'count'; else body.delta = mode === 'restock' ? num : -num;
    if (manager && (mode === 'settings' || mode === 'restock' || mode === 'count')) { body.min_qty = Number(min); body.expires_on = exp || null; }
    act.run(async () => { await post('/api/stock/moves', body); onClose(); });
  };
  return (
    <Modal title={`${item.name} — ${location.name}`} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <p>On hand: <b>{qty}</b> {item.unit}{level?.min_qty ? ` · minimum ${level.min_qty}` : ''}</p>
        <Err msg={act.error} />
        {manager && (
          <Field label="What are you doing?">
            <select value={mode} onChange={(e) => setMode(e.target.value)}>
              <option value="restock">Adding stock</option><option value="used">Used on a call</option><option value="count">Physical count (set exact quantity)</option>
              <option value="expired">Removing expired</option><option value="damaged">Removing damaged</option><option value="transfer">Moved elsewhere</option><option value="settings">Only change minimum / expiry</option>
            </select>
          </Field>
        )}
        {mode !== 'settings' && <Field label={mode === 'count' ? 'Quantity counted' : mode === 'restock' ? 'Quantity added' : 'Quantity removed'}><input type="number" min={mode === 'count' ? 0 : 1} value={n} onChange={(e) => setN(e.target.value)} required autoFocus /></Field>}
        {manager && ['restock', 'count', 'settings'].includes(mode) && (
          <>
            <Field label="Minimum to keep here" hint="Below this the item shows as low."><input type="number" min={0} value={min} onChange={(e) => setMin(e.target.value)} required /></Field>
            <Field label="Earliest expiry date at this location"><input type="date" value={exp} onChange={(e) => setExp(e.target.value)} /></Field>
          </>
        )}
        {mode !== 'settings' && <Field label="Note"><input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder={mode === 'used' ? 'e.g. call number' : ''} /></Field>}
        <div className="actions"><button type="button" className="ghost" onClick={onClose}>Cancel</button><button className="primary" disabled={act.busy}>Save</button></div>
      </form>
    </Modal>
  );
}

function Stock() {
  const { me } = useAuth();
  const { data, error } = useLoad(() => get('/api/stock'), [], ['stock']);
  const [loc, setLoc] = useState(''), [only, setOnly] = useState(false);
  const [edit, setEdit] = useState<{ item: any; location: any }>();
  const [newItem, setNewItem] = useState({ name: '', category: '', unit: 'each' }), [newLoc, setNewLoc] = useState('');
  const [history, setHistory] = useState(false);
  const act = useAction();
  const moves = useLoad(() => (history ? get('/api/stock/moves') : Promise.resolve(null)), [history], ['stock']);
  if (!data) return error ? <Err msg={error} /> : <Loading />;
  const manager = has(me, 'admin', 'service');
  const canUse = has(me, 'admin', 'service', 'member', 'supervisor');
  const locations = data.locations.filter((l: any) => l.active);
  const location = locations.find((l: any) => l.id === loc) ?? locations[0];
  const soon = daysAgo(-60);
  const level = (itemId: string, locId: string) => data.levels.find((l: any) => l.item_id === itemId && l.location_id === locId);
  const flag = (l: any) => (!l ? '' : l.expires_on && l.expires_on < today() ? 'Expired' : l.qty < l.min_qty ? 'Low' : l.expires_on && l.expires_on < soon ? 'Expiring' : '');
  const problems = data.levels.filter((l: any) => flag(l) && locations.some((x: any) => x.id === l.location_id)).length;
  const items = data.items.filter((i: any) => i.active && (!only || flag(level(i.id, location?.id))));
  return (
    <div className="stack">
      <Err msg={act.error} />
      {!locations.length ? <div className="empty">No stock locations yet.{manager && ' Add one below (for example "Bus 1", "Main garage cabinet").'}</div> : (
        <>
          <div className="filters">
            <Field label="Location"><select value={location.id} onChange={(e) => setLoc(e.target.value)}>{locations.map((l: any) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></Field>
            <label className="check"><input type="checkbox" checked={only} onChange={(e) => setOnly(e.target.checked)} /> Only low / expiring</label>
            <span className={problems ? 'errtext' : 'muted'}>{problems ? `${problems} item${problems > 1 ? 's' : ''} low or expiring across all locations` : 'All locations fully stocked'}</span>
          </div>
          <div className="tablewrap">
            <table>
              <thead><tr><th>Item</th><th>Category</th><th className="num">On hand</th><th className="num">Minimum</th><th>Expires</th><th>Status</th><th /></tr></thead>
              <tbody>
                {items.map((i: any) => {
                  const l = level(i.id, location.id), f = flag(l);
                  return (
                    <tr key={i.id}>
                      <td><b>{i.name}</b></td><td>{i.category}</td><td className="num">{l?.qty ?? 0} {i.unit}</td><td className="num">{l?.min_qty ?? 0}</td>
                      <td>{l?.expires_on ? fmtDate(l.expires_on) : '—'}</td><td className={f ? 'errtext' : ''}>{f || 'OK'}</td>
                      <td>{canUse && <button className="small" onClick={() => setEdit({ item: i, location })}>{manager ? 'Update' : 'Record use'}</button>}</td>
                    </tr>
                  );
                })}
                {!items.length && <tr><td colSpan={7} className="muted">{only ? 'Nothing low or expiring here.' : 'No items yet.'}</td></tr>}
              </tbody>
            </table>
          </div>
        </>
      )}
      {manager && (
        <section className="card stack">
          <h2>Set up</h2>
          <form className="filters" onSubmit={(e) => { e.preventDefault(); act.run(async () => { await post('/api/stock/items', { ...newItem, category: newItem.category || 'General' }); setNewItem({ name: '', category: '', unit: 'each' }); }); }}>
            <Field label="New item"><input value={newItem.name} onChange={(e) => setNewItem({ ...newItem, name: e.target.value })} required placeholder="e.g. Adult BVM" /></Field>
            <Field label="Category"><input value={newItem.category} onChange={(e) => setNewItem({ ...newItem, category: e.target.value })} placeholder="Airway, Trauma, Meds…" list="cats" /></Field>
            <datalist id="cats">{[...new Set(data.items.map((i: any) => i.category))].map((c: any) => <option key={c} value={c} />)}</datalist>
            <Field label="Unit"><input value={newItem.unit} onChange={(e) => setNewItem({ ...newItem, unit: e.target.value })} required /></Field>
            <button disabled={act.busy}>Add item</button>
          </form>
          <form className="filters" onSubmit={(e) => { e.preventDefault(); act.run(async () => { await post('/api/stock/locations', { name: newLoc }); setNewLoc(''); }); }}>
            <Field label="New location"><input value={newLoc} onChange={(e) => setNewLoc(e.target.value)} required placeholder="e.g. Bus 1" /></Field>
            <button disabled={act.busy}>Add location</button>
          </form>
        </section>
      )}
      <div className="actions left"><button onClick={() => setHistory(!history)}>{history ? 'Hide' : 'Show'} stock movement history</button></div>
      {history && moves.data && (
        <div className="tablewrap">
          <table>
            <thead><tr><th>When</th><th>Item</th><th>Location</th><th className="num">Change</th><th className="num">After</th><th>Reason</th><th>By</th><th>Note</th></tr></thead>
            <tbody>
              {moves.data.moves.map((m: any) => <tr key={m.id}><td>{fmtDateTime(m.at)}</td><td>{m.item}</td><td>{m.location}</td><td className="num">{m.delta > 0 ? `+${m.delta}` : m.delta}</td><td className="num">{m.qty_after}</td><td>{m.reason}</td><td>{m.unit_number}</td><td>{m.note}</td></tr>)}
              {!moves.data.moves.length && <tr><td colSpan={8} className="muted">No movements yet.</td></tr>}
            </tbody>
          </table>
        </div>
      )}
      {edit && <MoveForm item={edit.item} location={edit.location} level={level(edit.item.id, edit.location.id)} manager={manager} onClose={() => setEdit(undefined)} />}
    </div>
  );
}
void STOCK_REASONS;

export function Fleet() {
  const [tab, setTab] = useState<'stock' | 'vehicles'>('vehicles');
  return (
    <div className="stack">
      <div className="bar">
        <h1>Fleet &amp; stock</h1>
        <div className="tabs"><button className={tab === 'vehicles' ? 'on' : ''} onClick={() => setTab('vehicles')}>Vehicles</button><button className={tab === 'stock' ? 'on' : ''} onClick={() => setTab('stock')}>Stock</button></div>
      </div>
      {tab === 'vehicles' ? <Vehicles /> : <Stock />}
    </div>
  );
}
