import Fastify from 'fastify';
import restRoutes from './routes/rest.js';
import wsRoutes from './routes/ws.js';
import pool from './db/index.js';
import fastifyWebsocket from '@fastify/websocket';

import fastifyCors from '@fastify/cors';

const fastify = Fastify({ logger: true });

await fastify.register(fastifyWebsocket);

//use fastify cors
await fastify.register(fastifyCors, {
    origin: '*',
});

// Register REST API routes
restRoutes(fastify);

// Register WebSocket routes
wsRoutes(fastify);
const start = async () => {
    try {
        // Test DB connection
        await pool.query('SELECT 1');
        fastify.log.info('Database connected');
        await fastify.listen({ port: 4000, host: '0.0.0.0' });
        fastify.log.info('Server running on http://localhost:4000');
    } catch (err) {
        fastify.log.error(err);
        process.exit(1);
    }
};

start();