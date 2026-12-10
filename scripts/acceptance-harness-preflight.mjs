import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { buildFindingsCsv } from '../apps/api/src/lib/report/quality.ts'

const root = resolve(import.meta.dirname, '..')
const scriptPath = process.env.ACCEPTANCE_HARNESS_SCRIPT || resolve(root, 'scripts/full-stack-acceptance.sh')
const script = readFileSync(scriptPath, 'utf8')
const compose = readFileSync(resolve(root, 'scripts/acceptance-compose.yml'), 'utf8')
const worker = readFileSync(resolve(root, 'apps/worker/src/index.ts'), 'utf8')
const scanRoutes = readFileSync(resolve(root, 'apps/api/src/routes/scans.ts'), 'utf8')
const cancellation = readFileSync(resolve(root, 'apps/api/test/acceptanceCancellation.ts'), 'utf8')
const fixture = readFileSync(resolve(root, 'scripts/acceptance-fixture.mjs'), 'utf8')

test('acceptance harness uses disposable database credentials and queue namespace', () => {
  const password = compose.match(/^\s*POSTGRES_PASSWORD:\s*(\S+)\s*$/m)?.[1]
  assert.ok(password, 'acceptance compose must declare a disposable postgres password')
  assert.match(compose, new RegExp(`DATABASE_URL:\\s*postgresql://acceptance:${password}@postgres:5432/a11y`))
  assert.match(script, /BULLMQ_PREFIX="a11y-acceptance-\$\{PROJECT\}"/)
  assert.match(compose, /BULLMQ_PREFIX:\s*\$\{BULLMQ_PREFIX\}/)
})

test('acceptance harness does not use broad process cleanup', () => {
  assert.doesNotMatch(script, /pkill|killall/)
  assert.match(script, /compose down -v --remove-orphans/)
})

test('acceptance harness removes and verifies only its exact disposable Compose resources', () => {
  assert.doesNotMatch(script, /compose down[^\n]*\|\| true/)
  assert.match(script, /if ! .*compose down -v --remove-orphans/s)
  assert.match(script, /if ! containers=\$\(docker ps -aq --filter "label=com\.docker\.compose\.project=\$PROJECT"\); then/)
  assert.match(script, /if ! networks=\$\(docker network ls -q --filter "label=com\.docker\.compose\.project=\$PROJECT"\); then/)
  assert.match(script, /if ! volumes=\$\(docker volume ls -q --filter "label=com\.docker\.compose\.project=\$PROJECT"\); then/)
  assert.match(script, /if \[ "\$code" -eq 0 \] && \[ "\$cleanup_failed" -eq 0 \]/)
})

test('acceptance harness gives the worker only the isolated remote browser route', () => {
  assert.match(compose, /^\s{2}worker:\n/m)
  assert.match(compose, /PLAYWRIGHT_WS_ENDPOINT:\s*ws:\/\/browser:3000\/\$\{PLAYWRIGHT_WS_TOKEN\}/)
  assert.match(compose, /^\s{2}browser:\n/m)
  assert.match(compose, /^\s{2}smokescreen:\n/m)
  assert.match(compose, /^\s{2}fixture:\n/m)
  assert.match(compose, /browser_control:\s*\{\s*internal:\s*true\s*\}/)
  assert.match(compose, /scanner_egress:/)
  assert.doesNotMatch(compose, /extra_hosts|network_mode:\s*host|NO_PROXY/)
  assert.doesNotMatch(script, /FIXTURE_ORIGIN="http:\/\/127\.0\.0\.1/)
})

test('acceptance topology uses the documented fixture range and narrowly permits its owned peer', () => {
  assert.match(compose, /--resolver-address", "192\.0\.2\.53:53"/)
  assert.match(compose, /--allow-address", "192\.0\.2\.10:80"/)
  assert.match(compose, /ipv4_address:\s*192\.0\.2\.(?:2|10|53)/)
  assert.match(compose, /subnet:\s*192\.0\.2\.0\/24/)
  assert.doesNotMatch(compose, /\b45\.0\.0\./)
})

test('acceptance harness drives its loopback-only API from the disposable API container', () => {
  assert.match(compose, /^\s{2}api:\n/m)
  assert.match(compose, /HOST:\s*127\.0\.0\.1/)
  assert.doesNotMatch(compose, /^\s{4}ports:/m)
  assert.match(script, /compose exec -T api/)
})

test('acceptance reports use the isolated PDF renderer instead of a scanner browser dependency', () => {
  assert.match(compose, /PDF_RENDERER_URL:\s*http:\/\/pdf-renderer:3002\/render/)
  assert.match(compose, /PDF_RENDERER_TOKEN:\s*\$\{PDF_RENDERER_TOKEN\}/)
  assert.match(compose, /^\s{2}pdf-renderer:\n/m)
  assert.match(compose, /context:\s*\.\.\/infra\/pdf-renderer/)
  assert.match(compose, /pdf-renderer:\n\s+condition:\s+service_healthy/)
  assert.match(compose, /^\s{2}pdf_control:\s*\{\s*internal:\s*true\s*\}/m)
})

test('cancellation acceptance proves an exact queued job, deterministic acknowledgement, and ordered Redis outage', () => {
  assert.match(script, /compose stop worker browser/)
  assert.match(script, /cancellation queued "\$CANCELLATION_SCAN"/)
  assert.match(script, /cancellation acknowledged "\$CANCELLATION_SCAN"/)
  assert.match(script, /REDIS_OUTAGE_SCAN=\$\(run_scan "\$CANCELLATION_REDIS_PROJECT"\)\ncancellation queued "\$REDIS_OUTAGE_SCAN"\ncompose stop redis/)
  assert.doesNotMatch(script, /sleep 2/)
})

test('missing-browser flow starts only the stopped worker, not its stopped browser dependency', () => {
  assert.match(script, /MISSING_BROWSER_SCAN=\$\(run_scan "\$PARTIAL_PROJECT"\)\nstart_owned_worker\nMISSING_BROWSER=/)
  assert.match(script, /start_owned_worker\(\) \{\n  local worker\n  worker=\$\(compose ps -a -q worker\)\n  \[ -n "\$worker" \]\n  docker start "\$worker"\n\}/)
  assert.doesNotMatch(script, /MISSING_BROWSER_SCAN=\$\(run_scan "\$PARTIAL_PROJECT"\)\ncompose start worker/)
})

test('cancellation reports use real-service zero and some analyzed acceptance verticals', () => {
  assert.match(script, /CANCELLATION_SOME_PROJECT/)
  assert.match(script, /cancellation some-ready "\$CANCELLATION_SOME_SCAN"/)
  assert.match(script, /cancellation some-reports "\$CANCELLATION_SOME_SCAN"/)
})

test('cancellation acknowledgement requires the exact retained job to complete', () => {
  assert.match(cancellation, /assert\.ok\(job, `exact queued delivery \$\{jobId\} must remain retained for acknowledgement`\)/)
  assert.match(cancellation, /if \(state === 'completed'\)/)
  assert.match(cancellation, /stale delivery \$\{jobId\} did not reach completed within 15 seconds/)
  assert.doesNotMatch(cancellation, /if \(!job \|\| \['completed', 'failed'\]\.includes/)
})

test('some-analyzed cancellation reads its stale delivery from the dispatch stage queue', () => {
  assert.match(cancellation, /const queueName = QUEUES\[before\.dispatch\.stage\.toLowerCase\(\) as keyof typeof QUEUES\];/)
  assert.match(cancellation, /assert\.ok\(queueName, `some-analyzed dispatch stage \$\{before\.dispatch\.stage\} must map to a BullMQ queue`\);/)
  assert.match(cancellation, /const queue = new Queue\(queueName, \{ connection,/)
});

test('some-analyzed cancellation snapshots and preserves its current durable dispatch identity', () => {
  assert.match(cancellation, /include: \{ pages: true, dispatch: true, findings:/)
  assert.match(cancellation, /assert\.deepEqual\(\{ state: scan\.dispatch\.state, stage: scan\.dispatch\.stage, generation: scan\.dispatch\.generation \}, \{ state: 'ENQUEUED', stage: 'ANALYZE', generation: 1 \}/)
  assert.match(cancellation, /dispatch: \{ stage: scan\.dispatch\.stage, generation: scan\.dispatch\.generation, jobId: scan\.dispatch\.jobId \}/)
  assert.match(cancellation, /assert\.deepEqual\(\{ stage: scan\.dispatch\?\.stage, generation: scan\.dispatch\?\.generation, jobId: scan\.dispatch\?\.jobId \}, before\.dispatch/)
});

test('some-analyzed cancellation proves the fixture hold was requested before cancellation and releases that waiter afterwards', () => {
  assert.match(fixture, /__acceptance\/hold-state/)
  assert.match(fixture, /holdWaiters/)
  assert.match(script, /fixture_control GET __acceptance\/hold-state/)
  assert.match(script, /fixture hold was not requested before cancellation/)
  assert.match(script, /fixture_control POST __acceptance\/release-hold/)
  assert.match(cancellation, /assert\.deepEqual\(\{ stage: scan\.dispatch\?\.stage, generation: scan\.dispatch\?\.generation, jobId: scan\.dispatch\?\.jobId \}, before\.dispatch/)
  assert.match(cancellation, /error: 'CANCELLED_BY_USER'/)
})

test('cancellation CSV metadata is selected by its named header fields', () => {
  const csv = buildFindingsCsv({
    project: { name: 'Cancellation fixture' },
    scan: { id: 'cancelled-scan', status: 'cancelled', coverage: 'FAILED' },
    coverage: { requestedPages: 1, analyzedPages: 0, failedPages: 1, pendingPages: 0 },
    generatedAt: new Date('2026-11-28T00:00:00.000Z'),
    findings: []
  })
  const [header, metadata] = csv.split('\n').map((line) => line.split(','))
  const row = Object.fromEntries(header.map((name, index) => [name, metadata[index]]))
  assert.deepEqual(
    { record: row.record_type, disposition: row.report_disposition, status: row.scan_status, coverage: row.coverage, requested: row.requested_pages, analyzed: row.analyzed_pages, failed: row.failed_pages, pending: row.pending_pages },
    { record: 'scan_metadata', disposition: 'cancelled / provisional / ungraded', status: 'cancelled', coverage: 'FAILED', requested: '1', analyzed: '0', failed: '1', pending: '0' }
  )
})

test('atomic evidence fault is scoped to its selected scan and production has no fault or repair switch', () => {
  assert.match(script, /CREATE FUNCTION acceptance_fail_evidence_insert\(\) RETURNS trigger/)
  assert.match(script, /target_scan_id text := TG_ARGV\[0\]/)
  assert.match(script, /WHERE id = NEW\."findingId" AND "scanId" = target_scan_id/)
  assert.match(script, /EXECUTE FUNCTION acceptance_fail_evidence_insert\('\$1'\)/)
  assert.match(script, /ATOMIC_BASELINE_SNAPSHOT=\$\(atomic_evidence snapshot "\$ATOMIC_BASELINE_SCAN" \| base64/)
  assert.match(script, /atomic_evidence assert-faulted "\$ATOMIC_FAULTED_SCAN" "\$ATOMIC_BASELINE_SNAPSHOT"/)
  assert.doesNotMatch(worker, /process\.env\.(?:EVIDENCE_FAULT|FAULT_INJECT|REPAIR_ORPHAN)/)
  assert.doesNotMatch(scanRoutes, /\/repair|repair.*evidence/i)
})
