import crypto from 'node:crypto'
import jwt from 'jsonwebtoken'
import prisma from '../config/db.js'
import { HttpError } from '../middleware/error.middleware.js'
import { KeyRejectedError } from '../services/sync/binance.adapter.js'
import { appConfig, authorizeUrl, exchangeCode } from '../services/sync/ctrader.client.js'
import { ctraderAdapter } from '../services/sync/ctrader.adapter.js'
import { describeFailure, syncInBackground } from '../services/sync/sync.service.js'
import { encryptCredentials, decryptCredentials, isEncryptionConfigured } from '../utils/secrets.js'
import { ctraderExchangeSchema } from '../validators/account.schema.js'
import { ctraderAccountIds, findWritableAccount } from './account.controller.js'

// Connecting cTrader with OAuth (D-74):
//   1. GET  /accounts/ctrader/authorize  -> cTrader's sign-in URL, with a signed `state`
//   2. the user approves view-only access on cTrader's site and returns to
//      /connect/ctrader?code=…&state=… in the app
//   3. POST /accounts/ctrader/exchange   -> the app posts the code (it lasts a minute);
//      the server swaps it for tokens, stores them once as a BrokerConnection, and
//      returns the live accounts the approval covers
//   4. POST /accounts (provider CTRADER) adds the account the user picked
// For an account that needs reconnecting, step 1 carries its id and step 3 re-links it.

const STATE_TTL = '15m'
const STATE_PURPOSE = 'ctrader-connect'

// The state ties the redirect to the user who started it (CSRF protection): a code
// arriving with someone else's state, or none, is refused.
const signState = (userId, accountId) =>
    jwt.sign({ sub: userId, purpose: STATE_PURPOSE, account: accountId ?? null, nonce: crypto.randomBytes(8).toString('hex') }, process.env.JWT_SECRET, { expiresIn: STATE_TTL })

function readState(state, userId){
    let payload
    try {
        payload = jwt.verify(state, process.env.JWT_SECRET)
    } catch {
        throw new HttpError(400, 'This cTrader login has expired. Start again from Add account.')
    }
    if(payload.purpose !== STATE_PURPOSE || payload.sub !== userId) throw new HttpError(400, "This cTrader login wasn't started from your account. Start again from Add account.")
    return payload
}

function requireSetup(){
    if(!appConfig().configured) throw new HttpError(503, "cTrader isn't set up on this server yet. It's waiting for the app's approval by Spotware.")
    if(!isEncryptionConfigured()) throw new HttpError(503, "Broker connections aren't set up on this server yet (ENCRYPTION_KEY is missing).")
}

// GET /accounts/ctrader/status: whether the wizard can offer cTrader yet.
export function ctraderStatus(req, res){
    res.status(200).json({ configured: appConfig().configured })
}

// GET /accounts/ctrader/authorize?account=<id>  (account: reconnect that one)
export async function ctraderAuthorize(req, res){
    requireSetup()
    const accountId = typeof req.query.account === 'string' ? req.query.account : null
    if(accountId){
        const account = await findWritableAccount(req.userId, accountId)
        if(account.provider !== 'CTRADER') throw new HttpError(400, "This account doesn't connect through cTrader.")
    }
    res.status(200).json({ url: authorizeUrl(appConfig(), signState(req.userId, accountId)) })
}

// Approvals that no account ended up using (the user stopped at the picker) are
// removed after an hour, so tokens don't linger.
async function removeUnusedConnections(userId){
    await prisma.brokerConnection.deleteMany({
        where: { userId, accounts: { none: {} }, createdAt: { lt: new Date(Date.now() - 3600e3) } },
    })
}

// POST /accounts/ctrader/exchange { code, state }
export async function ctraderExchange(req, res){
    requireSetup()
    const { code, state } = ctraderExchangeSchema.parse(req.body)
    const { account: reconnectId } = readState(state, req.userId)

    let tokens, accounts
    try {
        tokens = await exchangeCode(appConfig(), code)
        accounts = await ctraderAdapter.listAccounts(tokens)
    } catch (err) {
        if(err instanceof KeyRejectedError) throw new HttpError(400, err.message)
        if(err.kind === 'AUTH') throw new HttpError(400, 'cTrader refused the login (the code may have expired: it lasts a minute). Try again.')
        throw new HttpError(502, describeFailure(err, 'CTRADER').message)
    }

    await removeUnusedConnections(req.userId)
    const id = crypto.randomUUID()
    await prisma.brokerConnection.create({
        data: { id, userId: req.userId, provider: 'CTRADER', credentialsEncrypted: encryptCredentials(tokens, id) },
    })

    if(reconnectId){
        const account = await findWritableAccount(req.userId, reconnectId)
        const own = decryptCredentials(account.credentialsEncrypted, account.id)
        if(!accounts.some(a => a.ctidTraderAccountId === String(own.ctidTraderAccountId))){
            throw new HttpError(400, `This cTrader login doesn't include account #${own.traderLogin ?? own.ctidTraderAccountId}. Log in with the cTrader ID that holds it.`)
        }
        await prisma.account.update({ where: { id: account.id }, data: { connectionId: id, syncStatus: null, lastError: null } })
        syncInBackground(account.id)
        return res.status(200).json({ reconnected: account.id })
    }

    const added = await ctraderAccountIds(req.userId)
    res.status(200).json({
        connectionId: id,
        accounts: accounts.map(a => ({ ...a, added: added.has(a.ctidTraderAccountId) })),
    })
}
