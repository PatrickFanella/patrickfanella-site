function receipt(entry, sandbox) {
  const doc = document
  doc.body.replaceChildren()
  doc.title = entry.title
  doc.documentElement.lang = 'en'
  doc.body.className = 'receipt-page'
  const page = doc.createElement('main')
  page.className = 'receipt'
  const brand = doc.createElement('header')
  brand.className = 'receipt-brand'
  const mark = doc.createElement('img')
  mark.src = '/admin/brand-icon.png'
  mark.alt = ''
  brand.append(mark)
  const brandCopy = doc.createElement('div')
  const heading = doc.createElement('h1')
  heading.textContent = 'Patrick Fanella'
  const website = doc.createElement('p')
  website.textContent = 'Software engineering & technical consulting'
  brandCopy.append(heading, website)
  brand.append(brandCopy)
  if (sandbox) {
    const badge = doc.createElement('span')
    badge.className = 'receipt-test'
    badge.textContent = 'SANDBOX'
    brand.append(badge)
  }
  page.append(brand)
  const title = doc.createElement('h2')
  title.className = 'receipt-title'
  title.textContent = entry.title
  page.append(title)
  const intro = doc.createElement('p')
  intro.className = 'receipt-note'
  intro.textContent = 'Payment received from ' + entry.invoice.clientName
  page.append(intro)
  const total = doc.createElement('p')
  total.className = 'receipt-amount'
  total.textContent = entry.amount
  page.append(total)
  const list = doc.createElement('dl')
  list.className = 'receipt-details'
  for (const [label, value] of [
    ['Invoice', entry.invoice.number],
    ['Method', entry.transaction.method],
    ['Received', new Date(entry.transaction.createdAt).toLocaleString()],
    ['Status', entry.transaction.state],
  ]) {
    const term = doc.createElement('dt')
    term.textContent = label
    const detail = doc.createElement('dd')
    detail.textContent = value
    list.append(term, detail)
  }
  page.append(list)
  const note = doc.createElement('p')
  note.className = 'receipt-note'
  note.textContent = 'Keep this receipt with your invoice records.'
  page.append(note)
  const actions = doc.createElement('p')
  actions.className = 'receipt-actions'
  const print = doc.createElement('button')
  print.type = 'button'
  print.textContent = 'Print'
  print.onclick = () => window.print()
  actions.append(print)
  page.append(actions)
  doc.body.append(page)
}

const params = new URLSearchParams(location.hash.slice(1))
const sandbox = params.get('sandbox') === 'true'
try {
  const response = await fetch('/admin/api', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'ledger.receipt',
      input: {
        documentId: Number(params.get('documentId')),
        transactionId: Number(params.get('transactionId')),
        sandbox,
      },
    }),
  })
  if (!response.ok) throw Error()
  const entry = await response.json()
  if (entry.transaction.kind !== 'payment' || entry.transaction.state !== 'succeeded') throw Error()
  receipt(entry, sandbox)
} catch {
  document.body.textContent = 'Receipt unavailable. Sign in to the office and open this payment again.'
}
