import mysql from 'mysql2/promise';
import dotenv from 'dotenv';
dotenv.config();

const pool = mysql.createPool({
  host: process.env.DB_HOST || '127.0.0.1',
  user: process.env.DB_USER || 'interlake',
  password: process.env.DB_PASS || 'interlake1',
  database: process.env.DB_NAME || 'scantheworld',
  port: Number(process.env.DB_PORT || 3306),
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
});
export default pool

const migrationStatements = [
  `CREATE TABLE IF NOT EXISTS tokens (
        id INT AUTO_INCREMENT PRIMARY KEY,
        username VARCHAR(255) NOT NULL,
        token VARCHAR(255) NOT NULL UNIQUE,
        active TINYINT(1) NOT NULL DEFAULT 0,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
  // Realign the clients table schema with the way the service actually stores scanner identities.
  `CREATE TABLE IF NOT EXISTS clients (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        token VARCHAR(255) NOT NULL UNIQUE,
        last_seen DATETIME,
        ip_address VARCHAR(45)
    )`,
  `CREATE TABLE IF NOT EXISTS ip_addresses (
    id INT AUTO_INCREMENT PRIMARY KEY,
    address VARCHAR(45) NOT NULL,
    hostname VARCHAR(255),
    open_ports VARCHAR(255),
    os VARCHAR(255),
    last_seen DATETIME
  )`,
  `CREATE TABLE IF NOT EXISTS ports (
    id INT AUTO_INCREMENT PRIMARY KEY,
    ip_id INT NOT NULL,
    port INT NOT NULL,
    protocol VARCHAR(10) NOT NULL,
    service VARCHAR(255),
    status VARCHAR(50) NOT NULL,
    FOREIGN KEY (ip_id) REFERENCES ip_addresses(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS scan_tasks (
    id INT AUTO_INCREMENT PRIMARY KEY,
    client_id INT NOT NULL,
    ip_range VARCHAR(255) NOT NULL,
    blocklist TEXT,
    assigned_at DATETIME NOT NULL,
    completed_at DATETIME,
    FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS ip_reports (
    id INT AUTO_INCREMENT PRIMARY KEY,
    client_id INT NOT NULL,
    ip_id INT NOT NULL,
    report_time DATETIME NOT NULL,
    data TEXT,
    FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE,
    FOREIGN KEY (ip_id) REFERENCES ip_addresses(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS ip_ranges (
   id BIGINT AUTO_INCREMENT PRIMARY KEY,
   cidr VARCHAR(32) NOT NULL,
   assigned_to INT NULL,
   assigned_at DATETIME NULL,
   completed_at DATETIME NULL,
   INDEX idx_assigned_to (assigned_to),
   INDEX idx_completed_at (completed_at),
   CONSTRAINT fk_ipranges_client FOREIGN KEY (assigned_to) REFERENCES clients(id) ON DELETE SET NULL
 )`,

];

async function runMigrations() {
  const conn = await pool.getConnection();
  try {

    for (const stmt of migrationStatements) {
      await pool.query(stmt).catch(console.error);
      console.log()
    }

    console.log('Database migrations executed.');
  } finally {
    conn.release();
  }
}

export async function createToken(username: string): Promise<string> {
  const token = [...Array(30)].map(() => Math.random().toString(36)[2]).join('');
  await pool.query('INSERT INTO tokens (username, token, active) VALUES (?, ?, 0)', [username, token]);
  return token;
}

export async function getTokenData(token: string)  {
  const [rows]: any = await pool.query('SELECT * FROM tokens WHERE token = ?', [token]);
  if (!Array.isArray(rows) || rows.length === 0) return null;
  return rows[0];
}

// Utility to activate a token
export async function activateToken(token: string) {
  await pool.query('UPDATE tokens SET active = 1 WHERE token = ?', [token]);
}

// Utility to deactivate a token
export async function deactivateToken(token: string) {
  await pool.query('UPDATE tokens SET active = 0 WHERE token = ?', [token]);
}

// Utility to create a client session for a token
export async function createClientSession(token: string, ipAddress: string | null): Promise<number> {
  // Delegate to getOrCreateClient so we only have a single code path writing to the clients table.
  const tokenData = await getTokenData(token);
  if (!tokenData || !tokenData.username) throw new Error('Token not found');
  return getOrCreateClient(token, tokenData.username, ipAddress);
}

runMigrations().catch(err => {
  // eslint-disable-next-line no-console
  console.error('Migration error:', err);
});

// Helper: Get token ID
export async function getTokenId(token: string): Promise<number | null> {
  const [rows]: any = await pool.query('SELECT id FROM tokens WHERE token = ?', [token]);
  if (!Array.isArray(rows) || rows.length === 0) return null;
  return rows[0].id;
}

// Helper: Get or create client
export async function getOrCreateClient(token: string, name: string, ip: string | null): Promise<number> {
  const [rows]: any = await pool.query('SELECT id FROM clients WHERE token = ?', [token]);
  if (Array.isArray(rows) && rows.length > 0) {
    const clientId = rows[0].id;
    // Refresh last_seen and inbound IP so dash views stay live when the agent reconnects.
    await pool.query('UPDATE clients SET last_seen = NOW(), ip_address = ? WHERE id = ?', [ip, clientId]);
    return clientId;
  } else {
    const clientName = name || 'Unnamed';
    const [result]: any = await pool.query('INSERT INTO clients (name, token, last_seen, ip_address) VALUES (?, ?, NOW(), ?)', [clientName, token, ip]);
    return result.insertId;
  }
}

async function ensureScanTaskActive(clientId: number, ipRange: string, blocklist: string | null): Promise<string | null> {
  const [rows]: any = await pool.query(
    'SELECT id, blocklist FROM scan_tasks WHERE client_id = ? AND ip_range = ? AND completed_at IS NULL LIMIT 1',
    [clientId, ipRange],
  );
  if (Array.isArray(rows) && rows.length > 0) {
    const activeTask = rows[0];
    if (blocklist != null && activeTask.blocklist !== blocklist) {
      await pool.query('UPDATE scan_tasks SET blocklist = ? WHERE id = ?', [blocklist, activeTask.id]);
      return blocklist;
    }
    return activeTask.blocklist ?? null;
  }

  await pool.query(
    'INSERT INTO scan_tasks (client_id, ip_range, blocklist, assigned_at) VALUES (?, ?, ?, NOW())',
    [clientId, ipRange, blocklist],
  );
  return blocklist;
}

async function closeActiveScanTask(clientId: number, ipRange: string): Promise<void> {
  await pool.query(
    'UPDATE scan_tasks SET completed_at = NOW() WHERE client_id = ? AND ip_range = ? AND completed_at IS NULL',
    [clientId, ipRange],
  );
}

// Helper: Assign or resume IP range
export async function assignIpRange(clientId: number): Promise<{ cidr: string | null; blocklist?: string | null; error?: string }> {
  await pool.query('UPDATE clients SET last_seen = NOW() WHERE id = ?', [clientId]);

  // Resume unfinished range
  const [ranges]: any = await pool.query(
    'SELECT id, cidr FROM ip_ranges WHERE assigned_to = ? AND completed_at IS NULL ORDER BY assigned_at ASC, id ASC LIMIT 1',
    [clientId],
  );
  if (Array.isArray(ranges) && ranges.length > 0) {
    const { cidr } = ranges[0];
    const blocklist = await ensureScanTaskActive(clientId, cidr, null);
    return { cidr, blocklist };
  }

  // Assign new available range
  const [updateResult]: any = await pool.query(
    `UPDATE ip_ranges
     SET assigned_to = ?, assigned_at = NOW()
     WHERE completed_at IS NULL
       AND (
         assigned_to IS NULL
         OR assigned_at < DATE_SUB(NOW(), INTERVAL 2 WEEK)
       )
     ORDER BY assigned_at IS NULL DESC, assigned_at ASC, id ASC
     LIMIT 1`,
    [clientId],
  );

  if (!updateResult || updateResult.affectedRows === 0) {
    return { cidr: null, error: 'No available ranges' };
  }

  const [assignedRows]: any = await pool.query(
    'SELECT id, cidr FROM ip_ranges WHERE assigned_to = ? AND completed_at IS NULL ORDER BY assigned_at DESC, id DESC LIMIT 1',
    [clientId],
  );

  if (!Array.isArray(assignedRows) || assignedRows.length === 0) {
    return { cidr: null, error: 'Failed to look up newly assigned range' };
  }

  const { cidr } = assignedRows[0];
  const blocklist = await ensureScanTaskActive(clientId, cidr, null);
  return { cidr, blocklist };
}

// Helper: Mark scan as done
export async function markScanDone(clientId: number, ipRange: string) {
  await pool.query('UPDATE ip_ranges SET completed_at = NOW() WHERE cidr = ? AND assigned_to = ? AND completed_at IS NULL', [ipRange, clientId]);
  await closeActiveScanTask(clientId, ipRange);
  await pool.query('UPDATE clients SET last_seen = NOW() WHERE id = ?', [clientId]);
}

// Helper: Report IPs
export async function reportIps(clientId: number, ips: any[]) {
  await pool.query('UPDATE clients SET last_seen = NOW() WHERE id = ?', [clientId]);

  for (const ip of ips) {
    const address = typeof ip.address === 'string' ? ip.address.trim() : '';
    if (!address) {
      continue;
    }

    const hostname =
      typeof ip.hostname === 'string' && ip.hostname.trim().length > 0 ? ip.hostname.trim() : null;
    const os =
      typeof ip.os === 'string' && ip.os.trim().length > 0 ? ip.os.trim() : null;
    const openPortsArray = Array.isArray(ip.openPorts) ? ip.openPorts : [];
    const openPorts = openPortsArray.length > 0 ? openPortsArray.join(',') : null;
    const rawPortDetails =
      ip?.details && Array.isArray(ip.details.ports) ? ip.details.ports : [];
    const portDetails = rawPortDetails
      .map((raw: any) => {
        const port =
          typeof raw.port === 'number'
            ? raw.port
            : Number.isFinite(Number(raw.port))
              ? Number(raw.port)
              : null;
        if (port === null) {
          return null;
        }
        const protocol =
          typeof raw.proto === 'string'
            ? raw.proto
            : typeof raw.protocol === 'string'
              ? raw.protocol
              : 'tcp';
        const status =
          typeof raw.status === 'string' ? raw.status : 'unknown';
        const service =
          typeof raw.service === 'string' && raw.service.trim().length > 0
            ? raw.service.trim()
            : null;
        return { port, protocol, status, service };
      })
      .filter(Boolean);

    const [ipRows]: any = await pool.query('SELECT id FROM ip_addresses WHERE address = ?', [address]);
    let ipId = Array.isArray(ipRows) && ipRows.length > 0 ? ipRows[0].id : null;
    if (!ipId) {
      const [result]: any = await pool.query(
        'INSERT INTO ip_addresses (address, hostname, open_ports, os, last_seen) VALUES (?, ?, ?, ?, NOW())',
        [address, hostname, openPorts, os]
      );
      ipId = result.insertId;
    } else {
      await pool.query(
        'UPDATE ip_addresses SET hostname = COALESCE(?, hostname), open_ports = ?, os = COALESCE(?, os), last_seen = NOW() WHERE id = ?',
        [hostname, openPorts, os, ipId]
      );
    }

    if (portDetails.length > 0) {
      await pool.query('DELETE FROM ports WHERE ip_id = ?', [ipId]);
      for (const portInfo of portDetails) {
        await pool.query(
          'INSERT INTO ports (ip_id, port, protocol, service, status) VALUES (?, ?, ?, ?, ?)',
          [ipId, portInfo.port, portInfo.protocol, portInfo.service, portInfo.status]
        );
      }
    }

    await pool.query('INSERT INTO ip_reports (client_id, ip_id, report_time, data) VALUES (?, ?, NOW(), ?)', [
      clientId,
      ipId,
      JSON.stringify(ip),
    ]);
  }
}
