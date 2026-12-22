import pg from 'pg';

const client = new pg.Client({ connectionString: process.env.NORETURN_DATABASE_URL });
await client.connect();
const { rows } = await client.query("insert into documents (title) values ('Seeded') returning id");
await client.end();
console.log('seeding done');
console.log(JSON.stringify({ docId: rows[0].id, token: process.env.API_TOKEN }));
