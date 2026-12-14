// Deny-by-default, verified mechanically: every function a client can call must pass through guard()/guardAction().
// Adding a public function without an access check fails this test.
import { readdirSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";

const PUBLIC_WITHOUT_SESSION = ['auth.ts:login']; // the sign-in function itself

test("every public Convex function checks the session and roles first", () => {
  const dir = new URL('../convex/', import.meta.url);
  const unguarded: string[] = [];
  let count = 0;
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
    const src = readFileSync(new URL(file, dir), 'utf8');
    const parts = src.split(/^export const (\w+) = (query|mutation|action)\(/m);
    for (let i = 1; i < parts.length; i += 3) {
      const name = parts[i], body = parts[i + 2].split(/^export /m)[0];
      count++;
      const handler = body.slice(body.indexOf('handler:'));
      const firstStatement = handler.split('\n').slice(0, 3).join('\n');
      if (!/await guard(Action)?\(ctx, /.test(firstStatement) && !PUBLIC_WITHOUT_SESSION.includes(`${file}:${name}`)) unguarded.push(`${file}:${name}`);
    }
  }
  expect(count).toBeGreaterThan(60);
  expect(unguarded).toEqual([]);
});

test("no query reads a table without a bound", () => {
  const dir = new URL('../convex/', import.meta.url);
  const offenders: string[] = [];
  for (const file of [...readdirSync(dir), ...readdirSync(new URL('lib/', dir)).map((f) => `lib/${f}`)].filter((f) => f.endsWith('.ts')))
    if (/\.collect\(\)/.test(readFileSync(new URL(file, dir), 'utf8'))) offenders.push(file);
  expect(offenders).toEqual([]); // .take(n) with a named limit everywhere; .collect() grows without bound
});
