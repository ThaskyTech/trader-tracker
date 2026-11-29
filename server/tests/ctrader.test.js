import { describe, expect, it, vi } from 'vitest'
import {
    PAYLOAD, appConfig, authorizeUrl, classifyCTraderError, exchangeCode, fetchCashFlow, fetchDeals, openSession,
} from '../src/services/sync/ctrader.client.js'
import {
    accountFigures, applyDeals, cashFrom, dailyBalances, dehydrateTrips, depositCurrency, dropVanished, hydrateTrips,
    isViewOnly, liveAccounts, lotsOf, mapPositions, money, symbolTable,
} from '../src/services/sync/ctrader.mapper.js'
import { ctraderAdapter, freshTokens } from '../src/services/sync/ctrader.adapter.js'
import { KeyRejectedError } from '../src/services/sync/binance.adapter.js'
import { describeFailure } from '../src/services/sync/sync.service.js'
import { createAccountSchema } from '../src/validators/account.schema.js'

const num = d => Number(d)
const CONFIG = { clientId: 'app-id', clientSecret: 'app-secret', redirectUri: 'https://app.example/connect/ctrader', configured: true }

// --- A fake cTrader WebSocket ---

// Answers each request through `handlers[payloadType](payload)`; a handler can return
// { error: 'CODE' } to answer with ProtoOAErrorRes. Records what was sent.
function fakeSocketClass(handlers, sent = []){
    return class FakeSocket {
        constructor(url){ this.url = url; this.listeners = {}; setTimeout(() => this.emit('open', {}), 0) }
        addEventListener(type, fn){ (this.listeners[type] ??= []).push(fn) }
        emit(type, event){ for(const fn of this.listeners[type] ?? []) fn(event) }
        send(text){
            const message = JSON.parse(text)
            sent.push(message)
            if(message.payloadType === PAYLOAD.HEARTBEAT) return
            const handler = handlers[message.payloadType]
            const answer = handler ? handler(message.payload) : { error: 'UNSUPPORTED' }
            const reply = answer?.error
                ? { clientMsgId: message.clientMsgId, payloadType: PAYLOAD.OA_ERROR, payload: { errorCode: answer.error, description: 'fake' } }
                : { clientMsgId: message.clientMsgId, payloadType: message.payloadType + 1, payload: answer }
            setTimeout(() => this.emit('message', { data: JSON.stringify(reply) }), 0)
        }
        close(){ this.closed = true }
    }
}

const appAuthOk = { [PAYLOAD.APPLICATION_AUTH_REQ]: () => ({}) }

// --- Client ---

describe('cTrader client', () => {
    it('authorises the app first, then matches replies to requests', async () => {
        const sent = []
        const WebSocketImpl = fakeSocketClass({
            ...appAuthOk,
            [PAYLOAD.TRADER_REQ]: ({ ctidTraderAccountId }) => ({ trader: { ctidTraderAccountId, balance: 123456, moneyDigits: 2 } }),
        }, sent)
        const session = await openSession(CONFIG, { WebSocketImpl })
        const { trader } = await session.trader(42)
        session.close()
        expect(trader.balance).toBe(123456)
        expect(sent[0]).toMatchObject({ payloadType: PAYLOAD.APPLICATION_AUTH_REQ, payload: { clientId: 'app-id', clientSecret: 'app-secret' } })
        expect(sent[1]).toMatchObject({ payloadType: PAYLOAD.TRADER_REQ, payload: { ctidTraderAccountId: 42 } })
    })

    it('turns cTrader errors into kinds the sync understands', async () => {
        const WebSocketImpl = fakeSocketClass({ ...appAuthOk, [PAYLOAD.ACCOUNT_AUTH_REQ]: () => ({ error: 'CH_ACCESS_TOKEN_INVALID' }) })
        const session = await openSession(CONFIG, { WebSocketImpl })
        await expect(session.accountAuth(1, 'token')).rejects.toMatchObject({ kind: 'AUTH', code: 'CH_ACCESS_TOKEN_INVALID' })
        session.close()
        const badApp = fakeSocketClass({ [PAYLOAD.APPLICATION_AUTH_REQ]: () => ({ error: 'CH_CLIENT_AUTH_FAILURE' }) })
        await expect(openSession(CONFIG, { WebSocketImpl: badApp })).rejects.toMatchObject({ kind: 'CONFIG' })
        expect(classifyCTraderError('REQUEST_FREQUENCY_EXCEEDED').kind).toBe('RATE_LIMIT')
        expect(classifyCTraderError('SOMETHING_ELSE', 'x')).toMatchObject({ kind: 'OTHER', message: 'SOMETHING_ELSE: x' })
    })

    it('builds the sign-in link with the view-only scope and the state', () => {
        const url = new URL(authorizeUrl(CONFIG, 'signed-state'))
        expect(url.origin + url.pathname).toBe('https://id.ctrader.com/my/settings/openapi/grantingaccess/')
        expect(Object.fromEntries(url.searchParams)).toEqual({ client_id: 'app-id', redirect_uri: CONFIG.redirectUri, scope: 'accounts', product: 'web', state: 'signed-state' })
    })

    it('reads its setup from the environment, with the return address from CLIENT_URL', () => {
        expect(appConfig({}).configured).toBe(false)
        expect(appConfig({ CTRADER_CLIENT_ID: 'a', CTRADER_CLIENT_SECRET: 'b', CLIENT_URL: 'https://x.pages.dev/' })).toMatchObject({ configured: true, redirectUri: 'https://x.pages.dev/connect/ctrader' })
    })

    it('swaps the code for tokens, and reports refusals as AUTH', async () => {
        const fetchImpl = vi.fn(async url => {
            const params = new URL(url).searchParams
            if(params.get('code') === 'good') return new Response(JSON.stringify({ accessToken: 'A', refreshToken: 'R', expiresIn: 2628000, tokenType: 'bearer' }))
            return new Response(JSON.stringify({ errorCode: 'ACCESS_DENIED', description: 'expired' }))
        })
        await expect(exchangeCode(CONFIG, 'good', { fetchImpl, now: 1000 })).resolves.toEqual({ accessToken: 'A', refreshToken: 'R', expiresAt: 1000 + 2628000e3 })
        expect(new URL(fetchImpl.mock.calls[0][0]).searchParams.get('grant_type')).toBe('authorization_code')
        await expect(exchangeCode(CONFIG, 'bad', { fetchImpl })).rejects.toMatchObject({ kind: 'AUTH' })
    })

    it('pages through deals and walks cash flow a week at a time', async () => {
        const DAY = 24 * 3600e3
        const dealCalls = []
        const session = {
            deals: async (id, from, to) => {
                dealCalls.push([from, to])
                if(dealCalls.length === 1) return { deal: [{ dealId: 1, executionTimestamp: from + 10 }, { dealId: 2, executionTimestamp: from + 20 }], hasMore: true }
                return { deal: [{ dealId: 2, executionTimestamp: from }, { dealId: 3, executionTimestamp: from + 5 }], hasMore: false }
            },
            cashFlow: async (id, from, to) => ({ depositWithdraw: [{ balanceHistoryId: from, changeBalanceTimestamp: from }] }),
        }
        const deals = await fetchDeals(session, 1, 0, 10 * DAY)
        expect(deals.map(d => d.dealId)).toEqual([1, 2, 3])
        expect(dealCalls[1][0]).toBe(20) // continues from the last deal's time
        const cash = await fetchCashFlow(session, 1, 0, 15 * DAY)
        expect(cash).toHaveLength(3) // weeks starting day 0, 7, 14
    })
})

// --- Mapper ---

const sym = { 1: { name: 'EURUSD', lotSize: '10000000' }, 2: { name: 'XAUUSD', lotSize: '10000' } }

describe('cTrader mapping', () => {
    it('scales money and volume', () => {
        expect(num(money(10053099944, 8))).toBe(100.53099944)
        expect(num(lotsOf(5000000, sym[1]))).toBe(0.5) // 50,000.00 units of a 100,000-unit lot
        expect(num(lotsOf(1000, null))).toBe(10) // no lot size: units
    })

    it('offers live accounts only, and knows a view-only approval (D-15, D-74)', () => {
        const list = { permissionScope: 'SCOPE_VIEW', ctidTraderAccount: [
            { ctidTraderAccountId: 11, isLive: true, traderLogin: 5512345, brokerTitleShort: 'Pepperstone' },
            { ctidTraderAccountId: 12, isLive: false, traderLogin: 999, brokerTitleShort: 'Pepperstone' },
        ] }
        expect(liveAccounts(list)).toEqual([{ ctidTraderAccountId: '11', traderLogin: '5512345', broker: 'Pepperstone' }])
        expect(isViewOnly(list)).toBe(true)
        expect(isViewOnly({ permissionScope: 'SCOPE_TRADE' })).toBe(false)
    })

    it('reads the currency, balance and floating P&L', () => {
        expect(depositCurrency({ depositAssetId: 7 }, { asset: [{ assetId: 7, name: 'USD' }, { assetId: 8, name: 'EUR' }] })).toBe('USD')
        const figures = accountFigures({ balance: 104560, moneyDigits: 2 }, { moneyDigits: 2, positionUnrealizedPnL: [{ positionId: 1, netUnrealizedPnL: 1150 }, { positionId: 2, netUnrealizedPnL: -150 }] })
        expect([num(figures.balance), num(figures.floating)]).toEqual([1045.6, 10])
    })

    it('makes one trade per position across partial closes, net of swap and commission (D-61)', () => {
        const trips = {}
        const open = { dealId: 1, positionId: 100, symbolId: 1, tradeSide: 1, filledVolume: 10000000, executionPrice: 1.08, executionTimestamp: 1000, dealStatus: 2 }
        const close1 = { dealId: 2, positionId: 100, symbolId: 1, tradeSide: 2, filledVolume: 4000000, executionPrice: 1.085, executionTimestamp: 2000, dealStatus: 2,
            closePositionDetail: { entryPrice: 1.08, grossProfit: 2000, swap: -40, commission: -280, balance: 101680, moneyDigits: 2, closedVolume: 4000000 } }
        expect(applyDeals(trips, [open, close1], sym)).toEqual([])
        const resumed = hydrateTrips(JSON.parse(JSON.stringify(dehydrateTrips(trips))))
        const close2 = { dealId: 3, positionId: 100, symbolId: 1, tradeSide: 'SELL', filledVolume: 6000000, executionPrice: 1.09, executionTimestamp: 3000, dealStatus: 'FILLED',
            closePositionDetail: { entryPrice: 1.08, grossProfit: 6000, swap: 0, commission: -420, balance: 107260, moneyDigits: 2, closedVolume: 6000000 } }
        const [trade] = applyDeals(resumed, [close2], sym)
        expect(trade).toMatchObject({ externalId: 'POSITION:100', symbol: 'EURUSD', direction: 'LONG' })
        expect(num(trade.lotSize)).toBe(1)
        expect(num(trade.entryPrice)).toBe(1.08)
        expect(num(trade.exitPrice)).toBeCloseTo(1.088, 8)
        expect(num(trade.pnl)).toBeCloseTo(80 - 0.4 - 2.8 - 4.2, 8)
        expect(num(trade.fees)).toBeCloseTo(7.4, 8)
        expect(trade.openedAt.getTime()).toBe(1000)
        expect(trade.closedAt.getTime()).toBe(3000)
    })

    it('ignores rejected deals and positions opened before the window', () => {
        const trips = {}
        const trades = applyDeals(trips, [
            { dealId: 1, positionId: 5, symbolId: 2, tradeSide: 1, filledVolume: 100, executionPrice: 2650, executionTimestamp: 1, dealStatus: 4 },
            { dealId: 2, positionId: 6, symbolId: 2, tradeSide: 2, filledVolume: 100, executionPrice: 2640, executionTimestamp: 2, closePositionDetail: { grossProfit: 100, swap: 0, commission: 0, moneyDigits: 2 } },
        ], sym)
        expect(trades).toEqual([])
        expect(trips).toEqual({})
    })

    it('maps deposits and withdrawals, and skips other balance changes', () => {
        const cash = cashFrom([
            { balanceHistoryId: 1, operationType: 0, delta: 100000, moneyDigits: 2, changeBalanceTimestamp: 10 },
            { balanceHistoryId: 2, operationType: 'BALANCE_WITHDRAW', delta: 20000, moneyDigits: 2, changeBalanceTimestamp: 20 },
            { balanceHistoryId: 3, operationType: 9, delta: 500, moneyDigits: 2, changeBalanceTimestamp: 30 }, // rebate
        ])
        expect(cash.map(c => [c.externalId, c.type, num(c.amount)])).toEqual([['CASH:1', 'DEPOSIT', 1000], ['CASH:2', 'WITHDRAWAL', -200]])
    })

    it('lists open positions in lots, with their floating P&L', () => {
        const [position] = mapPositions(
            { position: [{ positionId: 9, positionStatus: 1, price: 2650.5, tradeData: { symbolId: 2, volume: 1000, tradeSide: 2, openTimestamp: 5000 } }] },
            { moneyDigits: 2, positionUnrealizedPnL: [{ positionId: 9, netUnrealizedPnL: 1150 }] },
            sym, 'USD',
        )
        expect(position).toMatchObject({ symbol: 'XAUUSD', direction: 'SHORT', currency: 'USD', markPrice: null, unrealizedPnlUsd: undefined })
        expect([num(position.quantity), num(position.entryPrice), num(position.unrealizedPnl)]).toEqual([0.1, 2650.5, 11.5])
        expect(position.openedAt.getTime()).toBe(5000)
    })

    it('keeps symbol names and lot sizes together', () => {
        const table = symbolTable({ symbol: [{ symbolId: 1, symbolName: 'EUR/USD' }] }, { symbol: [{ symbolId: 1, lotSize: 10000000 }] }, { 2: { name: 'XAUUSD', lotSize: '100' } })
        expect(table).toEqual({ 1: { name: 'EURUSD', lotSize: '10000000' }, 2: { name: 'XAUUSD', lotSize: '100' } })
    })

    it('reads daily balances off the balance cTrader reports after each event (D-64)', () => {
        const DAY = 24 * 3600e3
        const day0 = Date.UTC(2026, 10, 20)
        const deals = [{ executionTimestamp: day0 + DAY + 3600e3, closePositionDetail: { grossProfit: 5000, swap: 0, commission: -200, balance: 104800, moneyDigits: 2 } }]
        const cash = [{ changeBalanceTimestamp: day0 + 3600e3, operationType: 0, delta: 100000, balance: 100000, moneyDigits: 2 }]
        const { days, opening } = dailyBalances(deals, cash, day0, day0 + 2 * DAY + 60e3, 1048)
        expect(num(opening)).toBe(0)
        expect(days.map(d => [d.date, num(d.balanceUsd)])).toEqual([['2026-11-20', 1000], ['2026-11-21', 1048]])
    })

    it('drops followed positions that vanished, but not ones opened after the reconcile', () => {
        const trips = hydrateTrips({
            1: { symbolId: '1', direction: 'LONG', openVolume: '1', openNotional: '1', closeVolume: '0', closeNotional: '0', profit: '0', swap: '0', commission: '0', openedAt: 0 },
            2: { symbolId: '1', direction: 'LONG', openVolume: '1', openNotional: '1', closeVolume: '0', closeNotional: '0', profit: '0', swap: '0', commission: '0', openedAt: 99_990_000 },
        })
        expect(dropVanished(trips, { position: [] }, 100_000_000)).toEqual(['1'])
    })
})

// --- Tokens ---

describe('cTrader token renewal', () => {
    it('renews only near expiry, saves the new tokens, and renews once when asked twice', async () => {
        const now = Date.now()
        const fresh = { id: 'c1', credentials: { accessToken: 'A', refreshToken: 'R', expiresAt: now + 20 * 24 * 3600e3 } }
        const refresh = vi.fn(async () => ({ accessToken: 'A2', refreshToken: 'R2', expiresAt: now + 30 * 24 * 3600e3 }))
        const save = vi.fn(async () => {})
        await expect(freshTokens(fresh, save, { config: CONFIG, now, refresh })).resolves.toBe(fresh.credentials)
        expect(refresh).not.toHaveBeenCalled()

        const old = { id: 'c2', credentials: { accessToken: 'A', refreshToken: 'R', expiresAt: now + 3600e3 } }
        const [a, b] = await Promise.all([freshTokens(old, save, { config: CONFIG, now, refresh }), freshTokens(old, save, { config: CONFIG, now, refresh })])
        expect(a).toEqual(b)
        expect(a.accessToken).toBe('A2')
        expect(refresh).toHaveBeenCalledTimes(1)
        expect(save).toHaveBeenCalledWith(expect.objectContaining({ refreshToken: 'R2' }))
    })
})

// --- Adapter ---

const DAY = 24 * 3600e3
function fakeCTrader({ now, scope = 'SCOPE_VIEW', currency = 'USD', deals = [], cash = [], positions = [], unrealized = [] } = {}){
    return fakeSocketClass({
        ...appAuthOk,
        [PAYLOAD.ACCOUNTS_BY_TOKEN_REQ]: () => ({ permissionScope: scope, ctidTraderAccount: [{ ctidTraderAccountId: 11, isLive: true, traderLogin: 5512345, brokerTitleShort: 'Pepperstone' }] }),
        [PAYLOAD.ACCOUNT_AUTH_REQ]: ({ ctidTraderAccountId }) => ctidTraderAccountId === '11' || ctidTraderAccountId === 11 ? {} : { error: 'ACCOUNT_NOT_AUTHORIZED' },
        [PAYLOAD.TRADER_REQ]: () => ({ trader: { balance: 104560, moneyDigits: 2, depositAssetId: 7, traderLogin: 5512345, registrationTimestamp: now - 10 * DAY } }),
        [PAYLOAD.ASSET_LIST_REQ]: () => ({ asset: [{ assetId: 7, name: currency }] }),
        [PAYLOAD.RECONCILE_REQ]: () => ({ position: positions }),
        [PAYLOAD.UNREALIZED_PNL_REQ]: () => ({ moneyDigits: 2, positionUnrealizedPnL: unrealized }),
        [PAYLOAD.DEAL_LIST_REQ]: ({ fromTimestamp, toTimestamp }) => ({ deal: deals.filter(d => d.executionTimestamp >= fromTimestamp && d.executionTimestamp < toTimestamp), hasMore: false }),
        [PAYLOAD.CASH_FLOW_REQ]: ({ fromTimestamp, toTimestamp }) => ({ depositWithdraw: cash.filter(c => c.changeBalanceTimestamp >= fromTimestamp && c.changeBalanceTimestamp < toTimestamp) }),
        [PAYLOAD.SYMBOLS_LIST_REQ]: () => ({ symbol: [{ symbolId: 1, symbolName: 'EUR/USD' }] }),
        [PAYLOAD.SYMBOL_BY_ID_REQ]: () => ({ symbol: [{ symbolId: 1, lotSize: 10000000 }] }),
    })
}
const connection = now => ({ id: 'conn', credentials: { accessToken: 'A', refreshToken: 'R', expiresAt: now + 25 * DAY } })
const noSleep = async () => {}

describe('cTrader adapter', () => {
    it('lists live accounts, and refuses an approval that can trade (D-15)', async () => {
        const now = Date.now()
        await expect(ctraderAdapter.listAccounts({ accessToken: 'A' }, { config: CONFIG, WebSocketImpl: fakeCTrader({ now }) }))
            .resolves.toEqual([{ ctidTraderAccountId: '11', traderLogin: '5512345', broker: 'Pepperstone' }])
        await expect(ctraderAdapter.listAccounts({ accessToken: 'A' }, { config: CONFIG, WebSocketImpl: fakeCTrader({ now, scope: 'SCOPE_TRADE' }) }))
            .rejects.toBeInstanceOf(KeyRejectedError)
    })

    it('verifies an account, and refuses one in an unsupported currency (D-21)', async () => {
        const now = Date.now()
        const credentials = { ctidTraderAccountId: '11', traderLogin: '5512345' }
        await expect(ctraderAdapter.verify({ credentials, connection: connection(now) }, { config: CONFIG, WebSocketImpl: fakeCTrader({ now }) }))
            .resolves.toEqual({ hint: '#5512345', currency: 'USD' })
        await expect(ctraderAdapter.verify({ credentials, connection: connection(now) }, { config: CONFIG, WebSocketImpl: fakeCTrader({ now, currency: 'NGN' }) }))
            .rejects.toThrow(/in NGN/)
        await expect(ctraderAdapter.verify({ credentials: { ctidTraderAccountId: '99' }, connection: connection(now) }, { config: CONFIG, WebSocketImpl: fakeCTrader({ now }) }))
            .rejects.toThrow(/Log in with cTrader again/)
    })

    it('says the server needs its app setup when it has none', async () => {
        await expect(ctraderAdapter.sync({ credentials: {}, connection: connection(Date.now()) }, { config: { configured: false } })).rejects.toMatchObject({ kind: 'CONFIG' })
        expect(describeFailure({ kind: 'CONFIG', message: "cTrader isn't set up." }, 'CTRADER')).toMatchObject({ status: 'ERROR', message: expect.stringMatching(/isn't set up\. It will retry/) })
        expect(describeFailure({ kind: 'AUTH' }, 'CTRADER').message).toMatch(/^cTrader rejected/)
    })

    it('imports on the first sync, then reads only what is new, never twice', async () => {
        const now = Date.now()
        const deals = [
            { dealId: 1, positionId: 100, symbolId: 1, tradeSide: 1, filledVolume: 10000000, executionPrice: 1.08, executionTimestamp: now - 4 * DAY, dealStatus: 2 },
            { dealId: 2, positionId: 100, symbolId: 1, tradeSide: 2, filledVolume: 10000000, executionPrice: 1.09, executionTimestamp: now - 60e3, dealStatus: 2,
                closePositionDetail: { grossProfit: 10000, swap: -40, commission: -700, balance: 109260, moneyDigits: 2, closedVolume: 10000000 } },
        ]
        const cash = [{ balanceHistoryId: 1, operationType: 0, delta: 100000, balance: 100000, moneyDigits: 2, changeBalanceTimestamp: now - 5 * DAY }]
        const deps = { config: CONFIG, WebSocketImpl: fakeCTrader({ now, deals, cash }), sleep: noSleep }
        const credentials = { ctidTraderAccountId: '11', traderLogin: '5512345' }

        const first = await ctraderAdapter.sync({ credentials, connection: connection(now), cursor: null, currency: 'USD', now }, deps)
        expect(first.trades.map(t => [t.externalId, t.symbol, num(t.lotSize), num(t.pnl)])).toEqual([['POSITION:100', 'EURUSD', 1, 92.6]])
        expect(first.cash.map(c => c.externalId)).toEqual(['CASH:1'])
        expect([num(first.balance), num(first.opening.balance)]).toEqual([1045.6, 0])
        expect(first.cursor).toMatchObject({ version: 1, until: now, symbols: { 1: { name: 'EURUSD', lotSize: '10000000' } } })
        expect(first.cursor.seenDeals.map(d => d.id)).toEqual(['2'])

        const second = await ctraderAdapter.sync({ credentials, connection: connection(now), cursor: JSON.parse(JSON.stringify(first.cursor)), currency: 'USD', now: now + 60e3 }, deps)
        expect(second.trades).toEqual([])
        expect(second.cash).toEqual([])
        expect(second.history).toBeNull()
    })
})

// --- Validation ---

describe('cTrader account validation', () => {
    it('takes the picked account, its broker and last 4 digits', () => {
        const data = createAccountSchema.parse({ provider: 'CTRADER', broker: 'Pepperstone', style: 'SWING', credentials: { connectionId: '0b8f5e7c-3a2d-4c1e-9f6a-2d3c4b5a6e7f', ctidTraderAccountId: '11', traderLogin: '5512345' } })
        expect(data).toMatchObject({ provider: 'CTRADER', broker: 'Pepperstone', category: 'FOREX', accountNumber: '2345', openingBalance: 0 })
    })
})
