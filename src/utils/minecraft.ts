import net from 'node:net';

const DEFAULT_TIMEOUT_MS = Number.isFinite(Number(process.env.MC_STATUS_TIMEOUT_MS))
  ? Number(process.env.MC_STATUS_TIMEOUT_MS)
  : 3000;
const DEFAULT_PROTOCOL_VERSION = Number.isFinite(Number(process.env.MC_STATUS_PROTOCOL_VERSION))
  ? Number(process.env.MC_STATUS_PROTOCOL_VERSION)
  : 760; // 1.19.4 protocol; works for status pings on modern servers.

type VarIntRead = { value: number; size: number };

function writeVarInt(value: number): Buffer {
  const out: number[] = [];
  let num = value >>> 0;
  do {
    let temp = num & 0b01111111;
    num >>>= 7;
    if (num !== 0) {
      temp |= 0b10000000;
    }
    out.push(temp);
  } while (num !== 0);
  return Buffer.from(out);
}

function writeString(value: string): Buffer {
  const stringBytes = Buffer.from(value, 'utf8');
  return Buffer.concat([writeVarInt(stringBytes.length), stringBytes]);
}

function readVarInt(buffer: Buffer, offset = 0): VarIntRead | null {
  let num = 0;
  let shift = 0;
  let size = 0;
  while (true) {
    if (offset + size >= buffer.length) {
      return null;
    }
    const byte = buffer[offset + size];
    num |= (byte & 0b01111111) << shift;
    size += 1;
    if ((byte & 0b10000000) === 0) {
      break;
    }
    shift += 7;
    if (shift > 35) {
      return null;
    }
  }
  return { value: num, size };
}

function encodeHandshake(host: string, port: number, protocolVersion: number): Buffer {
  const hostField = writeString(host);
  const packetId = writeVarInt(0x00);
  const protocolField = writeVarInt(protocolVersion);
  const portField = Buffer.allocUnsafe(2);
  portField.writeUInt16BE(port & 0xffff, 0);
  const nextState = writeVarInt(0x01);
  const payload = Buffer.concat([packetId, protocolField, hostField, portField, nextState]);
  return Buffer.concat([writeVarInt(payload.length), payload]);
}

function encodeStatusRequest(): Buffer {
  const packet = Buffer.concat([writeVarInt(0x00)]);
  return Buffer.concat([writeVarInt(packet.length), packet]);
}

function extractDescription(value: unknown): string | undefined {
  if (!value) {
    return undefined;
  }
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    const parts = value
      .map(extractDescription)
      .filter((part): part is string => Boolean(part && part.trim()));
    if (parts.length === 0) {
      return undefined;
    }
    return parts.join('');
  }
  if (typeof value === 'object') {
    const descriptor = value as { text?: unknown; extra?: unknown };
    const text = extractDescription(descriptor.text);
    const extras = extractDescription(descriptor.extra);
    const combined = `${text ?? ''}${extras ?? ''}`.trim();
    return combined.length > 0 ? combined : undefined;
  }
  return undefined;
}

function tryParseStatusPacket(buffer: Buffer): { json: unknown; totalBytes: number } | null {
  const lengthField = readVarInt(buffer, 0);
  if (!lengthField) {
    return null;
  }
  const totalPacketLength = lengthField.value;
  const expectedTotal = lengthField.size + totalPacketLength;
  if (buffer.length < expectedTotal) {
    return null;
  }
  const packetData = buffer.slice(lengthField.size, expectedTotal);
  const idField = readVarInt(packetData, 0);
  if (!idField || idField.value !== 0x00) {
    return null;
  }
  const jsonLengthField = readVarInt(packetData, idField.size);
  if (!jsonLengthField) {
    return null;
  }
  const jsonStart = idField.size + jsonLengthField.size;
  const jsonEnd = jsonStart + jsonLengthField.value;
  if (jsonEnd > packetData.length) {
    return null;
  }
  const jsonRaw = packetData.slice(jsonStart, jsonEnd).toString('utf8');
  try {
    return { json: JSON.parse(jsonRaw), totalBytes: expectedTotal };
  } catch {
    return null;
  }
}

export interface MinecraftStatusSnapshot {
  motd?: string;
  versionName?: string;
  versionProtocol?: number;
  playersOnline?: number;
  playersMax?: number;
  latencyMs?: number;
  favicon?: string;
  raw: unknown;
}

export async function queryMinecraftServer(
  host: string,
  port = 25565,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<MinecraftStatusSnapshot | null> {
  const connectStarted = Date.now();
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let buffer = Buffer.alloc(0);
    let settled = false;

    const finish = (result: MinecraftStatusSnapshot | null) => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs, () => finish(null));

    socket.on('error', () => finish(null));

    socket.once('connect', () => {
      try {
        socket.write(encodeHandshake(host, port, DEFAULT_PROTOCOL_VERSION));
        socket.write(encodeStatusRequest());
      } catch {
        finish(null);
      }
    });

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const parsed = tryParseStatusPacket(buffer);
      if (!parsed) {
        return;
      }
      const { json, totalBytes } = parsed;
      const latencyMs = Date.now() - connectStarted;
      buffer = buffer.slice(totalBytes);
      const payload = json as any;
      const status: MinecraftStatusSnapshot = {
        raw: payload,
        latencyMs,
        versionName: payload?.version?.name,
        versionProtocol:
          typeof payload?.version?.protocol === 'number'
            ? payload.version.protocol
            : undefined,
        playersOnline:
          typeof payload?.players?.online === 'number' ? payload.players.online : undefined,
        playersMax:
          typeof payload?.players?.max === 'number' ? payload.players.max : undefined,
        motd: extractDescription(payload?.description),
        favicon: typeof payload?.favicon === 'string' ? payload.favicon : undefined,
      };
      finish(status);
    });

    socket.on('close', () => finish(null));
  });
}
