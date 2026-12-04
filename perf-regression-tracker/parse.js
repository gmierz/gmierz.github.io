// Data fetching and comment-0 parsing for the performance regression tracker.
// Usable from the browser (globals) and from node (module.exports) for testing.

const REDASH_URL = 'https://sql.telemetry.mozilla.org/api/queries/127896/results.json?api_key=Idg0N71FyFDeAeggxj55XhnrDBqGDlJOjUziZlUl';
const BUGZILLA_REST = 'https://bugzilla.mozilla.org/rest/bug';
const TREEHERDER_ALERT_SUMMARY = 'https://treeherder.mozilla.org/api/performance/alertsummary/';
const TREEHERDER_FRAMEWORKS = 'https://treeherder.mozilla.org/api/performance/framework/';
const TREEHERDER_PROJECT = 'https://treeherder.mozilla.org/api/project';
// Treeherder uses the same value for invalid alert summaries and invalid alerts.
const STATUS_INVALID = 3;
const SUMMARY_PAGE_SIZE = 50;
const BUG_BATCH_SIZE = 200;
const FETCH_CONCURRENCY = 4;
const YEARS_BACK = 5;
// Fetch from the start of this date too, so "Since 2021" covers the whole year.
const DATA_START = '2021-01-01T00:00:00Z';

const RESOLUTIONS = ['Fixed', "Won't fix", 'Invalid', 'Duplicate', 'Works for me', 'Other', 'Open'];

function resolutionGroup(resolution) {
    switch (resolution) {
        case 'FIXED': return 'Fixed';
        case 'WONTFIX': return "Won't fix";
        case 'INVALID': return 'Invalid';
        case 'DUPLICATE': return 'Duplicate';
        case 'WORKSFORME': return 'Works for me';
        case '':
        case null:
        case undefined: return 'Open';
        default: return 'Other';
    }
}

// Run async tasks with a bounded number in flight.
async function runPool(items, limit, worker) {
    const results = new Array(items.length);
    let next = 0;
    async function lane() {
        while (next < items.length) {
            const i = next++;
            results[i] = await worker(items[i], i);
        }
    }
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
    return results;
}

async function fetchJSON(url) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
    return response.json();
}

async function fetchBugList(now = new Date()) {
    const data = await fetchJSON(REDASH_URL);
    const cutoff = new Date(now);
    cutoff.setFullYear(cutoff.getFullYear() - YEARS_BACK);
    const cutoffISO = cutoff.toISOString() < DATA_START ? cutoff.toISOString() : new Date(DATA_START).toISOString();
    return data.query_result.data.rows.filter(row => row.creation_time >= cutoffISO);
}

// Comment 0 is exposed by BMO as the `description` field, so a single multi-bug
// search returns the first comment of every bug in the batch.
async function fetchDescriptions(bugIds, onProgress) {
    const batches = [];
    for (let i = 0; i < bugIds.length; i += BUG_BATCH_SIZE) {
        batches.push(bugIds.slice(i, i + BUG_BATCH_SIZE));
    }
    const descriptions = new Map();
    let done = 0;
    await runPool(batches, FETCH_CONCURRENCY, async batch => {
        const url = `${BUGZILLA_REST}?id=${batch.join(',')}&include_fields=id,description`;
        const data = await fetchJSON(url);
        for (const bug of data.bugs) descriptions.set(bug.id, bug.description || '');
        done += batch.length;
        if (onProgress) onProgress(done, bugIds.length);
    });
    return descriptions;
}

// Bot accounts use reserved domains (release-mgmt-account-bot@mozilla.tld,
// pulsebot@bmo.tld, intermittent-bug-filer@mozilla.bugs, ...).
const BOT_ACCOUNT = /@[\w.-]+\.(tld|bugs)$|bot@/i;
const COMMENT_BATCH_SIZE = 50;

// Latest comment from a person (not a bot, not comment 0) on each bug, using
// the multi-bug comment endpoint: /bug/<first>/comment?ids=<rest>.
// Returns Map bugId -> { creator, time, text, count } or null when there is none.
async function fetchLastUserComments(bugIds) {
    const batches = [];
    for (let i = 0; i < bugIds.length; i += COMMENT_BATCH_SIZE) {
        batches.push(bugIds.slice(i, i + COMMENT_BATCH_SIZE));
    }
    const comments = new Map();
    await runPool(batches, FETCH_CONCURRENCY, async batch => {
        const [first, ...rest] = batch;
        const ids = rest.map(id => `&ids=${id}`).join('');
        const data = await fetchJSON(`${BUGZILLA_REST}/${first}/comment?include_fields=creator,count,creation_time,text${ids}`);
        for (const [id, bug] of Object.entries(data.bugs)) {
            const last = bug.comments
                .filter(c => c.count > 0 && !BOT_ACCOUNT.test(c.creator) && c.text.trim())
                .reduce((latest, c) => (!latest || c.count > latest.count ? c : latest), null);
            comments.set(Number(id), last && {
                creator: last.creator,
                time: last.creation_time,
                text: last.text,
                count: last.count,
            });
        }
    });
    return comments;
}

function stripMarkdown(text) {
    return text
        .replace(/\[\(doc\)\]\([^)]*\)/g, '')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\*\*/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

// The suite is the linked text in the older format ("[damp](doc) subtest"),
// and the first token in the newer one ("pdfpaint subtest [(doc)](doc)").
function splitTestCell(cell) {
    const cleaned = cell.replace(/\[\(doc\)\]\([^)]*\)/g, '').trim();
    const name = stripMarkdown(cleaned);
    const linked = cleaned.match(/^\[([^\]]+)\]\([^)]*\)/);
    const suite = linked ? stripMarkdown(linked[1]) : name.split(' ')[0];
    return { suite, name };
}

function splitRow(line) {
    const cells = line.trim().replace(/^\|/, '').replace(/\|\s*$/, '').split('|');
    return cells.map(c => c.trim());
}

function parseDescription(text) {
    const result = {
        alertId: null,
        framework: null,
        tests: [],
        truncated: false,
        hasTable: false,
    };
    if (!text) return result;

    const alertMatch = text.match(/perfherder\/alerts\?id=(\d+)/) ||
        text.match(/alert #(\d+)/) ||
        text.match(/--alert (\d+)/);
    if (alertMatch) result.alertId = Number(alertMatch[1]);

    const frameworkMatch = text.match(/detected an? ([\w-]+) performance (?:regression|baseline)/i);
    if (frameworkMatch) result.framework = frameworkMatch[1].toLowerCase();

    let section = 'regression';
    let tableKind = null;
    for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (/^#+\s*Regressions?/i.test(trimmed)) { section = 'regression'; tableKind = null; continue; }
        if (/^#+\s*Improvements?/i.test(trimmed)) { section = 'improvement'; tableKind = null; continue; }
        if (!trimmed.startsWith('|')) { tableKind = null; continue; }

        const cells = splitRow(trimmed);
        if (cells.every(c => /^-*$/.test(c))) continue;
        if (/\*\*Test\*\*/.test(trimmed)) {
            const first = cells[0].toLowerCase();
            if (first.includes('regression')) tableKind = 'regression';
            else if (first.includes('improvement')) tableKind = 'improvement';
            else tableKind = section;
            result.hasTable = true;
            continue;
        }
        if (cells.every(c => c === '...' || c === '')) { result.truncated = true; continue; }
        if (!tableKind || tableKind !== 'regression' || cells.length < 4) continue;

        const { suite, name } = splitTestCell(cells[1]);
        if (!name) continue;
        const ratio = parseFloat(stripMarkdown(cells[0]));
        const series = cells[0].match(/series=([\w-]+),(\d+),/);
        result.tests.push({
            suite,
            name,
            repo: series ? series[1] : null,
            signatureId: series ? Number(series[2]) : null,
            platform: stripMarkdown(cells[2]),
            options: stripMarkdown(cells[3]),
            ratio: Number.isFinite(ratio) ? ratio : null,
            values: cells[4] ? stripMarkdown(cells[4]) : '',
        });
    }
    return result;
}

async function fetchAlertSummary(alertId) {
    const data = await fetchJSON(`${TREEHERDER_ALERT_SUMMARY}?id=${alertId}`);
    return (data.results && data.results[0]) || null;
}

function alertTest(alert, repo) {
    const sig = alert.series_signature;
    return {
        suite: sig.suite,
        name: sig.test && sig.test !== sig.suite ? `${sig.suite} ${sig.test}` : sig.suite,
        repo,
        signatureId: sig.id,
        platform: sig.machine_platform,
    };
}

async function fetchAlertSummaryTests(alertId) {
    const summary = await fetchAlertSummary(alertId);
    if (!summary) return null;
    return summary.alerts
        .filter(alert => alert.is_regression)
        .map(alert => ({
            ...alertTest(alert, summary.repository),
            options: (alert.series_signature.extra_options || []).join(' '),
            ratio: Math.round(Math.abs(alert.amount_pct)),
            values: `${alert.prev_value} -> ${alert.new_value}`,
        }));
}

// Alerts that sheriffs marked invalid, one entry per alert. The API can only
// filter on the summary's status, and listing every summary is too slow, so
// this covers summaries that are invalid as a whole. Invalid alerts inside a
// summary that also has valid alerts are not included.
async function fetchInvalidAlerts(onProgress) {
    const pageURL = page => `${TREEHERDER_ALERT_SUMMARY}?status=${STATUS_INVALID}&limit=${SUMMARY_PAGE_SIZE}&page=${page}`;
    const [first, frameworks] = await Promise.all([fetchJSON(pageURL(1)), fetchJSON(TREEHERDER_FRAMEWORKS)]);
    const frameworkNames = new Map(frameworks.map(f => [f.id, f.name]));
    const pageCount = Math.max(1, Math.ceil(first.count / SUMMARY_PAGE_SIZE));
    let done = 1;
    if (onProgress) onProgress(done, pageCount);
    const rest = await runPool(Array.from({ length: pageCount - 1 }, (_, i) => i + 2), FETCH_CONCURRENCY, async page => {
        const data = await fetchJSON(pageURL(page));
        if (onProgress) onProgress(++done, pageCount);
        return data;
    });

    // Keyed by alert id: summaries filed while paging shift the pages, so one can come back twice.
    const alerts = new Map();
    for (const page of [first, ...rest]) {
        for (const summary of page.results) {
            for (const alert of summary.alerts) {
                if (alert.status !== STATUS_INVALID) continue;
                alerts.set(alert.id, {
                    ...alertTest(alert, summary.repository),
                    summaryId: summary.id,
                    created: summary.created,
                    framework: frameworkNames.get(summary.framework) || 'unknown',
                    isRegression: alert.is_regression,
                });
            }
        }
    }
    return [...alerts.values()];
}

// Perf signatures outlive their data, so a signature's task label is taken
// from its most recent job: a short window first, then a longer one for
// signatures that run rarely. Jobs expire after a few months, so signatures
// that stopped running resolve to null.
const LABEL_WINDOWS = [
    { interval: 3 * 86400, batch: 40 },
    { interval: 90 * 86400, batch: 10 },
];
const JOB_BATCH_SIZE = 100;

async function fetchTaskLabels(signatures, onProgress) {
    // signatures: array of { repo, signatureId }. Returns Map "repo:sig" -> label|null.
    const labels = new Map();
    const latestJob = new Map();
    let remaining = signatures;
    for (const [stage, window] of LABEL_WINDOWS.entries()) {
        const batches = [];
        const byRepo = new Map();
        for (const s of remaining) {
            if (!byRepo.has(s.repo)) byRepo.set(s.repo, []);
            byRepo.get(s.repo).push(s.signatureId);
        }
        for (const [repo, ids] of byRepo) {
            for (let i = 0; i < ids.length; i += window.batch) batches.push({ repo, ids: ids.slice(i, i + window.batch) });
        }
        let done = 0;
        await runPool(batches, FETCH_CONCURRENCY, async ({ repo, ids }) => {
            const params = ids.map(id => `signature_id=${id}`).join('&');
            try {
                const data = await fetchJSON(`${TREEHERDER_PROJECT}/${repo}/performance/data/?${params}&interval=${window.interval}`);
                for (const datums of Object.values(data)) {
                    for (const datum of datums) {
                        const key = `${repo}:${datum.signature_id}`;
                        const prev = latestJob.get(key);
                        if (!prev || datum.push_timestamp > prev.pushTimestamp) {
                            latestJob.set(key, { repo, jobId: datum.job_id, pushTimestamp: datum.push_timestamp });
                        }
                    }
                }
            } catch (e) {
                console.warn(`Perf data lookup failed for ${repo}`, e);
            }
            done++;
            if (onProgress) onProgress(`Finding recent jobs for signatures (pass ${stage + 1}/${LABEL_WINDOWS.length})`, done, batches.length);
        });
        remaining = remaining.filter(s => !latestJob.has(`${s.repo}:${s.signatureId}`));
    }

    const jobsByRepo = new Map();
    for (const { repo, jobId } of latestJob.values()) {
        if (!jobsByRepo.has(repo)) jobsByRepo.set(repo, new Set());
        jobsByRepo.get(repo).add(jobId);
    }
    const jobBatches = [];
    for (const [repo, ids] of jobsByRepo) {
        const list = [...ids];
        for (let i = 0; i < list.length; i += JOB_BATCH_SIZE) jobBatches.push({ repo, ids: list.slice(i, i + JOB_BATCH_SIZE) });
    }
    const jobLabels = new Map();
    let done = 0;
    await runPool(jobBatches, FETCH_CONCURRENCY, async ({ repo, ids }) => {
        try {
            const data = await fetchJSON(`${TREEHERDER_PROJECT}/${repo}/jobs/?id__in=${ids.join(',')}&count=${ids.length}`);
            for (const job of data.results) jobLabels.set(`${repo}:${job.id}`, job.job_type_name);
        } catch (e) {
            console.warn(`Job lookup failed for ${repo}`, e);
        }
        done++;
        if (onProgress) onProgress('Looking up task labels for jobs', done, jobBatches.length);
    });

    for (const s of signatures) {
        const key = `${s.repo}:${s.signatureId}`;
        const job = latestJob.get(key);
        labels.set(key, (job && jobLabels.get(`${job.repo}:${job.jobId}`)) || null);
    }
    return labels;
}

if (typeof module !== 'undefined') {
    module.exports = {
        RESOLUTIONS, resolutionGroup, runPool, fetchBugList, fetchDescriptions,
        parseDescription, fetchAlertSummaryTests, fetchInvalidAlerts, splitTestCell, fetchLastUserComments, fetchTaskLabels,
    };
}
