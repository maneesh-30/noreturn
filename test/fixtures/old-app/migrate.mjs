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
await client.end();
console.log('old schema applied');
