import { useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { PrimaryButton } from '../components/accounts/ui'
import { useAccounts } from '../context/AccountsContext'
import { accountApi } from '../api/client'

// Where cTrader sends the user back after they approve view-only access (D-74):
// /connect/ctrader?code=…&state=…  The code lasts a minute, so it's posted at once.
// Then either:
//   - adding: pick which live account this card is for, and carry on in the wizard
//   - reconnecting an account: back to that account
export default function ConnectCTrader() {
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const { refresh } = useAccounts()
  const [result, setResult] = useState(null)
  const [exchangeError, setExchangeError] = useState(null)
  const code = params.get('code')
  const state = params.get('state')
  // cTrader sends ?error=… when the user declines on its page.
  const linkError = code && state ? null
    : params.get('error') ? 'The cTrader login was cancelled. Nothing was connected.'
    : 'This page needs the link cTrader sends you back with. Start again from Add account.'
  const error = linkError ?? exchangeError
  const [picked, setPicked] = useState(null)
  // The code works once: React's development double-run mustn't post it twice.
  const started = useRef(false)

  useEffect(() => {
    if (started.current || !code || !state) return
    started.current = true
    accountApi.ctraderExchange(code, state)
      .then(async data => {
        if (data.reconnected) {
          await refresh()
          navigate(`/accounts/${data.reconnected}`, { replace: true })
          return
        }
        setResult(data)
        const first = data.accounts.find(a => !a.added)
        setPicked(first?.ctidTraderAccountId ?? null)
      })
      .catch(err => setExchangeError(err.message))
  }, [code, state, navigate, refresh])

  const choose = () => {
    const account = result.accounts.find(a => a.ctidTraderAccountId === picked)
    navigate('/accounts/new', {
      replace: true,
      state: { ctrader: { connectionId: result.connectionId, ctidTraderAccountId: account.ctidTraderAccountId, traderLogin: account.traderLogin, broker: account.broker } },
    })
  }

  return (
    <div style={{ padding: '1rem' }}>
      <div style={{ color: '#fff', fontSize: '17px', fontWeight: 500, marginBottom: '16px' }}>Connect cTrader</div>

      {error && (
        <>
          <div role="alert" style={{ color: '#ef4444', fontSize: '13px', padding: '12px', borderRadius: '10px', border: '1px solid #ef444444', backgroundColor: '#ef444411', lineHeight: 1.5, marginBottom: '14px' }}>
            {error}
          </div>
          <PrimaryButton onClick={() => navigate('/accounts', { replace: true })}>BACK TO WALLET</PrimaryButton>
        </>
      )}

      {!error && !result && <div style={{ color: '#9ca3af', fontSize: '13px' }}>Checking your cTrader login…</div>}

      {result && (
        result.accounts.length === 0 ? (
          <>
            <div style={{ color: '#9ca3af', fontSize: '13px', lineHeight: 1.5, marginBottom: '14px' }}>
              This cTrader login has no live accounts. Demo accounts aren't added, because they aren't real money.
            </div>
            <PrimaryButton onClick={() => navigate('/accounts', { replace: true })}>BACK TO WALLET</PrimaryButton>
          </>
        ) : (
          <>
            <div style={{ color: '#777', fontSize: '12px', marginBottom: '10px' }}>Which account is this card for?</div>
            <div role="radiogroup" style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: '14px' }}>
              {result.accounts.map(a => {
                const active = picked === a.ctidTraderAccountId
                return (
                  <button
                    key={a.ctidTraderAccountId}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    disabled={a.added}
                    onClick={() => setPicked(a.ctidTraderAccountId)}
                    style={{
                      textAlign: 'left', padding: '12px 14px', borderRadius: '10px', fontFamily: 'monospace',
                      cursor: a.added ? 'default' : 'pointer', opacity: a.added ? 0.45 : 1,
                      backgroundColor: active ? '#16a34a1a' : '#141414',
                      border: `1px solid ${active ? '#16a34a88' : '#222'}`, color: '#e5e7eb',
                    }}
                  >
                    <div style={{ fontSize: '13px' }}>{a.broker}{a.traderLogin ? ` #${a.traderLogin}` : ''}</div>
                    {a.added && <div style={{ color: '#666', fontSize: '11px', marginTop: '3px' }}>Already in your wallet</div>}
                  </button>
                )
              })}
            </div>
            {result.accounts.filter(a => !a.added).length > 1 && (
              <div style={{ color: '#555', fontSize: '11px', marginBottom: '14px' }}>Want more than one? Add the others as their own cards afterwards.</div>
            )}
            <PrimaryButton disabled={!picked} onClick={choose}>CONTINUE</PrimaryButton>
          </>
        )
      )}
    </div>
  )
}
