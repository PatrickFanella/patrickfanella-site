const token = location.hash.slice(1)
history.replaceState(null, '', location.pathname)
const request = document.querySelector('#request')
const form = document.querySelector('form')
const notice = document.querySelector('[role=status]')
if (token) request.disabled = false
else notice.textContent = 'Open the complete private link from your email.'

async function submit(code) {
  request.disabled = form.querySelector('button').disabled = true
  notice.textContent = code ? 'Verifying…' : 'Requesting code…'
  try {
    const result = await fetch('/pay/w9', {
      method: 'POST',
      credentials: 'omit',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, code }),
    })
    if (!result.ok) {
      notice.textContent = (await result.json()).error
      return
    }
    if (!code) {
      form.hidden = false
      form.elements.otp.focus()
      request.textContent = 'Request another code'
      request.className = 'secondary'
      notice.textContent = 'Check the authorized inbox. Your code expires in 10 minutes.'
      return
    }
    if (result.headers.get('content-type') !== 'application/pdf') throw new Error()
    const a = document.createElement('a')
    a.href = URL.createObjectURL(await result.blob())
    a.download = 'Patrick-Fanella-W9.pdf'
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 60000)
    form.hidden = true
    form.reset()
    notice.textContent = 'Download started. You can close this window.'
  } catch {
    notice.textContent = 'Could not complete the request. Check your connection and try again.'
  } finally {
    request.disabled = form.querySelector('button').disabled = false
  }
}
request.onclick = () => submit()
form.onsubmit = (event) => {
  event.preventDefault()
  submit(form.elements.otp.value)
}
