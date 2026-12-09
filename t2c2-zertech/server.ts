import dotenv from 'dotenv';
import { createServer as createViteServer } from 'vite';
import { createApp } from './server/app.js';
import { initializeDatabase } from './server/database/database.js';

dotenv.config();

async function startServer() {
  const isProduction = process.env.NODE_ENV === 'production';
  const vite = isProduction ? null : await createViteServer({
    server: { middlewareMode: true, hmr: process.env.DISABLE_HMR !== 'true' },
    appType: 'spa',
  });
  const port = Number(process.env.PORT) || 3000;
  const { app, db } = createApp({ viteMiddleware: vite?.middlewares as never });
  await initializeDatabase(db);
  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`RAKSHA API listening on port ${port}`);
  });

  function shutdown(signal: string) {
    console.log(`Received ${signal}; closing server.`);
    server.close(() => {
      void (vite ? vite.close() : Promise.resolve()).finally(async () => {
        await db.end();
        process.exit(0);
      });
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  }

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

startServer().catch((error: unknown) => {
  console.error('Failed to start RAKSHA server:', error instanceof Error ? error.message : 'Unknown error');
  process.exitCode = 1;
});
