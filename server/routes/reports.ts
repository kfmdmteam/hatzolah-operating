import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit, requireRole } from '../auth.ts';
import { config } from '../config.ts';
import { q, q1 } from '../db.ts';

// All reports are built from de-identified columns only; nothing here decrypts patient data.
const range = z.object({ from: z.string().date(), to: z.string().date() });
const IN_RANGE = `c.created_at >= ($1::date)::timestamp at time zone $3 and c.created_at < ($2::date + 1)::timestamp at time zone $3`;
const secs = (a: string, b: string) => `extract(epoch from (${a} - ${b}))`;
const pct = (p: number, expr: string) => `round(percentile_cont(${p}) within group (order by ${expr}))::int`;

const csvCell = (v: unknown) => {
  let t = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`; // neutralise spreadsheet formulas
  return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};

export async function reportRoutes(app: FastifyInstance) {
  app.get('/api/reports/summary', async (req) => {
    requireRole(req, 'admin', 'supervisor', 'board');
    const { from, to } = range.parse(req.query);
    const a = [from, to, config.orgTz];
    const group = (expr: string, extra = '') => q(
      `select ${expr} as label, count(*)::int as n from calls c where ${IN_RANGE} ${extra} group by 1 order by 2 desc, 1`, a);
    const scene = secs('c.on_scene_at', 'c.created_at'), roll = secs('c.enroute_at', 'c.created_at'), total = secs('c.closed_at', 'c.created_at');
    const pcrGroup = (col: string, limit = 12) => q(
      `select coalesce(${col}, 'Not recorded') as label, count(*)::int as n from pcrs p join calls c on c.id = p.call_id
        where ${IN_RANGE} and p.status <> 'draft' group by 1 order by 2 desc limit ${limit}`, a);
    const [totals, times, byNature, byZone, byPriority, byDisposition, byHour, byDow, daily, outcomes, impressions, ages, hospitals] = await Promise.all([
      q1(`select count(*)::int as calls, count(*) filter (where c.status = 'cancelled')::int as cancelled,
                 count(*) filter (where c.disposition = 'Transported')::int as transported,
                 count(*) filter (where c.status not in ('closed','cancelled'))::int as open,
                 count(c.als_requested_at)::int as als
            from calls c where ${IN_RANGE}`, a),
      q1(`select ${pct(0.5, roll)} as roll_median, ${pct(0.9, roll)} as roll_p90,
                 ${pct(0.5, scene)} as scene_median, ${pct(0.9, scene)} as scene_p90, round(avg(${scene}))::int as scene_avg,
                 ${pct(0.5, total)} as total_median, count(c.on_scene_at)::int as measured
            from calls c where ${IN_RANGE} and c.status <> 'cancelled'`, a),
      group('c.nature'), group(`coalesce(nullif(c.zone, ''), 'Unspecified')`), group(`'Priority ' || c.priority`),
      group(`coalesce(c.disposition, 'Open')`),
      q(`select extract(hour from c.created_at at time zone $3)::int as label, count(*)::int as n from calls c where ${IN_RANGE} group by 1 order by 1`, a),
      q(`select extract(dow from c.created_at at time zone $3)::int as label, count(*)::int as n from calls c where ${IN_RANGE} group by 1 order by 1`, a),
      q(`select to_char(c.created_at at time zone $3, 'YYYY-MM-DD') as label, count(*)::int as n,
                ${pct(0.5, scene)} as scene_median from calls c where ${IN_RANGE} group by 1 order by 1`, a),
      pcrGroup('p.outcome'), pcrGroup('p.impression'), pcrGroup('p.age_group'),
      q(`select h.name as label, count(*)::int as n from calls c join hospitals h on h.id = c.hospital_id where ${IN_RANGE} group by 1 order by 2 desc`, a),
    ]);
    return { from, to, totals, times, byNature, byZone, byPriority, byDisposition, byHour, byDow, daily, outcomes, impressions, ages, hospitals };
  });

  app.get('/api/reports/members', async (req) => {
    requireRole(req, 'admin', 'supervisor', 'board');
    const { from, to } = range.parse(req.query);
    const rt = secs('x.on_scene_at', 'x.dispatched_at');
    return {
      members: await q(
        `select m.id, m.unit_number, m.first_name || ' ' || m.last_name as name, m.cert_level,
                count(x.call_id)::int as calls, count(x.on_scene_at)::int as arrived,
                ${pct(0.5, rt)} as scene_median, max(x.created_at) as last_call,
                (select count(*)::int from pcrs p join calls c on c.id = p.call_id where p.author_id = m.id and p.status <> 'draft' and ${IN_RANGE}) as pcrs
           from members m left join (
                select r.member_id, r.call_id, r.on_scene_at, r.dispatched_at, c.created_at
                  from call_responders r join calls c on c.id = r.call_id and ${IN_RANGE}) x on x.member_id = m.id
          where m.active group by m.id order by calls desc, m.unit_number`, [from, to, config.orgTz]),
    };
  });

  app.get('/api/reports/compliance', async (req) => {
    requireRole(req, 'admin', 'supervisor', 'board', 'privacy');
    const [missingPcr, review, staleDrafts, certs, credentials] = await Promise.all([
      q(`select c.id, c.call_number, c.nature, c.created_at, c.disposition,
                (select string_agg(m.unit_number, ', ' order by m.unit_number) from call_responders r join members m on m.id = r.member_id where r.call_id = c.id) as units
           from calls c where c.status = 'closed' and c.created_at > now() - interval '90 days'
            and c.disposition not in ('No patient found', 'Cancelled en route', 'False alarm')
            and not exists (select 1 from pcrs p where p.call_id = c.id) order by c.created_at desc limit 200`),
      q1(`select count(*)::int as n, min(submitted_at) as oldest from pcrs where status = 'submitted'`),
      q(`select p.id, c.call_number, m.unit_number, p.status, p.updated_at from pcrs p join calls c on c.id = p.call_id
           join members m on m.id = p.author_id where p.status in ('draft','returned') and p.updated_at < now() - interval '24 hours'
          order by p.updated_at limit 200`),
      q(`select id, unit_number, first_name || ' ' || last_name as name, cert_level, cert_expires, cpr_expires from members
          where active and (cert_expires < current_date + 60 or cpr_expires < current_date + 60)
          order by least(coalesce(cert_expires, 'infinity'), coalesce(cpr_expires, 'infinity'))`),
      q(`select c.id, m.unit_number, m.first_name || ' ' || m.last_name as name, c.kind, c.number, c.expires_on from credentials c
           join members m on m.id = c.member_id where m.active and c.expires_on < current_date + 60 order by c.expires_on`),
    ]);
    return { missingPcr, review, staleDrafts, certs, credentials };
  });

  app.get('/api/reports/calls.csv', async (req, reply) => {
    requireRole(req, 'admin', 'supervisor', 'board');
    const { from, to } = range.parse(req.query);
    const rows = await q(
      `select c.call_number, to_char(c.created_at at time zone $3, 'YYYY-MM-DD') as date, to_char(c.created_at at time zone $3, 'HH24:MI:SS') as time,
              c.priority, c.nature, c.zone, c.status, c.disposition, h.name as hospital,
              round(${secs('c.enroute_at', 'c.created_at')})::int as seconds_to_enroute,
              round(${secs('c.on_scene_at', 'c.created_at')})::int as seconds_to_on_scene,
              round(${secs('c.closed_at', 'c.created_at')})::int as seconds_total,
              (select string_agg(m.unit_number, ' ' order by m.unit_number) from call_responders r join members m on m.id = r.member_id where r.call_id = c.id) as units,
              (select count(*)::int from pcrs p where p.call_id = c.id and p.status <> 'draft') as pcrs
         from calls c left join hospitals h on h.id = c.hospital_id where ${IN_RANGE} order by c.created_at`, [from, to, config.orgTz]);
    await audit(req, 'report.export', 'call', undefined, { from, to, rows: rows.length });
    const cols = ['call_number', 'date', 'time', 'priority', 'nature', 'zone', 'status', 'disposition', 'hospital',
      'seconds_to_enroute', 'seconds_to_on_scene', 'seconds_total', 'units', 'pcrs'];
    const csv = [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\r\n');
    reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="calls_${from}_${to}.csv"`);
    return csv;
  });
}
