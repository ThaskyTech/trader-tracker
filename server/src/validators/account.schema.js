import { z } from 'zod'
import { CURRENCIES } from '../utils/currency.js'
import { CATEGORIES, CREATABLE_PROVIDERS, PROVIDERS, STYLES } from '../utils/accounts.js'
import { isValidTimeZone, DEFAULT_TIME_ZONE } from '../utils/time.js'

// Same limit as trades: Decimal(20, 8) holds at most 12 digits before the point.
const MAX_AMOUNT = 1e12

const timestamp = z.iso.datetime({ offset: true }).transform(value => new Date(value))

// Last 4 digits only (D-47): enough to tell two accounts apart, without storing the full number.
const accountNumber = z.string().regex(/^\d{4}$/, 'Exactly 4 digits.')

const style = z.enum(STYLES)
const category = z.enum(CATEGORIES)

// A Binance API key and secret: 64 letters and digits each today; a little leeway in
// case Binance changes the length. Checked again by Binance itself when verifying.
const apiKeyPart = z.string().trim().min(20).max(128).regex(/^[A-Za-z0-9]+$/, 'Letters and digits only. Copy it again from Binance.')
export const binanceCredentialsSchema = z.object({ apiKey: apiKeyPart, apiSecret: apiKeyPart })

// An Exness Trader API key (D-73): its ID, its private key (128 hex characters, or a
// PEM if the user made their own key pair), the Gateway address shown in Key
// Management, and the account number it should read. Exness checks them when verifying.
export const exnessCredentialsSchema = z.object({
    apiKey: z.string().trim().min(8).max(200).regex(/^exnsk-[A-Za-z0-9_.-]+$/, 'The key ID starts with "exnsk-". Copy it again from Exness.'),
    privateKey: z.string().trim().max(1000).refine(
        value => /^[0-9a-fA-F]{128}$/.test(value) || value.startsWith('-----BEGIN PRIVATE KEY-----'),
        'The private key should be 128 letters and digits (0-9, a-f). Copy it again from Exness.',
    ),
    gateway: z.string().trim().min(4).max(200).refine(value => {
        try { return new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`).hostname.includes('.') } catch { return false }
    }, 'Paste the Gateway address from Key Management (for example https://…exness.com).'),
    // Exness shows it as "#10041234"; the # and spaces are dropped.
    accountId: z.string().transform(value => value.replace(/[#\s]/g, '')).pipe(
        z.string().regex(/^[1-9][0-9]{0,19}$/, 'The account number as Exness shows it on the account (#1004…), digits only.'),
    ),
})

const CREDENTIAL_SCHEMAS = { BINANCE: binanceCredentialsSchema, EXNESS: exnessCredentialsSchema }

// cTrader (D-74): no key is typed. After the OAuth redirect the user picks one of the
// approval's live accounts; the server checks the connection is theirs and covers it.
export const ctraderCredentialsSchema = z.object({
    connectionId: z.uuid(),
    ctidTraderAccountId: z.string().regex(/^\d{1,20}$/),
    traderLogin: z.string().regex(/^\d{1,20}$/).nullable().optional(),
})

// POST /accounts/ctrader/exchange: what cTrader put on the redirect.
export const ctraderExchangeSchema = z.object({
    code: z.string().trim().min(1).max(2000),
    state: z.string().trim().min(1).max(2000),
})
export const credentialsSchemaFor = provider => CREDENTIAL_SCHEMAS[provider] ?? null

const provider = z.enum(PROVIDERS).refine(p => CREATABLE_PROVIDERS.includes(p), {
    message: "Syncing this type of account isn't available yet. Add it as MT5 or Other (manual) for now.",
})

// Manual and MT5 accounts: the user names the broker and gives today's balance (D-19).
const manualAccountSchema = z.object({
    provider: z.enum(['MT5', 'MANUAL']),
    broker: z.string().trim().min(1).max(50),
    style,
    category,
    currency: z.enum(CURRENCIES),
    accountNumber: accountNumber.nullable().optional(),
    // D-19: what the broker shows today, in the account's currency. Trades closed and
    // cash moved from now on are added to it.
    openingBalance: z.number().min(0).lt(MAX_AMOUNT).default(0),
})

// Binance Futures (D-12): the broker, currency and balance come from Binance itself
// (USDT counts as USD, D-26), so only the style, category and key are asked for.
const binanceAccountSchema = z.object({
    provider: z.literal('BINANCE'),
    style,
    category: category.default('CRYPTO'),
    accountNumber: accountNumber.nullable().optional(),
    credentials: binanceCredentialsSchema,
}).transform(data => ({ ...data, broker: 'Binance', currency: 'USD', openingBalance: 0 }))

// Exness (D-73): the broker is Exness, and the currency comes from Exness while the key
// is verified (the placeholder here is replaced). The last 4 digits of the account
// number are kept for the title rule (D-47).
const exnessAccountSchema = z.object({
    provider: z.literal('EXNESS'),
    style,
    category: category.default('FOREX'),
    credentials: exnessCredentialsSchema,
}).transform(data => ({ ...data, broker: 'Exness', currency: 'USD', openingBalance: 0, accountNumber: data.credentials.accountId.slice(-4) }))

// cTrader (D-74): the broker is the one cTrader names for the account (Pepperstone,
// IC Markets…); the currency comes from cTrader while verifying (placeholder here).
const ctraderAccountSchema = z.object({
    provider: z.literal('CTRADER'),
    broker: z.string().trim().min(1).max(50),
    style,
    category: category.default('FOREX'),
    credentials: ctraderCredentialsSchema,
}).transform(data => ({ ...data, currency: 'USD', openingBalance: 0, accountNumber: data.credentials.traderLogin?.slice(-4) ?? null }))

const SCHEMAS_BY_PROVIDER = { BINANCE: binanceAccountSchema, EXNESS: exnessAccountSchema, CTRADER: ctraderAccountSchema }

// POST /accounts. Fields a user may set; anything else (userId, sync status,
// encrypted credentials, archivedAt, opening rate or USD value) is stripped.
// The provider is checked first so an unsupported one gets a clear message.
export const createAccountSchema = z.object({ provider }).loose().transform((data, ctx) => {
    const result = (SCHEMAS_BY_PROVIDER[data.provider] ?? manualAccountSchema).safeParse(data)
    if(!result.success){
        for(const issue of result.error.issues) ctx.addIssue({ code: 'custom', message: issue.message, path: issue.path })
        return z.NEVER
    }
    return result.data
})

// PATCH /accounts/:id. Broker and currency can't change: trades and cash movements
// were recorded against them. Style can be set but not cleared (D-47).
export const updateAccountSchema = z.object({
    style,
    category,
    // null or '' clears it.
    accountNumber: z.union([accountNumber, z.literal('').transform(() => null), z.null()]),
}).partial().refine(data => Object.keys(data).length > 0, { message: 'Provide at least one field to update.' })

// POST /accounts/:id/cash. The amount is always positive; the type says which way it went.
// Adjustments aren't accepted here: they're made through balance-correction, which
// works out the difference itself.
export const cashMovementSchema = z.object({
    type: z.enum(['DEPOSIT', 'WITHDRAWAL']),
    amount: z.number().positive().lt(MAX_AMOUNT),
    currency: z.enum(CURRENCIES),
    occurredAt: timestamp,
    note: z.string().trim().max(120).nullable().optional(),
})

// POST /accounts/:id/balance-correction: the balance the broker shows, in the account's currency.
export const balanceCorrectionSchema = z.object({
    balance: z.number().min(0).lt(MAX_AMOUNT),
})

const tz = z.string()
    .refine(isValidTimeZone, { message: 'Unknown timezone. Use an IANA name such as Africa/Johannesburg.' })
    .default(DEFAULT_TIME_ZONE)

// GET /accounts and /accounts/:id: tz decides which days count as "this month" on the card.
export const accountQuerySchema = z.object({ tz })

// GET /accounts/:id/equity?days=90
export const equityQuerySchema = z.object({
    tz,
    days: z.coerce.number().int().min(7).max(366).default(90),
})
