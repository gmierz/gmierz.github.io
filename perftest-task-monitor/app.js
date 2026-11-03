const REDASH_URL = 'https://sql.telemetry.mozilla.org/api/queries/130849/results.json?api_key=pz0NWFME3uCr12u7FrKIz2rYG2MZS40UPqzoCUaa';
const REFRESH_MS = 5 * 60 * 1000;
// Warn when the query result is older than this, since the page can't make redash re-run it.
const STALE_MS = 30 * 60 * 1000;
const PAGE_SIZE = 200;

const TREEHERDER = 'https://treeherder.mozilla.org';
const TASKCLUSTER = 'https://firefox-ci-tc.services.mozilla.com';

const STATE_ORDER = { running: 0, pending: 1, completed: 2 };
const FAILED_RESULTS = new Set(['busted', 'testfailed', 'exception']);

// Filter key -> task field. Values persist in the URL query string.
const FILTERS = {
    state: 'state',
    result: 'result',
    repository: 'repository',
    tier: 'tier',
    group: 'job_group',
    platform: 'machine_platform',
};

const COLUMNS = [
    { key: 'status', label: 'Status', sort: t => [STATE_ORDER[t.state] ?? 9, t.result] },
    { key: 'job_type', label: 'Job type', sort: t => t.job_type },
    { key: 'repository', label: 'Repo', sort: t => t.repository },
    { key: 'machine_platform', label: 'Platform', sort: t => t.machine_platform },
    { key: 'tier', label: 'Tier', sort: t => t.tier, num: true },
    { key: 'machine_name', label: 'Machine', sort: t => t.machine_name },
    { key: 'submit', label: 'Submitted', sort: t => t.submit, num: true },
    { key: 'wait', label: 'Wait', sort: t => t.wait, num: true, title: 'Time from submission to start (or until now if still pending)' },
    { key: 'duration', label: 'Run time', sort: t => t.duration, num: true, title: 'Time from start to end (or until now if still running)' },
    { key: 'revision', label: 'Revision', sort: t => t.revision },
    { key: 'links', label: 'Links' },
];

const state = {
    tasks: [],
    retrievedAt: null,
    sortKey: 'status',
    sortDir: 1,
    limit: PAGE_SIZE,
    nextRefresh: 0,
    loading: false,
};

const $ = id => document.getElementById(id);

function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, c => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[c]);
}

function parseTime(value) {
    if (!value) return null;
    const ms = Date.parse(value);
    // Unset times come back as the epoch.
    return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function formatDuration(ms) {
    if (ms == null) return '';
    const totalMin = Math.max(0, Math.round(ms / 60000));
    if (totalMin < 60) return `${totalMin}m`;
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    if (h < 24) return `${h}h ${String(m).padStart(2, '0')}m`;
    return `${Math.floor(h / 24)}d ${h % 24}h`;
}

function formatTime(ms) {
    if (ms == null) return '';
    return new Date(ms).toLocaleString(undefined, {
        month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    });
}

function formatAgo(ms) {
    const elapsed = Date.now() - ms;
    return elapsed < 60000 ? 'just now' : `${formatDuration(elapsed)} ago`;
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

function normalize(row) {
    const submit = parseTime(row.submit_time);
    const start = parseTime(row.start_time);
    const end = parseTime(row.end_time);
    return {
        ...row,
        submit,
        start,
        end,
        status: row.state === 'completed' ? row.result : row.state,
        searchText: [
            row.job_type, row.job_symbol, row.machine_name, row.revision,
            row.task_id, row.job_group, row.machine_platform,
        ].join(' ').toLowerCase(),
    };
}

// Wait and run time depend on "now" for live tasks, so recompute them on every render.
function updateTimings(now) {
    for (const t of state.tasks) {
        t.wait = t.submit == null ? null : (t.start ?? now) - t.submit;
        if (t.start == null) t.duration = null;
        else t.duration = (t.state === 'completed' ? (t.end ?? now) : now) - t.start;
    }
}

async function load() {
    if (state.loading) return;
    state.loading = true;
    $('refresh-now').disabled = true;
    try {
        const response = await fetch(REDASH_URL, { cache: 'no-store' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const json = await response.json();
        const result = json.query_result;
        state.tasks = result.data.rows.map(normalize);
        state.retrievedAt = parseTime(result.retrieved_at);
        setStatus(null);
        populateFilters();
        render();
        ['refresh-bar', 'tiles', 'filters', 'content'].forEach(id => { $(id).hidden = false; });
    } catch (error) {
        console.error(error);
        const keep = state.tasks.length ? ' Showing the previous results.' : '';
        setStatus(`Failed to load tasks: ${error.message}.${keep}`, true);
    } finally {
        state.loading = false;
        $('refresh-now').disabled = false;
        state.nextRefresh = Date.now() + REFRESH_MS;
    }
}

function setStatus(message, isError = false) {
    const el = $('status');
    el.hidden = !message;
    el.textContent = message || '';
    el.classList.toggle('error', isError);
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

function readUrlFilters() {
    const params = new URLSearchParams(location.search);
    const values = {};
    for (const key of [...Object.keys(FILTERS), 'q', 'sort', 'dir']) {
        if (params.has(key)) values[key] = params.get(key);
    }
    return values;
}

function writeUrlFilters() {
    const params = new URLSearchParams();
    for (const key of Object.keys(FILTERS)) {
        const value = $(`filter-${key}`).value;
        if (value) params.set(key, value);
    }
    const q = $('filter-search').value.trim();
    if (q) params.set('q', q);
    if (state.sortKey !== 'status') params.set('sort', state.sortKey);
    if (state.sortDir !== 1) params.set('dir', 'desc');
    const qs = params.toString();
    history.replaceState(null, '', qs ? `?${qs}` : location.pathname);
}

// Rebuild the dropdowns from the current data, keeping each selection even if
// it has no tasks right now (e.g. nothing pending at the moment).
function populateFilters() {
    for (const [key, field] of Object.entries(FILTERS)) {
        const select = $(`filter-${key}`);
        const current = select.value || select.dataset.initial || '';
        delete select.dataset.initial;
        const counts = new Map();
        for (const t of state.tasks) {
            const value = String(t[field]);
            counts.set(value, (counts.get(value) || 0) + 1);
        }
        if (current && !counts.has(current)) counts.set(current, 0);
        const values = [...counts.keys()].sort((a, b) => {
            if (key === 'state') return (STATE_ORDER[a] ?? 9) - (STATE_ORDER[b] ?? 9);
            if (key === 'tier') return Number(a) - Number(b);
            return a.localeCompare(b);
        });
        select.innerHTML = '<option value="">All</option>' + values.map(v =>
            `<option value="${escapeHtml(v)}">${escapeHtml(v)} (${counts.get(v)})</option>`
        ).join('');
        select.value = current;
    }
}

function filteredTasks() {
    const selected = Object.entries(FILTERS)
        .map(([key, field]) => [field, $(`filter-${key}`).value])
        .filter(([, value]) => value);
    const terms = $('filter-search').value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return state.tasks.filter(t =>
        selected.every(([field, value]) => String(t[field]) === value) &&
        terms.every(term => t.searchText.includes(term))
    );
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function compareValues(a, b) {
    if (Array.isArray(a)) {
        for (let i = 0; i < a.length; i++) {
            const c = compareValues(a[i], b[i]);
            if (c) return c;
        }
        return 0;
    }
    // Missing values always sort last.
    if (a == null) return b == null ? 0 : 1;
    if (b == null) return -1;
    if (typeof a === 'number') return a - b;
    return String(a).localeCompare(String(b));
}

function sortTasks(tasks) {
    const column = COLUMNS.find(c => c.key === state.sortKey) || COLUMNS[0];
    return tasks.slice().sort((a, b) => {
        const va = column.sort(a);
        const vb = column.sort(b);
        if (va == null || vb == null) {
            const missing = compareValues(va, vb);
            if (missing) return missing;
        } else {
            const c = compareValues(va, vb) * state.sortDir;
            if (c) return c;
        }
        // Tie-break: longest-running/waiting first, then newest submission.
        return compareValues(a.start, b.start) || compareValues(b.submit, a.submit);
    });
}

function renderTiles(now) {
    const counts = { pending: 0, running: 0, completed: 0, failed: 0 };
    let longestWait = null;
    let longestRun = null;
    for (const t of state.tasks) {
        counts[t.state] = (counts[t.state] || 0) + 1;
        if (t.state === 'completed' && FAILED_RESULTS.has(t.result)) counts.failed++;
        if (t.state === 'pending' && (!longestWait || t.wait > longestWait.wait)) longestWait = t;
        if (t.state === 'running' && (!longestRun || t.duration > longestRun.duration)) longestRun = t;
    }
    const tile = (label, value, sub, filter) => `
        <button class="tile" ${filter ? `data-filter='${escapeHtml(JSON.stringify(filter))}'` : 'disabled'}>
            <div class="tile-label">${label}</div>
            <div class="tile-value">${value}</div>
            <div class="tile-sub">${sub}</div>
        </button>`;
    const pct = n => counts.completed ? `${((n / counts.completed) * 100).toFixed(1)}% of completed` : '';
    $('tiles').innerHTML = [
        tile('Running', counts.running.toLocaleString(), 'tasks on a worker now', { state: 'running' }),
        tile('Pending', counts.pending.toLocaleString(), 'waiting for a worker', { state: 'pending' }),
        tile('Completed', counts.completed.toLocaleString(), 'in the query window', { state: 'completed' }),
        tile('Failed', counts.failed.toLocaleString(), `busted, testfailed, exception &middot; ${pct(counts.failed)}`, null),
        tile('Longest pending', longestWait ? formatDuration(longestWait.wait) : '&ndash;',
            longestWait ? escapeHtml(longestWait.machine_platform) : 'nothing pending', null),
        tile('Longest running', longestRun ? formatDuration(longestRun.duration) : '&ndash;',
            longestRun ? escapeHtml(longestRun.job_symbol) + ' on ' + escapeHtml(longestRun.machine_platform) : 'nothing running', null),
    ].join('');
}

function renderHead() {
    $('tasks-head').innerHTML = '<tr>' + COLUMNS.map(c => {
        if (!c.sort) return `<th>${c.label}</th>`;
        const arrow = c.key === state.sortKey ? (state.sortDir === 1 ? ' &#9650;' : ' &#9660;') : '';
        const title = c.title ? ` title="${escapeHtml(c.title)}"` : '';
        return `<th class="sortable${c.num ? ' num' : ''}" data-key="${c.key}"${title}>${c.label}${arrow}</th>`;
    }).join('') + '</tr>';
}

function treeherderJobUrl(t) {
    const params = new URLSearchParams({
        repo: t.repository,
        revision: t.revision,
        selectedTaskRun: `${t.task_id}.${t.retry_id}`,
    });
    return `${TREEHERDER}/jobs?${params}`;
}

function treeherderPushUrl(t) {
    return `${TREEHERDER}/jobs?${new URLSearchParams({ repo: t.repository, revision: t.revision })}`;
}

function taskclusterUrl(t) {
    const id = encodeURIComponent(t.task_id);
    return t.state === 'pending' ? `${TASKCLUSTER}/tasks/${id}` : `${TASKCLUSTER}/tasks/${id}/runs/${t.retry_id}`;
}

function renderRow(t) {
    const retry = t.retry_id > 0 ? ` <span class="muted" title="Retry ${t.retry_id}">r${t.retry_id}</span>` : '';
    const live = t.state !== 'completed';
    return `<tr>
        <td><span class="pill status-${escapeHtml(t.status)}"><span class="dot"></span>${escapeHtml(t.status)}</span></td>
        <td class="job-type">
            <div>${escapeHtml(t.job_type)}${retry}</div>
            <div class="muted">${escapeHtml(t.job_symbol)} &middot; ${escapeHtml(t.job_group)}</div>
        </td>
        <td>${escapeHtml(t.repository)}</td>
        <td class="platform">${escapeHtml(t.machine_platform)}</td>
        <td class="num">${escapeHtml(t.tier)}</td>
        <td class="machine">${escapeHtml(t.machine_name === 'unknown' ? '' : t.machine_name)}</td>
        <td class="num" title="${t.submit ? escapeHtml(new Date(t.submit).toISOString()) : ''}">${formatTime(t.submit)}</td>
        <td class="num${t.state === 'pending' ? ' live' : ''}">${formatDuration(t.wait)}</td>
        <td class="num${live && t.start ? ' live' : ''}">${formatDuration(t.duration)}</td>
        <td class="mono"><a href="${treeherderPushUrl(t)}" target="_blank" title="${escapeHtml(t.revision)}">${escapeHtml(String(t.revision).slice(0, 12))}</a></td>
        <td><div class="links">
            <a href="${treeherderJobUrl(t)}" target="_blank">Treeherder</a>
            <a href="${taskclusterUrl(t)}" target="_blank" class="mono" title="Open in Firefox CI">${escapeHtml(t.task_id)}</a>
        </div></td>
    </tr>`;
}

function render() {
    const now = Date.now();
    updateTimings(now);
    renderTiles(now);
    renderHead();
    renderRetrieved();

    const tasks = sortTasks(filteredTasks());
    const shown = tasks.slice(0, state.limit);
    $('table-title').textContent = tasks.length === state.tasks.length
        ? `Tasks (${tasks.length.toLocaleString()})`
        : `Tasks (${tasks.length.toLocaleString()} of ${state.tasks.length.toLocaleString()})`;
    $('tasks-body').innerHTML = shown.length
        ? shown.map(renderRow).join('')
        : `<tr><td colspan="${COLUMNS.length}" class="muted empty">No tasks match these filters.</td></tr>`;
    const more = $('show-more');
    more.hidden = tasks.length <= shown.length;
    more.textContent = `Show more (${(tasks.length - shown.length).toLocaleString()} remaining)`;
}

function renderRetrieved() {
    const el = $('retrieved');
    if (!state.retrievedAt) {
        el.textContent = '';
        return;
    }
    const stale = Date.now() - state.retrievedAt > STALE_MS;
    el.classList.toggle('stale', stale);
    el.textContent = `Query last ran ${formatAgo(state.retrievedAt)} (${formatTime(state.retrievedAt)})` +
        (stale ? ', so this data may be out of date' : '');
}

function tickCountdown() {
    if (!state.nextRefresh) return;
    const remaining = state.nextRefresh - Date.now();
    if (remaining <= 0) {
        $('countdown').textContent = 'Refreshing…';
        load();
        return;
    }
    const s = Math.ceil(remaining / 1000);
    $('countdown').textContent = `Next refresh in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

function onFilterChange() {
    state.limit = PAGE_SIZE;
    writeUrlFilters();
    render();
}

function setupEvents() {
    for (const key of Object.keys(FILTERS)) {
        $(`filter-${key}`).addEventListener('change', onFilterChange);
    }
    let searchTimer = null;
    $('filter-search').addEventListener('input', () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(onFilterChange, 150);
    });
    $('clear-filters').addEventListener('click', () => {
        for (const key of Object.keys(FILTERS)) $(`filter-${key}`).value = '';
        $('filter-search').value = '';
        onFilterChange();
    });
    $('tiles').addEventListener('click', event => {
        const tile = event.target.closest('.tile[data-filter]');
        if (!tile) return;
        for (const key of Object.keys(FILTERS)) $(`filter-${key}`).value = '';
        for (const [key, value] of Object.entries(JSON.parse(tile.dataset.filter))) {
            $(`filter-${key}`).value = value;
        }
        onFilterChange();
    });
    $('tasks-head').addEventListener('click', event => {
        const th = event.target.closest('th.sortable');
        if (!th) return;
        const key = th.dataset.key;
        if (key === state.sortKey) {
            state.sortDir = -state.sortDir;
        } else {
            state.sortKey = key;
            const column = COLUMNS.find(c => c.key === key);
            // Numbers (times, durations) read best largest-first.
            state.sortDir = column.num && key !== 'tier' ? -1 : 1;
        }
        writeUrlFilters();
        render();
    });
    $('show-more').addEventListener('click', () => {
        state.limit += PAGE_SIZE;
        render();
    });
    $('refresh-now').addEventListener('click', () => {
        $('countdown').textContent = 'Refreshing…';
        load();
    });
}

function applyUrlFilters() {
    const values = readUrlFilters();
    for (const key of Object.keys(FILTERS)) {
        // Options don't exist until the data loads, so stash the value for populateFilters().
        if (values[key]) $(`filter-${key}`).dataset.initial = values[key];
    }
    if (values.q) $('filter-search').value = values.q;
    if (values.sort && COLUMNS.some(c => c.key === values.sort && c.sort)) state.sortKey = values.sort;
    if (values.dir === 'desc') state.sortDir = -1;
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
applyUrlFilters();
setupEvents();
load();
setInterval(tickCountdown, 1000);
// Keep live wait/run times current between data refreshes.
setInterval(() => { if (state.tasks.length) render(); }, 60 * 1000);
