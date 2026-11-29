import { Prisma } from '@prisma/client'

// Pure functions that turn cTrader Open API messages into the app's shapes (D-74).
// No network and no database, so every rule here is covered by tests.
// Money is Decimal (D-20), in the account's deposit currency.
//
// cTrader sends money as integers scaled by 10^moneyDigits, and volumes in 0.01 of a
// unit ("cents"). Enums may arrive as numbers or names in JSON, so both are accepted.
//
// Assumptions to confirm with the first real account (as with Binance and Exness):
// - commission and swap are signed by their effect on the balance (negative = cost);
// - pnlConversionFee isn't added to trades: if an account pays it, it shows under
//   "Other at broker" on the Cash tab instead.

const D = value => new Prisma.Decimal(value ?? 0)
const round = value => value.toDecimalPlaces(8)
const scale = digits => D(10).pow(Number(digits ?? 0))
export const money = (value, digits) => D(value).div(scale(digits))

export const DAY_MS = 24 * 3600e3

const isBuy = side => side === 1 || side === 'BUY'
const isFilled = status => status == null || [2, 3, 'FILLED', 'PARTIALLY_FILLED'].includes(status)
const isDeposit = type => type === 0 || type === 'BALANCE_DEPOSIT'
const isWithdrawal = type => type === 1 || type === 'BALANCE_WITHDRAW'
const view = scope => scope === 'SCOPE_VIEW' || scope === 0

// --- Accounts ---

// Only live accounts are offered (D-74, owner 2026-11-29).
export function liveAccounts(list){
    return (list?.ctidTraderAccount ?? [])
        .filter(a => a.isLive === true || a.isLive === 'true')
        .map(a => ({
            ctidTraderAccountId: String(a.ctidTraderAccountId),
            traderLogin: a.traderLogin != null ? String(a.traderLogin) : null,
            broker: a.brokerTitleShort || 'cTrader',
        }))
}

// The approval must be view-only (D-15): cTrader says which scope it granted.
export const isViewOnly = list => view(list?.permissionScope)

// The account's currency, from its deposit asset.
export function depositCurrency(trader, assets){
    const id = String(trader?.depositAssetId)
    return (assets?.asset ?? []).find(a => String(a.assetId) === id)?.name ?? null
}

// Balance and floating P&L. Floating is the sum of each position's net unrealised P&L
// (without the closing commission that isn't charged yet).
export function accountFigures(trader, unrealized){
    const balance = round(money(trader?.balance, trader?.moneyDigits))
    let floating = D(0)
    for(const row of unrealized?.positionUnrealizedPnL ?? []) floating = floating.plus(money(row.netUnrealizedPnL, unrealized.moneyDigits))
    return { balance, floating: round(floating) }
}

// --- Symbols ---

// { symbolId: { name, lotSize } } from the light list (names) and by-id (lot sizes).
export function symbolTable(light, full, known = {}){
    const table = { ...known }
    for(const s of light?.symbol ?? []) table[String(s.symbolId)] = { ...table[String(s.symbolId)], name: (s.symbolName ?? '').replace('/', '') }
    for(const s of full?.symbol ?? []) table[String(s.symbolId)] = { ...table[String(s.symbolId)], lotSize: s.lotSize != null ? String(s.lotSize) : null }
    return table
}

// Volume in cents -> lots (D-74: lot size in lots, like hand-logged trades). Without
// a lot size, units.
export function lotsOf(volumeCents, symbol){
    const lotSize = symbol?.lotSize ? D(symbol.lotSize) : null
    return lotSize && !lotSize.isZero() ? D(volumeCents).div(lotSize) : D(volumeCents).div(100)
}

const nameOf = (symbols, id) => symbols[String(id)]?.name || `#${id}`

// --- Open positions (D-64) ---

export function mapPositions(reconcile, unrealized, symbols, currency){
    const pnl = new Map((unrealized?.positionUnrealizedPnL ?? []).map(row => [String(row.positionId), money(row.netUnrealizedPnL, unrealized.moneyDigits)]))
    return (reconcile?.position ?? [])
        .filter(p => p.positionStatus == null || p.positionStatus === 1 || p.positionStatus === 'POSITION_STATUS_OPEN')
        .map(p => {
            const symbol = symbols[String(p.tradeData?.symbolId)]
            const floating = pnl.get(String(p.positionId))
            return {
                symbol: nameOf(symbols, p.tradeData?.symbolId),
                direction: isBuy(p.tradeData?.tradeSide) ? 'LONG' : 'SHORT',
                quantity: round(lotsOf(p.tradeData?.volume, symbol)),
                entryPrice: round(D(p.price)),
                markPrice: null,
                unrealizedPnl: floating != null ? round(floating) : null,
                currency,
                // Converted to USD by the sync service (D-22).
                unrealizedPnlUsd: undefined,
                openedAt: p.tradeData?.openTimestamp ? new Date(Number(p.tradeData.openTimestamp)) : null,
            }
        })
}

// --- Cash movements (D-27) ---

export function cashFrom(rows){
    return rows
        .filter(r => isDeposit(r.operationType) || isWithdrawal(r.operationType))
        .map(r => {
            const size = money(r.delta, r.moneyDigits).abs()
            return {
                externalId: `CASH:${r.balanceHistoryId}`,
                type: isDeposit(r.operationType) ? 'DEPOSIT' : 'WITHDRAWAL',
                amount: round(isDeposit(r.operationType) ? size : size.neg()),
                occurredAt: new Date(Number(r.changeBalanceTimestamp)),
            }
        })
        .filter(m => !m.amount.isZero())
}

// --- Trades (D-60, D-61 as agreed for cTrader in D-74) ---

const TRIP_DECIMALS = ['openVolume', 'openNotional', 'closeVolume', 'closeNotional', 'profit', 'swap', 'commission']

export function hydrateTrips(saved = {}){
    const trips = {}
    for(const [id, trip] of Object.entries(saved)){
        trips[id] = { ...trip }
        for(const field of TRIP_DECIMALS) trips[id][field] = D(trip[field])
    }
    return trips
}

export function dehydrateTrips(trips){
    const saved = {}
    for(const [id, trip] of Object.entries(trips)){
        saved[id] = { ...trip }
        for(const field of TRIP_DECIMALS) saved[id][field] = trip[field].toString()
    }
    return saved
}

function finishTrip(id, trip, symbols){
    const costs = trip.swap.plus(trip.commission) // negative when paid
    const symbol = symbols[String(trip.symbolId)]
    return {
        externalId: `POSITION:${id}`,
        symbol: nameOf(symbols, trip.symbolId),
        direction: trip.direction,
        lotSize: round(lotsOf(trip.openVolume, symbol)),
        entryPrice: round(trip.openNotional.div(trip.openVolume)),
        exitPrice: round(trip.closeNotional.div(trip.closeVolume)),
        pnl: round(trip.profit.plus(costs)),
        fees: round(costs.neg()),
        openedAt: new Date(trip.openedAt),
        closedAt: new Date(trip.closedAt),
    }
}

// Applies deals (oldest first) to the positions being followed; mutates `trips` and
// returns the trades that closed. A deal with closePositionDetail closes (part of) a
// position; any other filled deal opens or adds to one. Positions whose opening deal
// came before the import window are skipped (D-60).
export function applyDeals(trips, deals, symbols){
    const trades = []
    for(const deal of deals){
        if(!isFilled(deal.dealStatus)) continue
        const filled = D(deal.filledVolume ?? deal.volume)
        if(filled.isZero()) continue
        const id = String(deal.positionId)
        const time = Number(deal.executionTimestamp)
        const close = deal.closePositionDetail
        if(!close){
            const trip = trips[id] ??= {
                symbolId: String(deal.symbolId),
                direction: isBuy(deal.tradeSide) ? 'LONG' : 'SHORT',
                openVolume: D(0), openNotional: D(0), closeVolume: D(0), closeNotional: D(0),
                profit: D(0), swap: D(0), commission: D(0),
                openedAt: time, closedAt: null,
            }
            trip.openVolume = trip.openVolume.plus(filled)
            trip.openNotional = trip.openNotional.plus(filled.times(D(deal.executionPrice)))
            trip.openedAt = Math.min(trip.openedAt, time)
            continue
        }
        const trip = trips[id]
        if(!trip) continue
        const digits = close.moneyDigits ?? deal.moneyDigits
        const closed = D(close.closedVolume ?? filled)
        trip.closeVolume = trip.closeVolume.plus(closed)
        trip.closeNotional = trip.closeNotional.plus(closed.times(D(deal.executionPrice)))
        trip.profit = trip.profit.plus(money(close.grossProfit, digits))
        trip.swap = trip.swap.plus(money(close.swap, digits))
        trip.commission = trip.commission.plus(money(close.commission, digits))
        trip.closedAt = time
        if(trip.closeVolume.gte(trip.openVolume)){
            trades.push(finishTrip(id, trip, symbols))
            delete trips[id]
        }
    }
    return trades
}

// Followed positions cTrader no longer lists as open, with no closing deal seen. Ones
// opened after the reconcile was taken are kept for the next sync.
export function dropVanished(trips, reconcile, takenAt){
    const open = new Set((reconcile?.position ?? []).map(p => String(p.positionId)))
    const dropped = []
    for(const [id, trip] of Object.entries(trips)){
        if(!open.has(id) && trip.openedAt < takenAt - 60e3){ dropped.push(id); delete trips[id] }
    }
    return dropped
}

// --- Balance history (D-64) ---

// cTrader reports the balance after every closing deal and every cash movement, so
// each day's closing balance is read off rather than rebuilt.
export function dailyBalances(deals, cashRows, from, now, balanceNow){
    const events = [
        ...deals.filter(d => d.closePositionDetail?.balance != null).map(d => {
            const c = d.closePositionDetail
            const digits = c.moneyDigits ?? d.moneyDigits
            return { time: Number(d.executionTimestamp), after: money(c.balance, digits), change: money(c.grossProfit, digits).plus(money(c.swap, digits)).plus(money(c.commission, digits)) }
        }),
        ...cashRows.filter(r => r.balance != null).map(r => {
            const size = money(r.delta, r.moneyDigits).abs()
            return { time: Number(r.changeBalanceTimestamp), after: money(r.balance, r.moneyDigits), change: isWithdrawal(r.operationType) ? size.neg() : size }
        }),
    ].sort((a, b) => a.time - b.time)

    const opening = events.length ? events[0].after.minus(events[0].change) : D(balanceNow)
    const days = []
    const todayStart = Math.floor(now / DAY_MS) * DAY_MS
    let i = 0
    let current = opening
    for(let dayStart = Math.floor(from / DAY_MS) * DAY_MS; dayStart < todayStart; dayStart += DAY_MS){
        const end = dayStart + DAY_MS
        while(i < events.length && events[i].time < end) current = events[i++].after
        days.push({ date: new Date(dayStart).toISOString().slice(0, 10), balanceUsd: round(current), takenAt: new Date(end - 1) })
    }
    return { days, opening: round(opening) }
}
