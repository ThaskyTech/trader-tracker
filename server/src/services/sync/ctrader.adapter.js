import { CTraderError, appConfig, fetchCashFlow, fetchDeals, openSession, refreshTokens } from './ctrader.client.js'
import {
    accountFigures, applyDeals, cashFrom, dailyBalances, dehydrateTrips, depositCurrency, dropVanished,
    hydrateTrips, isViewOnly, liveAccounts, mapPositions, symbolTable,
} from './ctrader.mapper.js'
import { KeyRejectedError } from './binance.adapter.js'
import { CURRENCIES } from '../../utils/currency.js'

// cTrader Open API (D-74). Unlike Binance and Exness, the secret isn't on the account:
// one OAuth approval (a BrokerConnection) serves every account of a cTrader login.
//   account credentials:    { ctidTraderAccountId, traderLogin }
//   connection credentials: { accessToken, refreshToken, expiresAt }

const OVERLAP_MS = 5 * 60e3
const DAY_MS = 24 * 3600e3
// Renew the access token when it has less than this left (they last ~30 days).
const RENEW_BEFORE_MS = 3 * DAY_MS
// Without a registration date, import at most this far back.
const FALLBACK_IMPORT_DAYS = 365

// One renewal at a time per connection: renewing cancels the previous refresh token,
// so two at once would leave one of them holding a dead token.
const renewing = new Map()

export async function freshTokens(connection, saveConnection, { config = appConfig(), now = Date.now(), refresh = refreshTokens } = {}){
    const tokens = connection.credentials
    if(tokens.expiresAt - now > RENEW_BEFORE_MS) return tokens
    if(!renewing.has(connection.id)){
        renewing.set(connection.id, (async () => {
            try {
                const next = await refresh(config, tokens.refreshToken)
                await saveConnection(next)
                return next
            } finally {
                renewing.delete(connection.id)
            }
        })())
    }
    return renewing.get(connection.id)
}

function needConfig(config){
    if(!config.configured) throw new CTraderError("cTrader isn't set up on this server yet (CTRADER_CLIENT_ID / CTRADER_CLIENT_SECRET missing).", { kind: 'CONFIG' })
}

async function withSession(config, deps, work){
    const session = await (deps.openSession ?? openSession)(config, deps)
    try { return await work(session) } finally { session.close() }
}

export const ctraderAdapter = {
    provider: 'CTRADER',
    name: 'cTrader',
    usesConnection: true,

    // After the OAuth redirect: the live accounts this approval covers. Refuses an
    // approval that can trade (D-15): cTrader reports the scope it granted.
    async listAccounts(tokens, deps = {}){
        const config = deps.config ?? appConfig()
        needConfig(config)
        return withSession(config, deps, async session => {
            const list = await session.accountList(tokens.accessToken)
            if(!isViewOnly(list)) throw new KeyRejectedError('This approval lets the app trade. Approve again with view-only access ("Access info on your accounts" only).')
            return liveAccounts(list)
        })
    },

    // Before an account is saved: the approval covers it, and its currency is supported (D-21).
    async verify({ credentials, connection, saveConnection }, deps = {}){
        const config = deps.config ?? appConfig()
        needConfig(config)
        const tokens = await freshTokens(connection, saveConnection, { config, refresh: deps.refresh })
        return withSession(config, deps, async session => {
            const id = credentials.ctidTraderAccountId
            try {
                await session.accountAuth(id, tokens.accessToken)
            } catch (err) {
                if(err.kind === 'AUTH') throw new KeyRejectedError("cTrader didn't let the app read this account. Log in with cTrader again and include it.")
                throw err
            }
            const [{ trader }, assets] = await Promise.all([session.trader(id), session.assets(id)])
            const currency = depositCurrency(trader, assets)
            if(!CURRENCIES.includes(currency)) throw new KeyRejectedError(`This account is in ${currency ?? 'an unknown currency'}. The app supports ${CURRENCIES.join(', ')} only.`)
            return { hint: `#${credentials.traderLogin ?? trader?.traderLogin ?? id}`, currency }
        })
    },

    async sync({ credentials, connection, saveConnection, cursor, currency, now = Date.now() }, deps = {}){
        const config = deps.config ?? appConfig()
        needConfig(config)
        if(!connection) throw new CTraderError('This account has lost its cTrader approval. Log in with cTrader again.', { kind: 'AUTH' })
        const tokens = await freshTokens(connection, saveConnection, { config, now, refresh: deps.refresh })
        const first = !cursor?.version
        const id = credentials.ctidTraderAccountId

        return withSession(config, deps, async session => {
            await session.accountAuth(id, tokens.accessToken)
            // Positions and figures first, history up to now after (as the other adapters).
            const [{ trader }, reconcile, unrealized] = await Promise.all([session.trader(id), session.reconcile(id), session.unrealized(id)])
            const { balance, floating } = accountFigures(trader, unrealized)

            const historyFrom = first
                ? Math.max(Number(trader?.registrationTimestamp ?? 0) || 0, now - FALLBACK_IMPORT_DAYS * DAY_MS)
                : cursor.historyFrom
            const from = first ? historyFrom : cursor.until - OVERLAP_MS
            const seenDeals = new Set(first ? [] : cursor.seenDeals.map(r => r.id))
            const seenCash = new Set(first ? [] : cursor.seenCash.map(r => r.id))
            const deals = (await fetchDeals(session, id, from, now)).filter(d => !seenDeals.has(String(d.dealId)))
            const cashRows = (await fetchCashFlow(session, id, from, now)).filter(r => !seenCash.has(String(r.balanceHistoryId)))

            // Symbol names and lot sizes, fetched once and kept in the cursor.
            let symbols = first ? {} : { ...cursor.symbols }
            const needed = new Set([...deals.map(d => String(d.symbolId)), ...(reconcile?.position ?? []).map(p => String(p.tradeData?.symbolId))])
            const missingNames = [...needed].filter(s => !symbols[s]?.name)
            const missingLots = [...needed].filter(s => !symbols[s]?.lotSize)
            const light = missingNames.length ? await session.symbols(id) : null
            const full = missingLots.length ? await session.symbolsById(id, missingLots.map(Number)) : null
            symbols = symbolTable(light, full, symbols)

            const trips = hydrateTrips(first ? {} : cursor.trips)
            const trades = applyDeals(trips, deals, symbols)
            const mismatches = dropVanished(trips, reconcile, now)
            const rebuilt = first ? dailyBalances(deals, cashRows, historyFrom, now, balance) : null

            const overlap = rows => rows.filter(r => r.time >= now - OVERLAP_MS)
            return {
                currency,
                balance,
                floating,
                positions: mapPositions(reconcile, unrealized, symbols, currency),
                trades,
                cash: cashFrom(cashRows),
                history: rebuilt?.days ?? null,
                opening: rebuilt ? { balance: rebuilt.opening, date: new Date(historyFrom) } : null,
                mismatches,
                cursor: {
                    version: 1,
                    historyFrom,
                    until: now,
                    seenDeals: overlap([...(first ? [] : cursor.seenDeals), ...deals.map(d => ({ id: String(d.dealId), time: Number(d.executionTimestamp) }))]),
                    seenCash: overlap([...(first ? [] : cursor.seenCash), ...cashRows.map(r => ({ id: String(r.balanceHistoryId), time: Number(r.changeBalanceTimestamp) }))]),
                    symbols,
                    trips: dehydrateTrips(trips),
                },
            }
        })
    },
}

export { CTraderError }
