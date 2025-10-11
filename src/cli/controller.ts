import chalk from 'chalk';
import CIDR from 'ip-cidr';
import readline from 'node:readline';
import pool, {
  activateToken,
  assignIpRange,
  createToken,
  deactivateToken,
  markScanDone,
} from '../db/index.js';

type CommandHandler = (args: string[]) => Promise<void>;

type CommandConfig = {
  name: string;
  description: string;
  usage: string;
  handler: CommandHandler;
  aliases?: string[];
};

const commandRegistry = new Map<string, CommandConfig>();

const ansiRegex = /\u001B\[[0-9;]*m/g;

function stripAnsi(value: string): string {
  return value.replace(ansiRegex, '');
}

function visibleLength(value: string): number {
  return stripAnsi(value).length;
}

function padCell(value: string, width: number): string {
  const length = visibleLength(value);
  if (length >= width) {
    return value;
  }
  return `${value}${' '.repeat(width - length)}`;
}

// Simple table renderer so results are easy to scan even without extra deps.
function renderTable(headers: string[], rows: string[][] = []): void {
  const widths = headers.map((header, colIdx) =>
    Math.max(
      header.length,
      ...rows.map((row) => (row[colIdx] ? visibleLength(row[colIdx]) : 0)),
    ),
  );

  const headerLine = headers
    .map((header, idx) => chalk.bold(padCell(header, widths[idx])))
    .join('  ');
  console.log(headerLine);
  console.log(widths.map((width) => ''.padEnd(width, '-')).join('  '));

  for (const row of rows) {
    const line = row
      .map((cell, idx) => padCell(cell ?? '', widths[idx]))
      .join('  ');
    console.log(line);
  }
}

function formatRelativeTime(value: unknown): string {
  if (!value) {
    return chalk.gray('never');
  }
  const date = new Date(value as string);
  if (Number.isNaN(date.getTime())) {
    return chalk.gray('unknown');
  }

  const diffMs = Date.now() - date.getTime();
  if (diffMs < 0) {
    return chalk.gray('future');
  }
  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 60) {
    return `${seconds}s ago`;
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m ago`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours}h ago`;
  }
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function registerCommand(config: CommandConfig): void {
  commandRegistry.set(config.name, config);
  if (config.aliases) {
    for (const alias of config.aliases) {
      commandRegistry.set(alias, config);
    }
  }
}

registerCommand({
  name: 'help',
  description: 'Show available commands and usage',
  usage: 'help',
  handler: async () => {
    console.log(chalk.magentaBright('\nAvailable commands:'));
    for (const config of new Set(commandRegistry.values())) {
      const aliasText = config.aliases?.length
        ? chalk.gray(` (aliases: ${config.aliases.join(', ')})`)
        : '';
      console.log(
        `  ${chalk.cyan(config.usage.padEnd(25))} ${config.description}${aliasText}`,
      );
    }
    console.log('');
  },
});

registerCommand({
  name: 'exit',
  description: 'Exit the controller',
  usage: 'exit',
  aliases: ['quit', 'q'],
  handler: async () => {
    await shutdown();
  },
});

registerCommand({
  name: 'clients',
  description: 'List registered clients and their status',
  usage: 'clients',
  handler: async () => {
    const [rows]: any = await pool.query(
      `SELECT c.id, c.name, c.token, c.last_seen, c.ip_address, t.active
       FROM clients c
       LEFT JOIN tokens t ON t.token = c.token
       ORDER BY c.id ASC`,
    );

    if (!Array.isArray(rows) || rows.length === 0) {
      console.log(chalk.yellow('No clients registered yet.'));
      return;
    }

    const tableRows = rows.map((row: any) => [
      chalk.bold(`#${row.id}`),
      row.name ?? 'Unnamed',
      row.ip_address ?? chalk.gray('n/a'),
      formatRelativeTime(row.last_seen),
      row.active ? chalk.green('active') : chalk.gray('inactive'),
    ]);
    renderTable(['Client', 'Name', 'IP', 'Last Seen', 'Token'], tableRows);
  },
});

registerCommand({
  name: 'tokens',
  description: 'List tokens (optionally filtered by status)',
  usage: 'tokens [active|inactive]',
  handler: async (args) => {
    const filter = args[0]?.toLowerCase();
    const clauses: string[] = [];
    if (filter === 'active') {
      clauses.push('active = 1');
    } else if (filter === 'inactive') {
      clauses.push('active = 0');
    } else if (filter && filter !== 'all') {
      console.log(chalk.red('Unknown filter. Use active, inactive, or leave blank.'));
      return;
    }
    const sql = `SELECT id, username, token, active, created_at FROM tokens${
      clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''
    } ORDER BY created_at DESC`;
    const [rows]: any = await pool.query(sql);
    if (!Array.isArray(rows) || rows.length === 0) {
      console.log(chalk.yellow('No tokens found.'));
      return;
    }
    const tableRows = rows.map((row: any) => [
      chalk.bold(`#${row.id}`),
      row.username,
      row.token,
      row.active ? chalk.green('active') : chalk.gray('inactive'),
      formatRelativeTime(row.created_at),
    ]);
    renderTable(['Token', 'User', 'Token Value', 'Status', 'Created'], tableRows);
  },
});

registerCommand({
  name: 'create-token',
  description: 'Generate a new token for a scanner',
  usage: 'create-token <username>',
  handler: async (args) => {
    const username = args.join(' ');
    if (!username) {
      console.log(chalk.red('Please provide a username.'));
      return;
    }
    const token = await createToken(username);
    console.log(
      `${chalk.green('Token created')}: ${chalk.bold(token)} for ${chalk.cyan(username)}`,
    );
  },
});

registerCommand({
  name: 'add-range',
  description: 'Insert one or more CIDR ranges into the queue',
  usage: 'add-range <cidr> [cidr ...]',
  aliases: ['add-ranges'],
  handler: async (args) => {
    if (!args.length) {
      console.log(chalk.red('Please provide at least one CIDR (e.g. 192.0.2.0/24).'));
      return;
    }

    const ranges = args.map((raw) => raw.trim()).filter(Boolean);
    const validated: string[] = [];
    const rejected: string[] = [];

    for (const candidate of ranges) {
      if (!CIDR.isValidCIDR(candidate)) {
        rejected.push(candidate);
        continue;
      }
      validated.push(candidate);
    }

    if (validated.length === 0) {
      console.log(chalk.red('No valid CIDRs provided.'));
      if (rejected.length) {
        console.log(chalk.gray(`Rejected: ${rejected.join(', ')}`));
      }
      return;
    }

    let inserted = 0;
    for (const cidr of validated) {
      try {
        const [[existing]]: any = await pool.query(
          'SELECT id FROM ip_ranges WHERE cidr = ? LIMIT 1',
          [cidr],
        );
        if (existing && existing.id) {
          console.log(chalk.gray(`Already present: ${cidr}`));
          continue;
        }
        await pool.query('INSERT INTO ip_ranges (cidr) VALUES (?)', [cidr]);
        inserted += 1;
      } catch (error: any) {
        console.log(
          chalk.yellow(
            `Skipped ${cidr}: ${error?.message ?? error}`,
          ),
        );
      }
    }

    if (inserted) {
      console.log(chalk.green(`Added ${inserted} range${inserted === 1 ? '' : 's'} to the queue.`));
    }
    if (rejected.length) {
      console.log(chalk.yellow(`Rejected invalid CIDRs: ${rejected.join(', ')}`));
    }
  },
});

registerCommand({
  name: 'activate',
  description: 'Activate a token so the client can log in',
  usage: 'activate <token>',
  handler: async (args) => {
    const token = args[0];
    if (!token) {
      console.log(chalk.red('Please provide a token to activate.'));
      return;
    }
    await activateToken(token);
    console.log(`${chalk.green('Activated')} ${token}`);
  },
});

registerCommand({
  name: 'deactivate',
  description: 'Deactivate a token to kick or pause a client',
  usage: 'deactivate <token>',
  handler: async (args) => {
    const token = args[0];
    if (!token) {
      console.log(chalk.red('Please provide a token to deactivate.'));
      return;
    }
    await deactivateToken(token);
    console.log(`${chalk.yellow('Deactivated')} ${token}`);
  },
});

registerCommand({
  name: 'assign',
  description: 'Assign or resume a scan range for a client',
  usage: 'assign <clientId>',
  handler: async (args) => {
    const clientId = Number.parseInt(args[0] ?? '', 10);
    if (Number.isNaN(clientId)) {
      console.log(chalk.red('Please provide a numeric client id.'));
      return;
    }
    const result = await assignIpRange(clientId);
    if (result.cidr) {
      const extras = result.blocklist ? chalk.gray(` (blocklist: ${result.blocklist})`) : '';
      console.log(
        `${chalk.green('Assigned range')} ${chalk.bold(result.cidr)} to client #${clientId}${extras}`,
      );
    } else {
      console.log(chalk.yellow(result.error ?? 'No range available.'));
    }
  },
});

registerCommand({
  name: 'mark-done',
  description: 'Mark a scan range complete for a client',
  usage: 'mark-done <clientId> <cidr>',
  handler: async (args) => {
    const [clientIdArg, cidr] = args;
    const clientId = Number.parseInt(clientIdArg ?? '', 10);
    if (Number.isNaN(clientId) || !cidr) {
      console.log(chalk.red('Usage: mark-done <clientId> <cidr>'));
      return;
    }
    await markScanDone(clientId, cidr);
    console.log(`${chalk.green('Marked complete')}: ${cidr} for client #${clientId}`);
  },
});

registerCommand({
  name: 'ranges',
  description: 'Show IP ranges by status (default: active)',
  usage: 'ranges [active|pending|completed]',
  handler: async (args) => {
    const filter = args[0]?.toLowerCase() ?? 'active';
    let whereClause = 'assigned_to IS NOT NULL AND completed_at IS NULL';
    if (filter === 'pending') {
      whereClause = 'assigned_to IS NULL';
    } else if (filter === 'completed') {
      whereClause = 'completed_at IS NOT NULL';
    } else if (filter !== 'active' && filter !== 'all') {
      console.log(chalk.red('Unknown filter. Use active, pending, completed, or all.'));
      return;
    }

    const sql = `SELECT id, cidr, assigned_to, assigned_at, completed_at
                 FROM ip_ranges
                 ${filter === 'all' ? '' : `WHERE ${whereClause}`}
                 ORDER BY (assigned_at IS NULL), assigned_at DESC, id DESC
                 LIMIT 30`;
    const [rows]: any = await pool.query(sql);

    if (!Array.isArray(rows) || rows.length === 0) {
      console.log(chalk.yellow('No ranges found for that filter.'));
      return;
    }

    const tableRows = rows.map((row: any) => [
      chalk.bold(`#${row.id}`),
      row.cidr,
      row.assigned_to ? `#${row.assigned_to}` : chalk.gray('unassigned'),
      row.assigned_at ? formatRelativeTime(row.assigned_at) : chalk.gray('-'),
      row.completed_at ? chalk.green(formatRelativeTime(row.completed_at)) : chalk.gray('-'),
    ]);
    renderTable(['Range', 'CIDR', 'Client', 'Assigned', 'Completed'], tableRows);
  },
});

registerCommand({
  name: 'stats',
  description: 'Display quick status totals',
  usage: 'stats',
  handler: async () => {
    const [[clientCount]]: any = await pool.query(
      'SELECT COUNT(*) AS count FROM clients',
    );
    const [[tokenActive]]: any = await pool.query(
      'SELECT COUNT(*) AS count FROM tokens WHERE active = 1',
    );
    const [[pendingRanges]]: any = await pool.query(
      'SELECT COUNT(*) AS count FROM ip_ranges WHERE assigned_to IS NULL',
    );
    const [[activeRanges]]: any = await pool.query(
      'SELECT COUNT(*) AS count FROM ip_ranges WHERE assigned_to IS NOT NULL AND completed_at IS NULL',
    );

    console.log(
      `${chalk.bold('Clients')}: ${clientCount.count} | ${chalk.bold('Active Tokens')}: ${
        tokenActive.count
      }`,
    );
    console.log(
      `${chalk.bold('Ranges')} → pending: ${pendingRanges.count}, in-flight: ${activeRanges.count}`,
    );
  },
});

registerCommand({
  name: 'clear',
  description: 'Clear the screen',
  usage: 'clear',
  handler: async () => {
    console.clear();
  },
});

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  prompt: chalk.cyanBright('scanctl> '),
  terminal: process.stdout.isTTY,
  historySize: 1000,
});

if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
}

let shuttingDown = false;

async function shutdown(exitCode = 0): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  rl.pause();
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(false);
  }
  try {
    await pool.end();
  } catch (error) {
    console.error(chalk.red('Error while closing database connections'), error);
  } finally {
    rl.close();
    process.exit(exitCode);
  }
}

async function handleLine(input: string): Promise<void> {
  const trimmed = input.trim();
  if (!trimmed) {
    rl.prompt();
    return;
  }
  const [commandName, ...args] = trimmed.split(/\s+/);
  const command = commandRegistry.get(commandName.toLowerCase());
  if (!command) {
    console.log(chalk.red(`Unknown command: ${commandName}. Type ${chalk.cyan('help')} for options.`));
    rl.prompt();
    return;
  }

  try {
    await command.handler(args);
  } catch (error: any) {
    console.error(chalk.red('Command failed:'), error?.message ?? error);
  }
  rl.prompt();
}

function printBanner(): void {
  console.log(chalk.bgMagenta.whiteBright(' ScanTheWorld Controller '));
  console.log(
    `${chalk.gray('Type')} ${chalk.cyan('help')} ${chalk.gray(
      'to list commands, or',
    )} ${chalk.cyan('exit')} ${chalk.gray('to quit.')}\n`,
  );
}

rl.on('line', (line) => {
  void handleLine(line);
});

rl.on('SIGINT', () => {
  console.log(`\n${chalk.yellow('Caught interrupt. Use "exit" to quit cleanly.')}`);
  rl.prompt();
});

rl.on('close', () => {
  if (!shuttingDown) {
    void shutdown();
  }
});

async function main(): Promise<void> {
  printBanner();
  rl.prompt();
}

void main();
