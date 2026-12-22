// A safe release of the old app: it already adds the column the new version will add, so the new
// version's own migration (which adds it again, without "if not exists") fails after this release.
import pg from 'pg';

const client = new pg.Client({ connectionString: process.env.NORETURN_DATABASE_URL });
await client.connect();
await client.query(`
  create table if not exists documents (
    id serial primary key,
    title text not null,
    status text not null default 'draft'
  )
`);
await client.query('alter table documents add column if not exists note text');
await client.end();
console.log('old schema applied, with the note column');
