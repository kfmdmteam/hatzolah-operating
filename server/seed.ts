// Creates the first admin account. With --demo, also loads fictional members, vehicles,
// hospitals and ~90 days of made-up call history so the board and reports can be tried out.
import { randomUUID } from 'node:crypto';
import { DISPOSITIONS, NATURES } from '../shared.ts';
import { encryptJson, hashPassword, tempPassword } from './crypto.ts';
import { migrate, pool, q, q1 } from './db.ts';

await migrate();
const demo = process.argv.includes('--demo');

let admin = await q1(`select id, unit_number from members where 'admin' = any(roles) and active limit 1`);
if (admin) {
  console.log(`An admin account already exists (unit ${admin.unit_number}); not creating another.`);
} else {
  const unit = process.env.ADMIN_UNIT ?? 'ADMIN';
  const password = tempPassword();
  admin = await q1(
    `insert into members (unit_number, first_name, last_name, roles, cert_level, password_hash) values ($1,'System','Administrator','{admin}','None',$2) returning id, unit_number`,
    [unit, await hashPassword(password)]);
  console.log(`\nAdmin account created.\n  Unit number:        ${unit}\n  Temporary password: ${password}\n\nYou will be asked to choose a new password at first sign-in. This password is not shown again.\n`);
}

if (demo) {
  if ((await q1('select count(*)::int as n from calls')).n > 0) {
    console.log('Calls already exist; skipping demo data.');
  } else {
    const rnd = (n: number) => Math.floor(Math.random() * n);
    const pick = <T>(a: readonly T[]) => a[rnd(a.length)];
    const password = tempPassword();
    const hash = await hashPassword(password);
    const people = [
      ['D-1', 'Dina', 'Demo', 'dispatcher', 'None'], ['S-1', 'Shmuel', 'Sample', 'supervisor', 'Paramedic'],
      ['B-1', 'Binyomin', 'Board', 'board', 'None'], ['V-1', 'Velvel', 'Service', 'service', 'None'], ['P-1', 'Pinchas', 'Privacy', 'privacy', 'None'],
      ...['Avi', 'Baruch', 'Chaim', 'Dovid', 'Eli', 'Feivel', 'Gedalya', 'Hershy', 'Itzik', 'Yanky', 'Kalman', 'Leib'].map(
        (n, i) => [`H-${10 + i}`, n, 'Example', 'member', i % 4 === 0 ? 'Paramedic' : 'EMT']),
    ];
    const members: string[] = [];
    for (const [unit, first, last, role, cert] of people) {
      const r = await q1(
        `insert into members (unit_number, first_name, last_name, phone, roles, cert_level, cert_expires, cpr_expires, on_duty, password_hash)
         values ($1,$2,$3,$4,array[$5],$6, current_date + $7::int, current_date + $8::int, $9, $10) returning id`,
        [unit, first, last, `555-01${String(rnd(100)).padStart(2, '0')}`, role, cert, rnd(700) - 20, rnd(700) + 10, role === 'member' && rnd(3) > 0, hash]);
      if (role === 'member') members.push(r.id);
    }
    for (const [sign, station] of [['Bus 1', 'Main garage'], ['Bus 2', 'Main garage'], ['Bus 3', 'North garage']])
      await q('insert into vehicles (call_sign, station) values ($1,$2)', [sign, station]);
    const hospitals: string[] = [];
    for (const name of ['General Hospital (demo)', 'University Medical Center (demo)', "Children's Hospital (demo)"])
      hospitals.push((await q1('insert into hospitals (name) values ($1) returning id', [name])).id);
    const zones = ['North', 'South', 'East', 'West', 'Central'];
    const streets = ['Maple Ave', 'Oak St', 'Elm St', 'Cedar Ln', 'Park Pl', 'Main St'];
    for (let i = 0; i < 420; i++) {
      const id = randomUUID();
      const hour = pick([8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 10, 11, 19, 20, 2, 5, 23]);
      const at = new Date(Date.now() - (rnd(90) + 1) * 86_400_000);
      at.setHours(hour, rnd(60), rnd(60));
      const t = (s: number) => new Date(at.getTime() + s * 1000);
      const roll = 20 + rnd(70), scene = roll + 60 + rnd(260), disp = pick([...DISPOSITIONS, 'Transported', 'Transported', 'RMA / refusal']);
      const transported = disp === 'Transported', done = scene + 600 + rnd(2400);
      await q(
        `insert into calls (id, call_number, created_at, created_by, priority, nature, zone, details_enc, status, disposition, hospital_id,
                            dispatched_at, enroute_at, on_scene_at, transporting_at, at_hospital_at, closed_at)
         values ($1, to_char($2::timestamptz, 'YY') || '-' || lpad(nextval('call_number_seq')::text, 6, '0'), $2,$3,$4,$5,$6,$7,'closed',$8,$9,$10,$11,$12,$13,$14,$15)`,
        [id, at, admin.id, 1 + rnd(3), pick(NATURES), pick(zones),
          encryptJson({ address: `${100 + rnd(900)} ${pick(streets)} (demo)`, apt: '', cross_street: '', callback_phone: '555-0100', caller_name: '', patient_info: '', notes: 'Demo call' }, id),
          disp, transported ? pick(hospitals) : null, t(5), t(roll), t(scene), transported ? t(scene + 500) : null, transported ? t(scene + 1100) : null, t(done)]);
      for (const m of new Set([pick(members), pick(members)]))
        await q(
          `insert into call_responders (call_id, member_id, status, dispatched_at, enroute_at, on_scene_at, cleared_at) values ($1,$2,'cleared',$3,$4,$5,$6)`,
          [id, m, t(5), t(roll + rnd(30)), t(scene + rnd(90)), t(done)]);
    }
    // Stock: one cabinet per vehicle plus the garage, with typical BLS supplies.
    const locs: string[] = [];
    for (const v of await q('select id, call_sign from vehicles order by call_sign'))
      locs.push((await q1('insert into stock_locations (name, vehicle_id) values ($1,$2) returning id', [v.call_sign, v.id])).id);
    locs.push((await q1(`insert into stock_locations (name) values ('Main garage storeroom') returning id`)).id);
    const supplies: [string, string, string, number][] = [
      ['Oxygen cylinder (D)', 'Airway', 'each', 2], ['Adult BVM', 'Airway', 'each', 2], ['Pediatric BVM', 'Airway', 'each', 1], ['Non-rebreather mask, adult', 'Airway', 'each', 6],
      ['Nasal cannula', 'Airway', 'each', 6], ['OPA set', 'Airway', 'set', 2], ['AED pads, adult', 'Cardiac', 'pair', 2], ['AED pads, pediatric', 'Cardiac', 'pair', 1],
      ['Aspirin 81 mg', 'Medications', 'bottle', 1], ['Oral glucose', 'Medications', 'tube', 3], ['Epinephrine auto-injector, adult', 'Medications', 'each', 2],
      ['Naloxone nasal 4 mg', 'Medications', 'each', 2], ['Trauma dressing', 'Trauma', 'each', 6], ['Tourniquet', 'Trauma', 'each', 2], ['Cervical collar, adjustable', 'Trauma', 'each', 3],
      ['Gloves, large', 'PPE', 'box', 2], ['N95 mask', 'PPE', 'each', 10], ['OB kit', 'General', 'each', 1], ['Glucometer strips', 'General', 'vial', 1],
    ];
    for (const [name, category, unit, min] of supplies) {
      const item = (await q1('insert into stock_items (name, category, unit) values ($1,$2,$3) returning id', [name, category, unit])).id;
      for (const loc of locs) {
        const garage = loc === locs.at(-1);
        await q('insert into stock_levels (item_id, location_id, qty, min_qty, expires_on) values ($1,$2,$3,$4, case when $5 then current_date + $6::int end)',
          [item, loc, garage ? min * 4 + rnd(6) : Math.max(0, min - 1 + rnd(3)), garage ? min * 2 : min, category === 'Medications' || category === 'Cardiac', rnd(500) - 20]);
      }
    }
    console.log(`Demo data loaded. Demo accounts D-1 (dispatcher), S-1 (supervisor), B-1 (board), V-1 (service), P-1 (privacy officer), H-10..H-21 (members)\n  share this temporary password: ${password}\n`);
  }
}
await pool.end();
