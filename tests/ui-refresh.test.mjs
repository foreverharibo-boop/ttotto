import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';
const source = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
// Run the production UI boundary with deterministic DOM and expensive-work spies.
const start = source.indexOf('let uiVisibilityObserver = null;');
const end = source.indexOf('\nfunction populateProfiles()', start);
function runtime() {
    const nodes = new Map();
    const node = id => {
        if (!nodes.has(id)) nodes.set(id, { hidden: false, value: '', dataset: {}, textContent: '' });
        return nodes.get(id);
    };
    node('ttotto-panel-settings').hidden = true;
    node('ttotto-prompt-preview').hidden = true;
    let visible = false, callback;
    const calls = { analysis: 0, patterns: 0, bans: 0, preview: 0, tokens: 0 };
    const settings = { enabled: true, windowSize: 20 };
    const context = { chat: [] };
    const env = { uiReady: true, popupOpen: false, analysisCache: null,
        EMPTY_ANALYSIS: { patterns: [], prompt: '' }, smartRunning: false,
        document: { getElementById: node, querySelector: () => ({ getClientRects: () => visible ? [{}] : [] }) },
        ResizeObserver: class { constructor(fn) { callback = fn; } observe() {} },
        getSettings: () => settings, getChatState: () => ({ enabled: true }), getContext: () => context,
        analyzeCurrentChat: () => { calls.analysis++; return { patterns: [{ label: 'current' }], prompt: 'rules' }; },
        renderPatterns: () => { calls.patterns++; }, renderBanManager: () => { calls.bans++; },
        buildCompleteGenerationInjection: () => { calls.preview++; return 'prompt'; },
        updatePromptMetrics: () => { calls.tokens++; }, readJevKey: () => '',
        renderResponseGuardReport() {}, renderPromptPlacements() {}, renderPromptOrder() {},
        renderRepetitionExclusions() {}, isEchoPreventionEnabled: () => false,
        updateBanWarning() {}, updateSmartStatus() {},
    };
    vm.createContext(env);
    const reportStart = source.indexOf('function renderResponseGuardReport(');
    const reportEnd = source.indexOf('\nfunction setPendingGuardReport', reportStart);
    vm.runInContext(source.slice(start, end) + source.slice(reportStart, reportEnd) + '\nglobalThis.api={updateUi,observeUiVisibility,renderResponseGuardReport};', env);
    return { ...env.api, calls, settings, node, show(value) { visible = value; }, resize() { callback(); } };
}

test('closed drawer skips analysis, DOM lists and token work', () => {
    const r = runtime(); r.updateUi();
    assert.deepEqual(r.calls, { analysis: 0, patterns: 0, bans: 0, preview: 0, tokens: 0 });
});

test('patterns tab only builds the prompt after the preview is expanded', () => {
    const r = runtime(); r.show(true); r.updateUi();
    assert.equal(r.calls.patterns, 1); assert.equal(r.calls.bans, 0);
    assert.equal(r.calls.preview, 0); assert.equal(r.calls.tokens, 0);
    r.node('ttotto-prompt-preview').hidden = false; r.updateUi();
    assert.equal(r.calls.preview, 1); assert.equal(r.calls.tokens, 1);
});

test('opening the settings drawer refreshes current values without pattern analysis', () => {
    const r = runtime();
    r.node('ttotto-panel-patterns').hidden = true;
    r.node('ttotto-panel-settings').hidden = false;
    r.observeUiVisibility(); r.settings.windowSize = 77;
    r.resize(); assert.equal(r.calls.bans, 0);
    r.show(true); r.resize();
    assert.equal(r.node('ttotto-window-size').value, '77');
    assert.equal(r.calls.bans, 1); assert.equal(r.calls.analysis, 0);
    r.resize(); assert.equal(r.calls.bans, 1, 'layout changes within an open drawer do not trigger a render loop');
    r.show(false); r.resize(); r.settings.windowSize = 33;
    r.show(true); r.resize();
    assert.equal(r.node('ttotto-window-size').value, '33');
    assert.equal(r.calls.bans, 2); assert.equal(r.calls.patterns, 0);
});


test('background response-review status stays stored without repainting the hidden panel', () => {
    const r = runtime(); const status = r.node('ttotto-response-guard-status');
    status.textContent = 'unchanged';
    r.renderResponseGuardReport({ stage: 'complete', attempt: 1 });
    assert.equal(status.textContent, 'unchanged');
    r.show(true); r.node('ttotto-panel-patterns').hidden = true;
    r.renderResponseGuardReport({ stage: 'complete', attempt: 1 });
    assert.equal(status.textContent, 'unchanged');
    r.node('ttotto-panel-patterns').hidden = false;
    r.renderResponseGuardReport({ stage: 'complete', attempt: 1 });
    assert.match(status.textContent, /complete/);
});
