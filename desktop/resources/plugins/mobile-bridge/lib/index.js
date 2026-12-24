/**
 * The mobile bridge: what a phone may ask the desktop harness to do, and on whose
 * authority.
 *
 * The engine already owns every capability the phone needs — sessions, history,
 * search, prompts, model selection, settings and credentials — exposed as Remote
 * methods behind `ctx.typertGateway`. It also refuses to bind beyond loopback,
 * because exposing its own API to a network would expose code execution with it.
 * So this plugin adds exactly two things and reimplements nothing:
 *
 *   1. **Authority**: pairing codes, per-device bearer tokens, a fail-closed scope
 *      table, and revocation. The engine's trust boundary stays untouched.
 *   2. **A mobile-shaped surface**: session/history/event endpoints plus a shared
 *      model document with revisions and a merge rule that reports conflicts
 *      instead of overwriting them. Everything else is available verbatim through
 *      `/mobile/rpc`, gated by the same scope table.
 *
 * Requests reach it through the project's tunnel, which forwards only `/mobile/*`;
 * pairing and device management live under `/mobile-local/*`, which the tunnel
 * does not forward, so a pairing code is never readable from the internet.
 *
 * @module @dsh-desktop/dsh-mobile-bridge
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, unlinkSync, writeFileSync, copyFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { createRequire } from 'node:module';
import { hostname } from 'node:os';
import { basename, dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SCOPE_LABELS, SCOPES, consumePairing, deviceForToken, deviceView, issuePairing, newToken, normalizePublicUrl, readStore, scopeAllows, storePath, writeStore, } from './devices.js';
import { buildDoc, engineOps, mergeDocs, mergeEngineModels, mergePhoneEditsOnto, overlayFor, writableItems, } from './models.js';
import { cursorFromError } from './cursor.js';
import { fetchUpstreamJson } from './upstream.js';
import { qrSvg } from './qr.js';
import { directHosts } from './network.js';
import { startRelayLink } from './relay.js';
import { QuestionsMuxClient } from './mux-client.js';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { connect as netConnect } from 'node:net';
import { networkInterfaces } from 'node:os';
import { normalizeSince } from './hello.js';
import { isLocalRequestAllowed } from './local-guard.js';
import { acceptUpgrade } from './ws.js';
export * from './devices.js';
export * from './hello.js';
export * from './models.js';
export * from './qr.js';
export * from './ws.js';
/** Cordis plugin name — the patch row id. */
export const name = 'dsh-mobile-bridge';
/** Services the host half needs. */
export const inject = ['webServer', 'connection', 'credentials', 'llm'];
/** Public prefix the tunnel forwards. */
export const PUBLIC_PREFIX = '/mobile';
/** Local-only prefix for pairing and device management. */
export const LOCAL_PREFIX = '/mobile-local';
/** Settings namespace that owns provider routes. */
export const MODEL_NS = 'llm-pi-ai';
/** How many event frames are kept for a reconnecting device. */
export const EVENT_BUFFER = 500;
/** Largest request body the bridge accepts. */
const MAX_BODY = 512 * 1024;
const log = (line) => {
    // console.log reaches the desktop shell's engine log reliably.
    console.log(`[dsh-mobile-bridge] ${line}`);
};
const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'app');
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
function sendJson(res, status, payload) {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    // The phone almost always reaches us through the relay, where every byte is
    // paid twice (Cloudflare → server → back). A 348-session list is ~170 KB raw
    // and ~15 KB gzipped; OkHttp advertises gzip and decompresses transparently.
    // `res.req` is the IncomingMessage Node attached to this response.
    const request = res.req;
    const accepted = /\bgzip\b/i.test(String(request?.headers['accept-encoding'] ?? ''));
    if (accepted && body.byteLength >= 1024) {
        const packed = gzipSync(body);
        res.writeHead(status, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            'referrer-policy': 'no-referrer',
            'content-encoding': 'gzip',
            vary: 'accept-encoding',
        });
        res.end(packed);
        return;
    }
    res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
    });
    res.end(body);
}
async function readJsonBody(req, limit = MAX_BODY) {
    const chunks = [];
    let size = 0;
    const iterator = req[Symbol.asyncIterator];
    if (iterator === undefined)
        return {};
    for await (const chunk of req) {
        const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
        size += buffer.length;
        if (size > limit)
            throw new Error('请求体过大');
        chunks.push(buffer);
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    return raw === '' ? {} : JSON.parse(raw);
}
/**
 * 原始字节体（文件上传用）：与 readJsonBody 同样的收集方式，但保留原始字节，
 * 并返回 { ok } 结果而不是抛错——调用方要把可展示的原因原样递给手机。
 */
async function readRawBody(req, limit) {
    const chunks = [];
    let size = 0;
    const iterator = req[Symbol.asyncIterator];
    if (iterator === undefined)
        return { ok: false, code: 'E_EMPTY', message: '文件内容为空' };
    for await (const chunk of req) {
        const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
        size += buffer.length;
        if (size > limit) {
            return { ok: false, code: 'E_TOO_LARGE', message: `文件超过 ${Math.round(limit / 1024 / 1024)}MB 上限` };
        }
        chunks.push(buffer);
    }
    if (size === 0)
        return { ok: false, code: 'E_EMPTY', message: '文件内容为空' };
    return { ok: true, buffer: Buffer.concat(chunks) };
}
/**
 * The part of a request path after a registered prefix.
 *
 * The web server may hand a prefix route either the full path or the path with
 * the prefix already removed, and getting this wrong looks like "the route does
 * not exist" while every exact route keeps working. Both shapes are therefore
 * accepted: strip the prefix when present, use the path as-is otherwise.
 *
 * @param raw - the request's url (with or without query).
 * @param prefix - the registered prefix.
 * @returns the remainder, always starting with `/`.
 */
function pathAfter(raw, prefix) {
    const path = String(raw ?? '/').split('?')[0] ?? '/';
    if (path === prefix || path === `${prefix}/`)
        return '/';
    if (path.startsWith(`${prefix}/`))
        return path.slice(prefix.length);
    return path.startsWith('/') ? path : `/${path}`;
}
/** Bearer token from the Authorization header, or `?token=` for WebSocket upgrades. */
function tokenOf(req) {
    const header = req.headers.authorization;
    const value = Array.isArray(header) ? header[0] : header;
    if (typeof value === 'string' && value.toLowerCase().startsWith('bearer '))
        return value.slice(7).trim();
    const url = String(req.url ?? '');
    const at = url.indexOf('?');
    if (at >= 0) {
        const params = new URLSearchParams(url.slice(at + 1));
        const token = params.get('token');
        if (token !== null && token !== '')
            return token;
    }
    return '';
}
/**
 * Endpoint names that could serve one wire method.
 *
 * A Remote method's endpoint is `${namespace}/${method}` where the namespace is
 * the owning service key — `session.*` is served by the `sessionController`
 * service, so `session.create` lives at `sessionController/create`. Guessing is
 * unnecessary and brittle: the candidates are tried in order and the one that
 * answers is remembered, which also survives a rename in a future engine.
 *
 * @param method - the dotted wire method (`session.create`).
 * @returns endpoint candidates, most likely first.
 */
export function endpointCandidates(method) {
    const at = method.indexOf('.');
    if (at < 0)
        return [method];
    const namespace = method.slice(0, at);
    const name = method.slice(at + 1);
    // The Remote namespace is the service's own key (`session`, `settings`,
    // `credentials`), so the dotted wire name maps to a slash endpoint directly.
    const candidates = [`${namespace}/${name}`, method];
    // The session control service is a second owner of the `session` namespace in
    // some builds; keeping it second costs one retry at most.
    if (namespace === 'session')
        candidates.push(`sessionController/${name}`);
    return [...new Set(candidates)];
}
/** Which endpoint and argument envelope served each method, once discovered. */
const discoveredEndpoints = new Map();
/**
 * Call one engine Remote method.
 *
 * `dispatchRpc` is the same entry the engine's own `/api` route uses, so values
 * are schema-validated and errors carry the engine's own codes; `invoke` is the
 * fallback for a build whose service exposes only that shape.
 */
async function callEngine(ctx, method, payload, signal) {
    const known = discoveredEndpoints.get(method);
    const endpoints = known !== undefined ? [known.endpoint] : endpointCandidates(method);
    const fields = known !== undefined ? [known.field] : [undefined, 'request', '_request', 'payload'];
    let lastError;
    let hint;
    for (const endpoint of endpoints) {
        for (const field of fields) {
            try {
                const value = await invokeEngine(ctx, endpoint, field === undefined ? payload : { [field]: payload }, signal);
                const found = { endpoint, ...(field !== undefined ? { field } : {}) };
                if (known === undefined) {
                    discoveredEndpoints.set(method, found);
                    if (endpoint !== method || field !== undefined) {
                        log(`端点解析：${method} → ${endpoint}${field !== undefined ? `（参数写在 ${field} 里）` : ''}`);
                    }
                }
                return value;
            }
            catch (error) {
                lastError = error;
                const message = error instanceof Error ? error.message : String(error);
                // A naming miss is worth retrying; a parameter-shape miss tells us the
                // field name the descriptor wants, so the next attempt wraps it that way.
                const missing = /missing \"([A-Za-z_][A-Za-z0-9_]*)\"/.exec(message);
                if (missing !== null) {
                    hint = missing[1];
                    if (!fields.includes(hint))
                        fields.push(hint);
                    continue;
                }
                if (!/endpoint|remote method/i.test(message))
                    throw error;
                break;
            }
        }
        void hint;
    }
    // Nothing matched: leave a diagnosis in the message so a user-reported log
    // shows which names were tried and what the engine actually exports.
    const diagnostic = engineDiagnostics(ctx, method, endpoints);
    if (lastError instanceof Error) {
        lastError.message = `${lastError.message} [bridge-diag: ${diagnostic}]`;
    }
    else {
        lastError = new Error(`engine endpoint resolution failed [bridge-diag: ${diagnostic}]`);
    }
    throw lastError;
}
/** Remote-method markers live on the Service prototype under this string key. */
const REMOTE_METHODS_KEY = '@deepseek-ai/dsh-typert-protocol/remote-methods';
/** The bridge's own version, read once from its package.json. */
let bridgeVersionCache;
function bridgeVersion() {
    if (bridgeVersionCache !== undefined)
        return bridgeVersionCache;
    try {
        const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'));
        bridgeVersionCache = typeof pkg.version === 'string' && pkg.version.length > 0 ? pkg.version : '?';
    }
    catch {
        bridgeVersionCache = '?';
    }
    return bridgeVersionCache;
}
/** The engine's version, resolved best-effort through the plugin's module graph. */
let engineVersionCache;
function engineVersion() {
    if (engineVersionCache !== undefined)
        return engineVersionCache;
    const roots = [import.meta.url];
    const entry = process.argv[1];
    if (typeof entry === 'string' && entry.length > 0) {
        try {
            roots.push(pathToFileURL(entry).href);
        }
        catch {
            /* ignore */
        }
    }
    for (const root of roots) {
        try {
            const req = createRequire(root);
            const pkg = req('@deepseek-ai/dsh/package.json');
            if (typeof pkg.version === 'string' && pkg.version.length > 0) {
                engineVersionCache = pkg.version;
                return engineVersionCache;
            }
        }
        catch {
            /* next root */
        }
    }
    engineVersionCache = '?';
    return engineVersionCache;
}
/** Export names of the Remote methods a live Service declares on its prototype. */
function remoteMethodNames(service) {
    try {
        let prototype = Object.getPrototypeOf(service);
        while (prototype !== null) {
            const property = Object.getOwnPropertyDescriptor(prototype, REMOTE_METHODS_KEY);
            if (property !== undefined) {
                const descriptor = property.value;
                const list = Array.isArray(descriptor?.methods) ? descriptor.methods : [];
                return list
                    .map((marker) => typeof marker?.exportName === 'string' && marker.exportName.length > 0
                    ? marker.exportName
                    : typeof marker?.method === 'string'
                        ? marker.method
                        : '')
                    .filter((name) => name.length > 0);
            }
            prototype = Object.getPrototypeOf(prototype);
        }
    }
    catch {
        /* ignore */
    }
    return [];
}
/**
 * One-line engine diagnosis attached to a failed endpoint resolution: which
 * endpoint names were tried, how many Services are alive, and every Service
 * whose namespace mentions the requested one — so a renamed or half-loaded
 * Service is visible directly from the phone's report.
 */
export function engineDiagnostics(ctx, method, tried) {
    const head = (method.split(/[./]/)[0] ?? method).toLowerCase();
    const bits = [`tried=${tried.join('|')}`, `bridge=${bridgeVersion()}`, `engine=${engineVersion()}`];
    try {
        const props = ctx.reflect?.props ?? {};
        const namespaces = [];
        const related = [];
        let services = 0;
        for (const serviceKey of Object.keys(props)) {
            const definition = props[serviceKey];
            if (definition?.type !== 'service')
                continue;
            const receiver = ctx.get(serviceKey);
            if (receiver === null || typeof receiver !== 'object')
                continue;
            const binding = Reflect.get(receiver, 'typertRemote');
            if (binding === null || typeof binding !== 'object')
                continue;
            services += 1;
            const namespace = Reflect.get(binding, 'namespace');
            if (typeof namespace !== 'string' || namespace.length === 0)
                continue;
            if (namespaces.length < 48)
                namespaces.push(namespace);
            if (!namespace.toLowerCase().includes(head))
                continue;
            const names = remoteMethodNames(receiver);
            related.push(names.length > 0 ? `${namespace}=[${names.slice(0, 12).join(',')}${names.length > 12 ? ',…' : ''}]` : `${namespace}=[]`);
        }
        bits.push(`services=${services}`);
        bits.push(related.length > 0 ? `related:${related.slice(0, 6).join(' ')}` : `related:NONE(${head})`);
        if (namespaces.length > 0)
            bits.push(`namespaces=${namespaces.slice(0, 40).join(',')}${namespaces.length > 40 ? ',…' : ''}`);
    }
    catch (error) {
        bits.push(`diag-failed=${error instanceof Error ? error.message : String(error)}`);
    }
    return bits.join('; ');
}
/** Lazily created owner Peer standing in for the phone on in-process calls. */
let enginePeer = null;
/**
 * The engine 0.2.x gateway requires a Peer on every Remote invocation.
 *
 * 0.1.x defaulted a missing peer to the operator Peer; 0.2.x instead calls
 * `assertPeerLive(peer)` first, so an omitted peer throws
 * `Cannot read properties of undefined (reading 'signal')` and every call
 * fails with `gateway/internal`. `connection.createPeer()` is the supported
 * in-process entry (it hands the Peer a scope owned by this plugin context),
 * and 0.1.x simply has no such method — there we keep passing `undefined`.
 */
function ownerPeer(ctx) {
    if (enginePeer !== null)
        return enginePeer;
    const connection = ctx.get('connection');
    if (connection === undefined || typeof connection.createPeer !== 'function')
        return undefined;
    enginePeer = connection.createPeer({ principal: { kind: 'owner' }, interactions: 'answer' });
    return enginePeer;
}
/** Invoke one already-named endpoint. */
async function invokeEngine(ctx, endpoint, payload, signal) {
    const gateway = ctx.get('typertGateway');
    if (gateway === undefined)
        throw new Error('这个引擎没有提供 typertGateway，无法转发调用');
    if (typeof gateway.dispatchRpc === 'function') {
        // The carrier envelope is `{args}` — the gateway validates that a request
        // holds exactly one plain-object `args` field before it resolves anything.
        const result = await gateway.dispatchRpc(endpoint, { args: payload ?? {} }, signal, ownerPeer(ctx));
        if (isRecord(result) && 'ok' in result) {
            if (result.ok === true)
                return result.value;
            throw new EngineCallError(endpoint, result);
        }
        return result;
    }
    if (typeof gateway.invoke === 'function') {
        return await gateway.invoke({ endpoint, args: payload ?? {}, ...(signal !== undefined ? { signal } : {}) });
    }
    throw new Error('typertGateway 的调用接口不认识，无法转发');
}
/** A failure the engine reported for one method call. */
class EngineCallError extends Error {
    method;
    detail;
    constructor(method, result) {
        const record = isRecord(result) ? result : {};
        const failure = isRecord(record.error) ? record.error : record;
        const message = (typeof failure.message === 'string' && failure.message) ||
            (typeof record.message === 'string' && record.message) ||
            `引擎拒绝了这个调用（${method}）`;
        super(message);
        this.name = 'EngineCallError';
        this.method = method;
        this.detail = failure;
    }
    /** The engine's own code, when it sent one. */
    get code() {
        const failure = isRecord(this.detail) ? this.detail : {};
        for (const field of ['code', 'type', 'reason']) {
            const value = failure[field];
            if (typeof value === 'string' && value !== '')
                return value;
        }
        return undefined;
    }
}
/** Map one engine failure onto the mobile error vocabulary. */
function failurePayload(error) {
    if (error instanceof EngineCallError) {
        const code = error.code ?? '';
        const revisionish = /revision|conflict|stale/i.test(`${code} ${error.message}`);
        return {
            code: revisionish ? 'E_REVISION' : /not found|missing/i.test(`${code} ${error.message}`) ? 'E_NOT_FOUND' : 'E_ENGINE',
            message: error.message,
            ...(error.detail !== undefined ? { detail: error.detail } : {}),
        };
    }
    if (error instanceof Error)
        return { code: 'E_BRIDGE', message: error.message };
    return { code: 'E_BRIDGE', message: String(error) };
}
/**
 * Register the bridge.
 *
 * @param ctx - host context; `webServer` and `credentials` are injected.
 * @param config - optional `publicUrl` shown in the pairing page.
 */
export function apply(ctx, config = {}) {
    const webServer = ctx.get('webServer');
    const credentials = ctx.get('credentials');
    // ------------------------------------------------------------------ the store
    const load = () => readStore();
    const save = (store) => writeStore(store);
    // 上一次的「重启电脑端」请求：引擎已经重启过一轮（新进程加载到这里）= 请求已兑现，清掉标记
    try {
        const booted = load();
        if (booted.network?.restartRequestedAt) {
            booted.network = { ...booted.network, restartRequestedAt: null };
            save(booted);
            log('网络路由：重启已完成，清除重启请求标记');
        }
    }
    catch {
        /* 存档坏了也不能挡住引擎启动 */
    }
    const FILES_STORE = join(dirname(storePath()), 'mobile-bridge-files.json');
    /** 引擎「图片生成」的落盘目录（与 harness 约定：$DSH_HOME/generated）。 */
    const GENERATED_DIR = join(dirname(storePath()), 'generated');
    const GENERATED_FILE_RE = /^dsh-img-[A-Za-z0-9-]+\.(?:png|jpe?g|webp|gif)$/;
    const GENERATED_FIND_RE = /dsh-img-[A-Za-z0-9-]+\.(?:png|jpe?g|webp|gif)/g;
    const ATTRIB_PAD_MS = 5_000;
    let filesState = null;
    const loadFileState = () => {
        if (filesState !== null)
            return filesState;
        try {
            const raw = JSON.parse(readFileSync(FILES_STORE, 'utf8'));
            filesState = isRecord(raw) && raw.version === 1 && isRecord(raw.sessions) ? raw : { version: 1, sessions: {} };
        }
        catch {
            filesState = { version: 1, sessions: {} };
        }
        return filesState;
    };
    /** 给 session.list / session.search 的结果附上「已生成文件数」——列表页的信息线索。
     *  只数记账条目、不做 stat；打开会话时 /files 会重新核对存在性。 */
    const withFileCounts = (payload) => {
        const out = (isRecord(payload) ? payload : { items: [] });
        const items = out.items;
        if (!Array.isArray(items))
            return out;
        const state = loadFileState();
        out.items = items.map((item) => {
            if (!isRecord(item))
                return item;
            const sid = sessionIdOf(item);
            const rec = sid !== '' ? state.sessions[sid] : undefined;
            if (!rec || !isRecord(rec.entries))
                return item;
            const count = Object.keys(rec.entries).length + Object.keys(rec.generated ?? {}).length;
            return count > 0 ? { ...item, producedFiles: count } : item;
        });
        return out;
    };
    let filesSaveTimer = null;
    const saveFileStateSoon = () => {
        if (filesSaveTimer !== null)
            return;
        filesSaveTimer = setTimeout(() => {
            filesSaveTimer = null;
            const state = filesState;
            if (state === null)
                return;
            const ids = Object.keys(state.sessions);
            if (ids.length > 400) {
                ids.sort((a, b) => (state.sessions[a]?.updated ?? 0) - (state.sessions[b]?.updated ?? 0));
                for (const id of ids.slice(0, ids.length - 400))
                    delete state.sessions[id];
            }
            try {
                mkdirSync(dirname(FILES_STORE), { recursive: true });
                writeFileSync(FILES_STORE, JSON.stringify(state));
            }
            catch (error) {
                log(`文件归属库写入失败：${error instanceof Error ? error.message : String(error)}`);
            }
        }, 600);
    };
    const APPROVALS_STORE = join(dirname(storePath()), 'mobile-bridge-approvals.json');
    let approvalsState = null;
    const loadApprovals = () => {
        if (approvalsState !== null)
            return approvalsState;
        try {
            const raw = JSON.parse(readFileSync(APPROVALS_STORE, 'utf8'));
            approvalsState = isRecord(raw) && raw.version === 1 && isRecord(raw.pending) && Array.isArray(raw.recent)
                ? raw
                : { version: 1, pending: {}, recent: [] };
        }
        catch {
            approvalsState = { version: 1, pending: {}, recent: [] };
        }
        return approvalsState;
    };
    let approvalsSaveTimer = null;
    const saveApprovalsSoon = () => {
        if (approvalsSaveTimer !== null)
            return;
        approvalsSaveTimer = setTimeout(() => {
            approvalsSaveTimer = null;
            const state = approvalsState;
            if (state === null)
                return;
            if (state.recent.length > 50)
                state.recent.length = 50;
            try {
                mkdirSync(dirname(APPROVALS_STORE), { recursive: true });
                writeFileSync(APPROVALS_STORE, JSON.stringify(state));
            }
            catch (error) {
                log(`审批库写入失败：${error instanceof Error ? error.message : String(error)}`);
            }
        }, 600);
    };
    /** 概括文案：只暴露「要审批什么类型」，不携带任何参数原文。 */
    const approvalKindOf = (toolName) => {
        const name = toolName.toLowerCase();
        if (name === 'pwsh' || name === 'bash' || name.includes('shell') || name.includes('terminal'))
            return { kind: 'command', title: '执行命令需要审批' };
        if (name.includes('fs') || name.includes('file') || name.includes('editor') || name.includes('write'))
            return { kind: 'file', title: '修改文件需要审批' };
        if (name.includes('web') || name.includes('fetch') || name.includes('http'))
            return { kind: 'network', title: '联网访问需要审批' };
        return { kind: 'other', title: '执行操作需要审批' };
    };
    /** 返回新加入的审批标题；重复事件返回空串。 */
    const applyApprovalAsked = (state, sessionId, data, at) => {
        const id = typeof data.id === 'string' ? data.id.trim() : '';
        if (id === '' || state.pending[id] !== undefined)
            return '';
        const toolName = typeof data.toolName === 'string' ? data.toolName : '';
        const { kind, title } = approvalKindOf(toolName);
        state.pending[id] = { approvalId: id, sessionId, kind, title, toolName, status: 'pending', resolution: null, openedAt: at, closedAt: null };
        return title;
    };
    const applyApprovalDecided = (state, sessionId, data, at) => {
        const id = typeof data.id === 'string' ? data.id.trim() : '';
        if (id === '')
            return false;
        const outcome = typeof data.outcome === 'string' ? data.outcome : 'unavailable';
        const rec = state.pending[id];
        if (rec !== undefined) {
            delete state.pending[id];
            rec.status = 'closed';
            rec.resolution = outcome;
            rec.closedAt = at;
            state.recent.unshift(rec);
        }
        else if (!state.recent.some((item) => item.approvalId === id)) {
            state.recent.unshift({ approvalId: id, sessionId, kind: 'other', title: '执行操作需要审批', toolName: '', status: 'closed', resolution: outcome, openedAt: at, closedAt: at });
        }
        else {
            return false;
        }
        if (state.recent.length > 50)
            state.recent.length = 50;
        return true;
    };
    const noteApprovalAsked = (sessionId, data, at = Date.now()) => {
        const state = loadApprovals();
        const title = applyApprovalAsked(state, sessionId, data, at);
        if (title !== '')
            saveApprovalsSoon();
        return title;
    };
    const noteApprovalDecided = (sessionId, data, at = Date.now()) => {
        const state = loadApprovals();
        if (applyApprovalDecided(state, sessionId, data, at))
            saveApprovalsSoon();
    };
    const PROMPTS_STORE = join(dirname(storePath()), 'mobile-bridge-prompts.json');
    let promptsState = null;
    const loadPrompts = () => {
        if (promptsState !== null)
            return promptsState;
        try {
            const raw = JSON.parse(readFileSync(PROMPTS_STORE, 'utf8'));
            promptsState = isRecord(raw) && raw.version === 1 && isRecord(raw.receipts) ? raw : { version: 1, receipts: {} };
        }
        catch {
            promptsState = { version: 1, receipts: {} };
        }
        // 惰性清理：24h TTL + 上限 400
        const now = Date.now();
        const keep = {};
        for (const key of Object.keys(promptsState.receipts)) {
            const rec = promptsState.receipts[key];
            if (rec !== undefined && now - rec.at < 24 * 60 * 60 * 1000)
                keep[key] = rec;
        }
        const keys = Object.keys(keep);
        if (keys.length > 400) {
            keys.sort((a, b) => (keep[a]?.at ?? 0) - (keep[b]?.at ?? 0));
            for (const key of keys.slice(0, keys.length - 400))
                delete keep[key];
        }
        promptsState = { version: 1, receipts: keep };
        return promptsState;
    };
    const savePrompts = () => {
        const state = promptsState;
        if (state === null)
            return;
        try {
            mkdirSync(dirname(PROMPTS_STORE), { recursive: true });
            writeFileSync(PROMPTS_STORE, JSON.stringify(state));
        }
        catch (error) {
            log(`去重库写入失败：${error instanceof Error ? error.message : String(error)}`);
        }
    };
    const acceptPrompt = async (device, requestId, sessionId, mode, textBasis, dispatch) => {
        if (requestId === '')
            return { reused: false, result: await dispatch() };
        const key = `${device.id}:${requestId}`;
        const textSha = createHash('sha256').update(textBasis, 'utf8').digest('hex');
        const state = loadPrompts();
        const seen = state.receipts[key];
        if (seen !== undefined) {
            if (seen.textSha !== textSha || seen.sessionId !== sessionId || seen.mode !== mode) {
                const error = new Error('同一个 requestId 被用于了不同的消息内容');
                error.code = 'E_ID_REUSE';
                throw error;
            }
            return { reused: true, ...(seen.status === 'dispatching' ? { pending: true } : {}) };
        }
        state.receipts[key] = { sessionId, mode, textSha, status: 'dispatching', at: Date.now() };
        savePrompts();
        try {
            const result = await dispatch();
            const rec = state.receipts[key];
            if (rec !== undefined)
                rec.status = 'accepted';
            savePrompts();
            return { reused: false, result };
        }
        catch (error) {
            delete state.receipts[key];
            savePrompts();
            throw error;
        }
    };
    /**
     * 会话工作区里参与「生成文件」归属的扫描范围：cwd 顶层 + outputs/ 一级子目录。
     * outputs/ 是模型放交付物的常用目录（2026-09-28 实案：coastal-cycling.svg 只扫
     * 顶层时永远进不了列表）。条目 key = 相对 cwd 的路径（「outputs/x.svg」），/files
     * 与 /fs 都按这个相对路径取文件。
     */
    const SESSION_SCAN_DIRS = ['', 'outputs'];
    const scanWorkspaceFiles = (cwd) => {
        const out = [];
        for (const sub of SESSION_SCAN_DIRS) {
            const dir = sub === '' ? cwd : join(cwd, sub);
            try {
                for (const entry of readdirSync(dir, { withFileTypes: true })) {
                    if (!entry.isFile() || entry.name.startsWith('.'))
                        continue;
                    try {
                        const stat = statSync(join(dir, entry.name));
                        out.push({ rel: sub === '' ? entry.name : `${sub}/${entry.name}`, size: stat.size, mtime: stat.mtimeMs });
                    }
                    catch {
                        // 单个文件读不到就跳过，别让整个扫描失败
                    }
                }
            }
            catch {
                // 目录不存在（比如还没建 outputs/）就跳过
            }
        }
        return out;
    };
    /** 把若干时间窗内改动过的文件（顶层 + outputs/）记到会话账上；返回新增条数。 */
    const attributeWindows = (rec, cwd, windows) => {
        if (windows.length === 0)
            return 0;
        let added = 0;
        for (const file of scanWorkspaceFiles(cwd)) {
            for (const [start, end] of windows) {
                if (file.mtime >= start - ATTRIB_PAD_MS && file.mtime <= end + ATTRIB_PAD_MS) {
                    rec.entries[file.rel] = { mtime: file.mtime, size: file.size, at: Date.now() };
                    added += 1;
                    break;
                }
            }
        }
        rec.updated = Date.now();
        return added;
    };
    const sessionRec = (sessionId, cwd) => {
        const state = loadFileState();
        const old = state.sessions[sessionId];
        let rec = old;
        if (rec === undefined || rec.cwd !== cwd) {
            // 第一次见，或工作目录换过：工作区旧条目没有意义，重新收集；
            // 但「图片生成」的产物不在工作区里、只跟着会话走，要跟过来。
            rec = {
                cwd,
                updated: Date.now(),
                entries: {},
                ...(old?.generated !== undefined ? { generated: old.generated } : {}),
                ...(old?.genScanned === true ? { genScanned: true } : {}),
            };
            state.sessions[sessionId] = rec;
        }
        return rec;
    };
    /** 单个回合（turn/end 时调用）。 */
    const rememberWindow = (sessionId, cwd, start, end) => {
        const rec = sessionRec(sessionId, cwd);
        const added = attributeWindows(rec, cwd, [[start, end]]);
        if (added > 0)
            saveFileStateSoon();
        return added;
    };
    /**
     * 「图片生成」的产物记账：模型调内置绘图工具时，产物存在 dsh-home/generated
     * 而不是会话工作区——桥接在事件/历史里看到 dsh-img-*.png 引用就把它记到
     * 会话账上，手机端就能像普通生成文件一样预览/下载。
     */
    const rememberGenerated = (sessionId, cwd, names) => {
        let added = 0;
        const rec = sessionRec(sessionId, cwd);
        const gen = (rec.generated ??= {});
        for (const name of names) {
            if (!GENERATED_FILE_RE.test(name) || gen[name] !== undefined)
                continue;
            try {
                const stat = statSync(join(GENERATED_DIR, name));
                if (!stat.isFile())
                    continue;
                gen[name] = { mtime: stat.mtimeMs, size: stat.size, at: Date.now() };
                added += 1;
            }
            catch {
                // 文件还没落盘或已被清理：跳过（下次扫描再试）
            }
        }
        if (added > 0) {
            rec.updated = Date.now();
            saveFileStateSoon();
        }
        return added;
    };
    /** 运行中的回合：sessionId → 起始时间（毫秒）。 */
    const liveTurns = new Map();
    /**
     * 历史会话回填：读它自己的历史页，抽出所有 turn 时间窗，认领目录里现有文件。
     * 两分钟内做过就跳过（新文件只可能出自新的回合，回合由事件钩子记账）。
     */
    const backfillSession = async (sessionId, cwd) => {
        const state = loadFileState();
        const existing = state.sessions[sessionId];
        if (existing !== undefined &&
            existing.cwd === cwd &&
            existing.backfilled === true &&
            Date.now() - existing.updated < 120_000) {
            return;
        }
        const windows = [];
        let beforeSeq;
        for (let pageNo = 0; pageNo < 6; pageNo += 1) {
            const base = { address: { kind: 'session', sessionId }, maxMessages: 300 };
            if (beforeSeq !== undefined)
                base.beforeSeq = beforeSeq;
            let result;
            try {
                result = await readPage(sessionId, base);
            }
            catch {
                break;
            }
            const records = isRecord(result) && Array.isArray(result.records) ? result.records : [];
            if (records.length === 0)
                break;
            let minSeq = Number.POSITIVE_INFINITY;
            let open = null;
            for (const raw of records) {
                const event = isRecord(raw) && isRecord(raw.event) ? raw.event : isRecord(raw) ? raw : {};
                const type = typeof event.type === 'string' ? event.type : '';
                const time = typeof event.time === 'number' ? event.time : 0;
                const seq = typeof event.seq === 'number' ? event.seq : isRecord(raw) && typeof raw.seq === 'number' ? raw.seq : 0;
                if (seq > 0 && seq < minSeq)
                    minSeq = seq;
                if (time <= 0)
                    continue;
                if (type === 'turn/start') {
                    open = time;
                }
                else if (type === 'turn/end' && open !== null) {
                    windows.push([open, time]);
                    open = null;
                }
            }
            if (open !== null)
                windows.push([open, Date.now()]);
            const more = isRecord(result) && result.hasMore === true;
            if (!more || !Number.isFinite(minSeq))
                break;
            beforeSeq = minSeq;
        }
        const rec = sessionRec(sessionId, cwd);
        attributeWindows(rec, cwd, windows);
        rec.backfilled = true;
        saveFileStateSoon();
    };
    const overlayOf = (store) => {
        const raw = store.models;
        return isRecord(raw)
            ? { revision: typeof raw.revision === 'number' ? raw.revision : 0, ...raw }
            : { revision: 0 };
    };
    // ------------------------------------------------------------------- events
    const frames = [];
    const clients = new Map();
    let seq = 0;
    /**
     * Names this counter's lifetime. `seq` restarts with the process, so a phone
     * whose stored watermark outlives a restart must not be trusted (see
     * `normalizeSince`); the epoch is what lets a client notice that happened.
     */
    const epoch = randomUUID();
    /** Highest event seq seen per session, from the live event stream. */
    const headSeqs = new Map();
    const forgetClient = (connection) => {
        const state = clients.get(connection);
        if (state?.timer !== undefined)
            clearTimeout(state.timer);
        clients.delete(connection);
    };
    const helloText = (replay, gap) => JSON.stringify({ kind: 'hello', seq, time: Date.now(), data: { server: { bridge: 'dsh-mobile-bridge', version: 1, epoch }, replay, gap } });
    /** Drain a bounded snapshot before newer live frames, even on reentrant writes. */
    function drainClient(connection, state, initial, ack) {
        if (state.draining || !connection.open || clients.get(connection) !== state)
            return;
        state.draining = true;
        const send = (text) => {
            if (connection.send(text))
                return true;
            forgetClient(connection);
            connection.close(1011);
            return false;
        };
        try {
            if (ack !== undefined && !send(helloText(ack.replay, ack.gap)))
                return;
            let batch = initial;
            while (connection.open && clients.get(connection) === state) {
                if (batch === undefined) {
                    // The global ring also serves as the bounded pending-live queue. If it
                    // wrapped while we were writing, report the lost range before moving on.
                    const oldest = frames[0]?.seq;
                    batch = oldest === undefined ? [] : frames.slice(Math.max(0, state.since - oldest + 1));
                    if (oldest !== undefined && state.since + 1 < oldest) {
                        state.since = oldest - 1;
                        if (!send(helloText(batch.length, true)))
                            return;
                    }
                }
                if (batch.length === 0)
                    break;
                for (const frame of batch) {
                    if (!connection.open || clients.get(connection) !== state)
                        return;
                    if (frame.seq <= state.since)
                        continue;
                    // Advance before writing: socket.write can synchronously reenter publish.
                    state.since = frame.seq;
                    state.delivered = true;
                    if (!send(JSON.stringify(frame)))
                        return;
                }
                batch = undefined;
            }
        }
        finally {
            state.draining = false;
            const deferred = state.deferredHello;
            state.deferredHello = undefined;
            if (deferred !== undefined && connection.open && clients.get(connection) === state)
                handleClientHello(connection, state, deferred);
        }
    }
    function handleClientHello(connection, state, parsed) {
        // A test socket (or another synchronous stream) can deliver hello while a
        // write is in progress. Finish that batch before handling the new cursor.
        if (state.draining) {
            state.deferredHello = parsed;
            return;
        }
        if (state.timer !== undefined)
            clearTimeout(state.timer);
        state.timer = undefined;
        const oldest = frames[0]?.seq;
        // A numerically plausible watermark may still belong to an old process.
        const wrongEpoch = typeof parsed.epoch === 'string' && parsed.epoch !== '' && parsed.epoch !== epoch;
        const info = normalizeSince(wrongEpoch ? 0 : Number(parsed.since ?? 0), seq, oldest);
        // A zero cursor with a known epoch is not a brand-new anonymous client:
        // if the ring starts later than 1, its missing events need reconciliation.
        const zeroCursorGap = parsed.epoch === epoch && info.since === 0 && oldest !== undefined && oldest > 1;
        // Once fallback/live delivery started, replaying older frames would rewind
        // the wire. Signal a gap instead and let a capable client refresh history.
        const cannotRewind = state.delivered && info.since < state.since;
        state.since = state.delivered ? Math.max(state.since, info.since) : info.since;
        state.pending = false;
        const backlog = frames.filter((frame) => frame.seq > state.since);
        drainClient(connection, state, backlog, { replay: backlog.length, gap: wrongEpoch || info.gap || zeroCursorGap || cannotRewind });
    }
    const publish = (frame) => {
        seq += 1;
        const full = { seq, epoch, time: Date.now(), ...frame };
        frames.push(full);
        if (frames.length > EVENT_BUFFER)
            frames.splice(0, frames.length - EVENT_BUFFER);
        for (const [connection, state] of clients) {
            if (!connection.open) {
                forgetClient(connection);
                continue;
            }
            if (!state.pending)
                drainClient(connection, state);
        }
    };
    // One replayable invalidation across desktop settings edits, provider
    // registration/catalogue updates, and phone overlay-only writes. The engine
    // can emit several announcements during a single HMR transaction, and its
    // registry becomes authoritative after that transaction. Never include
    // configuration, credential references, or values in a broadcast frame.
    let modelsChangedTimer;
    const announceModelsChanged = () => {
        if (modelsChangedTimer !== undefined)
            return;
        modelsChangedTimer = setTimeout(() => {
            modelsChangedTimer = undefined;
            publish({ kind: 'event', type: 'models/changed', data: {} });
        }, 150);
        modelsChangedTimer.unref?.();
    };
    try {
        ctx.on('settings/document-updated', ((ns) => {
            if (typeof ns === 'string' && (ns === MODEL_NS || ns.startsWith('llm-') || ns === 'agent-default-model')) {
                announceModelsChanged();
            }
        }), { global: true });
        ctx.on('llm/adapters-updated', announceModelsChanged, { global: true });
        ctx.on('llm/models-updated', announceModelsChanged, { global: true });
        ctx.on('credentials/reference-updated', announceModelsChanged, { global: true });
        ctx.effect?.(() => () => {
            if (modelsChangedTimer !== undefined)
                clearTimeout(modelsChangedTimer);
            modelsChangedTimer = undefined;
        }, 'dsh-mobile-bridge: model invalidation timer');
    }
    catch (error) {
        log(`model change subscription unavailable: ${String(error?.message ?? error)}`);
    }
    /**
     * 撤销设备时立刻掐掉它挂着的所有事件流。只删令牌是不够的：已建立的 WebSocket
     * 不受逐请求鉴权复查，会一直收到全部会话事件直到自然掉线（安全审计 2026-09-27）。
     * 返回关掉的连接数。
     */
    const closeDeviceStreams = (deviceId) => {
        let closed = 0;
        for (const [connection, state] of clients) {
            if (state.deviceId === deviceId) {
                try {
                    connection.close(1000);
                }
                catch {
                    // 已经断了
                }
                forgetClient(connection);
                closed += 1;
            }
        }
        if (closed > 0)
            log(`已断开被撤销设备的事件流（${closed} 条连接）`);
        return closed;
    };
    const sessionIdOf = (session) => {
        if (isRecord(session)) {
            for (const field of ['id', 'sessionId']) {
                const value = session[field];
                if (typeof value === 'string' && value !== '')
                    return value;
            }
            const header = session.header;
            if (isRecord(header) && typeof header.id === 'string')
                return header.id;
        }
        return '';
    };
    // One subscription drives both the phone's stream and its notifications.
    try {
        ctx.on('session/event', ((session, event) => {
            const record = isRecord(event) ? event : {};
            const type = typeof record.type === 'string' ? record.type : 'unknown';
            const sessionId = sessionIdOf(session);
            const sessionSeq = typeof record.seq === 'number' ? record.seq : 0;
            if (sessionId !== '' && sessionSeq > 0) {
                headSeqs.set(sessionId, Math.max(headSeqs.get(sessionId) ?? 0, sessionSeq));
            }
            // 列表缓存失效：回合起止会改标题/时间/运行态，下一次拉列表要拿到新数据
            if (type === 'turn/start' || type === 'turn/end' || type === 'model/selection' || type === 'session/title')
                dropSessionsCache();
            // 图片生成引用：助手消息带出 dsh-img-*.png 时把它记到会话账上（手机端
            // 据此在聊天里显示图片卡、并在「生成的文件」里预览/下载）。旁路记账，
            // 任何失败都不许影响事件流本身。
            try {
                if (sessionId !== '' && type === 'assistant/message') {
                    const hits = JSON.stringify(record.data ?? '').match(GENERATED_FIND_RE);
                    if (hits !== null && hits.length > 0) {
                        void (async () => {
                            try {
                                const cwd = await sessionCwdOf(sessionId);
                                if (cwd !== '')
                                    rememberGenerated(sessionId, cwd, hits);
                            }
                            catch {
                                // 同上：旁路记账
                            }
                        })();
                    }
                }
            }
            catch {
                // 同上
            }
            publish({
                kind: 'event',
                ...(sessionId !== '' ? { sessionId } : {}),
                type,
                data: record.data ?? null,
                // The phone needs the turn/step boundary to place a message.
                ...(isRecord(record) && typeof record.seq === 'number' ? { data: { ...(isRecord(record.data) ? record.data : {}), eventSeq: record.seq } } : {}),
            });
            if (sessionId !== '' && (type === 'session/title' || type === 'model/selection')) {
                announceSessionChanged(sessionId, type === 'session/title' ? 'title' : 'model');
            }
            // 生成文件归属：记住每个回合的时间窗；turn/end 后把窗口内改动过的顶层文件
            // 记到这个会话账上（旁路记账，任何失败都不许影响事件流本身）。
            try {
                if (sessionId !== '') {
                    if (type === 'turn/start') {
                        liveTurns.set(sessionId, typeof record.time === 'number' ? record.time : Date.now());
                    }
                    else if (type === 'turn/end') {
                        const start = liveTurns.get(sessionId);
                        liveTurns.delete(sessionId);
                        const end = typeof record.time === 'number' ? record.time : Date.now();
                        if (start !== undefined) {
                            void (async () => {
                                try {
                                    const cwd = await sessionCwdOf(sessionId);
                                    if (cwd !== '')
                                        rememberWindow(sessionId, cwd, start, end);
                                }
                                catch {
                                    // 归属失败不影响任何其它功能
                                }
                            })();
                        }
                    }
                }
            }
            catch {
                // 同上：旁路记账
            }
            // 审批只读（K2-A）：把 approval/asked、approval/decided 累积成手机可查的脱敏
            // 记录；任何失败都不许影响事件流本身。
            try {
                if (type === 'approval/asked' && isRecord(record.data)) {
                    const at = typeof record.time === 'number' ? record.time : Date.now();
                    const title = noteApprovalAsked(sessionId, record.data, at);
                    if (title !== '') {
                        publish({ kind: 'notify', ...(sessionId !== '' ? { sessionId } : {}), level: 'info', title: '有操作等待电脑端审批', body: `${title} · 请在电脑上处理（手机端仅支持查看）` });
                    }
                }
                else if (type === 'approval/decided' && isRecord(record.data)) {
                    const at = typeof record.time === 'number' ? record.time : Date.now();
                    noteApprovalDecided(sessionId, record.data, at);
                }
            }
            catch {
                // 同上：旁路记账
            }
            if (type === 'turn/end') {
                const reason = isRecord(record.data) ? record.data.reason : undefined;
                const reasonKind = typeof reason === 'string' ? reason : isRecord(reason) && typeof reason.kind === 'string' ? reason.kind : 'ended';
                const failed = /error|fail/i.test(reasonKind);
                const truncated = /max-token/i.test(reasonKind);
                publish({
                    kind: 'notify',
                    ...(sessionId !== '' ? { sessionId } : {}),
                    level: failed ? 'error' : 'info',
                    title: failed ? '回合失败' : truncated ? '输出被截断' : '回合完成',
                    body: failed ? `原因：${reasonKind}` : truncated ? '达到输出长度上限，这一回合没能写完' : '电脑端已结束这次回合',
                });
            }
        }));
    }
    catch (error) {
        log(`订阅会话事件失败：${error instanceof Error ? error.message : String(error)}`);
    }
    const progressBySession = new Map();
    const PROGRESS_MIN_GAP_MS = 1000;
    const emitProgress = (sessionId, entry, force = false) => {
        const now = Date.now();
        if (!force && now - entry.lastEmit < PROGRESS_MIN_GAP_MS)
            return;
        entry.lastEmit = now;
        publish({
            kind: 'event',
            sessionId,
            // Older phones regard any assistant/progress as proof of a response. A
            // waiting attempt must therefore use a distinct, ignorable event type.
            type: entry.phase === 'waiting' ? 'assistant/waiting' : 'assistant/progress',
            data: { turn: entry.turn, step: entry.step, textChars: entry.text, reasoningChars: entry.reason, phase: entry.phase, at: now },
        });
    };
    try {
        ctx.on('agent/assistant-stream', ((...args) => {
            const payload = args.find((arg) => isRecord(arg) && isRecord(arg.frame));
            if (payload === undefined)
                return;
            const frame = payload.frame;
            const attemptId = typeof frame.attemptId === 'string' ? frame.attemptId : '';
            if (attemptId === '')
                return;
            const cut = attemptId.lastIndexOf(':');
            // 引擎提供 agent.session.id，attemptId 的字符串形状只是旧版兼容兜底。
            const agent = isRecord(payload.agent) ? payload.agent : {};
            const sessionId = sessionIdOf(agent.session) || (cut > 0 ? attemptId.slice(0, cut) : '');
            if (sessionId === '')
                return;
            if (frame.type === 'start') {
                const entry = { attemptId, turn: Number(frame.turn ?? 0), step: Number(frame.step ?? 0), text: 0, reason: 0, phase: 'waiting', lastEmit: 0 };
                progressBySession.set(sessionId, entry);
                if (progressBySession.size > 64) {
                    const oldest = progressBySession.keys().next().value;
                    if (oldest !== undefined && oldest !== sessionId)
                        progressBySession.delete(oldest);
                }
                emitProgress(sessionId, entry, true);
                return;
            }
            if (frame.type === 'end') {
                const entry = progressBySession.get(sessionId);
                // 旧尝试的迟到帧不能清掉新尝试。
                if (entry !== undefined && entry.attemptId === attemptId) {
                    emitProgress(sessionId, entry, true);
                    progressBySession.delete(sessionId);
                }
                return;
            }
            if (frame.type !== 'chunk' || !isRecord(frame.chunk))
                return;
            const chunk = frame.chunk;
            // pi-ai also emits usage + error/aborted finish on network failures, even
            // when no provider bytes arrived. Neither is proof of a model response.
            if (chunk.type === 'usage')
                return;
            if (chunk.type === 'finish' && (!isRecord(chunk.reason) || chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted'))
                return;
            let entry = progressBySession.get(sessionId);
            if (entry !== undefined && entry.attemptId !== attemptId)
                return;
            if (entry === undefined) {
                entry = { attemptId, turn: 0, step: 0, text: 0, reason: 0, phase: 'waiting', lastEmit: 0 };
                progressBySession.set(sessionId, entry);
            }
            const previous = entry.phase;
            // chunk 本身意味着上游有响应，但没有非空内容时不宣称已经输出或思考。
            if (entry.phase === 'waiting')
                entry.phase = 'responding';
            if (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text !== '') {
                entry.text += chunk.text.length;
                entry.phase = 'output';
            }
            else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string' && chunk.text !== '') {
                entry.reason += chunk.text.length;
                entry.phase = 'reasoning';
            }
            else if (chunk.type === 'tool-call-delta' && ((typeof chunk.name === 'string' && chunk.name !== '') || (typeof chunk.argumentsDelta === 'string' && chunk.argumentsDelta !== ''))) {
                entry.phase = 'tool';
            }
            else if (chunk.type === 'block-end' && isRecord(chunk.block)) {
                const block = chunk.block;
                if (block.type === 'text' && typeof block.text === 'string' && block.text !== '')
                    entry.phase = 'output';
                else if (block.type === 'reasoning' && typeof block.text === 'string' && block.text !== '')
                    entry.phase = 'reasoning';
                else if (block.type === 'tool-call')
                    entry.phase = 'tool';
            }
            emitProgress(sessionId, entry, entry.phase !== previous);
        }), { global: true });
        log('进度脉冲订阅已就绪：agent/assistant-stream（仅计数，不带内容）');
    }
    catch (error) {
        log(`订阅进度脉冲失败：${error instanceof Error ? error.message : String(error)}`);
    }
    const questionsPending = new Map();
    const questionsRecent = [];
    const settleQuestion = (record, status) => {
        if (!questionsPending.delete(record.eventId))
            return;
        questionsRecent.unshift({ ...record, status, resolvedAt: Date.now() });
        if (questionsRecent.length > 20)
            questionsRecent.length = 20;
        publish({ kind: 'event', sessionId: record.sessionId, type: 'question/resolved', data: { eventId: record.eventId, status } });
    };
    const applyMuxFrame = (frame) => {
        const type = typeof frame.type === 'string' ? frame.type : '';
        if (type === 'waterfall' && frame.event === 'user-questions/request') {
            const eventId = typeof frame.eventId === 'string' ? frame.eventId : '';
            const sessionId = typeof frame.agentId === 'string' ? frame.agentId : '';
            const request = isRecord(frame.request) ? frame.request : {};
            const questions = Array.isArray(request.questions) ? request.questions : [];
            if (eventId === '' || sessionId === '' || questions.length === 0 || questionsPending.has(eventId))
                return;
            const record = { eventId, sessionId, questions, createdAt: Date.now() };
            questionsPending.set(eventId, record);
            const first = isRecord(questions[0]) && typeof questions[0].question === 'string' ? questions[0].question : '模型有一个问题需要你回答';
            log(`收到模型提问：${sessionId.slice(-12)} · ${questions.length} 个问题`);
            publish({ kind: 'notify', level: 'info', sessionId, title: '模型在等你回答', body: first.slice(0, 80) });
            publish({ kind: 'event', sessionId, type: 'question/asked', data: { eventId, questions, createdAt: record.createdAt } });
            return;
        }
        if (type === 'cancel') {
            const eventId = typeof frame.eventId === 'string' ? frame.eventId : '';
            const record = questionsPending.get(eventId);
            if (record === undefined)
                return;
            log(`模型提问已由其他终端处理：${record.sessionId.slice(-12)}`);
            settleQuestion(record, 'cancelled');
        }
        // 其余转发帧（审批、会话状态等）由既有通道承担，这里不重复消费。
    };
    const answerQuestion = async (eventId, answers) => {
        const record = questionsPending.get(eventId);
        if (record === undefined)
            return { ok: false, code: 'E_GONE', message: '这条提问已经结束（可能已在电脑端回答）' };
        const valid = Array.isArray(answers) && answers.every((item) => isRecord(item)
            && typeof item.id === 'string'
            && Array.isArray(item.selected)
            && item.selected.every((label) => typeof label === 'string')
            && (item.custom === undefined || typeof item.custom === 'string'));
        if (!valid)
            return { ok: false, code: 'E_BAD_REQUEST', message: '答案格式不正确' };
        if (questionsMux === null || !questionsMux.ready)
            return { ok: false, code: 'E_OFFLINE', message: '与引擎的提问通道尚未连接，请稍后重试' };
        const result = await questionsMux.submitResult({
            clientId: questionsMux.generation,
            eventId,
            outcome: { kind: 'result', value: { answers } },
        });
        if (!result.ok)
            return { ok: false, code: 'E_ENGINE', message: result.error?.message ?? '引擎没有接受这次回答' };
        log(`手机答案已回传：${record.sessionId.slice(-12)}`);
        settleQuestion(record, 'answered');
        return { ok: true };
    };
    const currentPort = () => {
        try {
            const server = ctx.get('webServer');
            if (server !== undefined && typeof server.port === 'number' && server.port > 0)
                return server.port;
        }
        catch {
            // 拿不到就用默认端口
        }
        return 17731;
    };
    // 登录：引擎的 launch token 只在进程内可见，从自己的连接服务取「带 token 的
    // 地址」，换一次签名 cookie。引擎重启后 cookie 依旧有效（签名密钥持久化）；
    // 被引擎拒绝（401/403）时强制重换。
    // 连接服务经可选注入捕获（cordis 隔离：不声明 inject 就拿不到别的插件服务）。
    let connectionService;
    ctx.inject(['connection'], (connectionCtx) => {
        connectionService = connectionCtx.connection;
    });
    let engineAuthCookie = null;
    let engineAuthExpiry = 0;
    const engineCookie = async (refresh = false) => {
        if (refresh) {
            engineAuthCookie = null;
            engineAuthExpiry = 0;
        }
        if (engineAuthCookie !== null && Date.now() < engineAuthExpiry)
            return engineAuthCookie;
        const connection = connectionService ?? ctx.get('connection');
        const base = `http://127.0.0.1:${currentPort()}`;
        let authed = typeof connection?.authenticatedUrl === 'function' ? connection.authenticatedUrl(base) : '';
        if (authed === '') {
            const entries = [];
            // dsh >= 0.3 provides auth URLs via webserver/entry-url instead of connection.authenticatedUrl.
            const eventCtx = ctx;
            eventCtx.emit?.(webServer, 'webserver/entry-url', base, entries);
            authed = entries.find((entry) => {
                try {
                    const url = new URL(entry.url ?? '');
                    return url.origin === base && url.searchParams.has('token');
                }
                catch {
                    return false;
                }
            })?.url ?? '';
        }
        const token = (() => {
            try {
                const url = new URL(authed);
                return url.searchParams.get('token') ?? '';
            }
            catch {
                // fallthrough
            }
            return '';
        })();
        if (token === '')
            throw new Error('连接服务未提供登录令牌');
        const cookie = await new Promise((resolve, reject) => {
            const request = httpRequest({ host: '127.0.0.1', port: currentPort(), path: `/?token=${encodeURIComponent(token)}` }, (response) => {
                response.resume();
                const header = response.headers['set-cookie'];
                const first = Array.isArray(header) ? header[0] : header;
                if (typeof first !== 'string' || first === '') {
                    reject(new Error(`登录换取 cookie 失败：HTTP ${response.statusCode ?? 0}`));
                    return;
                }
                const pair = first.split(';')[0] ?? '';
                const maxAge = (() => {
                    const match = /max-age=(\d+)/i.exec(first);
                    return match === null ? 1800 : Number(match[1]);
                })();
                engineAuthExpiry = Date.now() + Math.max(60, maxAge - 120) * 1000;
                resolve(pair);
            });
            request.setTimeout(10000, () => {
                request.destroy(new Error('登录请求超时'));
            });
            request.on('error', (error) => reject(error));
            request.end();
        });
        engineAuthCookie = cookie;
        return cookie;
    };
    let questionsMux = null;
    let questionsMuxLogAt = 0;
    const startQuestionsMux = () => {
        if (questionsMux !== null)
            return;
        const client = new QuestionsMuxClient({
            port: currentPort,
            cookie: engineCookie,
            retryDelayMs: 3000,
            handlers: {
                onReady: (id) => log(`用户提问通道已接入引擎（Remote 客户端 ${id.slice(0, 8)}…）：手机可以直接回答模型提问`),
                onFrame: applyMuxFrame,
                onDown: (reason) => {
                    const now = Date.now();
                    if (now - questionsMuxLogAt > 60000) {
                        questionsMuxLogAt = now;
                        log(`用户提问通道断开：${reason}（稍后自动重连）`);
                    }
                },
            },
        });
        questionsMux = client;
        client.start();
    };
    // ------------------------------------------------------------------- helpers
    const authenticate = (req) => {
        const token = tokenOf(req);
        if (token === '')
            return { error: { code: 'E_UNAUTHORIZED', message: '缺少设备令牌' } };
        const store = load();
        const device = deviceForToken(store, token);
        if (device === undefined)
            return { error: { code: 'E_UNAUTHORIZED', message: '令牌无效或已被解除绑定' } };
        device.lastSeenAt = Date.now();
        try {
            save(store);
        }
        catch {
            // A read-only home must not turn a valid token into a failure.
        }
        return { device, store };
    };
    /**
     * Whether a device holds a scope, with the same implication the method table
     * uses: a device trusted with configuration is not less trusted with a message.
     */
    const holdsScope = (device, needed) => {
        if (device.scopes.includes(needed))
            return true;
        if (needed === 'read')
            return device.scopes.some((scope) => scope === 'prompt' || scope === 'config' || scope === 'admin');
        if (needed === 'prompt')
            return device.scopes.some((scope) => scope === 'config' || scope === 'admin');
        return false;
    };
    const requireScope = (device, needed) => holdsScope(device, needed)
        ? { ok: true }
        : { ok: false, code: 'E_FORBIDDEN', message: `这台设备没有被授予「${SCOPE_LABELS[needed]}」权限，请在电脑端重新配对并勾选` };
    /**
     * Read one page of a session's log through the engine's own paging method.
     *
     * `session.page` demands a `throughSeq` at or below the session's cursor, and a
     * reader that has not watched the session cannot know that cursor yet. The
     * engine names it in its refusal ("past cursor N"), so the cursor is learned
     * from that one error and then kept fresh by the event stream the bridge is
     * already subscribed to.
     */
    const readPage = async (sessionId, base) => {
        for (let tries = 0; tries < 3; tries += 1) {
            const through = headSeqs.get(sessionId) ?? Number.MAX_SAFE_INTEGER;
            try {
                return await callEngine(ctx, 'session.page', { ...base, throughSeq: through });
            }
            catch (error) {
                const text = String(error?.message ?? error);
                const parsed = cursorFromError(text);
                if (parsed === null)
                    throw error;
                headSeqs.set(sessionId, parsed);
            }
        }
        throw new Error('无法确定会话游标');
    };
    /** 审批回填：待审批只可能出现在「运行中」的会话里；逐个扫描其最近一页历史，
     *  与内存记录合并。全部读取成功才认为集合完整（N2 §4.1 的一致性口径）。 */
    const backfillApprovals = async () => {
        try {
            const listed = (await callEngine(ctx, 'session.list', {}));
            const items = isRecord(listed) && Array.isArray(listed.items) ? listed.items : [];
            let complete = true;
            const state = loadApprovals();
            for (const item of items) {
                if (!isRecord(item) || item.running !== true)
                    continue;
                const sid = sessionIdOf(item);
                if (sid === '')
                    continue;
                try {
                    const page = (await readPage(sid, { address: { kind: 'session', sessionId: sid }, maxMessages: 160 }));
                    const records = isRecord(page) && Array.isArray(page.records) ? page.records : [];
                    for (const record of records) {
                        if (!isRecord(record))
                            continue;
                        const ev = isRecord(record.event) ? record.event : record;
                        const type = typeof ev.type === 'string' ? ev.type : '';
                        const data = isRecord(ev.data) ? ev.data : {};
                        const at = typeof ev.time === 'number' ? ev.time : Date.now();
                        if (type === 'approval/asked')
                            applyApprovalAsked(state, sid, data, at);
                        else if (type === 'approval/decided')
                            applyApprovalDecided(state, sid, data, at);
                    }
                }
                catch {
                    complete = false;
                }
            }
            saveApprovalsSoon();
            return complete;
        }
        catch {
            return false;
        }
    };
    /** The settings namespace view for the model document. */
    const modelNamespace = async () => {
        const described = (await callEngine(ctx, 'settings.describe', {}));
        const namespaces = isRecord(described) && Array.isArray(described.namespaces) ? described.namespaces : [];
        for (const view of namespaces) {
            if (isRecord(view) && view.ns === MODEL_NS)
                return view;
        }
        return undefined;
    };
    const buildModelDocFor = async (store) => {
        const view = await modelNamespace();
        const refs = new Set();
        const value = isRecord(view?.value) ? view?.value : {};
        const providers = isRecord(value.providers) ? value.providers : {};
        for (const provider of Object.values(providers)) {
            if (isRecord(provider) && typeof provider.apiKeyEnv === 'string')
                refs.add(provider.apiKeyEnv);
        }
        const keyConfigured = {};
        for (const ref of refs) {
            try {
                const described = await credentials?.describe(ref);
                keyConfigured[ref] = described?.configured === true;
            }
            catch {
                keyConfigured[ref] = false;
            }
        }
        return buildDoc(view, overlayOf(store), keyConfigured, Date.now(), networkOf(store).routes ?? {});
    };
    /** The engine's live LLM registry, minus the routes this bridge configures. */
    const engineModelGroups = async (owned) => {
        const llm = ctx.get('llm');
        if (llm === undefined || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function')
            return [];
        const groups = [];
        for (const provider of llm.listProviders()) {
            if (typeof provider?.id !== 'string' || provider.id === '' || owned.has(provider.id))
                continue;
            try {
                const models = await llm.listModels(provider.id);
                const entries = [];
                for (const model of models) {
                    if (typeof model?.id !== 'string' || model.id === '')
                        continue;
                    let resolved;
                    try {
                        resolved = await llm.resolveModelInfo(provider.id, model.id);
                    }
                    catch {
                        resolved = undefined;
                    }
                    const efforts = resolved?.reasoning?.efforts;
                    entries.push({
                        id: model.id,
                        ...(typeof model.name === 'string' && model.name !== '' ? { name: model.name } : {}),
                        ...(typeof model.description === 'string' && model.description !== '' ? { description: model.description } : {}),
                        ...(typeof resolved?.context?.contextWindow === 'number' ? { contextWindow: resolved.context.contextWindow } : {}),
                        ...(typeof resolved?.defaultMaxTokens === 'number' ? { maxTokens: resolved.defaultMaxTokens } : {}),
                        ...(Array.isArray(resolved?.inputModalities) ? { input: resolved.inputModalities.map(String) } : {}),
                        ...(Array.isArray(efforts) && efforts.length > 0
                            ? { reasoningEfforts: Object.fromEntries(efforts.map((effort) => [String(effort.id), String(effort.id)])) }
                            : {}),
                        ...(typeof resolved?.reasoning?.defaultEffort === 'string' ? { defaultEffort: resolved.reasoning.defaultEffort } : {}),
                    });
                }
                if (entries.length > 0) {
                    groups.push({
                        id: provider.id,
                        ...(typeof provider.name === 'string' && provider.name !== '' ? { name: provider.name } : {}),
                        models: entries,
                    });
                }
            }
            catch (error) {
                log(`引擎模型目录读取失败：${provider.id}（${String(error?.message ?? error)}）`);
            }
        }
        return groups;
    };
    /**
     * The document the phone renders: the bridge-owned `llm-pi-ai` rows plus
     * every other provider the engine currently advertises (official DeepSeek
     * login, official API key, plugin routes) as read-only rows.
     *
     * Before 0.2.45 only `llm-pi-ai` was read, so a phone could not see — let
     * alone switch to — the official DeepSeek models the desktop shows.
     */
    const buildModelDoc = async (store) => {
        const managed = await buildModelDocFor(store);
        const groups = await engineModelGroups(new Set(managed.providers.map((provider) => provider.id)));
        return mergeEngineModels(managed, groups);
    };
    const networkOf = (store) => store.network ?? {};
    /** provider id → baseURL（从 llm-pi-ai 命名空间视图里读）。 */
    const providerBaseUrls = async () => {
        const view = await modelNamespace();
        const value = isRecord(view?.value) ? view.value : {};
        const providers = isRecord(value.providers) ? value.providers : {};
        const out = {};
        for (const [pid, raw] of Object.entries(providers)) {
            if (isRecord(raw) && typeof raw.baseURL === 'string')
                out[pid] = raw.baseURL;
        }
        return out;
    };
    /**
     * 当前网络路由快照（含算好的直连主机列表，顺带持久化 noProxyHosts 供桌面壳读取）。
     */
    const networkSnapshot = async () => {
        const store = load();
        const network = networkOf(store);
        const baseUrls = await providerBaseUrls();
        const routes = network.routes ?? {};
        const hosts = directHosts(baseUrls, routes);
        if (JSON.stringify(hosts) !== JSON.stringify(network.noProxyHosts ?? [])) {
            store.network = { ...network, noProxyHosts: hosts };
            save(store);
        }
        const providers = Object.keys(baseUrls)
            .sort()
            .map((pid) => ({
            id: pid,
            host: (() => {
                try {
                    return new URL(baseUrls[pid]).hostname.toLowerCase();
                }
                catch {
                    return '';
                }
            })(),
            route: routes[pid] ?? null,
        }));
        return {
            proxyUrl: String(network.proxyUrl ?? ''),
            routes,
            noProxyHosts: hosts,
            providers,
            revision: network.revision ?? 0,
            restartRequestedAt: network.restartRequestedAt ?? null,
        };
    };
    /** Public URL from the profile config, before the store's own value wins. */
    const configuredPublicUrl = () => (config.publicUrl ?? '').trim().replace(/\/+$/, '');
    /**
     * Effective public base URL. The store's value wins over the profile config so
     * the settings page can change it without an engine restart; the config stays
     * as the fallback for machines that set it before this existed.
     */
    const publicUrl = () => {
        const stored = normalizePublicUrl(load().publicUrl);
        return stored !== '' ? stored : configuredPublicUrl();
    };
    const publicUrlSource = () => {
        if (normalizePublicUrl(load().publicUrl) !== '')
            return 'store';
        return configuredPublicUrl() !== '' ? 'config' : '';
    };
    // ---- 手机侧入口地址：中继 > 显式公网地址 > 局域网 ----
    // relayKey/lanAddress 的值由 apply 末尾的中继与局域网两块赋值；这里只声明引用，
    // 闭包在请求时才读取，所以顺序无关。
    let relayKey = '';
    let relayLink = null;
    let lanAddress = '';
    const LAN_PORT = 17732;
    /**
     * 中继给手机用的入口（链路不在线就不给，避免把手机指到连不上的路）。
     *
     * 用 nav-cn.zhuquan.xyz（Cloudflare 隧道，与 relay 同一后端 8790）而不是 cn:8443 直连：
     * 实测部分手机（小米 Turbo 3 / Android 15）连 cn.zhuquan.xyz 的 443/8443 时，TCP 刚建立
     * 就在 TLS 之前被本机掐断（中继侧记录 9–14ms、请求从未到达处理器），App 于是回退到
     * relay.zhuquan.xyz —— 那是 App 判定的「旧线路」，每次启动都提示重新配对。
     * nav-cn 走 CF 隧道可用，且不在 App 的旧线路名单（relay.zhuquan.xyz / m.zhuquan.xyz）里，
     * 提示自然消失。直连入口（cn:443 与 :8443）仍在中继上监听，需要时可随时换回。
     */
    const relayBase = () => {
        if (relayLink === null || relayKey === '')
            return '';
        if (relayLink.status() !== 'online')
            return '';
        return `https://nav-cn.zhuquan.xyz/m/${relayKey}`;
    };
    const lanBase = () => (lanAddress === '' ? '' : `http://${lanAddress}:${LAN_PORT}`);
    /** 配对二维码/链接用的基地址。 */
    const phoneBase = () => relayBase() || lanBase() || publicUrl();
    const pairingUrl = (code) => {
        const base = phoneBase();
        return base === '' ? code : `${base}/mobile/?pair=${encodeURIComponent(code)}`;
    };
    // -------------------------------------------------------------- local routes
    const localState = () => {
        const store = load();
        const pairing = store.pairing;
        const live = pairing !== undefined && pairing.expiresAt > Date.now();
        return {
            storePath: storePath(),
            pairCode: live ? pairing?.code : null,
            pairExpiresAt: live ? pairing?.expiresAt : null,
            pairUrl: live && pairing !== undefined ? pairingUrl(pairing.code) : null,
            publicUrl: publicUrl(),
            phoneUrl: phoneBase(),
            relay: {
                enabled: relayLink !== null,
                status: relayLink?.status() ?? 'off',
                path: relayBase() === '' ? '' : 'direct',
            },
            publicUrlSource: publicUrlSource(),
            publicUrlConfigured: configuredPublicUrl(),
            devices: store.devices.map(deviceView),
            scopes: SCOPES.map((scope) => ({ id: scope, label: SCOPE_LABELS[scope] })),
        };
    };
    const pairingPage = () => {
        const state = localState();
        const code = state.pairCode;
        const devices = state.devices;
        const url = state.pairUrl;
        const rows = devices
            .map((device) => `<li><strong>${String(device.name ?? '未命名')}</strong> · ${String(device.platform ?? '')} · ${device.scopes.join('/')} · 最后活跃 ${new Date(Number(device.lastSeenAt ?? 0)).toLocaleString('zh-CN')} · <button data-revoke="${String(device.id)}">解除</button></li>`)
            .join('');
        return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>移动端配对 · DeepSeek Harness</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 14px/1.7 system-ui, "Microsoft YaHei", sans-serif; margin: 0; padding: 28px; background: #f7f8fa; color: #1b1c1e; }
  @media (prefers-color-scheme: dark) { body { background: #17181b; color: #ececf1; } }
  main { max-width: 640px; margin: 0 auto; }
  h1 { font-size: 18px; margin: 0 0 4px; }
  p.sub { color: #6b6d73; margin: 0 0 20px; }
  .card { background: rgba(127,127,127,.08); border: 1px solid rgba(127,127,127,.2); border-radius: 14px; padding: 18px 20px; margin-bottom: 16px; }
  .code { font: 700 30px/1.2 ui-monospace, Consolas, monospace; letter-spacing: 3px; margin: 8px 0 2px; }
  .muted { color: #6b6d73; font-size: 12px; }
  code.url { display: block; word-break: break-all; font-size: 12px; margin-top: 8px; color: #6b6d73; }
  ul { list-style: none; padding: 0; margin: 0; }
  li { padding: 8px 0; border-bottom: 1px solid rgba(127,127,127,.15); display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  li:last-child { border-bottom: 0; }
  button { font: inherit; padding: 6px 12px; border-radius: 9px; border: 1px solid rgba(127,127,127,.3); background: transparent; color: inherit; cursor: pointer; }
  button.primary { background: #4176e6; border-color: #4176e6; color: #fff; }
  a { color: #4176e6; }
  .netrow { display: flex; gap: 10px; align-items: center; justify-content: space-between; padding: 7px 0; border-bottom: 1px solid rgba(127,127,127,.15); flex-wrap: wrap; }
  .netrow:last-child { border-bottom: 0; }
  .netrow button { padding: 4px 10px; border-radius: 8px; }
  .netbtns { display: flex; gap: 6px; }
</style></head><body><main>
<h1>移动端配对</h1>
<p class="sub">${state.phoneUrl !== '' ? `手机扫码或打开 <code>${String(state.phoneUrl)}/mobile/</code> 即可配对（推荐用下面的二维码，地址自动带入）。` : '（云端中继尚未连上，也没配公网地址：下面这串码需要手机手填电脑地址）'}</p>
<div class="card">
  ${code !== null ? `<div class="muted">配对码（5 分钟有效）</div><div class="code">${code}</div>` : '<div class="muted">当前没有有效配对码。</div>'}
  ${url !== null ? `<code class="url">${url}</code>` : ''}
  <p><button class="primary" data-rotate="1">${code !== null ? '重新生成' : '生成配对码'}</button></p>
</div>
<div class="card">
  <div class="muted">已绑定的设备（${devices.length}）</div>
  <ul>${rows === '' ? '<li class="muted">还没有设备绑定</li>' : rows}</ul>
</div>
<div class="card">
  <div class="muted">模型网络 · 每个提供商可选「自动（代理）/ 直连」——有的提供商必须走代理才能用，有的必须直连。改动需重启电脑端后生效。</div>
  <div id="netRows" class="muted" style="margin-top:6px">加载中…</div>
  <p class="netrow" style="margin-top:12px"><span>代理地址</span><input id="netProxy" style="flex:1;min-width:200px;padding:6px 10px;border-radius:9px;border:1px solid rgba(127,127,127,.3);background:transparent;color:inherit;font:inherit" placeholder="http://127.0.0.1:7897（留空 = 全部直连）" /></p>
  <p style="margin:12px 0 0"><button data-netsave="1">保存网络设置</button> <button class="primary" data-netrestart="1">保存并重启电脑端</button></p>
  <p class="muted" id="netHint"></p>
</div>
<script>
const refresh = () => location.reload();
document.addEventListener('click', async (event) => {
  const target = event.target;
  if (target.dataset.rotate) { await fetch('${LOCAL_PREFIX}/rotate', { method: 'POST' }); refresh(); }
  if (target.dataset.revoke) {
    if (!confirm('解除这台设备？它会立刻失去访问权限。')) return;
    await fetch('${LOCAL_PREFIX}/devices/' + target.dataset.revoke, { method: 'DELETE' });
    refresh();
  }
});
</script>
<script>
const netRows = document.getElementById('netRows');
const netHint = document.getElementById('netHint');
const netProxy = document.getElementById('netProxy');
let net = null;
const netRender = () => {
  if (!net) return;
  netProxy.value = net.proxyUrl || '';
  const routes = net.routes || {};
  netRows.innerHTML = (net.providers || []).map(function (p) {
    const cur = routes[p.id] || '';
    const b = function (v, label) { return '<button data-netpick="' + p.id + '" data-route="' + v + '"' + (cur === v ? ' class="primary"' : '') + '>' + label + '</button>'; };
    return '<div class="netrow"><span>' + p.id + '<span class="muted">' + (p.host ? ' · ' + p.host : '') + '</span></span><span class="netbtns">' + b('', '自动') + b('proxy', '代理') + b('direct', '直连') + '</span></div>';
  }).join('');
  netHint.textContent = net.restartRequestedAt ? '已请求重启，电脑端将在数秒内自动重启…' : '"自动" = 默认走代理；直连的提供商会绕过代理（立即生效需重启电脑端）。';
};
const netSave = async (restart) => {
  await fetch('${LOCAL_PREFIX}/network', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ proxyUrl: netProxy.value.trim(), routes: net.routes, restart: !!restart }) });
  net = (await (await fetch('${LOCAL_PREFIX}/network')).json()).network;
  netRender();
  if (restart) netHint.textContent = '已请求重启，电脑端将在数秒内自动重启…';
  else netHint.textContent = '已保存——重启电脑端后生效。';
};
document.addEventListener('click', async (event) => {
  const t = event.target;
  if (t && t.dataset && t.dataset.netpick) {
    net.routes = net.routes || {};
    if (t.dataset.route) net.routes[t.dataset.netpick] = t.dataset.route;
    else delete net.routes[t.dataset.netpick];
    netRender();
    return;
  }
  if (t && t.dataset && t.dataset.netsave) { await netSave(false); return; }
  if (t && t.dataset && t.dataset.netrestart) { await netSave(true); return; }
});
(async () => {
  try { net = (await (await fetch('${LOCAL_PREFIX}/network')).json()).network; netRender(); }
  catch (e) { netRows.textContent = '读取失败：' + e; }
})();
</script>
</main></body></html>`;
    };
    // Prefix routes must NOT end with a slash: the web server matches a prefix by
    // `pathname === prefix || pathname.startsWith(prefix + '/')`, so a trailing
    // slash matches nothing at all — the symptom is every exact route working
    // while the prefix routes look like they were never registered.
    webServer.register({
        kind: 'prefix',
        path: LOCAL_PREFIX,
        handler: (req, res) => {
            // 防 DNS 重绑定 / 跨站 POST：只认环回 Host（及环回 Origin，若有）。
            if (!isLocalRequestAllowed(req.headers)) {
                sendJson(res, 403, { ok: false, code: 'E_FORBIDDEN', message: '本机配对页只接受环回地址访问' });
                return;
            }
            const path = pathAfter(req.url, LOCAL_PREFIX);
            if (path.startsWith('/state')) {
                sendJson(res, 200, localState());
                return;
            }
            if (path === '/rotate') {
                if (req.method !== 'POST') {
                    sendJson(res, 405, { ok: false, code: 'E_METHOD', message: '配对码必须通过 POST 生成' });
                    return;
                }
                const store = load();
                const pairing = issuePairing(store);
                save(store);
                log(`已生成配对码（5 分钟内有效）`);
                sendJson(res, 200, { ok: true, code: pairing.code, expiresAt: pairing.expiresAt });
                return;
            }
            // QR for the current pairing link, rendered server-side so the settings
            // page only needs an <img> and the shell and the plugin always draw the
            // same code for the same link.
            if (path.startsWith('/qr')) {
                const state = localState();
                const code = state.pairCode;
                const link = state.pairUrl;
                if (code === null || link === null) {
                    // Say which half is missing: "no code yet" and "no public address" are
                    // different fixes, and the old build reported the wrong one whenever
                    // both were missing.
                    const missingBase = publicUrl() === '';
                    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
                    res.end(missingBase
                        ? '还没有配置公网地址，二维码会指向不可达的地址：请在上方填入公网地址后重试。'
                        : '当前没有有效配对码：先生成配对码。');
                    return;
                }
                try {
                    const svg = qrSvg(link);
                    res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'no-store' });
                    res.end(svg);
                }
                catch (error) {
                    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
                    res.end(`二维码生成失败：${error instanceof Error ? error.message : String(error)}`);
                }
                return;
            }
            // Public address used by the QR. Stored in the bridge's own store, so the
            // settings page can change it without an engine restart.
            if (path.startsWith('/config')) {
                if (req.method !== 'POST') {
                    sendJson(res, 200, {
                        ok: true,
                        publicUrl: publicUrl(),
                        publicUrlSource: publicUrlSource(),
                        configuredUrl: configuredPublicUrl(),
                        storePath: storePath(),
                    });
                    return;
                }
                void (async () => {
                    try {
                        const body = await readJsonBody(req);
                        const raw = String(body.publicUrl ?? '').trim();
                        const next = normalizePublicUrl(raw);
                        if (raw !== '' && next === '') {
                            sendJson(res, 200, {
                                ok: false,
                                code: 'E_PUBLIC_URL',
                                message: '公网地址需要以 http:// 或 https:// 开头，例如 https://m.example.com（留空表示清除）。',
                            });
                            return;
                        }
                        const store = load();
                        if (next === '') {
                            delete store.publicUrl;
                        }
                        else {
                            store.publicUrl = next;
                        }
                        save(store);
                        log(next === '' ? '已清除公网地址（回退为 profile 配置）' : `公网地址已更新：${next}`);
                        // A new base makes the previously scanned code point at the wrong
                        // host, so issue a fresh code and hand it back with the new link.
                        const rotated = load();
                        const pairing = issuePairing(rotated);
                        save(rotated);
                        sendJson(res, 200, {
                            ok: true,
                            publicUrl: publicUrl(),
                            publicUrlSource: publicUrlSource(),
                            pairCode: pairing.code,
                            pairExpiresAt: pairing.expiresAt,
                            pairUrl: pairingUrl(pairing.code),
                        });
                    }
                    catch (error) {
                        sendJson(res, 200, {
                            ok: false,
                            code: 'E_CONFIG',
                            message: error instanceof Error ? error.message : String(error),
                        });
                    }
                })();
                return;
            }
            // 模型网络路由（桌面设置页配置 + 外壳读取）。
            if (path.startsWith('/network')) {
                void (async () => {
                    try {
                        if (req.method === 'POST') {
                            const body = await readJsonBody(req);
                            const store = load();
                            const network = { ...networkOf(store) };
                            if (typeof body.proxyUrl === 'string') {
                                network.proxyUrl = String(body.proxyUrl).trim();
                            }
                            if (isRecord(body.routes)) {
                                const routes = { ...(network.routes ?? {}) };
                                for (const [pid, value] of Object.entries(body.routes)) {
                                    if (value === 'direct' || value === 'proxy')
                                        routes[pid] = value;
                                    else if (value === null)
                                        delete routes[pid];
                                }
                                network.routes = routes;
                            }
                            if (body.restart === true)
                                network.restartRequestedAt = Date.now();
                            network.revision = (network.revision ?? 0) + 1;
                            store.network = network;
                            save(store);
                        }
                        sendJson(res, 200, { ok: true, network: await networkSnapshot() });
                    }
                    catch (error) {
                        sendJson(res, 200, {
                            ok: false,
                            code: 'E_NETWORK',
                            message: error instanceof Error ? error.message : String(error),
                        });
                    }
                })();
                return;
            }
            // The settings section reports that it mounted, so a blank page has a
            // server-side trace instead of silence.
            if (path.startsWith('/seat')) {
                void (async () => {
                    try {
                        const body = await readJsonBody(req);
                        const stage = String(body.stage ?? '').trim();
                        const failure = String(body.failure ?? '').trim();
                        log(`设置页${stage === 'seated' ? '已挂载' : `挂载失败${failure === '' ? '' : `：${failure}`}`}`);
                    }
                    catch {
                        /* the seat ping is best-effort */
                    }
                    sendJson(res, 200, { ok: true });
                })();
                return;
            }
            // —— 隔空传输 · 本机设置页专用（回环可达）：列表 / 放入文件 / 删除 ——
            // 设置页的「文件传输」标签用它完成电脑端操作；手机端走 /mobile/transfer/*。
            if (path.startsWith('/transfer')) {
                const sub = path.slice('/transfer'.length).replace(/^\//, '').split('?')[0] ?? '';
                void (async () => {
                    try {
                        if (sub === 'list') {
                            const { items } = loadTransfer();
                            items.sort((a, b) => b.at - a.at);
                            sendJson(res, 200, { ok: true, dir: transferFilesDir(), items: items.map(({ stored: _stored, ...rest2 }) => rest2) });
                            return;
                        }
                        if (sub === 'add') {
                            const body = await readJsonBody(req);
                            const paths = Array.isArray(body.paths) ? body.paths.map((p) => String(p)) : [];
                            const store = loadTransfer();
                            const added = [];
                            const refused = [];
                            for (const p of paths.slice(0, 32)) {
                                try {
                                    const st = statSync(p);
                                    if (!st.isFile()) {
                                        refused.push(basename(p));
                                        continue;
                                    }
                                    if (st.size > TRANSFER_MAX_BYTES) {
                                        refused.push(basename(p));
                                        continue;
                                    }
                                    mkdirSync(transferFilesDir(), { recursive: true });
                                    const name = sanitizeTransferName(basename(p)) || '未命名文件';
                                    const id = `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
                                    const stored = `${id}--${name.slice(0, 80)}`;
                                    copyFileSync(p, join(transferFilesDir(), stored));
                                    store.items.push({ id, name, size: st.size, mime: mimeForTransfer(name), direction: 'desktop', at: Date.now(), stored });
                                    added.push({ id, name, size: st.size });
                                }
                                catch {
                                    refused.push(basename(String(p)));
                                }
                            }
                            saveTransfer(store);
                            if (added.length > 0)
                                log(`隔空传输：已放入 ${added.length} 个文件，等待手机收取`);
                            sendJson(res, 200, { ok: true, added, refused });
                            return;
                        }
                        if (sub === 'delete') {
                            const body = await readJsonBody(req);
                            const id = String(body.id ?? '');
                            const store = loadTransfer();
                            const hit = store.items.find((x) => x.id === id);
                            if (hit) {
                                try {
                                    unlinkSync(join(transferFilesDir(), hit.stored));
                                }
                                catch {
                                    // 实体可能已不在：索引删除照做
                                }
                                store.items = store.items.filter((x) => x.id !== id);
                                saveTransfer(store);
                            }
                            sendJson(res, 200, { ok: true });
                            return;
                        }
                        sendJson(res, 200, { ok: false, code: 'E_UNKNOWN', message: `未知操作：${sub}` });
                    }
                    catch (error) {
                        sendJson(res, 200, { ok: false, code: 'E_TRANSFER', message: error instanceof Error ? error.message : String(error) });
                    }
                })();
                return;
            }
            const revoke = path.match(/^\/devices\/([^/?]+)/);
            if (revoke !== null) {
                if (req.method !== 'DELETE') {
                    sendJson(res, 200, { ok: false, code: 'E_BAD_REQUEST', message: '用 DELETE /mobile-local/devices/:id 解除绑定' });
                    return;
                }
                const target = decodeURIComponent(revoke[1]);
                const store = load();
                const before = store.devices.length;
                store.devices = store.devices.filter((device) => device.id !== target);
                save(store);
                const removed = before !== store.devices.length;
                // 撤销即刻生效：删令牌 + 掐断它已经挂着的事件流（见 closeDeviceStreams）。
                if (removed)
                    closeDeviceStreams(target);
                log(`已解除绑定：${before - store.devices.length} 台设备`);
                sendJson(res, 200, { ok: true, devices: store.devices.map(deviceView) });
                return;
            }
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
            res.end(pairingPage());
        },
    });
    // ------------------------------------------------------------- pairing route
    webServer.register({
        kind: 'exact',
        path: `${PUBLIC_PREFIX}/pair`,
        auth: 'anonymous',
        handler: (req, res) => {
            if (req.method !== 'POST') {
                sendJson(res, 405, { ok: false, code: 'E_METHOD', message: '配对必须通过 POST' });
                return;
            }
            void (async () => {
                try {
                    const body = await readJsonBody(req);
                    const store = load();
                    const result = consumePairing(store, body.code);
                    if (!result.ok) {
                        save(store);
                        log(`配对失败：${result.reason}`);
                        sendJson(res, 200, { ok: false, code: 'E_PAIRING', message: result.reason });
                        return;
                    }
                    const { token, tokenHash } = newToken();
                    const requested = Array.isArray(body.scopes) ? body.scopes.filter((s) => SCOPES.includes(s)) : [];
                    const scopes = requested.length > 0 ? requested : ['read', 'prompt'];
                    const device = {
                        id: randomUUID(),
                        name: String(body.deviceName ?? '手机').slice(0, 60),
                        platform: String(body.platform ?? '').slice(0, 60),
                        tokenHash,
                        scopes,
                        createdAt: Date.now(),
                        lastSeenAt: Date.now(),
                    };
                    store.devices.push(device);
                    save(store);
                    log(`新设备已绑定：${device.name}（${scopes.join('/')}）`);
                    publish({ kind: 'notify', level: 'info', title: '新设备已绑定', body: `${device.name} 获得了 ${scopes.join('/')} 权限` });
                    sendJson(res, 200, { ok: true, device: deviceView(device), token, scopes });
                }
                catch (error) {
                    sendJson(res, 200, { ok: false, code: 'E_PAIRING', message: error instanceof Error ? error.message : String(error) });
                }
            })();
        },
    });
    // ------------------------------------------------------------------ API routes
    const guarded = (handler, bodyRequired = false) => {
        return (req, res) => {
            void (async () => {
                const auth = authenticate(req);
                if ('error' in auth) {
                    sendJson(res, 401, { ok: false, ...auth.error });
                    return;
                }
                try {
                    const body = bodyRequired ? await readJsonBody(req) : {};
                    await handler(req, res, auth.device, body);
                }
                catch (error) {
                    const payload = failurePayload(error);
                    log(`请求失败：${payload.code} ${payload.message}`);
                    sendJson(res, 200, { ok: false, ...payload });
                }
            })();
        };
    };
    webServer.register({
        kind: 'exact',
        path: `${PUBLIC_PREFIX}/meta`,
        auth: 'anonymous',
        handler: guarded(async (req, res, device) => {
            const check = requireScope(device, 'read');
            if (!check.ok) {
                sendJson(res, 200, { ok: false, code: check.code, message: check.message });
                return;
            }
            sendJson(res, 200, {
                ok: true,
                server: { product: 'DeepSeek Harness', bridge: 'dsh-mobile-bridge', version: 1 },
                // 手机端顶栏要能显示"正在连的是哪台电脑"：这里带上宿主机的名字与平台。
                host: { name: hostname(), platform: process.platform },
                device: deviceView(device),
                capabilities: {
                    scopes: device.scopes,
                    publicUrl: (config.publicUrl ?? '').trim(),
                    modelNamespace: MODEL_NS,
                    eventBuffer: EVENT_BUFFER,
                },
            });
        }),
    });
    // 聊天里的图片（用户发过的照片）：引擎的附件库是 sha256 内容寻址，直接按 id 读。
    // id 收两种写法：`sha256:<hex>` 或裸 `<hex>`；只允许 hex，路径永远出不了 objects 目录。
    webServer.register({
        kind: 'prefix',
        path: `${PUBLIC_PREFIX}/attachments`,
        auth: 'anonymous',
        handler: guarded(async (req, res, device) => {
            const check = requireScope(device, 'read');
            if (!check.ok) {
                sendJson(res, 200, { ok: false, code: check.code, message: check.message });
                return;
            }
            const rest = pathAfter(req.url, `${PUBLIC_PREFIX}/attachments`);
            const raw = decodeURIComponent(rest.split('/').filter((part) => part !== '')[0] ?? '');
            const hex = raw.startsWith('sha256:') ? raw.slice('sha256:'.length) : raw;
            if (!/^[0-9a-f]{64}$/.test(hex)) {
                sendJson(res, 200, { ok: false, code: 'E_BAD_REQUEST', message: '附件 id 不合法' });
                return;
            }
            const file = join(dirname(storePath()), 'attachments', 'v1', 'objects', hex.slice(0, 2), hex);
            if (!existsSync(file)) {
                sendJson(res, 200, { ok: false, code: 'E_NOT_FOUND', message: '附件不存在（可能已被清理）' });
                return;
            }
            try {
                const buf = readFileSync(file);
                res.writeHead(200, {
                    'content-type': 'application/octet-stream',
                    'content-length': String(buf.length),
                    'cache-control': 'private, max-age=86400',
                });
                res.end(buf);
            }
            catch {
                sendJson(res, 200, { ok: false, code: 'E_READ', message: '附件读取失败' });
            }
        }),
    });
    const TRANSFER_MAX_BYTES = 64 * 1024 * 1024;
    const transferDir = () => join(dirname(storePath()), 'transfer');
    const transferFilesDir = () => join(transferDir(), 'files');
    const transferIndexPath = () => join(transferDir(), 'index.json');
    const sanitizeTransferName = (raw) => {
        const base = basename(raw.replace(/[\\/]+/g, '/')).replace(/[<>:"|?*\u0000-\u001f]/g, '').trim();
        return base.slice(0, 128);
    };
    const TRANSFER_MIME = {
        jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', bmp: 'image/bmp',
        pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', json: 'application/json', csv: 'text/csv', log: 'text/plain',
        zip: 'application/zip', rar: 'application/vnd.rar', '7z': 'application/x-7z-compressed', tar: 'application/x-tar', gz: 'application/gzip',
        doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        mp4: 'video/mp4', mov: 'video/quicktime', mkv: 'video/x-matroska', webm: 'video/webm',
        mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', flac: 'audio/flac', ogg: 'audio/ogg',
        apk: 'application/vnd.android.package-archive', svg: 'image/svg+xml', html: 'text/html',
    };
    const mimeForTransfer = (name) => TRANSFER_MIME[extname(name).replace('.', '').toLowerCase()] ?? 'application/octet-stream';
    const loadTransfer = () => {
        try {
            const raw = JSON.parse(readFileSync(transferIndexPath(), 'utf8'));
            const items = Array.isArray(raw?.items) ? raw.items : [];
            return { items: items.filter((x) => isRecord(x) && typeof x.id === 'string') };
        }
        catch {
            return { items: [] };
        }
    };
    const saveTransfer = (data) => {
        try {
            mkdirSync(transferFilesDir(), { recursive: true });
            writeFileSync(transferIndexPath(), JSON.stringify(data, null, 2), 'utf8');
        }
        catch (error) {
            log(`传输索引写入失败：${error instanceof Error ? error.message : String(error)}`);
        }
    };
    webServer.register({
        kind: 'prefix',
        path: `${PUBLIC_PREFIX}/transfer`,
        auth: 'anonymous',
        handler: guarded(async (req, res, device) => {
            const rest = pathAfter(req.url, `${PUBLIC_PREFIX}/transfer`);
            const seg = rest.split('/').filter((p) => p !== '');
            const op = seg[0] ?? '';
            // GET /mobile/transfer/list —— 双方共用的传输记录
            if (op === 'list') {
                const check = requireScope(device, 'read');
                if (!check.ok) {
                    sendJson(res, 200, { ok: false, code: check.code, message: check.message });
                    return;
                }
                const { items } = loadTransfer();
                items.sort((a, b) => b.at - a.at);
                sendJson(res, 200, { ok: true, items: items.map(({ stored: _stored, ...rest2 }) => rest2) });
                return;
            }
            // POST /mobile/transfer/send?name=&mime= —— 原始字节上传（手机 → 电脑）。
            // 走原始 body 而不是 JSON/base64：readJsonBody 的 512KB 上限与 base64 的
            // 33% 膨胀都撑不起照片/文档，这里按流收集、上限 64MB。
            if (op === 'send') {
                const check = requireScope(device, 'prompt');
                if (!check.ok) {
                    sendJson(res, 200, { ok: false, code: check.code, message: check.message });
                    return;
                }
                if (req.method !== 'POST') {
                    sendJson(res, 200, { ok: false, code: 'E_METHOD', message: '请用 POST 上传' });
                    return;
                }
                try {
                    const query = new URL(String(req.url ?? '/'), 'http://bridge.local').searchParams;
                    const name = sanitizeTransferName(String(query.get('name') ?? '').trim()) || '未命名文件';
                    const mime = String(query.get('mime') ?? 'application/octet-stream').slice(0, 120) || 'application/octet-stream';
                    const body = await readRawBody(req, TRANSFER_MAX_BYTES);
                    if (!body.ok) {
                        sendJson(res, 200, { ok: false, code: body.code, message: body.message });
                        return;
                    }
                    mkdirSync(transferFilesDir(), { recursive: true });
                    const id = `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
                    const stored = `${id}--${name.slice(0, 80)}`;
                    writeFileSync(join(transferFilesDir(), stored), body.buffer);
                    const store = loadTransfer();
                    store.items.push({ id, name, size: body.buffer.length, mime, direction: 'phone', at: Date.now(), stored });
                    saveTransfer(store);
                    log(`隔空传输：收到手机文件 ${name}（${body.buffer.length} 字节）`);
                    sendJson(res, 200, { ok: true, id, size: body.buffer.length });
                }
                catch (error) {
                    sendJson(res, 200, { ok: false, code: 'E_BAD_REQUEST', message: `上传失败：${error instanceof Error ? error.message : String(error)}` });
                }
                return;
            }
            // GET /mobile/transfer/get/<id> —— 下载文件字节
            if (op === 'get') {
                const check = requireScope(device, 'read');
                if (!check.ok) {
                    sendJson(res, 200, { ok: false, code: check.code, message: check.message });
                    return;
                }
                const id = seg[1] ?? '';
                const { items } = loadTransfer();
                const hit = items.find((x) => x.id === id);
                if (!hit) {
                    sendJson(res, 200, { ok: false, code: 'E_NOT_FOUND', message: '文件不存在（可能已删除）' });
                    return;
                }
                const file = join(transferFilesDir(), hit.stored);
                if (!existsSync(file)) {
                    sendJson(res, 200, { ok: false, code: 'E_NOT_FOUND', message: '文件实体已丢失' });
                    return;
                }
                try {
                    const buf = readFileSync(file);
                    res.writeHead(200, {
                        'content-type': hit.mime || 'application/octet-stream',
                        'content-length': String(buf.length),
                        'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(hit.name)}`,
                        'cache-control': 'private, max-age=3600',
                    });
                    res.end(buf);
                }
                catch {
                    sendJson(res, 200, { ok: false, code: 'E_READ', message: '读取失败' });
                }
                return;
            }
            // POST /mobile/transfer/delete/<id> —— 删除（索引 + 实体）
            if (op === 'delete') {
                const check = requireScope(device, 'prompt');
                if (!check.ok) {
                    sendJson(res, 200, { ok: false, code: check.code, message: check.message });
                    return;
                }
                const id = seg[1] ?? '';
                const store = loadTransfer();
                const hit = store.items.find((x) => x.id === id);
                if (hit) {
                    try {
                        unlinkSync(join(transferFilesDir(), hit.stored));
                    }
                    catch {
                        // 实体可能已不在：索引删除照做
                    }
                    store.items = store.items.filter((x) => x.id !== id);
                    saveTransfer(store);
                }
                sendJson(res, 200, { ok: true });
                return;
            }
            sendJson(res, 200, { ok: false, code: 'E_UNKNOWN', message: `未知操作：${op}` });
        }),
    });
    // 会话列表：引擎的 session.list 在会话多时要 ~300ms，而且全量载荷带一整套
    // projections（手机列表只用得到标题/模型两样，却要背 300KB）。这里做两件事：
    //  1) `?view=lite` 只回手机需要的字段（载荷约缩到 1/7）；
    //  2) 2s TTL 内存缓存 + 关键事件（turn 起止、新建、改名）失效 ——
    //     手机反复刷新列表时不再每次打到引擎。
    let sessionsListCache = null;
    /** 正在取的那一份（并发调用共享同一个 Promise，别各打一次引擎）。 */
    let sessionsListInFlight = null;
    /** 缓存代数：drop 时 +1，用来丢掉「出发比变更更早」的过期结果。 */
    let sessionsCacheGen = 0;
    const SESSIONS_CACHE_MS = 2000;
    const slimSession = (item) => {
        if (!isRecord(item))
            return item;
        const projections = isRecord(item.projections) ? item.projections : {};
        const values = isRecord(projections.values) ? projections.values : {};
        const slimValues = {};
        if (values.title !== undefined)
            slimValues.title = values.title;
        if (isRecord(values.modelSelection))
            slimValues.modelSelection = values.modelSelection;
        const out = {
            sessionId: item.sessionId,
            updatedAt: item.updatedAt,
            running: item.running,
            blank: item.blank,
            cwd: item.cwd,
            projections: { values: slimValues },
        };
        if (item.producedFiles !== undefined)
            out.producedFiles = item.producedFiles;
        // 列表第二行的预览：取自 turnOutline 的最后一条（落定回复优先、其次该轮用户提示词）。
        // 引擎侧已做归一化（回复 ≤120 字符、提示词 ≤50 字符，且排除注入上下文与工具结果），
        // 这里只挑字段，绝不自己拼内容。
        const outline = values.turnOutline;
        if (Array.isArray(outline) && outline.length > 0) {
            const last = outline[outline.length - 1];
            if (isRecord(last)) {
                const preview = String(last.response || last.prompt || '').trim();
                if (preview !== '')
                    out.preview = preview.slice(0, 120);
            }
        }
        // 「跑完但还没打开」——列表上点一个小圆点（引擎在打开/再次开跑时自动清除）
        if (item.completed === true)
            out.completed = true;
        return out;
    };
    const dropSessionsCache = () => {
        sessionsListCache = null;
        // 有请求正在路上时也记一笔：它回来时列表已经变了，不能把旧结果当新缓存存下去。
        sessionsCacheGen += 1;
        // Requests arriving after a mutation must start in the new generation.
        // Existing callers may finish their old request, but cannot own this slot.
        sessionsListInFlight = null;
    };
    // The official API registry exposes live add/remove and archive announcements.
    // These are *invalidation* signals, not a deletion command; list remains the
    // authority (a disposed agent can leave a session's durable history intact).
    const announceSessionChanged = (sessionId, reason) => {
        if (!sessionId)
            return;
        dropSessionsCache();
        publish({ kind: 'event', type: 'session/changed', data: { sessionId, reason } });
    };
    try {
        ctx.on('api-session/added', ((summary) => {
            announceSessionChanged(sessionIdOf(summary), 'added');
        }), { global: true });
        ctx.on('api-session/removed', ((sessionId) => {
            if (typeof sessionId === 'string')
                announceSessionChanged(sessionId, 'removed');
        }), { global: true });
        ctx.on('workspace/session-archived', ((request) => {
            announceSessionChanged(sessionIdOf(request), 'archived');
        }), { global: true });
    }
    catch (error) {
        log(`session list change subscription unavailable: ${String(error?.message ?? error)}`);
    }
    /** 列表全量载荷（含 projections，2s 缓存）——列表接口与搜索补全共用。 */
    const loadSessionsBundle = async () => {
        const now = Date.now();
        if (sessionsListCache !== null && now - sessionsListCache.at < SESSIONS_CACHE_MS) {
            return sessionsListCache;
        }
        // 缓存没命中、又正好有一份正在取：跟着它走，别再打一次引擎。
        // 手机一次刷新会并发发好几个列表请求（实测 1.09 秒 6 个），全都落在
        // 「缓存还没填上」那一小段窗口里，以前是各自 `session.list` 一次 ——
        // 引擎本来就忙，这一下就是六次排队。
        if (sessionsListInFlight !== null) {
            return sessionsListInFlight;
        }
        const generationAtStart = sessionsCacheGen;
        sessionsListInFlight = (async () => {
            try {
                const listed = (await callEngine(ctx, 'session.list', {}));
                const full = { ok: true, ...withFileCounts(listed) };
                const rawItems = Array.isArray(full.items) ? full.items : [];
                const lite = { ok: true, items: rawItems.map(slimSession) };
                const entry = { at: Date.now(), full, lite };
                if (generationAtStart === sessionsCacheGen)
                    sessionsListCache = entry;
                return entry;
            }
            finally {
                if (generationAtStart === sessionsCacheGen)
                    sessionsListInFlight = null;
            }
        })();
        return sessionsListInFlight;
    };
    /** session.search 的命中只带 sessionId/snippet：用列表行补全标题/时间/模型，保持相关性顺序。 */
    const enrichSearchHits = async (found) => {
        const out = (isRecord(found) ? found : { items: [] });
        const items = out.items;
        if (!Array.isArray(items) || items.length === 0)
            return out;
        const bundle = await loadSessionsBundle();
        const rows = Array.isArray(bundle.full.items) ? bundle.full.items : [];
        const byId = new Map();
        for (const row of rows) {
            if (!isRecord(row))
                continue;
            const sid = sessionIdOf(row);
            if (sid !== '')
                byId.set(sid, row);
        }
        out.items = items.map((hit) => {
            if (!isRecord(hit))
                return hit;
            const sid = sessionIdOf(hit);
            const row = sid !== '' ? byId.get(sid) : undefined;
            if (row === undefined)
                return hit;
            return typeof hit.snippet === 'string' ? { ...row, snippet: hit.snippet } : row;
        });
        return out;
    };
    webServer.register({
        kind: 'exact',
        path: `${PUBLIC_PREFIX}/sessions`,
        auth: 'anonymous',
        handler: guarded(async (req, res, device, body) => {
            const check = requireScope(device, 'read');
            if (!check.ok) {
                sendJson(res, 200, { ok: false, code: check.code, message: check.message });
                return;
            }
            if (req.method === 'GET') {
                const url = new URL(String(req.url ?? ''), 'http://localhost');
                const query = (url.searchParams.get('query') ?? '').trim();
                if (query !== '') {
                    const found = (await callEngine(ctx, 'session.search', { query }));
                    // 命中条目只带 sessionId/snippet；补全成列表行形状（标题/时间/模型），
                    // 手机端搜索结果与列表走同一套解析，不出现满屏「新对话」。
                    const enriched = await enrichSearchHits(found);
                    sendJson(res, 200, { ok: true, search: true, ...withFileCounts(enriched) });
                    return;
                }
                const lite = url.searchParams.get('view') === 'lite';
                const bundle = await loadSessionsBundle();
                sendJson(res, 200, lite ? bundle.lite : bundle.full);
                return;
            }
            // POST: create a session, optionally on a chosen model.
            const check2 = requireScope(device, 'prompt');
            if (!check2.ok) {
                sendJson(res, 200, { ok: false, code: check2.code, message: check2.message });
                return;
            }
            const payload = {};
            if (typeof body.cwd === 'string' && body.cwd.trim() !== '')
                payload.cwd = body.cwd.trim();
            if (typeof body.agentPreset === 'string' && body.agentPreset.trim() !== '')
                payload.agentPreset = body.agentPreset.trim();
            const created = (await callEngine(ctx, 'session.create', payload));
            const sessionId = isRecord(created) && typeof created.sessionId === 'string' ? created.sessionId : '';
            dropSessionsCache();
            if (sessionId !== '' && isRecord(body.model) && typeof body.model.provider === 'string' && typeof body.model.model === 'string') {
                await callEngine(ctx, 'session.selectModel', {
                    sessionId,
                    provider: body.model.provider,
                    model: body.model.model,
                });
            }
            log(`新建会话：${sessionId}`);
            sendJson(res, 200, { ok: true, sessionId, ...(isRecord(created) ? created : {}) });
        }, true),
    });
    webServer.register({
        kind: 'prefix',
        path: `${PUBLIC_PREFIX}/sessions`,
        auth: 'anonymous',
        handler: guarded(async (req, res, device, body) => {
            const rest = pathAfter(req.url, `${PUBLIC_PREFIX}/sessions`);
            const parts = rest.split('/').filter((part) => part !== '');
            const sessionId = decodeURIComponent(parts[0] ?? '');
            const action = parts[1] ?? '';
            if (sessionId === '') {
                sendJson(res, 200, { ok: false, code: 'E_BAD_REQUEST', message: '缺少会话 id' });
                return;
            }
            const needs = action === 'history' || action === 'files' || action === 'fsticket' ? 'read' : 'prompt';
            const check = requireScope(device, needs);
            if (!check.ok) {
                sendJson(res, 200, { ok: false, code: check.code, message: check.message });
                return;
            }
            if (action === 'history') {
                const params = new URLSearchParams(String(req.url ?? '').split('?')[1] ?? '');
                const maxMessages = Number(params.get('maxMessages') ?? 80);
                const beforeSeq = params.get('beforeSeq');
                // The engine pages its own log through `session.page`; records are
                // {event, view?} entries, the same shape a phone renders.
                const base = {
                    address: { kind: 'session', sessionId },
                    maxMessages: Number.isFinite(maxMessages) ? maxMessages : 80,
                };
                if (beforeSeq !== null && beforeSeq !== '')
                    base.beforeSeq = Number(beforeSeq);
                const page = (await readPage(sessionId, base));
                const records = isRecord(page) && Array.isArray(page.records) ? page.records : [];
                sendJson(res, 200, { ok: true, items: records, hasMore: isRecord(page) ? page.hasMore === true : false });
                return;
            }
            if (action === 'files') {
                // 生成的文件按会话归属：只有这个会话的回合时间窗里改动过的文件才算
                // （顶层 + outputs/ 一级子目录）。历史会话先按它自己的历史窗回填一次；
                // 运行中的回合现场合并。
                const cwd = await sessionCwdOf(sessionId);
                if (cwd === '') {
                    sendJson(res, 200, { ok: true, cwd: '', items: [] });
                    return;
                }
                try {
                    await backfillSession(sessionId, cwd);
                }
                catch {
                    // 回填失败不阻塞列表（最多暂时少几个文件）
                }
                const live = liveTurns.get(sessionId);
                if (live !== undefined) {
                    try {
                        rememberWindow(sessionId, cwd, live, Date.now());
                    }
                    catch {
                        // 同上
                    }
                }
                // 图片生成回填：本版桥接之前的会话扫一遍历史，把 dsh-img-*.png 引用找回来
                // （只扫一次；此后新回合由事件钩子现场记账）。
                const scanned = loadFileState().sessions[sessionId];
                if (scanned === undefined || scanned.genScanned !== true) {
                    try {
                        const found = new Set();
                        let beforeSeq;
                        for (let pageNo = 0; pageNo < 6; pageNo += 1) {
                            const base = { address: { kind: 'session', sessionId }, maxMessages: 300 };
                            if (beforeSeq !== undefined)
                                base.beforeSeq = beforeSeq;
                            let result;
                            try {
                                result = await readPage(sessionId, base);
                            }
                            catch {
                                break;
                            }
                            const records = isRecord(result) && Array.isArray(result.records) ? result.records : [];
                            if (records.length === 0)
                                break;
                            const hits = JSON.stringify(records).match(GENERATED_FIND_RE);
                            if (hits !== null)
                                for (const hit of hits)
                                    found.add(hit);
                            let minSeq = Number.POSITIVE_INFINITY;
                            for (const raw of records) {
                                const event = isRecord(raw) && isRecord(raw.event) ? raw.event : isRecord(raw) ? raw : {};
                                const seq = typeof event.seq === 'number' ? event.seq : isRecord(raw) && typeof raw.seq === 'number' ? raw.seq : 0;
                                if (seq > 0 && seq < minSeq)
                                    minSeq = seq;
                            }
                            const more = isRecord(result) && result.hasMore === true;
                            if (!more || !Number.isFinite(minSeq))
                                break;
                            beforeSeq = minSeq;
                        }
                        if (found.size > 0)
                            rememberGenerated(sessionId, cwd, found);
                        sessionRec(sessionId, cwd).genScanned = true;
                        saveFileStateSoon();
                    }
                    catch {
                        // 回填失败不阻塞列表（最多暂时少几张图）
                    }
                }
                const rec = loadFileState().sessions[sessionId];
                const items = [];
                for (const rel of Object.keys(rec?.entries ?? {})) {
                    try {
                        const stat = statSync(join(cwd, rel));
                        if (!stat.isFile())
                            continue;
                        // path = 相对 cwd 的完整路径（/fs 按它取文件）；name 只给显示用（取末段）
                        items.push({ path: rel, name: rel.split('/').pop() ?? rel, size: stat.size, mtime: stat.mtimeMs });
                    }
                    catch {
                        // 文件已删除：不展示，也不清账（可能只是暂时挪走）
                    }
                }
                for (const name of Object.keys(rec?.generated ?? {})) {
                    try {
                        const stat = statSync(join(GENERATED_DIR, name));
                        if (!stat.isFile())
                            continue;
                        items.push({ path: `@generated/${name}`, name, size: stat.size, mtime: stat.mtimeMs });
                    }
                    catch {
                        // 产物已被清理：不展示
                    }
                }
                items.sort((a, b) => b.mtime - a.mtime);
                sendJson(res, 200, { ok: true, cwd, items: items.slice(0, 40) });
                return;
            }
            if (action === 'fsticket') {
                // WebView 的子资源请求带不了 Authorization 头，给文件 URL 发一张短票据
                // （首次响应再把它写成 cookie，vendor/three.min.js 这类相对请求也能带上）。
                // 顺带清掉已过期的票据：票据只在被使用时校验过期，不清理就只增不减。
                const now = Date.now();
                for (const [key, record] of fileTickets) {
                    if (record.expires <= now)
                        fileTickets.delete(key);
                }
                const ticket = randomUUID().replace(/-/g, '');
                fileTickets.set(ticket, { sessionId, expires: Date.now() + FILE_TICKET_MS });
                sendJson(res, 200, {
                    ok: true,
                    ticket,
                    prefix: `${FS_PREFIX}/${encodeURIComponent(sessionId)}`,
                    expiresIn: Math.round(FILE_TICKET_MS / 1000),
                });
                return;
            }
            if (action === 'prompt') {
                // The phone sends the human shape ({text, mode}); the engine wants
                // `content: [{type:'text', text}]`, so the translation lives here rather
                // than in a phone that would have to know engine vocabulary.
                const extra = isRecord(body.payload) ? body.payload : {};
                const text = typeof body.text === 'string' ? body.text : typeof extra.text === 'string' ? extra.text : '';
                const mode = body.mode === 'steer' || extra.mode === 'steer' ? 'steer' : 'queue';
                if (text.trim() === '') {
                    sendJson(res, 200, { ok: false, code: 'E_BAD_REQUEST', message: '消息内容为空' });
                    return;
                }
                // 客户端提供的 requestId 优先：同一条消息的网络重试 / 草稿恢复复用同一 id，
                // 桥接按 (设备, requestId) 去重，避免一次消息被下发两次；老客户端没带就现生成。
                const clientId = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : '');
                const requestId = clientId(body.requestId) !== '' ? clientId(body.requestId) : clientId(extra.requestId);
                const dispatch = async () => {
                    const payload = {
                        sessionId,
                        mode,
                        content: [{ type: 'text', text }],
                        requestId: requestId !== '' ? requestId : randomUUID(),
                        clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                    };
                    return await callEngine(ctx, 'session.prompt', payload);
                };
                try {
                    const outcome = await acceptPrompt(device, requestId, sessionId, mode, text, dispatch);
                    if (outcome.reused) {
                        log(`prompt 去重命中：${sessionId}（${requestId.slice(0, 8)}…）`);
                        sendJson(res, 200, { ok: true, accepted: true, deduplicated: true, ...(outcome.pending === true ? { pending: true } : {}) });
                        return;
                    }
                    log(`已发送消息到 ${sessionId}（${mode}，${text.length} 字）`);
                    sendJson(res, 200, { ok: true, ...(isRecord(outcome.result) ? outcome.result : {}) });
                    return;
                }
                catch (error) {
                    if (isRecord(error) && error.code === 'E_ID_REUSE') {
                        sendJson(res, 200, { ok: false, code: 'E_ID_REUSE', message: '这次重试与第一次发送的内容不一致，请作为新消息发送' });
                        return;
                    }
                    throw error;
                }
            }
            if (action === 'cancel') {
                const result = await callEngine(ctx, 'session.cancel', { sessionId, ...(body.payload ?? {}) });
                log(`已请求停止：${sessionId}`);
                // 引擎返回值原样透传（手机端将来可据此区分"在跑/不在跑"）；以前丢弃恒回 ok:true。
                sendJson(res, 200, { ok: true, result: result ?? null });
                return;
            }
            if (action === 'model') {
                // `session.selectModel` takes the selection flattened, not nested.
                const selection = isRecord(body.selection) ? body.selection : {};
                const provider = String(selection.provider ?? '');
                const model = String(selection.model ?? '');
                if (provider === '' || model === '') {
                    sendJson(res, 200, { ok: false, code: 'E_BAD_REQUEST', message: '缺少 provider 或 model' });
                    return;
                }
                const selected = await callEngine(ctx, 'session.selectModel', {
                    sessionId,
                    provider,
                    model,
                    ...(typeof selection.reasoningEffort === 'string' ? { reasoningEffort: selection.reasoningEffort } : {}),
                });
                log(`切换模型：${sessionId} → ${provider}/${model}`);
                dropSessionsCache();
                sendJson(res, 200, { ok: true, ...(isRecord(selected) ? selected : {}) });
                return;
            }
            if (action === 'rename') {
                const result = (await callEngine(ctx, 'session.rename', { sessionId, title: String(body.title ?? '') }));
                dropSessionsCache();
                sendJson(res, 200, { ok: true, ...(isRecord(result) ? result : {}) });
                return;
            }
            sendJson(res, 200, { ok: false, code: 'E_BAD_REQUEST', message: `不认识的会话动作：${action}` });
        }, true),
    });
    // ------------------------------------------- 模型网络路由（每个提供商 直连/代理）
    // 引擎出站代理在进程启动时由桌面壳按这里的配置合成环境变量（dsh-http-proxy
    // 只认启动环境），所以改动后需要重启电脑端生效；App/设置页会引导「立即重启」。
    webServer.register({
        kind: 'exact',
        path: `${PUBLIC_PREFIX}/network`,
        auth: 'anonymous',
        handler: guarded(async (req, res, device, body) => {
            if (req.method === 'GET') {
                const check = requireScope(device, 'read');
                if (!check.ok) {
                    sendJson(res, 200, { ok: false, code: check.code, message: check.message });
                    return;
                }
                sendJson(res, 200, { ok: true, network: await networkSnapshot() });
                return;
            }
            const check = requireScope(device, 'config');
            if (!check.ok) {
                sendJson(res, 200, { ok: false, code: check.code, message: check.message });
                return;
            }
            const provider = String(body.provider ?? '').trim();
            if (provider === '') {
                sendJson(res, 200, { ok: false, code: 'E_BAD_REQUEST', message: '缺少 provider' });
                return;
            }
            const raw = body.route;
            const route = raw === 'direct' || raw === 'proxy' ? raw : null;
            const store = load();
            const network = { ...networkOf(store) };
            const routes = { ...(network.routes ?? {}) };
            if (route === null)
                delete routes[provider];
            else
                routes[provider] = route;
            network.routes = routes;
            network.revision = (network.revision ?? 0) + 1;
            store.network = network;
            save(store);
            const snapshot = await networkSnapshot();
            log(`网络路由：${provider} → ${route ?? '自动（代理）'}（重启电脑端后生效）`);
            sendJson(res, 200, { ok: true, network: snapshot, restartRequired: true });
        }, true),
    });
    webServer.register({
        kind: 'exact',
        path: `${PUBLIC_PREFIX}/network/restart`,
        auth: 'anonymous',
        handler: guarded(async (_req, res, device) => {
            const check = requireScope(device, 'config');
            if (!check.ok) {
                sendJson(res, 200, { ok: false, code: check.code, message: check.message });
                return;
            }
            const store = load();
            const network = { ...networkOf(store) };
            network.restartRequestedAt = Date.now();
            store.network = network;
            save(store);
            log('收到重启请求：桌面壳将在数秒内重启引擎（应用新的网络路由）');
            sendJson(res, 200, { ok: true, restartRequestedAt: network.restartRequestedAt });
        }),
    });
    webServer.register({
        kind: 'exact',
        path: `${PUBLIC_PREFIX}/models`,
        auth: 'anonymous',
        handler: guarded(async (req, res, device, body) => {
            if (req.method === 'GET') {
                const check = requireScope(device, 'read');
                if (!check.ok) {
                    sendJson(res, 200, { ok: false, code: check.code, message: check.message });
                    return;
                }
                const store = load();
                sendJson(res, 200, { ok: true, doc: await buildModelDoc(store) });
                return;
            }
            const check = requireScope(device, 'config');
            if (!check.ok) {
                sendJson(res, 200, { ok: false, code: check.code, message: check.message });
                return;
            }
            const store = load();
            // 写路径只碰桥接自己的 llm-pi-ai 文档。引擎侧 live provider（官方 DeepSeek 账号 /
            // 官方 API key / 其它插件注册的路由）只读：手机可以选它们，但绝不写回配置——
            // 否则会把官方模型塞进 pi-ai 的 providers，或把官方 provider 整段 unset。
            const managedDoc = await buildModelDocFor(store);
            const engineGroups = await engineModelGroups(new Set(managedDoc.providers.map((provider) => provider.id)));
            const readonlyProviders = new Set(engineGroups.map((group) => group.id));
            const current = mergeEngineModels(managedDoc, engineGroups);
            const baseRevision = Number(body.baseRevision ?? -1);
            const overlayRevision = Number(body.overlayRevision ?? -1);
            const incoming = writableItems(Array.isArray(body.items) ? body.items : [], readonlyProviders);
            // A phone that failed to load a document must not be able to erase every
            // provider by submitting an empty list — that is a wipe dressed as a save.
            // Deleting everything stays possible, but it has to be asked for.
            if (incoming.length === 0 && managedDoc.items.length > 0 && body.allowEmpty !== true) {
                log(`拒绝空文档提交（当前 ${managedDoc.items.length} 个模型）`);
                sendJson(res, 200, {
                    ok: false,
                    code: 'E_EMPTY_DOC',
                    message: `拒绝保存空列表：电脑端现在有 ${managedDoc.items.length} 个模型。请先重新读取，或显式传 allowEmpty 表示确实要清空。`,
                    doc: current,
                });
                return;
            }
            const wanted = { ...managedDoc, items: incoming };
            const force = body.force === true;
            // A queued client can carry a truthful older base with the latest revision
            // numbers. A supplied base always defines its intended edits; never infer
            // that a model absent from the old snapshot is a requested deletion.
            if (!force && (Array.isArray(body.base) || baseRevision !== current.revision || overlayRevision !== current.overlayRevision)) {
                const base = writableItems(Array.isArray(body.base) ? body.base : incoming, readonlyProviders);
                const merged = mergeDocs(base, managedDoc.items, incoming);
                if (!merged.merged) {
                    log(`模型配置冲突：${merged.conflicts.length} 处被两端同时修改`);
                    sendJson(res, 200, {
                        ok: false,
                        code: 'E_REVISION',
                        message: `电脑端也改过配置（引擎修订 ${current.revision}），有 ${merged.conflicts.length} 处冲突需要你选`,
                        conflicts: merged.conflicts,
                        incoming: merged.incoming,
                        doc: current,
                    });
                    return;
                }
                // 带 `base`（新客户端）→ 三方合并：只把手机**明确改过**的部分并入桌面当前
                // 文档，桌面侧的新增/改动一律保留（旧实现整表覆盖会在手机快照过期时静默丢
                // 掉桌面新增的模型——2026-09-24 实测过的数据丢失，别再退回去）。
                // 不带 `base`（老客户端）→ 维持原语义（手机列表整表为准），升级后自动享受合并。
                if (Array.isArray(body.base)) {
                    wanted.items = mergePhoneEditsOnto(managedDoc.items, base, incoming);
                    const kept = wanted.items.length - incoming.length;
                    if (kept > 0)
                        log(`模型配置保存（三方合并）：保住桌面侧 ${kept} 个手机未见的模型`);
                }
                else {
                    wanted.items = incoming;
                }
            }
            const ops = engineOps(managedDoc, wanted);
            if (ops.length > 0) {
                snapshotSettings();
                await callEngine(ctx, 'settings.mutate', { ns: MODEL_NS, ops, expectedRevision: current.revision });
            }
            const overlay = overlayFor(wanted, overlayOf(store));
            store.models = overlay;
            save(store);
            log(`模型配置已保存：${ops.length} 项引擎改动，overlay 修订 ${overlay.revision}`);
            publish({ kind: 'notify', level: 'info', title: '模型配置已更新', body: `${ops.length} 项改动` });
            announceModelsChanged();
            sendJson(res, 200, { ok: true, doc: await buildModelDoc(load()) });
            // 手机端的这次保存可能带进全新模型：让能力补齐（上下文/视觉/思考档位）自己跟上
            // ——不论手机走后端哪个入口（App / PWA），都在这里统一兜住。
            scheduleVisionSync();
        }, true),
    });
    // ------------------------------------------------- 写前快照（settings 保险绳）
    // 模型配置的真源随引擎代际搬家：≤0.1.5 是 dsh-home/settings.yaml，≥0.1.7
    // 引擎把它导入 profile 用户层（profiles/web/cordis.patch.yml）。两代都留一份。
    // 任何一次保存前先留一份，写挂了能人工回滚；只保留最近 30 份，失败绝不影响保存本身。
    const snapshotSettings = () => {
        try {
            const home = dirname(storePath());
            const source = [join(home, 'settings.yaml'), join(home, 'profiles', 'web', 'cordis.patch.yml')].find((candidate) => existsSync(candidate));
            if (source === undefined)
                return;
            const dir = join(home, 'backups');
            mkdirSync(dir, { recursive: true });
            const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
            writeFileSync(join(dir, `settings-${stamp}.yaml`), readFileSync(source));
            const files = readdirSync(dir)
                .filter((name) => name.startsWith('settings-') && name.endsWith('.yaml'))
                .sort();
            for (const old of files.slice(0, Math.max(0, files.length - 30))) {
                try {
                    unlinkSync(join(dir, old));
                }
                catch {
                    /* 裁剪失败无所谓 */
                }
            }
        }
        catch (error) {
            log(`settings 快照失败：${error instanceof Error ? error.message : String(error)}`);
        }
    };
    // ------------------------------------------------- 模型能力同步（model-vision）
    // model-vision 现在自己会跟着配置变更自动补全能力（界面只剩一个「立即同步」）；
    // 手机加完提供商/模型后这里仍替它立刻触发一次，两次触发会在它那边合并为同一次
    // 同步。失败只记日志，绝不影响保存本身；任何调用方（App 的手动按钮 / 自动触发）
    // 共用这一个实现。
    let visionSyncTimer;
    const runVisionSync = () => new Promise((resolve) => {
        const payload = JSON.stringify({ refresh: false });
        let settled = false;
        const finish = (result) => {
            if (!settled) {
                settled = true;
                resolve(result);
            }
        };
        let outbound;
        try {
            outbound = httpRequest({
                host: '127.0.0.1',
                port: localPort,
                path: '/dsh-model-vision/sync',
                method: 'POST',
                headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
            }, (reply) => {
                let raw = '';
                reply.setEncoding('utf8');
                reply.on('data', (chunk) => {
                    raw += chunk;
                });
                reply.on('end', () => {
                    try {
                        const parsed = JSON.parse(raw);
                        const rows = Array.isArray(parsed.results) ? parsed.results : [];
                        const applied = rows.reduce((sum, row) => sum + (typeof row.applied === 'number' ? row.applied : 0), 0);
                        finish({ ok: true, applied, routes: rows.length, message: `补全 ${applied} 项能力（${rows.length} 条路由）` });
                    }
                    catch {
                        finish({ ok: false, applied: 0, routes: 0, message: '同步响应无法解析' });
                    }
                });
            });
        }
        catch (error) {
            finish({ ok: false, applied: 0, routes: 0, message: error instanceof Error ? error.message : String(error) });
            return;
        }
        outbound.on('error', (error) => finish({ ok: false, applied: 0, routes: 0, message: error.message }));
        outbound.setTimeout(90_000, () => {
            outbound.destroy();
            finish({ ok: false, applied: 0, routes: 0, message: '同步超时' });
        });
        outbound.end(payload);
    });
    /** 最后一次保存后 1.2 秒内没有新保存，才真正同步一次（防抖，连点开关不会连环触发）。 */
    const scheduleVisionSync = () => {
        if (visionSyncTimer !== undefined)
            clearTimeout(visionSyncTimer);
        visionSyncTimer = setTimeout(() => {
            visionSyncTimer = undefined;
            void runVisionSync().then((report) => {
                log(`模型能力自动同步：${report.ok ? report.message : `失败（${report.message}）`}`);
            });
        }, 1200);
    };
    webServer.register({
        kind: 'exact',
        path: `${PUBLIC_PREFIX}/models/sync`,
        auth: 'anonymous',
        handler: guarded(async (_req, res, device) => {
            const check = requireScope(device, 'config');
            if (!check.ok) {
                sendJson(res, 200, { ok: false, code: check.code, message: check.message });
                return;
            }
            // 手动请求就不必再等防抖：撤掉排队的自动同步，当场同步一次并回报结果。
            if (visionSyncTimer !== undefined) {
                clearTimeout(visionSyncTimer);
                visionSyncTimer = undefined;
            }
            const report = await runVisionSync();
            if (!report.ok)
                log(`模型能力手动同步失败：${report.message}`);
            sendJson(res, 200, {
                ok: report.ok,
                applied: report.applied,
                routes: report.routes,
                message: report.ok ? `已同步：${report.message}` : `同步失败：${report.message}`,
            });
        }, true),
    });
    // ------------------------------------------------- 从上游拉取模型清单
    // 手机端自己拉不了：key 只存在电脑端凭据库。这里 resolve 出密钥，
    // 请求上游 OpenAI 兼容的 GET {baseURL}/models，把模型 id 列表回给手机。
    const extractUpstreamModels = (data) => {
        const names = [];
        const pushOne = (entry) => {
            if (typeof entry === 'string') {
                if (entry.trim() !== '')
                    names.push(entry.trim());
                return;
            }
            if (isRecord(entry)) {
                const id = entry.id ?? entry.model ?? entry.name ?? entry.slug;
                if (typeof id === 'string' && id.trim() !== '')
                    names.push(id.trim());
            }
        };
        if (Array.isArray(data))
            for (const entry of data)
                pushOne(entry);
        else if (isRecord(data)) {
            const lists = [data.data, data.models, data.result, data.items];
            for (const list of lists) {
                if (Array.isArray(list)) {
                    for (const entry of list)
                        pushOne(entry);
                }
                else if (isRecord(list)) {
                    for (const key of ['models', 'data', 'items']) {
                        const inner = list[key];
                        if (Array.isArray(inner))
                            for (const entry of inner)
                                pushOne(entry);
                    }
                }
            }
        }
        return [...new Set(names)].sort((a, b) => a.localeCompare(b));
    };
    const pullUpstreamList = async (providerId) => {
        const view = await modelNamespace();
        const value = isRecord(view?.value) ? view?.value : {};
        const providers = isRecord(value.providers) ? value.providers : {};
        const raw = providers[providerId];
        if (!isRecord(raw))
            return { ok: false, code: 'E_NOT_FOUND', message: `电脑端的配置里没有提供商 ${providerId}` };
        const baseURL = typeof raw.baseURL === 'string' ? raw.baseURL.trim() : '';
        if (baseURL === '')
            return { ok: false, code: 'E_NO_URL', message: '这家提供商没有接口地址，无法从上游拉取' };
        const ref = typeof raw.apiKeyEnv === 'string' ? raw.apiKeyEnv.trim() : '';
        let key = '';
        let keySource = 'none';
        if (ref !== '') {
            const resolved = await credentials?.resolve?.(ref);
            key = typeof resolved?.value === 'string' ? resolved.value : '';
            keySource = typeof resolved?.source === 'string' ? resolved.source : key === '' ? 'none' : 'unknown';
            if (key === '') {
                return { ok: false, code: 'E_NO_KEY', message: `凭据 ${ref} 还没配置（或值为空），先写入密钥再同步` };
            }
        }
        let target;
        try {
            target = new URL(baseURL.replace(/\/+$/, '') + '/models');
        }
        catch {
            return { ok: false, code: 'E_BAD_URL', message: `接口地址无法解析：${baseURL}` };
        }
        const outcome = await fetchUpstreamJson(target, key);
        if ('error' in outcome) {
            return { ok: false, code: 'E_UPSTREAM', message: `请求上游失败：${outcome.error}` };
        }
        if (outcome.status < 200 || outcome.status >= 300) {
            const slice = outcome.body.replace(/\s+/g, ' ').slice(0, 200);
            return { ok: false, code: 'E_UPSTREAM', message: `上游返回 ${outcome.status}：${slice}` };
        }
        let parsed;
        try {
            parsed = JSON.parse(outcome.body);
        }
        catch {
            return { ok: false, code: 'E_UPSTREAM', message: '上游返回的不是 JSON（可能不是 OpenAI 兼容接口）' };
        }
        const models = extractUpstreamModels(parsed);
        if (models.length === 0)
            return { ok: false, code: 'E_EMPTY', message: '上游返回了空列表' };
        return { ok: true, models, keySource };
    };
    webServer.register({
        kind: 'exact',
        path: `${PUBLIC_PREFIX}/models/pull`,
        auth: 'anonymous',
        handler: guarded(async (_req, res, device, body) => {
            const check = requireScope(device, 'config');
            if (!check.ok) {
                sendJson(res, 200, { ok: false, code: check.code, message: check.message });
                return;
            }
            const providerId = String(body.provider ?? '').trim();
            if (providerId === '') {
                sendJson(res, 200, { ok: false, code: 'E_BAD_REQUEST', message: '缺少 provider 参数' });
                return;
            }
            const result = await pullUpstreamList(providerId);
            if (!result.ok) {
                log(`从上游拉取模型失败：${providerId} → ${result.message}`);
                sendJson(res, 200, { ok: false, code: result.code, message: result.message });
                return;
            }
            log(`从上游拉取模型：${providerId} → ${result.models.length} 个（key 来源 ${result.keySource}）`);
            sendJson(res, 200, {
                ok: true,
                provider: providerId,
                count: result.models.length,
                models: result.models,
                keySource: result.keySource,
            });
        }, true),
    });
    webServer.register({
        kind: 'exact',
        path: `${PUBLIC_PREFIX}/credentials`,
        auth: 'anonymous',
        handler: guarded(async (req, res, device, body) => {
            const check = requireScope(device, 'config');
            if (!check.ok) {
                sendJson(res, 200, { ok: false, code: check.code, message: check.message });
                return;
            }
            if (credentials === undefined) {
                sendJson(res, 200, { ok: false, code: 'E_BRIDGE', message: '这个引擎没有凭据服务' });
                return;
            }
            const ref = String(body.ref ?? '').trim();
            if (!/^[A-Z][A-Z0-9_]*$/.test(ref)) {
                sendJson(res, 200, { ok: false, code: 'E_BAD_REQUEST', message: '凭据名必须是 A-Z0-9_ 组成' });
                return;
            }
            const value = typeof body.value === 'string' ? body.value : '';
            if (value === '')
                await credentials.unset(ref);
            else
                await credentials.set(ref, value);
            // The value is never echoed back; only whether one now resolves.
            const described = await credentials.describe(ref);
            announceModelsChanged();
            log(`凭据 ${ref} ${value === '' ? '已清除' : '已更新'}（值不回显）`);
            sendJson(res, 200, { ok: true, ref, configured: described?.configured === true });
        }, true),
    });
    webServer.register({
        kind: 'exact',
        path: `${PUBLIC_PREFIX}/devices`,
        auth: 'anonymous',
        handler: guarded(async (req, res, device) => {
            const check = requireScope(device, 'admin');
            if (!check.ok) {
                sendJson(res, 200, { ok: false, code: check.code, message: check.message });
                return;
            }
            if (req.method === 'GET') {
                sendJson(res, 200, { ok: true, devices: load().devices.map(deviceView), self: device.id });
                return;
            }
            sendJson(res, 200, { ok: false, code: 'E_BAD_REQUEST', message: '用 DELETE /mobile/devices/:id 解除绑定' });
        }),
    });
    webServer.register({
        kind: 'prefix',
        path: `${PUBLIC_PREFIX}/devices`,
        auth: 'anonymous',
        handler: guarded(async (req, res, device) => {
            const check = requireScope(device, 'admin');
            if (!check.ok) {
                sendJson(res, 200, { ok: false, code: check.code, message: check.message });
                return;
            }
            // 解绑只接受 DELETE：以前任意方法都会执行解绑，一次 GET「看一眼」就可能把设备删掉。
            if (req.method !== 'DELETE') {
                sendJson(res, 200, { ok: false, code: 'E_BAD_REQUEST', message: '用 DELETE /mobile/devices/:id 解除绑定' });
                return;
            }
            const target = decodeURIComponent(pathAfter(req.url, `${PUBLIC_PREFIX}/devices`).replace(/^\//, '').split('?')[0] ?? '');
            const store = load();
            const before = store.devices.length;
            store.devices = store.devices.filter((entry) => entry.id !== target);
            save(store);
            const removed = before !== store.devices.length;
            // 撤销必须"立即失效"，包括已经建立的事件流（见 closeDeviceStreams）。
            if (removed)
                closeDeviceStreams(target);
            log(`设备解除绑定：${target}${removed ? '' : '（未找到）'}`);
            sendJson(res, 200, { ok: removed, devices: store.devices.map(deviceView), message: removed ? '已解除绑定' : '没有这台设备' });
        }),
    });
    // 模型提问：手机端查看待回答清单，并把选择的答案回传给引擎。
    // 桌面端与手机端会同时收到同一条提问——先答的生效，另一侧自动收起卡片。
    webServer.register({
        kind: 'exact',
        path: `${PUBLIC_PREFIX}/questions`,
        auth: 'anonymous',
        handler: guarded(async (_req, res, device) => {
            const check = requireScope(device, 'read');
            if (!check.ok) {
                sendJson(res, 200, { ok: false, code: check.code, message: check.message });
                return;
            }
            sendJson(res, 200, {
                ok: true,
                pending: [...questionsPending.values()].sort((a, b) => a.createdAt - b.createdAt),
                recent: questionsRecent.slice(0, 10),
                serverTime: Date.now(),
            });
        }),
    });
    webServer.register({
        kind: 'exact',
        path: `${PUBLIC_PREFIX}/questions/answer`,
        auth: 'anonymous',
        handler: guarded(async (_req, res, device, body) => {
            const check = requireScope(device, 'prompt');
            if (!check.ok) {
                sendJson(res, 200, { ok: false, code: check.code, message: check.message });
                return;
            }
            const eventId = typeof body.eventId === 'string' ? body.eventId : '';
            if (eventId === '') {
                sendJson(res, 200, { ok: false, code: 'E_BAD_REQUEST', message: '缺少 eventId' });
                return;
            }
            const outcome = await answerQuestion(eventId, body.answers);
            sendJson(res, 200, outcome);
        }, true),
    });
    // Generic passthrough: the phone can call any method the scope table allows,
    // which is how features arrive before a wrapper exists for them.
    webServer.register({
        kind: 'exact',
        path: `${PUBLIC_PREFIX}/approvals`,
        auth: 'anonymous',
        handler: guarded(async (_req, res, device) => {
            const check = requireScope(device, 'read');
            if (!check.ok) {
                sendJson(res, 200, { ok: false, code: check.code, message: check.message });
                return;
            }
            // 回填保证「运行中的待审批」不因桥接重启丢失；读不全就如实标 complete:false，
            // 客户端据此显示「状态待核实」，不把未知当空集（N2 §4.1）。
            const complete = await backfillApprovals();
            const state = loadApprovals();
            const pending = Object.values(state.pending).sort((a, b) => a.openedAt - b.openedAt);
            // sendJson 统一带 cache-control: no-store（N2 §4.3 要求）
            sendJson(res, 200, { ok: true, complete, pending, recent: state.recent.slice(0, 20), serverTime: Date.now() });
        }),
    });
    webServer.register({
        kind: 'exact',
        path: `${PUBLIC_PREFIX}/rpc`,
        auth: 'anonymous',
        handler: guarded(async (req, res, device, body) => {
            const method = String(body.method ?? '');
            if (method === '') {
                sendJson(res, 200, { ok: false, code: 'E_BAD_REQUEST', message: '缺少 method' });
                return;
            }
            if (!scopeAllows(device.scopes, method)) {
                log(`拒绝越权调用：${method}（设备权限 ${device.scopes.join('/')}）`);
                sendJson(res, 200, { ok: false, code: 'E_FORBIDDEN', message: `这台设备不能调用 ${method}` });
                return;
            }
            const payload = body.payload ?? {};
            if (method === 'session.prompt' && isRecord(payload)) {
                const requestId = typeof payload.requestId === 'string' && payload.requestId.trim() !== '' ? payload.requestId.trim() : '';
                if (requestId !== '') {
                    const sid = typeof payload.sessionId === 'string' ? payload.sessionId : '';
                    const mode = typeof payload.mode === 'string' ? payload.mode : '';
                    try {
                        const outcome = await acceptPrompt(device, requestId, sid, mode, JSON.stringify(payload.content ?? ''), async () => await callEngine(ctx, method, payload));
                        if (outcome.reused) {
                            log(`prompt 去重命中（rpc）：${sid}（${requestId.slice(0, 8)}…）`);
                            sendJson(res, 200, { ok: true, value: { accepted: true, deduplicated: true, ...(outcome.pending === true ? { pending: true } : {}) } });
                            return;
                        }
                        sendJson(res, 200, { ok: true, value: outcome.result });
                        return;
                    }
                    catch (error) {
                        if (isRecord(error) && error.code === 'E_ID_REUSE') {
                            sendJson(res, 200, { ok: false, code: 'E_ID_REUSE', message: '这次重试与第一次发送的内容不一致，请作为新消息发送' });
                            return;
                        }
                        throw error;
                    }
                }
            }
            const value = await callEngine(ctx, method, payload);
            sendJson(res, 200, { ok: true, value });
        }, true),
    });
    // ------------------------------------------------------------------ app files
    const MIME = {
        '.html': 'text/html; charset=utf-8',
        '.js': 'text/javascript; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.json': 'application/json; charset=utf-8',
        '.webmanifest': 'application/manifest+json; charset=utf-8',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
        '.ico': 'image/x-icon',
    };
    // -------------------------------------------------------------- session files
    // 手机看电脑端生成的文件：会话工作目录为根，`files` 列顶层、`fs` 取单个文件。
    // 票据（?t= + cookie）是为了 WebView —— HTML 页的相对子资源请求（vendor/x.js）
    // 带不了 Authorization 头，必须另有一条不需要请求头的授权路径。
    const FS_PREFIX = `${PUBLIC_PREFIX}/fs`;
    const FILE_TICKET_MS = 30 * 60 * 1000;
    const FS_MAX_BYTES = 128 * 1024 * 1024;
    const fileTickets = new Map();
    const FILE_MIME = {
        ...MIME,
        '.txt': 'text/plain; charset=utf-8',
        '.md': 'text/plain; charset=utf-8',
        '.log': 'text/plain; charset=utf-8',
        '.jsonl': 'text/plain; charset=utf-8',
        '.csv': 'text/csv; charset=utf-8',
        '.xml': 'application/xml; charset=utf-8',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.webp': 'image/webp',
        '.bmp': 'image/bmp',
        '.pdf': 'application/pdf',
        '.mp4': 'video/mp4',
        '.webm': 'video/webm',
        '.mp3': 'audio/mpeg',
        '.wav': 'audio/wav',
        '.woff2': 'font/woff2',
        '.ttf': 'font/ttf',
        '.wasm': 'application/wasm',
        '.zip': 'application/zip',
    };
    const sessionCwdOf = async (sessionId) => {
        const listed = (await callEngine(ctx, 'session.list', {}));
        const items = isRecord(listed) && Array.isArray(listed.items) ? listed.items : [];
        for (const item of items) {
            if (isRecord(item) && sessionIdOf(item) === sessionId && typeof item.cwd === 'string' && item.cwd.trim() !== '') {
                return item.cwd.trim();
            }
        }
        return '';
    };
    /** 把相对路径锁进会话工作目录；越界（..、绝对路径、symlink 外逃）一律拒绝。 */
    const resolveInCwd = (cwd, rel) => {
        if (rel === '' || rel.includes('\0') || rel.startsWith('/') || rel.startsWith('\\') || /^[A-Za-z]:/.test(rel))
            return '';
        const full = resolve(cwd, rel);
        let root = cwd;
        try {
            root = realpathSync(cwd);
        }
        catch {
            // 目录缺失时保持原样，由后面的 existsSync 处理成 404
        }
        let real = full;
        try {
            real = realpathSync(full);
        }
        catch {
            // 目标不存在或是坏链接：用未解析路径做前缀比较
        }
        const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
        return real === root || real.startsWith(prefix) ? real : '';
    };
    const ticketFrom = (req) => {
        const url = new URL(String(req.url ?? ''), 'http://localhost');
        const fromQuery = url.searchParams.get('t') ?? '';
        if (fromQuery !== '')
            return fromQuery;
        const cookie = req.headers['cookie'];
        const raw = Array.isArray(cookie) ? cookie.join('; ') : String(cookie ?? '');
        for (const part of raw.split(';')) {
            const index = part.indexOf('=');
            if (index > 0 && part.slice(0, index).trim() === 'dsht')
                return part.slice(index + 1).trim();
        }
        return '';
    };
    webServer.register({
        kind: 'prefix',
        path: FS_PREFIX,
        auth: 'anonymous',
        handler: (req, res) => {
            void (async () => {
                const rest = pathAfter(req.url, FS_PREFIX);
                const parts = rest.split('/').filter((part) => part !== '');
                const sessionId = decodeURIComponent(parts[0] ?? '');
                const rel = parts.slice(1).map((part) => decodeURIComponent(part)).join('/');
                if (sessionId === '' || rel === '') {
                    sendJson(res, 404, { ok: false, code: 'E_NOT_FOUND', message: '文件路径不完整' });
                    return;
                }
                const ticket = ticketFrom(req);
                let allowed = false;
                if (ticket !== '') {
                    const record = fileTickets.get(ticket);
                    if (record !== undefined && record.expires > Date.now() && record.sessionId === sessionId)
                        allowed = true;
                }
                if (!allowed) {
                    const auth = authenticate(req);
                    if (!('error' in auth) && holdsScope(auth.device, 'read'))
                        allowed = true;
                }
                if (!allowed) {
                    sendJson(res, 401, { ok: false, code: 'E_UNAUTHORIZED', message: '文件访问未授权（票据无效或已过期）' });
                    return;
                }
                // @generated/ 前缀指向「图片生成」的产物（不在工作区里）：目录固定 + 文件名白名单。
                let file = '';
                if (rel.startsWith('@generated/')) {
                    const name = rel.slice('@generated/'.length);
                    if (GENERATED_FILE_RE.test(name))
                        file = join(GENERATED_DIR, name);
                }
                else {
                    const cwd = await sessionCwdOf(sessionId);
                    if (cwd === '') {
                        sendJson(res, 404, { ok: false, code: 'E_NOT_FOUND', message: '找不到会话的工作目录' });
                        return;
                    }
                    file = resolveInCwd(cwd, rel);
                }
                if (file === '' || !existsSync(file)) {
                    sendJson(res, 404, { ok: false, code: 'E_NOT_FOUND', message: '文件不存在' });
                    return;
                }
                try {
                    const stat = statSync(file);
                    if (!stat.isFile()) {
                        sendJson(res, 404, { ok: false, code: 'E_NOT_FOUND', message: '目标不是文件' });
                        return;
                    }
                    if (stat.size > FS_MAX_BYTES) {
                        sendJson(res, 413, { ok: false, code: 'E_TOO_LARGE', message: '文件超过 128 MB，请到电脑端打开' });
                        return;
                    }
                    // ETag/Last-Modified + 304：预览（尤其 WebView 的 HTML 子资源）重开时
                    // 只做一次廉价校验，不再整包重传 —— 经中继时这就是「打开很卡」的大头。
                    const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
                    const inmRaw = req.headers['if-none-match'];
                    const inm = Array.isArray(inmRaw) ? inmRaw.join(', ') : String(inmRaw ?? '');
                    const imsRaw = req.headers['if-modified-since'];
                    const ims = Array.isArray(imsRaw) ? String(imsRaw[0] ?? '') : String(imsRaw ?? '');
                    const imsTime = ims === '' ? Number.NaN : Date.parse(ims);
                    const notModified = inm.split(',').some((tag) => tag.trim() === etag) || (!Number.isNaN(imsTime) && imsTime >= Math.floor(stat.mtimeMs));
                    if (notModified) {
                        res.writeHead(304, { etag, 'cache-control': 'private, no-cache' });
                        res.end();
                        return;
                    }
                    const headers = {
                        'content-type': FILE_MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
                        'cache-control': 'private, no-cache',
                        etag,
                        'last-modified': new Date(Math.floor(stat.mtimeMs)).toUTCString(),
                        'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(basename(file))}`,
                        'x-content-type-options': 'nosniff',
                    };
                    if (ticket !== '')
                        headers['set-cookie'] = `dsht=${ticket}; Path=/; Max-Age=1800; HttpOnly; SameSite=Lax`;
                    res.writeHead(200, headers);
                    res.end(readFileSync(file));
                }
                catch (error) {
                    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
                    res.end(String(error));
                }
            })();
        },
    });
    webServer.register({
        kind: 'prefix',
        path: PUBLIC_PREFIX,
        auth: 'anonymous',
        handler: (req, res) => {
            let rel = pathAfter(req.url, PUBLIC_PREFIX);
            // API paths never fall through to static serving.
            if (/^\/(pair|meta|sessions|models|credentials|devices|rpc|events|fs)/.test(rel)) {
                sendJson(res, 404, { ok: false, code: 'E_NOT_FOUND', message: `没有这个接口：${rel}` });
                return;
            }
            if (rel === '' || rel === '/')
                rel = '/index.html';
            const file = join(APP_DIR, normalize(rel).replace(/^([/\\])+/, ''));
            if (!file.startsWith(APP_DIR) || !existsSync(file)) {
                res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
                res.end('not found');
                return;
            }
            try {
                let body = readFileSync(file);
                const type = MIME[extname(file).toLowerCase()] ?? 'application/octet-stream';
                const headers = {
                    'content-type': type,
                    'cache-control': 'no-cache',
                };
                // Same relay arithmetic as JSON: the PWA bundle is a few hundred KB of
                // text that compresses ~4x. Browsers/WebViews always advertise gzip.
                const accepted = /\bgzip\b/i.test(String(req.headers['accept-encoding'] ?? ''));
                if (accepted && body.byteLength >= 1024 && /text\/|javascript|json|svg/.test(type)) {
                    body = gzipSync(body);
                    headers['content-encoding'] = 'gzip';
                    headers.vary = 'accept-encoding';
                }
                res.writeHead(200, headers);
                res.end(body);
            }
            catch (error) {
                res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
                res.end(String(error));
            }
        },
    });
    // ------------------------------------------------------------------- upgrade
    const registerUpgrade = webServer.registerUpgrade;
    if (typeof registerUpgrade === 'function') {
        registerUpgrade.call(webServer, {
            kind: 'exact',
            path: `${PUBLIC_PREFIX}/events`,
            auth: 'anonymous',
            handler: (req, socket, head) => {
                const auth = authenticate(req);
                if ('error' in auth) {
                    ;
                    socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
                    return;
                }
                if (!scopeAllows(auth.device.scopes, 'session.list')) {
                    ;
                    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
                    return;
                }
                const connectedAt = seq;
                const connection = acceptUpgrade(req, socket, head, {
                    onMessage: (client, text) => {
                        try {
                            const parsed = JSON.parse(text);
                            if (parsed.type === 'hello') {
                                const state = clients.get(client);
                                if (state !== undefined)
                                    handleClientHello(client, state, parsed);
                                return;
                            }
                            if (parsed.type === 'ping') {
                                const state = clients.get(client);
                                // A pong is not a delivered event and must not move a phone's cursor.
                                const deliveredSeq = state?.delivered ? state.since : 0;
                                client.send(JSON.stringify({ kind: 'notify', seq: deliveredSeq, time: Date.now(), level: 'debug', title: 'pong' }));
                            }
                        }
                        catch {
                            // ignore malformed client frames
                        }
                    },
                    onClose: (client) => forgetClient(client),
                });
                if (connection !== undefined) {
                    const state = { deviceId: auth.device.id, since: connectedAt, pending: true, draining: false, delivered: false };
                    clients.set(connection, state);
                    socket.once('close', () => forgetClient(connection));
                    // Old clients may never send hello. Wait briefly, then deliver only
                    // frames produced since connection; the shared ring bounds memory.
                    state.timer = setTimeout(() => {
                        state.timer = undefined;
                        if (!connection.open || clients.get(connection) !== state) {
                            forgetClient(connection);
                            return;
                        }
                        if (!state.pending)
                            return;
                        state.pending = false;
                        drainClient(connection, state);
                    }, 500);
                    state.timer.unref?.();
                    if (!connection.send(helloText(0, false))) {
                        forgetClient(connection);
                        connection.close(1011);
                        return;
                    }
                    log(`设备已连接事件流：${auth.device.name}（当前 ${clients.size} 条连接）`);
                }
            },
        });
    }
    else {
        log('这个引擎的 webServer 不支持 registerUpgrade，事件流不可用（其余接口正常）');
    }
    // First run: make a pairing code so the page opens on something usable.
    const initial = load();
    if (initial.devices.length === 0 && initial.pairing === undefined) {
        issuePairing(initial);
        save(initial);
        log(`首次启动：已生成配对码，打开 http://127.0.0.1:<端口>${LOCAL_PREFIX}/ 查看`);
    }
    log(`已就绪：${initial.devices.length} 台设备已绑定 · 公开前缀 ${PUBLIC_PREFIX} · 本机配对页 ${LOCAL_PREFIX}/ · 存储 ${storePath()}`);
    log(`手机端静态资源目录：${APP_DIR}（${existsSync(join(APP_DIR, 'index.html')) ? '已找到 index.html' : '缺少 index.html，静态页面不可用'}）`);
    const effectiveUrl = publicUrl();
    log(`手机端地址：${effectiveUrl === '' ? '（未配置 publicUrl，手机可先用局域网地址）' : effectiveUrl}${PUBLIC_PREFIX}/`);
    // -------------------------------------------------------------- 远程中继
    // 桌面端主动拨出到中继（国内直连优先、Cloudflare 兜底），手机在任意网络都能回来。
    // key/secret 存桥接自己的 store，且每进程只生成一次 —— 生成两次会让中继上在线的
    // 是 A 键而配对页里是 B 键（全 502，踩过）。
    const relayStore = readStore();
    relayKey = typeof relayStore.relayKey === 'string' ? relayStore.relayKey : '';
    let relaySecret = typeof relayStore.relaySecret === 'string' ? relayStore.relaySecret : '';
    if (relayKey === '' || relaySecret === '') {
        relayKey = randomUUID().replace(/-/g, '');
        relaySecret = randomUUID().replace(/-/g, '');
        relayStore.relayKey = relayKey;
        relayStore.relaySecret = relaySecret;
        try {
            writeStore(relayStore);
        }
        catch (error) {
            log(`中继密钥写入失败：${error instanceof Error ? error.message : String(error)}`);
        }
    }
    const localPort = (() => {
        try {
            const server = ctx.get('webServer');
            if (server !== undefined && typeof server.port === 'number' && server.port > 0)
                return server.port;
        }
        catch {
            // 拿不到就用默认端口
        }
        return 17731;
    })();
    // 注意：握手端点是根路径的 /link?key=…（服务端只认这个），候选地址必须是根地址，
    // 不能再拼 /m/<key>（那样会拼成 /m/<key>/link，服务端不认 → WebSocket 非 101）
    const relayCandidates = [
        { url: 'wss://cn.zhuquan.xyz:8443', label: '国内直连' },
        { url: 'wss://relay.zhuquan.xyz', label: 'Cloudflare' },
    ];
    if (process.env.DSH_MOBILE_BRIDGE_NO_RELAY) {
        log('远程中继已按环境变量跳过（DSH_MOBILE_BRIDGE_NO_RELAY）');
    }
    else {
        log(`远程中继：手机入口 https://nav-cn.zhuquan.xyz/m/${relayKey.slice(0, 8)}…（CF 隧道；cn:443/8443 直连入口保留备用）`);
        try {
            relayLink = startRelayLink({ candidates: relayCandidates, deviceKey: relayKey, secret: relaySecret, localPort, log });
        }
        catch (error) {
            log(`中继启动失败：${error instanceof Error ? error.message : String(error)}`);
        }
    }
    // 模型提问通道：作为常驻 Remote 客户端接入引擎；起不来不影响其余功能。
    try {
        startQuestionsMux();
    }
    catch (error) {
        log(`用户提问通道启动失败：${error instanceof Error ? error.message : String(error)}`);
    }
    // -------------------------------------------------------------- 局域网直连
    // 手机与电脑同一 Wi-Fi 时走 http://<内网IP>:17732/mobile/，不绕公网。
    // 只转发 /mobile*：/mobile-local（配对码、设备管理）与桌面 UI 永不出局域网。
    const lanAllowed = (url) => url === PUBLIC_PREFIX || url.startsWith(`${PUBLIC_PREFIX}/`) || url.startsWith(`${PUBLIC_PREFIX}?`);
    lanAddress = (() => {
        // 范围打分：192.168 > 10 > 172.16；排除 169.254（Tailscale）、100.64（CGNAT）与虚拟网卡。
        let best = '';
        let bestScore = -1;
        for (const [name, addrs] of Object.entries(networkInterfaces())) {
            if (/virtual|vmware|vbox|wsl|tailscale|loopback/i.test(name))
                continue;
            for (const addr of addrs ?? []) {
                if (addr.family !== 'IPv4' || addr.internal)
                    continue;
                const ip = addr.address;
                if (ip.startsWith('169.254.') || ip.startsWith('100.64.'))
                    continue;
                const score = ip.startsWith('192.168.') ? 3 : ip.startsWith('10.') ? 2 : ip.startsWith('172.') ? 1 : 0;
                if (score > bestScore) {
                    bestScore = score;
                    best = ip;
                }
            }
        }
        return best;
    })();
    if (lanAddress !== '') {
        const lanServer = createHttpServer((req, res) => {
            const raw = String(req.url ?? '/');
            if (!lanAllowed(raw.split('?')[0] ?? '/')) {
                res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
                res.end('forbidden');
                return;
            }
            const headers = {};
            for (const [key, value] of Object.entries(req.headers)) {
                if (value !== undefined && !['host', 'connection'].includes(key))
                    headers[key] = value;
            }
            headers.host = `127.0.0.1:${localPort}`;
            const upstream = httpRequest({ host: '127.0.0.1', port: localPort, path: raw, method: req.method, headers }, (reply) => {
                res.writeHead(reply.statusCode ?? 502, reply.headers);
                reply.pipe(res);
            });
            upstream.on('error', () => {
                try {
                    res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
                    res.end('bridge unavailable');
                }
                catch {
                    // 已经回过头就随它去
                }
            });
            req.pipe(upstream);
        });
        lanServer.on('upgrade', (req, socket, head) => {
            const raw = String(req.url ?? '/');
            if (!lanAllowed(raw.split('?')[0] ?? '/')) {
                socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
                return;
            }
            const upstream = netConnect(localPort, '127.0.0.1', () => {
                const lines = [`GET ${raw} HTTP/1.1`];
                for (const [key, value] of Object.entries(req.headers)) {
                    if (value === undefined)
                        continue;
                    lines.push(`${key}: ${Array.isArray(value) ? value.join(', ') : value}`);
                }
                lines.push('', '');
                upstream.write(lines.join('\r\n'));
                if (head !== undefined && head.length > 0)
                    upstream.write(head);
                socket.pipe(upstream);
                upstream.pipe(socket);
            });
            upstream.on('error', () => socket.destroy());
            socket.on('error', () => upstream.destroy());
        });
        lanServer.on('error', (error) => log(`局域网直连启动失败：${error instanceof Error ? error.message : String(error)}`));
        if (process.env.DSH_MOBILE_BRIDGE_NO_LAN) {
            log('局域网直连已按环境变量跳过（DSH_MOBILE_BRIDGE_NO_LAN）');
        }
        else {
            lanServer.listen(LAN_PORT, '0.0.0.0', () => {
                log(`局域网直连已开启：http://${lanAddress}:${LAN_PORT}${PUBLIC_PREFIX}/ （手机与电脑同一 Wi-Fi 时用它配对）`);
            });
        }
    }
}
