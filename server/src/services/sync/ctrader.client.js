// A small client for the cTrader Open API (D-74): OAuth token calls over HTTPS, and a
// JSON-over-WebSocket session for account data. Read-only: the app's approval is the
// view-only "accounts" scope, and no trading message is ever sent.
//
// Facts from cTrader's docs (help.ctrader.com/open-api, read 2026-11-28/29):
// - Hosts: live.ctraderapi.com / demo.ctraderapi.com, port 5036 for JSON, over TLS.
//   Messages are { clientMsgId, payloadType, payload }; the reply echoes clientMsgId.
// - A heartbeat (payloadType 51) every 10 seconds keeps the connection alive.
// - Session: ProtoOAApplicationAuthReq (client id + secret), then per account
//   ProtoOAAccountAuthReq (account id + access token).
// - Money is an integer scaled by 10^moneyDigits; volumes are in 0.01 of a unit.
// - Limits: 50 requests a second per connection, 5 a second for historical data.
// - Access tokens last ~30 days. Refresh tokens don't expire, but each use returns a
//   new one and cancels the old one.

export const LIVE_HOST = 'wss://live.ctraderapi.com:5036'
const TOKEN_URL = 'https://openapi.ctrader.com/apps/token'
export const AUTHORIZE_URL = 'https://id.ctrader.com/my/settings/openapi/grantingaccess/'

export const PAYLOAD = {
    HEARTBEAT: 51,
    ERROR: 50,
    APPLICATION_AUTH_REQ: 2100, APPLICATION_AUTH_RES: 2101,
    ACCOUNT_AUTH_REQ: 2102, ACCOUNT_AUTH_RES: 2103,
    ASSET_LIST_REQ: 2112, ASSET_LIST_RES: 2113,
    SYMBOLS_LIST_REQ: 2114, SYMBOLS_LIST_RES: 2115,
    SYMBOL_BY_ID_REQ: 2116, SYMBOL_BY_ID_RES: 2117,
    TRADER_REQ: 2121, TRADER_RES: 2122,
    RECONCILE_REQ: 2124, RECONCILE_RES: 2125,
    DEAL_LIST_REQ: 2133, DEAL_LIST_RES: 2134,
    OA_ERROR: 2142,
    CASH_FLOW_REQ: 2143, CASH_FLOW_RES: 2144,
    TOKEN_INVALIDATED_EVENT: 2147,
    CLIENT_DISCONNECT_EVENT: 2148,
    ACCOUNTS_BY_TOKEN_REQ: 2149, ACCOUNTS_BY_TOKEN_RES: 2150,
    UNREALIZED_PNL_REQ: 2187, UNREALIZED_PNL_RES: 2188,
}

const HEARTBEAT_MS = 10_000
const REQUEST_TIMEOUT_MS = 20_000
// 5 historical requests a second per connection: one every 250 ms, with a margin.
const HISTORY_GAP_MS = 260

// kind tells the sync what to do (D-65), as for the other brokers:
//   AUTH       approval withdrawn or expired, or the account isn't covered -> RECONNECT
//   RATE_LIMIT cTrader asked us to slow down -> retry later
//   NETWORK    couldn't reach cTrader -> retry later
//   CONFIG     the server's own app credentials are missing or wrong -> retry later, with that message
//   OTHER      anything else
export class CTraderError extends Error {
    constructor(message, { kind = 'OTHER', code, retryAfter } = {}){
        super(message)
        this.kind = kind
        this.code = code
        this.retryAfter = retryAfter
    }
}

const AUTH_CODES = new Set(['CH_ACCESS_TOKEN_INVALID', 'OA_AUTH_TOKEN_EXPIRED', 'ACCOUNT_NOT_AUTHORIZED', 'CH_CTID_TRADER_ACCOUNT_NOT_FOUND', 'ACCESS_DENIED', 'INVALID_GRANT', 'invalid_grant'])
const RATE_CODES = new Set(['REQUEST_FREQUENCY_EXCEEDED', 'BLOCKED_PAYLOAD_TYPE'])
const CONFIG_CODES = new Set(['CH_CLIENT_AUTH_FAILURE', 'CH_CLIENT_NOT_AUTHENTICATED', 'INVALID_CLIENT', 'invalid_client'])

export function classifyCTraderError(code, description){
    const message = description ? `${code}: ${description}` : String(code)
    if(AUTH_CODES.has(code)) return new CTraderError(message, { kind: 'AUTH', code })
    if(RATE_CODES.has(code)) return new CTraderError(message, { kind: 'RATE_LIMIT', code })
    if(CONFIG_CODES.has(code)) return new CTraderError(message, { kind: 'CONFIG', code })
    return new CTraderError(message, { kind: 'OTHER', code })
}

// --- App configuration (Railway variables, D-74) ---

export function appConfig(env = process.env){
    const clientId = env.CTRADER_CLIENT_ID
    const clientSecret = env.CTRADER_CLIENT_SECRET
    const redirectUri = env.CTRADER_REDIRECT_URI || (env.CLIENT_URL ? `${env.CLIENT_URL.replace(/\/$/, '')}/connect/ctrader` : null)
    return { clientId, clientSecret, redirectUri, configured: Boolean(clientId && clientSecret && redirectUri) }
}

// Where the wizard sends the user to approve view-only access.
export function authorizeUrl({ clientId, redirectUri }, state){
    const params = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, scope: 'accounts', product: 'web', state })
    return `${AUTHORIZE_URL}?${params}`
}

// --- OAuth tokens over HTTPS ---

// Normalises cTrader's token answer: { accessToken, refreshToken, expiresAt (ms) }.
function readTokens(body, now){
    if(body?.errorCode) throw classifyCTraderError(body.errorCode, body.description)
    const accessToken = body?.accessToken ?? body?.access_token
    const refreshToken = body?.refreshToken ?? body?.refresh_token
    const expiresIn = Number(body?.expiresIn ?? body?.expires_in ?? 0)
    if(!accessToken || !refreshToken) throw new CTraderError('cTrader returned no tokens.')
    return { accessToken, refreshToken, expiresAt: now + expiresIn * 1000 }
}

async function tokenCall(params, { fetchImpl = fetch, now = Date.now() } = {}){
    let response
    try {
        response = await fetchImpl(`${TOKEN_URL}?${new URLSearchParams(params)}`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(15_000) })
    } catch (err) {
        throw new CTraderError(`Couldn't reach cTrader (${err.name === 'TimeoutError' ? 'timed out' : err.message}).`, { kind: 'NETWORK' })
    }
    const text = await response.text()
    let body = null
    try { body = text ? JSON.parse(text) : null } catch { body = null }
    if(!response.ok && !body?.errorCode) throw new CTraderError(`cTrader's token service answered HTTP ${response.status}.`, { kind: response.status === 400 || response.status === 401 ? 'AUTH' : 'OTHER' })
    return readTokens(body, now)
}

// The one-minute code from the redirect -> tokens.
export const exchangeCode = (config, code, deps) => tokenCall({
    grant_type: 'authorization_code', code, redirect_uri: config.redirectUri, client_id: config.clientId, client_secret: config.clientSecret,
}, deps)

// A refresh returns a new refresh token and cancels the old one: save it straight away.
export const refreshTokens = (config, refreshToken, deps) => tokenCall({
    grant_type: 'refresh_token', refresh_token: refreshToken, client_id: config.clientId, client_secret: config.clientSecret,
}, deps)

// --- The WebSocket session ---

const sleepFor = ms => new Promise(resolve => setTimeout(resolve, ms))
// cTrader's ids are int64; they're stored as strings and sent as JSON numbers (all
// real ids are far below 2^53, where numbers stay exact).
const id = value => Number(value)

// Opens a connection, authorises the app, and returns request helpers. Always close() it.
// deps: WebSocketImpl (tests use a fake), sleep, host.
export async function openSession(config, { WebSocketImpl = globalThis.WebSocket, host = LIVE_HOST, sleep = sleepFor } = {}){
    let socket
    try {
        socket = new WebSocketImpl(host)
    } catch (err) {
        throw new CTraderError(`Couldn't reach cTrader (${err.message}).`, { kind: 'NETWORK' })
    }
    const pending = new Map()
    let nextId = 1
    let closed = false
    let lastHistoryAt = 0

    const failAll = err => {
        for(const { reject, timer } of pending.values()){ clearTimeout(timer); reject(err) }
        pending.clear()
    }

    await new Promise((resolve, reject) => {
        socket.addEventListener('open', resolve, { once: true })
        socket.addEventListener('error', () => reject(new CTraderError("Couldn't reach cTrader.", { kind: 'NETWORK' })), { once: true })
    })

    socket.addEventListener('message', event => {
        let message
        try { message = JSON.parse(typeof event.data === 'string' ? event.data : event.data.toString()) } catch { return }
        // Events that end the session for everyone waiting.
        if(message.payloadType === PAYLOAD.TOKEN_INVALIDATED_EVENT) return failAll(new CTraderError('cTrader withdrew the approval for this account.', { kind: 'AUTH', code: 'TOKEN_INVALIDATED' }))
        if(message.payloadType === PAYLOAD.CLIENT_DISCONNECT_EVENT) return failAll(new CTraderError(`cTrader closed the connection${message.payload?.reason ? `: ${message.payload.reason}` : ''}.`, { kind: 'OTHER' }))
        const waiter = pending.get(message.clientMsgId)
        if(!waiter) return
        pending.delete(message.clientMsgId)
        clearTimeout(waiter.timer)
        if(message.payloadType === PAYLOAD.OA_ERROR || message.payloadType === PAYLOAD.ERROR){
            const err = classifyCTraderError(message.payload?.errorCode, message.payload?.description)
            if(message.payload?.retryAfter) err.retryAfter = Number(message.payload.retryAfter)
            return waiter.reject(err)
        }
        if(waiter.expect && message.payloadType !== waiter.expect) return waiter.reject(new CTraderError(`cTrader answered with an unexpected message (${message.payloadType}).`))
        waiter.resolve(message.payload ?? {})
    })
    socket.addEventListener('close', () => {
        closed = true
        failAll(new CTraderError('The connection to cTrader closed early.', { kind: 'NETWORK' }))
    })

    const heartbeat = setInterval(() => {
        if(!closed) socket.send(JSON.stringify({ payloadType: PAYLOAD.HEARTBEAT, payload: {} }))
    }, HEARTBEAT_MS)

    function request(payloadType, payload, expect){
        if(closed) return Promise.reject(new CTraderError('The connection to cTrader is closed.', { kind: 'NETWORK' }))
        const clientMsgId = `m${nextId++}`
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                pending.delete(clientMsgId)
                reject(new CTraderError('cTrader took too long to answer.', { kind: 'NETWORK' }))
            }, REQUEST_TIMEOUT_MS)
            pending.set(clientMsgId, { resolve, reject, timer, expect })
            socket.send(JSON.stringify({ clientMsgId, payloadType, payload }))
        })
    }

    // Historical requests are paced to stay under 5 a second.
    async function historical(payloadType, payload, expect){
        const wait = lastHistoryAt + HISTORY_GAP_MS - Date.now()
        if(wait > 0) await sleep(wait)
        lastHistoryAt = Date.now()
        return request(payloadType, payload, expect)
    }

    const session = {
        close(){
            clearInterval(heartbeat)
            closed = true
            failAll(new CTraderError('Session closed.', { kind: 'OTHER' }))
            try { socket.close() } catch { /* already closed */ }
        },
        // { permissionScope: 'SCOPE_VIEW' | 'SCOPE_TRADE', ctidTraderAccount: [{ ctidTraderAccountId, isLive, traderLogin, brokerTitleShort }] }
        accountList: accessToken => request(PAYLOAD.ACCOUNTS_BY_TOKEN_REQ, { accessToken }, PAYLOAD.ACCOUNTS_BY_TOKEN_RES),
        accountAuth: (ctidTraderAccountId, accessToken) => request(PAYLOAD.ACCOUNT_AUTH_REQ, { ctidTraderAccountId: id(ctidTraderAccountId), accessToken }, PAYLOAD.ACCOUNT_AUTH_RES),
        // { trader: { balance, moneyDigits, depositAssetId, traderLogin, registrationTimestamp, brokerName } }
        trader: ctidTraderAccountId => request(PAYLOAD.TRADER_REQ, { ctidTraderAccountId: id(ctidTraderAccountId) }, PAYLOAD.TRADER_RES),
        // { asset: [{ assetId, name }] }
        assets: ctidTraderAccountId => request(PAYLOAD.ASSET_LIST_REQ, { ctidTraderAccountId: id(ctidTraderAccountId) }, PAYLOAD.ASSET_LIST_RES),
        // { symbol: [{ symbolId, symbolName }] }
        symbols: ctidTraderAccountId => request(PAYLOAD.SYMBOLS_LIST_REQ, { ctidTraderAccountId: id(ctidTraderAccountId) }, PAYLOAD.SYMBOLS_LIST_RES),
        // { symbol: [{ symbolId, lotSize, digits }] }
        symbolsById: (ctidTraderAccountId, symbolId) => request(PAYLOAD.SYMBOL_BY_ID_REQ, { ctidTraderAccountId: id(ctidTraderAccountId), symbolId: symbolId.map(id) }, PAYLOAD.SYMBOL_BY_ID_RES),
        // { position: [...], order: [...] }
        reconcile: ctidTraderAccountId => request(PAYLOAD.RECONCILE_REQ, { ctidTraderAccountId: id(ctidTraderAccountId) }, PAYLOAD.RECONCILE_RES),
        // { positionUnrealizedPnL: [{ positionId, grossUnrealizedPnL, netUnrealizedPnL }], moneyDigits }
        unrealized: ctidTraderAccountId => request(PAYLOAD.UNREALIZED_PNL_REQ, { ctidTraderAccountId: id(ctidTraderAccountId) }, PAYLOAD.UNREALIZED_PNL_RES),
        // { deal: [...], hasMore }
        deals: (ctidTraderAccountId, fromTimestamp, toTimestamp, maxRows = 1000) =>
            historical(PAYLOAD.DEAL_LIST_REQ, { ctidTraderAccountId: id(ctidTraderAccountId), fromTimestamp, toTimestamp, maxRows }, PAYLOAD.DEAL_LIST_RES),
        // { depositWithdraw: [...] } At most one week per request.
        cashFlow: (ctidTraderAccountId, fromTimestamp, toTimestamp) =>
            historical(PAYLOAD.CASH_FLOW_REQ, { ctidTraderAccountId: id(ctidTraderAccountId), fromTimestamp, toTimestamp }, PAYLOAD.CASH_FLOW_RES),
    }

    try {
        await request(PAYLOAD.APPLICATION_AUTH_REQ, { clientId: config.clientId, clientSecret: config.clientSecret }, PAYLOAD.APPLICATION_AUTH_RES)
    } catch (err) {
        session.close()
        throw err
    }
    return session
}

const WEEK_MS = 7 * 24 * 3600e3
const DEAL_WINDOW_MS = 30 * 24 * 3600e3

// Every deal from `from` to `to` (ms), oldest first. Windows of 30 days; a full page
// (hasMore) is split by continuing from the last deal's time, dropping repeats.
export async function fetchDeals(session, accountId, from, to){
    const deals = []
    const seen = new Set()
    for(let start = from; start < to; start += DEAL_WINDOW_MS){
        const end = Math.min(start + DEAL_WINDOW_MS, to)
        let cursor = start
        for(let guard = 0; guard < 1000; guard++){
            const page = await session.deals(accountId, cursor, end)
            const rows = (page?.deal ?? []).slice().sort((a, b) => Number(a.executionTimestamp) - Number(b.executionTimestamp))
            for(const row of rows) if(!seen.has(String(row.dealId))){ seen.add(String(row.dealId)); deals.push(row) }
            if(!page?.hasMore || rows.length === 0) break
            const last = Number(rows.at(-1).executionTimestamp)
            cursor = last > cursor ? last : cursor + 1
        }
    }
    return deals.sort((a, b) => Number(a.executionTimestamp) - Number(b.executionTimestamp))
}

// Every deposit and withdrawal from `from` to `to`, a week at a time (cTrader's limit).
export async function fetchCashFlow(session, accountId, from, to){
    const rows = []
    for(let start = from; start < to; start += WEEK_MS){
        const page = await session.cashFlow(accountId, start, Math.min(start + WEEK_MS, to))
        rows.push(...(page?.depositWithdraw ?? []))
    }
    return rows.sort((a, b) => Number(a.changeBalanceTimestamp) - Number(b.changeBalanceTimestamp))
}
