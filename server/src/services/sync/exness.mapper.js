import { Prisma } from '@prisma/client'

// Pure functions that turn Exness Trader API responses into the app's shapes. No
// network and no database, so every rule here is covered by tests.
// All money is Decimal (D-20), in the account's own currency (Exness's convention).
//
// Assumption to confirm with the first real account (as Binance's transfer sign was):
// `commission` and swap amounts are signed by their effect on the balance, negative
// for a cost, as in MT5. If Exness reports costs as positive numbers, trade P&L comes
// out too high by twice the costs, and the Cash tab's "Other at broker" shows the gap.

const D = value => new Prisma.Decimal(value ?? 0)
const round = value => value.toDecimalPlaces(8)
const ms = iso => new Date(iso).getTime()

export const DAY_MS = 24 * 3600e3
// When Exness doesn't say how far back history goes (history_age_days), start at the
// account's creation date, but no more than this far back.
export const FALLBACK_IMPORT_DAYS = 365

// --- Account and positions ---

// Balance and floating P&L. Exness gives equity, which is balance + floating P&L.
export function accountFigures(snapshot){
    const state = snapshot?.account_state ?? {}
    const balance = round(D(state.balance))
    const equity = state.equity != null ? D(state.equity) : balance
    return { balance, floating: round(equity.minus(balance)) }
}

// Snapshot positions -> Position rows (D-64). Exness doesn't give a floating P&L per
// position (working it out needs live prices and conversions), so it stays empty; the
// account's total floating P&L is still known from equity (agreed 2026-11-29).
export function mapPositions(snapshot, currency){
    return (snapshot?.positions ?? [])
        .filter(p => p.state !== 'closed' && !D(p.volume).isZero())
        .map(p => ({
            symbol: p.instrument,
            direction: p.direction === 'sell' ? 'SHORT' : 'LONG',
            quantity: round(D(p.volume)),
            entryPrice: round(D(p.open_price)),
            markPrice: null,
            unrealizedPnl: null,
            currency,
            unrealizedPnlUsd: null,
            openedAt: p.create_time ? new Date(p.create_time) : null,
        }))
}

// History limits for the deals endpoint, from /limits.
export function dealHistoryLimits(limits){
    const method = limits?.limits?.rest?.methods?.find(m => m.api_operation_id === 'getDealsHistory')
    return {
        ageDays: method?.limits?.history_age_days ?? null,
        rangeDays: method?.limits?.history_range_days ?? null,
    }
}

// --- Deals ---

const amountOf = deal => D(deal.profit?.amount)

// What a deal did to the balance: its profit (or amount, for deposits and fees) plus
// its commission.
const balanceEffect = deal => amountOf(deal).plus(D(deal.commission))

// Deposits and withdrawals arrive as "balance" deals (D-27): positive in, negative out.
export function cashFrom(items){
    return items
        .map(item => item.deal)
        .filter(deal => deal?.type === 'balance' && !amountOf(deal).isZero())
        .map(deal => {
            const amount = round(amountOf(deal))
            return {
                externalId: `BALANCE:${deal.deal_id}`,
                type: amount.isNeg() ? 'WITHDRAWAL' : 'DEPOSIT',
                amount,
                occurredAt: new Date(deal.create_time),
            }
        })
}

// Trips are saved in the account's syncCursor as JSON, so Decimals travel as strings.
const TRIP_DECIMALS = ['openVolume', 'openNotional', 'closeVolume', 'closeNotional', 'profit', 'commission', 'swap']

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

// A fully closed position -> the trade it's saved as (D-60, D-61): one position from
// open to fully closed, however many partial closes it took. P&L is net of commission
// and swap; fees holds what they cost.
function finishTrip(id, trip){
    const costs = trip.commission.plus(trip.swap) // negative when paid
    return {
        externalId: `POSITION:${id}`,
        symbol: trip.symbol,
        direction: trip.direction,
        lotSize: round(trip.openVolume),
        entryPrice: round(trip.openNotional.div(trip.openVolume)),
        exitPrice: round(trip.closeNotional.div(trip.closeVolume)),
        pnl: round(trip.profit.plus(costs)),
        fees: round(costs.neg()),
        openedAt: new Date(trip.openedAt),
        closedAt: new Date(trip.closedAt),
    }
}

// Applies deals (oldest first) to the positions being followed. Mutates `trips` and
// returns the trades that closed. A position whose opening deal came before the
// import window is skipped: its entry is unknown (as D-60 does for Binance).
export function applyDeals(trips, items){
    const trades = []
    for(const { deal } of items){
        const id = deal?.position_id
        if(!id) continue
        if(deal.type === 'open'){
            const trip = trips[id] ??= {
                symbol: deal.instrument,
                direction: deal.direction === 'sell' ? 'SHORT' : 'LONG',
                openVolume: D(0), openNotional: D(0), closeVolume: D(0), closeNotional: D(0),
                profit: D(0), commission: D(0), swap: D(0),
                openedAt: ms(deal.create_time), closedAt: null,
            }
            trip.openVolume = trip.openVolume.plus(D(deal.volume))
            trip.openNotional = trip.openNotional.plus(D(deal.volume).times(D(deal.price)))
            trip.commission = trip.commission.plus(D(deal.commission))
            trip.openedAt = Math.min(trip.openedAt, ms(deal.create_time))
            continue
        }
        const trip = trips[id]
        if(!trip) continue
        if(deal.type === 'close'){
            trip.closeVolume = trip.closeVolume.plus(D(deal.volume))
            trip.closeNotional = trip.closeNotional.plus(D(deal.volume).times(D(deal.price)))
            trip.profit = trip.profit.plus(amountOf(deal))
            trip.commission = trip.commission.plus(D(deal.commission))
            trip.closedAt = ms(deal.create_time)
            if(trip.closeVolume.gte(trip.openVolume) && trip.closeVolume.gt(0)){
                trades.push(finishTrip(id, trip))
                delete trips[id]
            }
        } else if(deal.type === 'swap_fee'){
            trip.swap = trip.swap.plus(balanceEffect(deal))
        }
    }
    return trades
}

// Positions being followed that Exness no longer lists as open, though no closing
// deal arrived (it fell outside what was read). They can't be completed, so they're
// dropped. Ones opened after the snapshot was taken are kept: the next sync sees them.
export function dropVanished(trips, snapshot, takenAt){
    const open = new Set((snapshot?.positions ?? []).map(p => p.position_id))
    const dropped = []
    for(const [id, trip] of Object.entries(trips)){
        if(!open.has(id) && trip.openedAt < takenAt - 60e3){
            dropped.push(id)
            delete trips[id]
        }
    }
    return dropped
}

// Daily balances for the import window, rebuilt backwards from today's balance and
// every deal's effect on it (D-64), so the chart isn't empty on day one.
export function rebuildDailyBalances(balanceNow, items, from, now){
    const effects = items
        .map(item => ({ time: ms(item.event_time ?? item.deal?.create_time), amount: balanceEffect(item.deal ?? {}) }))
        .filter(row => !row.amount.isZero())
        .sort((a, b) => b.time - a.time) // newest first

    const balanceBefore = moment => {
        let value = D(balanceNow)
        for(const row of effects){
            if(row.time < moment) break
            value = value.minus(row.amount)
        }
        return round(value)
    }

    const days = []
    const todayStart = Math.floor(now / DAY_MS) * DAY_MS
    for(let dayStart = Math.floor(from / DAY_MS) * DAY_MS; dayStart < todayStart; dayStart += DAY_MS){
        const end = dayStart + DAY_MS
        days.push({ date: new Date(dayStart).toISOString().slice(0, 10), balanceUsd: balanceBefore(end), takenAt: new Date(end - 1) })
    }
    return { days, opening: balanceBefore(from) }
}
