import { FastifyInstance } from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import { activateToken, assignIpRange, getTokenId, getOrCreateClient, markScanDone, reportIps, getTokenData } from '../db/index.js';
import { cidrToRange, intToIp, getNextAvailableRange } from '../utils/iprange.js';
import { randomBytes } from 'crypto';

/**
 * AuthPayload interface for client authentication
 */
interface AuthPayload {
    token?: string;
}

/**
 * Register websocket routes for Fastify
 */
export default async function wsRoutes(fastify: FastifyInstance) {

    fastify.get('/ws', { websocket: true }, (socket, req) => {
        console.log("Client connected via WebSocket");
        const { remoteAddress } = req.socket;
        console.log(`Client IP: ${remoteAddress}`);

        let clientId: number | null = null;
        let authed = false;
        let clientToken: string | null = null;

        // Assign new or resume unfinished ip_range
        async function assignIpRangeToClient(clientId: number) {
            const result = await assignIpRange(clientId);
            if (result.cidr) {
                socket.send(JSON.stringify({ type: 'scan_assignment', ipRange: result.cidr, blocklist: '' }));
            } else {
                socket.send(JSON.stringify({ type: 'scan_assignment', error: result.error || 'No available ranges' }));
            }
        }

        socket.on('message', async (message: Buffer) => {
            try {
                const data = JSON.parse(message.toString());
                console.log("Received data:", data);
                switch (data.type) {
                    case 'token_login': {
                        const { token } = data as AuthPayload;
                        if (!token) {
                            socket.send(JSON.stringify({ type: 'auth', success: false, error: 'Token required' }));
                            socket.close();
                            return;
                        }

                        // Check token in tokens table
                        // const tokenId = await getTokenId(token);
                        const tokenData = await getTokenData(token);
                        console.log("Token data:", tokenData)
                        if (!tokenData || !tokenData.id || tokenData.length === 0) {
                            console.log("Invalid token attempt:", token)
                            socket.send(JSON.stringify({ type: 'auth', success: false, error: 'Invalid token' }));
                            socket.close();
                            return;
                        }
                        // Set active status to 1
                        await activateToken(token);
                        // Get or create client
                        const clientIp = req.socket.remoteAddress || null;

                        clientId = await getOrCreateClient(token, tokenData.username || 'Unnamed', clientIp);

                        authed = true;

                        clientToken = token;

                        socket.send(JSON.stringify({ type: 'auth', success: true, token, clientId }));

                        await assignIpRangeToClient(clientId);
                        return;

                        break;
                    }

                    case 'scan_done': {
                        // Client finished range, mark complete and assign new
                        if (data.ipRange && clientId) {
                            await markScanDone(clientId, data.ipRange);
                            await assignIpRangeToClient(clientId);
                        }
                        break;
                    }
                    case 'report_ips': {
                        const { ips } = data;
                        console.log(ips)
                        if (Array.isArray(ips)) {
                            await reportIps(clientId!, ips);
                            socket.send(JSON.stringify({ type: 'report_ack', count: ips.length }));
                        }
                        break;
                    }
                    default:
                        socket.send(JSON.stringify({ type: 'error', message: 'Unknown message type' }));
                }
            } catch (err) {
                socket.send(JSON.stringify({ type: 'error', message: 'Invalid message format' }));
            }
        });
    });
}