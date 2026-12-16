import { getPaymentVersion } from './payments.mjs'

function invalid(message) {
  throw Object.assign(new Error(message), { status: 400 })
}

// An invoice holds only these switches and an immutable reference. Resolve the
// instructions into a temporary object just before rendering, never on the DB row.
export function paymentOptions(input) {
  if (!Number.isSafeInteger(input?.version) || input.version < 0) invalid('Choose saved payment settings.')
  const options = { version: input.version }
  for (const name of ['ach', 'includeBank', 'wire', 'includeWire', 'check', 'online', 'stripe', 'notice'])
    options[name] = input[name] === true
  if (!options.ach && !options.wire && !options.check && !options.online && !options.stripe)
    invalid('Choose at least one payment method.')
  if (options.includeBank && !options.ach) invalid('Select ACH to include bank details.')
  if (options.includeWire && !options.wire) invalid('Select wire transfer to include wire details.')
  if (options.online && options.stripe) invalid('Choose either a payment link or Stripe Checkout.')
  return options
}

export function forRendering(db, key, data, reveal = false) {
  if (data.type !== 'invoice' || !data.payment) return data
  const options = paymentOptions(data.payment)
  const saved = options.version
    ? getPaymentVersion(db, key, options.version, reveal && (options.includeBank || options.includeWire))
    : {}
  const lines = []
  const paymentLabels = {}
  if (options.ach || options.wire) paymentLabels[0] = 'Direct bank transfer'
  if (options.ach) {
    if (options.includeBank) {
      if (!saved.account || !saved.routing) invalid('Save your bank account before including ACH details.')
      lines.push(
        'ACH transfer to ' + saved.holder,
        saved.bank + ' · ' + saved.accountType,
        'Routing number  ' + saved.routing,
        'Account number  ' + saved.account,
      )
    } else lines.push('Please contact me separately for ACH instructions.')
  }
  if (options.online && !saved.link) invalid('Save an online payment link first.')
  if (options.wire) {
    if (options.includeWire) {
      if (!saved.wireRouting || !saved.wireAccount)
        invalid('Save wire routing and account numbers before including wire details.')
      lines.push('Domestic wire transfer to ' + (saved.holder || 'the beneficiary'))
      if (saved.bank) lines.push(saved.bank)
      if (saved.beneficiaryAddress) lines.push(saved.beneficiaryAddress)
      lines.push('Wire routing number  ' + saved.wireRouting)
      lines.push('Account number  ' + saved.wireAccount)
      if (saved.swiftBic) lines.push('SWIFT/BIC  ' + saved.swiftBic)
      if (saved.wireInstructions) lines.push(saved.wireInstructions)
    } else lines.push('Domestic wire transfer. Please contact me separately for wire instructions.')
  }
  if (options.check) {
    paymentLabels[lines.length] = 'Check'
    lines.push(saved.holder ? 'Make checks payable to ' + saved.holder + '.' : 'Payment by check accepted.')
  }
  if (saved.instructions) lines.push(...saved.instructions.split('\n').filter(Boolean))
  return {
    ...data,
    paymentLabels,
    paymentInstructions: lines,
    paymentLink: options.online ? saved.link : undefined,
  }
}
