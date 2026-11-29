import { ExnessError, createExnessClient, fetchDeals } from './exness.client.js'
import {
    DAY_MS, FALLBACK_IMPORT_DAYS, accountFigures, applyDeals, cashFrom, dealHistoryLimits,
    dehydrateTrips, dropVanished, hydrateTrips, mapPositions, rebuildDailyBalances,
} from './exness.mapper.js'
import { KeyRejectedError } from './binance.adapter.js'
import { maskKey } from '../../utils/secrets.js'
import { CURRENCIES } from '../../utils/currency.js'

// Exness Trader API, for accounts on the Exness platform (D-12, D-72). Same shape as
// the Binance adapter: verify(credentials) before saving, sync({ ... }) every ~10 min.
// credentials: { apiKey, privateKey, gateway, accountId }

// Deals can be recorded slightly after the moment they describe, so each sync re-reads
// a few minutes it has already seen and drops the deals it already has.
const OVERLAP_MS = 5 * 60e3

// Problems with the key, in words for the person pasting it.
function explainRejection(err, accountId){
    switch(err.code){
        case 1000: return 'Exness rejected this key. Check the key ID, and that the key hasn\'t expired or been deleted.'
        case 1001: return "Exness didn't accept the signature: the private key doesn't belong to this key ID. Copy both again from the same key."
        case 1002: return `This key isn't allowed to read account ${accountId}. In Exness, edit the key: Trading → Read-only, with this account selected, and no allowed-IP list.`
        case 2000: return `Exness has no account ${accountId} for this key. Check the account number, and that the key covers it.`
        default: return `Exness refused the key (${err.message}).`
    }
}

async function checked(step, accountId){
    try {
        return await step()
    } catch (err) {
        if(err.kind === 'AUTH') throw new KeyRejectedError(explainRejection(err, accountId))
        throw err
    }
}

export const exnessAdapter = {
    provider: 'EXNESS',
    name: 'Exness',
    hint: credentials => maskKey(credentials.apiKey),

    // Exness has no way to ask a key what it may do, so a trading key can't be told
    // apart from a read-only one here: the wizard tells the user to pick Read-only
    // (agreed 2026-11-29, D-73). What is checked: the key works, covers this account,
    // and the account's currency is one the app supports (D-21).
    async verify(credentials, { createClient = createExnessClient } = {}){
        let client
        try {
            client = createClient(credentials)
        } catch (err) {
            throw new KeyRejectedError(err.message)
        }
        await checked(() => client.resolveAccessPoint(), credentials.accountId)
        const details = await checked(() => client.details(), credentials.accountId)
        const currency = details?.settings?.currency
        if(!CURRENCIES.includes(currency)){
            throw new KeyRejectedError(`This account is in ${currency ?? 'an unknown currency'}. The app supports ${CURRENCIES.join(', ')} only.`)
        }
        // Reading the trading state proves the key has the Trading scope.
        await checked(() => client.snapshot(), credentials.accountId)
        return { hint: maskKey(credentials.apiKey), currency }
    },

    // cursor: what the previous sync saved (null on the first sync, which imports all
    // the history Exness still holds, D-73).
    async sync({ credentials, cursor, currency, now = Date.now() }, { createClient = createExnessClient } = {}){
        const first = !cursor?.version
        const client = createClient(credentials, { accessPoint: cursor?.accessPoint ?? null })

        // Snapshot first, then deals up to now: a deal made between the two calls is
        // read now, and dropVanished leaves positions opened after the snapshot alone.
        const snapshot = await client.snapshot()
        const { balance, floating } = accountFigures(snapshot)

        let { historyFrom, rangeDays } = cursor ?? {}
        if(first){
            const [limits, details] = await Promise.all([client.limits(), client.details()])
            const { ageDays, rangeDays: range } = dealHistoryLimits(limits)
            rangeDays = range
            const oldest = now - (ageDays ?? FALLBACK_IMPORT_DAYS) * DAY_MS + 60e3
            const created = details?.create_date ? new Date(details.create_date).getTime() : oldest
            historyFrom = Math.max(oldest, created)
        }

        const from = first ? historyFrom : cursor.until - OVERLAP_MS
        const seen = new Set(first ? [] : cursor.seen.map(row => row.id))
        const items = (await fetchDeals(client, from, now, { rangeDays }))
            .filter(item => item?.deal?.deal_id && !seen.has(item.deal.deal_id))

        const trips = hydrateTrips(first ? {} : cursor.trips)
        const trades = applyDeals(trips, items)
        const mismatches = dropVanished(trips, snapshot, now)
        const rebuilt = first ? rebuildDailyBalances(balance, items, historyFrom, now) : null

        const stillOverlapping = [
            ...(first ? [] : cursor.seen),
            ...items.map(item => ({ id: item.deal.deal_id, time: new Date(item.event_time ?? item.deal.create_time).getTime() })),
        ].filter(row => row.time >= now - OVERLAP_MS)

        return {
            currency,
            balance,
            floating,
            positions: mapPositions(snapshot, currency),
            trades,
            cash: cashFrom(items),
            history: rebuilt?.days ?? null,
            opening: rebuilt ? { balance: rebuilt.opening, date: new Date(historyFrom) } : null,
            mismatches,
            cursor: {
                version: 1,
                accessPoint: client.accessPoint(),
                historyFrom,
                rangeDays,
                until: now,
                seen: stillOverlapping,
                trips: dehydrateTrips(trips),
            },
        }
    },
}

export { ExnessError }
