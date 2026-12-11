// Re-encrypts every protected field with the current primary key (the first entry in DATA_KEYS).
// Run after adding a new key at the front of DATA_KEYS; once it finishes, the old key can be retired.
import { config } from './config.ts';
import { decrypt, encrypt } from './crypto.ts';
import { migrate, pool, tx } from './db.ts';

// [table, key column, encrypted column, column whose value binds the ciphertext to its record ('' = fixed label)]
const FIELDS: [string, string, string, string][] = [
  ['calls', 'id', 'details_enc', 'id'], ['call_events', 'id', 'note_enc', 'call_id'], ['pcrs', 'id', 'data_enc', 'id'],
  ['pcrs', 'id', 'review_note_enc', 'id'], ['pcr_addenda', 'id', 'text_enc', 'pcr_id'], ['members', 'id', 'totp_secret_enc', 'id'],
  ['disclosures', 'id', 'details_enc', 'pcr_id'], ['incidents', 'id', 'details_enc', 'id'], ['incidents', 'id', 'resolution_enc', 'id'],
  ['messages', 'id', 'text_enc', ''],
];
export async function rotateKeys(log: (m: string) => void = () => {}) {
  const prefix = `v1.${config.primaryKeyId}.`;
  let total = 0;
  await tx(async (db) => {
    await db.query(`set local ems.key_rotation = 'on'`);
    for (const [table, pk, col, bind] of FIELDS) {
      const rows = (await db.query(
        `select ${pk} as pk, ${col} as blob, ${bind ? `${bind}::text` : `'message'`} as aad from ${table} where ${col} is not null and ${col} not like $1`, [`${prefix}%`])).rows;
      for (const r of rows) await db.query(`update ${table} set ${col} = $2 where ${pk} = $1`, [r.pk, encrypt(decrypt(r.blob, r.aad), r.aad)]);
      if (rows.length) log(`${table}.${col}: ${rows.length} re-encrypted`);
      total += rows.length;
    }
  });
  return total;
}

if (import.meta.main) {
  await migrate();
  const total = await rotateKeys(console.log);
  console.log(total ? `Done: ${total} values now use key "${config.primaryKeyId}".` : `Nothing to do: everything already uses key "${config.primaryKeyId}".`);
  await pool.end();
}
