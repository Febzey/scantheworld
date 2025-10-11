import { FastifyInstance } from 'fastify';
import { activateToken, assignIpRange, getOrCreateClient, markScanDone, reportIps, getTokenData } from '../db/index.js';

// The strongly typed interface below makes it clear what shape each reported IP
// should have, so downstream persistence never blindly trusts arbitrary payloads.
type ReportedIp = {
    address: string;
    hostname?: string;
    os?: string;
    [key: string]: unknown;
};

// Enumerating the messages the server understands turns the handler into a smart
// switch instead of an "any"-driven parser, so callers get deterministic responses.
type IncomingMessage =
    | { type: 'token_login'; token?: string }
    | { type: 'scan_done'; ipRange?: string }
    | { type: 'report_ips'; ips?: ReportedIp[] }
    | { type: 'request_assignment' }
    | { type: string; [key: string]: unknown };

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
            // Wrapping the assignment call protects the control plane so one failing
            // DB round-trip doesn't silently kill the socket; instead we surface it.
            try {
                const result = await assignIpRange(clientId);
                if (result.cidr) {
                    sendMessage({
                        type: 'scan_assignment',
                        ipRange: result.cidr,
                        blocklist: result.blocklist ?? '',
                    });
                } else {
                    sendMessage({ type: 'scan_assignment', error: result.error || 'No available ranges' });
                }
            } catch (error) {
                fastify.log.error({ err: error, clientId }, 'Failed to assign IP range');
                sendMessage({ type: 'error', error: 'Failed to assign IP range' });
            }
        }

        // Centralize JSON encoding and error logging so every outbound frame is
        // serialized the same way, and wire errors to Fastify's logger instead of
        // crashing on an exception thrown by the ws client.
        const sendMessage = (payload: Record<string, unknown>) => {
            try {
                socket.send(JSON.stringify(payload));
            } catch (err) {
                fastify.log.error({ err, payload }, 'Failed to send websocket message');
            }
        };

        // Lightweight guard rail that every handler can tap before writing state,
        // giving consistent "you need to auth first" semantics while staying DRY.
        const ensureAuthenticated = (action: string): boolean => {
            if (!authed || !clientId) {
                sendMessage({ type: 'error', error: `Authentication required before ${action}` });
                return false;
            }
            return true;
        };

        // Explicit message parsing isolates malformed frames and downgrades them
        // to a controlled error response, so a bad JSON payload can’t throw the loop.
        const parseMessage = (raw: Buffer): IncomingMessage | null => {
            try {
                const parsed = JSON.parse(raw.toString());
                if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') {
                    return null;
                }
                return parsed as IncomingMessage;
            } catch (error) {
                fastify.log.debug({ err: error }, 'Failed to parse websocket message');
                return null;
            }
        };

        socket.on('message', async (message: Buffer) => {
            try {
                const data = parseMessage(message);
                if (!data) {
                    sendMessage({ type: 'error', error: 'Invalid message format' });
                    return;
                }
                fastify.log.debug({ data }, 'Websocket message received');
                switch (data.type) {
                    case 'token_login': {
                        const token = typeof data.token === 'string' ? data.token.trim() : undefined;
                        if (!token) {
                            sendMessage({ type: 'auth', success: false, error: 'Token required' });
                            socket.close();
                            return;
                        }

                        // Check token in tokens table
                        // const tokenId = await getTokenId(token);
                        const tokenData = await getTokenData(token);
                        console.log("Token data:", tokenData)
                        if (!tokenData || !tokenData.id) {
                            console.log("Invalid token attempt:", token)
                            sendMessage({ type: 'auth', success: false, error: 'Invalid token' });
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

                        sendMessage({ type: 'auth', success: true, token, clientId });

                        await assignIpRangeToClient(clientId);
                        return;

                        break;
                    }

                    case 'scan_done': {
                        // Client finished range, mark complete and assign new
                        if (!ensureAuthenticated('reporting scan completion')) {
                            return;
                        }
                        // Normalizing the incoming CIDR string guarantees TypeScript sees a real
                        // string, and prevents the DB layer from ever receiving whitespace-only ranges.
                        const ipRange = typeof data.ipRange === 'string' ? data.ipRange.trim() : '';
                        if (!ipRange) {
                            sendMessage({ type: 'error', error: 'Missing ipRange for scan_done' });
                            return;
                        }

                        await markScanDone(clientId!, ipRange);
                        await assignIpRangeToClient(clientId!);
                        break;
                    }
                    case 'report_ips': {
                        if (!ensureAuthenticated('reporting IPs')) {
                            return;
                        }
                        const { ips } = data;
                        if (!Array.isArray(ips) || ips.length === 0) {
                            sendMessage({ type: 'error', error: 'No IP data supplied' });
                            return;
                        }
                        console.log(ips)
                        await reportIps(clientId!, ips);
                        sendMessage({ type: 'report_ack', count: ips.length });
                        break;
                    }
                    case 'request_assignment': {
                        if (!ensureAuthenticated('requesting assignment')) {
                            return;
                        }
                        await assignIpRangeToClient(clientId!);
                        break;
                    }
                    default:
                        sendMessage({ type: 'error', error: 'Unknown message type' });
                }
            } catch (err) {
                fastify.log.error({ err }, 'Unhandled error in websocket handler');
                sendMessage({ type: 'error', error: 'Unexpected server error' });
            }
        });
    });
}