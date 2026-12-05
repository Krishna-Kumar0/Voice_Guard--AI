import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { createApp } from './app.js';
import { config } from './config.js';
import { createLogger } from './utils/logger.js';

const logger = createLogger(config.LOG_LEVEL);

export function startServer(customConfig = config) {
  const app = createApp({ config: customConfig, logger });
  const { shutdown, auditService } = app.locals.voiceguard;
  const policyVersion = auditService.getPolicyCatalogue().version;

  const server = app.listen(customConfig.PORT, () => {
    console.log(
      `VoiceGuard AI server listening on http://localhost:${customConfig.PORT} | mode=${customConfig.AUDIT_MODE} | policyVersion=${policyVersion} | concurrency=${customConfig.AUDIT_CONCURRENCY}`
    );
    logger.info('VoiceGuard AI server started', {
      port: customConfig.PORT,
      auditMode: customConfig.AUDIT_MODE,
      policyVersion,
      auditConcurrency: customConfig.AUDIT_CONCURRENCY,
      maxPendingAudits: customConfig.MAX_PENDING_AUDITS,
      maxBatchSize: customConfig.MAX_BATCH_SIZE,
    });
  });

  let shuttingDown = false;

  async function handleGracefulShutdown(signal) {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;

    logger.info('Graceful shutdown initiated', {
      signal,
      timeoutMs: customConfig.SHUTDOWN_TIMEOUT_MS,
    });

    const forceTimer = setTimeout(() => {
      logger.warn('Graceful shutdown timeout reached; forcing close');
      process.exit(1);
    }, customConfig.SHUTDOWN_TIMEOUT_MS + 500);
    forceTimer.unref();

    server.close(async (closeErr) => {
      try {
        const drainResult = await shutdown(customConfig.SHUTDOWN_TIMEOUT_MS);
        clearTimeout(forceTimer);
        logger.info('VoiceGuard AI server shut down cleanly', drainResult);
        process.exit(closeErr ? 1 : 0);
      } catch (err) {
        clearTimeout(forceTimer);
        logger.error('Error during graceful shutdown', { message: err.message });
        process.exit(1);
      }
    });
  }

  const onSigInt = () => handleGracefulShutdown('SIGINT');
  const onSigTerm = () => handleGracefulShutdown('SIGTERM');

  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  return { app, server, shutdown: handleGracefulShutdown };
}

// Start HTTP server only when executed directly as entrypoint
const isDirectEntry =
  Boolean(process.argv[1]) &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectEntry) {
  try {
    startServer(config);
  } catch (error) {
    console.error(`Failed to start VoiceGuard AI server: ${error.message}`);
    process.exit(1);
  }
}
