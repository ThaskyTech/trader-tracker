import { describe, expect, it } from 'vitest'
import {
    classifyExnessError, createExnessClient, fetchDeals, isoSeconds, loadSigningKey, normaliseHost, signedGetHeaders,
} from '../src/services/sync/exness.client.js'
import {
    accountFigures, applyDeals, cashFrom, dealHistoryLimits, dehydrateTrips, dropVanished, hydrateTrips,
    mapPositions, rebuildDailyBalances,
} from '../src/services/sync/exness.mapper.js'
import { exnessAdapter } from '../src/services/sync/exness.adapter.js'
import { KeyRejectedError } from '../src/services/sync/binance.adapter.js'
import { describeFailure } from '../src/services/sync/sync.service.js'
import { createAccountSchema, exnessCredentialsSchema } from '../src/validators/account.schema.js'

const num = d => Number(d)

// RFC 8032 test 1 key: the synthetic key Exness's docs use for their test vector.
// Not a credential.
const TEST_KEY_HEX = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a'
const TEST_KEY_PEM = '-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIJ1hsZ3v/VpguoRK9JLsLMREScVpezJpGXA7rAMcrn9g\n-----END PRIVATE KEY-----'
const CREDS = { apiKey: 'exnsk-test-key', privateKey: TEST_KEY_HEX, gateway: 'https://gateway.example.com', accountId: '123456789' }

// --- Signing (the docs' test vector) ---

describe('Exness request signing', () => {
    const expected = {
        'EXN-API-KEY': 'exnsk-synthetic-example',
        'EXN-IDEMPOTENCY-KEY': '',
        'EXN-TIMESTAMP': '1773656070123',
        'EXN-SIGN-VERSION': '1',
        'EXN-DATA': 'eyJhcGlfa2V5IjoiZXhuc2stc3ludGhldGljLWV4YW1wbGUiLCJpZGVtcG90ZW5jeV9rZXkiOiIiLCJ0aW1lc3RhbXAiOjE3NzM2NTYwNzAxMjMsInNpZ25fdmVyc2lvbiI6MSwibWV0aG9kIjoiR0VUIiwicGF0aCI6Ii92MS90cmFkaW5nL2FjY2Vzcy1wb2ludD9hY2NvdW50X2lkPTEyMzQ1NiIsImJvZHlfaGFzaCI6IjQ3REVRcGo4SEJTYS1fVEltVy01SkNldVFlUmttNU5NcEpXWkczaFN1RlUifQ',
        'EXN-SIGN': 'l-H_Acia8YoTjKFMg-3fon3NOEX8TalNVA7c01DQ9dHb7pVBJC4y06qC-DbpETzh1KToiOprqEV6uzN3t69ICQ',
    }

    it.each([['hex', TEST_KEY_HEX], ['PEM', TEST_KEY_PEM]])('matches the documented headers with a %s key', (_, key) => {
        const headers = signedGetHeaders('exnsk-synthetic-example', loadSigningKey(key), '/v1/trading/access-point?account_id=123456', 1773656070123)
        expect(headers).toEqual(expected)
    })

    it('reads a PEM key pasted without its line breaks', () => {
        const flattened = TEST_KEY_PEM.replace(/\n/g, ' ')
        const headers = signedGetHeaders('exnsk-synthetic-example', loadSigningKey(flattened), '/v1/trading/access-point?account_id=123456', 1773656070123)
        expect(headers['EXN-SIGN']).toBe(expected['EXN-SIGN'])
    })

    it('refuses keys that are malformed, mixed up or not Ed25519', () => {
        expect(() => loadSigningKey('abc')).toThrow(/128 letters/)
        // Same seed, different public half: a typo or two keys pasted together.
        expect(() => loadSigningKey(TEST_KEY_HEX.slice(0, 127) + 'b')).toThrow(/don't match/)
        expect(() => loadSigningKey('-----BEGIN PRIVATE KEY-----\nnope\n-----END PRIVATE KEY-----')).toThrow(/couldn't be read/)
    })

    it('normalises the gateway address and rejects anything but a bare https host', () => {
        expect(normaliseHost('gateway.example.com')).toBe('https://gateway.example.com')
        expect(normaliseHost('https://gateway.example.com/')).toBe('https://gateway.example.com')
        expect(() => normaliseHost('http://gateway.example.com')).toThrow()
        expect(() => normaliseHost('https://gateway.example.com/v1')).toThrow()
    })

    it('writes times without milliseconds or a "+" (the signed path must match what is sent)', () => {
        expect(isoSeconds(Date.UTC(2026, 10, 29, 9, 5, 7, 450))).toBe('2026-11-29T09:05:07Z')
    })
})

// --- Errors ---

describe('Exness errors', () => {
    it('classifies key problems, rate limits and the rest', () => {
        expect(classifyExnessError(401, { code: 1000, error_message: 'AUTH_INVALID_API_KEY' }).kind).toBe('AUTH')
        expect(classifyExnessError(403, { code: 1002, error_message: 'AUTH_PERMISSION_DENIED' }).kind).toBe('AUTH')
        expect(classifyExnessError(404, { code: 2000, error_message: 'ACCOUNT_NOT_FOUND' }).kind).toBe('AUTH')
        expect(classifyExnessError(429, { code: 3015, error_message: 'REQUEST_RATE_LIMIT' }).kind).toBe('RATE_LIMIT')
        expect(classifyExnessError(503, { code: 2, error_message: 'SYSTEM_TEMPORARY_UNAVAILABLE' })).toMatchObject({ kind: 'OTHER', message: 'SYSTEM_TEMPORARY_UNAVAILABLE' })
    })

    it('names the broker in failure messages', () => {
        expect(describeFailure({ kind: 'AUTH' }, 'EXNESS')).toMatchObject({ status: 'RECONNECT', message: expect.stringMatching(/^Exness rejected the key: it may have expired/) })
        expect(describeFailure({ kind: 'AUTH' }).message).toMatch(/^Binance/)
        expect(describeFailure({ kind: 'RATE_LIMIT' }, 'EXNESS').message).toMatch(/^Exness asked/)
    })
})

// --- Client: discovery, signed requests, paging ---

// A fake Exness: a gateway that hands out one Access Point, and routes on it.
function fakeExness(routes, { accessPoint = 'https://ap-1.example.com' } = {}){
    const calls = []
    const fetchImpl = async (url, init) => {
        const { origin, pathname, search } = new URL(url)
        calls.push({ origin, path: pathname, query: Object.fromEntries(new URLSearchParams(search)), headers: init.headers })
        const reply = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) })
        if(pathname === '/v1/trading/access-point') return reply(200, { access_point: accessPoint, account_id: '123456789' })
        const route = routes[pathname]
        if(!route) return reply(404, { code: 3000, error_message: 'REQUEST_INVALID' })
        const [status, body] = route(Object.fromEntries(new URLSearchParams(search)))
        return reply(status, body)
    }
    return { fetchImpl, calls }
}

describe('Exness client', () => {
    it('discovers the Access Point once, then sends signed requests there', async () => {
        const { fetchImpl, calls } = fakeExness({ '/v1/trading/accounts/123456789/snapshot': () => [200, { positions: [] }] })
        const client = createExnessClient(CREDS, { fetchImpl, now: () => 1773656070123 })
        await client.snapshot()
        await client.snapshot()
        expect(calls.map(c => `${c.origin}${c.path}`)).toEqual([
            'https://gateway.example.com/v1/trading/access-point',
            'https://ap-1.example.com/v1/trading/accounts/123456789/snapshot',
            'https://ap-1.example.com/v1/trading/accounts/123456789/snapshot',
        ])
        const signed = JSON.parse(Buffer.from(calls[1].headers['EXN-DATA'], 'base64url').toString())
        expect(signed).toMatchObject({ api_key: 'exnsk-test-key', method: 'GET', path: '/v1/trading/accounts/123456789/snapshot', idempotency_key: '' })
        expect(client.accessPoint()).toBe('https://ap-1.example.com')
    })

    it('uses a saved Access Point, and looks it up again if it stops answering', async () => {
        const { fetchImpl, calls } = fakeExness({ '/v1/trading/accounts/123456789/snapshot': () => [200, {}] }, { accessPoint: 'https://ap-2.example.com' })
        const failingOld = async (url, init) => url.startsWith('https://ap-old') ? { ok: false, status: 404, text: async () => '' } : fetchImpl(url, init)
        const client = createExnessClient(CREDS, { fetchImpl: failingOld, accessPoint: 'https://ap-old.example.com' })
        await client.snapshot()
        expect(client.accessPoint()).toBe('https://ap-2.example.com')
        expect(calls.at(-1).origin).toBe('https://ap-2.example.com')
    })

    it('turns error bodies into ExnessErrors with a kind', async () => {
        const { fetchImpl } = fakeExness({ '/v1/trading/accounts/123456789/snapshot': () => [401, { code: 1000, error_message: 'AUTH_INVALID_API_KEY' }] })
        await expect(createExnessClient(CREDS, { fetchImpl }).snapshot()).rejects.toMatchObject({ kind: 'AUTH', code: 1000 })
        const unreachable = async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }) }
        await expect(createExnessClient(CREDS, { fetchImpl: unreachable }).snapshot()).rejects.toMatchObject({ kind: 'NETWORK', message: /timed out/ })
    })

    it('pages through deals with the cursor, in windows when Exness limits the range', async () => {
        const pages = []
        const client = {
            deals: async params => {
                pages.push(params)
                if(params.cursor === 'c1') return { items: [{ deal: { deal_id: '2' } }], has_more: false }
                return { items: [{ deal: { deal_id: params.from } }], has_more: params.from === isoSeconds(0), next_cursor: 'c1' }
            },
        }
        const DAY = 24 * 3600e3
        const items = await fetchDeals(client, 0, 2.5 * DAY, { rangeDays: 1 })
        expect(pages).toEqual([
            { from: isoSeconds(0), to: isoSeconds(DAY), limit: 200 },
            { cursor: 'c1', limit: 200 },
            { from: isoSeconds(DAY), to: isoSeconds(2 * DAY), limit: 200 },
            { from: isoSeconds(2 * DAY), to: isoSeconds(2.5 * DAY), limit: 200 },
        ])
        expect(items).toHaveLength(4)
    })
})

// --- Mapper ---

const deal = (fields) => ({ event_time: fields.create_time, deal: fields })
const t = minutes => new Date(Date.UTC(2026, 10, 20, 8, minutes)).toISOString()

describe('Exness deals -> trades and cash', () => {
    it('makes one trade per position, across partial closes, net of commission and swap (D-61)', () => {
        const trips = {}
        const items = [
            deal({ deal_id: '1', type: 'balance', profit: { amount: '1000.00' }, create_time: t(0) }),
            deal({ deal_id: '2', type: 'open', position_id: 'P1', direction: 'buy', instrument: 'EURUSD', volume: '1.0', price: '1.0800', commission: '-3.50', create_time: t(1) }),
            deal({ deal_id: '3', type: 'swap_fee', position_id: 'P1', profit: { amount: '-1.20' }, create_time: t(2) }),
            deal({ deal_id: '4', type: 'close', position_id: 'P1', direction: 'sell', instrument: 'EURUSD', volume: '0.4', price: '1.0850', profit: { amount: '20.00' }, commission: '-1.40', create_time: t(3) }),
        ]
        expect(applyDeals(trips, items)).toEqual([])
        expect(Object.keys(trips)).toEqual(['P1'])

        // The rest closes in a later sync: the half-done position travels in the cursor.
        const resumed = hydrateTrips(JSON.parse(JSON.stringify(dehydrateTrips(trips))))
        const [trade] = applyDeals(resumed, [
            deal({ deal_id: '5', type: 'close', position_id: 'P1', direction: 'sell', instrument: 'EURUSD', volume: '0.6', price: '1.0900', profit: { amount: '60.00' }, commission: '-2.10', create_time: t(4) }),
        ])
        expect(trade).toMatchObject({ externalId: 'POSITION:P1', symbol: 'EURUSD', direction: 'LONG' })
        expect(num(trade.lotSize)).toBe(1)
        expect(num(trade.entryPrice)).toBe(1.08)
        expect(num(trade.exitPrice)).toBeCloseTo(1.088, 8) // (0.4 × 1.085 + 0.6 × 1.09) / 1
        expect(num(trade.pnl)).toBeCloseTo(80 - 3.5 - 1.4 - 2.1 - 1.2, 8)
        expect(num(trade.fees)).toBeCloseTo(8.2, 8)
        expect(trade.openedAt.toISOString()).toBe(t(1))
        expect(trade.closedAt.toISOString()).toBe(t(4))
        expect(resumed).toEqual({})

        expect(cashFrom(items)).toEqual([{ externalId: 'BALANCE:1', type: 'DEPOSIT', amount: expect.anything(), occurredAt: new Date(t(0)) }])
        expect(num(cashFrom([deal({ deal_id: '9', type: 'balance', profit: { amount: '-250' }, create_time: t(9) })])[0].amount)).toBe(-250)
    })

    it('skips positions opened before the import window, and sell positions are SHORT', () => {
        const trips = {}
        const trades = applyDeals(trips, [
            deal({ deal_id: '1', type: 'close', position_id: 'OLD', volume: '1', price: '2', profit: { amount: '5' }, create_time: t(0) }),
            deal({ deal_id: '2', type: 'open', position_id: 'S', direction: 'sell', instrument: 'XAUUSD', volume: '0.1', price: '2650', create_time: t(1) }),
            deal({ deal_id: '3', type: 'close', position_id: 'S', direction: 'buy', instrument: 'XAUUSD', volume: '0.1', price: '2640', profit: { amount: '100' }, create_time: t(2) }),
        ])
        expect(trades).toHaveLength(1)
        expect(trades[0]).toMatchObject({ externalId: 'POSITION:S', direction: 'SHORT' })
        expect(num(trades[0].pnl)).toBe(100)
    })

    it('drops followed positions that vanished without a close, but not ones opened after the snapshot', () => {
        const now = Date.parse(t(30))
        const trips = hydrateTrips({
            GONE: { symbol: 'X', direction: 'LONG', openVolume: '1', openNotional: '1', closeVolume: '0', closeNotional: '0', profit: '0', commission: '0', swap: '0', openedAt: Date.parse(t(0)) },
            OPEN: { symbol: 'X', direction: 'LONG', openVolume: '1', openNotional: '1', closeVolume: '0', closeNotional: '0', profit: '0', commission: '0', swap: '0', openedAt: Date.parse(t(0)) },
            NEW: { symbol: 'X', direction: 'LONG', openVolume: '1', openNotional: '1', closeVolume: '0', closeNotional: '0', profit: '0', commission: '0', swap: '0', openedAt: now - 1000 },
        })
        expect(dropVanished(trips, { positions: [{ position_id: 'OPEN' }] }, now)).toEqual(['GONE'])
        expect(Object.keys(trips).sort()).toEqual(['NEW', 'OPEN'])
    })
})

describe('Exness account figures and positions', () => {
    it('floating P&L is equity minus balance; positions carry no per-position figure (D-73)', () => {
        const snapshot = {
            account_state: { balance: '10000.00', equity: '10012.50', used_margin: '100.00' },
            positions: [
                { position_id: '1', direction: 'sell', instrument: 'EURUSD', volume: '0.5', open_price: '1.0800', state: 'open', create_time: t(0) },
                { position_id: '2', direction: 'buy', instrument: 'EURUSD', volume: '0', open_price: '1.0800', state: 'open', create_time: t(0) },
            ],
        }
        const figures = accountFigures(snapshot)
        expect([num(figures.balance), num(figures.floating)]).toEqual([10000, 12.5])
        const [position, ...rest] = mapPositions(snapshot, 'USD')
        expect(rest).toEqual([])
        expect(position).toMatchObject({ symbol: 'EURUSD', direction: 'SHORT', unrealizedPnl: null, unrealizedPnlUsd: null, currency: 'USD', markPrice: null })
        expect(num(position.quantity)).toBe(0.5)
    })

    it('reads the deal-history limits from /limits', () => {
        const limits = { limits: { rest: { methods: [
            { api_operation_id: 'getTradingStateSnapshot', limits: {} },
            { api_operation_id: 'getDealsHistory', limits: { history_age_days: 30, history_range_days: 7 } },
        ] } } }
        expect(dealHistoryLimits(limits)).toEqual({ ageDays: 30, rangeDays: 7 })
        expect(dealHistoryLimits({})).toEqual({ ageDays: null, rangeDays: null })
    })

    it('rebuilds daily balances backwards from today (D-64)', () => {
        const DAY = 24 * 3600e3
        const day0 = Date.UTC(2026, 10, 20)
        const items = [
            { event_time: new Date(day0 + 3600e3).toISOString(), deal: { type: 'balance', profit: { amount: '1000' } } },
            { event_time: new Date(day0 + DAY + 3600e3).toISOString(), deal: { type: 'close', profit: { amount: '50' }, commission: '-2' } },
        ]
        const { days, opening } = rebuildDailyBalances('1048', items, day0, day0 + 2 * DAY + 60e3)
        expect(num(opening)).toBe(0)
        expect(days.map(d => [d.date, num(d.balanceUsd)])).toEqual([['2026-11-20', 1000], ['2026-11-21', 1048]])
    })
})

// --- Adapter ---

function fakeClient(overrides = {}){
    return () => ({
        resolveAccessPoint: async () => 'https://ap-1.example.com',
        accessPoint: () => 'https://ap-1.example.com',
        details: async () => ({ account_id: '123456789', create_date: t(0), settings: { currency: 'USD' } }),
        limits: async () => ({ limits: { rest: { methods: [{ api_operation_id: 'getDealsHistory', limits: { history_age_days: 30 } }] } } }),
        snapshot: async () => ({ account_state: { balance: '1000', equity: '1000' }, positions: [] }),
        deals: async () => ({ items: [], has_more: false }),
        ...overrides,
    })
}

describe('Exness adapter', () => {
    it('verifies a working key and reports the account currency', async () => {
        await expect(exnessAdapter.verify(CREDS, { createClient: fakeClient() })).resolves.toEqual({ hint: '••••-key', currency: 'USD' })
    })

    it('explains key problems to the person pasting it', async () => {
        const failWith = code => fakeClient({ resolveAccessPoint: async () => { throw Object.assign(new Error('x'), { kind: 'AUTH', code }) } })
        await expect(exnessAdapter.verify(CREDS, { createClient: failWith(1000) })).rejects.toThrow(/expired or been deleted/)
        await expect(exnessAdapter.verify(CREDS, { createClient: failWith(1001) })).rejects.toThrow(/doesn't belong to this key ID/)
        await expect(exnessAdapter.verify(CREDS, { createClient: failWith(1002) })).rejects.toThrow(/Read-only, with this account selected/)
        await expect(exnessAdapter.verify(CREDS, { createClient: failWith(2000) })).rejects.toThrow(/no account 123456789/)
        const badKey = () => { throw new Error('The private key should be 128 letters') }
        await expect(exnessAdapter.verify(CREDS, { createClient: badKey })).rejects.toBeInstanceOf(KeyRejectedError)
    })

    it('refuses accounts in a currency the app does not support (D-21)', async () => {
        const client = fakeClient({ details: async () => ({ settings: { currency: 'NGN' } }) })
        await expect(exnessAdapter.verify(CREDS, { createClient: client })).rejects.toThrow(/in NGN.*USD, EUR, GBP, JPY, AUD, ZAR/)
    })

    it('imports on the first sync, then reads only what is new, never twice', async () => {
        const now = Date.parse(t(60))
        const all = [
            deal({ deal_id: '1', type: 'balance', profit: { amount: '1000' }, create_time: t(1) }),
            deal({ deal_id: '2', type: 'open', position_id: 'P', direction: 'buy', instrument: 'BTCUSD', volume: '0.01', price: '90000', create_time: t(2) }),
            deal({ deal_id: '3', type: 'close', position_id: 'P', direction: 'sell', instrument: 'BTCUSD', volume: '0.01', price: '91000', profit: { amount: '10' }, create_time: t(58) }),
        ]
        const asked = []
        const createClient = fakeClient({
            snapshot: async () => ({ account_state: { balance: '1010', equity: '1010' }, positions: [] }),
            // Like Exness: only deals from `from` on.
            deals: async params => { asked.push(params); return { items: all.filter(i => Date.parse(i.event_time) >= Date.parse(params.from)), has_more: false } },
        })
        const first = await exnessAdapter.sync({ credentials: CREDS, cursor: null, currency: 'USD', now }, { createClient })
        expect(first.trades.map(x => x.externalId)).toEqual(['POSITION:P'])
        expect(first.cash.map(x => x.externalId)).toEqual(['BALANCE:1'])
        expect(num(first.opening.balance)).toBe(0)
        // The account is younger than the 30-day limit, so the import starts at its creation.
        expect(asked[0].from).toBe(isoSeconds(Date.parse(t(0))))
        expect(first.cursor).toMatchObject({ version: 1, accessPoint: 'https://ap-1.example.com', until: now })
        expect(first.cursor.seen.map(s => s.id)).toEqual(['3'])

        // Next sync re-reads the overlap; deal 3 is already known and is dropped.
        const cursor = JSON.parse(JSON.stringify(first.cursor))
        const second = await exnessAdapter.sync({ credentials: CREDS, cursor, currency: 'USD', now: now + 10 * 60e3 }, { createClient })
        expect(second.trades).toEqual([])
        expect(second.cash).toEqual([])
        expect(second.history).toBeNull()
        expect(asked[1].from).toBe(isoSeconds(now - 5 * 60e3))
    })
})

// --- Validation ---

describe('Exness account validation', () => {
    it('accepts a well-formed key and fills in broker, last 4 digits and a placeholder currency', () => {
        const data = createAccountSchema.parse({ provider: 'EXNESS', style: 'SWING', credentials: CREDS })
        expect(data).toMatchObject({ provider: 'EXNESS', broker: 'Exness', category: 'FOREX', accountNumber: '6789', openingBalance: 0 })
    })

    it('accepts the account number the way Exness writes it (#1004…)', () => {
        expect(exnessCredentialsSchema.parse({ ...CREDS, accountId: '#1004 5678' }).accountId).toBe('10045678')
    })

    it('rejects keys that are obviously wrong before asking Exness', () => {
        const issues = exnessCredentialsSchema.safeParse({ apiKey: 'abc', privateKey: 'xyz', gateway: 'nope', accountId: '12a' }).error.issues
        expect([...new Set(issues.map(i => i.path[0]))].sort()).toEqual(['accountId', 'apiKey', 'gateway', 'privateKey'])
    })
})
