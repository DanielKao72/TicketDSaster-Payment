const { Router } = require('express');
const { getHealth } = require('../../../adapters/controllers/HealthController');

const router = Router();

/**
 * @openapi
 * /health:
 *   get:
 *     summary: Service health check
 *     tags: [Health]
 *     responses:
 *       200:
 *         description: The service is up
 *         headers:
 *           traceresponse: { $ref: '#/components/headers/Traceresponse' }
 *           X-Trace-Id: { $ref: '#/components/headers/XTraceId' }
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   example: ok
 */
router.get('/health', getHealth);

module.exports = router;
