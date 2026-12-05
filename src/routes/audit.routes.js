import { Router } from 'express';
import { HttpServiceError } from '../services/auditService.js';

export function createAuditRoutes({ auditService }) {
  const router = Router();

  router.post('/audit', async (req, res) => {
    const idempotencyHeader = req.get('idempotency-key');
    const idempotencyKey =
      typeof idempotencyHeader === 'string' && idempotencyHeader.trim().length > 0
        ? idempotencyHeader.trim()
        : null;

    const { report, reused } = await auditService.executeSingleAudit(req.body, {
      idempotencyKey,
    });

    res.setHeader('X-Idempotency-Reused', reused ? 'true' : 'false');
    res.status(200).json(report);
  });

  router.post('/audit/batch', async (req, res) => {
    const batchResult = await auditService.executeBatchAudit(req.body);
    res.status(200).json(batchResult);
  });

  router.get('/audits/:auditId', (req, res) => {
    const auditId = String(req.params.auditId || '').trim();
    if (!auditId) {
      throw new HttpServiceError(400, 'INVALID_AUDIT_ID', 'Audit ID must be non-empty.');
    }

    const report = auditService.getAuditById(auditId);
    if (!report) {
      throw new HttpServiceError(
        404,
        'AUDIT_NOT_FOUND',
        `Audit report "${auditId}" was not found.`
      );
    }

    res.status(200).json(report);
  });

  router.get('/metrics', (_req, res) => {
    res.status(200).json(auditService.getMetricsSnapshot());
  });

  router.get('/policies', (_req, res) => {
    const catalogue = auditService.getPolicyCatalogue();
    res.status(200).json(catalogue);
  });

  return router;
}
