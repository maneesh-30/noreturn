// A bad release: a required column with no default, so the old version can no longer insert.
import pg from 'pg';

const client = new pg.Client({ connectionString: process.env.NORETURN_DATABASE_URL });
await client.connect();
await client.query('alter table documents add column owner text');
await client.query("update documents set owner = 'migration'");
await client.query('alter table documents alter column owner set not null');
await client.end();
console.log('bad schema applied');
