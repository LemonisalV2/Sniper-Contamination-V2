require('dotenv').config();
const { Pool } = require('pg');

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 30000
});

async function check() {
    try {
        const result = await pool.query(`
            SELECT table_name
            FROM information_schema.tables
            WHERE table_schema = 'public'
              AND table_name IN ('accounts', 'account_sessions')
            ORDER BY table_name
        `);

        console.log('Account tables:', result.rows.map(row => row.table_name));
    } catch (error) {
        console.log('Database check failed:', error.message);
    } finally {
        await pool.end();
    }
}

check();

