#!/usr/bin/env node
// Builds task-labels.json: a map of perf signature ("repo:signature_id") to
// the Taskcluster task label that runs it, for every signature referenced by
// the regression bugs and invalid alerts the dashboard shows.
//
// A signature's label comes from its most recent job, and Treeherder expires
// jobs after a few months, so signatures that stopped running before then
// can't be labelled. Existing entries are kept on each run and only new or
// unresolved signatures are looked up. Re-run periodically so signatures get
// labelled before they stop running:
//
//   node build-task-labels.js

const fs = require('fs');
const path = require('path');
const {
    fetchBugList, fetchDescriptions, parseDescription, fetchAlertSummaryTests,
    fetchInvalidAlerts, fetchTaskLabels, runPool,
} = require('./parse.js');

const OUTPUT = path.join(__dirname, 'task-labels.json');

function progress(message, done, total) {
    process.stderr.write(`\r${message}: ${done}/${total}   `);
    if (done === total) process.stderr.write('\n');
}

async function main() {
    const previous = fs.existsSync(OUTPUT) ? JSON.parse(fs.readFileSync(OUTPUT, 'utf8')) : { labels: {} };
    const labels = new Map(Object.entries(previous.labels));

    const rows = await fetchBugList();
    const descriptions = await fetchDescriptions(rows.map(r => r.id), (d, t) => progress('Bug descriptions', d, t));
    const bugs = rows.map(row => ({ row, parsed: parseDescription(descriptions.get(row.id)) }))
        .filter(b => b.parsed.tests.length);

    // Truncated comment tables: the full test list (and its signatures) comes from Treeherder.
    const truncated = bugs.filter(b => b.parsed.truncated && b.parsed.alertId);
    let done = 0;
    await runPool(truncated, 6, async bug => {
        try {
            const tests = await fetchAlertSummaryTests(bug.parsed.alertId);
            if (tests && tests.length) bug.parsed.tests = tests;
        } catch (e) {
            // Keep the comment's tests.
        }
        progress('Truncated alert summaries', ++done, truncated.length);
    });

    const invalidAlerts = await fetchInvalidAlerts((d, t) => progress('Invalid alert summaries', d, t));

    const signatures = new Map();
    for (const test of [...bugs.flatMap(bug => bug.parsed.tests), ...invalidAlerts]) {
        if (test.signatureId) signatures.set(`${test.repo}:${test.signatureId}`, { repo: test.repo, signatureId: test.signatureId });
    }
    const missing = [...signatures].filter(([key]) => !labels.get(key)).map(([, s]) => s);
    console.error(`${signatures.size} signatures, ${missing.length} without a label`);

    const found = await fetchTaskLabels(missing, progress);
    for (const [key, label] of found) if (label) labels.set(key, label);

    const resolved = {};
    const unresolved = [];
    for (const key of [...signatures.keys()].sort()) {
        if (labels.get(key)) resolved[key] = labels.get(key);
        else unresolved.push(key);
    }
    // Keep labels from earlier runs even if no current bug references them.
    for (const [key, label] of labels) if (label && !(key in resolved)) resolved[key] = label;

    fs.writeFileSync(OUTPUT, JSON.stringify({
        generated_at: new Date().toISOString(),
        labels: resolved,
        unresolved,
    }));
    console.error(`Wrote ${OUTPUT}: ${Object.keys(resolved).length} labelled, ${unresolved.length} unresolved`);
}

main().catch(error => {
    console.error(error);
    process.exit(1);
});
