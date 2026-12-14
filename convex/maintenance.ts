// Key rotation. Run from the command line after putting a NEW key at the FRONT of DATA_KEYS (keep the old one listed):
//   npx convex run maintenance:rotateKeys
// Every protected field is re-encrypted with the new key in small batches. When it reports 0 remaining, the old key can be removed.
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalMutation } from "./_generated/server";
import { decrypt, encrypt, primaryKeyId } from "./lib/crypto";

// Every encrypted field in the schema. tests/backend.test.ts fails if a new *_enc field is added without listing it here.
export const ENCRYPTED: [string, string][] = [
  ['calls', 'details_enc'], ['call_events', 'note_enc'], ['pcrs', 'data_enc'], ['pcrs', 'review_note_enc'], ['pcr_addenda', 'text_enc'],
  ['members', 'totp_secret_enc'], ['disclosures', 'details_enc'], ['incidents', 'details_enc'], ['incidents', 'resolution_enc'], ['messages', 'text_enc'],
];

export const rotateBatch = internalMutation({
  args: { table: v.string(), field: v.string(), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, a) => {
    if (!ENCRYPTED.some(([t, f]) => t === a.table && f === a.field)) throw new Error('Not an encrypted field');
    const prefix = `v1.${primaryKeyId()}.`;
    const page = await ctx.db.query(a.table as any).paginate({ cursor: a.cursor, numItems: 100 });
    let changed = 0;
    for (const doc of page.page as any[]) {
      const blob = doc[a.field];
      if (typeof blob !== 'string' || !blob || blob.startsWith(prefix)) continue;
      await ctx.db.patch(doc._id, { [a.field]: await encrypt(await decrypt(blob, doc._id), doc._id) }); // same content, same record binding, new key
      changed++;
    }
    return { changed, cursor: page.isDone ? null : page.continueCursor };
  },
});

export const rotateKeys = internalAction({
  args: {},
  handler: async (ctx): Promise<string> => {
    let total = 0;
    for (const [table, field] of ENCRYPTED) {
      let cursor: string | null = null;
      do {
        const r: { changed: number; cursor: string | null } = await ctx.runMutation(internal.maintenance.rotateBatch, { table, field, cursor });
        total += r.changed;
        cursor = r.cursor;
      } while (cursor);
    }
    return total ? `Done: ${total} values re-encrypted with key "${primaryKeyId()}". Run again to confirm 0 remain, then the old key can be removed from DATA_KEYS.`
      : `Nothing to do: everything already uses key "${primaryKeyId()}". Older keys can be removed from DATA_KEYS.`;
  },
});
