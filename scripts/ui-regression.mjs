// Rendered UI integration regression using only intercepted synthetic API responses.
// Usage: A11Y_UI_BASE_URL=http://127.0.0.1:23110 node scripts/ui-regression.mjs
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const { chromium } = createRequire(`${root}/package.json`)('playwright')
const base = process.env.A11Y_UI_BASE_URL || 'http://127.0.0.1:23110'
const out = process.env.A11Y_UI_OUTPUT || resolve(root, '.ui-regression-results')
const appSource = readFileSync(resolve(root, 'apps/web/src/App.tsx'), 'utf8')
assert.ok(!appSource.includes(' — '), 'Published console copy must not contain em dashes')
assert.ok(appSource.includes('Scan is taking a while. Use Load findings to check later'), 'Delayed scan guidance must name the rendered Load findings action')
assert.ok(appSource.includes('<div className="msg" role="status"'), 'Status live region must use an element permitted to carry role=status')
assert.ok(!appSource.includes('<footer className="msg" role="status"'), 'Footer landmarks must not carry the status role')
mkdirSync(out, { recursive: true })
const browser = await chromium.launch({ headless: true })
const results = []
const issues = [
  { id: 'a1', severity: 'SERIOUS', impact: 'serious', status: 'OPEN', message: 'FIRST OWNED FIXTURE ISSUE', selector: '#first', rule: { id: 'label', title: 'Label', wcagRefs: ['wcag2a', 'wcag131'] } },
  { id: 'a2', severity: 'SERIOUS', impact: 'serious', status: 'OPEN', message: 'SECOND OWNED FIXTURE ISSUE', selector: '#second', rule: { id: 'label', title: 'Label', wcagRefs: ['wcag2a', 'wcag131'] } },
  { id: 'a3', severity: 'MODERATE', impact: 'moderate', status: 'WAIVED', message: 'WAIVED OWNED FIXTURE ISSUE', selector: '#waived', waivedReason: 'Accepted local risk', waivedExpiresAt: '2030-01-01T12:30:00.000Z', rule: { id: 'label', title: 'Label', wcagRefs: ['wcag2a', 'wcag131'] } }
]
const deferred = () => {
  let release
  const promise = new Promise((resolvePromise) => { release = resolvePromise })
  return { promise, release }
}

async function scenario(name, test, viewport) {
  const context = await browser.newContext(viewport ? { viewport } : {})
  const page = await context.newPage()
  const holds = new Map()
  const seen = new Map()
  const calls = []
  let cancelled = false
  const hold = (key) => {
    const barrier = deferred()
    holds.set(key, barrier)
    return barrier
  }
  const waitForCall = async (key) => {
    if ((seen.get(key) || 0) > 0) return
    const barrier = deferred()
    seen.set(`${key}:seen`, barrier)
    await barrier.promise
  }
  const mark = (key) => {
    seen.set(key, (seen.get(key) || 0) + 1)
    seen.get(`${key}:seen`)?.release()
  }
  const release = (key) => holds.get(key)?.release()
  await page.route('http://localhost:3001/**', async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const key = `${request.method()} ${path}`
    calls.push({ key, body: request.postData() })
    mark(key)
    await holds.get(key)?.promise
    let data = {}
    if (path === '/projects') data = [{ id: 'pa', name: 'Project A', baseUrl: 'https://a.example' }, { id: 'pb', name: 'Project B', baseUrl: 'https://b.example' }, { id: 'pc', name: 'Project C', baseUrl: 'https://c.example' }]
    else if (path === '/projects/pa/scans') data = { scans: [{ id: 'sa', status: cancelled ? 'cancelled' : 'analyzing', coverage: cancelled ? 'PARTIAL' : 'PENDING' }] }
    else if (path === '/projects/pb/scans') data = { scans: [{ id: 'sb', status: 'completed' }] }
    else if (path === '/projects/pc/scans') data = { scans: [{ id: 'sc', status: 'completed' }] }
    else if (path === '/scans/sa/issues') data = cancelled ? { scanId: 'sa', issues: [], comparison: null } : { scanId: 'sa', issues, comparison: { prevScanId: 'prior-sa', fixed: [{ priorFindingId: 'prior-a1', priorEvidenceId: 'prior-evidence-a1', priorPageUrl: 'https://fixture.example/prior', ruleId: 'color-contrast', message: 'FIXED TRANSITION PRIOR OBSERVATION' }] } }
    else if (path === '/scans/sa/cancel') { cancelled = true; data = { scanId: 'sa', status: 'cancelled', coverage: 'PARTIAL', cancelledAt: '2026-11-27T00:00:00.000Z', counts: { analyzed: 0, failed: 1, pending: 0 } } }
    else if (path === '/scans/sb/issues') data = { scanId: 'sb', issues }
    else if (path === '/scans/sc/issues') data = { scanId: 'sc', issues: [] }
    else if (path === '/scans/pa/run') data = { scanId: 'new-pa' }
    else if (path === '/scans/new-pa') data = { id: 'new-pa', status: 'completed', _count: { findings: 0 } }
    else if (['/issues/a1/evidence', '/issues/a2/evidence', '/issues/prior-a1/evidence'].includes(path)) {
      const id = path.split('/')[2]
      data = { issueId: id, domSnippet: `<div>evidence-${id}</div>`, meta: { url: `https://fixture.example/${id}`, failureSummary: `fix-${id}`, help: `How to fix ${id}`, helpUrl: `https://dequeuniversity.com/rules/axe/${id}` } }
    } else if (path === '/issues/a1/waive') data = { ok: true }
    else if (path === '/issues/a3/unwaive') data = { ok: true }
    await route.fulfill({ json: data, headers: { 'access-control-allow-origin': '*' } }).catch(() => {})
    mark(`FULFILLED ${key}`)
  })
  try {
    await page.goto(base)
    await page.getByLabel('Scan', { exact: true }).selectOption('sa')
    await page.getByRole('button', { name: 'Load findings', exact: true }).click()
    await page.getByText('FIRST OWNED FIXTURE ISSUE', { exact: true }).waitFor()
    await test(page, { calls, hold, release, waitForCall })
    results.push({ name, status: 'PASS' })
  } catch (error) {
    results.push({ name, status: 'FAIL', error: String(error) })
    await page.screenshot({ path: `${out}/${name}.png`, fullPage: true })
  } finally {
    for (const barrier of holds.values()) barrier.release()
    await context.close()
  }
}

async function unmountDuringDelayedCreateScenario() {
  const context = await browser.newContext()
  const page = await context.newPage()
  const calls = []
  const createGate = deferred()
  const createSeen = deferred()
  try {
    await page.route('http://localhost:3001/**', async (route) => {
      const request = route.request()
      const path = new URL(request.url()).pathname
      const key = `${request.method()} ${path}`
      calls.push(key)
      if (key === 'POST /projects') { createSeen.release(); await createGate.promise }
      const data = path === '/projects'
        ? [{ id: 'pa', name: 'Project A', baseUrl: 'https://a.example' }]
        : path === '/projects/pa/scans' ? { scans: [] } : { id: 'created' }
      await route.fulfill({ json: data, headers: { 'access-control-allow-origin': '*' } })
    })
    await page.goto(base)
    await page.waitForFunction(() => document.querySelector('select[aria-label="Project"] option[value="pa"]'))
    await page.evaluate(async () => {
      const { default: React } = await import('/node_modules/.vite/deps/react.js')
      const { default: ReactDOMClient } = await import('/node_modules/.vite/deps/react-dom_client.js')
      const { default: App } = await import('/src/App.tsx')
      const { createRoot } = ReactDOMClient
      const container = document.createElement('div')
      container.id = 'unmount-probe-root'
      document.body.append(container)
      const root = createRoot(container)
      root.render(React.createElement(App))
      window.__a11yUnmountProbeRoot = root
    })
    const probe = page.locator('#unmount-probe-root')
    await probe.getByLabel('Project', { exact: true }).selectOption('pa')
    await probe.getByText('Create a project', { exact: true }).click()
    await probe.getByLabel('New project name', { exact: true }).fill('Unmounted project')
    await probe.getByLabel('New project base URL', { exact: true }).fill('https://unmounted.example')
    const getCallsBeforeCreate = calls.filter((key) => key === 'GET /projects').length
    await probe.getByRole('button', { name: 'Create project', exact: true }).click()
    await createSeen.promise
    assert.equal(calls.filter((key) => key === 'POST /projects').length, 1, 'The rendered probe must submit exactly one delayed create request')
    await page.evaluate(() => window.__a11yUnmountProbeRoot.unmount())
    createGate.release()
    await page.waitForTimeout(150)
    assert.equal(calls.filter((key) => key === 'GET /projects').length, getCallsBeforeCreate, 'Unmounted create continuation must not start a fresh projects reload')
    results.push({ name: 'unmount-during-delayed-create', status: 'PASS' })
  } catch (error) {
    results.push({ name: 'unmount-during-delayed-create', status: 'FAIL', error: String(error) })
    await page.screenshot({ path: `${out}/unmount-during-delayed-create.png`, fullPage: true })
  } finally {
    createGate.release()
    await context.close()
  }
}

try {
  await scenario('cancellation-state-beats-delayed-list-refresh', async (page, state) => {
    state.hold('GET /projects/pa/scans')
    await page.getByRole('button', { name: 'Cancel scan', exact: true }).click()
    await page.getByText('No findings were recorded before cancellation. This is not a clean result.', { exact: true }).waitFor()
    assert.equal(await page.getByText('No issues found for this scan.', { exact: true }).count(), 0, 'Cancellation must commit lifecycle truth before an empty findings response can render')
    assert.equal(await page.getByRole('button', { name: 'Cancel scan', exact: true }).count(), 0, 'Terminal scans must hide cancellation rather than render a disabled control')
    state.release('GET /projects/pa/scans')
  })
  await scenario('derived-fixed-transition-is-separate-and-opens-prior-evidence', async (page, state) => {
    await page.getByText('Resolved since the comparable scan', { exact: true }).waitFor()
    await page.locator('li').filter({ hasText: 'FIXED TRANSITION PRIOR OBSERVATION' }).waitFor()
    assert.equal(await page.getByText('FIXED', { exact: true }).count(), 0, 'A derived transition must not fabricate a current FIXED issue')
    await page.getByRole('button', { name: 'View prior evidence for color-contrast', exact: true }).click()
    await state.waitForCall('GET /issues/prior-a1/evidence')
    await page.getByText('fix-prior-a1', { exact: true }).waitFor()
    assert.equal(await page.getByText('Impact: moderate', { exact: true }).count(), 0, 'Historical evidence must not fabricate a moderate impact')
    assert.equal(await page.getByRole('button', { name: 'Waive issue', exact: true }).count(), 0, 'Historical evidence must not offer waiver controls')
    assert.equal(await page.getByRole('button', { name: 'Unwaive issue', exact: true }).count(), 0, 'Historical evidence must not offer unwaiver controls')
    assert.equal(state.calls.filter((call) => /POST \/issues\/prior-a1\/(waive|unwaive)/.test(call.key)).length, 0, 'Opening historical evidence must not emit a mutation request')
  })
  await scenario('project-switch-clears-context', async (page) => {
    await page.getByRole('button', { name: 'Open evidence for serious issue: FIRST OWNED FIXTURE ISSUE', exact: true }).click()
    await page.getByText('fix-a1', { exact: true }).waitFor()
    await page.getByLabel('Project', { exact: true }).selectOption('pb')
    await page.waitForFunction(() => document.querySelector('select[aria-label="Scan"] option[value="sb"]'))
    assert.equal(await page.getByText('FIRST OWNED FIXTURE ISSUE', { exact: true }).count(), 0, 'Old project findings must clear on project switch')
    assert.equal(await page.getByText('fix-a1', { exact: true }).count(), 0, 'Old evidence must clear on project switch')
    assert.equal(await page.getByRole('button', { name: 'Export report', exact: true }).isDisabled(), true, 'Export must not target stale hidden scan')
  })
  await scenario('wcag-dotted-filter', async (page) => {
    await page.getByRole('button', { name: 'WCAG 1.3.1', exact: true }).click()
    assert.equal(await page.getByText('FIRST OWNED FIXTURE ISSUE', { exact: true }).count(), 1, 'WCAG 1.3.1 preset must match actual axe wcag131 tags')
  })
  await scenario('wcag-filter-requires-an-exact-criterion', async (page) => {
    await page.getByLabel('Filter by WCAG reference', { exact: true }).fill('1.3')
    assert.equal(await page.getByText('FIRST OWNED FIXTURE ISSUE', { exact: true }).count(), 0, 'A partial criterion must not accidentally match raw axe tags')
  })
  await scenario('selected-evidence-shows-remediation-help-and-source', async (page) => {
    await page.getByRole('button', { name: 'Open evidence for serious issue: FIRST OWNED FIXTURE ISSUE', exact: true }).click()
    const evidencePanel = page.locator('.evidence-panel')
    await evidencePanel.getByText('Label', { exact: true }).waitFor()
    await evidencePanel.getByText('serious', { exact: true }).waitFor()
    assert.match(await evidencePanel.locator('.remediation').innerText(), /How to fix a1/)
    await page.getByText('Automated findings are remediation guidance, not a compliance determination.', { exact: true }).waitFor()
    const source = page.getByRole('link', { name: 'Axe rule help source', exact: true })
    assert.equal(await source.getAttribute('href'), 'https://dequeuniversity.com/rules/axe/a1')
    assert.equal(await source.getAttribute('target'), '_blank')
    const technical = evidencePanel.locator('details.technical')
    await technical.getByText('Technical details', { exact: true }).click()
    await technical.getByText('<div>evidence-a1</div>', { exact: true }).waitFor()
    await technical.getByText('Technical details', { exact: true }).focus()
    await page.keyboard.press('Shift+Tab')
    assert.equal(await source.evaluate((element) => document.activeElement === element), true, 'Rule help link must remain keyboard reachable before expanded technical details')
  })
  await scenario('evidence-response-race', async (page, state) => {
    state.hold('GET /issues/a1/evidence')
    await page.getByRole('button', { name: 'Open evidence for serious issue: FIRST OWNED FIXTURE ISSUE', exact: true }).click()
    await state.waitForCall('GET /issues/a1/evidence')
    await page.getByRole('button', { name: 'Open evidence for serious issue: SECOND OWNED FIXTURE ISSUE', exact: true }).click()
    await page.getByText('fix-a2', { exact: true }).waitFor()
    state.release('GET /issues/a1/evidence')
    await state.waitForCall('FULFILLED GET /issues/a1/evidence')
    assert.equal(await page.getByText('fix-a2', { exact: true }).count(), 1, 'Older evidence response must not replace newly selected evidence')
    assert.equal(await page.getByText('fix-a1', { exact: true }).count(), 0)
  })
  await scenario('evidence-body-parse-race', async (page) => {
    // This is an explicit test-only body-parse gate: fetch has already resolved
    // headers, but Response.json() for a1 cannot resolve until we release it.
    await page.evaluate(() => {
      const originalJson = Response.prototype.json
      let release
      let entered = false
      Response.prototype.json = async function () {
        if (!entered && this.url.endsWith('/issues/a1/evidence')) {
          entered = true
          window.__a11yBodyGate = { entered: true, release: () => release?.() }
          await new Promise((resolvePromise) => { release = resolvePromise })
        }
        return originalJson.call(this)
      }
    })
    await page.getByRole('button', { name: 'Open evidence for serious issue: FIRST OWNED FIXTURE ISSUE', exact: true }).click()
    await page.waitForFunction(() => window.__a11yBodyGate?.entered === true)
    await page.getByRole('button', { name: 'Open evidence for serious issue: SECOND OWNED FIXTURE ISSUE', exact: true }).click()
    await page.getByText('fix-a2', { exact: true }).waitFor()
    await page.evaluate(() => window.__a11yBodyGate.release())
    await page.waitForTimeout(100)
    assert.equal(await page.getByText('fix-a2', { exact: true }).count(), 1, 'A response whose body finishes after selection changes must not overwrite current evidence')
    assert.equal(await page.getByText('fix-a1', { exact: true }).count(), 0)
  })
  await scenario('delayed-project-and-issues-never-flash-stale-context', async (page, state) => {
    state.hold('GET /projects/pb/scans')
    await page.getByLabel('Project', { exact: true }).selectOption('pb')
    await state.waitForCall('GET /projects/pb/scans')
    assert.equal(await page.getByText('FIRST OWNED FIXTURE ISSUE', { exact: true }).count(), 0, 'Changing projects clears visible findings before a delayed scans response')
    assert.equal(await page.getByRole('button', { name: 'Load findings', exact: true }).isDisabled(), true)
    state.release('GET /projects/pb/scans')
    await page.getByLabel('Scan', { exact: true }).selectOption('sb')
    state.hold('GET /scans/sb/issues')
    await page.getByRole('button', { name: 'Load findings', exact: true }).click()
    await state.waitForCall('GET /scans/sb/issues')
    await page.getByLabel('Project', { exact: true }).selectOption('pa')
    state.release('GET /scans/sb/issues')
    await page.waitForFunction(() => document.querySelector('select[aria-label="Scan"] option[value="sa"]'))
    assert.equal(await page.getByText('FIRST OWNED FIXTURE ISSUE', { exact: true }).count(), 0, 'Late issues cannot populate after its scan is no longer selected')
  })
  await scenario('selected-page-scan-submits-trimmed-unique-urls', async (page, state) => {
    await page.getByLabel('Pages to scan (optional)', { exact: true }).fill('  https://a.example/about  \nhttps://a.example/contact\nhttps://a.example/about\n\n')
    await page.getByRole('button', { name: 'Run scan', exact: true }).click()
    await state.waitForCall('POST /scans/pa/run')
    const request = state.calls.find((call) => call.key === 'POST /scans/pa/run')
    assert.deepEqual(JSON.parse(request.body), { urls: ['https://a.example/about', 'https://a.example/contact'] }, 'Selected pages must preserve trimmed URL identity and remove exact duplicates before submission')
  })
  await scenario('selected-page-scan-refuses-more-than-twenty-urls', async (page, state) => {
    await page.getByLabel('Pages to scan (optional)', { exact: true }).fill(Array.from({ length: 21 }, (_, index) => `https://a.example/page-${index + 1}`).join('\n'))
    await page.getByRole('button', { name: 'Run scan', exact: true }).click()
    await page.getByText('Enter up to 20 distinct URLs, one per line', { exact: true }).waitFor()
    assert.equal(state.calls.filter((call) => call.key === 'POST /scans/pa/run').length, 0, 'The console must not submit more than the API URL limit')
  })
  await scenario('late-run-submission-cannot-select-another-project', async (page, state) => {
    state.hold('POST /scans/pa/run')
    await page.getByRole('button', { name: 'Run scan', exact: true }).click()
    await state.waitForCall('POST /scans/pa/run')
    assert.equal(state.calls.filter((call) => call.key === 'POST /scans/pa/run').length, 1, 'Run request targets current project exactly once')
    await page.getByLabel('Project', { exact: true }).selectOption('pb')
    state.release('POST /scans/pa/run')
    await page.waitForFunction(() => document.querySelector('select[aria-label="Scan"] option[value="sb"]'))
    assert.equal(await page.getByLabel('Scan', { exact: true }).inputValue(), '', 'Late run completion cannot select a scan in a different project')
  })
  await scenario('delayed-run-recovers-control-after-project-switch', async (page, state) => {
    state.hold('POST /scans/pa/run')
    const run = page.getByRole('button', { name: /^(Run scan|Queueing scan…)$/ })
    await run.click()
    await state.waitForCall('POST /scans/pa/run')
    assert.equal(await run.isDisabled(), true, 'Run scan is disabled while its request is pending')
    await page.getByLabel('Project', { exact: true }).selectOption('pb')
    state.release('POST /scans/pa/run')
    await page.waitForFunction(() => document.querySelector('select[aria-label="Scan"] option[value="sb"]'))
    assert.equal(await run.isDisabled(), false, 'Run scan recovers after its old project context is invalidated')
  })
  await scenario('delayed-waiver-recovers-control-after-context-switch', async (page, state) => {
    await page.getByRole('button', { name: 'Open evidence for serious issue: FIRST OWNED FIXTURE ISSUE', exact: true }).click()
    await page.getByText('fix-a1', { exact: true }).waitFor()
    state.hold('POST /issues/a1/waive')
    const waive = page.getByRole('button', { name: /^(Waive issue|Updating waiver…)$/ })
    await page.getByLabel('Waive reason', { exact: true }).fill('enough reason')
    await waive.click()
    await state.waitForCall('POST /issues/a1/waive')
    assert.equal(await waive.isDisabled(), true, 'Waive issue is disabled while its request is pending')
    await page.getByLabel('Project', { exact: true }).selectOption('pb')
    state.release('POST /issues/a1/waive')
    await page.waitForFunction(() => document.querySelector('select[aria-label="Scan"] option[value="sb"]'))
    await page.getByLabel('Scan', { exact: true }).selectOption('sb')
    await page.getByRole('button', { name: 'Load findings', exact: true }).click()
    await page.getByText('FIRST OWNED FIXTURE ISSUE', { exact: true }).waitFor()
    await page.getByRole('button', { name: 'Open evidence for serious issue: FIRST OWNED FIXTURE ISSUE', exact: true }).click()
    await page.getByText('fix-a1', { exact: true }).waitFor()
    await page.getByLabel('Waive reason', { exact: true }).fill('another enough reason')
    assert.equal(await page.getByRole('button', { name: 'Waive issue', exact: true }).isDisabled(), false, 'Waive issue recovers for the current scan after old context invalidation')
  })
  await scenario('stale-completed-poll-cannot-supersede-current-project-scan-load', async (page, state) => {
    state.hold('GET /scans/new-pa')
    await page.getByRole('button', { name: 'Run scan', exact: true }).click()
    await state.waitForCall('GET /scans/new-pa')
    state.hold('GET /scans/new-pa/issues')
    state.release('GET /scans/new-pa')
    await state.waitForCall('GET /scans/new-pa/issues')
    state.hold('GET /projects/pb/scans')
    await page.getByLabel('Project', { exact: true }).selectOption('pb')
    await state.waitForCall('GET /projects/pb/scans')
    state.release('GET /scans/new-pa/issues')
    await page.waitForTimeout(100)
    assert.equal(state.calls.filter((call) => call.key === 'GET /projects/pa/scans').length, 1, 'A completed poll whose issues continuation is stale must not start another old-project scan load')
    state.release('GET /projects/pb/scans')
    await page.waitForFunction(() => document.querySelector('select[aria-label="Scan"] option[value="sb"]'))
    assert.equal(await page.getByLabel('Scan', { exact: true }).isDisabled(), false, 'Current project scan load completes after stale poll continuation')
  })
  await scenario('waiver-validation-pending-success-and-late-response', async (page, state) => {
    await page.getByRole('button', { name: 'Open evidence for serious issue: FIRST OWNED FIXTURE ISSUE', exact: true }).click()
    await page.getByText('fix-a1', { exact: true }).waitFor()
    const waive = page.getByRole('button', { name: /^(Waive issue|Updating waiver…)$/ })
    await page.getByLabel('Waive reason', { exact: true }).fill('too short')
    assert.equal(await waive.isDisabled(), true, 'Unsafe short waiver is disabled')
    await page.getByText('Enter at least 10 characters to waive this issue.', { exact: true }).waitFor()
    assert.equal(state.calls.filter((call) => call.key === 'POST /issues/a1/waive').length, 0)
    await page.getByLabel('Waive reason', { exact: true }).fill('enough reason')
    await page.getByLabel('Waiver expiry (optional)', { exact: true }).fill('2020-01-01T12:30')
    assert.equal(await waive.isDisabled(), true, 'Expired local waiver expiry must not be submitted')
    assert.equal(state.calls.filter((call) => call.key === 'POST /issues/a1/waive').length, 0)
    await page.getByLabel('Waiver expiry (optional)', { exact: true }).fill('2030-01-01T12:30')
    state.hold('POST /issues/a1/waive')
    await waive.click()
    await state.waitForCall('POST /issues/a1/waive')
    assert.equal(JSON.parse(state.calls.find((call) => call.key === 'POST /issues/a1/waive').body).expiresAt, new Date('2030-01-01T12:30').toISOString(), 'Future local expiry must be sent as an ISO instant')
    assert.equal(await waive.isDisabled(), true, 'Duplicate waiver submit is disabled while pending')
    assert.equal(state.calls.filter((call) => call.key === 'POST /issues/a1/waive').length, 1)
    state.release('POST /issues/a1/waive')
    await page.getByText('Waived issue a1', { exact: true }).waitFor()
    assert.equal(await page.getByText('fix-a1', { exact: true }).count(), 0, 'Successful waiver clears selected evidence')
    state.hold('POST /issues/a1/waive')
    await page.getByRole('button', { name: 'Open evidence for serious issue: FIRST OWNED FIXTURE ISSUE', exact: true }).click()
    await page.getByLabel('Waive reason', { exact: true }).fill('another enough reason')
    await waive.click()
    await state.waitForCall('POST /issues/a1/waive')
    await page.getByLabel('Project', { exact: true }).selectOption('pb')
    state.release('POST /issues/a1/waive')
    await page.waitForFunction(() => document.querySelector('select[aria-label="Scan"] option[value="sb"]'))
    assert.equal(await page.getByText('fix-a1', { exact: true }).count(), 0, 'Late waiver completion cannot repopulate evidence for another scan')
  })
  await scenario('waived-items-remain-visible-and-can-be-unwaived', async (page, state) => {
    await page.getByLabel('Filter by status', { exact: true }).selectOption('WAIVED')
    await page.getByText('WAIVED OWNED FIXTURE ISSUE', { exact: true }).waitFor()
    await page.getByRole('button', { name: 'Open evidence for moderate issue: WAIVED OWNED FIXTURE ISSUE', exact: true }).click()
    await page.getByText(/Waiver reason:\s*Accepted local risk/, { exact: false }).waitFor()
    await page.getByText(/Waiver expiry:.*2030/, { exact: false }).waitFor()
    await page.getByRole('button', { name: 'Unwaive issue', exact: true }).click()
    await page.waitForFunction(() => document.querySelector('.msg')?.textContent === 'Unwaived issue a3')
    assert.equal(state.calls.filter((call) => call.key === 'POST /issues/a3/unwaive').length, 1, 'Unwaive must use the selected issue route exactly once')
  })
  await scenario('filters-do-not-mislabel-a-nonempty-scan-as-empty', async (page) => {
    await page.getByLabel('Filter by severity', { exact: true }).selectOption('CRITICAL')
    assert.equal(await page.getByText('FIRST OWNED FIXTURE ISSUE', { exact: true }).count(), 0, 'The filter should hide nonmatching rows')
    assert.equal(await page.getByText('No issues found for this scan.', { exact: true }).count(), 0, 'A nonempty scan filtered to zero rows must not claim the scan has no issues')
  })
  await scenario('empty-scan-has-an-explicit-empty-state', async (page) => {
    await page.getByLabel('Project', { exact: true }).selectOption('pc')
    await page.waitForFunction(() => document.querySelector('select[aria-label="Scan"] option[value="sc"]'))
    await page.getByLabel('Scan', { exact: true }).selectOption('sc')
    await page.getByRole('button', { name: 'Load findings', exact: true }).click()
    await page.getByText('No issues found for this scan.', { exact: true }).waitFor()
  })
  await scenario('light-workspace-layout-keeps-primary-workflow-clear-on-mobile', async (page) => {
    assert.equal(await page.evaluate(() => window.innerWidth), 390, 'The mobile run must use the requested viewport')
    await page.getByRole('heading', { name: 'Propellic Accessibility', exact: true }).waitFor()
    await page.getByText(/Local workspace/, { exact: false }).waitFor()
    assert.equal(await page.getByRole('button', { name: 'Run scan', exact: true }).count(), 1, 'Run scan remains the single primary action')
    const projectDetails = page.locator('details').filter({ has: page.getByText('Create a project', { exact: true }) })
    assert.equal(await projectDetails.count(), 1, 'Project creation should be available without competing with scan selection')
    assert.equal(await projectDetails.evaluate((element) => element.open), false, 'Project creation starts collapsed')
    await page.getByLabel('Filter by severity', { exact: true }).waitFor()
    await page.getByRole('button', { name: 'Reset filters', exact: true }).waitFor()
    const geometry = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth }))
    assert.ok(geometry.scrollWidth <= geometry.clientWidth, `Mobile console must not overflow horizontally: ${JSON.stringify(geometry)}`)
  }, { width: 390, height: 844 })
  await unmountDuringDelayedCreateScenario()
} finally {
  await browser.close()
}
writeFileSync(`${out}/results.json`, JSON.stringify({ scope: 'rendered UI with synthetic intercepted API, not full-stack evidence', root, base, results }, null, 2))
console.log(JSON.stringify(results, null, 2))
if (results.some((result) => result.status === 'FAIL')) process.exitCode = 1
