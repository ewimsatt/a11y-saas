import { createHash } from 'node:crypto';
import { FastifyInstance } from 'fastify';
import { cancelScan, prisma } from '@a11y/db';
import { z } from 'zod';
import { checkScanTargetUrl, canonicalUrlIdentity, publicFailureReason } from '@a11y/shared';
import { errorMessage } from '../lib/errors';
import { presentIssue } from '../lib/issuePresentation';
import { dispatchScan } from '../lib/scanDispatch';
import { buildReportData } from '../lib/report/data';

const runScanSchema = z.object({
  urls: z
    .array(
      z
        .string()
        .url()
        .superRefine((value, ctx) => {
          const result = checkScanTargetUrl(value);
          if (!result.ok) ctx.addIssue({ code: 'custom', message: result.reason });
        })
    )
    .min(1)
    .max(20)
    .optional()
});

function requestKey(header: string | string[] | undefined): string | undefined {
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) return undefined;
  const key = value.trim();
  if (key.length === 0 || key.length > 255) throw new Error('Idempotency-Key must be between 1 and 255 characters');
  return key;
}

function requestDigest(projectId: string, urls: string[], discoveryEnabled: boolean): string {
  return createHash('sha256').update(JSON.stringify({ projectId, urls, discoveryEnabled })).digest('hex');
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002';
}

const DEFAULT_ALLOWED_ORIGINS = ['http://localhost:3010', 'http://127.0.0.1:3010'];

type ScanRouteOptions = {
  allowedOrigins?: string[];
};

function requestContentTypeIsJson(contentType: string | undefined): boolean {
  return contentType?.split(';', 1)[0]?.trim().toLowerCase() === 'application/json';
}

export async function scanRoutes(app: FastifyInstance, options: ScanRouteOptions = {}) {
  const allowedOrigins = new Set(options.allowedOrigins ?? DEFAULT_ALLOWED_ORIGINS);
  app.post('/scans/:projectId/run', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const project = await prisma.project.findUnique({ where: { id: projectId } });
    if (!project) return reply.code(404).send({ error: 'Project not found' });

    try {
      const input = runScanSchema.parse(req.body ?? {});
      const discoveryEnabled = !input.urls?.length;
      const urls = input.urls?.length ? input.urls : [project.baseUrl];
      const key = requestKey(req.headers['idempotency-key']);
      const digest = requestDigest(projectId, urls, discoveryEnabled);

      if (key) {
        const existing = await prisma.scan.findUnique({ where: { requestKey: key } });
        if (existing) {
          if (existing.requestDigest !== digest) return reply.code(409).send({ error: 'Idempotency-Key was already used with a different scan request' });
          return reply.code(202).send({ scanId: existing.id, projectId: existing.projectId, status: existing.status });
        }
      }

      const scan = await prisma.$transaction(async (tx) => {
        const created = await tx.scan.create({
          data: {
            projectId,
            status: 'queued',
            startedAt: new Date(),
            requestKey: key,
            requestDigest: key ? digest : null,
            discoveryEnabled,
            discoveryState: discoveryEnabled ? 'PENDING' : 'FROZEN',
            discoveryTruncated: false
          }
        });
        await tx.page.createMany({ data: urls.map((url) => ({ scanId: created.id, url, urlIdentity: canonicalUrlIdentity(url) })), skipDuplicates: true });
        await tx.scanDispatch.create({ data: { scanId: created.id, jobId: `${created.id}-crawl-0`, stage: 'CRAWL', generation: 0, state: 'PENDING' } });
        return created;
      });

      // Redis is deliberately outside the database transaction. A failure here
      // leaves the committed intent PENDING for the bounded API dispatcher.
      void dispatchScan(scan.id).catch((error) => req.log.warn({ err: error, scanId: scan.id }, 'initial scan dispatch deferred'));
      return reply.code(202).send({ scanId: scan.id, projectId, status: 'queued' });
    } catch (error) {
      if (isUniqueViolation(error)) {
        const key = requestKey(req.headers['idempotency-key']);
        if (key) {
          const existing = await prisma.scan.findUnique({ where: { requestKey: key } });
          if (existing) {
            const input = runScanSchema.parse(req.body ?? {});
            const urls = input.urls?.length ? input.urls : [project.baseUrl];
            const discoveryEnabled = !input.urls?.length;
            if (existing.requestDigest === requestDigest(projectId, urls, discoveryEnabled)) {
              return reply.code(202).send({ scanId: existing.id, projectId: existing.projectId, status: existing.status });
            }
            return reply.code(409).send({ error: 'Idempotency-Key was already used with a different scan request' });
          }
        }
      }
      req.log.warn({ err: error }, 'scan creation failed');
      return reply.code(400).send({ error: errorMessage(error) });
    }
  });

  app.post('/scans/:id/cancel', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!requestContentTypeIsJson(req.headers['content-type'])) {
      return reply.code(415).send({ error: 'Cancellation requests must use application/json' });
    }
    const origin = req.headers.origin;
    if (origin && !allowedOrigins.has(origin)) {
      return reply.code(403).send({ error: 'Cancellation origin is not allowed' });
    }
    const result = await cancelScan(prisma, id);
    if (result.kind !== 'cancelled') {
      if (result.kind === 'not_found') return reply.code(404).send({ error: 'Scan not found' });
      if (result.kind === 'already_terminal') return reply.code(409).send({ scanId: id, status: result.status, error: 'Completed or failed scans cannot be cancelled' });
      return reply.code(409).send({ scanId: id, status: result.status, error: 'Scan dispatch state is unavailable; cancellation was not applied' });
    }
    const pages = await prisma.page.groupBy({ by: ['outcome'], where: { scanId: id }, _count: { _all: true } });
    const count = (outcome: 'PENDING' | 'ANALYZED' | 'FAILED') => pages.find((page) => page.outcome === outcome)?._count._all ?? 0;
    return reply.code(200).send({
      scanId: result.scanId,
      status: result.status,
      coverage: result.coverage,
      cancelledAt: result.cancelledAt,
      counts: { analyzed: count('ANALYZED'), failed: count('FAILED'), pending: count('PENDING') }
    });
  });

  app.get('/projects/:projectId/scans', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const project = await prisma.project.findUnique({ where: { id: projectId } });
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    const scans = await prisma.scan.findMany({
      where: { projectId }, orderBy: { startedAt: 'desc' }, take: 20,
      include: { _count: { select: { findings: true, pages: true } } }
    });
    return { projectId, scans };
  });

  app.get('/scans/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const scan = await prisma.scan.findUnique({
      where: { id }, include: { pages: { orderBy: { url: 'asc' } }, _count: { select: { findings: true, pages: true } } }
    });
    if (!scan) return reply.code(404).send({ error: 'Scan not found' });
    return { ...scan, pages: scan.pages.map((page) => ({ ...page, error: page.error ? publicFailureReason(page.error) : null })) };
  });

  app.get('/scans/:id/issues', async (req) => {
    const { id } = req.params as { id: string };
    await prisma.finding.updateMany({
      where: { scanId: id, status: 'WAIVED', waivedExpiresAt: { lte: new Date() } },
      data: { status: 'OPEN', waivedReason: null, waivedAt: null, waivedExpiresAt: null }
    });
    const [issues, report] = await Promise.all([
      prisma.finding.findMany({
        where: { scanId: id }, include: { rule: true, evidence: true }, orderBy: [{ severity: 'desc' }, { ruleId: 'asc' }]
      }),
      buildReportData(id, { includeScreenshots: false })
    ]);
    return { scanId: id, issues: issues.map(presentIssue), comparison: report?.comparison ?? null };
  });
}
