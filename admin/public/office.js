import { renderBilling } from './billing.js'
import { renderFinance } from './finance.js'
import { renderRisk } from './risk.js'
import { renderPortal } from './portal.js'
import { renderTerminal } from './terminal.js'
import { renderTransactions } from './transactions.js'
import { renderStripe } from './stripe.js'
import { renderDocuments } from './documents.js'
import { renderContact } from './contact.js'
import { renderProjects } from './projects.js'
import { renderPayments } from './payments.js'
import { renderW9 } from './w9.js'

const login = document.querySelector('#login')
const logout = document.querySelector('#logout')
const nav = document.querySelector('nav')
const view = document.querySelector('#view')
const alert = document.querySelector('[role=alert]')

function showError(message) {
  alert.textContent = message
  alert.hidden = false
}
function signedOut() {
  nav.hidden = logout.hidden = true
  view.replaceChildren()
  login.hidden = false
  login.reset()
}
async function api(action, input = {}) {
  alert.hidden = true
  try {
    const response = await fetch('/admin/api', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, input }),
    })
    if (response.status === 401) signedOut()
    if (!response.ok) throw new Error((await response.json()).error)
    return response.headers.get('Content-Type')?.includes('application/json')
      ? response.json()
      : response.blob()
  } catch (error) {
    showError(error.message)
    throw error
  }
}

let pending
function navigate(section, data) {
  pending = data
  location.hash = section
}
async function openSection() {
  if (nav.hidden) return
  const current = [...nav.children].find((a) => a.hash === location.hash) || nav.firstElementChild
  for (const a of nav.children) a.removeAttribute('aria-current')
  current.setAttribute('aria-current', 'page')
  const section = current.hash.slice(1)
  document.title = current.textContent + ' · Private office'
  const root = document.createElement('section')
  view.replaceChildren(root)
  const lead = pending
  pending = undefined
  try {
    if (section === 'projects') await renderProjects(root, api)
    else if (section === 'billing') await renderBilling(root, api, navigate)
    else if (section === 'finance') await renderFinance(root, api)
    else if (section === 'risk') await renderRisk(root, api)
    else if (section === 'portal') await renderPortal(root, api)
    else if (section === 'transactions') await renderTransactions(root, api)
    else if (section === 'terminal') await renderTerminal(root, api, lead?.id)
    else if (section === 'stripe') await renderStripe(root, api)
    else if (section === 'payments') await renderPayments(root, api)
    else if (section === 'tax-documents') await renderW9(root, api)
    else if (section === 'inquiries') await renderContact(root, api, navigate)
    else await renderDocuments(root, api, section, lead, navigate)
  } catch (error) {
    showError(error.message)
  }
}
function enter() {
  login.reset()
  login.hidden = true
  nav.hidden = logout.hidden = false
  openSection()
}
login.onsubmit = async (event) => {
  event.preventDefault()
  login.querySelector('button').disabled = true
  try {
    await api('login', Object.fromEntries(new FormData(login)))
    enter()
  } catch {
    login.elements.code.value = ''
  } finally {
    login.querySelector('button').disabled = false
  }
}
logout.onclick = async () => {
  await api('logout')
  location.replace('/admin/')
}
window.addEventListener('hashchange', openSection)
window.addEventListener('pageshow', (e) => {
  if (e.persisted) location.reload()
})
api('session')
  .then(({ active }) => (active ? enter() : signedOut()))
  .catch(signedOut)
