import 'jsr:@supabase/functions-js/edge-runtime.d.ts'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? ''
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
const CRON_SECRET = Deno.env.get('EDUMAK_CRON_SECRET') ?? ''
const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY') ?? ''
const EMAIL_FROM = Deno.env.get('EDUMAK_EMAIL_FROM') ?? ''

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

function safeEqual(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a)
  const right = new TextEncoder().encode(b)
  if (left.length !== right.length) return false
  let mismatch = 0
  for (let i = 0; i < left.length; i++) mismatch |= left[i] ^ right[i]
  return mismatch === 0
}

async function rpc<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: {
      apikey: SERVICE_ROLE_KEY,
      authorization: `Bearer ${SERVICE_ROLE_KEY}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(args),
  })
  const body = await response.text()
  if (!response.ok) throw new Error(`${name} failed (${response.status}): ${body.slice(0, 500)}`)
  return body ? JSON.parse(body) as T : undefined as T
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]!)
}

type Notification = {
  notification_id: string
  recipient_email: string
  student_name: string
  book_title: string
  due_at: string
  attempt_count: number
}

async function sendEmail(item: Notification): Promise<void> {
  const due = new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Africa/Addis_Ababa',
  }).format(new Date(item.due_at))
  const student = escapeHtml(item.student_name)
  const book = escapeHtml(item.book_title)
  const dueText = escapeHtml(due)
  const html = `<div style="font-family:Arial,sans-serif;line-height:1.6;color:#172033;max-width:560px">
    <h2>EDUMAK library reminder</h2>
    <p>Hello ${student},</p>
    <p>Our library records show that <strong>${book}</strong> is now overdue.</p>
    <p>It was due on <strong>${dueText} (East Africa Time)</strong>.</p>
    <p>Please return the book to the librarian or contact the library if you have already returned it.</p>
    <p>Thank you,<br>EDUMAK Library</p>
  </div>`
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${RESEND_API_KEY}`,
      'content-type': 'application/json',
      'Idempotency-Key': `edumak-overdue-${item.notification_id}`,
    },
    body: JSON.stringify({
      from: EMAIL_FROM,
      to: [item.recipient_email],
      subject: 'EDUMAK: Your borrowed book is overdue',
      html,
      text: `Hello ${item.student_name}, the book "${item.book_title}" is overdue. It was due on ${due} East Africa Time. Please return it to the librarian or contact the library if it has already been returned. — EDUMAK Library`,
    }),
  })
  const result = await response.text()
  if (!response.ok) throw new Error(`Email provider returned ${response.status}: ${result.slice(0, 500)}`)
}

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)
  if (!CRON_SECRET || !safeEqual(req.headers.get('x-edumak-cron-secret') ?? '', CRON_SECRET)) {
    return json({ error: 'Unauthorized' }, 401)
  }
  if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
    return json({ error: 'Supabase server configuration is incomplete' }, 503)
  }
  // Fail closed until an email provider and verified sender are configured.
  // No queue rows are claimed or marked when these values are absent.
  if (!RESEND_API_KEY || !EMAIL_FROM) {
    return json({ error: 'Email provider is not configured yet' }, 503)
  }

  try {
    const queued = await rpc<number>('edumak_queue_overdue_notifications')
    const claimed = await rpc<Notification[]>('edumak_claim_overdue_notifications', { p_limit: 25 })
    let sent = 0
    let failed = 0

    for (const item of claimed ?? []) {
      try {
        if (!item.recipient_email?.trim()) throw new Error('Student account has no email address')
        await sendEmail(item)
        await rpc('edumak_finish_overdue_notification', {
          p_notification_id: item.notification_id,
          p_sent: true,
          p_error: null,
        })
        sent++
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        try {
          await rpc('edumak_finish_overdue_notification', {
            p_notification_id: item.notification_id,
            p_sent: false,
            p_error: message,
          })
        } catch (finishError) {
          console.error('Could not record failed email attempt', finishError)
        }
        failed++
        console.error('Overdue notification failed', item.notification_id, message)
      }
    }

    return json({ queued, claimed: claimed?.length ?? 0, sent, failed })
  } catch (error) {
    console.error('Overdue notification run failed', error)
    return json({ error: error instanceof Error ? error.message : String(error) }, 500)
  }
})
