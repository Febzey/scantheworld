import net from 'net';

const host = process.env.DB_HOST ?? '127.0.0.1';
const port = Number.parseInt(process.env.DB_PORT ?? '3306', 10);
const timeoutMs = Number.parseInt(process.env.DB_WAIT_TIMEOUT ?? '60000', 10);
const retryDelayMs = Number.parseInt(process.env.DB_WAIT_RETRY ?? '1000', 10);

const start = Date.now();

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function checkPort() {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port }, () => {
      socket.end();
      resolve();
    });

    socket.on('error', (err) => {
      socket.destroy();
      reject(err);
    });

    socket.setTimeout(2000, () => {
      socket.destroy();
      reject(new Error('timeout'));
    });
  });
}

(async () => {
  while (Date.now() - start < timeoutMs) {
    try {
      await checkPort();
      console.log(`Database reachable at ${host}:${port}`);
      return;
    } catch (err) {
      const elapsed = Date.now() - start;
      console.log(
        `Waiting for database at ${host}:${port} (${elapsed}ms elapsed)...`
      );
      await wait(retryDelayMs);
    }
  }

  console.error(
    `Timed out after ${timeoutMs}ms waiting for database at ${host}:${port}`
  );
  process.exit(1);
})();
