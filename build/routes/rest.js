import pool, { getTokenData } from '../db/index.js';
export default async function restRoutes(fastify) {
    // Get all clients
    fastify.get('/clients', async () => {
        const [rows] = await pool.query('SELECT * FROM clients');
        return rows;
    });
    // Get all IP addresses
    fastify.get('/ips', async () => {
        const [rows] = await pool.query('SELECT * FROM ip_addresses');
        return rows;
    });
    // Get all scan tasks
    fastify.get('/scan-tasks', async () => {
        const [rows] = await pool.query('SELECT * FROM scan_tasks');
        return rows;
    });
    // Get all reports
    fastify.get('/reports', async () => {
        const [rows] = await pool.query('SELECT * FROM ip_reports');
        return rows;
    });
    // check api token
    fastify.get('/check-token', async (request, reply) => {
        const { token } = request.query;
        if (!token) {
            return reply.status(400).send({ error: 'Token is required' });
        }
        // Check token in database
        const tokenData = await getTokenData(token);
        if (!tokenData || !tokenData.id || tokenData.length === 0) {
            return reply.status(401).send({ error: 'Invalid token' });
        }
        return { data: tokenData, valid: true };
    });
    fastify.get("/get_creds", async (request, reply) => {
        const { key } = request.query;
        if (key !== "supersecretkey") {
            return reply.status(403).send({ error: 'Forbidden' });
        }
        ;
        const configToSend = {
            MARIADB_DSN: process.env.MARIADB_DSN,
            CLIENT_ID: process.env.CLIENT_ID,
            PORTS: process.env.PORTS,
            RATE: process.env.RATE,
        };
        return { configToSend };
    });
    // Add more REST endpoints as needed
}
