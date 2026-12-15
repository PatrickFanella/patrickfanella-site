import { getPaymentVersion } from './payments.mjs'

function invalid(message) {
  throw Object.assign(new Error(message), { status: 400 })
}

// An invoice holds only these switches and an immutable reference. Resolve the
// instructions into a temporary object just before rendering, never on the DB row.
export function paymentOptions(input) {
  if (!Number.isSafeInteger(input?.version) || input.version < 0) invalid('Choose saved payment settings.')
  const options = { version: input.version }
  for (const name of ['ach', 'includeBank', 'check', 'online', 'notice']) options[name] = input[name] === true
  if (!options.ach && !options.check && !options.online) invalid('Choose at least one payment method.')
  if (options.includeBank && !options.ach) invalid('Select ACH to include bank details.')
  return options
}

export function forRendering(db, key, data, reveal = false) {
  if (data.type !== 'invoice' || !data.payment) return data
  const options = paymentOptions(data.payment)
  const saved = options.version ? getPaymentVersion(db, key, options.version, reveal && options.includeBank) : {}
  const lines = []
  if (options.ach) {
    if (options.includeBank) {
      if (!saved.account || !saved.routing) invalid('Save your bank account before including ACH details.')
      lines.push(
        'ACH transfer to ' + saved.holder,
        saved.bank + ' · ' + saved.accountType,
        'Routing number  ' + saved.routing,
        'Account number  ' + saved.account,
      )
    } else lines.push('ACH transfer. Please contact me separately for bank details.')
  }
  if (options.check)
    lines.push(saved.holder ? 'Make checks payable to ' + saved.holder + '.' : 'Payment by check accepted.')
  if (options.online && !saved.link) invalid('Save an online payment link first.')
  if (saved.instructions) lines.push(...saved.instructions.split('\n').filter(Boolean))
  if (options.notice)
    lines.push(
      'Please verify any change to payment instructions using a phone number you already have for me.',
    )
  return { ...data, paymentInstructions: lines, paymentLink: options.online ? saved.link : undefined }
}
