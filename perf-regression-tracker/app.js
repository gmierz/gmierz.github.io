// Performance Regression Tracker: per-test resolutions of perf-alert regression bugs.

// v2 entries carry each test's repo and signature id.
const ALERT_CACHE_PREFIX = 'prt-alert-v2-';
const LEGACY_ALERT_CACHE_PREFIX = 'prt-alert-';
const TASK_LABEL_CACHE = 'prt-task-labels';
const TASK_LABEL_FILE = 'task-labels.json';
const INVALID_ALERTS_CACHE = 'prt-invalid-alerts';
const INVALID_ALERTS_MAX_AGE = 24 * 3600 * 1000;
const PAGE_SIZE = 100;
const GROUP_NAMES = {
    name: { one: 'Test', many: 'tests' },
    suite: { one: 'Suite', many: 'suites' },
    label: { one: 'Task label', many: 'task labels' },
};
const NO_SIGNATURE_LABEL = 'Unknown (no signature in comment 0)';
const NOT_RUNNING_LABEL = 'Unknown (signature no longer running)';
const RES_KEYS = {
    'Fixed': 'fixed',
    "Won't fix": 'wontfix',
    'Invalid': 'invalid',
    'Duplicate': 'duplicate',
    'Works for me': 'worksforme',
    'Other': 'other',
    'Open': 'open',
};

const state = {
    bugs: [],
    unparsed: [],
    // Alerts marked invalid in Treeherder, or null until they're loaded.
    invalidAlerts: null,
    sort: { key: 'total', dir: -1 },
    expanded: new Set(),
    visibleRows: PAGE_SIZE,
    // "repo:signature_id" -> task label, or null when it can't be resolved.
    taskLabels: null,
    taskLabelsPromise: null,
    // bug id -> last comment from a person, or null when there is none.
    lastComments: new Map(),
    // Group keys whose last comments are being fetched.
    commentsLoading: new Set(),
};

const $ = id => document.getElementById(id);

function escapeHTML(value) {
    return String(value ?? '').replace(/[&<>"']/g, c => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[c]);
}

function bugLink(id) {
    return `<a href="https://bugzilla.mozilla.org/show_bug.cgi?id=${id}" target="_blank">${id}</a>`;
}

function alertLink(id) {
    return `<a href="https://treeherder.mozilla.org/perfherder/alerts?id=${id}" target="_blank">#${id}</a>`;
}

function formatDate(date) {
    return date ? date.toISOString().slice(0, 10) : '';
}

function pct(n, total) {
    return total ? `${Math.round((n / total) * 100)}%` : '–';
}

function setStatus(text, isError = false) {
    const el = $('status');
    el.hidden = !text;
    el.textContent = text || '';
    el.classList.toggle('error', isError);
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

function buildBug(row, parsed) {
    return {
        id: row.id,
        summary: row.summary,
        status: row.status,
        resolution: row.resolution,
        group: resolutionGroup(row.resolution),
        created: new Date(row.creation_time),
        resolved: row.cf_last_resolved && row.resolution ? new Date(row.cf_last_resolved) : null,
        product: row.product,
        component: row.component,
        assignee: row['assigned_to_detail.real_name'] || row.assigned_to,
        framework: parsed.framework || 'unknown',
        alertId: parsed.alertId,
        tests: parsed.tests,
        truncated: parsed.truncated,
        testSource: 'comment',
    };
}

async function load() {
    const rows = await fetchBugList();
    setStatus(`Fetching comment 0 for ${rows.length} bugs…`);
    const descriptions = await fetchDescriptions(rows.map(r => r.id), (done, total) => {
        setStatus(`Fetching comment 0 from Bugzilla: ${done}/${total} bugs…`);
    });

    for (const row of rows) {
        const parsed = parseDescription(descriptions.get(row.id));
        const bug = buildBug(row, parsed);
        if (parsed.tests.length) state.bugs.push(bug);
        else state.unparsed.push(bug);
    }

    setupFilters();
    $('filters').hidden = false;
    $('content').hidden = false;
    setStatus('');
    render();
    renderUnparsed();
    clearLegacyAlertCache();
    await enrichTruncatedAlerts();
    await loadInvalidAlerts();
    // Truncated and invalid alerts may have added signatures the labels don't cover yet.
    if (state.taskLabels) {
        state.taskLabelsPromise = null;
        await ensureTaskLabels();
        render();
    }
}

function clearLegacyAlertCache() {
    try {
        for (const key of Object.keys(localStorage)) {
            if (key.startsWith(LEGACY_ALERT_CACHE_PREFIX) && !key.startsWith(ALERT_CACHE_PREFIX)) {
                localStorage.removeItem(key);
            }
        }
    } catch (e) {
        // Storage unavailable.
    }
}

function readAlertCache(alertId) {
    try {
        const raw = localStorage.getItem(ALERT_CACHE_PREFIX + alertId);
        return raw === null ? undefined : JSON.parse(raw);
    } catch (e) {
        return undefined;
    }
}

function writeAlertCache(alertId, tests) {
    try {
        localStorage.setItem(ALERT_CACHE_PREFIX + alertId, JSON.stringify(tests));
    } catch (e) {
        // Storage full; the result just won't be cached.
    }
}

// Truncated comment tables ("|...|") only list some of the tests, so pull the
// full regression list from the Treeherder alert summary where it still exists.
async function enrichTruncatedAlerts() {
    const pending = state.bugs.filter(b => b.truncated && b.alertId);
    const toFetch = [];
    for (const bug of pending) {
        const cached = readAlertCache(bug.alertId);
        if (cached === undefined) toFetch.push(bug);
        else applyAlertTests(bug, cached);
    }
    render();
    if (!toFetch.length) return;

    let done = 0;
    let renderTimer = null;
    const scheduleRender = () => {
        if (!renderTimer) renderTimer = setTimeout(() => { renderTimer = null; render(); }, 1500);
    };
    await runPool(toFetch, FETCH_CONCURRENCY, async bug => {
        let tests = null;
        try {
            tests = await fetchAlertSummaryTests(bug.alertId);
            writeAlertCache(bug.alertId, tests);
        } catch (e) {
            console.warn(`Alert summary ${bug.alertId} failed`, e);
        }
        applyAlertTests(bug, tests);
        done++;
        setStatus(`Fetching full test lists for truncated alerts from Treeherder: ${done}/${toFetch.length}`);
        scheduleRender();
    });
    setStatus('');
    render();
}

// Invalid alerts never get a bug, so they come from Treeherder. The listing is
// slow (about a minute uncached), so it's kept for a day.
async function loadInvalidAlerts() {
    let alerts = null;
    try {
        const cached = JSON.parse(localStorage.getItem(INVALID_ALERTS_CACHE));
        if (cached && Date.now() - cached.fetchedAt < INVALID_ALERTS_MAX_AGE) alerts = cached.alerts;
    } catch (e) {
        // Storage unavailable or unreadable.
    }
    if (!alerts) {
        setStatus('Fetching invalid alerts from Treeherder…');
        try {
            alerts = await fetchInvalidAlerts((done, total) => {
                setStatus(`Fetching invalid alerts from Treeherder: ${done}/${total} pages…`);
            });
        } catch (e) {
            console.error(e);
            setStatus(`Failed to fetch invalid alerts from Treeherder: ${e.message}`, true);
            return;
        }
        try {
            localStorage.setItem(INVALID_ALERTS_CACHE, JSON.stringify({ fetchedAt: Date.now(), alerts }));
        } catch (e) {
            // Storage full; the alerts just won't be cached.
        }
    }
    state.invalidAlerts = alerts;
    setStatus('');
    render();
}

// ---------------------------------------------------------------------------
// Task labels
// ---------------------------------------------------------------------------

function signatureKey(test) {
    return test.signatureId ? `${test.repo}:${test.signatureId}` : null;
}

function taskLabelFor(test) {
    const key = signatureKey(test);
    if (!key) return NO_SIGNATURE_LABEL;
    return (state.taskLabels && state.taskLabels.get(key)) || NOT_RUNNING_LABEL;
}

function readLabelCache() {
    try {
        return JSON.parse(localStorage.getItem(TASK_LABEL_CACHE)) || {};
    } catch (e) {
        return {};
    }
}

function writeLabelCache(entries) {
    try {
        localStorage.setItem(TASK_LABEL_CACHE, JSON.stringify(entries));
    } catch (e) {
        // Storage full; the labels just won't be cached.
    }
}

// Labels come from the prebuilt task-labels.json (see build-task-labels.js).
// Signatures it doesn't know about are looked up live and cached locally.
function ensureTaskLabels() {
    if (!state.taskLabelsPromise) state.taskLabelsPromise = loadTaskLabels();
    return state.taskLabelsPromise;
}

async function loadTaskLabels() {
    const labels = state.taskLabels || new Map();
    if (!state.taskLabels) {
        setStatus('Loading task labels…');
        try {
            const file = await (await fetch(TASK_LABEL_FILE)).json();
            for (const [key, label] of Object.entries(file.labels)) labels.set(key, label);
            for (const key of file.unresolved || []) labels.set(key, null);
        } catch (e) {
            console.warn(`Couldn't load ${TASK_LABEL_FILE}`, e);
        }
    }
    const cache = readLabelCache();
    for (const [key, label] of Object.entries(cache)) if (!labels.get(key)) labels.set(key, label);

    const missing = new Map();
    for (const test of [...state.bugs.flatMap(bug => bug.tests), ...(state.invalidAlerts || [])]) {
        const key = signatureKey(test);
        if (key && !labels.has(key)) missing.set(key, { repo: test.repo, signatureId: test.signatureId });
    }
    if (missing.size) {
        const found = await fetchTaskLabels([...missing.values()], (message, done, total) => {
            setStatus(`${message} for ${missing.size} new signatures: ${done}/${total}`);
        });
        for (const [key, label] of found) {
            labels.set(key, label);
            cache[key] = label;
        }
        writeLabelCache(cache);
    }
    state.taskLabels = labels;
    setStatus('');
}

function applyAlertTests(bug, tests) {
    if (tests && tests.length) {
        bug.tests = tests;
        bug.testSource = 'treeherder';
    }
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

function fillSelect(select, values) {
    for (const value of values) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = value;
        select.appendChild(option);
    }
}

function countBy(items, keyFn) {
    const counts = new Map();
    for (const item of items) {
        const key = keyFn(item);
        counts.set(key, (counts.get(key) || 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([key]) => key);
}

function setupFilters() {
    fillSelect($('filter-framework'), countBy(state.bugs, b => b.framework));
    fillSelect($('filter-product'), countBy(state.bugs, b => b.product));
    for (const id of ['filter-range', 'filter-framework', 'filter-product', 'filter-group']) {
        $(id).addEventListener('change', async () => {
            state.expanded.clear();
            state.visibleRows = PAGE_SIZE;
            if ($('filter-group').value === 'label') await ensureTaskLabels();
            render();
        });
    }
    let searchTimer = null;
    $('filter-search').addEventListener('input', () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => { state.visibleRows = PAGE_SIZE; render(); }, 200);
    });
    $('show-more').addEventListener('click', () => {
        state.visibleRows += PAGE_SIZE;
        renderTable(state.lastRows);
    });
    $('export-json').addEventListener('click', exportJSON);
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

function serializeBug(bug) {
    return {
        id: bug.id,
        summary: bug.summary,
        status: bug.status,
        resolution: bug.resolution,
        resolution_group: bug.group,
        created: bug.created.toISOString(),
        resolved: bug.resolved ? bug.resolved.toISOString() : null,
        product: bug.product,
        component: bug.component,
        assignee: bug.assignee,
        framework: bug.framework,
        alert_summary_id: bug.alertId,
        comment_table_truncated: bug.truncated,
        tests_source: bug.testSource,
        last_user_comment: state.lastComments.get(bug.id) ?? null,
        tests: bug.tests.map(test => ({
            ...test,
            task_label: state.taskLabels ? taskLabelFor(test) : null,
        })),
    };
}

function serializeGroups(groupBy) {
    return aggregateByTest(state.bugs, groupBy, state.invalidAlerts || [])
        .sort((a, b) => b.total - a.total)
        .map(g => ({
            [{ name: 'test', suite: 'suite', label: 'task_label' }[groupBy]]: g.key,
            suites: [...g.suites].sort(),
            framework: g.framework,
            total_bugs: g.total,
            resolutions: g.counts,
            fix_rate: g.fixRate,
            invalid_alerts: state.invalidAlerts ? g.invalidAlerts.length : null,
            last_regression: g.last ? g.last.toISOString() : null,
            bugs: g.bugs.map(({ bug, platforms }) => ({ id: bug.id, resolution_group: bug.group, platforms })),
        }));
}

// Exports the full unfiltered dataset; the filters only affect the view.
async function exportJSON() {
    await ensureTaskLabels();
    const data = {
        generated_at: new Date().toISOString(),
        source: {
            bug_list: 'https://sql.telemetry.mozilla.org/queries/127896',
            years_back: YEARS_BACK,
            data_start: DATA_START,
        },
        resolution_groups: RESOLUTIONS,
        regression_bugs: state.bugs.map(serializeBug),
        bugs_without_regression_table: state.unparsed.map(serializeBug),
        // From Treeherder alert summaries that are invalid as a whole; null if not loaded yet.
        invalid_alerts: state.invalidAlerts && state.invalidAlerts.map(alert => ({ ...alert, task_label: taskLabelFor(alert) })),
        tests: serializeGroups('name'),
        suites: serializeGroups('suite'),
        task_labels: serializeGroups('label'),
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `perf-regressions-${data.generated_at.slice(0, 10)}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
}

function currentFilters() {
    const range = $('filter-range').value;
    let since;
    if (range.startsWith('since-')) {
        since = new Date(`${range.slice('since-'.length)}-01-01T00:00:00Z`);
    } else {
        since = new Date();
        since.setFullYear(since.getFullYear() - Number(range));
    }
    return {
        since,
        framework: $('filter-framework').value,
        product: $('filter-product').value,
        groupBy: $('filter-group').value,
        search: $('filter-search').value.trim().toLowerCase(),
    };
}

function filterBugs(bugs, filters) {
    return bugs.filter(b =>
        b.created >= filters.since &&
        (!filters.framework || b.framework === filters.framework) &&
        (!filters.product || b.product === filters.product));
}

// Alerts have no bug, so the product filter can't be applied to them.
function filterInvalidAlerts(filters) {
    const since = filters.since.toISOString();
    return (state.invalidAlerts || []).filter(a =>
        a.created >= since &&
        (!filters.framework || a.framework === filters.framework));
}

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------

function groupKey(test, groupBy) {
    return groupBy === 'suite' ? test.suite : groupBy === 'label' ? taskLabelFor(test) : test.name;
}

function newGroup(key) {
    return {
        key,
        suites: new Set(),
        frameworks: new Map(),
        bugs: [],
        invalidAlerts: [],
        counts: Object.fromEntries(RESOLUTIONS.map(r => [r, 0])),
        last: null,
    };
}

// With invalidOnlyGroups, tests that only ever produced invalid alerts get a group too.
function aggregateByTest(bugs, groupBy, invalidAlerts = [], invalidOnlyGroups = true) {
    const groups = new Map();
    for (const bug of bugs) {
        const seen = new Map();
        for (const test of bug.tests) {
            const key = groupKey(test, groupBy);
            if (!seen.has(key)) seen.set(key, { platforms: new Set(), suites: new Set() });
            seen.get(key).platforms.add(test.platform);
            seen.get(key).suites.add(test.suite);
        }
        for (const [key, { platforms, suites }] of seen) {
            if (!groups.has(key)) groups.set(key, newGroup(key));
            const group = groups.get(key);
            for (const suite of suites) group.suites.add(suite);
            group.bugs.push({ bug, platforms: [...platforms].sort() });
            group.counts[bug.group]++;
            group.frameworks.set(bug.framework, (group.frameworks.get(bug.framework) || 0) + 1);
            if (!group.last || bug.created > group.last) group.last = bug.created;
        }
    }
    for (const alert of invalidAlerts) {
        const key = groupKey(alert, groupBy);
        if (!groups.has(key)) {
            if (!invalidOnlyGroups) continue;
            groups.set(key, newGroup(key));
        }
        const group = groups.get(key);
        group.suites.add(alert.suite);
        group.invalidAlerts.push(alert);
    }
    return [...groups.values()].map(group => {
        const total = group.bugs.length;
        const closed = total - group.counts.Open;
        group.total = total;
        const topFramework = [...group.frameworks.entries()].sort((a, b) => b[1] - a[1])[0];
        group.framework = topFramework ? topFramework[0] : group.invalidAlerts[0].framework;
        group.fixRate = closed ? group.counts.Fixed / closed : null;
        group.bugs.sort((a, b) => b.bug.created - a.bug.created);
        return group;
    });
}

function matchesSearch(group, search) {
    if (!search) return true;
    if (group.key.toLowerCase().includes(search)) return true;
    if ([...group.suites].some(suite => suite.toLowerCase().includes(search))) return true;
    return group.bugs.some(({ bug }) => String(bug.id) === search);
}

function median(values) {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function render() {
    const filters = currentFilters();
    let bugs = filterBugs(state.bugs, filters);
    let rows = aggregateByTest(bugs, filters.groupBy, filterInvalidAlerts(filters), !filters.product)
        .filter(g => matchesSearch(g, filters.search));
    if (filters.search) {
        // Scope the tiles and chart to the bugs behind the matching tests.
        const ids = new Set(rows.flatMap(g => g.bugs.map(({ bug }) => bug.id)));
        bugs = bugs.filter(b => ids.has(b.id));
    }
    renderTiles(bugs, rows, filters);
    renderLegend();
    renderChart(bugs, filters);
    state.lastRows = rows;
    renderTable(rows);
}

function renderTiles(bugs, rows, filters) {
    const counts = Object.fromEntries(RESOLUTIONS.map(r => [r, 0]));
    for (const bug of bugs) counts[bug.group]++;
    const closed = bugs.length - counts.Open;
    const daysToFix = bugs
        .filter(b => b.group === 'Fixed' && b.resolved)
        .map(b => (b.resolved - b.created) / 86400000);
    const medianDays = median(daysToFix);
    const truncatedLeft = bugs.filter(b => b.truncated && b.testSource === 'comment').length;
    const invalidAlerts = rows.reduce((sum, g) => sum + g.invalidAlerts.length, 0);
    // Treeherder only keeps recent alerts, so the count can start later than the selected range.
    const oldestAlert = (state.invalidAlerts || []).reduce((min, a) => (a.created < min ? a.created : min), '9');
    const invalidSince = [filters.since.toISOString(), oldestAlert].sort()[1].slice(0, 10);

    const tiles = [
        { label: 'Regression bugs', value: bugs.length.toLocaleString(), sub: `${rows.filter(g => g.total).length.toLocaleString()} ${GROUP_NAMES[filters.groupBy].many}` },
        { label: 'Fixed', value: pct(counts.Fixed, closed), sub: `${counts.Fixed.toLocaleString()} of ${closed.toLocaleString()} resolved` },
        { label: "Won't fix", value: pct(counts["Won't fix"], closed), sub: `${counts["Won't fix"].toLocaleString()} bugs` },
        { label: 'Invalid / duplicate', value: pct(counts.Invalid + counts.Duplicate, closed), sub: `${(counts.Invalid + counts.Duplicate).toLocaleString()} bugs` },
        { label: 'Still open', value: counts.Open.toLocaleString(), sub: pct(counts.Open, bugs.length) + ' of all' },
        { label: 'Median time to fix', value: medianDays === null ? '–' : `${Math.round(medianDays)}d`, sub: 'creation to resolution' },
        state.invalidAlerts
            ? { label: 'Invalid alerts', value: invalidAlerts.toLocaleString(), sub: `in Treeherder since ${invalidSince}` }
            : { label: 'Invalid alerts', value: '–', sub: 'not loaded from Treeherder' },
    ];
    $('tiles').innerHTML = tiles.map(t => `
        <div class="tile">
            <div class="tile-label">${escapeHTML(t.label)}</div>
            <div class="tile-value">${escapeHTML(t.value)}</div>
            <div class="tile-sub">${escapeHTML(t.sub)}</div>
        </div>`).join('') + (truncatedLeft ? `
        <p class="tiles-note">${truncatedLeft} bugs have a truncated comment table and no Treeherder alert summary left, so only the tests listed in the comment are counted.</p>` : '');
}

function renderLegend() {
    $('legend').innerHTML = RESOLUTIONS.map(r => `
        <span class="legend-item"><span class="swatch res-${RES_KEYS[r]}"></span>${escapeHTML(r)}</span>`).join('');
}

function quarterKey(date) {
    return `${date.getUTCFullYear()} Q${Math.floor(date.getUTCMonth() / 3) + 1}`;
}

function quartersBetween(start, end) {
    const keys = [];
    const d = new Date(Date.UTC(start.getUTCFullYear(), Math.floor(start.getUTCMonth() / 3) * 3, 1));
    while (d <= end) {
        keys.push(quarterKey(d));
        d.setUTCMonth(d.getUTCMonth() + 3);
    }
    return keys;
}

// Path for a bar segment with optionally rounded top corners.
function segmentPath(x, y, w, h, roundTop) {
    const r = roundTop ? Math.min(4, w / 2, h) : 0;
    return `M${x},${y + h}V${y + r}` +
        (r ? `Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}` : `H${x + w}`) +
        `V${y + h}Z`;
}

// Pick a 1/2/5 x 10^k tick step giving about four gridlines.
function niceTicks(value) {
    const raw = Math.max(1, value) / 4;
    const magnitude = Math.pow(10, Math.floor(Math.log10(raw)));
    const step = [1, 2, 5, 10].map(m => m * magnitude).find(m => m >= raw);
    const max = Math.ceil(Math.max(1, value) / step) * step;
    const ticks = [];
    for (let v = 0; v <= max; v += step) ticks.push(v);
    return { max, ticks };
}

function renderChart(bugs, filters) {
    const container = $('chart');
    const quarters = quartersBetween(filters.since, new Date());
    const buckets = new Map(quarters.map(q => [q, Object.fromEntries(RESOLUTIONS.map(r => [r, 0]))]));
    for (const bug of bugs) {
        const bucket = buckets.get(quarterKey(bug.created));
        if (bucket) bucket[bug.group]++;
    }
    const totals = quarters.map(q => RESOLUTIONS.reduce((sum, r) => sum + buckets.get(q)[r], 0));
    const { max: yMax, ticks } = niceTicks(Math.max(...totals));

    const width = Math.max(container.clientWidth, 320);
    const height = 280;
    const margin = { top: 12, right: 8, bottom: 28, left: 40 };
    const plotW = width - margin.left - margin.right;
    const plotH = height - margin.top - margin.bottom;
    const band = plotW / quarters.length;
    const barW = Math.max(4, Math.min(48, band * 0.7));
    const y = v => margin.top + plotH - (v / yMax) * plotH;

    const parts = [];
    for (const v of ticks) {
        parts.push(`<line class="grid" x1="${margin.left}" x2="${width - margin.right}" y1="${y(v)}" y2="${y(v)}"/>`);
        parts.push(`<text class="axis-label" x="${margin.left - 6}" y="${y(v) + 4}" text-anchor="end">${v}</text>`);
    }
    const labelEvery = Math.ceil(quarters.length / Math.floor(plotW / 56));
    quarters.forEach((q, i) => {
        const x = margin.left + band * i + (band - barW) / 2;
        let acc = 0;
        const nonZero = RESOLUTIONS.filter(r => buckets.get(q)[r] > 0);
        for (const r of RESOLUTIONS) {
            const n = buckets.get(q)[r];
            if (!n) continue;
            const top = y(acc + n);
            const h = y(acc) - top;
            acc += n;
            const isTop = r === nonZero[nonZero.length - 1];
            // A 2px surface gap separates stacked segments.
            const gap = acc - n > 0 ? 2 : 0;
            if (h - gap > 0) {
                parts.push(`<path class="res-${RES_KEYS[r]}" d="${segmentPath(x, top, barW, h - gap, isTop)}"/>`);
            }
        }
        if (i % labelEvery === 0) {
            parts.push(`<text class="axis-label" x="${x + barW / 2}" y="${height - 8}" text-anchor="middle">${q}</text>`);
        }
        parts.push(`<rect class="hit" data-index="${i}" x="${margin.left + band * i}" y="${margin.top}" width="${band}" height="${plotH}"/>`);
    });
    parts.push(`<line class="baseline" x1="${margin.left}" x2="${width - margin.right}" y1="${y(0)}" y2="${y(0)}"/>`);

    container.innerHTML = `<svg width="${width}" height="${height}" role="img" aria-label="Stacked bar chart of regression bugs per quarter by resolution">${parts.join('')}</svg>`;

    const tooltip = $('tooltip');
    container.querySelectorAll('.hit').forEach(hit => {
        hit.addEventListener('mouseenter', () => {
            const i = Number(hit.dataset.index);
            const bucket = buckets.get(quarters[i]);
            hit.classList.add('active');
            tooltip.innerHTML = `<div class="tooltip-title">${quarters[i]} · ${totals[i]} bugs</div>` +
                RESOLUTIONS.slice().reverse().map(r => `
                    <div class="tooltip-row"><span class="swatch res-${RES_KEYS[r]}"></span>
                    <span>${escapeHTML(r)}</span><span class="tooltip-value">${bucket[r]}</span></div>`).join('');
            tooltip.hidden = false;
        });
        hit.addEventListener('mousemove', event => {
            const panel = container.parentElement.getBoundingClientRect();
            let left = event.clientX - panel.left + 14;
            if (left + tooltip.offsetWidth > panel.width) left -= tooltip.offsetWidth + 28;
            tooltip.style.left = `${left}px`;
            tooltip.style.top = `${event.clientY - panel.top + 14}px`;
        });
        hit.addEventListener('mouseleave', () => {
            hit.classList.remove('active');
            tooltip.hidden = true;
        });
    });
}

const COLUMNS = [
    { key: 'key', label: 'Test', sort: g => g.key.toLowerCase() },
    { key: 'framework', label: 'Framework', sort: g => g.framework },
    { key: 'total', label: 'Bugs', sort: g => g.total, num: true },
    { key: 'bar', label: 'Resolutions' },
    ...RESOLUTIONS.map(r => ({ key: r, label: r, sort: g => g.counts[r], num: true })),
    { key: 'fixRate', label: 'Fix rate', sort: g => g.fixRate ?? -1, num: true, title: 'Fixed / resolved bugs' },
    { key: 'invalidAlerts', label: 'Invalid alerts', sort: g => g.invalidAlerts.length, num: true, title: 'Alerts marked invalid in Treeherder (no bug filed), regressions and improvements. Treeherder only keeps recent alerts.' },
    { key: 'last', label: 'Last regression', sort: g => g.last, num: true },
];

function renderTable(rows) {
    const column = COLUMNS.find(c => c.key === state.sort.key);
    rows.sort((a, b) => {
        const va = column.sort(a);
        const vb = column.sort(b);
        if (va < vb) return -state.sort.dir;
        if (va > vb) return state.sort.dir;
        return b.total - a.total;
    });

    const groupLabel = GROUP_NAMES[$('filter-group').value].one;
    $('table-title').textContent = `Resolutions per ${groupLabel.toLowerCase()} (${rows.length.toLocaleString()})`;
    $('tests-head').innerHTML = `<tr>${COLUMNS.map(c => {
        const label = c.key === 'key' ? groupLabel : c.label;
        const arrow = state.sort.key === c.key ? (state.sort.dir < 0 ? ' ▾' : ' ▴') : '';
        const swatch = RES_KEYS[c.key] ? `<span class="swatch res-${RES_KEYS[c.key]}"></span>` : '';
        return `<th class="${c.num ? 'num' : ''} ${c.sort ? 'sortable' : ''}" data-key="${escapeHTML(c.key)}" ${c.title ? `title="${escapeHTML(c.title)}"` : ''}>${swatch}${escapeHTML(label)}${arrow}</th>`;
    }).join('')}</tr>`;
    $('tests-head').querySelectorAll('th.sortable').forEach(th => {
        th.addEventListener('click', () => {
            const key = th.dataset.key;
            state.sort = state.sort.key === key ? { key, dir: -state.sort.dir } : { key, dir: key === 'key' || key === 'framework' ? 1 : -1 };
            renderTable(rows);
        });
    });

    const visible = rows.slice(0, state.visibleRows);
    $('tests-body').innerHTML = visible.map(g => {
        const expanded = state.expanded.has(g.key);
        const bar = RESOLUTIONS.filter(r => g.counts[r]).map(r =>
            `<span class="res-${RES_KEYS[r]}" style="flex-grow:${g.counts[r]}" title="${escapeHTML(r)}: ${g.counts[r]}"></span>`).join('');
        let html = `<tr class="test-row ${expanded ? 'expanded' : ''}" data-key="${escapeHTML(g.key)}">
            <td class="test-name"><span class="caret">${expanded ? '▾' : '▸'}</span>${escapeHTML(g.key)}</td>
            <td>${escapeHTML(g.framework)}</td>
            <td class="num strong">${g.total}</td>
            <td><div class="res-bar">${bar}</div></td>
            ${RESOLUTIONS.map(r => `<td class="num ${g.counts[r] ? '' : 'zero'}">${g.counts[r]}</td>`).join('')}
            <td class="num">${g.fixRate === null ? '–' : Math.round(g.fixRate * 100) + '%'}</td>
            ${renderInvalidCell(g)}
            <td class="num">${formatDate(g.last)}</td>
        </tr>`;
        if (expanded) html += `<tr class="detail-row"><td colspan="${COLUMNS.length}">${renderBugDetails(g)}</td></tr>`;
        return html;
    }).join('');

    $('tests-body').querySelectorAll('.test-row').forEach(tr => {
        tr.addEventListener('click', () => {
            const key = tr.dataset.key;
            if (state.expanded.has(key)) state.expanded.delete(key);
            else state.expanded.add(key);
            renderTable(rows);
        });
    });
    $('tests-body').querySelectorAll('.fetch-comments').forEach(button => {
        button.addEventListener('click', () => loadGroupComments(button.dataset.key));
    });

    const more = $('show-more');
    more.hidden = rows.length <= state.visibleRows;
    more.textContent = `Show more (${(rows.length - visible.length).toLocaleString()} remaining)`;
}

function renderInvalidCell(group) {
    if (!state.invalidAlerts) return '<td class="num zero">–</td>';
    const total = group.invalidAlerts.length;
    const regressions = group.invalidAlerts.filter(a => a.isRegression).length;
    return `<td class="num ${total ? '' : 'zero'}" title="${regressions} regressions, ${total - regressions} improvements">${total}</td>`;
}

// One link per alert summary, newest first, with its number of invalid alerts for this group.
function renderInvalidAlerts(group) {
    if (!group.invalidAlerts.length) return '';
    const summaries = new Map();
    for (const alert of group.invalidAlerts) {
        if (!summaries.has(alert.summaryId)) summaries.set(alert.summaryId, { id: alert.summaryId, created: alert.created, count: 0 });
        summaries.get(alert.summaryId).count++;
    }
    const links = [...summaries.values()]
        .sort((a, b) => (a.created < b.created ? 1 : -1))
        .map(s => `<span class="invalid-alert">${alertLink(s.id)} <span class="muted">${s.created.slice(0, 10)}${s.count > 1 ? ` · ${s.count} alerts` : ''}</span></span>`);
    return `<div class="invalid-alerts">
        <strong>${group.invalidAlerts.length} invalid alerts in ${summaries.size} alert summaries</strong>
        <span class="hint">Marked invalid in Treeherder, no bug filed.</span>
        <div class="invalid-alert-list">${links.join('')}</div>
    </div>`;
}

const COMMENT_PREVIEW_CHARS = 400;

async function loadGroupComments(key) {
    const group = state.lastRows.find(g => g.key === key);
    if (!group || state.commentsLoading.has(key)) return;
    state.commentsLoading.add(key);
    renderTable(state.lastRows);
    try {
        const comments = await fetchLastUserComments(group.bugs.map(({ bug }) => bug.id));
        for (const [id, comment] of comments) state.lastComments.set(id, comment);
    } catch (e) {
        console.error(e);
        setStatus(`Failed to fetch comments: ${e.message}`, true);
    }
    state.commentsLoading.delete(key);
    renderTable(state.lastRows);
}

function renderLastComment(bug) {
    if (!state.lastComments.has(bug.id)) return '';
    const comment = state.lastComments.get(bug.id);
    if (!comment) return '<span class="muted">No comments from people</span>';
    const text = comment.text.trim();
    const preview = text.length > COMMENT_PREVIEW_CHARS ? `${text.slice(0, COMMENT_PREVIEW_CHARS)}…` : text;
    const link = `https://bugzilla.mozilla.org/show_bug.cgi?id=${bug.id}#c${comment.count}`;
    return `<div class="comment-meta"><a href="${link}" target="_blank">comment ${comment.count}</a> · ${escapeHTML(comment.creator)} · ${formatDate(new Date(comment.time))}</div>
        <div class="comment-text">${escapeHTML(preview)}</div>`;
}

function renderBugDetails(group) {
    if (!group.bugs.length) return renderInvalidAlerts(group);
    const loading = state.commentsLoading.has(group.key);
    const showComments = group.bugs.some(({ bug }) => state.lastComments.has(bug.id));
    const buttonText = loading ? 'Fetching comments…' : showComments ? 'Refresh last comments' : 'Fetch last comments';
    return `<div class="detail-actions">
        <button class="fetch-comments" data-key="${escapeHTML(group.key)}" ${loading ? 'disabled' : ''}>${buttonText}</button>
        <span class="hint">Latest comment from a person on each of these ${group.bugs.length} bugs (bots and comment 0 are skipped).</span>
    </div>
    <table class="bugs-table">
        <thead><tr><th>Bug</th><th>Summary</th><th>Resolution</th><th>Filed</th><th>Resolved</th><th>Alert</th><th>Platforms</th><th>Product :: Component</th>${showComments ? '<th>Last user comment</th>' : ''}</tr></thead>
        <tbody>${group.bugs.map(({ bug, platforms }) => `
            <tr>
                <td>${bugLink(bug.id)}</td>
                <td class="summary">${escapeHTML(bug.summary)}</td>
                <td><span class="pill"><span class="swatch res-${RES_KEYS[bug.group]}"></span>${escapeHTML(bug.resolution || bug.status)}</span></td>
                <td class="num">${formatDate(bug.created)}</td>
                <td class="num">${formatDate(bug.resolved)}</td>
                <td>${bug.alertId ? alertLink(bug.alertId) : ''}${bug.truncated && bug.testSource === 'comment' ? ' <span class="muted" title="Comment table was truncated and the alert summary is no longer available">(partial)</span>' : ''}</td>
                <td class="platforms">${escapeHTML(platforms.join(', '))}</td>
                <td>${escapeHTML(bug.product)} :: ${escapeHTML(bug.component)}</td>
                ${showComments ? `<td class="last-comment">${renderLastComment(bug)}</td>` : ''}
            </tr>`).join('')}
        </tbody>
    </table>${renderInvalidAlerts(group)}`;
}

function renderUnparsed() {
    $('unparsed-summary').textContent = `Bugs without a regression table (${state.unparsed.length.toLocaleString()})`;
    $('unparsed-list').innerHTML = state.unparsed
        .sort((a, b) => b.created - a.created)
        .map(b => `<li>${bugLink(b.id)} <span class="muted">${formatDate(b.created)} · ${escapeHTML(b.resolution || b.status)}</span> ${escapeHTML(b.summary)}</li>`)
        .join('');
}

// ---------------------------------------------------------------------------
// Dark mode
// ---------------------------------------------------------------------------

function setupDarkMode() {
    const toggle = $('dark-mode-toggle');
    const update = () => {
        const isDark = document.documentElement.classList.contains('dark');
        toggle.innerHTML = isDark ? '&#9788; Light Mode' : '&#9790; Dark Mode';
    };
    update();
    toggle.addEventListener('click', () => {
        const nowDark = document.documentElement.classList.toggle('dark');
        localStorage.setItem('darkMode', nowDark);
        update();
    });
}

setupDarkMode();
let resizeTimer = null;
window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if (state.bugs.length) render(); }, 200);
});
load().catch(error => {
    console.error(error);
    setStatus(`Failed to load data: ${error.message}`, true);
});
