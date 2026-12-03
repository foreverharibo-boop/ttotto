import {
    buildEchoPreventionInjection,
    buildInjection,
    detectPatterns,
    extractEchoPhrases,
    fingerprintMessages,
    mergePatterns,
    normalizeSmartPattern,
    splitDialogueAndNarration,
    stripNonProse,
} from './detector.js?v=1.13.35';
import {
    buildCharacterAiPromptInjection,
    buildMetagamingPromptInjection,
    normalizeImportantPromptSettings,
} from './important-prompts.js';
import { hasHookOwner, markHookOwner } from './hook-chain.js';
import { findHistoryEnd } from './history-position.js';
import { JEV_KEY_STORAGE, NANOGPT_JEV_KEY_STORAGE, JEV_URL, NANOGPT_JEV_URL, jevKeyStorage, requestJev } from './jev-client.js?v=1.13.34';
import { GuardError, runResponseGuard, responseGuardSkipReason } from './response-guard.js?v=1.13.30';
import {
    REPETITION_FORMATS, MAX_CUSTOM_EXCLUSIONS, MAX_DELIMITER_LENGTH,
    normalizeRepetitionExclusions, repetitionExclusionKey, repetitionScopeInstruction,
} from './repetition-exclusions.js?v=1.13.30';

const FETCH_HOOK_OWNER = Symbol('ttotto.fetch');
const PROMPT_CAPTURE_OWNER = Symbol('ttotto.preparePrompt');
const RESPONSE_GUARD_REQUEST = Symbol('ttotto.guard.request');

const MODULE_NAME = 'ttotto';
const EXTENSION_PATH = 'third-party/ttotto';
const PROMPT_KEY = 'ttotto_anti_repetition';
const LEGACY_METAGAMING_PROMPT_KEY = 'ttotto_weave_metagaming';
const LEGACY_CHARACTER_AI_PROMPT_KEY = 'ttotto_weave_character_ai';
const LEGACY_IMPORTANT_PROMPT_KEY = 'ttotto_important_prompts';
const CHAT_STATE_KEY = 'ttotto';
const LOG_PREFIX = '[🌀또또]';
const EXTENSION_VERSION = '1.13.36';
const BAN_OFFENSE_VERSION = 3;
const MAX_OFFENSE_EVIDENCE = 1000;
const ALLOWED_GENERATION_TYPES = new Set(['normal', 'regenerate', 'swipe', 'continue']);
// Keep the experimental Jev echo code and saved preference for future use,
// but do not run a hidden feature, including for existing enabled settings.
const JEV_ECHO_REVIEW_AVAILABLE = false;
// SillyTavern's stable setExtensionPrompt values: IN_CHAT = 1, SYSTEM = 0.
// Using getContext() plus these primitive values avoids a fragile direct import from script.js.
const PROMPT_POSITION_IN_CHAT = 1;
const PROMPT_ROLE_SYSTEM = 0;
const IMPORTANT_PROMPT_DEPTH = 4;
const PROMPT_POSITION_DEPTH_ZERO = 'depth_0';
const PRESET_BEFORE_PREFIX = 'preset_before_';
const PRESET_AFTER_PREFIX = 'preset_after_';
const PROMPT_ORDER_KEYS = Object.freeze(['ban', 'echo', 'weave']);
const PROMPT_ORDER_LABELS = Object.freeze({
    ban: '또또 금지어',
    echo: '또또 에코 방지',
    weave: 'WEAVE 두 프롬프트',
});

const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    allChatsEnabled: true,
    windowSize: 20,
    sensitivity: 'normal',
    narrationEnabled: true,
    dialogueEnabled: true,
    echoPreventionEnabled: true,
    echoPreventionStrong: false,
    banPreventionStrong: false,
    banPreserveLength: false,
    banPromptMimo: false,
    echoPromptMimo: false,
    responseGuardEnabled: false,
    jevProvider: 'typesafe',
    responseGuardBan: true,
    responseGuardEcho: true,
    responseGuardMaxRewrites: 2,
    responseGuardMinConfidence: 0.7,
    metagamingPromptEnabled: false,
    characterAiPromptEnabled: false,
    promptOrder: PROMPT_ORDER_KEYS,
    banPromptPosition: PROMPT_POSITION_DEPTH_ZERO,
    echoPromptPosition: PROMPT_POSITION_DEPTH_ZERO,
    weavePromptPosition: PROMPT_POSITION_DEPTH_ZERO,
    smartAnalysis: false,
    smartInterval: 3,
    smartProfileId: '',
    dragBanMenuEnabled: true, // AI 답변 드래그 시 표현/구조 빠른 등록 메뉴 표시
    dragAiProfile: '', // 드래그 금지 보조 AI가 사용할 연결 프로필. '' = 현재 연결 사용, 그 외 = 연결 프로필 id (실제 온/오프는 dragStructureAi가 결정)
    dragStructureAi: true, // 드래그 금지 보조 AI(구조 지시문 생성 + 번역문 원문 역추적) 사용 여부 — 끄면 두 기능 모두 즉시 수동/로컬 폴백으로 전환
    smartMaxTokens: 20000, // 상한일 뿐 실제 소모와 무관 — 추론 토큰 포함해도 넉넉하고, 웬만한 백엔드 상한보다 낮아 거부되지 않음
    maxInjectedPatterns: 6,
    sourceMode: 'original',
    characterUuids: {},
    characterAllowances: {},
    characterBans: {},
    globalBanIds: {},
    characterHistory: {},
    crossChatMemoryEnabled: false,
    excludeAllTaggedBlocks: true,
    excludedTags: '',
    excludedClasses: '',
    repetitionExclusions: { formats: [], custom: [] },
});
const EMPTY_ANALYSIS = Object.freeze({
    fingerprint: '', messageFingerprint: '', messages: [], localPatterns: [], smartPatterns: [],
    permanentPatterns: [], patterns: [], prompt: '',
});

let analysisCache = null;
let uiReady = false;
let analysisTimer = null;
let smartTimer = null;
let sourceMutationTimer = null;
let pendingSourceMutationPayload = null;
let smartRunning = false;
let smartAbortController = null;
let smartRevision = 0;
let smartForcePending = false;
let forceSmartOnNextAnalysis = false;
let runtimeActive = true;
let eventsRegistered = false;
let popupOpen = false;
let popupEscapeHandlerAttached = false;
let settingsHomeParent = null;
let promptMetricRequestId = 0;
let pendingPresetPromptGroups = [];
let observedGenerationType = 'normal';
let skipCurrentGeneration = false;
let presetPromptApi = null;
let mainGenerationActive = false;
let quietGenerationCandidateActive = false;
let generationChatSnapshot = [];
const preparedPresetContents = new Map();
const confirmedMainRequests = new Set();
const confirmedMainPayloads = new Set();
const MAIN_REQUEST_MARKER = '__ttotto_main_request';
let mainRequestToken = '';
const registeredEventHandlers = [];
const pendingBanRenderKeys = new Set();
const activeResponseGuards = new Set();

function getContext() {
    return SillyTavern.getContext();
}

function getEventTypes(context = getContext()) {
    return context.eventTypes ?? context.event_types ?? {};
}

function getOaiSettings(context = getContext()) {
    return presetPromptApi?.oai_settings
        ?? context?.oaiSettings
        ?? context?.oai_settings
        ?? globalThis.oai_settings
        ?? globalThis.window?.oai_settings
        ?? null;
}

async function loadPresetPromptApi() {
    if (presetPromptApi) {
        installPresetPromptCapture(presetPromptApi?.promptManager);
        return presetPromptApi;
    }
    try {
        presetPromptApi = await import('../../../openai.js');
        installPresetPromptCapture(presetPromptApi?.promptManager);
    } catch (error) {
        console.debug(`${LOG_PREFIX} 프리셋 모듈 직접 로드 생략`, error);
    }
    return presetPromptApi;
}

// Observe ST's already-expanded prompts, without changing its preset/settings.
// This includes nontrivial macros and character-specific main/jailbreak overrides.
export function installPresetPromptCapture(manager) {
    if (!manager || typeof manager.preparePrompt !== 'function'
        || hasHookOwner(manager.preparePrompt, PROMPT_CAPTURE_OWNER)) return;
    const original = manager.preparePrompt;
    const wrapped = function (...args) {
        const result = original.apply(this, args);
        if (runtimeActive && (mainGenerationActive || quietGenerationCandidateActive) && result?.identifier
            && typeof result.content === 'string') {
            const key = String(result.identifier);
            const variants = preparedPresetContents.get(key) ?? new Set();
            variants.add(result.content);
            // Keep only a small generation-scoped set; never retain chat history.
            if (variants.size > 8) variants.delete(variants.values().next().value);
            preparedPresetContents.set(key, variants);
        }
        return result;
    };
    Object.defineProperty(wrapped, '__ttottoCapture', { value: true });
    markHookOwner(wrapped, original, PROMPT_CAPTURE_OWNER);
    manager.preparePrompt = wrapped;
}

export function getPresetPrompts(context = getContext()) {
    const oai = getOaiSettings(context);
    if (!oai || !Array.isArray(oai.prompts)) return [];
    const characters = Array.isArray(context?.characters) ? context.characters : [];
    const activeCharacter = characters[Number(context?.characterId)];
    const candidateIds = [
        activeCharacter?.avatar,
        activeCharacter?.name,
        context?.characterId,
        100001,
    ].filter((value) => value !== undefined && value !== null && value !== '');
    const orders = Array.isArray(oai.prompt_order) ? oai.prompt_order : [];
    const selectedOrder = candidateIds
        .map((candidate) => orders.find((entry) => String(entry?.character_id) === String(candidate)))
        .find(Boolean)
        ?? orders[0];
    const orderList = Array.isArray(selectedOrder?.order) ? selectedOrder.order : [];

    return orderList.map((entry) => {
        const prompt = oai.prompts.find((candidate) => candidate?.identifier === entry?.identifier);
        if (!prompt || prompt.marker) return null;
        return {
            identifier: String(prompt.identifier),
            name: String(prompt.name || prompt.identifier),
            content: String(prompt.content || ''),
            role: prompt.role || 'system',
            enabledInPreset: entry.enabled !== false,
        };
    }).filter(Boolean);
}

function substitutePromptMacros(value, names = {}) {
    return String(value ?? '')
        .replace(/\{\{char\}\}/gi, String(names.charName ?? ''))
        .replace(/\{\{user\}\}/gi, String(names.userName ?? ''));
}

export function buildPresetPromptAnchor(rawContent, names = {}) {
    const source = String(rawContent ?? '');
    if (!source.trim()) return '';
    const withoutComments = source.replace(/\{\{\/\/[^}]*\}\}/g, '');
    const clean = substitutePromptMacros(withoutComments, names).trim();
    if (clean && !clean.includes('{{') && clean.length <= 80) return clean;
    const lines = source.split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length >= 4 && !line.startsWith('{{//'));
    const longest = lines
        .map((line) => substitutePromptMacros(line, names))
        .filter((line) => !line.includes('{{'))
        .sort((left, right) => right.length - left.length)[0] ?? '';
    if (longest.length <= 60) return longest;
    const start = Math.max(0, Math.floor(longest.length / 2) - 25);
    return longest.slice(start, start + 50);
}

export function insertPresetRelativeGroups(messages, groups, presetPrompts, names = {}, { checkOnly = false } = {}) {
    if (!Array.isArray(messages)) return { inserted: [], missing: [] };
    const combined = new Map();
    for (const group of Array.isArray(groups) ? groups : []) {
        const position = normalizePromptPosition(group?.position);
        const content = String(group?.content ?? '').trim();
        if (position === PROMPT_POSITION_DEPTH_ZERO || !content) continue;
        const current = combined.get(position);
        if (current) {
            current.keys.push(String(group.key ?? ''));
            current.contents.push(content);
        } else {
            combined.set(position, { keys: [String(group.key ?? '')], contents: [content] });
        }
    }

    const inserted = [];
    const missing = [];
    for (const [position, bundle] of combined) {
        const isAfter = position.startsWith(PRESET_AFTER_PREFIX);
        const identifier = position.slice((isAfter ? PRESET_AFTER_PREFIX : PRESET_BEFORE_PREFIX).length);
        const prompt = (Array.isArray(presetPrompts) ? presetPrompts : [])
            .find((candidate) => String(candidate?.identifier) === identifier);
        const rendered = [...(preparedPresetContents.get(identifier) ?? [])].reverse();
        const raw = substitutePromptMacros(String(prompt?.content ?? '')
            .replace(/\{\{\/\/[^}]*\}\}/g, ''), names).trim();
        if (raw && !raw.includes('{{')) rendered.push(raw);
        const target = prompt && prompt.enabledInPreset !== false
            ? findPresetContentSpan(messages, rendered, prompt.role || 'system') : null;
        if (!target) {
            missing.push({ position, identifier, keys: bundle.keys,
                reason: !prompt ? 'preset_entry_missing' : prompt.enabledInPreset === false ? 'preset_disabled'
                    : !rendered.length ? 'unresolved_or_empty_prompt' : 'content_missing_or_ambiguous' });
            continue;
        }
        if (checkOnly) continue;
        // Presets can be squashed into one system message. Split at the target
        // prompt's actual boundary, not at the end of the entire merged message.
        const insertAt = insertAtPresetSpan(messages, target, isAfter, bundle.contents.join('\n\n'));
        inserted.push({ position, identifier, keys: bundle.keys, index: insertAt });
    }
    return { inserted, missing };
}

function normalizePromptWhitespace(value) {
    return String(value ?? '').replace(/\s+/gu, ' ').trim();
}

function findTextSpan(text, needle) {
    const exact = text.indexOf(needle);
    if (exact >= 0) return text.indexOf(needle, exact + 1) < 0
        ? { start: exact, end: exact + needle.length } : { ambiguous: true };
    // Preserve raw offsets while allowing ST's newline/whitespace normalization.
    let normalized = '';
    const starts = [], ends = [];
    for (let index = 0; index < text.length; index++) {
        const char = text[index];
        if (/\s/u.test(char)) {
            if (normalized.endsWith(' ')) ends[ends.length - 1] = index + 1;
            else { normalized += ' '; starts.push(index); ends.push(index + 1); }
        } else { normalized += char; starts.push(index); ends.push(index + 1); }
    }
    const target = normalizePromptWhitespace(needle);
    if (!target) return null;
    const offset = normalized.indexOf(target);
    if (offset < 0) return null;
    if (normalized.indexOf(target, offset + 1) >= 0) return { ambiguous: true };
    return { start: starts[offset], end: ends[offset + target.length - 1] };
}

function findPresetContentSpan(messages, candidates, role) {
    for (const candidate of [...new Set(candidates.map((value) => String(value).trim()).filter(Boolean))]) {
        const matches = [];
        messages.forEach((message, index) => {
            if (message?.role !== role && !(role === 'system' && message?.role === 'developer')) return;
            const parts = typeof message.content === 'string'
                ? [{ text: message.content }] : Array.isArray(message.content) ? message.content : [];
            parts.forEach((part, partIndex) => {
                if (typeof part?.text !== 'string') return;
                const span = findTextSpan(part.text, candidate);
                if (span?.ambiguous) matches.push(null, null);
                else if (span) matches.push({ index, partIndex, ...span });
            });
        });
        if (matches.length === 1) return matches[0];
    }
    return null;
}

function insertAtPresetSpan(messages, span, isAfter, content) {
    const original = messages[span.index];
    const offset = isAfter ? span.end : span.start;
    let before, after;
    if (typeof original.content === 'string') {
        before = original.content.slice(0, offset);
        after = original.content.slice(offset);
    } else {
        const part = original.content[span.partIndex];
        const left = part.text.slice(0, offset), right = part.text.slice(offset);
        before = [...original.content.slice(0, span.partIndex), ...(left ? [{ ...part, text: left }] : [])];
        after = [...(right ? [{ ...part, text: right }] : []), ...original.content.slice(span.partIndex + 1)];
    }
    const hasContent = (value) => typeof value === 'string' ? Boolean(value.trim()) : value.length > 0;
    const replacements = [];
    if (hasContent(before)) replacements.push({ ...original, content: before });
    const index = span.index + replacements.length;
    replacements.push({ role: 'system', content });
    if (hasContent(after)) replacements.push({ ...original, content: after });
    messages.splice(span.index, 1, ...replacements);
    return index;
}

function injectionGroupMarkers(group) {
    if (group?.key === 'ban') return ['<ttotto_anti_repetition>'];
    if (group?.key === 'echo') return ['<ttotto_anti_echo>'];
    if (group?.key === 'weave') {
        return ['<ANTI_METAGAMING>', '<CHARACTER_KNOWLEDGE_AND_CONTEXT>']
            .filter((marker) => String(group?.content ?? '').includes(marker));
    }
    return [];
}

function injectionGroupAlreadyPresent(messages, group) {
    const content = String(group?.content ?? '').trim();
    if (!content) return true;
    const combined = (Array.isArray(messages) ? messages : [])
        .filter((message) => message?.role === 'system' || message?.role === 'developer')
        .map(requestMessageText)
        .join('\n');
    if (combined.includes(content)) return true;
    // Only our namespaced ban/echo blocks identify equivalent old forms.
    // Generic WEAVE tags in someone else's prompt do not prove our full text.
    const markers = group?.key === 'weave' ? [] : injectionGroupMarkers(group);
    return markers.length > 0 && markers.every((marker) => combined.includes(marker)
        && combined.includes(marker.replace('<', '</')));
}

export function appendGenerationGroups(messages, groups, historyPlacement = null) {
    if (!Array.isArray(messages)) return [];
    const missingGroups = (Array.isArray(groups) ? groups : [])
        .filter((group) => String(group?.content ?? '').trim())
        .filter((group) => !injectionGroupAlreadyPresent(messages, group));
    if (!missingGroups.length) return [];
    const index = historyPlacement ? findHistoryEnd(messages, historyPlacement.chat, historyPlacement.names, historyPlacement.snapshot) : null;
    if (historyPlacement && index === null) {
        console.warn(`${LOG_PREFIX} depth 0 히스토리 경계 미확인 — 기존 내용은 보존하고 마지막에 보충합니다.`);
    }
    messages.splice(index ?? messages.length, 0, {
        role: 'system',
        content: missingGroups.map((group) => String(group.content).trim()).join('\n\n'),
    });
    return missingGroups.map((group) => String(group.key ?? ''));
}

export function normalizePromptOrder(order) {
    const normalized = [];
    for (const value of Array.isArray(order) ? order : []) {
        const key = String(value ?? '');
        // 구버전의 분리된 두 WEAVE 항목은 먼저 등장한 자리에 한 묶음으로 합친다.
        if (key === 'metagaming' || key === 'characterAi') {
            if (!normalized.includes('weave')) normalized.push('weave');
            continue;
        }
        if (PROMPT_ORDER_KEYS.includes(key) && !normalized.includes(key)) normalized.push(key);
    }
    for (const key of PROMPT_ORDER_KEYS) {
        if (!normalized.includes(key)) normalized.push(key);
    }
    return normalized;
}

export function normalizePromptPosition(value) {
    const position = String(value ?? '');
    if (position === PROMPT_POSITION_DEPTH_ZERO) return position;
    if (position.startsWith(PRESET_BEFORE_PREFIX) && position.length > PRESET_BEFORE_PREFIX.length) return position;
    if (position.startsWith(PRESET_AFTER_PREFIX) && position.length > PRESET_AFTER_PREFIX.length) return position;
    return PROMPT_POSITION_DEPTH_ZERO;
}

function getSettings() {
    const context = getContext();
    const current = context.extensionSettings[MODULE_NAME];
    context.extensionSettings[MODULE_NAME] = {
        ...structuredClone(DEFAULT_SETTINGS),
        ...(current && typeof current === 'object' ? current : {}),
    };
    const settings = context.extensionSettings[MODULE_NAME];
    // One explicit global preference replaces the old per-chat switch.
    // A new key defaults ON without reviving stale legacy master OFF values.
    settings.allChatsEnabled = settings.allChatsEnabled !== false;
    settings.enabled = settings.allChatsEnabled;
    settings.sourceMode = 'original';
    settings.characterUuids = settings.characterUuids && typeof settings.characterUuids === 'object'
        ? settings.characterUuids
        : {};
    settings.characterAllowances = settings.characterAllowances && typeof settings.characterAllowances === 'object'
        ? settings.characterAllowances
        : {};
    settings.characterBans = settings.characterBans && typeof settings.characterBans === 'object'
        ? settings.characterBans
        : {};
    settings.globalBans = Array.isArray(settings.globalBans)
        ? settings.globalBans.filter((term) => typeof term === 'string' && term.trim())
        : [];
    settings.globalBanIds = settings.globalBanIds && typeof settings.globalBanIds === 'object'
        ? settings.globalBanIds
        : {};
    let globalBanIdsChanged = false;
    const activeGlobalBanKeys = new Set(settings.globalBans.map(normalizedBanTermKey).filter(Boolean));
    for (const key of Object.keys(settings.globalBanIds)) {
        if (activeGlobalBanKeys.has(key)) continue;
        delete settings.globalBanIds[key];
        globalBanIdsChanged = true;
    }
    for (const term of settings.globalBans) {
        const key = normalizedBanTermKey(term);
        if (!key || settings.globalBanIds[key]) continue;
        settings.globalBanIds[key] = newBanRegistrationId('global', key);
        globalBanIdsChanged = true;
    }
    let duplicateCharacterBansRemoved = false;
    for (const [uuid, rawBans] of Object.entries(settings.characterBans)) {
        if (!Array.isArray(rawBans)) continue;
        const kept = [];
        for (const ban of rawBans) {
            const duplicatesGlobal = ban?.type === 'term'
                && activeGlobalBanKeys.has(normalizedBanTermKey(ban.term));
            if (!duplicatesGlobal) {
                kept.push(ban);
                continue;
            }
            duplicateCharacterBansRemoved = true;
            resetOffense(ban.term, uuid, String(ban.id ?? ''));
        }
        if (kept.length !== rawBans.length) settings.characterBans[uuid] = kept;
    }
    if ((globalBanIdsChanged || duplicateCharacterBansRemoved) && typeof context.saveSettingsDebounced === 'function') {
        context.saveSettingsDebounced();
    }
    settings.globalStructureBans = Array.isArray(settings.globalStructureBans)
        ? settings.globalStructureBans.filter((ban) => ban && typeof ban === 'object' && String(ban.instruction ?? '').trim())
        : [];
    settings.characterHistory = settings.characterHistory && typeof settings.characterHistory === 'object'
        ? settings.characterHistory
        : {};
    settings.excludedTags = String(settings.excludedTags ?? '');
    settings.excludedClasses = String(settings.excludedClasses ?? '');
    settings.repetitionExclusions = normalizeRepetitionExclusions(settings.repetitionExclusions);
    if (current?.repetitionExclusionDefaultsVersion !== 2) {
        // Remove the previous untouched default once; preserve customized lists.
        const config = settings.repetitionExclusions;
        if (config.formats.length === 1 && config.formats[0] === 'codeBlock' && !config.custom.length) config.formats = [];
        settings.repetitionExclusionDefaultsVersion = 2;
        context.saveSettingsDebounced?.();
    }
    settings.echoPreventionStrong = Boolean(settings.echoPreventionStrong);
    settings.banPreventionStrong = Boolean(settings.banPreventionStrong);
    settings.banPreserveLength = Boolean(settings.banPreserveLength);
    settings.banPromptMimo = Boolean(settings.banPromptMimo);
    settings.echoPromptMimo = Boolean(settings.echoPromptMimo);
    settings.jevProvider = settings.jevProvider === 'nanogpt' ? 'nanogpt' : 'typesafe';
    if (settings.jevProfileId) settings.responseGuardEnabled = false;
    delete settings.jevProfileId;
    settings.responseGuardEnabled = Boolean(settings.responseGuardEnabled);
    settings.responseGuardBan = settings.responseGuardBan !== false;
    settings.responseGuardEcho = settings.responseGuardEcho !== false;
    const rewrites = Number(settings.responseGuardMaxRewrites);
    settings.responseGuardMaxRewrites = Number.isInteger(rewrites) ? Math.max(0, Math.min(3, rewrites)) : 2;
    const confidence = Number(settings.responseGuardMinConfidence);
    settings.responseGuardMinConfidence = Number.isFinite(confidence) ? Math.max(0.5, Math.min(0.95, confidence)) : 0.7;
    normalizeImportantPromptSettings(settings);
    settings.promptOrder = normalizePromptOrder(settings.promptOrder);
    settings.banPromptPosition = normalizePromptPosition(settings.banPromptPosition);
    settings.echoPromptPosition = normalizePromptPosition(settings.echoPromptPosition);
    settings.weavePromptPosition = normalizePromptPosition(settings.weavePromptPosition);
    settings.dragBanMenuEnabled = settings.dragBanMenuEnabled !== false;
    // 마이그레이션: 구버전 900(잘림) 또는 1000000(백엔드 거부) → 65536
    const smartTokens = Number(settings.smartMaxTokens);
    if (!(smartTokens >= 2000 && smartTokens <= 65536)) settings.smartMaxTokens = 20000;
    // 마이그레이션: 구버전 dragAiProfile === 'off'(드롭다운 자체 온오프)는 폐지됨.
    // 온오프는 이제 dragStructureAi 체크박스 하나로만 결정하므로, 예전에 'off'를 골랐던 사용자의 의도(끄기)를
    // dragStructureAi=false로 옮겨주고 드롭다운은 '현재 연결 사용'으로 되돌린다.
    if (String(settings.dragAiProfile ?? '') === 'off') {
        settings.dragAiProfile = '';
        settings.dragStructureAi = false;
    }
    settings.excludeAllTaggedBlocks = settings.excludeAllTaggedBlocks !== false;
    return settings;
}

function saveSettings() {
    getContext().saveSettingsDebounced();
}

function createDefaultChatState() {
    return {
        version: 5,
        enabled: true,
        skipNextGeneration: false,
        lastBanHits: [],
        banOffenseVersion: BAN_OFFENSE_VERSION,
        banOffenses: {},
        ignoredKeys: [],
        ignoredPatterns: [],
        smart: {
            fingerprint: '',
            messageKeys: [],
            patterns: [],
            lastAssistantCount: 0,
            lastAssistantTotal: 0,
            lastRunAt: 0,
            error: '',
            stale: false,
        },
    };
}

function getChatState(create = true) {
    const context = getContext();
    if (!context.chatId && !context.groupId && context.characterId === undefined) return null;
    const metadata = context.chatMetadata;
    if (!metadata || typeof metadata !== 'object') return null;
    if (!metadata[CHAT_STATE_KEY] && create) metadata[CHAT_STATE_KEY] = createDefaultChatState();
    const state = metadata[CHAT_STATE_KEY];
    if (!state || typeof state !== 'object') return null;
    state.version = 5;
    // Compatibility for existing guards: derive activation from the global
    // preference, never from an old chat-specific OFF value.
    state.enabled = context.extensionSettings?.[MODULE_NAME]?.allChatsEnabled !== false;
    state.skipNextGeneration = Boolean(state.skipNextGeneration);
    state.lastBanHits = Array.isArray(state.lastBanHits) ? state.lastBanHits.slice(0, 20) : [];
    const savedOffenseVersion = Number(state.banOffenseVersion ?? 0);
    if (savedOffenseVersion < BAN_OFFENSE_VERSION) {
        // v1.8.8 and earlier counts cannot be trusted: old releases scanned raw
        // hidden/tagged text, and v1.8.8 still depended on the user's analysis
        // exclusion setting. Start the evidence-backed counter cleanly once.
        state.banOffenses = {};
        state.lastBanHits = [];
        delete state.banOffenseMessageKeys;
        delete state.banOffenseLastKey;
        state.banOffenseVersion = BAN_OFFENSE_VERSION;
        saveChatState();
    } else {
        state.banOffenseVersion = BAN_OFFENSE_VERSION;
        state.banOffenses = state.banOffenses && typeof state.banOffenses === 'object' ? state.banOffenses : {};
        delete state.banOffenseMessageKeys;
        delete state.banOffenseLastKey;
        for (const [key, rawEntry] of Object.entries(state.banOffenses)) {
            const entry = rawEntry && typeof rawEntry === 'object' ? rawEntry : {};
            entry.evidence = Array.isArray(entry.evidence)
                ? entry.evidence.filter((item) => item && typeof item === 'object' && item.messageKey).slice(-MAX_OFFENSE_EVIDENCE)
                : [];
            entry.count = entry.evidence.length;
            if (!entry.count) delete state.banOffenses[key];
            else state.banOffenses[key] = entry;
        }
    }
    state.ignoredKeys = Array.isArray(state.ignoredKeys) ? state.ignoredKeys : [];
    state.ignoredPatterns = Array.isArray(state.ignoredPatterns) ? state.ignoredPatterns : [];
    state.smart = {
        ...createDefaultChatState().smart,
        ...(state.smart && typeof state.smart === 'object' ? state.smart : {}),
    };
    state.smart.patterns = Array.isArray(state.smart.patterns) ? state.smart.patterns : [];
    state.smart.messageKeys = Array.isArray(state.smart.messageKeys) ? state.smart.messageKeys : [];
    for (const [index, rawPattern] of state.smart.patterns.entries()) {
        const pattern = normalizeSmartPattern(rawPattern, index);
        if (!pattern || !state.ignoredKeys.includes(pattern.key)) continue;
        if (!state.ignoredPatterns.some((ignored) => ignored?.key === pattern.key)) {
            state.ignoredPatterns.push(ignoredDescriptor(pattern));
        }
    }
    state.ignoredPatterns = state.ignoredPatterns.slice(-200);
    return state;
}

function saveChatState() {
    const context = getContext();
    if (typeof context.saveMetadataDebounced === 'function') {
        context.saveMetadataDebounced();
    } else if (typeof context.saveMetadata === 'function') {
        void context.saveMetadata();
    }
}

function saveCapturedOriginal() {
    const context = getContext();
    try {
        if (typeof context.saveChatConditional === 'function') void context.saveChatConditional();
        else if (typeof context.saveChat === 'function') void context.saveChat();
    } catch (error) {
        console.debug(`${LOG_PREFIX} 원문 메타데이터 저장을 건너뜁니다.`, error);
    }
}

function resolveEventMessage(payload) {
    const context = getContext();
    const chat = Array.isArray(context.chat) ? context.chat : [];
    if (payload && typeof payload === 'object') {
        if (typeof payload.mes === 'string') return payload;
        if (payload.message && typeof payload.message.mes === 'string') return payload.message;
        for (const key of ['messageId', 'message_id', 'mesId', 'mes_id', 'index']) {
            const candidate = Number(payload[key]);
            if (Number.isInteger(candidate) && candidate >= 0 && chat[candidate]) return chat[candidate];
        }
    }
    const index = Number(payload);
    return Number.isInteger(index) && index >= 0 ? chat[index] ?? null : null;
}

function captureOriginalFromEvent(payload, { overwrite = false } = {}) {
    const message = resolveEventMessage(payload);
    const changed = preserveOriginalMessageText(message, { overwrite });
    if (changed) saveCapturedOriginal();
    return { message, changed };
}

function normalizedBanTermKey(term) {
    return cleanBanTerm(term).normalize('NFKC').toLocaleLowerCase();
}

function newBanRegistrationId(scope, term) {
    return `${scope}-${stableLocalId(`${term}|${Date.now()}|${Math.random()}`)}`;
}

function globalBanIdFor(term, create = true) {
    const key = normalizedBanTermKey(term);
    if (!key) return '';
    const settings = getSettings();
    if (!settings.globalBanIds[key] && create) {
        settings.globalBanIds[key] = newBanRegistrationId('global', key);
        saveSettings();
    }
    return String(settings.globalBanIds[key] ?? '');
}

function offenseKeyFor(term, characterUuid, banId = '') {
    const scope = characterUuid || 'global';
    return `${scope}|${banId || normalizedBanTermKey(term)}`;
}

function offenseCountFor(term, characterUuid, banId = '') {
    const state = getChatState(false);
    const entry = state?.banOffenses?.[offenseKeyFor(term, characterUuid, banId)];
    return Array.isArray(entry?.evidence) ? entry.evidence.length : 0;
}

function offenseRecordFor(term, characterUuid, banId = '') {
    const state = getChatState(false);
    return state?.banOffenses?.[offenseKeyFor(term, characterUuid, banId)] ?? null;
}

function resetOffense(term, characterUuid, banId = '') {
    const state = getChatState(false);
    if (!state) return;
    delete state.banOffenses[offenseKeyFor(term, characterUuid, banId)];
    state.lastBanHits = state.lastBanHits.filter((hit) => (
        offenseKeyFor(hit.term, hit.characterUuid, hit.banId) !== offenseKeyFor(term, characterUuid, banId)
    ));
    saveChatState();
}

function resetAllOffenses() {
    const state = getChatState(false);
    if (!state) return;
    state.banOffenses = {};
    state.lastBanHits = [];
    saveChatState();
}

function escapeRegularExpression(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function containsExactBanTerm(text, rawTerm) {
    const term = cleanBanTerm(rawTerm);
    if (!term) return false;
    const normalizedText = String(text ?? '').normalize('NFKC');
    const pieces = term.normalize('NFKC').split(/\s+/).map(escapeRegularExpression);
    const expression = pieces.join('\\s+');
    const startsWithWord = /^[\p{L}\p{N}_]/u.test(term);
    const endsWithWord = /[\p{L}\p{N}_]$/u.test(term);
    const endsWithHangul = /[가-힣]$/u.test(term);
    const prefix = startsWithWord ? '(^|[^\\p{L}\\p{N}_])' : '';
    // Recognize limited noun extensions, plurals and particle combinations.
    // Arbitrary Hangul is NOT a suffix: 사내방송/사내교육 are separate words.
    // Keep both word boundaries and Latin matching unchanged.
    const nounExtension = '(?:놈|새끼|녀석|자식|년|님|분|투성이)?(?:들)?';
    const particle = '(?:이라고|이라는|이라도|이라며|이라면|이라서|이어서|이란|이라든지|처럼|에게서|한테서|께서|에서|에게|한테|으로서|으로써|로서|로써|으로|부터|까지|보다|하고|이나|이며|이고|이다|이야|이네|이군|인듯|인양|인|이랑|은|는|이|가|을|를|의|에|께|로|와|과|도|만|조차|마저|랑|야|아|나|라|든지|든|밖에|뿐)?';
    const extraParticles = '(?:은|는|도|만|조차|마저|부터|까지|이나|나|로|으로|의|밖에|뿐){0,3}';
    const suffix = endsWithHangul
        ? `${nounExtension}${particle}${extraParticles}(?=$|[^\\p{L}\\p{N}_])`
        : endsWithWord ? '(?=$|[^\\p{L}\\p{N}_])' : '';
    return new RegExp(`${prefix}(?:${expression})${suffix}`, 'iu').test(normalizedText);
}

export function stripBanCounterText(text) {
    // The offense counter deliberately ignores the user's repetition-analysis
    // exclusions. A hidden/tagged block must never create a flame, even when
    // the user chose to analyze some tagged prose for repetition elsewhere.
    return stripNonProse(text, { excludeAllTaggedBlocks: true }, { clip: false, preserveCode: true })
        .normalize('NFKC')
        // Markdown underline markers are not part of the banned word itself.
        .replace(/(?<!_)__(?!_)(\S(?:[\s\S]*?\S)?)__(?!_)/g, ' $1 ')
        .trim();
}

function banMessageBaseKey(message, identity) {
    const context = getContext();
    const chat = Array.isArray(context.chat) ? context.chat : [];
    const index = chat.indexOf(message);
    const stableId = message?.extra?.message_id
        ?? message?.extra?.id
        ?? message?.send_date
        ?? message?.gen_started
        ?? (index >= 0 ? `index:${index}` : 'detached');
    return stableLocalId([
        getChatIdentity(context),
        identity?.uuid ?? '',
        stableId,
    ].join('|'));
}

function banRenderedMessageKey(message) {
    const identity = resolveCharacterIdentity(message);
    return `${banMessageBaseKey(message, identity)}|swipe:${Number(message?.swipe_id) || 0}`;
}

function offenseSnippet(text, term) {
    const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (!clean) return '';
    const folded = clean.toLocaleLowerCase();
    const needle = cleanBanTerm(term).toLocaleLowerCase();
    const found = folded.indexOf(needle);
    const center = found >= 0 ? found : 0;
    const start = Math.max(0, center - 55);
    const end = Math.min(clean.length, center + Math.max(needle.length, 12) + 70);
    return `${start ? '…' : ''}${clean.slice(start, end).trim()}${end < clean.length ? '…' : ''}`;
}

function normalizeOffenseEntry(entry, hit) {
    const normalized = entry && typeof entry === 'object' ? entry : {};
    normalized.term = hit.term;
    normalized.characterUuid = hit.characterUuid;
    normalized.banId = hit.banId;
    normalized.evidence = Array.isArray(normalized.evidence) ? normalized.evidence : [];
    return normalized;
}

function updateBanHitsForMessage(message) {
    const state = getChatState(false);
    if (!state) return;
    if (!message || message.is_user || message.is_system) {
        return;
    }
    const identity = resolveCharacterIdentity(message);
    const settings = getSettings();
    const text = stripBanCounterText(messageText(message));
    const messageBaseKey = banMessageBaseKey(message, identity);
    const swipeId = Number(message?.swipe_id) || 0;
    const messageKey = `${messageBaseKey}|swipe:${swipeId}`;
    const chatIndex = Array.isArray(getContext().chat) ? getContext().chat.indexOf(message) : -1;

    // Re-render, edit and swipe events all replace the evidence for this one
    // message. They never increment a free-floating number.
    for (const [key, rawEntry] of Object.entries(state.banOffenses)) {
        const entry = rawEntry && typeof rawEntry === 'object' ? rawEntry : {};
        const evidence = Array.isArray(entry.evidence) ? entry.evidence : [];
        entry.evidence = evidence.filter((item) => item?.messageBaseKey !== messageBaseKey);
        entry.count = entry.evidence.length;
        if (!entry.count) delete state.banOffenses[key];
        else state.banOffenses[key] = entry;
    }

    const characterHits = getCharacterBans(identity?.uuid, false)
        .filter((ban) => ban.type === 'term' && cleanBanTerm(ban.term))
        .filter((ban) => containsExactBanTerm(text, ban.term))
        .map((ban) => ({ term: cleanBanTerm(ban.term), characterUuid: identity.uuid, banId: String(ban.id ?? '') }));
    const globalHits = settings.globalBans
        .map((term) => cleanBanTerm(term))
        .filter((term) => term && containsExactBanTerm(text, term))
        .map((term) => ({ term, characterUuid: '', banId: globalBanIdFor(term) }));
    state.lastBanHits = [...globalHits, ...characterHits].slice(0, 20);

    for (const hit of state.lastBanHits) {
        const key = offenseKeyFor(hit.term, hit.characterUuid, hit.banId);
        const entry = normalizeOffenseEntry(state.banOffenses[key], hit);
        entry.evidence.push({
            messageKey,
            messageBaseKey,
            chatIndex: chatIndex >= 0 ? chatIndex : null,
            swipeId,
            snippet: offenseSnippet(text, hit.term),
            recordedAt: Date.now(),
        });
        entry.evidence = entry.evidence.slice(-MAX_OFFENSE_EVIDENCE);
        entry.count = entry.evidence.length;
        entry.lastAt = entry.evidence.at(-1)?.recordedAt ?? Date.now();
        state.banOffenses[key] = entry;
    }
    invalidateAnalysis();
    saveChatState();
}

function reconcileOffenseEvidence() {
    const state = getChatState(false);
    if (!state) return;
    const chat = Array.isArray(getContext().chat) ? getContext().chat : [];
    const liveMessages = new Map();
    for (const message of chat) {
        if (!message || message.is_user || message.is_system) continue;
        const identity = resolveCharacterIdentity(message);
        liveMessages.set(banMessageBaseKey(message, identity), { message, identity });
    }

    for (const [key, rawEntry] of Object.entries(state.banOffenses)) {
        const entry = rawEntry && typeof rawEntry === 'object' ? rawEntry : {};
        const term = cleanBanTerm(entry.term);
        entry.evidence = (Array.isArray(entry.evidence) ? entry.evidence : []).filter((item) => {
            const live = liveMessages.get(item?.messageBaseKey);
            if (!live || !term) return false;
            if ((Number(live.message?.swipe_id) || 0) !== Number(item.swipeId ?? 0)) return false;
            return containsExactBanTerm(stripBanCounterText(messageText(live.message)), term);
        }).map((item) => {
            const live = liveMessages.get(item.messageBaseKey);
            const chatIndex = chat.indexOf(live.message);
            return { ...item, chatIndex: chatIndex >= 0 ? chatIndex : null };
        });
        entry.count = entry.evidence.length;
        if (!entry.count) delete state.banOffenses[key];
        else state.banOffenses[key] = entry;
    }
    state.lastBanHits = state.lastBanHits.filter((hit) => (
        state.banOffenses[offenseKeyFor(hit.term, hit.characterUuid, hit.banId)]
    ));
    invalidateAnalysis();
    saveChatState();
}

function getChatIdentity(context = getContext()) {
    if (context.groupId !== undefined && context.groupId !== null && context.groupId !== '') {
        return `group:${context.groupId}:chat:${context.chatId ?? ''}`;
    }
    return `character:${context.characterId ?? ''}:chat:${context.chatId ?? ''}`;
}

function readNestedString(value, path) {
    let current = value;
    for (const key of path) {
        if (!current || typeof current !== 'object') return '';
        current = current[key];
    }
    return typeof current === 'string' ? current.trim() : '';
}

function activeSwipeMetadata(message) {
    const swipeId = Number(message?.swipe_id);
    if (!Number.isInteger(swipeId) || !Array.isArray(message?.swipe_info)) return null;
    return message.swipe_info[swipeId] ?? null;
}

export function findStoredOriginal(message) {
    const activeSwipeId = Number(message?.swipe_id) || 0;
    const swipeMetadata = activeSwipeMetadata(message);
    const storedSwipeId = Number(message?.extra?.ttotto_source_swipe_id);
    const messageSourceMatchesSwipe = !Number.isInteger(storedSwipeId) || storedSwipeId === activeSwipeId;
    const featherRecord = message?.extra?.feather_translations?.[String(activeSwipeId)];
    // Prefer immutable pre-translation snapshots. Some translators replace
    // message.mes or the active swipe instead of using extra.display_text.
    const preservedSources = [
        readNestedString(swipeMetadata, ['extra', 'ttotto_source_text']),
        messageSourceMatchesSwipe ? readNestedString(message, ['extra', 'ttotto_source_text']) : '',
        typeof featherRecord?.source === 'string' ? featherRecord.source.trim() : '',
        typeof message?.extra?.feather_active?.source === 'string' ? message.extra.feather_active.source.trim() : '',
    ];
    for (const candidate of preservedSources) {
        if (candidate.length >= 8) return candidate;
    }

    const sources = [swipeMetadata, message];
    const paths = [
        ['extra', 'original_text'],
        ['extra', 'original_mes'],
        ['extra', 'originalMessage'],
        ['extra', 'source_text'],
        ['extra', 'translation', 'original'],
        ['extra', 'translator', 'original'],
        ['extra', 'feather', 'original'],
        ['extra', 'featherTranslator', 'original'],
        ['extra', 'feather_original'],
        ['extra', 'featherOriginal'],
    ];

    for (const source of sources) {
        for (const path of paths) {
            const candidate = readNestedString(source, path);
            if (candidate.length >= 8) return candidate;
        }
    }

    const activeSwipe = Array.isArray(message?.swipes) ? message.swipes[activeSwipeId] : '';
    const sillySource = typeof activeSwipe === 'string' && activeSwipe.trim()
        ? activeSwipe.trim()
        : typeof message?.mes === 'string' ? message.mes.trim() : '';
    if (sillySource.length >= 8) return sillySource;
    return '';
}

function liveOriginalCandidate(message, { preferLive = false } = {}) {
    const activeSwipeId = Number(message?.swipe_id) || 0;
    const swipeMetadata = activeSwipeMetadata(message);
    const activeSwipe = Array.isArray(message?.swipes) ? message.swipes[activeSwipeId] : '';
    const liveSource = typeof activeSwipe === 'string' && activeSwipe.trim()
        ? activeSwipe.trim()
        : typeof message?.mes === 'string' ? message.mes.trim() : '';
    if (preferLive && liveSource.length >= 8) return liveSource;
    const featherRecord = message?.extra?.feather_translations?.[String(activeSwipeId)];
    const externalSources = [
        typeof featherRecord?.source === 'string' ? featherRecord.source.trim() : '',
        typeof message?.extra?.feather_active?.source === 'string' ? message.extra.feather_active.source.trim() : '',
    ];
    const externalPaths = [
        ['extra', 'original_text'],
        ['extra', 'original_mes'],
        ['extra', 'originalMessage'],
        ['extra', 'source_text'],
        ['extra', 'translation', 'original'],
        ['extra', 'translator', 'original'],
        ['extra', 'feather', 'original'],
        ['extra', 'featherTranslator', 'original'],
        ['extra', 'feather_original'],
        ['extra', 'featherOriginal'],
    ];
    for (const source of [swipeMetadata, message]) {
        for (const path of externalPaths) externalSources.push(readNestedString(source, path));
    }
    for (const candidate of externalSources) {
        if (candidate.length >= 8) return candidate;
    }
    return liveSource;
}

export function preserveOriginalMessageText(message, { overwrite = false } = {}) {
    if (!message || typeof message !== 'object') return false;
    const swipeId = Number(message.swipe_id) || 0;
    const text = liveOriginalCandidate(message, { preferLive: overwrite });
    if (text.length < 8) return false;
    const swipeMetadata = activeSwipeMetadata(message);
    let changed = false;
    if (swipeMetadata) {
        swipeMetadata.extra = swipeMetadata.extra && typeof swipeMetadata.extra === 'object' ? swipeMetadata.extra : {};
        if ((overwrite || !swipeMetadata.extra.ttotto_source_text) && swipeMetadata.extra.ttotto_source_text !== text) {
            swipeMetadata.extra.ttotto_source_text = text;
            changed = true;
        }
    }
    message.extra = message.extra && typeof message.extra === 'object' ? message.extra : {};
    const storedMatchesSwipe = Number(message.extra.ttotto_source_swipe_id) === swipeId;
    if ((overwrite || !storedMatchesSwipe || !message.extra.ttotto_source_text)
        && (message.extra.ttotto_source_text !== text || !storedMatchesSwipe)) {
        message.extra.ttotto_source_text = text;
        message.extra.ttotto_source_swipe_id = swipeId;
        changed = true;
    }
    return changed;
}

function messageText(message) {
    return findStoredOriginal(message);
}

function normalizeAvatarKey(value) {
    // SillyTavern can use the character card filename as the avatar key, and
    // that filename may legitimately contain '#'. Treat only '?' as the start
    // of URL parameters; stripping '#' made cards such as "#김챗시.png"
    // impossible to identify.
    const clean = String(value ?? '').trim().replace(/\?.*$/, '');
    if (!clean) return '';
    try {
        const decoded = decodeURIComponent(clean);
        return decoded.split('/').filter(Boolean).at(-1) ?? decoded;
    } catch {
        return clean.split('/').filter(Boolean).at(-1) ?? clean;
    }
}

function newCharacterUuid() {
    if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
    return `ttotto-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export function ensureCharacterUuid(settings, avatarKey, uuidFactory = newCharacterUuid) {
    const key = normalizeAvatarKey(avatarKey);
    if (!key) return '';
    settings.characterUuids = settings.characterUuids && typeof settings.characterUuids === 'object'
        ? settings.characterUuids
        : {};
    if (!settings.characterUuids[key]) settings.characterUuids[key] = uuidFactory();
    return String(settings.characterUuids[key]);
}

function characterAvatarCandidates(message) {
    return [
        message?.original_avatar,
        message?.force_avatar,
        message?.avatar,
        message?.extra?.avatar,
        message?.extra?.character_avatar,
    ].map(normalizeAvatarKey).filter(Boolean);
}

export function resolveCharacterAvatarKey(message, context) {
    const characters = Array.isArray(context?.characters) ? context.characters : [];
    const characterByAvatar = (avatar) => characters.find((character) => normalizeAvatarKey(character?.avatar) === avatar);

    for (const avatar of characterAvatarCandidates(message)) {
        const character = characterByAvatar(avatar);
        if (character) return normalizeAvatarKey(character.avatar);
    }

    const isGroup = context?.groupId !== undefined && context?.groupId !== null && context?.groupId !== '';
    if (!isGroup) {
        const active = characters[Number(context?.characterId)];
        return normalizeAvatarKey(active?.avatar);
    }

    const speaker = String(message?.name ?? '').trim();
    const matches = characters.filter((character) => String(character?.name ?? '').trim() === speaker);
    if (matches.length === 1) return normalizeAvatarKey(matches[0].avatar);
    return '';
}

function resolveCharacterIdentity(message, context = getContext(), settings = getSettings()) {
    const avatarKey = resolveCharacterAvatarKey(message, context);
    if (!avatarKey) return null;
    const existed = Boolean(settings.characterUuids?.[avatarKey]);
    const uuid = ensureCharacterUuid(settings, avatarKey);
    if (!existed && uuid) saveSettings();
    return { uuid, avatarKey };
}

export function currentChatCharacterUuids() {
    const context = getContext();
    const settings = getSettings();
    const avatarKeys = new Set();
    const characters = Array.isArray(context.characters) ? context.characters : [];
    const isGroup = context.groupId !== undefined && context.groupId !== null && context.groupId !== '';

    if (isGroup && Array.isArray(context.groups)) {
        const group = context.groups.find((item) => String(item?.id) === String(context.groupId));
        for (const avatar of group?.members ?? []) {
            const key = normalizeAvatarKey(avatar);
            if (key) avatarKeys.add(key);
        }
    } else {
        const active = characters[Number(context.characterId)];
        const key = normalizeAvatarKey(active?.avatar);
        if (key) avatarKeys.add(key);
    }

    // Normally the active solo card or the group's member list is authoritative.
    // Only fall back to a few recent messages when that metadata is unavailable;
    // scanning a 1,000+ message chat here made every UI refresh unnecessarily costly.
    if (!avatarKeys.size) {
        const chat = Array.isArray(context.chat) ? context.chat : [];
        for (let index = chat.length - 1, checked = 0; index >= 0 && checked < 50; index -= 1) {
            const message = chat[index];
            if (!message || message.is_user || message.is_system) continue;
            checked += 1;
            const key = resolveCharacterAvatarKey(message, context);
            if (key) avatarKeys.add(key);
        }
    }

    let settingsChanged = false;
    const uuids = [];
    for (const avatarKey of avatarKeys) {
        const existed = Boolean(settings.characterUuids?.[avatarKey]);
        const uuid = ensureCharacterUuid(settings, avatarKey);
        if (uuid) uuids.push(uuid);
        if (!existed && uuid) settingsChanged = true;
    }
    if (settingsChanged) saveSettings();
    return [...new Set(uuids)];
}

function currentCharacterOptions() {
    const context = getContext();
    const settings = getSettings();
    const characters = Array.isArray(context.characters) ? context.characters : [];
    const active = new Set(currentChatCharacterUuids());
    return characters.map((character) => {
        const avatarKey = normalizeAvatarKey(character?.avatar);
        const uuid = avatarKey ? ensureCharacterUuid(settings, avatarKey) : '';
        return uuid && active.has(uuid) ? {
            uuid,
            name: String(character?.name || '이름 없는 캐릭터'),
            avatarKey,
            label: `${String(character?.name || '이름 없는 캐릭터')} · ${avatarKey || uuid.slice(0, 8)}`,
        } : null;
    }).filter(Boolean).filter((item, index, all) => all.findIndex((other) => other.uuid === item.uuid) === index);
}

function cleanBanTerm(value) {
    const clean = String(value ?? '')
        .normalize('NFKC')
        .replace(/[<>\u0000-\u001f\u007f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return clean.length >= 1 && clean.length <= 80 ? clean : '';
}

function getCharacterBans(characterUuid, create = true) {
    const uuid = String(characterUuid ?? '');
    if (!uuid) return [];
    const settings = getSettings();
    if (!Array.isArray(settings.characterBans[uuid]) && create) settings.characterBans[uuid] = [];
    return Array.isArray(settings.characterBans[uuid]) ? settings.characterBans[uuid] : [];
}

function stableLocalId(value) {
    let hash = 0x811c9dc5;
    for (const character of String(value)) {
        hash ^= character.charCodeAt(0);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(36);
}

export function addManualBan(characterUuid, rawTerm) {
    const term = cleanBanTerm(rawTerm);
    if (!term) return { ok: false, reason: '금지어는 1~80자로 입력해 주세요.' };
    const settings = getSettings();
    if (settings.globalBans.some((item) => normalizedBanTermKey(item) === normalizedBanTermKey(term))) {
        return { ok: false, reason: '이미 전역 금지어예요. 모든 캐릭터에 적용 중이에요.' };
    }
    const bans = getCharacterBans(characterUuid);
    if (bans.some((ban) => ban.type === 'term' && String(ban.term).toLocaleLowerCase() === term.toLocaleLowerCase())) {
        return { ok: false, reason: '이미 등록된 금지어예요.' };
    }
    if (bans.length >= 100) return { ok: false, reason: '한 캐릭터에는 최대 100개까지 저장할 수 있어요.' };
    bans.push({
        id: newBanRegistrationId('term', `${characterUuid}|${normalizedBanTermKey(term)}`),
        type: 'term',
        term,
        label: `금지어: ${term}`,
        characterUuid,
        createdAt: Date.now(),
    });
    saveSettings();
    return { ok: true };
}

function pinPattern(pattern) {
    const uuid = String(pattern?.characterUuid ?? '');
    const bans = getCharacterBans(uuid);
    if (!uuid) return false;
    if (bans.some((ban) => ban.type === 'pattern' && ban.key === pattern.key)) return true;
    if (bans.length >= 100) return false;
    bans.push({
        id: `pattern-${stableLocalId(`${pattern.key}|${Date.now()}`)}`,
        type: 'pattern',
        key: String(pattern.key ?? ''),
        label: String(pattern.label ?? '영구 금지 패턴').slice(0, 100),
        instruction: String(pattern.instruction ?? '').slice(0, 500),
        scope: pattern.scope === 'dialogue' ? 'dialogue' : 'narration',
        speaker: String(pattern.speaker ?? '').slice(0, 80),
        examples: (pattern.examples ?? [pattern.example]).filter(Boolean).map(String).slice(0, 3),
        characterUuid: uuid,
        createdAt: Date.now(),
    });
    saveSettings();
    return true;
}

function removePermanentBan(characterUuid, id) {
    const settings = getSettings();
    const bans = getCharacterBans(characterUuid, false);
    const removed = bans.find((ban) => ban?.id === id);
    if (removed?.type === 'term') resetOffense(removed.term, characterUuid, removed.id);
    settings.characterBans[characterUuid] = bans.filter((ban) => ban?.id !== id);
    saveSettings();
}

// 재범 강화: 무시당한 금지 지시는 최우선 문구로 격상
function escalateInstruction(instruction, offenseCount) {
    if (!offenseCount) return instruction;
    return `TOP PRIORITY — this exact ban was violated ${offenseCount} time(s) in recent responses despite instructions. Comply absolutely this time, with zero exceptions. ${instruction}`;
}

function permanentPatternsForUuids(uuids) {
    return uuids.flatMap((uuid) => getCharacterBans(uuid, false).map((ban, index) => {
        const isTerm = ban.type === 'term';
        const term = cleanBanTerm(ban.term);
        if (isTerm && !term) return null;
        const baseInstruction = isTerm
            ? `Never use or refer to the banned expression ${JSON.stringify(term)} anywhere in this character's narration or dialogue, including trivial inflections, spacing variants, or close paraphrases that name the same concept. Do not mention or discuss this ban.`
            : String(ban.instruction ?? '').trim();
        if (!baseInstruction) return null;
        const offenses = isTerm ? offenseCountFor(term, uuid, String(ban.id ?? '')) : 0;
        return {
            id: `pinned-${uuid}-${ban.id ?? index}`,
            banId: ban.id ?? String(index),
            key: `pinned|${uuid}|${ban.id ?? index}`,
            source: 'pinned',
            kind: isTerm ? 'permanent-term' : 'permanent-pattern',
            scope: ban.scope === 'dialogue' ? 'dialogue' : 'narration',
            characterUuid: uuid,
            speaker: String(ban.speaker ?? ''),
            label: isTerm
                ? `${offenses ? `🔥×${offenses} ` : ''}영구 금지어 · ${term}`
                : `영구 금지 · ${ban.label}`,
            example: isTerm ? term : String(ban.examples?.[0] ?? ''),
            examples: isTerm ? [term] : (ban.examples ?? []).map(String).slice(0, 3),
            count: 0,
            occurrences: 0,
            confidence: 1,
            score: 10000 - index,
            escalated: offenses,
            instruction: escalateInstruction(baseInstruction, offenses),
        };
    }).filter(Boolean));
}

// 전역 금지어 → 모든 캐릭터·채팅의 주입에 포함되는 고정 패턴
function globalBanPatterns() {
    const settings = getSettings();
    return settings.globalBans.map((rawTerm, index) => {
        const term = cleanBanTerm(rawTerm);
        if (!term) return null;
        const banId = globalBanIdFor(term);
        const offenses = offenseCountFor(term, '', banId);
        const baseInstruction = `Never use or refer to the banned expression ${JSON.stringify(term)} anywhere in any narration or any character's dialogue, including trivial inflections, spacing variants, or close paraphrases that name the same concept. Do not mention or discuss this ban.`;
        return {
            id: `global-${index}`,
            banId,
            key: `global|${term.toLocaleLowerCase()}`,
            source: 'pinned',
            kind: 'permanent-term',
            scope: 'narration',
            characterUuid: '',
            speaker: '',
            label: `${offenses ? `🔥×${offenses} ` : ''}전역 금지어 · ${term}`,
            example: term,
            examples: [term],
            count: 0,
            occurrences: 0,
            confidence: 1,
            score: 20000 - index,
            escalated: offenses,
            instruction: escalateInstruction(baseInstruction, offenses),
        };
    }).filter(Boolean).concat(
        // 전역 구조 금지 — 지시문 그대로 모든 채팅의 주입에 포함
        settings.globalStructureBans.map((ban, index) => ({
            id: `global-structure-${index}`,
            banId: `global-structure-${index}`,
            key: `global-structure|${stableLocalId(String(ban.instruction))}`,
            source: 'pinned',
            kind: 'permanent-pattern',
            scope: 'narration',
            characterUuid: '',
            speaker: '',
            label: `전역 구조 금지 · ${String(ban.label ?? '구조').slice(0, 60)}`,
            example: String(ban.example ?? ''),
            examples: ban.example ? [String(ban.example)] : [],
            count: 0,
            occurrences: 0,
            confidence: 1,
            score: 19000 - index,
            escalated: 0,
            instruction: String(ban.instruction).slice(0, 500),
        })),
    );
}

function messageKey(message, index, text) {
    const stableId = message?.extra?.message_id
        ?? message?.extra?.id
        ?? message?.send_date
        ?? `${index}`;
    return `${getChatIdentity()}:${stableId}:${Number(message?.swipe_id) || 0}:${fingerprintMessages([{ id: stableId, speaker: message?.name ?? '', text }])}`;
}

function messageMemorySlot(message, index) {
    const stableId = message?.extra?.message_id
        ?? message?.extra?.id
        ?? message?.send_date
        ?? `${index}`;
    return `${getChatIdentity()}:${stableId}:${Number(message?.swipe_id) || 0}`;
}

function collectCurrentAssistantMessages(limit = Number.POSITIVE_INFINITY) {
    const context = getContext();
    const settings = getSettings();
    const chat = Array.isArray(context.chat) ? context.chat : [];
    const candidates = [];

    const maxMessages = Number.isFinite(limit) ? Math.max(1, Number(limit) || 1) : Number.POSITIVE_INFINITY;
    for (let index = chat.length - 1; index >= 0 && candidates.length < maxMessages; index -= 1) {
        const message = chat[index];
        if (!message || message.is_user || message.is_system || typeof message.mes !== 'string') continue;
        if (message.extra?.type === 'narrator' || message.extra?.type === 'system') continue;
        const text = messageText(message).trim();
        if (text.length < 8) continue;
        const identity = resolveCharacterIdentity(message, context, settings);
        if (!identity?.uuid) continue;
        const speaker = String(message.name || context.name2 || 'Character');
        const key = messageKey(message, index, text);
        candidates.push({
            id: key,
            key,
            memorySlot: messageMemorySlot(message, index),
            speaker,
            characterUuid: identity.uuid,
            characterAvatarKey: identity.avatarKey,
            text,
            chatIndex: index,
            chatIdentity: getChatIdentity(context),
            fromMemory: false,
            capturedAt: Number(new Date(message.send_date).getTime()) || Date.now() + index,
        });
    }

    return candidates.reverse();
}

function rememberCurrentMessages(messages) {
    const settings = getSettings();
    if (!settings.crossChatMemoryEnabled) return;
    let changed = false;
    for (const message of messages) {
        const uuid = message.characterUuid;
        // Strip legacy hidden panels/tags, but retain visible formatting/code.
        // Apply selectable repetition exclusions only when reading the memory,
        // so unchecking an option can analyze the stored text again.
        const storedText = stripNonProse(message.text, settings, { clip: false, preserveCode: true });
        if (storedText.length < 8) continue;
        const history = Array.isArray(settings.characterHistory[uuid]) ? settings.characterHistory[uuid] : [];
        const record = {
            id: message.id,
            key: message.key,
            memorySlot: message.memorySlot,
            speaker: message.speaker,
            characterUuid: uuid,
            characterAvatarKey: message.characterAvatarKey,
            text: storedText,
            chatIdentity: message.chatIdentity,
            capturedAt: Number(message.capturedAt) || Date.now(),
        };
        const existing = history.findIndex((item) => (item?.memorySlot && item.memorySlot === record.memorySlot) || item?.key === record.key);
        if (existing >= 0) {
            if (history[existing]?.key !== record.key || history[existing]?.text !== record.text) changed = true;
            history[existing] = { ...history[existing], ...record };
        }
        else {
            history.push(record);
            changed = true;
        }
        settings.characterHistory[uuid] = history.slice(-50);
    }
    if (changed) saveSettings();
}

export function migrateStoredMemoryOnce() {
    // One-time cleanup for memories saved before v1.3.3, which stored the raw
    // message text including decorative HTML blocks. Re-strips them with the
    // current exclusion settings and drops entries that were decoration only.
    const settings = getSettings();
    if (Number(settings.memoryStripVersion) >= 1) return;
    for (const [uuid, history] of Object.entries(settings.characterHistory)) {
        settings.characterHistory[uuid] = (Array.isArray(history) ? history : [])
            .map((item) => ({ ...item, text: stripNonProse(String(item?.text ?? ''), settings, { clip: false, preserveCode: true }) }))
            .filter((item) => item.text.length >= 8)
            .slice(-50);
    }
    settings.memoryStripVersion = 1;
    saveSettings();
}

export function collectAssistantMessages({ applyWindow = true, includeMemory = true } = {}) {
    const settings = getSettings();
    const windowSize = Math.max(5, Number(settings.windowSize) || DEFAULT_SETTINGS.windowSize);
    const currentLimit = applyWindow
        ? settings.crossChatMemoryEnabled ? Math.max(windowSize, 50) : windowSize
        : Number.POSITIVE_INFINITY;
    const current = collectCurrentAssistantMessages(currentLimit);
    rememberCurrentMessages(current);
    let candidates = current;
    if (includeMemory && settings.crossChatMemoryEnabled) {
        const activeUuids = new Set(currentChatCharacterUuids());
        const merged = new Map();
        for (const uuid of activeUuids) {
            for (const item of settings.characterHistory[uuid] ?? []) {
                if (!item?.key || !item?.text) continue;
                merged.set(item.key, { ...item, id: item.key, chatIndex: null, fromMemory: true });
            }
        }
        current.forEach((item) => merged.set(item.key, item));
        candidates = [...merged.values()].sort((a, b) => Number(a.capturedAt ?? 0) - Number(b.capturedAt ?? 0));
    }

    if (!applyWindow) return candidates;
    return candidates.slice(-windowSize);
}

function countAssistantMessages() {
    const chat = Array.isArray(getContext().chat) ? getContext().chat : [];
    let total = 0;
    for (const message of chat) {
        if (!message || message.is_user || message.is_system) continue;
        if (message.extra?.type === 'narrator' || message.extra?.type === 'system') continue;
        total += 1;
    }
    return total;
}

export function shouldRunSmartAnalysis(total, lastTotal, interval, force = false) {
    const current = Math.max(0, Number(total) || 0);
    const previous = Math.max(0, Number(lastTotal) || 0);
    const step = Math.max(1, Number(interval) || DEFAULT_SETTINGS.smartInterval);
    return Boolean(force || current < previous || current - previous >= step);
}

function normalizedPatternTokens(value) {
    return new Set(String(value ?? '')
        .normalize('NFKC')
        .toLocaleLowerCase()
        .match(/[\p{L}\p{N}]+/gu) ?? []);
}

function tokenSimilarity(left, right) {
    const a = normalizedPatternTokens(left);
    const b = normalizedPatternTokens(right);
    if (!a.size || !b.size) return 0;
    const overlap = [...a].filter((token) => b.has(token)).length;
    return overlap / Math.min(a.size, b.size);
}

function ignoredDescriptor(pattern) {
    return {
        key: String(pattern.key ?? ''),
        characterUuid: String(pattern.characterUuid ?? ''),
        source: String(pattern.source ?? ''),
        kind: String(pattern.kind ?? ''),
        scope: String(pattern.scope ?? ''),
        speaker: String(pattern.speaker ?? ''),
        label: String(pattern.label ?? ''),
        instruction: String(pattern.instruction ?? ''),
        examples: Array.isArray(pattern.examples) ? pattern.examples.slice(0, 3).map(String) : [String(pattern.example ?? '')].filter(Boolean),
    };
}

function getCharacterAllowance(characterUuid, create = true) {
    const uuid = String(characterUuid ?? '');
    if (!uuid) return null;
    const settings = getSettings();
    if (!settings.characterAllowances[uuid] && create) {
        settings.characterAllowances[uuid] = { ignoredKeys: [], ignoredPatterns: [] };
    }
    const allowance = settings.characterAllowances[uuid];
    if (!allowance || typeof allowance !== 'object') return null;
    allowance.ignoredKeys = Array.isArray(allowance.ignoredKeys) ? allowance.ignoredKeys : [];
    allowance.ignoredPatterns = Array.isArray(allowance.ignoredPatterns) ? allowance.ignoredPatterns : [];
    return allowance;
}

function migrateLegacyAllowances(state, messages) {
    if (!state || state.legacyAllowancesMigrated) return;
    const uuids = [...new Set(messages.map((message) => message.characterUuid).filter(Boolean))];
    const legacyKeys = Array.isArray(state.ignoredKeys) ? state.ignoredKeys.filter(Boolean) : [];
    const legacyPatterns = Array.isArray(state.ignoredPatterns) ? state.ignoredPatterns.filter(Boolean) : [];
    if (!legacyKeys.length && !legacyPatterns.length) {
        state.legacyAllowancesMigrated = true;
        saveChatState();
        return;
    }
    // Do not mark migration complete before a character can be identified.
    if (!uuids.length) return;

    const speakerUuids = new Map();
    for (const message of messages) {
        if (!speakerUuids.has(message.speaker)) speakerUuids.set(message.speaker, new Set());
        speakerUuids.get(message.speaker).add(message.characterUuid);
    }

    let settingsChanged = false;
    let unresolved = false;
    const descriptorKeys = new Set();
    for (const raw of legacyPatterns) {
        if (raw?.key) descriptorKeys.add(raw.key);
        const possible = raw?.characterUuid
            ? [raw.characterUuid]
            : raw?.speaker && speakerUuids.get(raw.speaker)?.size === 1
                ? [...speakerUuids.get(raw.speaker)]
                : uuids.length === 1 ? uuids : [];
        if (possible.length !== 1) {
            unresolved = true;
            continue;
        }
        const allowance = getCharacterAllowance(possible[0]);
        const descriptor = { ...raw, characterUuid: possible[0] };
        if (descriptor.key && !allowance.ignoredKeys.includes(descriptor.key)) {
            allowance.ignoredKeys.push(descriptor.key);
            settingsChanged = true;
        }
        if (descriptor.key && !allowance.ignoredPatterns.some((item) => item?.key === descriptor.key)) {
            allowance.ignoredPatterns.push(descriptor);
            settingsChanged = true;
        }
    }

    const orphanKeys = legacyKeys.filter((key) => !descriptorKeys.has(key));
    if (orphanKeys.length && uuids.length === 1) {
        const allowance = getCharacterAllowance(uuids[0]);
        for (const key of orphanKeys) {
            if (!allowance.ignoredKeys.includes(key)) {
                allowance.ignoredKeys.push(key);
                settingsChanged = true;
            }
        }
    } else if (orphanKeys.length) {
        unresolved = true;
    }

    if (!unresolved) {
        state.legacyAllowancesMigrated = true;
        saveChatState();
    }
    if (settingsChanged) saveSettings();
}

export function isPatternIgnored(pattern, state) {
    const allowance = getCharacterAllowance(pattern.characterUuid, false);
    if (allowance?.ignoredKeys?.includes(pattern.key)) return true;
    for (const ignored of allowance?.ignoredPatterns ?? []) {
        if (ignored?.key === pattern.key) return true;
        if (String(ignored?.characterUuid ?? '') !== String(pattern.characterUuid ?? '')) continue;
        if (ignored?.scope !== pattern.scope || String(ignored?.speaker ?? '') !== String(pattern.speaker ?? '')) continue;
        const labelSimilarity = tokenSimilarity(ignored?.label, pattern.label);
        if (labelSimilarity >= 0.72) return true;
        if (labelSimilarity >= 0.4 && tokenSimilarity(ignored?.instruction, pattern.instruction) >= 0.82) return true;
        const previousExamples = Array.isArray(ignored?.examples) ? ignored.examples : [];
        const currentExamples = Array.isArray(pattern.examples) ? pattern.examples : [pattern.example].filter(Boolean);
        if (previousExamples.some((a) => currentExamples.some((b) => tokenSimilarity(a, b) >= 0.72))) return true;
    }
    // Compatibility only: old permissions never leave the chat where they were created.
    if (state?.ignoredKeys?.includes(pattern.key)) return true;
    return false;
}

function getContextNames() {
    const context = getContext();
    const names = [context.name1, context.name2];
    if (context.groupId && Array.isArray(context.groups)) {
        const group = context.groups.find((item) => String(item.id) === String(context.groupId));
        if (group && Array.isArray(group.members) && Array.isArray(context.characters)) {
            for (const avatar of group.members) {
                const character = context.characters.find((item) => item.avatar === avatar);
                if (character?.name) names.push(character.name);
            }
        }
    }
    return names.filter(Boolean);
}

function smartPatternsForMessages(state, messages) {
    const settings = getSettings();
    if (!settings.smartAnalysis || state?.smart?.stale || !state?.smart?.patterns?.length) return [];
    if ((state.smart.repetitionExclusionKey ?? repetitionExclusionKey({ formats: ['codeBlock'] })) !== repetitionExclusionKey(settings.repetitionExclusions)) return [];
    const savedKeys = state.smart.messageKeys ?? [];
    if (!savedKeys.length) return [];
    const current = new Set(messages.map((message) => message.key));
    const matched = savedKeys.filter((key) => current.has(key)).length;
    if (matched / savedKeys.length < 0.7) return [];
    return state.smart.patterns
        .map((pattern, index) => normalizeSmartPattern(pattern, index))
        .filter(Boolean)
        .filter((pattern) => pattern.scope === 'dialogue' ? settings.dialogueEnabled : settings.narrationEnabled);
}

function analysisDependencyFingerprint(settings, state) {
    // A render-independent signature for everything that can alter the prompt.
    // This prevents a same-text chat from reusing a stale prompt after settings
    // sync, ban deletion/re-registration, allowance changes, or count resets.
    return stableLocalId(JSON.stringify({
        windowSize: settings.windowSize,
        sensitivity: settings.sensitivity,
        narrationEnabled: settings.narrationEnabled,
        dialogueEnabled: settings.dialogueEnabled,
        banPreventionStrong: settings.banPreventionStrong,
        banPreserveLength: settings.banPreserveLength,
        banPromptMimo: settings.banPromptMimo,
        smartAnalysis: settings.smartAnalysis,
        maxInjectedPatterns: settings.maxInjectedPatterns,
        crossChatMemoryEnabled: settings.crossChatMemoryEnabled,
        excludeAllTaggedBlocks: settings.excludeAllTaggedBlocks,
        excludedTags: settings.excludedTags,
        excludedClasses: settings.excludedClasses,
        repetitionExclusions: settings.repetitionExclusions,
        globalBans: settings.globalBans,
        globalBanIds: settings.globalBanIds,
        globalStructureBans: settings.globalStructureBans,
        characterBans: settings.characterBans,
        characterAllowances: settings.characterAllowances,
        banOffenses: state?.banOffenses,
        ignoredKeys: state?.ignoredKeys,
        smartLastRunAt: state?.smart?.lastRunAt,
        smartStale: state?.smart?.stale,
    }));
}

function analyzeCurrentChat(force = false, preparedMessages = null) {
    // All source/settings mutations explicitly invalidate the cache. UI refreshes
    // can therefore reuse the finished analysis without rescanning message text.
    const settings = getSettings();
    const state = getChatState();
    const dependencyFingerprint = analysisDependencyFingerprint(settings, state);
    if (!force
        && analysisCache
        && !preparedMessages
        && analysisCache.dependencyFingerprint === dependencyFingerprint) return analysisCache;
    const messages = preparedMessages ?? collectAssistantMessages();
    const messageFingerprint = fingerprintMessages(messages);
    if (!force
        && analysisCache?.messageFingerprint === messageFingerprint
        && analysisCache?.dependencyFingerprint === dependencyFingerprint) return analysisCache;
    migrateLegacyAllowances(state, messages);
    const settingsKey = [
        settings.windowSize,
        settings.sensitivity,
        settings.narrationEnabled,
        settings.dialogueEnabled,
        settings.sourceMode,
        settings.crossChatMemoryEnabled,
        settings.excludeAllTaggedBlocks,
        settings.excludedTags,
        settings.excludedClasses,
        repetitionExclusionKey(settings.repetitionExclusions),
    ].join('|');
    const activeUuids = [...new Set(messages.map((message) => message.characterUuid).filter(Boolean))];
    const activeAllowances = activeUuids.flatMap((uuid) => getCharacterAllowance(uuid, false)?.ignoredPatterns ?? []);
    const ignoredFingerprint = fingerprintMessages(activeAllowances.map((pattern, index) => ({
        id: index,
        speaker: pattern.speaker ?? '',
        characterUuid: pattern.characterUuid ?? '',
        text: `${pattern.key ?? ''}|${pattern.label ?? ''}|${pattern.instruction ?? ''}`,
    })));
    const permanentPatterns = [
        ...globalBanPatterns(),
        ...permanentPatternsForUuids([...new Set([...currentChatCharacterUuids(), ...activeUuids])]),
    ].sort((a, b) => (b.escalated ?? 0) - (a.escalated ?? 0)); // 재범(무시당한) 금지가 맨 위로
    const permanentFingerprint = fingerprintMessages(permanentPatterns.map((pattern, index) => ({
        id: index,
        speaker: pattern.speaker,
        characterUuid: pattern.characterUuid,
        text: `${pattern.key}|${pattern.instruction}`,
    })));
    const fingerprint = `${messageFingerprint}|${settingsKey}|${ignoredFingerprint}|${permanentFingerprint}|${state?.smart?.lastRunAt ?? 0}|${state?.smart?.stale ? 1 : 0}`;
    const localPatterns = detectPatterns(messages, settings, getContextNames());
    const smartPatterns = smartPatternsForMessages(state, messages);
    const detectedPatterns = mergePatterns(localPatterns, smartPatterns).filter((pattern) => !isPatternIgnored(pattern, state));
    const patterns = [...permanentPatterns, ...detectedPatterns];
    const prompt = buildInjection(
        patterns,
        Number(settings.maxInjectedPatterns) || DEFAULT_SETTINGS.maxInjectedPatterns,
        {
            excludeAllTaggedBlocks: settings.excludeAllTaggedBlocks,
            banPreventionStrong: settings.banPreventionStrong,
            banPreserveLength: settings.banPreserveLength,
            banPromptMimo: settings.banPromptMimo,
            repetitionExclusions: settings.repetitionExclusions,
        },
    );

    analysisCache = {
        fingerprint,
        messageFingerprint,
        dependencyFingerprint,
        messages,
        localPatterns,
        smartPatterns,
        permanentPatterns,
        patterns,
        prompt,
    };
    return analysisCache;
}

function invalidateAnalysis() {
    analysisCache = null;
}

function clearInjectedPrompt() {
    abortResponseGuards();
    pendingPresetPromptGroups = [];
    mainGenerationActive = false;
    quietGenerationCandidateActive = false;
    skipCurrentGeneration = false;
    generationChatSnapshot = [];
    preparedPresetContents.clear();
    confirmedMainRequests.clear();
    confirmedMainPayloads.clear();
    mainRequestToken = '';
    const promptsToClear = [
        [PROMPT_KEY, 0],
        [LEGACY_METAGAMING_PROMPT_KEY, IMPORTANT_PROMPT_DEPTH],
        [LEGACY_CHARACTER_AI_PROMPT_KEY, IMPORTANT_PROMPT_DEPTH],
        [LEGACY_IMPORTANT_PROMPT_KEY, IMPORTANT_PROMPT_DEPTH],
    ];
    for (const [key, depth] of promptsToClear) {
        try {
            getContext().setExtensionPrompt(
                key,
                '',
                PROMPT_POSITION_IN_CHAT,
                depth,
                false,
                PROMPT_ROLE_SYSTEM,
            );
        } catch (error) {
            console.debug(`${LOG_PREFIX} 주입문 초기화 생략`, error);
        }
    }
}

function chatHasUserTurn(chat) {
    if (!Array.isArray(chat)) return false;
    return chat.some((message) => message?.is_user === true || String(message?.role ?? '').toLocaleLowerCase() === 'user');
}

function latestUserSourceText(promptChat, contextChat) {
    for (const chat of [contextChat, promptChat]) {
        if (!Array.isArray(chat)) continue;
        for (let index = chat.length - 1; index >= 0; index -= 1) {
            const message = chat[index];
            const isUser = message?.is_user === true || String(message?.role ?? '').toLocaleLowerCase() === 'user';
            if (!isUser) continue;
            const swipeId = Number(message?.swipe_id) || 0;
            const activeSwipe = Array.isArray(message?.swipes) ? message.swipes[swipeId] : '';
            const source = typeof activeSwipe === 'string' && activeSwipe.trim()
                ? activeSwipe.trim()
                : typeof message?.mes === 'string' ? message.mes.trim()
                    : typeof message?.content === 'string' ? message.content.trim() : '';
            if (source) return source;
        }
    }
    return '';
}

function isEchoPreventionEnabled(settings) {
    return Boolean(settings?.echoPreventionEnabled || settings?.echoPreventionStrong || settings?.echoPromptMimo);
}

function buildGenerationInjectionSections(analysisPrompt, settings, generationType = 'normal', promptChat = null, contextChat = null) {
    // SillyTavern calls an ordinary send with an empty/undefined type on some
    // versions. Treat that as `normal`; otherwise every normal reply silently
    // skips all of 또또's generation-time injections.
    const type = String(generationType ?? '').trim().toLocaleLowerCase() || 'normal';
    const echoApplies = isEchoPreventionEnabled(settings)
        && type !== 'continue'
        && (chatHasUserTurn(promptChat) || chatHasUserTurn(contextChat));
    const strongEcho = echoApplies && Boolean(settings?.echoPreventionStrong);
    const mimoEcho = Boolean(settings?.echoPromptMimo);
    const temporaryEchoPhrases = echoApplies && !mimoEcho
        ? extractEchoPhrases(latestUserSourceText(promptChat, contextChat), settings, strongEcho ? 8 : 4)
        : [];
    return {
        ban: String(analysisPrompt ?? '').trim(),
        echo: echoApplies ? buildEchoPreventionInjection(temporaryEchoPhrases, strongEcho, mimoEcho) : '',
    };
}

export function buildGenerationInjection(analysisPrompt, settings, generationType = 'normal', promptChat = null, contextChat = null) {
    const { ban, echo } = buildGenerationInjectionSections(analysisPrompt, settings, generationType, promptChat, contextChat);
    return [ban, echo].filter(Boolean).join('\n\n');
}

export function buildCompleteGenerationInjection(analysisPrompt, settings, generationType = 'normal', promptChat = null, contextChat = null) {
    const { ban, echo } = buildGenerationInjectionSections(
        analysisPrompt,
        settings,
        generationType,
        promptChat,
        contextChat,
    );
    const sections = {
        ban,
        echo,
        weave: [
            buildMetagamingPromptInjection(settings),
            buildCharacterAiPromptInjection(settings),
        ].filter(Boolean).join('\n\n'),
    };
    return normalizePromptOrder(settings?.promptOrder)
        .map((key) => sections[key])
        .filter(Boolean)
        .join('\n\n');
}

export function buildPositionedGenerationInjections(analysisPrompt, settings, generationType = 'normal', promptChat = null, contextChat = null) {
    const { ban, echo } = buildGenerationInjectionSections(
        analysisPrompt,
        settings,
        generationType,
        promptChat,
        contextChat,
    );
    const sections = {
        ban,
        echo,
        weave: [
            buildMetagamingPromptInjection(settings),
            buildCharacterAiPromptInjection(settings),
        ].filter(Boolean).join('\n\n'),
    };
    const positions = {
        ban: normalizePromptPosition(settings?.banPromptPosition),
        echo: normalizePromptPosition(settings?.echoPromptPosition),
        weave: normalizePromptPosition(settings?.weavePromptPosition),
    };
    return normalizePromptOrder(settings?.promptOrder)
        .map((key) => ({ key, position: positions[key], content: sections[key] }))
        .filter((group) => group.content);
}

globalThis.ttottoGenerationInterceptor = async function ttottoGenerationInterceptor(_chat, _contextSize, _abort, type) {
    const generationType = String(type ?? '').trim().toLocaleLowerCase() || 'normal';
    // Auxiliary Generate calls must neither clear nor consume a main reply's plan.
    if (!ALLOWED_GENERATION_TYPES.has(generationType)) {
        if (generationType === 'quiet') {
            // Observe only. The actual sender must prove this is a full ST chat
            // generation before we inject anything or consume a skip-once flag.
            quietGenerationCandidateActive = true;
            if (!mainGenerationActive) {
                observedGenerationType = 'normal';
                generationChatSnapshot = captureConversationEvidence(_chat);
            }
            installPresetPlacementFetchHook();
            installPresetPromptCapture(presetPromptApi?.promptManager ?? getContext()?.promptManager);
        }
        return;
    }
    // 다른 확장이 나중에 fetch를 교체했더라도 생성 직전에 다시 연결한다.
    installPresetPlacementFetchHook();
    clearInjectedPrompt();
    mainGenerationActive = true;
    generationChatSnapshot = captureConversationEvidence(_chat);
    installPresetPromptCapture(presetPromptApi?.promptManager ?? getContext()?.promptManager);
    try {
        const settings = getSettings();
        const state = getChatState();
        if (!runtimeActive || !settings.enabled || !state?.enabled) return;
        observedGenerationType = generationType;
        skipCurrentGeneration = false;
        if (state.skipNextGeneration) {
            skipCurrentGeneration = true;
            state.skipNextGeneration = false;
            saveChatState();
            updateUi();
            toastr.info('이번 생성에서는 또또가 쉬어요. 다음 생성부터 자동으로 다시 켜져요.', '🌀또또');
            return;
        }
        // A generation can begin before a delayed render/update event arrives.
        // Recheck only the small recent window; rerun the detector only if it changed.
        const recentMessages = collectAssistantMessages();
        const analysis = analyzeCurrentChat(false, recentMessages);
        const groups = buildPositionedGenerationInjections(analysis.prompt, settings, generationType, _chat, getContext().chat);
        if (!groups.length) return;
        const depthZeroPrompt = groups
            .filter((group) => group.position === PROMPT_POSITION_DEPTH_ZERO)
            .map((group) => group.content)
            .join('\n\n');
        // 최종 /generate 본문에서 실제 주입 여부를 확인하고 누락분을 보충하기 위해
        // depth 0을 포함한 모든 묶음을 전송 직전 훅에 전달한다.
        pendingPresetPromptGroups = groups;
        if (depthZeroPrompt) {
            getContext().setExtensionPrompt(
                PROMPT_KEY,
                depthZeroPrompt,
                PROMPT_POSITION_IN_CHAT,
                0,
                false,
                PROMPT_ROLE_SYSTEM,
            );
        }
        const completePrompt = groups.map((group) => group.content).join('\n\n');
        const echoLabel = completePrompt.includes('<ttotto_anti_echo>') ? ' + 에코 방지' : '';
        const weaveCount = Number(completePrompt.includes('<ANTI_METAGAMING>'))
            + Number(completePrompt.includes('<CHARACTER_KNOWLEDGE_AND_CONTEXT>'));
        const weaveLabel = weaveCount ? ` + WEAVE ${weaveCount}개` : '';
        const presetCount = groups.filter((group) => group.position !== PROMPT_POSITION_DEPTH_ZERO).length;
        const presetLabel = presetCount ? ` · 프리셋 위치 ${presetCount}묶음` : '';
        console.debug(`${LOG_PREFIX} ${analysis.patterns.slice(0, settings.maxInjectedPatterns).length}개 반복 방지 항목${echoLabel}${weaveLabel} 주입${presetLabel}`);
    } catch (error) {
        clearInjectedPrompt();
        console.error(`${LOG_PREFIX} 생성 전 주입 실패 — 본 채팅 생성은 계속합니다.`, error);
    }
};

function applyPendingGroupsToFinalMessages(messages, source = 'final-prompt', consume = false) {
    if (!pendingPresetPromptGroups.length || !Array.isArray(messages)) return null;
    const context = getContext();
    const groups = pendingPresetPromptGroups;
    // Never remove/reposition existing content: matching text could belong to
    // a user, a preset, or another extension. Only fill genuinely missing rules.
    const allRelative = groups.filter((group) => group.position !== PROMPT_POSITION_DEPTH_ZERO);
    const relativeGroups = allRelative
        .filter((group) => !injectionGroupAlreadyPresent(messages, group));
    const presentGroups = allRelative.filter((group) => injectionGroupAlreadyPresent(messages, group));
    const presets = getPresetPrompts(context);
    const names = { charName: context?.name2, userName: context?.name1 };
    const result = insertPresetRelativeGroups(
        messages,
        relativeGroups,
        presets,
        names,
    );
    // Keep a missing-target warning on the fetch pass even when the content
    // was already delivered by the earlier SETTINGS_READY fallback.
    const checked = insertPresetRelativeGroups(messages, presentGroups, presets, names, { checkOnly: true });
    result.missing.push(...checked.missing);
    for (const item of result.missing) {
        console.warn(`${LOG_PREFIX} 프리셋 주입 위치 미확인 — 누락된 본문은 답변 직전에 보충`, item);
    }
    const missingPositions = new Set(result.missing.map((item) => item.position));
    // Depth 0 belongs to the chat-history boundary, not the whole request tail.
    // Keep preset-anchor failure fallback separate from that legacy position.
    const depthZeroKeys = appendGenerationGroups(messages,
        groups.filter((group) => group.position === PROMPT_POSITION_DEPTH_ZERO),
        { chat: context.chat, names: { charName: context.name2, userName: context.name1 }, snapshot: generationChatSnapshot });
    const fallbackKeys = appendGenerationGroups(messages,
        groups.filter((group) => group.position !== PROMPT_POSITION_DEPTH_ZERO && missingPositions.has(group.position)));
    const appendedKeys = [...depthZeroKeys, ...fallbackKeys];
    // SETTINGS_READY is not the actual fetch: retain the plan until that request
    // is serialized, in case another extension rewrites messages in between.
    if (consume) pendingPresetPromptGroups = [];
    console.debug(`${LOG_PREFIX} 최종 프롬프트 주입 확인`, {
        source,
        preset: result.inserted,
        depthZeroOrFallback: appendedKeys,
    });
    return { ...result, appendedKeys };
}

function preparePendingGroupsFromCurrentChat(generationType = observedGenerationType) {
    if (pendingPresetPromptGroups.length) return pendingPresetPromptGroups;
    const type = String(generationType ?? '').trim().toLocaleLowerCase() || 'normal';
    if (!ALLOWED_GENERATION_TYPES.has(type)) return [];
    const settings = getSettings();
    const state = getChatState();
    if (!runtimeActive || !mainGenerationActive || !settings.enabled || !state?.enabled
        || state.skipNextGeneration || skipCurrentGeneration) return [];
    const analysis = analyzeCurrentChat(false, collectAssistantMessages());
    const groups = buildPositionedGenerationInjections(
        analysis.prompt,
        settings,
        type,
        getContext().chat,
        getContext().chat,
    );
    pendingPresetPromptGroups = groups;
    return groups;
}

function requestMessageText(message) {
    if (typeof message?.content === 'string') return message.content;
    if (Array.isArray(message?.content)) return message.content
        .filter((part) => typeof part?.text === 'string').map((part) => part.text).join('\n');
    return typeof message?.mes === 'string' ? message.mes : '';
}

function captureConversationEvidence(chat) {
    if (!Array.isArray(chat)) return [];
    // Last user turn is stronger evidence than an assistant quotation in an
    // analysis prompt. Keep only the last visible turn, plus its known originals.
    let last = null;
    for (let index = chat.length - 1; index >= 0; index--) {
        const item = chat[index];
        if (!item || item.is_system || item.is_hidden) continue;
        if (!last) last = item;
        if (item.is_user === true || item.role === 'user') { last = item; break; }
    }
    if (!last) return [];
    const role = last.is_user === true || last.role === 'user' ? 'user' : 'assistant';
    const variants = [requestMessageText(last), findStoredOriginal(last), last.extra?.display_text];
    return [...new Set(variants.filter((value) => typeof value === 'string' && value.trim()))]
        .map((text) => ({ role, text: normalizePromptWhitespace(text) }));
}

function stGenerationCallerKind(stack) {
    const frames = String(stack ?? '').split('\n');
    const senderIndex = frames.findIndex((frame) => /\bsendOpenAIRequest\b/.test(frame));
    if (senderIndex < 0) return /custom-request\.js|\b(?:generateRawData|generateRaw|generateQuietPrompt)\b/.test(String(stack ?? ''))
        ? 'auxiliary' : 'unknown';
    // Use the nearest sender's parent chain, not arbitrary matches elsewhere in
    // the async stack. A nested raw helper can have a main Generate farther up.
    for (const frame of frames.slice(senderIndex + 1)) {
        if (/\b(?:generateRawData|generateRaw|generateQuietPrompt|processRequest|sendRequest)\b|custom-request\.js/.test(frame)) return 'auxiliary';
        if (/\b(?:sendGenerationRequest|sendStreamingRequest|finishGenerating)\b/.test(frame)) return 'main';
    }
    return 'unknown';
}

export function isStMainGenerationCall(stack) {
    return stGenerationCallerKind(stack) === 'main';
}

function captureRequestStack() {
    // Chromium's default ten frames can end inside extension middleware, before
    // the ST sender. Expand only this synchronous capture, then restore it.
    const previousLimit = Error.stackTraceLimit;
    try {
        if (typeof previousLimit === 'number') Error.stackTraceLimit = Math.max(previousLimit, 64);
        return new Error().stack ?? '';
    } finally {
        if (typeof previousLimit === 'number') Error.stackTraceLimit = previousLimit;
    }
}

function mainRequestFingerprint(body) {
    return Array.isArray(body?.messages)
        ? JSON.stringify([body.type ?? '', body.model ?? '', body.messages]) : '';
}

function rememberMainRequest(body, decision, retainReference = false) {
    if (!decision.mainPath && decision.provenance !== 'confirmed-main-request') return;
    const fingerprint = mainRequestFingerprint(body);
    if (!fingerprint) return;
    confirmedMainRequests.add(fingerprint);
    if (confirmedMainRequests.size > 8) confirmedMainRequests.delete(confirmedMainRequests.values().next().value);
    // SETTINGS_READY listeners share this outbound object. Keep its identity so
    // later listeners' edits do not invalidate provenance at the fetch boundary.
    if (retainReference) {
        mainRequestToken ||= globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
        body[MAIN_REQUEST_MARKER] = mainRequestToken;
        confirmedMainPayloads.add(body);
        if (confirmedMainPayloads.size > 8) confirmedMainPayloads.delete(confirmedMainPayloads.values().next().value);
    }
}

function activateMainRequest(decision) {
    if (!mainGenerationActive) {
        mainGenerationActive = true;
        observedGenerationType = decision.type;
        if (!generationChatSnapshot.length) generationChatSnapshot = captureConversationEvidence(getContext().chat);
    }
    const state = getChatState(false);
    if (state?.skipNextGeneration && !skipCurrentGeneration) {
        clearInjectedPrompt();
        mainGenerationActive = true;
        skipCurrentGeneration = true;
        state.skipNextGeneration = false;
        saveChatState();
        updateUi();
        globalThis.toastr?.info?.('이번 생성에서는 또또가 쉬어요. 다음 생성부터 자동으로 다시 켜져요.', '🌀또또');
    }
    return !skipCurrentGeneration;
}

function mainRequestDecision(body, callerStack = '') {
    // 100LOG and our Jev adapter use this same ST endpoint. They are utility
    // requests, even if an async stack happens to contain the main sender.
    if (body?.ttotto_jev_request === true || (body?.chat_completion_source === 'custom'
        && [JEV_URL, NANOGPT_JEV_URL].some(url => String(body.custom_url ?? '').startsWith(url)))) {
        return { eligible: false, reason: 'jev_utility_request', rawType: body.type };
    }
    const rawType = String(body?.type ?? '').trim().toLocaleLowerCase();
    const callerKind = stGenerationCallerKind(callerStack);
    const mainPath = callerKind === 'main';
    if (callerKind === 'auxiliary') return { eligible: false, reason: 'auxiliary_request_path', rawType };
    const fingerprint = mainRequestFingerprint(body);
    const confirmed = Boolean(mainRequestToken && body?.[MAIN_REQUEST_MARKER] === mainRequestToken)
        || Boolean(fingerprint) && (confirmedMainRequests.has(fingerprint)
        || [...confirmedMainPayloads].some(payload => mainRequestFingerprint(payload) === fingerprint));
    // Other extensions can send the same chat turn while normal generation is
    // active. Timing plus text alone must not authorize their auxiliary calls.
    if (!mainPath && !confirmed) return { eligible: false, reason: 'main_request_path_not_confirmed', rawType };
    if (rawType && !ALLOWED_GENERATION_TYPES.has(rawType)
        && !(rawType === 'quiet' && (mainPath || confirmed))) return { eligible: false, reason: 'auxiliary_type', rawType };
    if (!runtimeActive || !(mainGenerationActive || mainPath || confirmed)
        || skipCurrentGeneration) return { eligible: false, reason: 'no_active_main_generation', rawType };
    if (!Array.isArray(body?.messages)) return { eligible: false, reason: 'no_messages', rawType };
    // Proven ST main calls need no second text equality test. Translation,
    // macros, context truncation and continuation may change every chat turn.
    // Auxiliary calls were excluded above; timing/text alone never certifies one.
    return { eligible: true, reason: 'main_generation_confirmed', rawType, mainPath,
        provenance: mainPath ? 'st-main-generation' : 'confirmed-main-request',
        // quiet is the request/display mode, not an instruction to skip all
        // full-chat prompts. Preserve body.type and normalize only our own rules.
        type: ALLOWED_GENERATION_TYPES.has(rawType) ? rawType : observedGenerationType };
}

export function installPresetPlacementFetchHook() {
    if (typeof globalThis.fetch !== 'function') return;
    if (hasHookOwner(globalThis.fetch, FETCH_HOOK_OWNER)) return;
    const previousFetch = globalThis.fetch;
    const originalFetch = previousFetch.bind(globalThis);
    const wrappedFetch = async function ttottoPresetPlacementFetch(url, options, ...rest) {
        if (!runtimeActive) return originalFetch(url, options, ...rest);
        if (options?.[RESPONSE_GUARD_REQUEST]) return originalFetch(url, options, ...rest);
        let guardedBody = null;
        let guardedType = null;
        const requestInput = typeof Request !== 'undefined' && url instanceof Request;
        const urlText = typeof url === 'string' ? url : String(url?.url ?? url?.href ?? '');
        if (/\/api\/backends\/chat-completions\/generate(?:[?#]|$)/.test(urlText)
            && String(options?.method ?? (requestInput ? url.method : '')).toUpperCase() === 'POST') {
            // Capture before awaiting Request.clone().text(); async middleware
            // may otherwise hide Network > Initiator's exact sender chain.
            const callerStack = captureRequestStack();
            try {
                let serialized = options?.body ?? (requestInput ? await url.clone().text() : null);
                if (serialized instanceof ArrayBuffer || ArrayBuffer.isView(serialized)
                    || (typeof Blob !== 'undefined' && serialized instanceof Blob)) {
                    serialized = await new Response(serialized).text();
                }
                if (typeof serialized === 'string') {
                    const body = JSON.parse(serialized);
                    const decision = mainRequestDecision(body, callerStack);
                    if (Object.hasOwn(body, MAIN_REQUEST_MARKER)) {
                        delete body[MAIN_REQUEST_MARKER];
                        options = { ...options, body: JSON.stringify(body) };
                    }
                    if (decision.eligible && activateMainRequest(decision)) {
                        const type = decision.type;
                        guardedBody = body;
                        guardedType = type;
                        rememberMainRequest(body, decision);
                        preparePendingGroupsFromCurrentChat(type);
                        const expectedGroups = pendingPresetPromptGroups;
                        const result = applyPendingGroupsToFinalMessages(body.messages, 'fetch-final', true);
                        if (result) {
                            options = { ...options, body: JSON.stringify(body) };
                            rememberMainRequest(body, decision);
                            const sentContent = JSON.stringify(body.messages);
                            console.info(`${LOG_PREFIX} 전송 직전 태그 검사`, {
                                type: decision.rawType || '(없음)',
                                injectionType: type,
                                rawType: decision.rawType || '(없음)',
                                requestPath: decision.provenance,
                                mainRequestMatched: true,
                                fallbackUsed: result.missing.length > 0,
                                preset: result.inserted,
                                fallback: result.missing,
                                expected: expectedGroups.map((group) => group.key),
                                ban: sentContent.includes('<ttotto_anti_repetition>'),
                                echo: sentContent.includes('<ttotto_anti_echo>'),
                                metagaming: sentContent.includes('<ANTI_METAGAMING>'),
                                characterAi: sentContent.includes('<CHARACTER_KNOWLEDGE_AND_CONTEXT>'),
                            });
                        }
                    } else if (runtimeActive && (mainGenerationActive || quietGenerationCandidateActive)) {
                        console.debug(`${LOG_PREFIX} 전송 요청 제외`, skipCurrentGeneration
                            ? { eligible: false, reason: 'skip_once', rawType: decision.rawType } : decision);
                    }
                }
            } catch (error) {
                console.warn(`${LOG_PREFIX} 프리셋 위치 주입 처리 실패`, error);
                if (!guardedBody && stGenerationCallerKind(callerStack) === 'main'
                    && getSettings().responseGuardEnabled && getChatState(false)?.enabled && !skipCurrentGeneration) {
                    setPendingGuardReport('답변 표시 중단 · 본문 요청을 읽지 못함');
                    throw new GuardError('본문 요청을 읽지 못해 검수를 시작하지 못했어요. 요청을 그대로 통과시키지 않았어요.');
                }
            }
        }
        // Keep review separate from the permissive injection catch. Only the
        // guard can replay a complete reply after a review failure or deferral.
        if (guardedBody) {
            let plan;
            try { plan = createResponseGuardPlan(guardedBody, guardedType); }
            catch (error) {
                setPendingGuardReport('답변 표시 중단 · 검수 준비 실패');
                throw error;
            }
            if (plan) return guardMainResponse(url, options, rest, guardedBody, plan, originalFetch);
            setPendingGuardReport('검수 대상 없음 · 검수 미실행');
        }
        return originalFetch(url, options, ...rest);
    };
    Object.defineProperty(wrappedFetch, '__ttottoPresetPlacementHook', {
        value: true,
        configurable: false,
        enumerable: false,
        writable: false,
    });
    markHookOwner(wrappedFetch, previousFetch, FETCH_HOOK_OWNER);
    globalThis.fetch = wrappedFetch;
}

function readJevKey(provider = getSettings().jevProvider) {
    try { return globalThis.localStorage?.getItem(jevKeyStorage(provider))?.trim() || ''; }
    catch { return ''; }
}

function abortResponseGuards() {
    for (const controller of activeResponseGuards) controller.abort();
}

export function createResponseGuardPlan(body, type = observedGenerationType) {
    const settings = getSettings();
    const state = getChatState(false);
    if (!runtimeActive || skipCurrentGeneration || !settings.enabled || !state?.enabled
        || !settings.responseGuardEnabled || !ALLOWED_GENERATION_TYPES.has(type)) return null;
    const context = getContext();
    const activeCharacter = context.characters?.[Number(context.characterId)];
    const identity = resolveCharacterIdentity({ name: body.char_name || context.name2,
        original_avatar: activeCharacter?.avatar }, context, settings);
    const analysis = analyzeCurrentChat(false);
    const permanent = analysis.patterns.filter(x => x.source === 'pinned');
    const detected = analysis.patterns.filter(x => x.source !== 'pinned')
        .slice(0, Math.max(1, Number(settings.maxInjectedPatterns) || 6));
    const relevant = [...permanent, ...detected].filter(x => !x.characterUuid || x.characterUuid === identity?.uuid);
    const rules = settings.responseGuardBan ? relevant.map(x => ({
        label: x.label,
        instruction: [x.instruction, x.source !== 'pinned' ? repetitionScopeInstruction(settings.repetitionExclusions) : ''].filter(Boolean).join('\n'),
        repetition: x.source !== 'pinned',
        scope: x.kind === 'permanent-term' ? 'all narration and all dialogue'
            : `${x.scope}${x.speaker ? ` by ${x.speaker}` : ''}`,
        term: x.kind === 'permanent-term' ? String(x.example ?? '') : '',
    })).filter(x => x.instruction) : [];
    const echo = Boolean(JEV_ECHO_REVIEW_AVAILABLE && type !== 'continue' && settings.responseGuardEcho && isEchoPreventionEnabled(settings)
        && chatHasUserTurn(context.chat));
    let userText = '';
    if (echo) {
        const evidence = [...generationChatSnapshot, ...captureConversationEvidence(context.chat)]
            .filter(x => x.role === 'user');
        // Use what the main AI actually receives, not a translator's profile
        // request or a last-position user-role jailbreak prompt.
        const match = [...body.messages].reverse().find(message => message?.role === 'user'
            && evidence.some(item => {
                const text = normalizePromptWhitespace(requestMessageText(message));
                return text === item.text || (context.name1 && text === `${context.name1}: ${item.text}`);
            }));
        if (!match) throw new GuardError('AI에 전달된 직전 유저 턴을 확인하지 못해 에코 검수를 중단했어요.');
        userText = stripNonProse(requestMessageText(match), settings, { clip: false });
    }
    if (!rules.length && (!echo || !userText.trim())) return null;
    return { rules, terms: rules.filter(x => x.term), userText, echo,
        repetitionExclusions: structuredClone(settings.repetitionExclusions),
        strongEcho: Boolean(settings.echoPreventionStrong),
        maxRewrites: settings.responseGuardMaxRewrites,
        minConfidence: settings.responseGuardMinConfidence,
        generationType: type,
        chatIdentity: getChatIdentity(),
        chatFile: context.chatId, characterAvatar: activeCharacter?.avatar,
    };
}

function renderResponseGuardReport(report = getChatState(false)?.responseGuardReport) {
    if (!uiReady || !isUiVisible() || document.getElementById('ttotto-panel-patterns')?.hidden) return;
    const element = document.getElementById('ttotto-response-guard-status');
    if (!element) return;
    element.hidden = !report;
    if (report) element.textContent = report.error
        ? `${report.stage} · 수정 요청 ${report.attempt || 0}회 · ${report.error}`
        : `${report.stage} · 수정 요청 ${report.attempt || 0}회${report.targetCount ? ` · 수정 대상 ${report.targetCount}곳` : ''}${report.labels?.length ? ` · ${report.labels.join(', ')}` : ''}`;
}

function setPendingGuardReport(stage, onlyPending = false) {
    const settings = getSettings();
    const owner = getChatState(false);
    if (!runtimeActive || !settings.enabled || !settings.responseGuardEnabled || !owner?.enabled) return;
    if (onlyPending && owner.responseGuardReport?.stage !== '검수 대기 · 본문 요청 확인 중') return;
    owner.responseGuardReport = { at: Date.now(), stage, attempt: 0 };
    saveChatState();
    renderResponseGuardReport(owner.responseGuardReport);
}

async function guardMainResponse(url, options, rest, body, plan, originalFetch, resume = null) {
    // Unsupported review formats still use the original generation path. Do
    // not open review/notification sessions or consume Relay's native ticket.
    const skipReason = responseGuardSkipReason(body);
    if (skipReason) {
        setPendingGuardReport(`검수 건너뜀 · ${skipReason}`);
        console.info(`${LOG_PREFIX} 표시 전 검수 제외`, {
            reason: skipReason, multipleReplies: Number(body.n || 1) > 1,
            requestImages: Boolean(body.request_images),
        });
        return originalFetch(url, options, ...rest);
    }
    // One native reply, including its actual rewrites. JEV/helper calls below
    // deliberately stay outside this session and do not occupy relay slots.
    const relay = resume?.session || (globalThis.sillyRelayReplies?.apiVersion === 1
        ? globalThis.sillyRelayReplies.begin({ owner: 'ttotto', checkpoint: { plan, attempt: 0 } }) : null);
    const controller = new AbortController();
    const requestSignal = options?.signal ?? (typeof Request !== 'undefined' && url instanceof Request ? url.signal : null);
    const abort = () => controller.abort();
    requestSignal?.addEventListener('abort', abort, { once: true });
    if (requestSignal?.aborted) controller.abort();
    const notification = globalThis.sillyPopNotifications?.apiVersion === 1
        ? globalThis.sillyPopNotifications.beginReview('ttotto', { type: plan.generationType || body.type || 'normal', signal: controller.signal }) : null;
    activeResponseGuards.add(controller);
    const report = { at: Date.now(), stage: '검수 준비', attempt: 0 };
    const update = (patch) => {
        Object.assign(report, patch);
        if (plan.chatIdentity !== getChatIdentity()) return;
        const owner = getChatState(false);
        if (owner) { owner.responseGuardReport = { ...report }; saveChatState(); }
        renderResponseGuardReport(report);
        console.info(`${LOG_PREFIX} 표시 전 검수`, { stage: report.stage, attempt: report.attempt });
    };
    try {
        const provider = getSettings().jevProvider;
        const key = readJevKey(provider);
        const checkContext = () => {
            if (!runtimeActive || plan.chatIdentity !== getChatIdentity()
                || !getSettings().responseGuardEnabled || !getChatState(false)?.enabled) controller.abort();
            if (controller.signal.aborted) throw new DOMException('또또 검수를 중단했어요.', 'AbortError');
        };
        checkContext();
        const response = await runResponseGuard({
            body, plan, signal: controller.signal,
            initialResponse: resume?.response || null,
            startAttempt: resume?.attempt || 0,
            send: async (next, signal) => {
                checkContext();
                let init = { ...options, [RESPONSE_GUARD_REQUEST]: true,
                    method: 'POST', body: JSON.stringify(next), signal };
                if (notification) init = notification.defer(init);
                return relay ? relay.fetch(url, init, originalFetch) : originalFetch(url, init, ...rest);
            },
            judge: async (state, questions, signal) => {
                checkContext();
                if (!key) throw new GuardError('Jev 키가 없어 의미 검수를 건너뛰었어요. 금지어 직접 검사는 수행했어요.');
                return requestJev(state, questions, { key, provider, signal,
                    fetcher: globalThis.fetch.bind(globalThis), headers: getContext().getRequestHeaders?.() });
            },
            clean: stripBanCounterText,
            exactMatch: containsExactBanTerm,
            onStatus: (patch) => {
                checkContext();
                relay?.checkpoint?.({ plan, attempt: patch.attempt ?? report.attempt });
                update(patch);
            },
        });
        checkContext();
        relay?.complete(response);
        notification?.finish();
        return response;
    } catch (error) {
        notification?.cancel();
        const cancelled = controller.signal.aborted || error?.name === 'AbortError';
        if (cancelled) relay?.cancel();
        else relay?.complete();
        update({ stage: cancelled ? '검수 중단' : '답변 표시 중단', error: cancelled ? '' : String(error.message || '검수 실패') });
        // Generation/guard failures belong in the status report. Do not
        // duplicate ST/provider errors in a toast under the extension name.
        throw error;
    } finally {
        activeResponseGuards.delete(controller);
        requestSignal?.removeEventListener('abort', abort);
    }
}

// The snapshot contains rules and the original generation payload, never the
// JEV key. Reloads use the retained response as the first candidate; only an
// actual violation can request another rewrite.
globalThis.sillyRelayReviewers ||= Object.create(null);
globalThis.sillyRelayReviewers.ttotto = {
    async resume({ body, checkpoint, response, session }) {
        let plan = checkpoint?.plan;
        const ctx = getContext();
        if (!plan || plan.chatFile !== ctx.chatId
            || plan.characterAvatar !== ctx.characters?.[ctx.characterId]?.avatar) throw new GuardError('원래 채팅의 또또 검수 정보를 확인하지 못했어요.');
        plan = { ...plan, chatIdentity: getChatIdentity() };
        if (!Number.isInteger(checkpoint.attempt) || checkpoint.attempt < 0 || checkpoint.attempt > plan.maxRewrites) {
            throw new GuardError('또또 검수 재작성 횟수를 확인하지 못했어요.');
        }
        // A previous translation ticket describes the retained candidate only.
        // A real rewrite is translated from its new final source on receive.
        body = structuredClone(body);
        delete body.__verba_server_ticket;
        const upstream = globalThis.fetch.bind(globalThis);
        return guardMainResponse('/api/backends/chat-completions/generate', {
            method: 'POST', headers: getContext().getRequestHeaders?.(),
        }, [], body, plan, upstream, { session, response, attempt: checkpoint.attempt });
    },
};

function buildSmartInput(messages) {
    const settings = getSettings();
    const selected = messages.slice(-Math.min(12, messages.length));
    return selected.map((message, index) => {
        const { narration, dialogue } = splitDialogueAndNarration(message.text, settings);
        const narrationText = narration.join(' ').slice(0, 1100);
        const dialogueText = dialogue.join(' / ').slice(0, 900);
        return [
            `[M${index + 1} | character_uuid=${message.characterUuid} | speaker=${message.speaker}]`,
            narrationText ? `NARRATION: ${narrationText}` : '',
            dialogueText ? `DIALOGUE: ${dialogueText}` : '',
        ].filter(Boolean).join('\n');
    }).join('\n\n');
}

function smartPromptMessages(messages) {
    const system = `You analyze repetitive prose habits in roleplay assistant outputs. Return JSON only, with no markdown.\n\nSchema:\n{"patterns":[{"character_uuid":"copy the exact UUID from the analyzed messages","scope":"narration|dialogue","speaker":"speaker name or empty","label":"short Korean UI label","instruction":"concise English instruction for the next creative-writing response","examples":["short exact excerpts"],"count":3,"confidence":0.0}]}\n\nRules:\n- Find expressions, semantic reaction beats, dialogue responses, dialogue endings, question forms, or sentence structures repeated in at least 3 different message IDs belonging to the same character_uuid.\n- Never combine messages that have different character_uuid values, even when their speaker names are identical.\n- Copy the exact character_uuid into every returned pattern.\n- Analyze dialogue separately for each speaker.\n- Do not flag names, plot facts, necessary terminology, pronouns, ordinary function words, or intentional character voice by itself.\n- Do flag a character's catchphrase only when it is functioning as repetitive filler rather than meaningful characterization.\n- Instructions must demand genuinely different construction, not synonym substitution.\n- Preserve characterization, relationship dynamics, plot, tone, intensity, and explicitness. Only vary wording and sentence construction.\n- Return at most 6 high-confidence patterns. If none qualify, return {"patterns":[]}.`;
    const user = `Inspect only the assistant outputs below. Message IDs are M1, M2, etc.\n\n${buildSmartInput(messages)}`;
    return [
        { role: 'system', content: system },
        { role: 'user', content: user },
    ];
}

function parseSmartResponse(text, messages) {
    const clean = String(text ?? '').replace(/```(?:json)?/gi, '').replace(/```/g, '').trim();
    const start = clean.indexOf('{');
    const end = clean.lastIndexOf('}');
    if (start < 0 || end <= start) throw new Error('정밀 분석 응답에 JSON 객체가 없습니다.');
    const parsed = JSON.parse(clean.slice(start, end + 1));
    const patterns = Array.isArray(parsed?.patterns) ? parsed.patterns : [];
    const knownUuids = new Set(messages.map((message) => message.characterUuid).filter(Boolean));
    const speakerUuids = new Map();
    for (const message of messages) {
        if (!speakerUuids.has(message.speaker)) speakerUuids.set(message.speaker, new Set());
        speakerUuids.get(message.speaker).add(message.characterUuid);
    }
    return patterns.map((raw, index) => {
        const declared = String(raw?.character_uuid ?? raw?.characterUuid ?? '');
        let characterUuid = knownUuids.has(declared) ? declared : '';
        if (!characterUuid && knownUuids.size === 1) characterUuid = [...knownUuids][0];
        if (!characterUuid) {
            const matches = speakerUuids.get(String(raw?.speaker ?? ''));
            if (matches?.size === 1) characterUuid = [...matches][0];
        }
        if (!characterUuid) return null;
        return normalizeSmartPattern({ ...raw, characterUuid }, index);
    }).filter(Boolean).slice(0, 6);
}

// 백엔드가 토큰 상한 값을 거부한 오류인지 (Gemini: "supported range is from 1 to 65537" 등)
function isTokenLimitError(error) {
    return /max_?output_?tokens|max_tokens|maxOutputTokens|supported range|output token/i.test(String(error?.message ?? error ?? ''));
}

// 공통 보조 AI 호출 — 상한을 거부하는 백엔드를 만나면 더 작은 값으로 자동 재시도
async function sendAiRequest(profileId, prompt, maxTokens, signal) {
    const context = getContext();
    const ladder = [...new Set([maxTokens, 20000, 8000, 4000].filter((value) => Number(value) > 0))];
    let lastError;
    for (const tokens of ladder) {
        try {
            if (profileId) {
                const service = context.ConnectionManagerRequestService;
                if (!service || typeof service.sendRequest !== 'function') {
                    throw new Error('Connection Profiles 서비스를 사용할 수 없습니다.');
                }
                const result = await service.sendRequest(profileId, prompt, tokens, {
                    stream: false,
                    signal,
                    extractData: true,
                });
                if (typeof result === 'string') return result;
                if (result && typeof result.content === 'string') return result.content;
                throw new Error('연결 프로필이 텍스트를 반환하지 않았습니다.');
            }
            if (typeof context.generateRaw !== 'function') {
                throw new Error('현재 연결을 통한 백그라운드 생성을 사용할 수 없습니다.');
            }
            return await context.generateRaw({ prompt, responseLength: tokens, trimNames: false, signal });
        } catch (error) {
            lastError = error;
            if (error?.name === 'AbortError' || !isTokenLimitError(error)) throw error;
            console.warn(`${LOG_PREFIX} 토큰 상한 ${tokens}이(가) 거부됨 — 더 작은 값으로 재시도합니다.`);
        }
    }
    throw lastError;
}

async function requestSmartAnalysis(messages, signal) {
    const settings = getSettings();
    const prompt = smartPromptMessages(messages);
    const profileId = String(settings.smartProfileId ?? '').trim();
    const maxTokens = Number(settings.smartMaxTokens) || DEFAULT_SETTINGS.smartMaxTokens;
    return sendAiRequest(profileId, prompt, maxTokens, signal);
}

async function runSmartAnalysis({ manual = false } = {}) {
    const settings = getSettings();
    const state = getChatState();
    if (!runtimeActive || !settings.enabled || !state?.enabled || smartRunning) return false;
    if (!settings.smartAnalysis) {
        if (manual) toastr.info('설정에서 AI 정밀 분석을 먼저 켜주세요.', '🌀또또');
        return false;
    }

    const messages = collectAssistantMessages();
    const assistantTotal = countAssistantMessages();
    const chatIdentity = getChatIdentity();
    const metadata = getContext().chatMetadata;
    const revision = smartRevision;
    const exclusionKey = repetitionExclusionKey(settings.repetitionExclusions);
    const messageFingerprint = fingerprintMessages(messages);
    if (messages.length < 3) {
        if (manual) toastr.info('정밀 분석에는 AI 답변이 최소 3개 필요해요.', '🌀또또');
        return false;
    }

    smartRunning = true;
    smartAbortController?.abort();
    const controller = new AbortController();
    smartAbortController = controller;
    const isCurrent = () => !controller.signal.aborted && runtimeActive
        && getSettings().enabled && getSettings().smartAnalysis
        && chatIdentity === getChatIdentity() && getContext().chatMetadata === metadata
        && getChatState(false) === state && state.enabled && smartRevision === revision
        && fingerprintMessages(collectAssistantMessages()) === messageFingerprint
        && repetitionExclusionKey(getSettings().repetitionExclusions) === exclusionKey;
    updateUi();

    try {
        const response = await requestSmartAnalysis(messages, controller.signal);
        if (!isCurrent()) return false;
        const patterns = parseSmartResponse(response, messages);
        state.smart = {
            fingerprint: fingerprintMessages(messages),
            repetitionExclusionKey: exclusionKey,
            messageKeys: messages.map((message) => message.key),
            patterns,
            lastAssistantCount: messages.length,
            lastAssistantTotal: assistantTotal,
            lastRunAt: Date.now(),
            error: '',
            stale: false,
        };
        saveChatState();
        invalidateAnalysis();
        analyzeCurrentChat(true);
        if (manual) toastr.success(`정밀 분석 완료: ${patterns.length}개 패턴`, '🌀또또');
        return true;
    } catch (error) {
        if (error?.name === 'AbortError' || !isCurrent()) return false;
        console.error(`${LOG_PREFIX} 정밀 분석 실패`, error);
        state.smart.error = String(error?.message ?? error);
        saveChatState();
        return false;
    } finally {
        smartRunning = false;
        smartAbortController = null;
        if (runtimeActive) updateUi();
    }
}

function scheduleSmartAnalysis({ force = false } = {}) {
    smartForcePending ||= force;
    clearTimeout(smartTimer);
    smartTimer = setTimeout(() => {
        const forceNow = smartForcePending;
        smartForcePending = false;
        const settings = getSettings();
        const state = getChatState(false);
        if (!runtimeActive || !settings.enabled || !settings.smartAnalysis || !state?.enabled) return;
        if (smartRunning) {
            scheduleSmartAnalysis({ force: forceNow });
            return;
        }
        const total = countAssistantMessages();
        const lastTotal = Number(state.smart?.lastAssistantTotal) || 0;
        if (shouldRunSmartAnalysis(total, lastTotal, settings.smartInterval, forceNow)) {
            void runSmartAnalysis({ manual: false });
        }
    }, 900);
}

function markSmartResultsStale() {
    smartRevision += 1;
    smartAbortController?.abort();
    const state = getChatState(false);
    if (!state?.smart) return;
    state.smart.stale = true;
    state.smart.error = '';
    saveChatState();
}

function scheduleAnalysis({ smart = false, forceSmart = false, delay = 250 } = {}) {
    forceSmartOnNextAnalysis ||= forceSmart;
    clearTimeout(analysisTimer);
    analysisTimer = setTimeout(() => {
        if (!runtimeActive) return;
        const forceSmartNow = forceSmartOnNextAnalysis;
        forceSmartOnNextAnalysis = false;
        const settings = getSettings();
        const state = settings.enabled ? getChatState() : getChatState(false);
        if (!settings.enabled || !state?.enabled) {
            invalidateAnalysis();
            updateUi(EMPTY_ANALYSIS);
            return;
        }
        invalidateAnalysis();
        const analysis = analyzeCurrentChat(true);
        updateUi(analysis);
        if (smart) scheduleSmartAnalysis({ force: forceSmartNow });
    }, delay);
}

function setTab(tabName) {
    if (!uiReady) return;
    // The extension drawer is settings-only; the chat popup keeps both tabs.
    if (!document.getElementById('ttotto-settings')?.classList.contains('ttotto-in-popup')) tabName = 'settings';
    document.querySelectorAll('#ttotto-settings [data-ttotto-tab]').forEach((button) => {
        const active = button.dataset.ttottoTab === tabName;
        button.classList.toggle('is-active', active);
        button.setAttribute('aria-selected', String(active));
    });
    document.getElementById('ttotto-panel-patterns').hidden = tabName !== 'patterns';
    document.getElementById('ttotto-panel-settings').hidden = tabName !== 'settings';
}

function makeBadge(text, className = '') {
    const badge = document.createElement('span');
    badge.className = `ttotto-scope-badge ${className}`.trim();
    badge.textContent = text;
    return badge;
}

function patternEvidence(pattern) {
    const messages = analysisCache?.messages ?? [];
    const examples = (pattern.examples ?? [pattern.example]).filter(Boolean).map(String);
    const results = [];
    for (const example of examples) {
        const message = messages.find((item) => item.characterUuid === pattern.characterUuid
            && (item.text.includes(example) || tokenSimilarity(item.text, example) >= 0.72));
        if (!message) continue;
        if (results.some((item) => item.key === message.key)) continue;
        results.push({
            key: message.key,
            chatIndex: Number.isInteger(message.chatIndex) ? message.chatIndex : null,
            fromMemory: Boolean(message.fromMemory),
            snippet: example.slice(0, 180),
        });
    }
    return results.slice(0, 3);
}

function jumpToMessage(chatIndex) {
    if (!Number.isInteger(chatIndex)) return;
    const target = document.querySelector(`.mes[mesid="${chatIndex}"]`);
    if (!target) {
        toastr.info('현재 화면에서 그 메시지를 찾지 못했어요.', '🌀또또');
        return;
    }
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    target.classList.remove('ttotto-message-flash');
    void target.offsetWidth;
    target.classList.add('ttotto-message-flash');
    setTimeout(() => target.classList.remove('ttotto-message-flash'), 1600);
}

function renderPatterns(patterns) {
    const list = document.getElementById('ttotto-pattern-list');
    const empty = document.getElementById('ttotto-empty');
    if (!list || !empty) return;
    list.replaceChildren();

    for (const pattern of patterns) {
        const article = document.createElement('article');
        article.className = 'ttotto-pattern';

        const head = document.createElement('div');
        head.className = 'ttotto-pattern-head';
        const title = document.createElement('div');
        title.className = 'ttotto-pattern-title';
        const name = document.createElement('div');
        name.className = 'ttotto-pattern-name';
        name.textContent = pattern.label;
        const example = document.createElement('div');
        example.className = 'ttotto-pattern-example';
        example.textContent = pattern.example ? `“${pattern.example}”` : pattern.instruction;
        title.append(name, example);
        const badgeText = pattern.source === 'pinned'
            ? (pattern.kind === 'permanent-term' ? '금지어' : '구조')
            : (pattern.scope === 'dialogue' ? '대사' : '서술');
        const badge = makeBadge(badgeText);
        const side = document.createElement('div');
        side.className = 'ttotto-pattern-side';
        side.append(badge);
        head.append(title, side);

        const meta = document.createElement('div');
        meta.className = 'ttotto-pattern-meta';
        const source = pattern.source === 'pinned' ? '영구 금지' : pattern.source === 'smart' ? 'AI 정밀' : '로컬';
        const speaker = pattern.scope === 'dialogue' && pattern.speaker ? ` · ${pattern.speaker}` : '';
        meta.textContent = pattern.source === 'pinned'
            ? `· ${source}${speaker} · 매 생성에 주입`
            : `${pattern.count}개 답변에서 감지 · ${source}${speaker}`;

        if (pattern.source === 'pinned') {
            const detailRow = document.createElement('div');
            detailRow.className = 'ttotto-pattern-detail-row';
            detailRow.append(example, meta);
            title.append(detailRow);
        }

        const evidenceItems = patternEvidence(pattern);
        let evidence = null;
        if (evidenceItems.length) {
            evidence = document.createElement('details');
            evidence.className = 'ttotto-evidence';
            const summary = document.createElement('summary');
            summary.textContent = `왜 잡혔지? 예시 ${evidenceItems.length}개`;
            evidence.append(summary);
            for (const item of evidenceItems) {
                const row = document.createElement('div');
                row.className = 'ttotto-evidence-row';
                if (item.chatIndex !== null) {
                    const jump = document.createElement('button');
                    jump.type = 'button';
                    jump.className = 'menu_button ttotto-evidence-jump';
                    jump.textContent = `#${item.chatIndex + 1}`;
                    jump.addEventListener('click', () => jumpToMessage(item.chatIndex));
                    row.append(jump);
                } else {
                    row.append(makeBadge('지난 채팅'));
                }
                const snippet = document.createElement('span');
                snippet.className = 'ttotto-evidence-snippet';
                snippet.textContent = `“${item.snippet}”`;
                row.append(snippet);
                evidence.append(row);
            }
        }

        const actions = document.createElement('div');
        actions.className = 'ttotto-pattern-actions';
        if (pattern.source === 'pinned') {
            const unpin = document.createElement('button');
            unpin.type = 'button';
            unpin.className = 'menu_button ttotto-pattern-unpin';
            unpin.textContent = pattern.characterUuid ? '영구 금지 해제' : '전역 금지 삭제';
            unpin.addEventListener('click', () => {
                if (pattern.characterUuid) {
                    removePermanentBan(pattern.characterUuid, pattern.banId);
                } else if (pattern.kind === 'permanent-term') {
                    removeGlobalBan(pattern.example);
                } else {
                    removeGlobalStructureBan(pattern.instruction);
                }
                invalidateAnalysis();
                updateUi();
            });
            side.append(unpin);
        } else {
            const pin = document.createElement('button');
            pin.type = 'button';
            pin.className = 'menu_button';
            pin.textContent = '📌 계속 금지';
            pin.addEventListener('click', () => {
                if (!pinPattern(pattern)) {
                    toastr.error('이 패턴을 영구 금지로 저장하지 못했어요.', '🌀또또');
                    return;
                }
                invalidateAnalysis();
                updateUi();
                toastr.success('이 캐릭터에게 계속 금지했어요.', '🌀또또');
            });
            const allow = document.createElement('button');
            allow.type = 'button';
            allow.className = 'menu_button';
            allow.textContent = '이 패턴 허용';
            allow.addEventListener('click', () => ignorePattern(pattern));
            actions.append(pin, allow);
        }

        article.append(head);
        if (pattern.source !== 'pinned') article.append(meta);
        if (evidence) article.append(evidence);
        if (actions.childElementCount) article.append(actions);
        list.append(article);
    }

    empty.hidden = patterns.length !== 0;
    list.hidden = patterns.length === 0;
}

function ignorePattern(pattern) {
    const allowance = getCharacterAllowance(pattern.characterUuid);
    if (!allowance) {
        toastr.error('이 패턴의 캐릭터 UUID를 확인할 수 없어 허용하지 않았어요.', '🌀또또');
        return;
    }
    if (!allowance.ignoredKeys.includes(pattern.key)) allowance.ignoredKeys.push(pattern.key);
    allowance.ignoredKeys = allowance.ignoredKeys.slice(-200);
    if (!allowance.ignoredPatterns.some((ignored) => ignored?.key === pattern.key)) {
        allowance.ignoredPatterns.push(ignoredDescriptor(pattern));
    }
    allowance.ignoredPatterns = allowance.ignoredPatterns.slice(-200);
    saveSettings();
    invalidateAnalysis();
    updateUi(analyzeCurrentChat(true));
}

function updateSmartStatus(state) {
    const element = document.getElementById('ttotto-smart-status');
    if (!element) return;
    const settings = getSettings();
    if (smartRunning) {
        element.hidden = false;
        element.textContent = '정밀 분석 중이에요. 채팅 화면은 그대로 사용할 수 있어요.';
        return;
    }
    if (state?.smart?.error) {
        element.hidden = false;
        element.textContent = `마지막 정밀 분석 실패: ${state.smart.error}`;
        return;
    }
    if (settings.smartAnalysis && state?.smart?.lastRunAt) {
        const count = state.smart.patterns?.length ?? 0;
        element.hidden = false;
        element.textContent = `정밀 분석 결과 ${count}개가 현재 감지 목록에 반영돼요.`;
        return;
    }
    element.hidden = true;
}

export function addGlobalBan(rawTerm) {
    const term = cleanBanTerm(rawTerm);
    if (!term) return { ok: false, reason: '금지어는 1~80자로 입력해 주세요.' };
    const settings = getSettings();
    if (settings.globalBans.some((item) => cleanBanTerm(item).toLocaleLowerCase() === term.toLocaleLowerCase())) {
        return { ok: false, reason: '이미 등록된 전역 금지어예요.' };
    }
    if (settings.globalBans.length >= 100) return { ok: false, reason: '전역 금지어는 최대 100개까지 저장할 수 있어요.' };
    settings.globalBans.push(term);
    settings.globalBanIds[normalizedBanTermKey(term)] = newBanRegistrationId('global', normalizedBanTermKey(term));
    let removedCharacterDuplicates = 0;
    const key = normalizedBanTermKey(term);
    for (const [uuid, rawBans] of Object.entries(settings.characterBans)) {
        if (!Array.isArray(rawBans)) continue;
        const kept = rawBans.filter((ban) => {
            const duplicate = ban?.type === 'term' && normalizedBanTermKey(ban.term) === key;
            if (duplicate) {
                removedCharacterDuplicates += 1;
                resetOffense(ban.term, uuid, String(ban.id ?? ''));
            }
            return !duplicate;
        });
        if (kept.length !== rawBans.length) settings.characterBans[uuid] = kept;
    }
    saveSettings();
    return { ok: true, removedCharacterDuplicates };
}

export function removeGlobalBan(rawTerm) {
    const key = normalizedBanTermKey(rawTerm);
    if (!key) return false;

    // getSettings() replaces the top-level settings object on every call.
    // Do not call globalBanIdFor() here: it calls getSettings() again and would
    // leave us mutating a stale object, which made global bans reappear after deletion.
    const settings = getSettings();
    const storedTerm = settings.globalBans.find((item) => normalizedBanTermKey(item) === key);
    if (storedTerm === undefined) return false;
    const banId = String(settings.globalBanIds[key] ?? '');
    resetOffense(cleanBanTerm(storedTerm) || cleanBanTerm(rawTerm), '', banId);

    // Re-acquire the active object in case another state helper replaced it.
    const activeSettings = getSettings();
    activeSettings.globalBans = activeSettings.globalBans.filter((item) => normalizedBanTermKey(item) !== key);
    delete activeSettings.globalBanIds[key];
    saveSettings();
    return true;
}

function addGlobalStructureBan(payload) {
    const instruction = String(payload?.instruction ?? '').trim().slice(0, 500);
    if (!instruction) return { ok: false, reason: '구조 설명이 비어 있어요.' };
    const settings = getSettings();
    if (settings.globalStructureBans.some((ban) => ban.instruction === instruction)) {
        return { ok: false, reason: '이미 등록된 전역 구조 금지예요.' };
    }
    if (settings.globalStructureBans.length >= 100) return { ok: false, reason: '전역 구조 금지는 최대 100개까지 저장할 수 있어요.' };
    settings.globalStructureBans.push({
        label: String(payload?.label ?? '구조 금지').slice(0, 100),
        instruction,
        example: String(payload?.example ?? '').slice(0, 200),
        createdAt: Date.now(),
    });
    saveSettings();
    return { ok: true };
}

function removeGlobalStructureBan(instruction) {
    const settings = getSettings();
    settings.globalStructureBans = settings.globalStructureBans.filter((ban) => ban.instruction !== instruction);
    saveSettings();
}

function createBanInfo(label, metaText, offenseRecord = null) {
    const copy = document.createElement('div');
    copy.className = 'ttotto-ban-copy';
    const titleRow = document.createElement('div');
    titleRow.className = 'ttotto-ban-title-row';
    const name = document.createElement('strong');
    name.className = 'ttotto-ban-name';
    name.textContent = label;
    titleRow.append(name);

    const evidence = Array.isArray(offenseRecord?.evidence) ? offenseRecord.evidence : [];
    if (evidence.length) {
        const badge = document.createElement('span');
        badge.className = 'ttotto-offense-badge';
        badge.textContent = `🔥 본문 ${evidence.length}개 답변`;
        titleRow.append(badge);
    }

    const meta = document.createElement('small');
    meta.className = 'ttotto-ban-meta';
    meta.textContent = metaText;
    const metaRow = document.createElement('div');
    metaRow.className = 'ttotto-ban-meta-row';
    metaRow.append(meta);
    copy.append(titleRow, metaRow);

    const latest = evidence.at(-1);
    if (latest?.snippet) {
        const canJump = latest.chatIndex !== null;
        const proof = document.createElement(canJump ? 'button' : 'span');
        proof.className = 'ttotto-offense-proof';
        proof.textContent = `${canJump ? `#${latest.chatIndex + 1} ` : ''}“${latest.snippet}”`;
        if (canJump) {
            proof.type = 'button';
            proof.title = '감지된 원문 메시지로 이동';
            proof.addEventListener('click', () => jumpToMessage(latest.chatIndex));
        }
        copy.append(proof);
    }
    return copy;
}

function createBanActions(...buttons) {
    const actions = document.createElement('div');
    actions.className = 'ttotto-ban-actions';
    actions.append(...buttons.filter(Boolean));
    return actions;
}

function appendBanActions(info, actions) {
    info.querySelector('.ttotto-ban-meta-row')?.append(actions);
    return info;
}

function renderGlobalBans() {
    const list = document.getElementById('ttotto-global-ban-list');
    if (!list) return;
    list.replaceChildren();
    const bans = getSettings().globalBans;
    for (const term of bans) {
        const row = document.createElement('div');
        row.className = 'ttotto-ban-item';
        const banId = globalBanIdFor(term);
        const offenses = offenseCountFor(cleanBanTerm(term), '', banId);
        const record = offenseRecordFor(cleanBanTerm(term), '', banId);
        const info = createBanInfo(term, '전역 금지어 · 모든 캐릭터 · 매 생성', record);
        const reset = document.createElement('button');
        reset.type = 'button';
        reset.className = 'menu_button';
        reset.textContent = '초기화';
        reset.hidden = !offenses;
        reset.addEventListener('click', () => {
            resetOffense(term, '', banId);
            invalidateAnalysis();
            updateUi();
        });
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'menu_button';
        remove.textContent = '삭제';
        remove.addEventListener('click', () => {
            removeGlobalBan(term);
            invalidateAnalysis();
            updateUi();
        });
        row.append(appendBanActions(info, createBanActions(reset, remove)));
        list.append(row);
    }
    for (const ban of getSettings().globalStructureBans) {
        const row = document.createElement('div');
        row.className = 'ttotto-ban-item';
        const info = createBanInfo(ban.label, '전역 구조 금지 · 모든 캐릭터 · 매 생성');
        info.title = ban.instruction;
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'menu_button';
        remove.textContent = '삭제';
        remove.addEventListener('click', () => {
            removeGlobalStructureBan(ban.instruction);
            invalidateAnalysis();
            updateUi();
        });
        row.append(appendBanActions(info, createBanActions(remove)));
        list.append(row);
    }
    if (!bans.length && !getSettings().globalStructureBans.length) {
        const empty = document.createElement('small');
        empty.textContent = '등록된 전역 금지가 아직 없어요.';
        list.append(empty);
    }
}

function renderBanManager() {
    renderGlobalBans();
    const select = document.getElementById('ttotto-ban-character');
    const list = document.getElementById('ttotto-ban-list');
    const add = document.getElementById('ttotto-add-ban');
    if (!select || !list || !add) return;
    const previous = select.value;
    const options = currentCharacterOptions();
    select.replaceChildren();
    for (const item of options) {
        const option = document.createElement('option');
        option.value = item.uuid;
        option.textContent = item.label;
        select.append(option);
    }
    if (previous && options.some((item) => item.uuid === previous)) select.value = previous;
    const uuid = select.value;
    add.disabled = !uuid;
    list.replaceChildren();
    if (!uuid) {
        const empty = document.createElement('small');
        empty.textContent = '채팅을 열면 캐릭터를 고를 수 있어요.';
        list.append(empty);
        return;
    }
    const bans = getCharacterBans(uuid, false);
    for (const ban of bans) {
        const row = document.createElement('div');
        row.className = 'ttotto-ban-item';
        const offenses = ban.type === 'term' ? offenseCountFor(ban.term, uuid, String(ban.id ?? '')) : 0;
        const record = ban.type === 'term' ? offenseRecordFor(ban.term, uuid, String(ban.id ?? '')) : null;
        const info = createBanInfo(
            ban.type === 'term' ? ban.term : ban.label,
            ban.type === 'term' ? '캐릭터 금지어 · 매 생성' : '캐릭터 구조 금지 · 매 생성',
            record,
        );
        if (ban.type !== 'term' && ban.instruction) info.title = ban.instruction;
        const reset = document.createElement('button');
        reset.type = 'button';
        reset.className = 'menu_button';
        reset.textContent = '초기화';
        reset.hidden = !offenses;
        reset.addEventListener('click', () => {
            resetOffense(ban.term, uuid, String(ban.id ?? ''));
            invalidateAnalysis();
            updateUi();
        });
        const promote = document.createElement('button');
        promote.type = 'button';
        promote.className = 'menu_button';
        promote.textContent = '전역으로';
        promote.title = '이 항목을 전역 금지로 옮겨요 (모든 캐릭터·채팅에 적용)';
        promote.addEventListener('click', () => {
            const result = ban.type === 'term'
                ? addGlobalBan(ban.term)
                : addGlobalStructureBan({ label: ban.label, instruction: ban.instruction, example: ban.examples?.[0] ?? '' });
            const alreadyGlobal = !result.ok && String(result.reason ?? '').startsWith('이미 등록된');
            if (!result.ok && !alreadyGlobal) {
                toastr.info(result.reason, '🌀또또');
                return;
            }
            removePermanentBan(uuid, ban.id); // 중복 주입 방지 — 전역으로 '이동'
            invalidateAnalysis();
            updateUi();
            toastr.success(alreadyGlobal ? '이미 전역에 있어서 캐릭터 항목만 정리했어요.' : '전역 금지로 옮겼어요. 모든 캐릭터·채팅에 적용돼요.', '🌀또또');
        });
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'menu_button';
        remove.textContent = '삭제';
        remove.addEventListener('click', () => {
            removePermanentBan(uuid, ban.id);
            invalidateAnalysis();
            updateUi();
        });
        row.append(appendBanActions(info, createBanActions(reset, promote, remove)));
        list.append(row);
    }
    if (!bans.length) {
        const empty = document.createElement('small');
        empty.textContent = '이 캐릭터의 영구 금지 항목은 아직 없어요.';
        list.append(empty);
    }
}

function updateBanWarning(state) {
    const warning = document.getElementById('ttotto-ban-warning');
    if (!warning) return;
    const hits = state?.lastBanHits ?? [];
    warning.hidden = !hits.length;
    warning.textContent = hits.length
        ? `⚠️ 최근 확인된 원문 본문에 영구 금지어가 나왔어요: ${hits.map((item) => item.term).join(', ')} · 아래 근거 문구를 확인해 주세요.`
        : '';
}

export async function measurePromptTokens(text, context = getContext()) {
    const source = String(text ?? '');
    if (!source) return { count: 0, estimated: false };
    if (typeof context?.getTokenCountAsync === 'function') {
        try {
            const count = Number(await context.getTokenCountAsync(source, 0));
            if (Number.isFinite(count) && count >= 0) return { count: Math.round(count), estimated: false };
        } catch (error) {
            console.debug(`${LOG_PREFIX} 실리 토큰 계산 실패 — 근삿값을 표시합니다.`, error);
        }
    }
    return { count: Math.ceil(source.length / 4), estimated: true };
}

function updatePromptMetrics(prompt) {
    const element = document.getElementById('ttotto-prompt-size');
    if (!element) return;
    const source = String(prompt ?? '');
    const requestId = ++promptMetricRequestId;
    element.textContent = `${source.length}자 · ${source ? '토큰 계산 중…' : '0토큰'}`;
    if (!source) return;
    void measurePromptTokens(source).then(({ count, estimated }) => {
        if (requestId !== promptMetricRequestId || !element.isConnected) return;
        element.textContent = `${source.length}자 · ${estimated ? '약 ' : ''}${count}토큰`;
    });
}

function movePromptOrderItem(key, direction) {
    const settings = getSettings();
    const order = normalizePromptOrder(settings.promptOrder);
    const fromIndex = order.indexOf(key);
    const toIndex = fromIndex + direction;
    if (fromIndex < 0 || toIndex < 0 || toIndex >= order.length) return;
    [order[fromIndex], order[toIndex]] = [order[toIndex], order[fromIndex]];
    settings.promptOrder = order;
    saveSettings();
    clearInjectedPrompt();
    updateUi();
}

function renderPromptOrder(settings = getSettings()) {
    const list = document.getElementById('ttotto-prompt-order-list');
    if (!list) return;
    const order = normalizePromptOrder(settings.promptOrder);
    list.replaceChildren();
    order.forEach((key, index) => {
        const row = document.createElement('div');
        row.className = 'ttotto-prompt-order-row';

        const position = document.createElement('span');
        position.className = 'ttotto-prompt-order-position';
        position.textContent = String(index + 1);
        position.setAttribute('aria-hidden', 'true');

        const label = document.createElement('span');
        label.className = 'ttotto-prompt-order-label';
        label.textContent = PROMPT_ORDER_LABELS[key];

        const actions = document.createElement('span');
        actions.className = 'ttotto-prompt-order-actions';

        const up = document.createElement('button');
        up.type = 'button';
        up.className = 'menu_button';
        up.textContent = '↑';
        up.disabled = index === 0;
        up.setAttribute('aria-label', `${PROMPT_ORDER_LABELS[key]} 위로 이동`);
        up.addEventListener('click', () => movePromptOrderItem(key, -1));

        const down = document.createElement('button');
        down.type = 'button';
        down.className = 'menu_button';
        down.textContent = '↓';
        down.disabled = index === order.length - 1;
        down.setAttribute('aria-label', `${PROMPT_ORDER_LABELS[key]} 아래로 이동`);
        down.addEventListener('click', () => movePromptOrderItem(key, 1));

        actions.append(up, down);
        row.append(position, label, actions);
        list.append(row);
    });
}

function renderPromptPositionSelect(elementId, currentValue) {
    const select = document.getElementById(elementId);
    if (!select) return;
    const normalized = normalizePromptPosition(currentValue);
    const prompts = getPresetPrompts();
    select.replaceChildren();

    const depthOption = document.createElement('option');
    depthOption.value = PROMPT_POSITION_DEPTH_ZERO;
    depthOption.textContent = '채팅 히스토리 끝 (기존 depth 0)';
    select.append(depthOption);

    if (prompts.length) {
        const group = document.createElement('optgroup');
        group.label = '프리셋 프롬프트 기준';
        for (const prompt of prompts) {
            const before = document.createElement('option');
            before.value = `${PRESET_BEFORE_PREFIX}${prompt.identifier}`;
            before.textContent = `${prompt.name} 앞`;
            group.append(before);

            const after = document.createElement('option');
            after.value = `${PRESET_AFTER_PREFIX}${prompt.identifier}`;
            after.textContent = `${prompt.name} 다음`;
            group.append(after);
        }
        select.append(group);
    }

    if (normalized !== PROMPT_POSITION_DEPTH_ZERO
        && !Array.from(select.options).some((option) => option.value === normalized)) {
        const stale = document.createElement('option');
        stale.value = normalized;
        stale.textContent = '저장된 위치 (현재 프리셋에서 찾을 수 없음)';
        select.append(stale);
    }
    select.value = normalized;
}

function renderPromptPlacements(settings = getSettings()) {
    renderPromptPositionSelect('ttotto-ban-prompt-position', settings.banPromptPosition);
    renderPromptPositionSelect('ttotto-echo-prompt-position', settings.echoPromptPosition);
    renderPromptPositionSelect('ttotto-weave-prompt-position', settings.weavePromptPosition);
}

function renderRepetitionExclusions(settings) {
    const config = settings.repetitionExclusions;
    const formats = document.getElementById('ttotto-repetition-formats');
    const custom = document.getElementById('ttotto-repetition-custom');
    if (!formats || !custom) return;
    // Do not rebuild focused controls during background analysis/UI updates.
    const key = repetitionExclusionKey(config);
    if (formats.dataset.config === key) return;
    formats.dataset.config = key;
    formats.replaceChildren();
    custom.replaceChildren();
    const checkboxRow = (text, checked, onChange) => {
        const label = document.createElement('label');
        label.className = 'ttotto-setting-row ttotto-inner-setting';
        const span = document.createElement('span');
        span.textContent = text;
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = checked;
        input.addEventListener('change', () => onChange(input.checked));
        label.append(span, input);
        return label;
    };
    for (const format of REPETITION_FORMATS) {
        formats.append(checkboxRow(format.label, config.formats.includes(format.id), checked => {
            const next = getSettings().repetitionExclusions;
            next.formats = checked ? [...next.formats, format.id] : next.formats.filter(id => id !== format.id);
            saveRepetitionExclusions(next);
        }));
    }
    config.custom.forEach((item, index) => {
        const row = document.createElement('div');
        row.className = 'ttotto-custom-exclusion-row';
        row.append(checkboxRow(`${item.start} … ${item.end}`, item.enabled, checked => {
            const next = getSettings().repetitionExclusions;
            next.custom[index].enabled = checked;
            saveRepetitionExclusions(next);
        }));
        const remove = document.createElement('button');
        remove.type = 'button'; remove.className = 'menu_button'; remove.textContent = '삭제';
        remove.setAttribute('aria-label', `${item.start} … ${item.end} 제외 구간 삭제`);
        remove.addEventListener('click', () => {
            const next = getSettings().repetitionExclusions;
            next.custom.splice(index, 1);
            saveRepetitionExclusions(next);
        });
        row.append(remove);
        custom.append(row);
    });
}

function saveRepetitionExclusions(value) {
    const settings = getSettings();
    settings.repetitionExclusions = normalizeRepetitionExclusions(value);
    saveSettings();
    markSmartResultsStale();
    invalidateAnalysis();
    if (settings.enabled && settings.smartAnalysis) scheduleSmartAnalysis({ force: true });
    updateUi();
}

// The settings drawer can open independently of the wand popup.
let uiVisibilityObserver = null;
function isUiVisible() {
    if (popupOpen) return true;
    const content = document.querySelector('#ttotto-settings .inline-drawer-content');
    return Boolean(content?.getClientRects?.().length);
}
function observeUiVisibility() {
    if (uiVisibilityObserver || typeof ResizeObserver !== 'function') return;
    const content = document.querySelector('#ttotto-settings .inline-drawer-content');
    if (!content) return;
    let wasVisible = isUiVisible();
    uiVisibilityObserver = new ResizeObserver(() => {
        const visible = isUiVisible();
        const opened = visible && !wasVisible;
        wasVisible = visible;
        if (opened) updateUi();
    });
    uiVisibilityObserver.observe(content);
}

function updateUi(analysisOverride = null) {
    if (!uiReady || !isUiVisible()) return;
    const patternsVisible = !document.getElementById('ttotto-panel-patterns').hidden;
    const settingsVisible = !document.getElementById('ttotto-panel-settings').hidden;
    const settings = getSettings();
    const state = getChatState(false);
    const enabled = settings.enabled && (state?.enabled ?? false);
    const analysis = analysisOverride ?? (enabled && patternsVisible ? analyzeCurrentChat(false) : analysisCache ?? EMPTY_ANALYSIS);

    if (settingsVisible) {
        document.getElementById('ttotto-all-chats-enabled').checked = settings.allChatsEnabled;
        document.getElementById('ttotto-window-size').value = String(settings.windowSize);
        document.getElementById('ttotto-sensitivity').value = settings.sensitivity;
        document.getElementById('ttotto-narration-enabled').checked = settings.narrationEnabled;
        document.getElementById('ttotto-dialogue-enabled').checked = settings.dialogueEnabled;
        const echoCheckbox = document.getElementById('ttotto-echo-prevention-enabled');
        if (echoCheckbox) echoCheckbox.checked = Boolean(settings.echoPreventionEnabled);
        const strongEchoCheckbox = document.getElementById('ttotto-echo-prevention-strong');
        if (strongEchoCheckbox) {
            strongEchoCheckbox.checked = Boolean(settings.echoPreventionStrong);
            strongEchoCheckbox.disabled = false;
        }
        const strongBanCheckbox = document.getElementById('ttotto-ban-prevention-strong');
        if (strongBanCheckbox) strongBanCheckbox.checked = Boolean(settings.banPreventionStrong);
        const preserveLengthCheckbox = document.getElementById('ttotto-ban-preserve-length');
        if (preserveLengthCheckbox) preserveLengthCheckbox.checked = Boolean(settings.banPreserveLength);
        for (const [id, key] of [['ttotto-ban-prompt-mimo', 'banPromptMimo'], ['ttotto-echo-prompt-mimo', 'echoPromptMimo']]) {
            const checkbox = document.getElementById(id);
            if (checkbox) checkbox.checked = Boolean(settings[key]);
        }
        for (const [id, key] of [['ttotto-response-guard-enabled', 'responseGuardEnabled'],
            ['ttotto-response-guard-ban', 'responseGuardBan'], ['ttotto-response-guard-echo', 'responseGuardEcho']]) {
            const element = document.getElementById(id);
            if (element) element.checked = Boolean(settings[key]);
        }
        const rewriteSelect = document.getElementById('ttotto-response-guard-rewrites');
        if (rewriteSelect) rewriteSelect.value = String(settings.responseGuardMaxRewrites);
        const confidenceSelect = document.getElementById('ttotto-response-guard-confidence');
        if (confidenceSelect) confidenceSelect.value = String(settings.responseGuardMinConfidence);
        const jevProviderSelect = document.getElementById('ttotto-jev-provider');
        if (jevProviderSelect) jevProviderSelect.value = settings.jevProvider;
        const jevKeyLabel = document.getElementById('ttotto-jev-key-label');
        if (jevKeyLabel) jevKeyLabel.textContent = settings.jevProvider === 'nanogpt' ? 'NanoGPT API 키' : 'TypeSafe API 키';
        const jevKeyInput = document.getElementById('ttotto-jev-key');
        if (jevKeyInput) jevKeyInput.placeholder = settings.jevProvider === 'nanogpt' ? 'NanoGPT API 키 입력' : 'TypeSafe API 키 입력';
        const keyStatus = document.getElementById('ttotto-jev-key-status');
        if (keyStatus && !keyStatus.dataset.testing) keyStatus.textContent = readJevKey() ? '이 브라우저에 또또 키가 저장되어 있어요.' : 'Jev API 키를 연결해 주세요.';
        const metagamingCheckbox = document.getElementById('ttotto-metagaming-prompt-enabled');
        if (metagamingCheckbox) metagamingCheckbox.checked = Boolean(settings.metagamingPromptEnabled);
        const characterAiCheckbox = document.getElementById('ttotto-character-ai-prompt-enabled');
        if (characterAiCheckbox) characterAiCheckbox.checked = Boolean(settings.characterAiPromptEnabled);
        renderPromptPlacements(settings);
        renderPromptOrder(settings);
        const dragBanMenuCheckbox = document.getElementById('ttotto-drag-ban-menu-enabled');
        if (dragBanMenuCheckbox) dragBanMenuCheckbox.checked = Boolean(settings.dragBanMenuEnabled);
        const structureAiCheckbox = document.getElementById('ttotto-structure-ai');
        if (structureAiCheckbox) structureAiCheckbox.checked = Boolean(settings.dragStructureAi);
        document.getElementById('ttotto-smart-enabled').checked = settings.smartAnalysis;
        document.getElementById('ttotto-smart-interval').value = String(settings.smartInterval);
        document.getElementById('ttotto-max-patterns').value = String(settings.maxInjectedPatterns);
        document.getElementById('ttotto-cross-memory-enabled').checked = Boolean(settings.crossChatMemoryEnabled);
        document.getElementById('ttotto-exclude-all-tags').checked = Boolean(settings.excludeAllTaggedBlocks);
        document.getElementById('ttotto-excluded-tags').value = settings.excludedTags;
        document.getElementById('ttotto-excluded-classes').value = settings.excludedClasses;
        document.getElementById('ttotto-custom-exclusions').hidden = Boolean(settings.excludeAllTaggedBlocks);
        renderRepetitionExclusions(settings);
        renderBanManager();
    }

    if (patternsVisible) {
        renderResponseGuardReport();
        document.getElementById('ttotto-pattern-count').textContent = String(enabled ? analysis.patterns.length : 0);
        document.getElementById('ttotto-scope-summary').textContent = `${settings.crossChatMemoryEnabled ? '현재+지난 채팅' : '현재 채팅'} 최근 AI 답변 ${settings.windowSize}개 기준 · 서술 ${settings.narrationEnabled ? '켬' : '끔'} · 대사 ${settings.dialogueEnabled ? '켬' : '끔'} · 에코 ${isEchoPreventionEnabled(settings) ? (settings.echoPromptMimo ? '미모ver' : settings.echoPreventionStrong ? '강화' : '방지') : '허용'}`;

        renderPatterns(enabled ? analysis.patterns : []);
        if (!document.getElementById('ttotto-prompt-preview').hidden) {
            const previewPrompt = enabled
                ? buildCompleteGenerationInjection(analysis.prompt, settings, 'normal', null, getContext().chat)
                : '';
            document.getElementById('ttotto-prompt-text').textContent = previewPrompt || '현재 주입할 내용이 없어요.';
            updatePromptMetrics(previewPrompt);
        }
        document.getElementById('ttotto-run-smart').disabled = smartRunning || !settings.smartAnalysis || !state;
        const skip = document.getElementById('ttotto-skip-once');
        skip.disabled = !state;
        skip.textContent = state?.skipNextGeneration ? '다음 생성 쉬는 중 · 취소' : '다음 생성만 쉬기';
        updateBanWarning(state);
        updateSmartStatus(state);
    }
}

function populateProfiles() {
    if (!uiReady) return;
    const select = document.getElementById('ttotto-profile');
    const settings = getSettings();
    const currentValue = String(settings.smartProfileId ?? '');
    select.replaceChildren();
    const current = document.createElement('option');
    current.value = '';
    current.textContent = '현재 연결 사용';
    select.append(current);

    try {
        const service = getContext().ConnectionManagerRequestService;
        const profiles = typeof service?.getSupportedProfiles === 'function' ? service.getSupportedProfiles() : [];
        for (const profile of profiles ?? []) {
            if (!profile?.id) continue;
            const option = document.createElement('option');
            option.value = String(profile.id);
            option.textContent = String(profile.name || profile.id);
            select.append(option);
        }
    } catch (error) {
        console.warn(`${LOG_PREFIX} 연결 프로필 목록을 불러오지 못했습니다.`, error);
    }

    if (currentValue && ![...select.options].some((option) => option.value === currentValue)) {
        const missing = document.createElement('option');
        missing.value = currentValue;
        missing.textContent = '저장된 연결 프로필을 찾을 수 없음';
        select.append(missing);
    }
    select.value = currentValue;

    // 드래그 금지 보조 AI 연결 선택 — 순수 연결 프로필 목록만 보여준다.
    // 실제 사용 여부(온/오프)는 이 드롭다운이 아니라 '구조 금지 AI 분석' 체크박스(dragStructureAi)가 결정한다.
    const dragSelect = document.getElementById('ttotto-drag-ai-profile');
    if (dragSelect) {
        const dragValue = String(settings.dragAiProfile ?? '');
        dragSelect.replaceChildren();
        const current = document.createElement('option');
        current.value = '';
        current.textContent = '현재 연결 사용';
        dragSelect.append(current);
        for (const option of [...select.options]) {
            if (!option.value) continue;
            const clone = document.createElement('option');
            clone.value = option.value;
            clone.textContent = option.textContent;
            dragSelect.append(clone);
        }
        if (dragValue && ![...dragSelect.options].some((option) => option.value === dragValue)) {
            const missing = document.createElement('option');
            missing.value = dragValue;
            missing.textContent = '저장된 연결 프로필을 찾을 수 없음';
            dragSelect.append(missing);
        }
        dragSelect.value = dragValue;
    }
}

function bindSetting(id, key, parser = (value) => value) {
    const element = document.getElementById(id);
    element.addEventListener('change', () => {
        const value = element.type === 'checkbox' ? element.checked : element.value;
        const settings = getSettings();
        settings[key] = parser(value);
        if (key === 'allChatsEnabled') {
            settings.enabled = settings.allChatsEnabled;
            clearTimeout(analysisTimer);
            clearTimeout(smartTimer);
            smartForcePending = false;
            forceSmartOnNextAnalysis = false;
            smartAbortController?.abort();
            clearInjectedPrompt();
            syncDragBanHandlers(settings);
        }
        if (key.startsWith('responseGuard') || key === 'jevProvider') abortResponseGuards();
        if (key === 'jevProvider') document.getElementById('ttotto-jev-key').value = readJevKey();
        saveSettings();
        if (['windowSize', 'excludeAllTaggedBlocks', 'excludedTags', 'excludedClasses', 'crossChatMemoryEnabled'].includes(key)) markSmartResultsStale();
        if (key === 'smartAnalysis') {
            if (settings.smartAnalysis) {
                scheduleSmartAnalysis({ force: true });
            } else {
                clearTimeout(smartTimer);
                smartForcePending = false;
                forceSmartOnNextAnalysis = false;
                smartAbortController?.abort();
            }
        } else if (['windowSize', 'excludeAllTaggedBlocks', 'excludedTags', 'excludedClasses', 'crossChatMemoryEnabled'].includes(key) && settings.smartAnalysis) {
            scheduleSmartAnalysis({ force: true });
        }
        if (key === 'dragBanMenuEnabled') syncDragBanHandlers(settings);
        if (['metagamingPromptEnabled', 'characterAiPromptEnabled', 'banPromptPosition', 'echoPromptPosition', 'weavePromptPosition', 'banPromptMimo', 'echoPromptMimo'].includes(key)) {
            clearInjectedPrompt();
        }
        invalidateAnalysis();
        if (!settings.enabled) clearInjectedPrompt();
        const state = settings.enabled ? getChatState() : getChatState(false);
        updateUi(settings.enabled && state?.enabled ? analyzeCurrentChat(true) : EMPTY_ANALYSIS);
    });
}

async function confirmAction(title, message) {
    const popup = getContext().Popup;
    if (popup?.show?.confirm) return popup.show.confirm(title, message);
    return window.confirm(message);
}

function bindUi() {
    document.querySelectorAll('#ttotto-settings [data-ttotto-tab]').forEach((button) => {
        button.addEventListener('click', () => { setTab(button.dataset.ttottoTab); updateUi(); });
    });

    bindSetting('ttotto-window-size', 'windowSize', Number);
    bindSetting('ttotto-sensitivity', 'sensitivity', String);
    bindSetting('ttotto-narration-enabled', 'narrationEnabled', Boolean);
    bindSetting('ttotto-dialogue-enabled', 'dialogueEnabled', Boolean);
    bindSetting('ttotto-echo-prevention-enabled', 'echoPreventionEnabled', Boolean);
    bindSetting('ttotto-echo-prevention-strong', 'echoPreventionStrong', Boolean);
    bindSetting('ttotto-ban-prevention-strong', 'banPreventionStrong', Boolean);
    bindSetting('ttotto-ban-preserve-length', 'banPreserveLength', Boolean);
    bindSetting('ttotto-ban-prompt-mimo', 'banPromptMimo', Boolean);
    bindSetting('ttotto-echo-prompt-mimo', 'echoPromptMimo', Boolean);
    bindSetting('ttotto-response-guard-enabled', 'responseGuardEnabled', Boolean);
    bindSetting('ttotto-response-guard-ban', 'responseGuardBan', Boolean);
    bindSetting('ttotto-response-guard-echo', 'responseGuardEcho', Boolean);
    bindSetting('ttotto-response-guard-rewrites', 'responseGuardMaxRewrites', Number);
    bindSetting('ttotto-response-guard-confidence', 'responseGuardMinConfidence', Number);
    bindSetting('ttotto-jev-provider', 'jevProvider', value => value === 'nanogpt' ? 'nanogpt' : 'typesafe');
    document.getElementById('ttotto-jev-connect').addEventListener('click', async () => {
        const input = document.getElementById('ttotto-jev-key');
        const status = document.getElementById('ttotto-jev-key-status');
        const button = document.getElementById('ttotto-jev-connect');
        const provider = getSettings().jevProvider;
        const key = input.value.trim() || readJevKey(provider);
        button.disabled = true;
        status.dataset.testing = 'true';
        status.textContent = 'Jev 연결 확인 중…';
        try {
            await requestJev({ text: 'The sky is blue.' }, { test: { type: 'choice',
                instructions: 'Does text state that the sky is blue?', criteria: { yes: 'It does.', no: 'It does not.' } } },
            { key, provider, signal: AbortSignal.timeout(30000), fetcher: globalThis.fetch.bind(globalThis), headers: getContext().getRequestHeaders?.() });
            if (getSettings().jevProvider !== provider) return;
            globalThis.localStorage.setItem(jevKeyStorage(provider), key);
            input.value = '';
            status.textContent = 'Jev 연결 확인 완료 · 또또 키 저장됨';
            globalThis.toastr?.success?.('Jev에 연결됐어요.', '🌀또또');
        } catch (error) {
            if (getSettings().jevProvider !== provider) return;
            status.textContent = error?.name === 'TimeoutError' ? '연결 확인 시간이 초과됐어요.' : String(error.message || '연결 실패');
        } finally { delete status.dataset.testing; button.disabled = false; }
    });
    document.getElementById('ttotto-jev-delete').addEventListener('click', () => {
        try { globalThis.localStorage.removeItem(jevKeyStorage(getSettings().jevProvider)); }
        catch { globalThis.toastr?.error?.('브라우저에서 키 삭제를 허용하지 않았어요.', '🌀또또'); return; }
        document.getElementById('ttotto-jev-key').value = '';
        getSettings().responseGuardEnabled = false;
        abortResponseGuards(); saveSettings(); updateUi();
    });
    bindSetting('ttotto-metagaming-prompt-enabled', 'metagamingPromptEnabled', Boolean);
    bindSetting('ttotto-character-ai-prompt-enabled', 'characterAiPromptEnabled', Boolean);
    bindSetting('ttotto-ban-prompt-position', 'banPromptPosition', String);
    bindSetting('ttotto-echo-prompt-position', 'echoPromptPosition', String);
    bindSetting('ttotto-weave-prompt-position', 'weavePromptPosition', String);
    bindSetting('ttotto-drag-ban-menu-enabled', 'dragBanMenuEnabled', Boolean);
    bindSetting('ttotto-smart-enabled', 'smartAnalysis', Boolean);
    bindSetting('ttotto-smart-interval', 'smartInterval', Number);
    bindSetting('ttotto-profile', 'smartProfileId', String);
    bindSetting('ttotto-drag-ai-profile', 'dragAiProfile', String);
    bindSetting('ttotto-structure-ai', 'dragStructureAi', Boolean);
    bindSetting('ttotto-max-patterns', 'maxInjectedPatterns', Number);
    bindSetting('ttotto-cross-memory-enabled', 'crossChatMemoryEnabled', Boolean);
    bindSetting('ttotto-exclude-all-tags', 'excludeAllTaggedBlocks', Boolean);
    bindSetting('ttotto-excluded-tags', 'excludedTags', String);
    bindSetting('ttotto-excluded-classes', 'excludedClasses', String);

    document.getElementById('ttotto-exclusion-add').addEventListener('click', () => {
        const startInput = document.getElementById('ttotto-exclusion-start');
        const endInput = document.getElementById('ttotto-exclusion-end');
        const start = startInput.value, end = endInput.value;
        if (!start.trim() || !end.trim() || /[\r\n]/.test(start + end)
            || start.length > MAX_DELIMITER_LENGTH || end.length > MAX_DELIMITER_LENGTH) {
            toastr.info('시작·끝 기호를 각각 1~80자로 입력해 주세요.', '🌀또또'); return;
        }
        const next = getSettings().repetitionExclusions;
        if (next.custom.some(item => item.start === start && item.end === end)) {
            toastr.info('이미 추가한 구간이에요.', '🌀또또'); return;
        }
        if (next.custom.length >= MAX_CUSTOM_EXCLUSIONS) {
            toastr.info('직접 추가 구간은 최대 30개예요.', '🌀또또'); return;
        }
        next.custom.push({ start, end, enabled: true });
        saveRepetitionExclusions(next);
        startInput.value = ''; endInput.value = '';
    });

    document.getElementById('ttotto-refresh-preset-prompts')?.addEventListener('click', async () => {
        await loadPresetPromptApi();
        renderPromptPlacements(getSettings());
        toastr.success('현재 프리셋의 프롬프트 목록을 새로 불러왔어요.', '🌀또또');
    });

    document.getElementById('ttotto-ban-character').addEventListener('change', renderBanManager);
    const submitBan = () => {
        const uuid = document.getElementById('ttotto-ban-character').value;
        const input = document.getElementById('ttotto-ban-term');
        if (!uuid) {
            toastr.info('금지어를 적용할 캐릭터를 먼저 골라주세요.', '🌀또또');
            return;
        }
        const result = addManualBan(uuid, input.value);
        if (!result.ok) {
            toastr.info(result.reason, '🌀또또');
            return;
        }
        input.value = '';
        invalidateAnalysis();
        updateUi();
        toastr.success('이 캐릭터의 영구 금지어로 저장했어요.', '🌀또또');
    };
    document.getElementById('ttotto-add-ban').addEventListener('click', submitBan);
    document.getElementById('ttotto-ban-term').addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            event.preventDefault();
            submitBan();
        }
    });

    const submitStructureBan = async () => {
        const uuid = document.getElementById('ttotto-ban-character').value;
        const input = document.getElementById('ttotto-structure-desc');
        const description = input.value.trim();
        if (!uuid) {
            toastr.info('구조 금지를 적용할 캐릭터를 먼저 골라주세요.', '🌀또또');
            return;
        }
        if (!description) {
            toastr.info('금지할 서술 구조를 설명해 주세요.', '🌀또또');
            return;
        }
        let payload;
        const structureSettings = getSettings();
        if (!structureSettings.dragStructureAi || resolveDragAiProfile(structureSettings) === null) {
            payload = fallbackStructureBan('description', description);
        } else {
            try {
                toastr.info('구조 지시문을 만드는 중…', '🌀또또');
                payload = await requestStructureJson('description', description);
            } catch (error) {
                console.warn(`${LOG_PREFIX} 구조 지시문 생성 실패 — 폴백 사용`, error);
                payload = fallbackStructureBan('description', description);
            }
        }
        input.value = '';
        registerStructureBan(uuid, { ...payload, example: '' });
    };
    document.getElementById('ttotto-add-structure').addEventListener('click', () => { void submitStructureBan(); });
    document.getElementById('ttotto-structure-desc').addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            event.preventDefault();
            void submitStructureBan();
        }
    });

    const submitGlobalBan = () => {
        const input = document.getElementById('ttotto-global-ban-term');
        const result = addGlobalBan(input.value);
        if (!result.ok) {
            toastr.info(result.reason, '🌀또또');
            return;
        }
        input.value = '';
        invalidateAnalysis();
        updateUi();
        toastr.success('전역 금지어로 저장했어요. 모든 채팅에 적용돼요.', '🌀또또');
    };
    document.getElementById('ttotto-add-global-ban').addEventListener('click', submitGlobalBan);

    const submitGlobalStructureBan = async () => {
        const input = document.getElementById('ttotto-global-structure-desc');
        const description = input.value.trim();
        if (!description) {
            toastr.info('전역으로 금지할 서술 구조를 설명해 주세요.', '🌀또또');
            return;
        }
        let payload;
        const structureSettings = getSettings();
        if (!structureSettings.dragStructureAi || resolveDragAiProfile(structureSettings) === null) {
            payload = fallbackStructureBan('description', description);
        } else {
            try {
                toastr.info('구조 지시문을 만드는 중…', '🌀또또');
                payload = await requestStructureJson('description', description);
            } catch (error) {
                console.warn(`${LOG_PREFIX} 전역 구조 지시문 생성 실패 — 폴백 사용`, error);
                payload = fallbackStructureBan('description', description);
            }
        }
        const result = addGlobalStructureBan(payload);
        if (!result.ok) {
            toastr.info(result.reason, '🌀또또');
            return;
        }
        input.value = '';
        invalidateAnalysis();
        updateUi();
        toastr.success(`전역 구조 금지로 저장했어요: ${payload.label}`, '🌀또또');
    };
    document.getElementById('ttotto-add-global-structure').addEventListener('click', () => { void submitGlobalStructureBan(); });
    document.getElementById('ttotto-global-structure-desc').addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            event.preventDefault();
            void submitGlobalStructureBan();
        }
    });
    document.getElementById('ttotto-global-ban-term').addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            event.preventDefault();
            submitGlobalBan();
        }
    });

    bindSetting('ttotto-all-chats-enabled', 'allChatsEnabled', Boolean);

    document.getElementById('ttotto-toggle-preview').addEventListener('click', (event) => {
        const preview = document.getElementById('ttotto-prompt-preview');
        preview.hidden = !preview.hidden;
        event.currentTarget.textContent = preview.hidden ? '주입문 보기' : '주입문 닫기';
        if (!preview.hidden) updateUi();
    });

    document.getElementById('ttotto-refresh').addEventListener('click', () => {
        invalidateAnalysis();
        updateUi(analyzeCurrentChat(true));
        toastr.success('현재 채팅을 다시 분석했어요.', '🌀또또');
    });

    document.getElementById('ttotto-run-smart').addEventListener('click', () => {
        void runSmartAnalysis({ manual: true });
    });

    document.getElementById('ttotto-skip-once').addEventListener('click', () => {
        const state = getChatState();
        if (!state) return;
        state.skipNextGeneration = !state.skipNextGeneration;
        saveChatState();
        updateUi();
    });

    document.getElementById('ttotto-clear-ignored').addEventListener('click', async () => {
        const uuids = currentChatCharacterUuids();
        if (!uuids.length) {
            toastr.info('현재 채팅의 캐릭터를 확인할 수 없어요.', '🌀또또');
            return;
        }
        if (!await confirmAction('🌀또또', '현재 채팅에 등장한 캐릭터들의 허용 목록을 초기화할까요? 같은 카드의 다른 채팅에도 적용돼요.')) return;
        const settings = getSettings();
        uuids.forEach((uuid) => delete settings.characterAllowances[uuid]);
        saveSettings();
        invalidateAnalysis();
        updateUi();
        toastr.success('캐릭터별 허용 목록을 초기화했어요.', '🌀또또');
    });

    document.getElementById('ttotto-clear-smart').addEventListener('click', async () => {
        if (!await confirmAction('🌀또또', '현재 채팅의 AI 정밀 분석 기록을 초기화할까요?')) return;
        const state = getChatState();
        if (!state) return;
        smartRevision += 1;
        smartAbortController?.abort();
        state.smart = createDefaultChatState().smart;
        saveChatState();
        invalidateAnalysis();
        updateUi();
        toastr.success('정밀 분석 기록을 초기화했어요.', '🌀또또');
    });

    document.getElementById('ttotto-clear-memory').addEventListener('click', async () => {
        const uuids = currentChatCharacterUuids();
        if (!uuids.length) {
            toastr.info('현재 채팅의 캐릭터를 확인할 수 없어요.', '🌀또또');
            return;
        }
        if (!await confirmAction('🌀또또', '현재 채팅 캐릭터들의 지난 채팅 기억을 삭제할까요?')) return;
        const settings = getSettings();
        uuids.forEach((uuid) => delete settings.characterHistory[uuid]);
        saveSettings();
        markSmartResultsStale();
        invalidateAnalysis();
        updateUi();
        toastr.success('현재 캐릭터들의 지난 채팅 기억을 삭제했어요.', '🌀또또');
    });

    document.getElementById('ttotto-clear-offenses').addEventListener('click', async () => {
        if (!await confirmAction('🌀또또', '현재 채팅의 원문 본문 위반 기록을 모두 초기화할까요? 금지어 자체는 그대로 유지돼요.')) return;
        resetAllOffenses();
        invalidateAnalysis();
        updateUi();
        toastr.success('현재 채팅의 위반 기록만 초기화했어요. 금지어는 그대로 유지돼요.', '🌀또또');
    });
}

// ───────────────────────── 드래그 금지 ─────────────────────────
// AI 메시지에서 표현을 드래그하면 🌀 버튼이 떠서 탭 한 번으로 영구 금지어 등록.
//  - 한입한출: 드래그 텍스트가 곧 원문 → 즉시 등록
//  - 번역 채팅 (표시문 드래그): 보조 AI로 원문 표현 역추적 → 확인 후 등록 (AI 없으면 수동 입력 폴백)
//  - 번역 채팅 (수정 모드에서 드래그): 편집창은 원문이므로 즉시 등록

let dragBanButton = null;
let dragBanContext = null;
let dragBanHandlersAttached = false;
let dragBanSelectionTimer = null;
// 추론형 모델이 생각 토큰을 쓰다 JSON이 잘리지 않도록 넉넉하게 — Gemini 허용 최대치 (상한일 뿐 실제 소모와 무관)
const DRAG_AI_MAX_TOKENS = 20000;

const DRAG_BAN_MENU_CSS = [
    'position:fixed !important', 'z-index:99999 !important', 'transform:none !important',
    'display:flex', 'gap:4px', 'padding:4px', 'border-radius:999px',
    'border:1px solid var(--SmartThemeBorderColor, currentColor)', 'background-color:var(--SmartThemeBlurTintColor, #2b2b34)',
    'box-shadow:0 4px 14px rgba(0,0,0,0.45)', 'user-select:none', '-webkit-user-select:none',
].join('; ');
const DRAG_BAN_CHIP_CSS = [
    'padding:5px 10px', 'border-radius:999px', 'border:none', 'background:transparent',
    'color:var(--SmartThemeBodyColor, #fff)', 'font-size:13px', 'line-height:1', 'cursor:pointer', 'white-space:nowrap',
    'touch-action:manipulation',
].join('; ');

function getDragSelectionInfo() {
    // 1) 메시지 수정 모드의 textarea — 편집창 내용은 원문.
    //    단, 채팅 입력창 같은 다른 textarea가 포커스를 물고 있어도 본문 selection 확인은 계속한다.
    const active = document.activeElement;
    if (active && active.tagName === 'TEXTAREA') {
        const mesBlock = active.closest('.mes');
        const start = active.selectionStart ?? 0;
        const end = active.selectionEnd ?? 0;
        if (mesBlock && end > start) {
            return { rawTerm: active.value.slice(start, end), mesIndex: Number(mesBlock.getAttribute('mesid')), fromEdit: true };
        }
    }
    // 2) 일반 메시지 본문 selection
    const selection = window.getSelection?.();
    if (!selection || selection.isCollapsed) return null;
    const anchor = selection.anchorNode instanceof Element ? selection.anchorNode : selection.anchorNode?.parentElement;
    const mesText = anchor?.closest?.('.mes_text');
    const mesBlock = anchor?.closest?.('.mes');
    if (!mesText || !mesBlock) return null;
    if (mesBlock.getAttribute('is_user') === 'true') return null;
    return { rawTerm: String(selection), mesIndex: Number(mesBlock.getAttribute('mesid')), fromEdit: false };
}

// 선택이 "문장"처럼 보이는지 — 4단어 이상이거나, 문장부호로 끝나거나, 절 연결이 있으면 문장으로 본다
function looksLikeSentence(text) {
    const trimmed = String(text ?? '').trim();
    if (!trimmed) return false;
    if (trimmed.split(/\s+/).length >= 4) return true;
    if (/[.!?…~。！？]["')\]』」]?$/.test(trimmed)) return true;
    if (/[,;:—–]|지만\s|면서\s|하며\s|not\s+\w+\s+but\s/i.test(trimmed)) return true;
    return false;
}

// 화면 selection의 사각형 (textarea 선택은 사각형을 못 구하므로 null)
function dragSelectionRect() {
    const selection = window.getSelection?.();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
    const rect = selection.getRangeAt(selection.rangeCount - 1).getBoundingClientRect();
    return rect && (rect.width || rect.height) ? rect : null;
}

function hideDragBanButton() {
    if (dragBanButton) dragBanButton.style.display = 'none';
    dragBanContext = null;
}

function ensureDragBanButton() {
    if (dragBanButton) return dragBanButton;
    dragBanButton = document.createElement('div');
    dragBanButton.id = 'ttotto-drag-ban';
    const termChip = document.createElement('button');
    termChip.id = 'ttotto-drag-ban-term';
    termChip.type = 'button';
    termChip.textContent = '🌀 표현';
    termChip.title = '이 표현을 영구 금지어로';
    const structureChip = document.createElement('button');
    structureChip.id = 'ttotto-drag-ban-structure';
    structureChip.type = 'button';
    structureChip.textContent = '🧱 구조';
    structureChip.title = '이 문장 같은 서술 구조를 금지';
    dragBanButton.append(termChip, structureChip);
    document.body.append(dragBanButton);
    // click 전에 selection이 사라지지 않도록 mousedown/touchstart를 잡아둔다
    for (const type of ['mousedown', 'touchstart']) {
        dragBanButton.addEventListener(type, (event) => {
            event.preventDefault();
            event.stopPropagation();
        }, { passive: false });
    }
    // 모바일: touchstart를 preventDefault하면 브라우저가 click을 합성하지 않으므로
    // 칩 동작은 touchend에서 직접 처리한다 (touchend preventDefault → click 중복 발생 없음)
    const activate = (handler) => (event) => {
        event.preventDefault();
        event.stopPropagation();
        void handler();
    };
    for (const type of ['click', 'touchend']) {
        termChip.addEventListener(type, activate(handleDragBanClick), { passive: false });
        structureChip.addEventListener(type, activate(handleDragStructureClick), { passive: false });
    }
    return dragBanButton;
}

function maybeShowDragBanButton(clientX, clientY) {
    const settings = getSettings();
    if (!runtimeActive || !settings.enabled || !settings.dragBanMenuEnabled) return hideDragBanButton();
    const info = getDragSelectionInfo();
    const rawTerm = String(info?.rawTerm ?? '').trim().slice(0, 400);
    if (!info || !rawTerm || !Number.isInteger(info.mesIndex) || info.mesIndex < 0) return hideDragBanButton();
    const term = cleanBanTerm(rawTerm);
    dragBanContext = { ...info, rawTerm, term };
    const menu = ensureDragBanButton();
    // 선택이 단어/짧은 구면 🌀 표현만, 문장이면 🧱 구조를 앞세워 둘 다, 80자 초과면 구조만
    const sentence = looksLikeSentence(rawTerm);
    const termChip = menu.querySelector('#ttotto-drag-ban-term');
    const structureChip = menu.querySelector('#ttotto-drag-ban-structure');
    termChip.style.cssText = `${DRAG_BAN_CHIP_CSS}; ${term ? '' : 'display:none;'}`;
    structureChip.style.cssText = `${DRAG_BAN_CHIP_CSS}; ${!term || sentence ? 'order:-1;' : 'display:none;'}`;

    // 위치: 드래그한 선택 영역의 바로 오른쪽 (세로는 선택 중앙에 맞춤)
    const rect = info.fromEdit ? null : dragSelectionRect();
    const menuWidth = term ? 150 : 84;
    let left;
    let top;
    if (rect) {
        left = rect.right + 8;
        top = rect.top + rect.height / 2 - 16;
        if (left > window.innerWidth - menuWidth - 8) {
            // 오른쪽 공간이 없으면 선택 영역 아래, 오른쪽 정렬로
            // (번역기 재번역 버튼 등 왼쪽에 붙는 플로팅 버튼과의 충돌 회피)
            left = Math.max(8, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8));
            top = rect.bottom + 10;
        }
    } else if (Number.isFinite(Number(clientX)) && Number.isFinite(Number(clientY))) {
        // 수정 모드(textarea) + 포인터 좌표가 있으면 포인터 오른쪽에
        left = Math.min(Number(clientX) + 12, window.innerWidth - menuWidth - 8);
        top = Number(clientY) - 16;
    } else {
        // 좌표 없이 selectionchange로 호출된 경우(모바일): 편집창의 오른쪽 위 모서리에
        const activeRect = document.activeElement?.getBoundingClientRect?.();
        left = activeRect ? Math.max(8, activeRect.right - menuWidth - 8) : window.innerWidth - menuWidth - 16;
        top = activeRect ? Math.max(8, activeRect.top - 44) : 80;
    }
    top = Math.max(8, Math.min(top, window.innerHeight - 48));
    // 그 자리에 다른 플로팅 버튼(번역기 재번역 버튼 등)이 이미 있으면 아래로 비켜난다
    for (let attempt = 0; attempt < 4; attempt++) {
        const probe = document.elementFromPoint(
            Math.max(4, Math.min(left + menuWidth / 2, window.innerWidth - 4)),
            Math.max(4, Math.min(top + 16, window.innerHeight - 4)),
        );
        if (!probe || dragBanButton?.contains(probe)) break;
        const floating = probe.closest('button, [role="button"]');
        if (!floating || dragBanButton?.contains(floating)) break;
        top += 48;
        if (top > window.innerHeight - 48) {
            top = window.innerHeight - 48;
            break;
        }
    }
    menu.style.cssText = `left:${left}px; top:${top}px; ${DRAG_BAN_MENU_CSS}`;
}

function onDragBanPointerUp(event) {
    if (!runtimeActive || !getSettings().dragBanMenuEnabled) return;
    if (dragBanButton && (event.target === dragBanButton || dragBanButton.contains(event.target))) return;
    const x = event.clientX ?? event.changedTouches?.[0]?.clientX;
    const y = event.clientY ?? event.changedTouches?.[0]?.clientY;
    // selection이 확정된 뒤에 읽도록 한 박자 늦춘다 (모바일 롱프레스 선택 포함)
    setTimeout(() => maybeShowDragBanButton(x, y), 60);
}

// 모바일 핵심 경로: 롱프레스 선택은 touchend 시점에 selection이 확정 안 된 경우가 많아서,
// selectionchange 자체를 (디바운스해서) 표시 트리거로 쓴다. 위치는 선택 영역 사각형 기준이라 좌표가 필요 없다.
function onDragBanSelectionChange() {
    if (!runtimeActive || !getSettings().dragBanMenuEnabled) return;
    clearTimeout(dragBanSelectionTimer);
    dragBanSelectionTimer = setTimeout(() => {
        const info = getDragSelectionInfo();
        if (!info || !String(info.rawTerm ?? '').trim()) {
            hideDragBanButton();
            return;
        }
        maybeShowDragBanButton();
    }, 250);
}

// 드래그 보조 AI 연결 결정: 구조 금지 AI 분석(dragStructureAi)이 꺼져 있으면 항상 null(사용 안 함).
// 켜져 있으면 '드래그 금지 보조 AI' 드롭다운에서 고른 연결 프로필을 그대로 사용한다 ('' = 현재 연결).
function resolveDragAiProfile(settings) {
    if (!settings.dragStructureAi) return null;
    return String(settings.dragAiProfile ?? '').trim();
}

async function requestBanTrace(originalText, translatedSelection) {
    const context = getContext();
    const settings = getSettings();
    const prompt = [
        {
            role: 'system',
            content: 'You match a phrase selected from a TRANSLATED text back to the ORIGINAL text. Return ONLY JSON, no markdown: {"match":"exact substring copied verbatim from the original text"}. The match must be 1-80 characters and appear character-for-character in the original. Pick the expression that corresponds to the selected phrase. If nothing corresponds, return {"match":""}.',
        },
        { role: 'user', content: `ORIGINAL:\n${originalText.slice(0, 6000)}\n\nSELECTED (translated):\n${translatedSelection}` },
    ];
    const profileId = resolveDragAiProfile(settings);
    if (profileId === null) throw new Error('드래그 보조 AI가 꺼져 있어요.');
    const raw = await sendAiRequest(profileId, prompt, DRAG_AI_MAX_TOKENS);
    const clean = String(raw ?? '').replace(/```(?:json)?/gi, '').replace(/```/g, '').trim();
    const start = clean.indexOf('{');
    const end = clean.lastIndexOf('}');
    if (start < 0 || end <= start) {
        console.warn(`${LOG_PREFIX} 역추적 원시 응답:`, String(raw ?? '(빈 응답)').slice(0, 500));
        throw new Error(clean ? '역추적 응답에 JSON이 없어요.' : '역추적 응답이 비어 있어요 (연결·프로필을 확인해 주세요).');
    }
    return cleanBanTerm(JSON.parse(clean.slice(start, end + 1))?.match ?? '');
}

// 서술 구조 금지 — type 'pattern' 금지로 저장되어 기존 주입 파이프라인을 그대로 탄다
function addStructureBan(characterUuid, { label, instruction, example }) {
    const cleanInstruction = String(instruction ?? '').trim().slice(0, 500);
    if (!cleanInstruction) return { ok: false, reason: '구조 설명이 비어 있어요.' };
    const bans = getCharacterBans(characterUuid);
    if (bans.some((ban) => ban.type === 'pattern' && ban.instruction === cleanInstruction)) {
        return { ok: false, reason: '이미 등록된 구조 금지예요.' };
    }
    if (bans.length >= 100) return { ok: false, reason: '한 캐릭터에는 최대 100개까지 저장할 수 있어요.' };
    bans.push({
        id: `structure-${stableLocalId(`${cleanInstruction}|${Date.now()}`)}`,
        type: 'pattern',
        key: `structure|${stableLocalId(cleanInstruction)}`,
        label: String(label ?? '구조 금지').slice(0, 100),
        instruction: cleanInstruction,
        scope: 'narration',
        speaker: '',
        examples: example ? [String(example).slice(0, 200)] : [],
        characterUuid,
        createdAt: Date.now(),
    });
    saveSettings();
    return { ok: true };
}

// 보조 AI로 예시 문장(또는 자연어 설명)에서 구조 금지 지시문 생성
async function requestStructureJson(mode, text) {
    const context = getContext();
    const settings = getSettings();
    const system = mode === 'description'
        ? 'The user describes, in natural language, a narrative structure/habit they want banned in roleplay prose. Return ONLY JSON, no markdown: {"label":"short Korean label for UI, max 40 chars","instruction":"one precise English instruction (max 300 chars) telling the writer to avoid that structure. Describe the construction generally so paraphrases are caught. Ban only the construction, never content, tone, or characterization."}'
        : 'Analyze the given passage from a roleplay response and identify its reusable NARRATIVE STRUCTURE — sentence construction, rhythm, ordering of beats — not its specific content. Return ONLY JSON, no markdown: {"label":"short Korean label for UI, max 40 chars","instruction":"one precise English instruction (max 300 chars) telling the writer to avoid reusing this structure, described generally so structurally parallel rewrites are caught. Ban only the construction, never content, tone, or characterization."}';
    const prompt = [
        { role: 'system', content: system },
        { role: 'user', content: String(text).slice(0, 1200) },
    ];
    const profileId = resolveDragAiProfile(settings);
    if (profileId === null) throw new Error('드래그 보조 AI가 꺼져 있어요.');
    const raw = await sendAiRequest(profileId, prompt, DRAG_AI_MAX_TOKENS);
    const clean = String(raw ?? '').replace(/```(?:json)?/gi, '').replace(/```/g, '').trim();
    const start = clean.indexOf('{');
    const end = clean.lastIndexOf('}');
    if (start < 0 || end <= start) {
        console.warn(`${LOG_PREFIX} 구조 분석 원시 응답:`, String(raw ?? '(빈 응답)').slice(0, 500));
        throw new Error(clean ? '구조 분석 응답에 JSON이 없어요.' : '구조 분석 응답이 비어 있어요 (연결·프로필을 확인해 주세요).');
    }
    const parsed = JSON.parse(clean.slice(start, end + 1));
    const label = String(parsed?.label ?? '').trim().slice(0, 40);
    const instruction = String(parsed?.instruction ?? '').trim().slice(0, 300);
    if (!instruction) throw new Error('구조 지시문이 비어 있어요.');
    return { label: label || '구조 금지', instruction };
}

// ── 무호출 자체 구조 분석 ──
// AI 없이 정규식 규칙으로 문장의 구조 특징을 찾아낸다. 감지된 특징은 팝업으로 보여주고,
// 지시문에는 특징을 영어로 명시해 예시-단독 방식보다 명중률을 높인다.
const LOCAL_STRUCTURE_RULES = [
    { ko: '대조 구문 (not A but B / ~이 아니라)', en: 'contrast framing that negates one thing to assert another (not X but Y)', re: /not\s+(?:a|an|the\s+)?\w[^.,;]{0,50}?\bbut\b|(?:이|가)\s*아니라|라기보다/i },
    { ko: '연결어미로 절을 길게 잇기 (~하며/~면서)', en: 'chaining multiple clauses with sequential connectives in a single sentence', re: /[가-힣](?:며|면서|고서|ㄴ\s*채)\s[^.!?]*?[가-힣](?:며|면서|고서|ㄴ\s*채)\s/ },
    { ko: '평서형 ~다 종결', en: 'a flat declarative -da sentence ending', re: /[가-힣]다[.!?…"'」]*\s*$/ },
    { ko: '세 요소 나란히 나열 (triplet)', en: 'listing exactly three parallel items in a row', re: /[^,，]{2,30}[,，]\s*[^,，]{2,30}[,，]\s*(?:and\s+|그리고\s+|그\s*리고\s+)?[^,，]{2,30}/ },
    { ko: '분사구·부사절로 문장 시작', en: 'opening the sentence with a participial or adverbial phrase', re: /^\s*(?:[A-Z][a-z]+ing\b|[가-힣]{1,8}(?:하며|하듯|한\s*채),)/ },
    { ko: '직유 비유 (~처럼 / like / as if)', en: 'a simile comparison (like / as if / ~cheoreom)', re: /처럼|듯이|듯한|like\s+an?\s|as\s+if\s/i },
    { ko: '대시(—) 삽입', en: 'an em-dash interruption or appositive', re: /—|――|--/ },
    { ko: '말줄임(…) 여운', en: 'a trailing ellipsis for lingering effect', re: /…|\.\.\./ },
    { ko: '의문형 종결', en: 'ending on a (rhetorical) question', re: /\?["'”」]?\s*$/ },
    { ko: '대사 뒤 짧은 지문 붙이기', en: 'a quoted line immediately followed by a short action beat', re: /["“][^"”]{2,80}["”][^"”]{1,45}[.!?…]?\s*$/ },
];

function analyzeStructureLocally(text) {
    const source = String(text ?? '').trim();
    const features = LOCAL_STRUCTURE_RULES.filter((rule) => rule.re.test(source));
    // 짧은 단문 연타 (규칙표 밖의 통계형 특징)
    const sentences = source.split(/(?<=[.!?…])\s+/).filter((part) => part.trim().length > 1);
    if (sentences.length >= 3 && sentences.every((part) => part.length <= 34)) {
        features.push({ ko: '짧은 단문 연타', en: 'a burst of short staccato sentences' });
    }
    const excerpt = source.slice(0, 160);
    const clauses = features.map((feature) => feature.en);
    const instruction = (clauses.length
        ? `Avoid reusing this sentence construction: ${clauses.join('; ')}. Do not write structurally parallel variants of: "${excerpt}".`
        : `Avoid reusing the narrative structure exemplified by: "${excerpt}". Do not produce structurally parallel rewrites of it.`)
        + ' Vary sentence construction, rhythm, and the ordering of beats; ban only the construction, never content or characterization.';
    return {
        features: features.map((feature) => feature.ko),
        label: features.length ? `구조 금지 · ${features[0].ko}` : `구조 금지 · ${excerpt.slice(0, 24)}…`,
        instruction: instruction.slice(0, 500),
    };
}

// AI 없이도 동작하는 구조 금지 폴백
function fallbackStructureBan(mode, text) {
    const excerpt = String(text).trim().slice(0, 160);
    if (mode === 'description') {
        return {
            label: `구조 금지 · ${excerpt.slice(0, 24)}`,
            instruction: `Avoid the following narrative structure/habit (described by the user): "${excerpt}". Vary sentence construction, rhythm, and the ordering of beats instead. Ban only the construction, never content or characterization.`,
        };
    }
    return {
        label: `구조 금지 · ${excerpt.slice(0, 24)}…`,
        instruction: `Avoid reusing the narrative structure exemplified by: "${excerpt}". Do not produce structurally parallel rewrites — vary sentence construction, rhythm, and the ordering of beats. Ban only the construction, never content or characterization.`,
    };
}

function registerStructureBan(characterUuid, payload) {
    const result = addStructureBan(characterUuid, payload);
    if (!result.ok) {
        toastr.info(result.reason, '🌀또또');
        return;
    }
    invalidateAnalysis();
    updateUi();
    toastr.success(`서술 구조 금지로 저장했어요: ${payload.label}`, '🌀또또');
}

async function handleDragStructureClick() {
    const ctx = dragBanContext;
    hideDragBanButton();
    if (!ctx) return;
    const chat = Array.isArray(getContext().chat) ? getContext().chat : [];
    const message = chat[ctx.mesIndex];
    if (!message || message.is_user || message.is_system) {
        toastr.info('AI 메시지에서만 등록할 수 있어요.', '🌀또또');
        return;
    }
    const identity = resolveCharacterIdentity(message);
    const uuid = String(identity?.uuid ?? '');
    if (!uuid) {
        toastr.info('이 메시지의 캐릭터를 식별하지 못했어요.', '🌀또또');
        return;
    }
    const example = ctx.rawTerm;
    // AI 분석을 껐거나(설정) 보조 AI 자체가 꺼져 있으면: 자체 규칙 분석(무호출) → 확인 팝업 → 등록
    const settings = getSettings();
    if (!settings.dragStructureAi || resolveDragAiProfile(settings) === null) {
        const local = analyzeStructureLocally(example);
        const message = local.features.length
            ? `자체 분석(무호출)으로 이런 구조 특징을 찾았어요:\n\n${local.features.map((feature) => `• ${feature}`).join('\n')}\n\n이 구조를 금지할까요?`
            : `뚜렷한 구조 특징을 못 찾았어요. 이 문장을 예시로 삼는 기본형으로 등록할까요?\n\n"${example.slice(0, 120)}"`;
        const ok = await confirmAction('🌀또또 · 구조 금지 (자체 분석)', message);
        if (ok) registerStructureBan(uuid, { label: local.label, instruction: local.instruction, example });
        return;
    }
    // 구조 분석은 번역문이어도 무방 — AI가 구조를 언어 중립적인 영어 지시로 변환한다
    try {
        toastr.info('이 문장의 서술 구조를 분석하는 중…', '🌀또또');
        const analyzed = await requestStructureJson('example', example);
        const ok = await confirmAction('🌀또또 · 구조 금지 확인', `이 구조를 금지할까요?\n\n[${analyzed.label}]\n${analyzed.instruction}`);
        if (ok) registerStructureBan(uuid, { ...analyzed, example });
    } catch (error) {
        console.warn(`${LOG_PREFIX} 구조 분석 실패 — 폴백 등록`, error);
        const fallback = fallbackStructureBan('example', example);
        const ok = await confirmAction('🌀또또 · 구조 금지 (기본형)', `보조 AI 분석 없이 예시 기반으로 등록할까요?\n\n"${example.slice(0, 120)}"`);
        if (ok) registerStructureBan(uuid, { ...fallback, example });
    }
}

function registerDragBan(characterUuid, rawTerm) {
    const result = addManualBan(characterUuid, rawTerm);
    if (!result.ok) {
        toastr.info(result.reason, '🌀또또');
        return;
    }
    invalidateAnalysis();
    updateUi();
    toastr.success(`영구 금지어로 저장했어요: ${cleanBanTerm(rawTerm)}`, '🌀또또');
}

async function handleDragBanClick() {
    const ctx = dragBanContext;
    hideDragBanButton();
    if (!ctx) return;
    const chat = Array.isArray(getContext().chat) ? getContext().chat : [];
    const message = chat[ctx.mesIndex];
    if (!message || message.is_user || message.is_system) {
        toastr.info('AI 메시지에서만 등록할 수 있어요.', '🌀또또');
        return;
    }
    const identity = resolveCharacterIdentity(message);
    const uuid = String(identity?.uuid ?? '');
    if (!uuid) {
        toastr.info('이 메시지의 캐릭터를 식별하지 못했어요.', '🌀또또');
        return;
    }
    const original = messageText(message).normalize('NFKC');
    const term = ctx.term;
    // 수정 모드 드래그이거나 원문에 그대로 있으면(한입한출) 즉시 등록
    if (ctx.fromEdit || original.toLocaleLowerCase().includes(term.toLocaleLowerCase())) {
        registerDragBan(uuid, term);
        return;
    }
    // 번역문 드래그 — '구조 금지 AI 분석'이 꺼져 있으면 API 호출 없이 바로 수동 입력 폴백
    const settings = getSettings();
    if (resolveDragAiProfile(settings) === null) {
        const manual = window.prompt(
            `원문 표현을 직접 입력해 주세요 (보조 AI가 꺼져 있어요).\n다른 방법: 메시지의 수정(연필)을 열고 원문에서 드래그하면 바로 등록돼요.\n\n[원문 앞부분]\n${original.slice(0, 700)}`,
            '',
        );
        if (manual) registerDragBan(uuid, manual);
        return;
    }
    // 보조 AI 역추적 → 확인 → 등록, 실패 시 수동 입력 폴백
    toastr.info('번역문이네요 — 원문에서 해당 표현을 찾는 중…', '🌀또또');
    try {
        const match = await requestBanTrace(original, term);
        if (match && original.toLocaleLowerCase().includes(match.toLocaleLowerCase())) {
            const ok = await confirmAction('🌀또또 · 원문 확인', `원문에서 이 표현을 금지할까요?\n\n"${match}"`);
            if (ok) registerDragBan(uuid, match);
            return;
        }
        throw new Error('원문에서 대응 표현을 찾지 못했어요.');
    } catch (error) {
        console.warn(`${LOG_PREFIX} 원문 역추적 실패 — 수동 입력 폴백`, error);
        const manual = window.prompt(
            `원문 표현을 직접 입력해 주세요 (역추적 실패).\n다른 방법: 메시지의 수정(연필)을 열고 원문에서 드래그하면 바로 등록돼요.\n\n[원문 앞부분]\n${original.slice(0, 700)}`,
            '',
        );
        if (manual) registerDragBan(uuid, manual);
    }
}

function attachDragBanHandlers() {
    if (dragBanHandlersAttached || typeof document === 'undefined') return;
    if (!runtimeActive || !getSettings().dragBanMenuEnabled) return;
    document.addEventListener('mouseup', onDragBanPointerUp);
    document.addEventListener('touchend', onDragBanPointerUp);
    document.addEventListener('selectionchange', onDragBanSelectionChange);
    dragBanHandlersAttached = true;
}

function detachDragBanHandlers() {
    if (typeof document === 'undefined') return;
    if (dragBanHandlersAttached) {
        document.removeEventListener('mouseup', onDragBanPointerUp);
        document.removeEventListener('touchend', onDragBanPointerUp);
        document.removeEventListener('selectionchange', onDragBanSelectionChange);
        dragBanHandlersAttached = false;
    }
    clearTimeout(dragBanSelectionTimer);
    dragBanSelectionTimer = null;
    hideDragBanButton();
}

function syncDragBanHandlers(settings = getSettings()) {
    if (runtimeActive && settings.enabled && settings.dragBanMenuEnabled) attachDragBanHandlers();
    else detachDragBanHandlers();
}

// ───────────────────────── 팝업 (완드 메뉴 빠른 접근) ─────────────────────────
// 설정 패널 DOM을 통째로 팝업으로 옮겼다가 닫을 때 되돌린다 — 모든 기능·바인딩이 그대로 동작.
// 모바일 우선: 중앙 고정을 CSS에만 맡기지 않고, 열 때마다 JS 인라인 !important로 강제한다.
// (MovingUI가 body에 transform을 걸어 position:fixed가 깨지는 문제 + ST 전역 CSS 오버라이드 대응)

const TTOTTO_OVERLAY_BASE_CSS = [
    'position:fixed !important', 'top:0 !important', 'left:0 !important', 'right:0 !important',
    'bottom:0 !important', 'width:100vw !important', 'height:100vh !important', 'margin:0 !important',
    'padding:16px !important', 'box-sizing:border-box !important', 'z-index:99990 !important',
    'background-color:rgba(12,12,16,0.55) !important', 'align-items:center !important',
    'justify-content:center !important', 'transform:none !important', '-webkit-transform:none !important',
].join('; ');

const TTOTTO_POPUP_BOX_CSS = [
    'width:100% !important', 'max-width:480px !important', 'max-height:88vh !important',
    'display:flex !important', 'flex-direction:column !important', 'position:relative !important',
    'z-index:99991 !important', 'border-radius:14px !important', 'overflow:hidden !important',
    'margin:0 auto !important', 'transform:none !important',
    'background-color:var(--SmartThemeBlurTintColor, #1b1b22) !important',
    'color:var(--SmartThemeBodyColor, #ddd) !important',
    'border:1px solid var(--SmartThemeBorderColor, currentColor) !important',
    'box-shadow:0 16px 40px rgba(0,0,0,0.4) !important',
].join('; ');

function ttottoBuildPopupShell() {
    if (typeof document === 'undefined') return; // 테스트/헤드리스 환경 가드
    if (document.getElementById('ttotto-overlay')) return;
    const overlay = document.createElement('div');
    overlay.id = 'ttotto-overlay';
    overlay.className = 'ttotto-overlay';
    overlay.innerHTML = [
        '<div id="ttotto-popup-box" class="ttotto-popup">',
        '  <div class="ttotto-popup-header">',
        '    <strong>🌀 또또</strong>',
        '    <button id="ttotto-popup-close" class="menu_button" type="button" title="닫기">✕</button>',
        '  </div>',
        '  <div id="ttotto-popup-body" class="ttotto-popup-body"></div>',
        '</div>',
    ].join('\n');
    document.body.append(overlay);
    overlay.addEventListener('click', (event) => {
        if (event.target === overlay) ttottoClosePopup();
    });
    overlay.querySelector('#ttotto-popup-close').addEventListener('click', ttottoClosePopup);
    if (!popupEscapeHandlerAttached) {
        document.addEventListener('keydown', handlePopupEscape);
        popupEscapeHandlerAttached = true;
    }
}

function handlePopupEscape(event) {
    if (event.key === 'Escape' && popupOpen) ttottoClosePopup();
}

function detachPopupEscapeHandler() {
    if (!popupEscapeHandlerAttached || typeof document === 'undefined') return;
    document.removeEventListener('keydown', handlePopupEscape);
    popupEscapeHandlerAttached = false;
}

function ttottoOpenPopup() {
    if (typeof document === 'undefined') return; // 테스트/헤드리스 환경 가드
    if (!uiReady) {
        toastr.warning('설정 패널이 아직 준비되지 않았어요. 잠시 후 다시 열어주세요.', '🌀또또');
        return;
    }
    ttottoBuildPopupShell();
    const overlay = document.getElementById('ttotto-overlay');
    const box = document.getElementById('ttotto-popup-box');
    const panel = document.getElementById('ttotto-settings');
    if (!overlay || !box || !panel) return;
    if (!settingsHomeParent) settingsHomeParent = panel.parentElement;
    document.getElementById('ttotto-popup-body').append(panel);
    panel.classList.add('ttotto-in-popup');
    setTab('patterns');
    // JS 강제 중앙 고정 — 매번 열 때마다 다시 박아넣는다
    overlay.style.cssText = `display:flex !important; ${TTOTTO_OVERLAY_BASE_CSS}`;
    box.style.cssText = TTOTTO_POPUP_BOX_CSS;
    const header = box.querySelector('.ttotto-popup-header');
    if (header) header.style.cssText = 'display:flex !important; align-items:center !important; justify-content:space-between !important; gap:8px !important; padding:10px 14px !important; border-bottom:1px solid var(--SmartThemeBorderColor, currentColor) !important; flex-shrink:0 !important;';
    const body = document.getElementById('ttotto-popup-body');
    if (body) body.style.cssText = 'box-sizing:border-box !important; width:100% !important; min-width:0 !important; max-width:100% !important; overflow-y:auto !important; overflow-x:hidden !important; overscroll-behavior-x:none !important; touch-action:pan-y !important; padding:8px 14px 14px !important; -webkit-overflow-scrolling:touch;';
    popupOpen = true;
    updateUi();
}

function ttottoClosePopup() {
    if (typeof document === 'undefined') return; // 테스트/헤드리스 환경 가드
    const overlay = document.getElementById('ttotto-overlay');
    const panel = document.getElementById('ttotto-settings');
    if (overlay) overlay.style.cssText = `display:none !important; ${TTOTTO_OVERLAY_BASE_CSS}`;
    if (panel && settingsHomeParent) {
        panel.classList.remove('ttotto-in-popup');
        setTab('settings');
        settingsHomeParent.append(panel);
    }
    popupOpen = false;
    updateUi();
}

function ttottoAddWandButton() {
    if (typeof document === 'undefined') return; // 테스트/헤드리스 환경 가드
    if (document.getElementById('ttotto-wand-button')) return;
    const menu = document.getElementById('extensionsMenu');
    if (!menu) {
        console.warn(`${LOG_PREFIX} #extensionsMenu를 찾지 못했습니다 — ST 버전에 따라 셀렉터 조정이 필요할 수 있어요.`);
        return;
    }
    const item = document.createElement('div');
    item.id = 'ttotto-wand-button';
    item.className = 'list-group-item flex-container flexGap5 interactable';
    item.tabIndex = 0;
    item.innerHTML = '<span class="extensionsMenuExtensionButton" aria-hidden="true">🌀</span><span>또또</span>';
    item.addEventListener('click', () => {
        menu.style.display = 'none';
        ttottoOpenPopup();
    });
    menu.append(item);
}

function ttottoRemoveWandButton() {
    if (typeof document === 'undefined') return; // 테스트/헤드리스 환경 가드
    document.getElementById('ttotto-wand-button')?.remove();
}

async function initializeUi() {
    if (document.getElementById('ttotto-settings')) {
        uiReady = true;
        observeUiVisibility();
        ttottoAddWandButton();
        syncDragBanHandlers();
        return;
    }
    const context = getContext();
    const html = await context.renderExtensionTemplateAsync(EXTENSION_PATH, 'settings');
    const container = document.getElementById('extensions_settings2') ?? document.getElementById('extensions_settings');
    if (!container) throw new Error('확장 설정 패널을 찾을 수 없습니다.');
    container.insertAdjacentHTML('beforeend', html);
    uiReady = true;
    bindUi();
    observeUiVisibility();
    populateProfiles();
    ttottoAddWandButton();
    syncDragBanHandlers();
    const settings = getSettings();
    const state = settings.enabled ? getChatState() : getChatState(false);
    updateUi(settings.enabled && state?.enabled ? analyzeCurrentChat(true) : EMPTY_ANALYSIS);
}

function registerEvents() {
    if (eventsRegistered) return;
    const context = getContext();
    const events = getEventTypes(context);
    const listen = (eventName, handler) => {
        const event = events[eventName];
        if (!event) return;
        context.eventSource.on(event, handler);
        registeredEventHandlers.push({ event, handler });
    };

    listen('MESSAGE_RECEIVED', (payload) => {
        clearTimeout(sourceMutationTimer);
        sourceMutationTimer = null;
        pendingSourceMutationPayload = null;
        // Preserve the pre-translation source now, but do not create a flame
        // until SillyTavern confirms that the character message was rendered.
        const { message } = captureOriginalFromEvent(payload);
        if (message && !message.is_user && !message.is_system) {
            pendingBanRenderKeys.add(banRenderedMessageKey(message));
            while (pendingBanRenderKeys.size > 20) pendingBanRenderKeys.delete(pendingBanRenderKeys.values().next().value);
        }
        scheduleAnalysis({ smart: true, delay: 350 });
    });
    const handleHistoryMutation = () => {
        markSmartResultsStale();
        scheduleAnalysis({ smart: true, forceSmart: true, delay: 250 });
    };
    const handleSourceMutation = (payload, { overwrite = false, count = false } = {}) => {
        const { message, changed } = captureOriginalFromEvent(payload, { overwrite });
        if (count && message) updateBanHitsForMessage(message);
        if (!changed && !count) return;
        handleHistoryMutation();
    };
    const scheduleSourceMutation = (payload) => {
        pendingSourceMutationPayload = payload;
        clearTimeout(sourceMutationTimer);
        sourceMutationTimer = setTimeout(() => {
            const pending = pendingSourceMutationPayload;
            pendingSourceMutationPayload = null;
            sourceMutationTimer = null;
            if (runtimeActive) handleSourceMutation(pending);
        }, 450);
    };
    listen('CHARACTER_MESSAGE_RENDERED', (payload) => {
        const { message, changed } = captureOriginalFromEvent(payload);
        if (!message) return;
        const renderKey = banRenderedMessageKey(message);
        if (!pendingBanRenderKeys.delete(renderKey)) return;
        updateBanHitsForMessage(message);
        if (changed) handleHistoryMutation();
    });
    listen('MESSAGE_EDITED', (payload) => handleSourceMutation(payload, { overwrite: true, count: true }));
    // MESSAGE_UPDATED can fire repeatedly while another extension is rendering
    // or while text is streaming. Collapse the burst and ignore display-only updates.
    listen('MESSAGE_UPDATED', scheduleSourceMutation);
    listen('MESSAGE_DELETED', () => {
        reconcileOffenseEvidence();
        handleHistoryMutation();
    });
    listen('MESSAGE_SWIPED', (payload) => handleSourceMutation(payload, { count: true }));
    listen('MESSAGE_SWIPE_DELETED', (payload) => {
        const { message } = captureOriginalFromEvent(payload);
        if (message) updateBanHitsForMessage(message);
        else reconcileOffenseEvidence();
        handleHistoryMutation();
    });
    listen('GENERATION_STARTED', (payload, options = {}, dryRun = false) => {
        if (dryRun || payload?.dryRun || options?.dryRun) return;
        const rawType = typeof payload === 'string'
            ? payload
            : payload?.type ?? payload?.generationType ?? payload?.generation_type;
        const type = String(rawType ?? '').trim().toLocaleLowerCase() || 'normal';
        if (!ALLOWED_GENERATION_TYPES.has(type)) {
            if (type === 'quiet') {
                quietGenerationCandidateActive = true;
                if (!mainGenerationActive) {
                    observedGenerationType = 'normal';
                    generationChatSnapshot = captureConversationEvidence(getContext().chat);
                }
                installPresetPlacementFetchHook();
                installPresetPromptCapture(presetPromptApi?.promptManager ?? getContext()?.promptManager);
            }
            return;
        }
        observedGenerationType = type;
        skipCurrentGeneration = false;
        clearInjectedPrompt();
        mainGenerationActive = true;
        generationChatSnapshot = captureConversationEvidence(getContext().chat);
        setPendingGuardReport('검수 대기 · 본문 요청 확인 중');
        installPresetPlacementFetchHook();
        installPresetPromptCapture(presetPromptApi?.promptManager ?? getContext()?.promptManager);
        preparePendingGroupsFromCurrentChat(observedGenerationType);
    });
    // PROMPT_READY is shared with generateRaw and has no generation type.
    // Never inject there: wait for the request-specific SETTINGS_READY payload.
    listen('CHAT_COMPLETION_SETTINGS_READY', (payload) => {
        if (payload?.dryRun) return;
        const decision = mainRequestDecision(payload, captureRequestStack());
        if (!decision.eligible || !activateMainRequest(decision)) return;
        installPresetPlacementFetchHook();
        rememberMainRequest(payload, decision, true);
        preparePendingGroupsFromCurrentChat(decision.type);
        // Operate on the outbound copy, never on shared chat message objects.
        payload.messages = payload.messages.map((message) => ({ ...message,
            content: Array.isArray(message.content) ? message.content.map((part) => ({ ...part })) : message.content,
        }));
        applyPendingGroupsToFinalMessages(payload?.messages, 'chat-completion-settings-ready');
        rememberMainRequest(payload, decision);
    });
    listen('GENERATION_ENDED', () => {
        setPendingGuardReport('검수 미실행 · 본문 요청 경로 미확인', true);
        clearInjectedPrompt();
    });
    listen('GENERATION_STOPPED', clearInjectedPrompt);
    listen('CHAT_CHANGED', () => {
        smartAbortController?.abort();
        clearTimeout(smartTimer);
        clearTimeout(sourceMutationTimer);
        sourceMutationTimer = null;
        pendingSourceMutationPayload = null;
        pendingBanRenderKeys.clear();
        smartForcePending = false;
        forceSmartOnNextAnalysis = false;
        clearInjectedPrompt();
        invalidateAnalysis();
        populateProfiles();
        scheduleAnalysis({ smart: false, delay: 120 });
    });
    listen('CHAT_CREATED', () => scheduleAnalysis({ smart: false, delay: 120 }));
    listen('CONNECTION_PROFILE_LOADED', populateProfiles);
    eventsRegistered = true;
}

function unregisterEvents() {
    if (!eventsRegistered) return;
    const eventSource = getContext().eventSource;
    for (const { event, handler } of registeredEventHandlers.splice(0)) {
        if (typeof eventSource.removeListener === 'function') eventSource.removeListener(event, handler);
        else if (typeof eventSource.off === 'function') eventSource.off(event, handler);
    }
    eventsRegistered = false;
}

async function initialize() {
    runtimeActive = true;
    installPresetPlacementFetchHook();
    await loadPresetPromptApi();
    getSettings();
    migrateStoredMemoryOnce();
    registerEvents();
    await initializeUi();
    console.log(`${LOG_PREFIX} v${EXTENSION_VERSION} 로드 완료`);
}

export function onEnable() {
    runtimeActive = true;
    registerEvents();
    if (uiReady) {
        ttottoAddWandButton();
        syncDragBanHandlers();
    }
    scheduleAnalysis({ smart: false, delay: 50 });
}

export function onDisable() {
    runtimeActive = false;
    clearTimeout(analysisTimer);
    clearTimeout(smartTimer);
    clearTimeout(sourceMutationTimer);
    sourceMutationTimer = null;
    pendingSourceMutationPayload = null;
    pendingBanRenderKeys.clear();
    smartForcePending = false;
    forceSmartOnNextAnalysis = false;
    smartAbortController?.abort();
    ttottoClosePopup();
    ttottoRemoveWandButton();
    detachDragBanHandlers();
    unregisterEvents();
    clearInjectedPrompt();
}

export function onClean() {
    uiVisibilityObserver?.disconnect();
    uiVisibilityObserver = null;
    try { globalThis.localStorage?.removeItem(JEV_KEY_STORAGE); globalThis.localStorage?.removeItem(NANOGPT_JEV_KEY_STORAGE); } catch { /* browser policy */ }
    ttottoClosePopup();
    ttottoRemoveWandButton();
    detachPopupEscapeHandler();
    document.getElementById('ttotto-overlay')?.remove();
    const context = getContext();
    delete context.extensionSettings[MODULE_NAME];
    if (context.chatMetadata && typeof context.chatMetadata === 'object') {
        delete context.chatMetadata[CHAT_STATE_KEY];
        saveChatState();
    }
    context.saveSettingsDebounced();
    clearInjectedPrompt();
}

const context = getContext();
const events = getEventTypes(context);
if (events.APP_READY) {
    context.eventSource.on(events.APP_READY, () => {
        if (!runtimeActive) return;
        void initialize().catch((error) => {
            console.error(`${LOG_PREFIX} 초기화 실패`, error);
        });
    });
} else {
    void initialize().catch((error) => console.error(`${LOG_PREFIX} 초기화 실패`, error));
}
