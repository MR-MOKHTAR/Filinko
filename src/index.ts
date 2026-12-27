import { FileBot } from "./bot.ts";
import { loadConfig } from "./config.ts";
import { Store } from "./db.ts";
import { hideInLogs, log } from "./log.ts";
import { startServer } from "./server.ts";
import { Storage } from "./storage.ts";

async function main(): Promise<void> {
  const config = loadConfig();
  hideInLogs(config.botToken);

  const store = new Store(config.dbPath);
  const storage = new Storage(config.storageDir);
  await storage.init();

  const bot = new FileBot(config, store, storage);
  const server = await startServer(store, storage, {
    host: config.listenHost,
    port: config.port,
    trustProxy: config.trustProxy,
    maxSpeedBytes: config.maxSpeedBytes,
    maxConnections: config.maxConnections,
    onDownloaded: (file) => bot.downloaded(file),
  });
  log.info(`links served on http://${config.listenHost}:${server.port} as ${config.publicBaseUrl}/d/…`);

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    log.info("stopping");
    await Promise.race([bot.stop(), Bun.sleep(5000)]);
    await server.stop();
    store.db.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  await bot.start();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
