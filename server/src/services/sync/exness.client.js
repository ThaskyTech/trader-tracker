import crypto from 'node:crypto'

// A small client for the Exness Trader API endpoints the sync reads (D-12, D-72).
// Only GET requests: the key is a "Trading → Read-only" key (D-15) and the app never trades.
//
// Facts from Exness's API docs (exness-api.com, linked from the Personal Area; read 2026-11-29):
// - Keys are Ed25519. A request is signed by building a small JSON payload (key id,
//   timestamp, method, path with query, SHA-256 of the body), sending it base64url
//   encoded in EXN-DATA, and its Ed25519 signature in EXN-SIGN. No `=` padding.
// - The private key is 128 hex characters (32-byte seed + 32-byte public key), or a
//   PKCS#8 PEM if the user made their own key pair.
// - Two hosts: the Gateway shown in Key Management, which answers
//   GET /v1/trading/access-point?account_id=… with the account's Access Point, and
//   that Access Point, which serves everything else. Discovery is rate limited, so the
//   Access Point is kept in the sync cursor.
// - Errors are JSON: { code: 1000, error_message: 'AUTH_INVALID_API_KEY' }.

const REQUEST_TIMEOUT_MS = 15_000
const EMPTY_BODY_HASH = crypto.createHash('sha256').update(Buffer.alloc(0)).digest('base64url')
// RFC 8410's PKCS#8 wrapper for a raw 32-byte Ed25519 seed (from Exness's own example).
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')

// kind tells the sync what to do about it (D-65), as for Binance:
//   AUTH       key unknown, expired, revoked or not allowed this account -> stop until replaced
//   RATE_LIMIT Exness asked us to slow down -> retry later
//   NETWORK    couldn't reach Exness -> retry later
//   OTHER      anything else -> retry later, showing Exness's message
export class ExnessError extends Error {
    constructor(message, { kind = 'OTHER', status, code } = {}){
        super(message)
        this.kind = kind
        this.status = status
        this.code = code
    }
}

// 1000 invalid or expired key, 1001 bad signature, 1002 not allowed (account, IP or
// scope), 2000 the key doesn't cover this account.
const AUTH_CODES = new Set([1000, 1001, 1002, 2000])

export function classifyExnessError(status, body){
    const code = body?.code
    const name = body?.error_message ?? `HTTP ${status}`
    if(status === 429 || code === 3015 || code === 1) return new ExnessError(name, { kind: 'RATE_LIMIT', status, code })
    if(AUTH_CODES.has(code) || status === 401) return new ExnessError(name, { kind: 'AUTH', status, code })
    return new ExnessError(name, { kind: 'OTHER', status, code })
}

// Turns what the user pasted into a signing key. Throws a plain Error with a message
// for the person pasting it.
export function loadSigningKey(text){
    const input = String(text ?? '').trim()
    let key
    if(input.startsWith('-----BEGIN PRIVATE KEY-----')){
        // A one-line input box drops the PEM's line breaks: rebuild them around the body.
        const body = input.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s+/g, '')
        const pem = `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`
        try { key = crypto.createPrivateKey(pem) } catch { throw new Error("The private key couldn't be read. Copy it again from Exness.") }
    } else {
        if(!/^[0-9a-fA-F]{128}$/.test(input)) throw new Error('The private key should be 128 letters and digits (0-9, a-f). Copy it again from Exness.')
        const raw = Buffer.from(input, 'hex')
        key = crypto.createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, raw.subarray(0, 32)]), format: 'der', type: 'pkcs8' })
        // The second half is the public key: a mismatch means a typo or a mixed-up paste.
        const publicHalf = Buffer.from(crypto.createPublicKey(key).export({ format: 'jwk' }).x, 'base64url')
        if(!publicHalf.equals(raw.subarray(32))) throw new Error("The private key doesn't check out (its two halves don't match). Copy it again from Exness.")
    }
    if(key.asymmetricKeyType !== 'ed25519') throw new Error('That is not an Exness API key (expected an Ed25519 key).')
    return key
}

// "api.example.com", "https://api.example.com/" -> "https://api.example.com".
export function normaliseHost(value){
    const text = String(value ?? '').trim()
    const url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`)
    if(url.protocol !== 'https:' || url.username || url.password || (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash){
        throw new Error('Expected an https address with nothing after the host name.')
    }
    return url.origin
}

// The EXN-* headers for a signed GET. Exported for the test vector in Exness's docs.
export function signedGetHeaders(apiKey, privateKey, pathWithQuery, timestamp){
    // Serialised once: these exact bytes are both sent and signed.
    const payload = Buffer.from(JSON.stringify({
        api_key: apiKey,
        idempotency_key: '',
        timestamp,
        sign_version: 1,
        method: 'GET',
        path: pathWithQuery,
        body_hash: EMPTY_BODY_HASH,
    }), 'utf8')
    return {
        'EXN-API-KEY': apiKey,
        'EXN-IDEMPOTENCY-KEY': '',
        'EXN-TIMESTAMP': String(timestamp),
        'EXN-SIGN-VERSION': '1',
        'EXN-DATA': payload.toString('base64url'),
        'EXN-SIGN': crypto.sign(null, payload, privateKey).toString('base64url'),
    }
}

// Exness wants date-times in ISO 8601 with an offset. "Z" keeps the query free of a
// "+" (which would need encoding, and the signed path must match what's sent).
export const isoSeconds = ms => new Date(ms).toISOString().slice(0, 19) + 'Z'

// credentials: { apiKey, privateKey, gateway, accountId }. deps are injectable for tests.
export function createExnessClient({ apiKey, privateKey, gateway, accountId }, { fetchImpl = fetch, now = Date.now, accessPoint: knownAccessPoint = null } = {}){
    const key = loadSigningKey(privateKey)
    const gatewayUrl = normaliseHost(gateway)
    let accessPoint = knownAccessPoint

    async function get(host, path, params){
        const search = new URLSearchParams()
        for(const [name, value] of Object.entries(params ?? {})) if(value !== undefined && value !== null) search.set(name, String(value))
        const query = search.toString()
        const pathWithQuery = query ? `${path}?${query}` : path

        let response
        try {
            response = await fetchImpl(host + pathWithQuery, {
                headers: signedGetHeaders(apiKey, key, pathWithQuery, now()),
                // Never send signed headers on to a redirect's destination.
                redirect: 'error',
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            })
        } catch (err) {
            throw new ExnessError(`Couldn't reach Exness (${err.name === 'TimeoutError' ? 'timed out' : err.message}).`, { kind: 'NETWORK' })
        }
        const text = await response.text()
        let body = null
        try { body = text ? JSON.parse(text) : null } catch { body = { error_message: text.slice(0, 200) } }
        if(!response.ok) throw classifyExnessError(response.status, body)
        return body
    }

    async function resolveAccessPoint(){
        const body = await get(gatewayUrl, '/v1/trading/access-point', { account_id: accountId })
        if(typeof body?.access_point !== 'string' || !body.access_point) throw new ExnessError('Exness gave no address for this account.')
        accessPoint = normaliseHost(body.access_point)
        return accessPoint
    }

    // Account requests go to the Access Point. If the saved one stops answering (moved
    // or retired), look it up once more and retry.
    async function account(path, params){
        const host = accessPoint ?? await resolveAccessPoint()
        try {
            return await get(host, path, params)
        } catch (err) {
            if(!knownAccessPoint || host !== knownAccessPoint || !(err.kind === 'NETWORK' || err.status === 404)) throw err
            knownAccessPoint = null
            return get(await resolveAccessPoint(), path, params)
        }
    }

    const id = encodeURIComponent(accountId)
    return {
        accessPoint: () => accessPoint,
        resolveAccessPoint,
        // { account_id, account_name, create_date, settings: { currency, leverage, trade_mode, account_status, ... } }
        details: () => account(`/v1/configuration/accounts/${id}/account`),
        // { limits: { rest: { methods: [{ api_operation_id, limits: { history_age_days, history_range_days } }] } } }
        limits: () => account(`/v1/configuration/accounts/${id}/limits`),
        // { orders, positions, account_state: { balance, equity, used_margin } }
        snapshot: () => account(`/v1/trading/accounts/${id}/snapshot`),
        // One page: { items: [{ event_time, deal }], next_cursor, has_more }
        deals: params => account(`/v1/history/accounts/${id}/deals`, params),
    }
}

const MAX_PAGES = 500

// Every deal from `from` to `to` (ms), oldest first, in windows of at most rangeDays
// when Exness sets one, paging with its cursor inside each window.
export async function fetchDeals(client, from, to, { rangeDays = null } = {}){
    const items = []
    const step = rangeDays ? rangeDays * 24 * 3600e3 : Infinity
    for(let windowStart = from; windowStart < to; windowStart += step){
        const windowEnd = Math.min(windowStart + step, to)
        let page = await client.deals({ from: isoSeconds(windowStart), to: isoSeconds(windowEnd), limit: 200 })
        for(let pages = 1; ; pages++){
            items.push(...(page?.items ?? []))
            if(!page?.has_more || !page.next_cursor) break
            if(pages >= MAX_PAGES) throw new ExnessError('Exness returned more history pages than expected.')
            page = await client.deals({ cursor: page.next_cursor, limit: 200 })
        }
    }
    return items
}
