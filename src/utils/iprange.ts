/**
 * Utility functions for IP range generation and conversion
 */

// Convert CIDR to integer range
export function cidrToRange(cidr: string): [number, number] {
    const [ip, prefix] = cidr.split('/');
    const ipInt = ip.split('.').reduce((acc, oct) => (acc << 8) + Number(oct), 0);
    const mask = ~(2 ** (32 - Number(prefix)) - 1);
    const start = ipInt & mask;
    const end = start + (2 ** (32 - Number(prefix)) - 1);
    return [start, end];
}

// Convert integer to IP string
export function intToIp(int: number): string {
    return [
        (int >> 24) & 0xff,
        (int >> 16) & 0xff,
        (int >> 8) & 0xff,
        int & 0xff
    ].join('.');
}

/**
 * Generate next available /24 range (demo: 10.0.0.0/8)
 * Checks DB for conflicts using scan_tasks table
 */
export async function getNextAvailableRange(pool: any): Promise<string | null> {
    const base = '10.0.0.0';
    const baseInt = base.split('.').reduce((acc, oct) => (acc << 8) + Number(oct), 0);
    for (let i = 0; i < 256 * 256; i++) {
        const rangeInt = baseInt + (i << 8);
        const cidr = `${intToIp(rangeInt)}/24`;
        const [rows]: any = await pool.query('SELECT * FROM scan_tasks WHERE ip_range = ? AND completed_at IS NULL', [cidr]);
        if (!rows.length) return cidr;
    }
    return null;
}
