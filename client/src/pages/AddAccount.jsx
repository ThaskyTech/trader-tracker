import { useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { Field, PrimaryButton, StylePicker } from '../components/accounts/ui'
import { inputStyle } from '../components/accounts/styles'
import WalletCard from '../components/accounts/WalletCard'
import { CATEGORIES, CATEGORY_KEYS, CREATABLE_PROVIDERS, PROVIDERS, PROVIDER_KEYS, accountTitle, titleClashError } from '../utils/accounts'
import { CURRENCIES } from '../utils/currency'
import { parseAmount } from '../utils/tradeForm'
import { useAccounts } from '../context/AccountsContext'
import { accountApi } from '../api/client'
import { startCTraderLogin } from '../utils/ctrader'

// Add-account wizard (D-16): type -> connect (automatic types only) -> details -> verify -> done.
// Binance, Exness, MT5 and manual accounts can be created; cTrader once the server has
// its Open API app (D-74). IBKR shows as coming soon until its adapter exists (D-72).
// cTrader leaves the app to log in, and comes back through /connect/ctrader, which
// returns here with the picked account in the location state, at the details step.
export default function AddAccount() {
  const navigate = useNavigate()
  const { state: returned } = useLocation()
  const [step, setStep] = useState(returned?.ctrader ? 'details' : 'type')
  const [provider, setProvider] = useState(returned?.ctrader ? 'CTRADER' : null)
  const [credentials, setCredentials] = useState(returned?.ctrader ?? null)
  const [details, setDetails] = useState(null)
  const [result, setResult] = useState(null)

  const auto = provider && PROVIDERS[provider].sync === 'auto'
  const steps = auto ? ['type', 'connect', 'details', 'verify'] : ['type', 'details', 'verify']
  const stepNumber = Math.min(steps.indexOf(step) + 1, steps.length)

  const back = () => {
    if (step === 'type' || step === 'done') return navigate(-1)
    if (step === 'verify') return // can't step back mid-verification
    setStep(steps[steps.indexOf(step) - 1])
  }

  const titles = {
    type: 'Add Account',
    connect: `Connect ${provider ? PROVIDERS[provider].label : ''}`,
    details: 'Account Details',
    verify: auto ? 'Verifying' : 'Creating',
    done: 'Account Added',
  }

  return (
    <div style={{ paddingBottom: '1.5rem' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '1rem 1rem 0' }}>
        <button type="button" onClick={back} aria-label="Back" style={{ background: 'none', border: 'none', color: '#22c55e', fontSize: '20px', cursor: 'pointer', padding: 0, lineHeight: 1 }}>←</button>
        <span style={{ color: '#fff', fontSize: '17px', fontWeight: 500 }}>{titles[step]}</span>
        {step !== 'done' && (
          <span style={{ marginLeft: 'auto', color: '#555', fontSize: '10px', letterSpacing: '1px' }}>
            STEP {stepNumber} OF {provider ? steps.length : '…'}
          </span>
        )}
      </div>

      {step !== 'done' && (
        <div aria-hidden style={{ display: 'flex', gap: '4px', padding: '10px 1rem 0' }}>
          {steps.map((s, i) => (
            <div key={s} style={{ flex: 1, height: '3px', borderRadius: '2px', backgroundColor: i < stepNumber ? '#22c55e' : '#222' }} />
          ))}
        </div>
      )}

      <div style={{ padding: '1rem' }}>
        {step === 'type' && (
          <TypeStep onPick={key => { setProvider(key); setCredentials(null); setDetails(null); setStep(PROVIDERS[key].sync === 'auto' ? 'connect' : 'details') }} />
        )}
        {step === 'connect' && (
          <ConnectStep provider={provider} initial={credentials} onNext={c => { setCredentials(c); setStep('details') }} />
        )}
        {step === 'details' && (
          <DetailsStep provider={provider} credentials={credentials} initial={details} onNext={d => { setDetails(d); setStep('verify') }} />
        )}
        {step === 'verify' && (
          <VerifyStep
            details={details}
            onDone={r => { setResult(r); setStep('done') }}
            onFail={backTo => setStep(backTo)}
          />
        )}
        {step === 'done' && result && <DoneStep result={result} />}
      </div>
    </div>
  )
}

// --- Step 1: pick the connection type ---

function TypeStep({ onPick }) {
  // cTrader needs the server's Open API app (approved by Spotware) before it can work.
  const [ctraderReady, setCTraderReady] = useState(false)
  useEffect(() => {
    let cancelled = false
    accountApi.ctraderStatus().then(({ configured }) => { if (!cancelled) setCTraderReady(configured) }).catch(() => {})
    return () => { cancelled = true }
  }, [])

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
      <div style={{ color: '#777', fontSize: '12px', lineHeight: 1.5, marginBottom: '4px' }}>
        Where is this account? Automatic types sync on their own. Manual types update from the trades and cash movements you log.
      </div>
      {PROVIDER_KEYS.map(key => {
        const p = PROVIDERS[key]
        const auto = p.sync === 'auto'
        // Shown but not selectable yet, so it's clear they're planned (roadmap 7-8).
        const available = CREATABLE_PROVIDERS.includes(key) && (key !== 'CTRADER' || ctraderReady)
        return (
          <button
            key={key}
            type="button"
            onClick={() => onPick(key)}
            disabled={!available}
            style={{
              textAlign: 'left', backgroundColor: '#141414', border: '1px solid #222', borderRadius: '12px',
              padding: '14px', cursor: available ? 'pointer' : 'default', fontFamily: 'monospace', color: '#e5e7eb',
              display: 'flex', alignItems: 'center', gap: '12px', opacity: available ? 1 : 0.45,
            }}
          >
            <span aria-hidden style={{
              width: '10px', alignSelf: 'stretch', borderRadius: '3px',
              backgroundColor: CATEGORIES[p.defaultCategory].color, opacity: 0.8, flexShrink: 0,
            }} />
            <span style={{ flex: 1, minWidth: 0 }}>
              <span style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
                <span style={{ fontSize: '14px', color: '#fff' }}>{p.label}</span>
                <span style={{
                  fontSize: '9px', letterSpacing: '1px', padding: '3px 7px', borderRadius: '4px', alignSelf: 'center',
                  color: auto ? '#22c55e' : '#9ca3af',
                  border: `1px solid ${auto ? '#16a34a55' : '#33333388'}`,
                }}>
                  {!available ? 'SOON' : auto ? 'AUTOMATIC' : 'MANUAL'}
                </span>
              </span>
              <span style={{ display: 'block', color: '#777', fontSize: '11px', marginTop: '5px', lineHeight: 1.4 }}>{p.blurb}</span>
              <span style={{ display: 'block', color: '#555', fontSize: '10px', marginTop: '5px' }}>{p.method} · {p.freshness}</span>
            </span>
          </button>
        )
      })}
    </div>
  )
}

// --- Step 2: credentials (automatic types) ---

function ConnectStep({ provider, initial, onNext }) {
  if (provider === 'CTRADER') return <CTraderConnect />

  const fields = PROVIDERS[provider].keyFields
    ?? [{ key: 'token', label: 'FLEX TOKEN', secret: true }, { key: 'queryId', label: 'QUERY ID', numeric: true }]
  const help = PROVIDERS[provider].keySteps ?? [
    'In IBKR Client Portal: Settings → Flex Web Service → generate a token.',
    'Reports → Flex Queries: create an Activity query with Trades, Open Positions and Cash Transactions, and copy its Query ID.',
    'The token is read-only and lasts up to a year. We remind you before it expires.',
  ]
  return <CredentialForm fields={fields} help={help} initial={initial} onNext={onNext} />
}

// Exness writes account numbers as "#10041234": a pasted # (and spaces) are dropped.
const cleanValue = (field, value) => field.numeric ? value.replace(/[#\s]/g, '') : value.trim()

function CredentialForm({ fields, help, initial, onNext }) {
  const [values, setValues] = useState(() => initial ?? Object.fromEntries(fields.map(f => [f.key, ''])))
  const [errors, setErrors] = useState({})

  const submit = e => {
    e.preventDefault()
    const found = {}
    for (const f of fields) {
      const v = cleanValue(f, values[f.key])
      if (!v) found[f.key] = 'Required.'
      else if (f.numeric && !/^\d+$/.test(v)) found[f.key] = 'Numbers only.'
      else if (!f.numeric && v.length < 12) found[f.key] = 'That looks too short.'
    }
    setErrors(found)
    if (Object.keys(found).length === 0) onNext(Object.fromEntries(fields.map(f => [f.key, cleanValue(f, values[f.key])])))
  }

  return (
    <form onSubmit={submit} noValidate>
      <HelpBox lines={help} />
      {fields.map(f => (
        <Field key={f.key} label={f.label} htmlFor={f.key} hint={f.hint} error={errors[f.key]}>
          <input
            id={f.key}
            type={f.secret ? 'password' : 'text'}
            inputMode={f.numeric ? 'numeric' : undefined}
            autoComplete="off" spellCheck={false} autoCapitalize="none"
            value={values[f.key]}
            placeholder={f.placeholder}
            onChange={e => setValues(v => ({ ...v, [f.key]: e.target.value }))}
            style={inputStyle(errors[f.key])}
          />
        </Field>
      ))}
      <div style={{ color: '#555', fontSize: '11px', lineHeight: 1.5, marginBottom: '14px' }}>
        Stored encrypted on the server (AES-256-GCM, D-15) and never shown again, only a masked hint.
      </div>
      <PrimaryButton type="submit">CONTINUE</PrimaryButton>
    </form>
  )
}

// cTrader uses OAuth (D-74): the user logs in on cTrader's own site, approves view-only
// access, and returns through /connect/ctrader to pick the account.
function CTraderConnect() {
  const [leaving, setLeaving] = useState(false)
  const [error, setError] = useState(null)

  const login = () => {
    setLeaving(true)
    setError(null)
    startCTraderLogin().catch(err => { setError(err.message); setLeaving(false) })
  }

  return (
    <div>
      <HelpBox lines={[
        "You log in on cTrader's own site, so the app never sees your cTrader password.",
        'Approve "Access info on your accounts" only. The app refuses an approval that can trade (D-15).',
        'You come back here to pick which live account this card is for.',
      ]} />
      {error && <div role="alert" style={{ color: '#ef4444', fontSize: '12px', lineHeight: 1.5, marginBottom: '12px' }}>{error}</div>}
      <PrimaryButton onClick={login} disabled={leaving}>{leaving ? 'OPENING cTRADER LOGIN…' : 'LOG IN WITH cTRADER'}</PrimaryButton>
    </div>
  )
}

// What the server takes as a synced account's credentials. cTrader's broker name is a
// separate field, not part of them.
function syncedCredentials(provider, credentials) {
  if (provider !== 'CTRADER') return credentials
  const { connectionId, ctidTraderAccountId, traderLogin } = credentials
  return { connectionId, ctidTraderAccountId, traderLogin }
}

// --- Step 3: details ---

function DetailsStep({ provider, credentials, initial, onNext }) {
  const p = PROVIDERS[provider]
  const { accounts: loaded } = useAccounts()
  const accounts = loaded ?? []
  const presetBroker = p.broker ?? credentials?.broker ?? ''
  const lockCurrency = provider === 'BINANCE'
  // Exness and cTrader say which currency the account is in, and its number came with
  // the key or the login, so neither is asked again here (D-73, D-74).
  const fromExness = provider === 'EXNESS' || provider === 'CTRADER'

  const [form, setForm] = useState(() => initial?.form ?? {
    broker: presetBroker,
    style: null, // no default: how an account is traded is a conscious choice
    category: p.defaultCategory,
    currency: credentials?.currency ?? 'USD',
    accountNumber: (credentials?.traderLogin ?? credentials?.accountId)?.slice(-4) ?? '',
    openingBalance: '',
  })
  const [errors, setErrors] = useState({})
  const set = (key, value) => { setForm(f => ({ ...f, [key]: value })); setErrors(e => ({ ...e, [key]: undefined })) }

  const candidate = { id: null, broker: form.broker.trim(), style: form.style, accountNumber: form.accountNumber.trim() }
  const previewTitle = candidate.broker && form.style ? accountTitle(candidate, [...accounts, candidate]) : null

  const submit = e => {
    e.preventDefault()
    const found = {}
    const broker = candidate.broker
    if (!broker) found.broker = 'Required.'
    else if (broker.length > 50) found.broker = 'At most 50 characters.'
    if (!form.style) found.style = 'Pick how this account is traded.'
    if (candidate.accountNumber && !/^\d{4}$/.test(candidate.accountNumber)) found.accountNumber = 'Exactly 4 digits.'
    else if (broker && form.style) {
      const clash = titleClashError(candidate, accounts)
      if (clash) found.accountNumber = clash
    }
    // In the account's own currency; the server stores it with today's rate (D-22).
    let openingBalance = 0
    if (p.sync === 'manual') {
      const amount = parseAmount(form.openingBalance)
      if (amount === null) found.openingBalance = 'Enter the balance as it is today.'
      else if (amount < 0) found.openingBalance = "A balance can't be negative."
      else openingBalance = amount
    }
    setErrors(found)
    if (Object.keys(found).length > 0) return
    // A synced account's broker, currency and balance come from the broker itself.
    onNext({ form, draft: p.sync === 'auto'
      ? { provider, style: form.style, category: form.category, accountNumber: candidate.accountNumber || null, credentials: syncedCredentials(provider, credentials), ...(provider === 'CTRADER' ? { broker } : {}) }
      : {
        provider, broker, style: form.style, category: form.category, currency: form.currency,
        accountNumber: candidate.accountNumber || null, openingBalance,
      } })
  }

  return (
    <form onSubmit={submit} noValidate>
      <Field label="BROKER" htmlFor="broker" error={errors.broker}>
        <input
          id="broker" value={form.broker} onChange={e => set('broker', e.target.value)}
          readOnly={Boolean(p.broker) || fromExness} list="broker-suggestions" placeholder="Exness" autoComplete="off"
          style={{ ...inputStyle(errors.broker), opacity: p.broker || fromExness ? 0.6 : 1 }}
        />
        <datalist id="broker-suggestions">{(p.brokerSuggestions ?? []).map(b => <option key={b} value={b} />)}</datalist>
      </Field>

      <Field label="TRADING STYLE" error={errors.style}
        hint={previewTitle ? `Card title: ${previewTitle}` : 'How this account is traded. Together with the broker it becomes the card title (D-47).'}>
        <StylePicker value={form.style} onChange={v => { set('style', v); setErrors(e => ({ ...e, accountNumber: undefined })) }} />
      </Field>

      <Field label="CATEGORY" hint="Each account belongs to one niche (D-17). You can change it later.">
        <div role="radiogroup" style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '8px' }}>
          {CATEGORY_KEYS.map(key => {
            const c = CATEGORIES[key]
            const active = form.category === key
            return (
              <button
                key={key} type="button" role="radio" aria-checked={active} onClick={() => set('category', key)}
                style={{
                  padding: '12px 4px', borderRadius: '10px', cursor: 'pointer', fontFamily: 'monospace',
                  fontSize: '11px', letterSpacing: '1px',
                  backgroundColor: active ? `${c.color}22` : '#141414',
                  border: `1px solid ${active ? `${c.color}88` : '#2a2a2a'}`,
                  color: active ? '#e5e7eb' : '#666',
                }}
              >
                {c.label.toUpperCase()}
              </button>
            )
          })}
        </div>
      </Field>

      {!fromExness && (
        <Field label="ACCOUNT CURRENCY" htmlFor="currency"
          hint={lockCurrency ? 'Futures are USDT-margined, and USDT counts as USD (D-26).' : 'The currency your broker reports this account in.'}>
          <select id="currency" value={form.currency} disabled={lockCurrency} onChange={e => set('currency', e.target.value)}
            style={{ ...inputStyle(false), cursor: 'pointer', opacity: lockCurrency ? 0.6 : 1 }}>
            {CURRENCIES.map(c => <option key={c.code} value={c.code}>{c.code} {c.symbol}</option>)}
          </select>
        </Field>
      )}

      {fromExness ? (
        // Only a clash with another Exness account of the same style can go wrong here.
        errors.accountNumber && <div role="alert" style={{ color: '#ef4444', fontSize: '12px', lineHeight: 1.5, marginBottom: '14px' }}>{errors.accountNumber}</div>
      ) : (
        <Field label="ACCOUNT NUMBER · LAST 4 DIGITS" htmlFor="accountNumber" error={errors.accountNumber}
          hint={`Optional. Lets you match the card to your login, and is required if you have two ${candidate.broker || 'same-broker'} accounts with the same style.`}>
          <input id="accountNumber" value={form.accountNumber} onChange={e => set('accountNumber', e.target.value.replace(/\D/g, ''))}
            inputMode="numeric" maxLength={4} placeholder="1093" autoComplete="off" style={inputStyle(errors.accountNumber)} />
        </Field>
      )}

      {p.sync === 'manual' && (
        <Field label="BALANCE TODAY" htmlFor="openingBalance" error={errors.openingBalance}
          hint="From now on the balance updates itself from the trades and deposits/withdrawals you log (D-19). Trades you logged before today don't change it.">
          <input id="openingBalance" value={form.openingBalance} onChange={e => set('openingBalance', e.target.value)}
            inputMode="decimal" placeholder="2000.00" autoComplete="off" style={inputStyle(errors.openingBalance)} />
        </Field>
      )}

      {provider === 'MT5' && (
        <div style={{ color: '#555', fontSize: '11px', lineHeight: 1.5, marginBottom: '14px' }}>
          Once the VPS reporter is live, this account switches to automatic and reports its real balance and open positions (D-13).
        </div>
      )}

      <PrimaryButton type="submit">{p.sync === 'auto' ? 'CONNECT AND SYNC' : 'CREATE ACCOUNT'}</PrimaryButton>
    </form>
  )
}

// --- Step 4: create ---

// Saves the account. For a synced account the server first checks the key with the
// broker (D-67): a refused key goes back to the key step, anything else (e.g. a title
// clash found since the details step) back to the details, with the message.
function VerifyStep({ details, onDone, onFail }) {
  const { refresh } = useAccounts()
  const [error, setError] = useState(null)
  // React runs effects twice in development; this keeps it to one account.
  const started = useRef(false)

  useEffect(() => {
    if (started.current) return
    started.current = true
    accountApi.create(details.draft)
      .then(async ({ account }) => { await refresh(); onDone({ account }) })
      .catch(err => setError({ message: err.message, keyProblem: Boolean(err.details?.credentials) }))
  }, [details, onDone, refresh])

  if (error) {
    return (
      <div>
        <div role="alert" style={{ color: '#ef4444', fontSize: '13px', padding: '12px', borderRadius: '10px', border: '1px solid #ef444444', backgroundColor: '#ef444411', lineHeight: 1.5, marginBottom: '14px' }}>
          {error.message}
        </div>
        <PrimaryButton onClick={() => onFail(error.keyProblem ? 'connect' : 'details')}>
          {error.keyProblem ? 'BACK TO THE KEY' : 'BACK TO DETAILS'}
        </PrimaryButton>
      </div>
    )
  }

  return (
    <div style={{ color: '#9ca3af', fontSize: '13px', padding: '0.5rem 0' }}>
      {details.draft.credentials ? `Checking the key with ${PROVIDERS[details.draft.provider].broker}…` : 'Creating the account…'}
    </div>
  )
}

// --- Done ---

function DoneStep({ result }) {
  const navigate = useNavigate()
  const { titleOf, byId } = useAccounts()
  // The live copy, so a synced account's card fills in when its first import lands.
  const account = byId(result.account.id) ?? result.account
  const title = titleOf(account)
  const synced = PROVIDERS[account.provider].sync === 'auto'

  return (
    <div>
      <WalletCard account={account} title={title} figures={account.figures} />
      <div style={{ color: '#22c55e', fontSize: '13px', margin: '16px 0 4px' }}>✓ {title} is in your wallet</div>
      <div style={{ color: '#777', fontSize: '12px', lineHeight: 1.5, marginBottom: '18px' }}>
        {!synced
          ? 'Log trades and deposits/withdrawals against it, and its balance keeps itself up to date.'
          : account.syncing
            ? `${PROVIDERS[account.provider].importNote} from ${account.broker}. The card fills in when it's done, then it syncs every 10 minutes.`
            : `It syncs with ${account.broker} every 10 minutes.`}
      </div>
      <PrimaryButton onClick={() => navigate(`/accounts/${account.id}`, { replace: true })}>VIEW ACCOUNT</PrimaryButton>
      <button type="button" onClick={() => navigate('/accounts', { replace: true })}
        style={{ width: '100%', marginTop: '10px', background: 'none', border: '1px solid #2a2a2a', borderRadius: '10px', color: '#9ca3af', padding: '14px', fontSize: '12px', letterSpacing: '1px', cursor: 'pointer', fontFamily: 'monospace' }}>
        BACK TO WALLET
      </button>
    </div>
  )
}

function HelpBox({ lines }) {
  return (
    <ul style={{ margin: '0 0 16px', padding: '12px 12px 12px 28px', backgroundColor: '#141414', borderRadius: '10px', color: '#9ca3af', fontSize: '12px', lineHeight: 1.6 }}>
      {lines.map(line => <li key={line}>{line}</li>)}
    </ul>
  )
}
