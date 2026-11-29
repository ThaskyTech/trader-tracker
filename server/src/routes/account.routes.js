import { Router } from 'express'
import { requireAuth, requireVerified } from '../middleware/auth.middleware.js'
import {
    listAccounts, getAccount, createAccount, updateAccount, archiveAccount, restoreAccount,
    deleteAccount, listCash, addCash, correctBalance, getEquity,
    replaceCredentials, syncNow, listPositions,
} from '../controllers/account.controller.js'
import { ctraderAuthorize, ctraderExchange, ctraderStatus } from '../controllers/ctrader.controller.js'

const router = Router()

// Signed in with a verified email (D-70).
router.use(requireAuth, requireVerified)
router.get('/', listAccounts)
// cTrader's OAuth steps (D-74). Before '/:id' so "ctrader" isn't read as an account id.
router.get('/ctrader/status', ctraderStatus)
router.get('/ctrader/authorize', ctraderAuthorize)
router.post('/ctrader/exchange', ctraderExchange)
router.post('/', createAccount)
router.get('/:id', getAccount)
router.patch('/:id', updateAccount)
router.delete('/:id', deleteAccount)
router.post('/:id/archive', archiveAccount)
router.post('/:id/restore', restoreAccount)
router.get('/:id/cash', listCash)
router.post('/:id/cash', addCash)
router.post('/:id/balance-correction', correctBalance)
router.get('/:id/equity', getEquity)
router.get('/:id/positions', listPositions)
router.post('/:id/credentials', replaceCredentials)
router.post('/:id/sync', syncNow)

export default router
