/**
 * Server entrypoint for Nidaa Aman.
 */

const { createApp } = require('./src/app');

async function start() {
  const { app, config, logger } = await createApp();
  const server = app.listen(config.port, () => {
    logger.info(
      {
        port: config.port,
        storageDriver: config.storageDriver,
        enforceAuth: config.enforceAuth,
        requireTwoPersonApproval: config.requireTwoPersonApproval,
        requirePreapprovedWorkstation: config.requirePreapprovedWorkstation
      },
      `Missing Child Rapid Alert Server running at http://localhost:${config.port}`
    );
  });
  return server;
}

if (require.main === module) {
  start().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}

module.exports = { start };
