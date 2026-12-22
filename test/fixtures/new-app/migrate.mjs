import pg from 'pg';

const client = new pg.Client({ connectionString: process.env.NORETURN_DATABASE_URL });
await client.connect();
if (process.env.NEW_SCHEMA === 'owner-required') {
  // A required column with no default: the old version does not know to fill it.
  await client.query('alter table documents add column owner text');
  await client.query("update documents set owner = 'migration'");
  await client.query('alter table documents alter column owner set not null');
} else {
  await client.query('alter table documents add column note text');
}
await client.end();
console.log('new schema applied');
