import assert from 'node:assert/strict';
import { inflateRawSync, inflateSync } from 'node:zlib';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { prisma } from '@a11y/db';
import { QUEUES } from '@a11y/shared';
import { renderPdfLocally } from '../src/lib/report/pdf';

const [mode, scanId, expectedSnapshot] = process.argv.slice(2);
if (!['durable', 'absorbing', 'zero-reports', 'queued', 'acknowledged', 'some-ready', 'some-reports', 'parser-regression'].includes(mode ?? '') || (mode !== 'parser-regression' && !scanId)) {
  throw new Error('usage: acceptanceCancellation.ts <durable|absorbing|zero-reports|queued|acknowledged|some-ready|some-reports> <scanId>, or parser-regression');
}

function parseCsv(text: string): Array<Record<string, string>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!;
    if (quoted) {
      if (character === '"' && text[index + 1] === '"') { cell += '"'; index += 1; }
      else if (character === '"') quoted = false;
      else cell += character;
      continue;
    }
    if (character === '"') quoted = true;
    else if (character === ',') { row.push(cell); cell = ''; }
    else if (character === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
    else cell += character;
  }
  if (cell || row.length) { row.push(cell.replace(/\r$/, '')); rows.push(row); }
  const [header, ...values] = rows;
  assert.ok(header?.length, 'CSV must include a header row');
  return values.filter((value) => value.some(Boolean)).map((value) => Object.fromEntries(header.map((name, index) => [name, value[index] ?? ''])));
}

function unescapePdfLiteral(value: string): string {
  const controls: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
  return value.replace(/\\([nrtbf()\\])/g, (_match, escaped: string) => controls[escaped] ?? escaped);
}

function pdfStreams(bytes: Buffer): string[] {
  const source = bytes.toString('latin1');
  const streams: string[] = [];
  const objectPattern = /\b\d+\s+\d+\s+obj\b/g;
  let object = objectPattern.exec(source);
  while (object) {
    const nextObject = objectPattern.exec(source);
    const objectEnd = source.lastIndexOf('endobj', nextObject?.index ?? source.length);
    const body = source.slice(object.index + object[0].length, objectEnd < object.index ? source.length : objectEnd);
    const match = /<<(?:[^<>]|<[^<]|>[^>])*?>>\s*stream\r?\n/.exec(body);
    if (match) {
      const dictionary = match[0];
      const length = /\/Length\s+(\d+)\b/.exec(dictionary)?.[1];
      const dataStart = object.index + object[0].length + match.index + match[0].length;
      const raw = length ? bytes.subarray(dataStart, dataStart + Number(length)) : Buffer.from(body.slice((match.index ?? 0) + match[0].length).split(/\r?\nendstream\b/, 1)[0] ?? '', 'latin1');
      let decoded = raw;
      if (/\/FlateDecode\b/.test(dictionary)) {
        try { decoded = inflateSync(raw); } catch { decoded = inflateRawSync(raw); }
      }
      streams.push(decoded.toString('latin1'));
    }
    object = nextObject;
  }
  return streams;
}

function decodePdfUtf16(value: string): string {
  const bytes = Buffer.from(value, 'hex');
  assert.equal(bytes.length % 2, 0, 'ToUnicode values must use UTF-16BE code units');
  let decoded = '';
  for (let index = 0; index < bytes.length; index += 2) decoded += String.fromCharCode(bytes.readUInt16BE(index));
  return decoded;
}

function addSequentialCMapRange(unicode: Map<string, string>, start: string, end: string, destination: string): void {
  const width = start.length;
  const first = BigInt(`0x${start}`);
  const last = BigInt(`0x${end}`);
  let codepoint = BigInt(`0x${destination}`);
  for (let source = first; source <= last; source += 1n, codepoint += 1n) {
    const mapped = codepoint.toString(16).toUpperCase().padStart(destination.length, '0');
    unicode.set(source.toString(16).toUpperCase().padStart(width, '0'), decodePdfUtf16(mapped));
  }
}

/** Extract text operands from bounded Chromium PDF objects and their ToUnicode CMaps. */
function extractPdfText(bytes: Buffer): string {
  const streams = pdfStreams(bytes);
  const unicode = new Map<string, string>();
  for (const stream of streams) {
    for (const block of stream.matchAll(/\b\d+\s+beginbfchar\s*([\s\S]*?)\s*endbfchar\b/g)) {
      for (const match of block[1]!.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
        const [, sourceCode, utf16] = match;
        if (sourceCode && utf16) unicode.set(sourceCode.toUpperCase(), decodePdfUtf16(utf16));
      }
    }
    for (const block of stream.matchAll(/\b\d+\s+beginbfrange\s*([\s\S]*?)\s*endbfrange\b/g)) {
      for (const match of block[1]!.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]+)>|\[([^\]]+)\])/g)) {
        const [, start, end, destination, destinations] = match;
        if (!start || !end) continue;
        if (destination) addSequentialCMapRange(unicode, start, end, destination);
        else {
          const values = [...(destinations ?? '').matchAll(/<([0-9A-Fa-f]+)>/g)].map((item) => item[1]!);
          let source = BigInt(`0x${start}`);
          const last = BigInt(`0x${end}`);
          for (const value of values) {
            if (source > last) break;
            unicode.set(source.toString(16).toUpperCase().padStart(start.length, '0'), decodePdfUtf16(value));
            source += 1n;
          }
        }
      }
    }
  }
  const decodeHex = (value: string): string => {
    const normalized = value.toUpperCase();
    const codes = [...unicode.keys()].sort((left, right) => right.length - left.length);
    let cursor = 0;
    let decoded = '';
    while (cursor < normalized.length) {
      const code = codes.find((candidate) => normalized.startsWith(candidate, cursor));
      if (!code) return '';
      decoded += unicode.get(code)!;
      cursor += code.length;
    }
    return decoded;
  };
  const literals: string[] = [];
  const arrays: string[] = [];
  for (const stream of streams) {
    for (const match of stream.matchAll(/\((?:\\.|[^\\)])*\)\s*Tj/g)) literals.push(unescapePdfLiteral(match[0]!.replace(/\)\s*Tj$/, '').slice(1)));
    for (const match of stream.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) literals.push(decodeHex(match[1]!));
    for (const array of stream.matchAll(/\[(.*?)\]\s*TJ/gs)) {
      for (const literal of array[1]!.matchAll(/\((?:\\.|[^\\)])*\)/g)) arrays.push(unescapePdfLiteral(literal[0]!.slice(1, -1)));
      for (const hexadecimal of array[1]!.matchAll(/<([0-9A-Fa-f]+)>/g)) arrays.push(decodeHex(hexadecimal[1]!));
    }
  }
  const text = [...literals, ...arrays].filter(Boolean).join('').normalize('NFKC');
  assert.ok(text.length > 0, 'PDF semantic extraction found no text operands');
  return text;
}

function decodeXml(value: string): string {
  return value.replace(/<a:t>([\s\S]*?)<\/a:t>/g, (_match, text) => `${text.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')} `).replace(/<[^>]+>/g, ' ');
}

/** Read deflated/stored PPTX slide XML directly from the package central directory. */
function extractPptxText(bytes: Buffer): string {
  const end = bytes.lastIndexOf(Buffer.from('PK\x05\x06'));
  assert.ok(end >= 0, 'PPTX must include a ZIP end-of-central-directory record');
  const directoryOffset = bytes.readUInt32LE(end + 16);
  const directorySize = bytes.readUInt32LE(end + 12);
  const endDirectory = directoryOffset + directorySize;
  const chunks: string[] = [];
  for (let cursor = directoryOffset; cursor < endDirectory;) {
    assert.equal(bytes.readUInt32LE(cursor), 0x02014b50, 'PPTX central directory entry must be valid');
    const compression = bytes.readUInt16LE(cursor + 10);
    const compressedSize = bytes.readUInt32LE(cursor + 20);
    const nameLength = bytes.readUInt16LE(cursor + 28);
    const extraLength = bytes.readUInt16LE(cursor + 30);
    const commentLength = bytes.readUInt16LE(cursor + 32);
    const localOffset = bytes.readUInt32LE(cursor + 42);
    const name = bytes.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
    cursor += 46 + nameLength + extraLength + commentLength;
    if (!/^ppt\/slides\/slide\d+\.xml$/.test(name)) continue;
    assert.equal(bytes.readUInt32LE(localOffset), 0x04034b50, `PPTX ${name} local header must be valid`);
    const localNameLength = bytes.readUInt16LE(localOffset + 26);
    const localExtraLength = bytes.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize);
    const xml = (compression === 8 ? inflateRawSync(compressed) : compression === 0 ? compressed : (() => { throw new Error(`unsupported PPTX compression ${compression}`); })()).toString('utf8');
    chunks.push(decodeXml(xml));
  }
  const text = chunks.join(' ');
  assert.ok(text.length > 0, 'PPTX semantic extraction found no slide text');
  return text;
}

function assertCancelledReportText(format: string, text: string): void {
  assert.match(text, /CANCELLED/i, `${format} must disclose cancellation`);
  assert.match(text, /No final assessment or comparison is issued/i, `${format} must disclose provisional status`);
  assert.doesNotMatch(
    text,
    /\b(?:no\s+(?:issues|findings)\s+found|clean\s+(?:score|grade|result|findings?)|(?:(?:final|accessibility)\s+)?score\s*(?::|is|was)\s*(?:[A-F]|pass(?:ed)?|\d+(?:\.\d+)?\s*%?)|(?:final\s+)?grade\s*:\s*(?:[A-F]|pass(?:ed)?)|(?:assessment|final\s+score|grade)\s+(?:is|was)\s+(?:clean|[A-F]|pass(?:ed)?)|(?:issue|finding|scan|report|assessment)\s+(?:(?:is|was|has\s+been)\s+)?(?:fixed|regressed)|(?:all\s+)?(?:issues|findings)\s+(?:are|were|have been)\s+(?:fixed|regressed))\b/i,
    `${format} must not issue an affirmative outcome conclusion`
  );
}

async function cancelledState() {
  const scan = await prisma.scan.findUniqueOrThrow({
    where: { id: scanId },
    include: { pages: true, dispatch: true, findings: { include: { evidence: true } } }
  });
  assert.equal(scan.status, 'cancelled');
  assert.equal(scan.coverage, 'FAILED');
  assert.ok(scan.cancelledAt, 'cancelled scan must have a durable timestamp');
  assert.equal(scan.completedAt?.getTime(), scan.cancelledAt.getTime(), 'cancellation timestamps must agree');
  assert.ok(scan.dispatch, 'cancelled scan must retain its dispatch ledger');
  assert.deepEqual(
    { state: scan.dispatch.state, error: scan.dispatch.lastErrorCode, claimToken: scan.dispatch.claimToken, leaseUntil: scan.dispatch.leaseUntil, runClaimToken: scan.dispatch.runClaimToken, runLeaseUntil: scan.dispatch.runLeaseUntil },
    { state: 'DEAD', error: 'CANCELLED_BY_USER', claimToken: null, leaseUntil: null, runClaimToken: null, runLeaseUntil: null }
  );
  assert.ok(scan.pages.length > 0, 'cancellation fixture must have a queued page');
  assert.ok(scan.pages.every((page) => page.outcome === 'FAILED' && page.status === null && page.error === 'Cancelled before analysis'));
  assert.equal(scan.findings.length, 0, 'the zero-finding cancellation vertical must not fabricate findings');
  return scan;
}

async function exactQueuedDelivery() {
  let dispatch: { jobId: string; stage: string } | null = null;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const candidate = await prisma.scan.findUniqueOrThrow({ where: { id: scanId }, include: { dispatch: true } });
    if (candidate.dispatch?.state === 'ENQUEUED') { dispatch = candidate.dispatch; break; }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  assert.ok(dispatch, 'exact dispatch must become durably ENQUEUED before cancellation');
  assert.equal(dispatch.stage, 'CRAWL');
  const connection = new Redis(process.env.REDIS_URL ?? 'redis://redis:6379', { maxRetriesPerRequest: null });
  const queue = new Queue(QUEUES.crawl, { connection, ...(process.env.BULLMQ_PREFIX ? { prefix: process.env.BULLMQ_PREFIX } : {}) });
  try {
    const job = await queue.getJob(dispatch.jobId);
    assert.ok(job, `exact enqueued BullMQ job ${dispatch.jobId} must exist`);
    assert.equal(await job.getState(), 'waiting', `exact BullMQ job ${dispatch.jobId} must remain waiting while worker/browser are stopped`);
    console.log(JSON.stringify({ scanId, jobId: dispatch.jobId, state: 'ENQUEUED', bullmqState: 'waiting' }));
  } finally { await queue.close(); await connection.quit(); }
}

async function acknowledgedDelivery() {
  const scan = await cancelledState();
  const jobId = scan.dispatch!.jobId;
  const connection = new Redis(process.env.REDIS_URL ?? 'redis://redis:6379', { maxRetriesPerRequest: null });
  const queue = new Queue(QUEUES.crawl, { connection, ...(process.env.BULLMQ_PREFIX ? { prefix: process.env.BULLMQ_PREFIX } : {}) });
  try {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const job = await queue.getJob(jobId);
      assert.ok(job, `exact queued delivery ${jobId} must remain retained for acknowledgement`);
      const state = await job.getState();
      if (state === 'completed') {
        const stable = await cancelledState();
        assert.equal(stable.dispatch?.generation, 0, 'stale delivery must not create a successor generation');
        assert.equal(stable.dispatch?.stage, 'CRAWL', 'stale delivery must not advance dispatch stage');
        console.log(JSON.stringify({ scanId, jobId, acknowledgement: state, dispatch: stable.dispatch?.state, returnvalue: job.returnvalue }));
        return;
      }
      if (state === 'failed') throw new Error(`stale delivery ${jobId} failed instead of completing as a no-op`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const job = await queue.getJob(jobId);
    assert.ok(job, `exact queued delivery ${jobId} must remain retained for acknowledgement`);
    throw new Error(`stale delivery ${jobId} did not reach completed within 15 seconds (state: ${await job.getState()})`);
  } finally { await queue.close(); await connection.quit(); }
}

async function assertZeroReports() {
  const responses = await Promise.all(['html', 'csv', 'pdf', 'pptx'].map(async (format) => {
    const response = await fetch(`http://127.0.0.1:3001/scans/${scanId}/report?format=${format}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(response.status, 200, `${format} report must be returned by the actual API`);
    assert.ok(bytes.byteLength > 64, `${format} report must not be empty`);
    return { format, contentType: response.headers.get('content-type') ?? '', bytes };
  }));
  const byFormat = new Map(responses.map((response) => [response.format, response]));
  const html = byFormat.get('html')!;
  const csv = byFormat.get('csv')!;
  const pdf = byFormat.get('pdf')!;
  const pptx = byFormat.get('pptx')!;
  const htmlText = html.bytes.toString('utf8');
  assert.match(html.contentType, /^text\/html/);
  assertCancelledReportText('HTML', htmlText);
  assert.match(csv.contentType, /^text\/csv/);
  const metadata = parseCsv(csv.bytes.toString('utf8')).find((row) => row.record_type === 'scan_metadata');
  assert.ok(metadata, 'CSV must have a scan_metadata record selected by its named header');
  assert.deepEqual(
    { disposition: metadata.report_disposition, status: metadata.scan_status, coverage: metadata.coverage, requested: metadata.requested_pages, analyzed: metadata.analyzed_pages, failed: metadata.failed_pages, pending: metadata.pending_pages },
    { disposition: 'cancelled / provisional / ungraded', status: 'cancelled', coverage: 'FAILED', requested: '1', analyzed: '0', failed: '1', pending: '0' }
  );
  assertCancelledReportText('CSV', csv.bytes.toString('utf8'));
  assert.match(pdf.contentType, /^application\/pdf/);
  assert.ok(pdf.bytes.subarray(0, 5).equals(Buffer.from('%PDF-')), 'PDF must be a real rendered PDF');
  assertCancelledReportText('PDF', extractPdfText(pdf.bytes));
  assert.match(pptx.contentType, /^application\/vnd\.openxmlformats-officedocument\.presentationml\.presentation/);
  assert.ok(pptx.bytes.subarray(0, 2).equals(Buffer.from('PK')), 'PPTX must be a real ZIP package');
  assertCancelledReportText('PPTX', extractPptxText(pptx.bytes));
  console.log(JSON.stringify({ scanId, reports: responses.map(({ format, contentType, bytes }) => ({ format, contentType, bytes: bytes.byteLength })) }));
}

async function assertSomeReady() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const scan = await prisma.scan.findUniqueOrThrow({ where: { id: scanId }, include: { pages: true, dispatch: true, findings: { include: { evidence: true } } } });
    const analyzed = scan.pages.filter((page) => page.outcome === 'ANALYZED');
    const pending = scan.pages.filter((page) => page.outcome === 'PENDING');
    if (analyzed.length === 1 && pending.length === 1) {
      assert.ok(scan.dispatch, 'some-analyzed cancellation must retain its current dispatch identity');
      assert.deepEqual({ state: scan.dispatch.state, stage: scan.dispatch.stage, generation: scan.dispatch.generation }, { state: 'ENQUEUED', stage: 'ANALYZE', generation: 1 });
      assert.ok(scan.findings.length > 0, 'some-analyzed cancellation must preserve a real finding');
      assert.ok(scan.findings.every((finding) => finding.evidence), 'some-analyzed cancellation must preserve real evidence');
      const analyzedIds = analyzed.map((page) => page.id).sort();
      const evidenceIds = scan.findings.flatMap((finding) => finding.evidence ? [finding.evidence.id] : []).sort();
      console.log(JSON.stringify({ scanId, analyzed: analyzed.length, pending: pending.length, analyzedIds, findingIds: scan.findings.map((finding) => finding.id).sort(), evidenceIds, dispatch: { stage: scan.dispatch.stage, generation: scan.dispatch.generation, jobId: scan.dispatch.jobId } }));
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('real worker did not reach one analyzed and one blocked-pending page within 15 seconds');
}

async function assertSomeReports() {
  assert.ok(expectedSnapshot, 'some-analyzed report check requires the pre-cancellation evidence snapshot');
  const before = JSON.parse(expectedSnapshot) as { analyzedIds: string[]; findingIds: string[]; evidenceIds: string[]; dispatch: { stage: 'CRAWL' | 'ANALYZE' | 'DIFF' | 'EVIDENCE'; generation: number; jobId: string } };
  const connection = new Redis(process.env.REDIS_URL ?? 'redis://redis:6379', { maxRetriesPerRequest: null });
  try {
    const queueName = QUEUES[before.dispatch.stage.toLowerCase() as keyof typeof QUEUES];
    assert.ok(queueName, `some-analyzed dispatch stage ${before.dispatch.stage} must map to a BullMQ queue`);
    const queue = new Queue(queueName, { connection, ...(process.env.BULLMQ_PREFIX ? { prefix: process.env.BULLMQ_PREFIX } : {}) });
    try {
      for (let attempt = 0; attempt < 60; attempt += 1) {
        const job = await queue.getJob(before.dispatch.jobId);
        assert.ok(job, `some-analyzed stale delivery ${before.dispatch.jobId} must remain retained`);
        assert.deepEqual(job.data, { scanId, stage: before.dispatch.stage, generation: before.dispatch.generation }, 'some-analyzed stale delivery must retain its exact durable identity');
        if (await job.getState() === 'completed') break;
        await new Promise((resolve) => setTimeout(resolve, 250));
        if (attempt === 59) throw new Error(`some-analyzed stale delivery ${before.dispatch.jobId} did not settle as completed`);
      }
    } finally { await queue.close(); }
  } finally { await connection.quit(); }
  const scan = await prisma.scan.findUniqueOrThrow({ where: { id: scanId }, include: { pages: true, dispatch: true, findings: { include: { evidence: true } } } });
  assert.equal(scan.status, 'cancelled');
  assert.equal(scan.coverage, 'PARTIAL');
  assert.deepEqual({ state: scan.dispatch?.state, error: scan.dispatch?.lastErrorCode, claimToken: scan.dispatch?.claimToken, leaseUntil: scan.dispatch?.leaseUntil, runClaimToken: scan.dispatch?.runClaimToken, runLeaseUntil: scan.dispatch?.runLeaseUntil }, { state: 'DEAD', error: 'CANCELLED_BY_USER', claimToken: null, leaseUntil: null, runClaimToken: null, runLeaseUntil: null });
  assert.deepEqual({ stage: scan.dispatch?.stage, generation: scan.dispatch?.generation, jobId: scan.dispatch?.jobId }, before.dispatch);
  assert.equal(scan.pages.filter((page) => page.outcome === 'ANALYZED').length, 1);
  assert.equal(scan.pages.filter((page) => page.outcome === 'FAILED' && page.error === 'Cancelled before analysis').length, 1);
  assert.ok(scan.findings.length > 0 && scan.findings.every((finding) => finding.evidence), 'cancelled some-analyzed report must retain persisted findings and evidence');
  assert.deepEqual(scan.pages.filter((page) => page.outcome === 'ANALYZED').map((page) => page.id).sort(), before.analyzedIds, 'stale run must not persist a second analyzed page');
  assert.deepEqual(scan.findings.map((finding) => finding.id).sort(), before.findingIds, 'stale run must not persist new findings');
  assert.deepEqual(scan.findings.flatMap((finding) => finding.evidence ? [finding.evidence.id] : []).sort(), before.evidenceIds, 'stale run must not persist new evidence');
  const responses = await Promise.all(['html', 'csv', 'pdf', 'pptx'].map(async (format) => {
    const response = await fetch(`http://127.0.0.1:3001/scans/${scanId}/report?format=${format}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(response.status, 200, `${format} some-analyzed report must be returned by the actual API`);
    return { format, bytes };
  }));
  const byFormat = new Map(responses.map((response) => [response.format, response.bytes]));
  const csv = byFormat.get('csv')!.toString('utf8');
  const metadata = parseCsv(csv).find((row) => row.record_type === 'scan_metadata');
  assert.deepEqual(
    { disposition: metadata?.report_disposition, status: metadata?.scan_status, coverage: metadata?.coverage, requested: metadata?.requested_pages, analyzed: metadata?.analyzed_pages, failed: metadata?.failed_pages, pending: metadata?.pending_pages },
    { disposition: 'cancelled / provisional / ungraded', status: 'cancelled', coverage: 'PARTIAL', requested: '2', analyzed: '1', failed: '1', pending: '0' }
  );
  assertCancelledReportText('HTML some-analyzed', byFormat.get('html')!.toString('utf8'));
  assertCancelledReportText('CSV some-analyzed', csv);
  assertCancelledReportText('PDF some-analyzed', extractPdfText(byFormat.get('pdf')!));
  assertCancelledReportText('PPTX some-analyzed', extractPptxText(byFormat.get('pptx')!));
  console.log(JSON.stringify({ scanId, reports: responses.map(({ format, bytes }) => ({ format, bytes: bytes.byteLength })) }));
}

function storedPptxSlide(xml: string): Buffer {
  const name = Buffer.from('ppt/slides/slide1.xml');
  const content = Buffer.from(xml);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(content.length, 18); local.writeUInt32LE(content.length, 22); local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt32LE(content.length, 20); central.writeUInt32LE(content.length, 24); central.writeUInt16LE(name.length, 28); central.writeUInt32LE(0, 42);
  const directoryOffset = local.length + name.length + content.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(central.length + name.length, 12); end.writeUInt32LE(directoryOffset, 16);
  return Buffer.concat([local, name, content, central, name, end]);
}

async function parserRegression(): Promise<void> {
  const rows = parseCsv('scan_status,report_disposition,coverage,requested_pages,analyzed_pages,failed_pages,pending_pages,record_type\ncancelled,cancelled / provisional / ungraded,FAILED,1,0,1,0,scan_metadata');
  assert.deepEqual(rows[0], { scan_status: 'cancelled', report_disposition: 'cancelled / provisional / ungraded', coverage: 'FAILED', requested_pages: '1', analyzed_pages: '0', failed_pages: '1', pending_pages: '0', record_type: 'scan_metadata' });
  const cancellation = 'CANCELLED. No final assessment or comparison is issued.';
  const explanatory = `${cancellation} Methodology excludes FIXED and WAIVED states. Recorded FIXED or REGRESSED states are not actions to start fixing.`;
  const renderedPdf = await renderPdfLocally(`<!doctype html><html lang="en"><body><h1>CANCELLED</h1><p>No final assessment or comparison is issued.</p><p>Methodology excludes FIXED and WAIVED states.</p></body></html>`, 'parser-regression');
  assertCancelledReportText('real Chromium cancellation PDF', extractPdfText(renderedPdf));
  const cmap = '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n1 beginbfchar\n<0001> <0043>\nendbfchar\n1 beginbfrange\n<0002> <0009> [<0041> <004E> <0043> <0045> <004C> <004C> <0045> <0044>]\nendbfrange\nendcmap\nend\nend';
  const content = '<000100020003000400050006000700080009> Tj';
  const chromiumStylePdf = Buffer.from(`%PDF-1.7\n1 0 obj\n<<\n/Length ${Buffer.byteLength(cmap)}\n>>\nstream\n${cmap}\nendstream\nendobj\n2 0 obj\n<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream\nendobj`);
  assert.match(extractPdfText(chromiumStylePdf), /CANCELLED/, 'PDF extraction must decode ToUnicode bfchar and bfrange hexadecimal text operands');
  const literalContent = `(${explanatory}) Tj`;
  assertCancelledReportText('synthetic PDF cancellation', extractPdfText(Buffer.from(`%PDF-1.7\n3 0 obj\n<< /Length ${Buffer.byteLength(literalContent)} >>\nstream\n${literalContent}\nendstream\nendobj`)));
  assertCancelledReportText('synthetic PPTX cancellation', extractPptxText(storedPptxSlide(`<a:p><a:r><a:t>${explanatory}</a:t></a:r></a:p>`)));
  for (const conclusion of [
    'No issues found.',
    'Clean score: A.',
    'Final grade: A.',
    'Assessment is clean.',
    'Final score is A.',
    'Grade is A.',
    'Score: 92.',
    'Final score: 100.',
    'Accessibility score is 95%.',
    'Issue is FIXED.',
    'Issue fixed.',
    'Issue is REGRESSED.',
    'Finding regressed.'
  ]) {
    assert.throws(() => assertCancelledReportText('dishonest synthetic report', `${cancellation} ${conclusion}`), conclusion);
  }
  console.log(JSON.stringify({ parserRegression: 'passed' }));
}

try {
  if (mode === 'parser-regression') await parserRegression();
  else if (mode === 'queued') await exactQueuedDelivery();
  else if (mode === 'acknowledged') await acknowledgedDelivery();
  else if (mode === 'some-ready') await assertSomeReady();
  else if (mode === 'some-reports') await assertSomeReports();
  else {
    const scan = await cancelledState();
    if (mode === 'durable') console.log(JSON.stringify({ scanId, status: scan.status, coverage: scan.coverage, pages: scan.pages.length, dispatch: scan.dispatch?.state }));
    if (mode === 'absorbing') {
      assert.equal(scan.dispatch?.generation, 0, 'stale queued delivery must not create a successor generation');
      assert.equal(scan.dispatch?.stage, 'CRAWL', 'stale queued delivery must not advance dispatch stage');
      console.log(JSON.stringify({ scanId, status: scan.status, coverage: scan.coverage, generation: scan.dispatch?.generation, dispatch: scan.dispatch?.state }));
    }
    if (mode === 'zero-reports') await assertZeroReports();
  }
} finally {
  await prisma.$disconnect();
}
