/// Second half of `pnpm db:migrate`: gives every column of Wain's tables the
/// plain default (string, number, boolean) `src/lib/schema.ts` declares, where
/// the database has none (#276). Better Auth writes such a default only when it
/// adds the column to a table that exists, never when it creates the table, so
/// one schema made two databases: production's `app_session.app` had its
/// default, a fresh database's didn't. Raw SQL writes these tables, and a
/// writer leaning on a declared default must find it on either.
///
/// Sets only a missing default, as Better Auth never moves a changed one
/// either, so a deploy whose schema adds none takes no lock.
///
/// It also drops NOT NULL from every column the schema now declares optional,
/// which Better Auth never alters on a column that exists: `machine_run`'s
/// `machineId` went optional when base builds got runs of their own (#259).
/// Only ever that way round, which no row can fail.
import { existsSync } from "node:fs";

import pg from "pg";

import { wainTables } from "../src/lib/schema.ts";

type Field = { type: unknown; defaultValue?: unknown; unique?: boolean; required?: boolean };

/// Better Auth's own test for a default it writes on an added column.
const plainDefault = (f: Field) =>
  ["string", "number", "boolean"].includes(f.type as string) &&
  f.defaultValue != null &&
  typeof f.defaultValue !== "function" &&
  !(f.unique && f.required === false);

// The files `auth migrate` reads, `.env.local` over `.env`, neither over the environment.
for (const file of [".env.local", ".env"]) if (existsSync(file)) process.loadEnvFile(file);
if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is not set.");
  process.exit(1);
}
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();

const { rows } = await db.query<{ table: string; column: string; noDefault: boolean; notNull: boolean }>(
  `select table_name as table, column_name as column, column_default is null as "noDefault", is_nullable = 'NO' as "notNull"
     from information_schema.columns where table_schema = current_schema()`,
);
const missing = new Set(rows.filter((r) => r.noDefault).map((r) => `${r.table}.${r.column}`));
const notNull = new Set(rows.filter((r) => r.notNull).map((r) => `${r.table}.${r.column}`));

for (const { modelName, fields } of Object.values(wainTables.schema)) {
  for (const [column, field] of Object.entries(fields as Record<string, Field>)) {
    if (field.required === false && notNull.has(`${modelName}.${column}`)) {
      await db.query(`alter table ${db.escapeIdentifier(modelName)} alter column ${db.escapeIdentifier(column)} drop not null`);
      console.log(`${modelName}.${column} may now be null.`);
    }
    if (!plainDefault(field) || !missing.has(`${modelName}.${column}`)) continue;
    const value = field.defaultValue;
    const literal = typeof value === "string" ? db.escapeLiteral(value) : String(value);
    await db.query(
      `alter table ${db.escapeIdentifier(modelName)} alter column ${db.escapeIdentifier(column)} set default ${literal}`,
    );
    console.log(`${modelName}.${column} now defaults to ${literal}.`);
  }
}
await db.end();
