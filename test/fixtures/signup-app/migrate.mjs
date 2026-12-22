// Schema of the sign-up fixture. MIGRATE_MODE (read from the version's env file):
//   (none)       the base schema
//   safe         adds a nullable column: harmless for the old version
//   audit-break  adds a required column to `audit` with no default: the old version's second insert fails
import pg from 'pg';

const client = new pg.Client({ connectionString: process.env.NORETURN_DATABASE_URL });
await client.connect();
await client.query('create table if not exists users (id serial primary key, email text not null unique)');
await client.query('create table if not exists audit (id serial primary key, user_id int not null)');
if (process.env.MIGRATE_MODE === 'safe') {
  await client.query('alter table users add column if not exists nickname text');
} else if (process.env.MIGRATE_MODE === 'audit-break') {
  await client.query("alter table audit add column actor text not null default 'migration'");
  await client.query('alter table audit alter column actor drop default');
}
await client.end();
console.log('signup schema applied');
