import { accountApi } from '../api/client'

// Sends the browser to cTrader's own sign-in page (D-74), where the user approves
// view-only access. cTrader then returns them to /connect/ctrader in this app.
// accountId: reconnect that account instead of adding a new one.
export async function startCTraderLogin(accountId) {
  const { url } = await accountApi.ctraderAuthorize(accountId)
  window.location.assign(url)
}
