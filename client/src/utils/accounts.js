// Account definitions shared by the Accounts screens (D-16, D-17).

// Each account belongs to exactly one category (D-17). The colour tints its card and chart.
export const CATEGORIES = {
  CRYPTO: { label: 'Crypto', color: '#f59e0b' },
  FOREX: { label: 'Forex', color: '#38bdf8' },
  STOCKS: { label: 'Stocks', color: '#a78bfa' },
}
export const CATEGORY_KEYS = Object.keys(CATEGORIES)

// How an account is traded (D-47). Picked from a list, never typed, so accounts can
// be grouped and compared by style later (e.g. bots against swing accounts).
export const STYLES = {
  BOT: { label: 'Bot' },
  SCALPING: { label: 'Scalping' },
  DAY: { label: 'Day trading' },
  SWING: { label: 'Swing' },
  LONG_TERM: { label: 'Long-term' },
}
export const STYLE_KEYS = Object.keys(STYLES)

const sameSlot = (a, b) => a.broker.trim().toLowerCase() === b.broker.trim().toLowerCase() && a.style === b.style

// True if another account has the same broker and style, so the title alone can't
// tell them apart and the account number has to.
export const hasTitleClash = (account, accounts) => accounts.some(a => a.id !== account.id && sameSlot(a, account))

// The card title is built, not typed: "Exness · Bot". When two accounts share broker
// and style, the last 4 digits of the account number are added to those two only:
// "Exness · Swing #5512".
// Validation for adding or editing: two accounts with the same broker and style must
// both be told apart by account number. Returns an error message, or null if fine.
export function titleClashError(candidate, accounts){
  const clashes = accounts.filter(a => a.id !== candidate.id && sameSlot(a, candidate))
  if(clashes.length === 0) return null
  const label = `${candidate.broker} · ${STYLES[candidate.style]?.label}`
  if(!candidate.accountNumber) return `You already have a ${label} account. Add the last 4 digits of this one's account number to tell them apart.`
  if(clashes.some(a => a.accountNumber === candidate.accountNumber)) return `Your other ${label} account also ends in ${candidate.accountNumber}.`
  return null
}

// An account the 6b migration created has no style until the owner sets one (D-47
// exception): its title is just the broker, which can't clash because the migration
// made one account per broker.
export function accountTitle(account, accounts = []){
  const style = STYLES[account.style]?.label
  const base = style ? `${account.broker} · ${style}` : account.broker
  return hasTitleClash(account, accounts) && account.accountNumber ? `${base} #${account.accountNumber}` : base
}

// The connection types the app supports (D-12, D-16). Users pick from this list;
// a new API type needs its own adapter in code, so it can't be added from the UI.
//   sync: 'auto'   -> the server pulls balance, positions, trades and cash movements
//   sync: 'manual' -> the user logs trades and cash movements; balance is calculated (D-19)
// What can be added (matches the server). cTrader also needs the server's Open API app:
// the wizard asks /accounts/ctrader/status and shows it as coming soon until then (D-74).
// IBKR needs its adapter first (D-72).
export const CREATABLE_PROVIDERS = ['BINANCE', 'EXNESS', 'CTRADER', 'MT5', 'MANUAL']

export const PROVIDERS = {
  // platform: short name shown on the card's second line. null where the platform IS
  // the broker (Binance, IBKR), so the card doesn't repeat the title.
  BINANCE: {
    label: 'Binance Futures',
    platform: null,
    broker: 'Binance',
    defaultCategory: 'CRYPTO',
    sync: 'auto',
    method: 'Read-only API key',
    freshness: 'Every ~10 min',
    // Futures only (D-12): the owner doesn't use spot.
    blurb: 'USDⓈ-M Futures: balance, open positions, closed trades and transfers. Connecting imports the last 3 months (D-62).',
    // Shown when adding the key and when replacing it.
    keySteps: [
      'On Binance: Account → API Management → Create API → System generated.',
      'Leave only "Enable Reading" ticked. The app checks this and refuses keys that can trade, transfer or withdraw (D-15).',
      "Leave the IP restriction off: the server has no fixed address, and a read-only key can't move money.",
    ],
    // What the key step asks for, when adding and when replacing the key.
    keyFields: [
      { key: 'apiKey', label: 'API KEY' },
      { key: 'apiSecret', label: 'SECRET KEY', secret: true },
    ],
    // Shown while the first import runs.
    importNote: 'Importing the last 3 months of trades and transfers',
  },
  // Accounts on the Exness platform itself, through the Exness Trader API (D-73).
  // MT4/MT5 accounts at Exness can't have API keys: they're added as MT5 below.
  EXNESS: {
    label: 'Exness',
    platform: null,
    broker: 'Exness',
    defaultCategory: 'FOREX',
    sync: 'auto',
    method: 'Read-only API key',
    freshness: 'Every ~10 min',
    blurb: 'Accounts on the Exness platform (not MT4/MT5): balance, open positions, closed trades, deposits and withdrawals.',
    keySteps: [
      'In your Exness Personal Area: API → Key Management → New API key.',
      'Scopes: tick Trading → Read-only and select this account. Leave Partnership and Transfers unticked. Exness has no way for the app to check this, so it relies on you (D-73).',
      'Leave allowed IPs empty (the server has no fixed address) and pick the latest expiry date. When the key expires, the account asks for a new one.',
      'Copy the key ID (exnsk-…), the private key, and the Gateway address from the DNS widget.',
    ],
    keyFields: [
      { key: 'apiKey', label: 'KEY ID', placeholder: 'exnsk-…' },
      { key: 'privateKey', label: 'PRIVATE KEY', secret: true },
      { key: 'gateway', label: 'GATEWAY ADDRESS', placeholder: 'https://…' },
      // Exness shows it with a # in front ("#1004…"); the # can be pasted along with it.
      { key: 'accountId', label: 'ACCOUNT NUMBER', numeric: true, placeholder: '#1004…',
        hint: 'The number Exness shows on the account itself in your Personal Area, starting with #. Not the key ID or the account name.' },
    ],
    importNote: 'Importing the history Exness still holds',
  },
  CTRADER: {
    label: 'cTrader',
    platform: 'cTrader',
    broker: null, // Many brokers run cTrader (Pepperstone, IC Markets...), so the user names it.
    brokerSuggestions: ['Pepperstone', 'IC Markets', 'FxPro'],
    defaultCategory: 'FOREX',
    sync: 'auto',
    method: 'Log in with cTrader',
    freshness: 'Every ~10 min',
    blurb: 'Pepperstone, IC Markets and other cTrader brokers: balance, open positions, closed trades, deposits and withdrawals.',
    importNote: 'Importing your cTrader history',
    // No key to paste: the account reconnects by logging in with cTrader again (D-74).
    reconnectLabel: 'LOG IN WITH cTRADER',
  },
  IBKR: {
    label: 'Interactive Brokers',
    platform: null,
    // Short form on the card: "Interactive Brokers · Long-term" gets cut off next to the equity.
    broker: 'IBKR',
    defaultCategory: 'STOCKS',
    sync: 'auto',
    method: 'Flex Web Service token',
    freshness: 'Once a day',
    blurb: 'Holdings, trades and cash transactions for long-term investing.',
  },
  MT5: {
    label: 'MetaTrader 5',
    platform: 'MT5',
    broker: null,
    brokerSuggestions: ['Exness', 'FP Markets', 'IC Markets'],
    defaultCategory: 'FOREX',
    sync: 'manual',
    method: 'Manual for now',
    freshness: 'When you log trades',
    blurb: 'Automatic once the VPS reporter is live (D-13).',
  },
  MANUAL: {
    label: 'Other (manual)',
    platform: null,
    broker: null,
    brokerSuggestions: [],
    defaultCategory: 'FOREX',
    sync: 'manual',
    method: 'Manual',
    freshness: 'When you log trades',
    blurb: 'Any broker or platform. You log trades and cash movements.',
  },
}
export const PROVIDER_KEYS = Object.keys(PROVIDERS)

// Wallet card geometry (D-46). PEEK is the strip of each card visible in the stack.
export const CARD_HEIGHT = 200
export const CARD_PEEK = 64

export const isAutoSync = account => PROVIDERS[account.provider]?.sync === 'auto'

// How long before an automatic account's figures count as stale (D-14). IBKR only
// syncs daily, so it gets a longer allowance than the ~10 minute brokers.
const STALE_AFTER_MS = { BINANCE: 30 * 60e3, EXNESS: 30 * 60e3, CTRADER: 30 * 60e3, IBKR: 36 * 3600e3 }

// One status per account, so the card, list and detail page all agree.
//   SYNCING (the server is syncing it right now, e.g. the first import) | OK | STALE |
//   ERROR | MANUAL | RECONNECT (key rejected, or restored from the archive with it wiped)
export function syncState(account, now = Date.now()){
  if(account.syncing) return 'SYNCING'
  if(account.syncStatus === 'ERROR') return 'ERROR'
  if(account.syncStatus === 'RECONNECT') return 'RECONNECT'
  if(!isAutoSync(account)) return 'MANUAL'
  const limit = STALE_AFTER_MS[account.provider] ?? 30 * 60e3
  if(!account.lastSyncedAt || now - new Date(account.lastSyncedAt).getTime() > limit) return 'STALE'
  return 'OK'
}

export const SYNC_STATE_STYLE = {
  SYNCING: { label: 'SYNCING', color: '#9ca3af' },
  OK: { label: 'SYNCED', color: '#22c55e' },
  STALE: { label: 'STALE', color: '#f59e0b' },
  ERROR: { label: 'ERROR', color: '#ef4444' },
  RECONNECT: { label: 'RECONNECT', color: '#ef4444' },
  MANUAL: { label: 'MANUAL', color: '#9ca3af' },
}

// The card's second line: platform + how far the figures can be trusted (D-14, D-47).
//   "MT5 · manual", "cTrader · synced 6 min ago", "Synced 4 min ago" (Binance: platform = broker)
// The colour only adds urgency on top of words that already say what's wrong.
export function freshnessLine(account, now = Date.now()){
  const state = syncState(account, now)
  const ago = timeAgo(account.lastSyncedAt, now)
  const text = {
    // The first sync imports months of history, so it says so.
    SYNCING: account.lastSyncedAt ? 'syncing…' : 'importing…',
    OK: `synced ${ago}`,
    STALE: `last synced ${ago}`,
    ERROR: 'sync failed',
    RECONNECT: 'reconnect needed',
    MANUAL: 'manual',
  }[state]
  const platform = PROVIDERS[account.provider]?.platform
  // Capitalise only the status word when it starts the line; platform names keep
  // their own spelling ("cTrader", not "CTrader").
  const line = platform ? `${platform} · ${text}` : text.charAt(0).toUpperCase() + text.slice(1)
  const color = state === 'ERROR' || state === 'RECONNECT' ? '#ef4444' : state === 'STALE' ? '#f59e0b' : '#9ca3af'
  return { text: line, color, state }
}

// '4 min ago', '3 h ago', '2 d ago'
export function timeAgo(iso, now = Date.now()){
  if(!iso) return 'never'
  const seconds = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000))
  if(seconds < 60) return 'just now'
  const minutes = Math.round(seconds / 60)
  if(minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if(hours < 48) return `${hours} h ago`
  return `${Math.round(hours / 24)} d ago`
}
